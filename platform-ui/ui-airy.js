// Refresh scheduling: keep existing auth, history reconciliation and original-image fallbacks.
(() => {
  'use strict';
  if (window.__acRefreshScheduler || typeof IntersectionObserver !== 'function'
      || typeof window.avatarImg !== 'function' || typeof window.api !== 'function') return;
  window.__acRefreshScheduler = true;

  const pending = new WeakMap();
  const visible = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const img = entry.target;
      if (!entry.isIntersecting || !img.isConnected) continue;
      const start = pending.get(img);
      pending.delete(img);
      visible.unobserve(img);
      if (start) start();
    }
  }, { rootMargin: '120px' });
  function defer(img, start) {
    pending.set(img, start);
    visible.observe(img);
  }
  const renderAvatar = window.avatarImg;
  window.avatarImg = function (...args) {
    const html = renderAvatar.apply(this, args);
    if (!/^\/media\/[a-f0-9]{24}\.png$/i.test(args[0]) ||
        window.MediaCache?.needsAuthOrBridge?.(args[0])) return html;
    return html.replace(/^<img src="(\/media\/[a-f0-9]{24}-t128\.png)"/i,
      '<img decoding="async" data-ac-thumb="$1"');
  };
  function track(img) {
    const url = img.dataset.acThumb;
    if (!url || img.hasAttribute('src') || pending.has(img)) return;
    defer(img, async () => {
      if (img.hasAttribute('src')) return;
      const token = state.token;
      let src = url;
      try {
        if (!window.MediaCache?.needsAuthOrBridge?.(url)) {
          src = window.MediaCache?.peek?.(url) || await window.MediaCache?.resolve?.(url) || url;
        }
      } catch {}
      if (img.isConnected && state.token === token && img.dataset.acThumb === url && !img.hasAttribute('src')) {
        img.dataset.mediaUrl = url;
        img.src = src;
      }
    });
  }
  const visit = (node, selector, fn) => {
    if (node.nodeType !== 1) return;
    if (node.matches(selector)) fn(node);
    node.querySelectorAll(selector).forEach(fn);
  };
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) visit(node, 'img', img => {
        if (!img.isConnected && pending.has(img)) {
          visible.unobserve(img);
          // Keep the weak entry so a reused chat node can resume.
        }
      });
      for (const node of record.addedNodes) {
        if (node.isConnected) visit(node, 'img', img => {
          if (pending.has(img)) visible.observe(img);
          else if (img.dataset.acThumb) track(img);
        });
      }
    }
  }).observe(document.body, { childList: true, subtree: true });

  const bind = window.bindAttachmentImage;
  if (typeof bind === 'function') window.bindAttachmentImage = function (img, attachment, fail, options = {}) {
    const url = attachment?.url || '';
    if (!/^\/media\/[a-f0-9]{24}\.(png|jpe?g|gif)$/i.test(url) || options.retryBust ||
        window.MediaCache?.needsAuthOrBridge?.(url) ||
        !(img.classList.contains('message-image') || img.parentElement?.classList.contains('media-grid-cell'))) {
      return bind.apply(this, arguments);
    }
    img.classList.add('is-loading');
    img.parentElement?.classList.add('is-loading');
    defer(img, () => {
      img.classList.remove('is-loading');
      img.closest('.media-grid-cell')?.classList.remove('is-loading');
      bind.call(this, img, attachment, fail, { ...options, eager: true });
    });
  };

  // Coalesce identical foreground GETs only within one login. Let the core own 401s and retries.
  const api = window.api;
  let social;
  window.api = function (route, options = {}) {
    if (options.method || options.headers || typeof route !== 'string') return api.apply(this, arguments);
    if (route.startsWith('/api/history?')) {
      const chat = new URLSearchParams(route.slice(route.indexOf('?') + 1)).get('chat');
      const active = typeof targetKey === 'function' && chat === targetKey();
      return api.call(this, route, { ...options, priority: active ? 'high' : 'low' });
    }
    if (route !== '/api/social' || !state.token) return api.apply(this, arguments);
    const token = state.token;
    if (social?.token === token && !social.signal?.aborted) return social.task;
    const entry = { token, signal: options.signal };
    entry.task = api.call(this, route, { ...options, priority: 'high' }).finally(() => {
      if (social === entry) social = null;
    });
    social = entry;
    return entry.task;
  };
  // The first snapshot can start before this deferred script. Recover a failed refresh once.
  const status = document.getElementById('status');
  if (status && typeof window.syncLight === 'function') {
    let timer;
    const retry = () => {
      if (!status.textContent.includes('联系人暂时加载失败') || !state.token || timer) return;
      const token = state.token;
      timer = setTimeout(async () => {
        timer = null;
        if (state.token !== token || !status.textContent.includes('联系人暂时加载失败')) return;
        try {
          if (await window.syncLight(state.ws) && state.token === token) {
            if (status.textContent.includes('联系人暂时加载失败')) status.textContent = '';
            window.saveBootSnapshot?.();
          }
        } catch {}
      }, 2200);
    };
    new MutationObserver(retry).observe(status, { childList: true, characterData: true, subtree: true });
    retry();
  }
})();


/* ═══════════════════════════════════════════════════════════════════════════
   AgentChat Airy × Cozy Pixel-Craft Micro-Interactions & Theme Engine
   1) Consecutive message grouping (.msg-grp-first / mid / last / single)
   2) Scroll-aware glass header shadow (.chat-header.is-scrolled)
   3) Auto-growing composer textarea
   4) 5 Cozy Pixel-Craft Living Themes + Minimal Solid Mode
   5) Ctrl+K / Cmd+K Quick Switcher Command Palette
   ═══════════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  const THEME_KEY = 'agent-chat-theme';
  const GROUP_CLS = ['msg-grp-single', 'msg-grp-first', 'msg-grp-mid', 'msg-grp-last'];
  const MAX_GROUP_GAP_MS = 4 * 60 * 1000;

  const PIXEL_THEMES = [
    {
      id: 'winter-whale',
      name: '雪绒鲸帽 · 冬日茶会',
      mode: 'light',
      accent: '#46569b',
      tag: '浅色 · 冬日鲸鱼',
      tagline: '"冬日茶会 · 慢慢聊"',
      previewBg: 'url("/themes/art/wall-winter-whale.webp") right bottom/cover no-repeat',
      palette: {
        sidebarBg: 'rgba(239, 240, 251, 0.90)',
        canvasBg: '#f5f6fc',
        profileBg: '#e8ebfa',
        profileEnd: '#fff8fc',
        scallop: '#f4f6fd',
        border: '#cdd6ee',
        bubbleIn: 'rgba(255, 255, 255, 0.90)',
        bubbleOut: 'linear-gradient(145deg, #5768b3, #46569b)',
      },
      assets: {
        frame: '/themes/pixel/frame-winter-whale.svg',
        trim: '/themes/pixel/trim-winter-whale.svg',
        pattern: '/themes/pixel/pattern-winter-whale.svg',
        pet: '/themes/pixel/pet-winter-whale.svg',
        stage: '/themes/art/stage-winter-whale.webp',
        wall: '/themes/art/wall-winter-whale.webp',
      },
    },
    {
      id: 'sakura-cat',
      name: '樱茶猫窝 · 小柚茶会',
      mode: 'light',
      accent: '#d9698f',
      tag: '浅色 · 小柚同款',
      tagline: '"樱茶猫窝 · 等你回来"',
      previewBg: 'url("/themes/art/sakura-teatime-corner.jpg") right bottom/cover no-repeat',
      palette: {
        sidebarBg: 'rgba(253, 244, 248, 0.90)',
        canvasBg: '#fdf6f9',
        profileBg: '#fbeaf1',
        profileEnd: '#fffafd',
        scallop: '#fdf5f9',
        border: '#efc8d7',
        bubbleIn: 'rgba(255, 255, 255, 0.90)',
        bubbleOut: 'linear-gradient(145deg, #e57da0, #d9698f)',
      },
      assets: {
        frame: '/themes/pixel/frame-sakura-cat.svg',
        trim: '/themes/pixel/trim-sakura-cat.svg',
        pattern: '/themes/pixel/pattern-sakura-cat.svg',
        pet: '/themes/pixel/pet-sakura-cat.svg',
        stage: '/themes/pixel/stage-sakura-cat.svg',
        wall: '/themes/art/sakura-teatime-corner.jpg',
      },
    },
    {
      id: 'matcha-study',
      name: '抹茶书房 · 午后晴窗',
      mode: 'light',
      accent: '#3f9b7d',
      tag: '浅色 · 清新书桌',
      tagline: '"抹茶书房 · 午后慢慢聊"',
      previewBg: 'url("/themes/art/matcha-study-corner.jpg") right bottom/cover no-repeat',
      palette: {
        sidebarBg: 'rgba(241, 248, 244, 0.90)',
        canvasBg: '#f3f8f5',
        profileBg: '#e4f2ea',
        profileEnd: '#fafdfb',
        scallop: '#f2f8f4',
        border: '#bfe0cd',
        bubbleIn: 'rgba(255, 255, 255, 0.90)',
        bubbleOut: 'linear-gradient(145deg, #4cb08f, #3f9b7d)',
      },
      assets: {
        frame: '/themes/pixel/frame-matcha-study.svg',
        trim: '/themes/pixel/trim-matcha-study.svg',
        pattern: '/themes/pixel/pattern-matcha-study.svg',
        pet: '/themes/pixel/pet-matcha-study.svg',
        stage: '/themes/pixel/stage-matcha-study.svg',
        wall: '/themes/art/matcha-study-corner.jpg',
      },
    },
    {
      id: 'night-whale',
      name: '蓝鲸夜航 · 深海星夜',
      mode: 'dark',
      accent: '#59a6ff',
      tag: '深色 · 深海星点',
      tagline: '"蓝鲸夜航 · 静静陪着你"',
      previewBg: 'url("/themes/art/wall-night-whale.webp") right bottom/cover no-repeat',
      palette: {
        sidebarBg: 'rgba(15, 22, 36, 0.92)',
        canvasBg: '#0d1422',
        profileBg: '#121d33',
        profileEnd: '#0f1829',
        scallop: '#111a2d',
        border: '#243554',
        bubbleIn: 'rgba(22, 32, 50, 0.88)',
        bubbleOut: 'linear-gradient(145deg, #2d558a, #21406b)',
      },
      assets: {
        frame: '/themes/pixel/frame-night-whale.svg',
        trim: '/themes/pixel/trim-night-whale.svg',
        pattern: '/themes/pixel/pattern-night-whale.svg',
        pet: '/themes/pixel/pet-night-whale.svg',
        stage: '/themes/art/stage-night-whale.webp',
        wall: '/themes/art/wall-night-whale.webp',
      },
    },
    {
      id: 'amber-cafe',
      name: '暖灯夜读 · 深夜咖啡',
      mode: 'dark',
      accent: '#e0803a',
      tag: '深色 · 暖夜咖啡',
      tagline: '"深夜咖啡 · 暖灯微亮"',
      previewBg: 'url("/themes/art/amber-cafe-corner.jpg") right bottom/cover no-repeat',
      palette: {
        sidebarBg: 'rgba(22, 19, 19, 0.92)',
        canvasBg: '#141214',
        profileBg: '#211b19',
        profileEnd: '#191516',
        scallop: '#171415',
        border: '#3c2e28',
        bubbleIn: 'rgba(30, 26, 26, 0.90)',
        bubbleOut: 'linear-gradient(145deg, #a65c29, #7d431d)',
      },
      assets: {
        frame: '/themes/pixel/frame-amber-cafe.svg',
        trim: '/themes/pixel/trim-amber-cafe.svg',
        pattern: '/themes/pixel/pattern-amber-cafe.svg',
        pet: '/themes/pixel/pet-amber-cafe.svg',
        stage: '/themes/pixel/stage-amber-cafe.svg',
        wall: '/themes/art/amber-cafe-corner.jpg',
      },
    },
    {
      id: 'none',
      name: 'Airy 极简纯色',
      mode: 'light',
      accent: '#3373df',
      tag: '浅色 · 零装饰',
      tagline: '',
      previewBg: 'linear-gradient(135deg, #f6f8fc 0%, #e7eef9 100%)',
      palette: null,
      assets: null,
    },
  ];

  const PIXEL_VAR_KEYS = [
    '--px-frame', '--px-trim', '--px-pattern', '--px-pet', '--px-stage', '--px-wall',
    '--px-tagline', '--px-sidebar-bg', '--px-canvas-bg', '--px-profile-bg',
    '--px-profile-end', '--px-scallop', '--px-border', '--px-bubble-in', '--px-bubble-out',
  ];

  function readSavedTheme() {
    try {
      return JSON.parse(localStorage.getItem(THEME_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function writeSavedTheme(patch) {
    const next = { ...readSavedTheme(), ...patch };
    try {
      localStorage.setItem(THEME_KEY, JSON.stringify(next));
    } catch { /* ignore */ }
    return next;
  }

  // 新装默认深色：只在从没存过主题时写入 { mode: 'dark' }，老用户的选择（含"跟随系统"）不动。
  // shortcut: app.min.js 和 index.html 首屏脚本仍按"跟随系统"兜底，首启可能先闪一下浅色；
  //           等 index.html 修好编码、app.js 能重建时，把三处默认值一起改成 dark 再删掉这里。
  function seedDefaultDarkTheme() {
    try {
      if (localStorage.getItem(THEME_KEY) !== null) return false;
    } catch { return false; }
    writeSavedTheme({ mode: 'dark' });
    document.documentElement.dataset.theme = 'dark';
    return true;
  }
  const seededDarkTheme = seedDefaultDarkTheme();

  function applyPixelVarsDom(themeObj) {
    const root = document.documentElement;
    if (!themeObj || themeObj.id === 'none' || !themeObj.assets) {
      root.classList.remove('airy-pixel-theme');
      delete root.dataset.airyPixel;
      for (const k of PIXEL_VAR_KEYS) root.style.removeProperty(k);
      return;
    }
    root.classList.add('airy-pixel-theme');
    root.dataset.airyPixel = themeObj.id;
    const p = themeObj.palette;
    const a = themeObj.assets;
    root.style.setProperty('--px-frame', `url("${a.frame}")`);
    root.style.setProperty('--px-trim', `url("${a.trim}")`);
    root.style.setProperty('--px-pattern', `url("${a.pattern}")`);
    root.style.setProperty('--px-pet', `url("${a.pet}")`);
    root.style.setProperty('--px-stage', `url("${a.stage}")`);
    root.style.setProperty('--px-wall', `url("${a.wall}")`);
    root.style.setProperty('--px-tagline', themeObj.tagline);
    root.style.setProperty('--px-sidebar-bg', p.sidebarBg);
    root.style.setProperty('--px-canvas-bg', p.canvasBg);
    root.style.setProperty('--px-profile-bg', p.profileBg);
    root.style.setProperty('--px-profile-end', p.profileEnd);
    root.style.setProperty('--px-scallop', p.scallop);
    root.style.setProperty('--px-border', p.border);
    root.style.setProperty('--px-bubble-in', p.bubbleIn);
    root.style.setProperty('--px-bubble-out', p.bubbleOut);
  }

  function syncSettingsControls(saved) {
    document.querySelectorAll('#theme-modes button').forEach((b) => {
      b.classList.toggle('active', (saved.mode || 'system') === b.dataset.themeMode);
    });
    const accentInput = document.getElementById('accent-color');
    if (accentInput && saved.accent) accentInput.value = saved.accent;
    refreshPresetSelection();
  }

  function refreshPresetSelection() {
    const curId = document.documentElement.dataset.airyPixel || readSavedTheme().airyPixelTheme || 'none';
    document.querySelectorAll('#airy-wp-presets .airy-wp-card').forEach((card) => {
      card.classList.toggle('active', card.dataset.wpId === curId);
    });
  }

  function applyAiryPixelTheme(presetOrId, { persist = true } = {}) {
    const preset = typeof presetOrId === 'string'
      ? PIXEL_THEMES.find((p) => p.id === presetOrId)
      : presetOrId;
    if (!preset) return null;

    const root = document.documentElement;
    root.dataset.theme = preset.mode;
    root.style.setProperty('--accent', preset.accent);
    root.style.removeProperty('--wallpaper');
    root.classList.remove('has-wallpaper');
    applyPixelVarsDom(preset);

    let next = { mode: preset.mode, accent: preset.accent, airyPixelTheme: preset.id };
    if (persist) {
      next = writeSavedTheme({
        mode: preset.mode,
        accent: preset.accent,
        airyPixelTheme: preset.id,
        wallpaper: '',
        blur: 0,
      });
    }
    const bgHex = preset.palette?.canvasBg && /^#[0-9a-f]{6}$/i.test(preset.palette.canvasBg) ? preset.palette.canvasBg.toLowerCase() : '';
    const accHex = /^#[0-9a-f]{6}$/i.test(preset.accent || '') ? preset.accent.toLowerCase() : '';
    if (bgHex) root.style.setProperty('--bs-custom-bg', bgHex);
    else root.style.removeProperty('--bs-custom-bg');
    if (accHex) root.style.setProperty('--bs-accent', accHex);
    else root.style.removeProperty('--bs-accent');
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bgHex || (preset.mode === 'dark' ? '#161616' : '#f8f8f8'));
    if (persist) {
      const profile = {
        theme: preset.mode === 'dark' ? 'dark' : 'light',
        bg: bgHex,
        accent: accHex,
        pixel: preset.id !== 'none' ? preset.id : '',
      };
      try { window.AgentChatDesktop?.setUiTheme?.(profile); } catch {}
      try {
        if (window.AgentChatBridge?.setThemeProfile) window.AgentChatBridge.setThemeProfile(JSON.stringify(profile));
        else window.AgentChatBridge?.setTheme?.(profile.theme);
      } catch {}
    }
    syncSettingsControls(next);
    return preset;
  }

  const msgInfoCache = new WeakMap();

  function setGroupClass(el, cls) {
    for (const c of GROUP_CLS) {
      if (c === cls) {
        if (!el.classList.contains(c)) el.classList.add(c);
      } else if (el.classList.contains(c)) {
        el.classList.remove(c);
      }
    }
  }

  function extractSenderKey(msgEl) {
    if (msgEl.classList.contains('mine')) return 'mine';
    const meta = msgEl.querySelector('.message-meta');
    if (!meta) return 'theirs';
    let out = '';
    for (const node of meta.childNodes) {
      if (node.nodeType === 3) {
        out += node.nodeValue;
      } else if (node.nodeType === 1) {
        const tag = node.tagName;
        if (tag === 'TIME') continue;
        if (node.classList.contains('edited-tag') || node.classList.contains('sender-title')) continue;
        out += node.textContent;
      }
    }
    return 'theirs:' + out.replace(/\s+/g, ' ').trim();
  }

  function getMessageMetaInfo(msgEl) {
    let cached = msgInfoCache.get(msgEl);
    if (cached) return cached;
    const t = msgEl.querySelector('.message-time');
    const ms = t && t.dateTime ? Date.parse(t.dateTime) : NaN;
    cached = {
      revoked: msgEl.classList.contains('revoked'),
      hasQuote: Boolean(msgEl.querySelector('.message-quote')),
      sender: extractSenderKey(msgEl),
      ts: Number.isFinite(ms) ? ms : NaN,
    };
    msgInfoCache.set(msgEl, cached);
    return cached;
  }

  function canMergeInfo(prevInfo, nextInfo) {
    if (!prevInfo || !nextInfo) return false;
    if (prevInfo.revoked || nextInfo.revoked) return false;
    if (nextInfo.hasQuote) return false;
    if (prevInfo.sender !== nextInfo.sender) return false;
    if (Number.isFinite(prevInfo.ts) && Number.isFinite(nextInfo.ts) && Math.abs(nextInfo.ts - prevInfo.ts) > MAX_GROUP_GAP_MS) {
      return false;
    }
    return true;
  }

  function installMessageGrouping() {
    const chat = document.getElementById('chat');
    if (!chat) return;
    let scheduled = false;

    const applyGrouping = () => {
      scheduled = false;
      const items = [];
      for (const n of chat.children) {
        if (n.classList && n.classList.contains('message')) items.push(n);
      }
      if (!items.length) return;
      const infos = items.map(getMessageMetaInfo);
      for (let i = 0; i < items.length; i += 1) {
        const currInfo = infos[i];
        const mergePrev = i > 0 ? canMergeInfo(infos[i - 1], currInfo) : false;
        const mergeNext = i + 1 < items.length ? canMergeInfo(currInfo, infos[i + 1]) : false;
        if (!mergePrev && !mergeNext) setGroupClass(items[i], 'msg-grp-single');
        else if (!mergePrev && mergeNext) setGroupClass(items[i], 'msg-grp-first');
        else if (mergePrev && mergeNext) setGroupClass(items[i], 'msg-grp-mid');
        else setGroupClass(items[i], 'msg-grp-last');
      }
    };

    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(applyGrouping);
    };

    new MutationObserver(schedule).observe(chat, { childList: true });
    schedule();
  }

  let syncTabPillFn = null;

  function installScrollHeaderGlass() {
    const chat = document.getElementById('chat');
    const header = document.querySelector('.chat-header');
    if (!chat || !header) return;
    let last = false;
    let raf = 0;
    let idleTimer = 0;

    const flush = () => {
      raf = 0;
      const scrolled = chat.scrollTop > 8;
      if (scrolled !== last) {
        last = scrolled;
        header.classList.toggle('is-scrolled', scrolled);
      }
    };

    chat.addEventListener('scroll', () => {
      if (!document.body.classList.contains('is-scrolling')) {
        document.body.classList.add('is-scrolling');
      }
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = 0;
        document.body.classList.remove('is-scrolling');
      }, 180);
      if (!raf) raf = requestAnimationFrame(flush);
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      document.body.classList.toggle('page-hidden', document.hidden);
    });
    flush();
  }

  function installSlidingTabPill() {
    const row = document.querySelector('.list-tabs-main');
    if (!row || row.querySelector('.airy-tab-pill')) return;
    const pill = document.createElement('span');
    pill.className = 'airy-tab-pill is-ready';
    pill.setAttribute('aria-hidden', 'true');
    row.prepend(pill);

    let firstPaint = true;
    let raf = 0;

    const syncPill = () => {
      raf = 0;
      const active = row.querySelector('.list-tab.active');
      if (!active || !active.offsetWidth) {
        row.classList.remove('has-pill');
        return;
      }
      const x = active.offsetLeft;
      const w = active.offsetWidth;
      if (firstPaint) {
        pill.style.transition = 'none';
        pill.style.width = `${w}px`;
        pill.style.transform = `translate3d(${x}px, 0, 0)`;
        row.classList.add('has-pill');
        pill.getBoundingClientRect();
        pill.style.transition = '';
        firstPaint = false;
      } else {
        pill.style.width = `${w}px`;
        pill.style.transform = `translate3d(${x}px, 0, 0)`;
        row.classList.add('has-pill');
      }
    };

    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(syncPill);
    };
    syncTabPillFn = schedule;

    row.addEventListener('click', (e) => {
      if (e.target.closest('.list-tab')) schedule();
    });
    new MutationObserver(schedule).observe(row, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(schedule).observe(row);
    } else {
      window.addEventListener('resize', schedule, { passive: true });
    }
    schedule();
  }

  function installSmoothJumpBottom() {
    const chat = document.getElementById('chat');
    const btn = document.getElementById('jump-bottom');
    if (!chat || !btn) return;
    const standalone = typeof window.updateBottomButton !== 'function';
    if (standalone) {
      let shown = !btn.classList.contains('hidden');
      let raf = 0;
      const update = () => {
        raf = 0;
        const dist = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
        const shouldShow = dist > 200;
        if (shouldShow !== shown) {
          shown = shouldShow;
          btn.classList.toggle('hidden', !shouldShow);
        }
      };
      const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
      chat.addEventListener('scroll', schedule, { passive: true });
      new MutationObserver(schedule).observe(chat, { childList: true });
      update();
    }
    btn.addEventListener('click', () => {
      requestAnimationFrame(() => {
        chat.scrollTo({ top: chat.scrollHeight, behavior: 'smooth' });
      });
    });
  }

  let drawerControls = null;

  function installSidebarDrawer() {
    // 2026-12-06 横屏回归（P1-2/P1-3）：桌面默认 = 固定三栏（非抽屉、不缩窗）。
    // 原来的「抽屉 + 首页缩成 400 竖条」整条路径原样保留，只在「迷你窗」实验开关打开时生效（= airy-drawer-mode）。
    // 旧 key airy-sidebar-pinned 不再读取（用户已存的值不删）；window.AiryUI 对外接口一个不删。
    const MINI_KEY = 'airy-mini-window';
    const isMiniWindowEnabled = () => {
      try { return localStorage.getItem(MINI_KEY) === '1'; } catch { return false; }
    };
    const root = document.documentElement;
    const app = document.querySelector('.app');
    const header = document.querySelector('.chat-header');
    const profile = document.querySelector('.sidebar .profile');
    if (!app || !header) return;

    const sidebarIconSvg = '<svg class="airy-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="9" y1="4" x2="9" y2="20"/></svg>';
    const homeIconSvg = '<svg class="airy-ico airy-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-6h3v6H18a1 1 0 0 0 1-1V9.5"/></svg>';
    const pinIconSvg = '<svg class="airy-ico airy-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';

    let userCollapsed = false;
    let unfoldTimer = 0;
    let lastNativeCompact = null;
    const canResizeNativeWindow = typeof window.AgentChatDesktop?.setWindowCompact === 'function';

    const syncChannelFlag = () => {
      const ch = document.getElementById('channel-panel');
      root.classList.toggle('airy-has-channel', Boolean(ch && !ch.classList.contains('hidden')));
    };

    const syncCompactHome = () => {
      syncChannelFlag();
      const home = document.getElementById('home');
      const isDesktop = window.innerWidth >= 760;
      const isHomeVisible = Boolean(home && !home.classList.contains('hidden'));
      const isDrawerMode = root.classList.contains('airy-drawer-mode');
      const isMcOpen = document.body.classList.contains('mc-open');
      const isCollabOpen = root.classList.contains('airy-collab-open');
      const isComfyOpen = root.classList.contains('airy-comfy-open');
      const isCollabDockedChat = root.classList.contains('airy-collab-chat-docked');
      const hasWorkspace = Boolean(document.querySelector('.conversation.has-workspace')) || isCollabOpen || isComfyOpen;
      const hasCategoryPicker = Boolean(document.querySelector('#category-picker:not(.hidden)'));
      const hasChannelPanel = Boolean(document.querySelector('#channel-panel:not(.hidden)'));
      const hasSelectedTarget = Boolean(
        (typeof state !== 'undefined' && state?.target?.kind && state.target.kind !== 'none' && state.target.id)
        || document.querySelector('#conversations .conversation-item.active')
      );
      const hasEmptyChat = !hasSelectedTarget && Boolean(document.querySelector('#chat .empty-chat'));

      const wantsCompactWindow = Boolean(
        isHomeVisible
        && isDrawerMode
        && !isMcOpen
        && !hasWorkspace
        && !hasCategoryPicker
        && !hasChannelPanel
        && !isCollabDockedChat
        && (userCollapsed || hasEmptyChat)
      );

      if (canResizeNativeWindow) {
        if (lastNativeCompact !== wantsCompactWindow) {
          lastNativeCompact = wantsCompactWindow;
          try { window.AgentChatDesktop.setWindowCompact(wantsCompactWindow); } catch {}
        }
      }

      // Never fake a narrow vertical card inside a wide window (avoids huge empty margins).
      const shouldCompactCss = Boolean(
        wantsCompactWindow && (canResizeNativeWindow || window.innerWidth <= 520)
      );
      const wasCompact = root.classList.contains('airy-compact-home');
      if (shouldCompactCss !== wasCompact) {
        root.classList.toggle('airy-compact-home', shouldCompactCss);
        if (shouldCompactCss) {
          root.classList.remove('airy-drawer-open', 'airy-unfolding');
        } else {
          if (unfoldTimer) clearTimeout(unfoldTimer);
          root.classList.add('airy-unfolding');
          unfoldTimer = setTimeout(() => {
            unfoldTimer = 0;
            root.classList.remove('airy-unfolding');
          }, 260);
        }
        if (syncTabPillFn) syncTabPillFn();
      }

      // In wide non-resizable windows with no selected chat, open the drawer smoothly instead of showing an empty white void.
      if (!canResizeNativeWindow && isDesktop && wantsCompactWindow && !root.classList.contains('airy-compact-home')) {
        root.classList.add('airy-drawer-open');
        const toggleBtn = document.getElementById('airy-sidebar-toggle');
        if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
        if (syncTabPillFn) syncTabPillFn();
      }
    };

    const setDrawerMode = (drawerOn) => {
      root.classList.toggle('airy-drawer-mode', drawerOn);
      if (!drawerOn) {
        root.classList.remove('airy-drawer-open');
        userCollapsed = false;
      }
      try { localStorage.setItem(MINI_KEY, drawerOn ? '1' : '0'); } catch {}
      const pinBtn = document.getElementById('airy-sidebar-pin');
      if (pinBtn) {
        pinBtn.classList.toggle('is-pinned', !drawerOn);
        pinBtn.title = drawerOn ? '退出迷你窗' : '迷你窗（实验）';
      }
      const miniToggle = document.getElementById('mini-window-toggle');
      if (miniToggle) miniToggle.checked = Boolean(drawerOn);
      syncCompactHome();
    };

    const setDrawerOpen = (open) => {
      const isCollab = root.classList.contains('airy-collab-open');
      if ((!isCollab && !root.classList.contains('airy-drawer-mode')) || root.classList.contains('airy-compact-home')) return;
      root.classList.toggle('airy-drawer-open', Boolean(open));
      const toggleBtn = document.getElementById('airy-sidebar-toggle');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open && syncTabPillFn) syncTabPillFn();
    };

    const returnToHome = () => {
      document.getElementById('members-panel')?.classList.add('hidden');
      document.body.classList.remove('members-open', 'chat-open');
      document.getElementById('category-picker')?.classList.add('hidden');

      const collabSec = document.getElementById('workspace-collab');
      if (collabSec && !collabSec.classList.contains('hidden')) {
        const collabBack = collabSec.querySelector('.collab-back');
        if (collabBack) collabBack.click();
        else collabSec.classList.add('hidden');
      }
      if (window.AgentChatComfyStudio?.isOpen?.()) {
        window.AgentChatComfyStudio.close({ clearWorkspaceFlag: false });
      }
      const mainConv = document.querySelector('main.conversation');
      if (mainConv) {
        mainConv.querySelectorAll(':scope > section.workspace:not(.hidden)').forEach((w) => w.classList.add('hidden'));
        mainConv.classList.remove('has-workspace');
      }

      // GROUP-BACK-FIX（2026-11-28）：桌面上群聊里点「▦ 返回主界面」原来只做了 setCompactHome(true)，
      // 而 setCompactHome 在桌面会直接 return —— 等于空操作，用户看到的就是“点了没反应”。
      // 这里补上真正的“回主界面”：若当前正在某个会话里，取消选中，回到主页欢迎页。
      try {
        if (typeof window.leaveApiBotConversation === 'function') window.leaveApiBotConversation();
        if (typeof state !== 'undefined' && state && state.target && state.target.kind && state.target.kind !== 'none') {
          state.target = { kind: 'none', id: '' };
          const _t = document.getElementById('conversation-title');
          if (_t) _t.textContent = 'Agent Chat';
          const _s = document.getElementById('conversation-subtitle');
          if (_s) _s.textContent = '选择一个 Bot 开始聊天';
          if (typeof renderChannelPanel === 'function') renderChannelPanel();
          if (typeof renderCategoryPicker === 'function') renderCategoryPicker();
          if (typeof renderMembers === 'function') renderMembers();
          if (typeof drawConversation === 'function') drawConversation();
          if (typeof renderConversations === 'function') renderConversations();
        }
      } catch (_e) { /* 忽略 */ }

      setCompactHome(true);
    };

    const setCompactHome = (compact) => {
      if (!canResizeNativeWindow && window.innerWidth > 520 && compact) {
        setDrawerOpen(true);
        return;
      }
      userCollapsed = Boolean(compact);
      if (compact) setDrawerOpen(false);
      syncCompactHome();
    };

    const catBack = document.getElementById('category-back');
    if (catBack) {
      catBack.classList.add('airy-home-pill');
      catBack.title = '返回主菜单';
      catBack.setAttribute('aria-label', '返回主菜单');
      catBack.innerHTML = `${homeIconSvg}<span class="airy-home-pill-label">主菜单</span>`;
      catBack.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        returnToHome();
      }, true);
    }

    if (!document.getElementById('airy-drawer-scrim')) {
      const scrim = document.createElement('div');
      scrim.id = 'airy-drawer-scrim';
      scrim.className = 'airy-drawer-scrim';
      scrim.addEventListener('click', () => setDrawerOpen(false));
      app.appendChild(scrim);
    }

    if (!document.getElementById('airy-sidebar-toggle')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'airy-sidebar-toggle';
      btn.className = 'icon-btn airy-drawer-btn';
      btn.title = '展开会话列表（Ctrl + \\）';
      btn.setAttribute('aria-label', '展开会话列表');
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML = `${sidebarIconSvg}<span id="airy-drawer-dot" class="airy-drawer-dot" aria-hidden="true"></span>`;
      btn.addEventListener('click', () => setDrawerOpen(!root.classList.contains('airy-drawer-open')));
      const anchor = header.querySelector('.chat-heading');
      if (anchor) header.insertBefore(btn, anchor);
      else header.prepend(btn);
    }

    if (!document.getElementById('airy-collapse-home')) {
      const cb = document.createElement('button');
      cb.type = 'button';
      cb.id = 'airy-collapse-home';
      cb.className = 'icon-btn airy-collapse-btn airy-home-pill';
      cb.title = '返回主菜单';
      cb.setAttribute('aria-label', '返回主菜单');
      cb.innerHTML = `${homeIconSvg}<span class="airy-home-pill-label">主菜单</span>`;
      cb.addEventListener('click', () => returnToHome());
      const anchor = header.querySelector('.chat-heading');
      if (anchor) header.insertBefore(cb, anchor);
      else header.prepend(cb);
    }

    document.querySelectorAll('.workspace-head').forEach((wHead) => {
      if (wHead.querySelector('.airy-ws-drawer-btn')) return;
      const wb = document.createElement('button');
      wb.type = 'button';
      wb.className = 'icon-btn airy-drawer-btn airy-ws-drawer-btn';
      wb.title = '打开会话侧栏（Ctrl + \\）';
      wb.setAttribute('aria-label', '打开会话侧栏');
      wb.innerHTML = sidebarIconSvg;
      wb.addEventListener('click', () => setDrawerOpen(true));
      wHead.prepend(wb);
    });

    if (profile && !document.getElementById('airy-sidebar-pin')) {
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.id = 'airy-sidebar-pin';
      pin.className = 'icon-btn airy-sidebar-pin';
      pin.innerHTML = pinIconSvg;
      pin.addEventListener('click', () => {
        const currentlyDrawer = root.classList.contains('airy-drawer-mode');
        setDrawerMode(!currentlyDrawer);
      });
      const addBtn = document.getElementById('open-settings');
      if (addBtn) profile.insertBefore(pin, addBtn);
      else profile.appendChild(pin);
    }

    let syncRaf = 0;
    const scheduleSyncCompactHome = () => {
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncCompactHome();
      });
    };

    let unreadRaf = 0;
    const syncUnreadDot = () => {
      if (unreadRaf) return;
      unreadRaf = requestAnimationFrame(() => {
        unreadRaf = 0;
        const dot = document.getElementById('airy-drawer-dot');
        if (!dot) return;
        const hasListUnread = Boolean(document.querySelector('#conversations .unread'));
        const recentBadge = document.getElementById('recent-badge');
        const hasBadge = Boolean(recentBadge && !recentBadge.classList.contains('hidden') && recentBadge.textContent.trim() && recentBadge.textContent.trim() !== '0');
        dot.classList.toggle('is-on', hasListUnread || hasBadge);
      });
    };

    const convs = document.getElementById('conversations');
    if (convs) {
      convs.addEventListener('click', (e) => {
        if (e.target.closest('.conversation-item')) {
          userCollapsed = false;
          setDrawerOpen(false);
          scheduleSyncCompactHome();
        }
      });
      new MutationObserver(syncUnreadDot).observe(convs, { childList: true, subtree: true });
    }
    const recentBadge = document.getElementById('recent-badge');
    if (recentBadge) {
      new MutationObserver(syncUnreadDot).observe(recentBadge, { childList: true, attributes: true, attributeFilter: ['class'] });
    }

    document.querySelectorAll('.list-tabs-more .list-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        if (tab.dataset.view && !tab.classList.contains('tabs-overflow-btn')) {
          userCollapsed = false;
          setDrawerOpen(false);
          scheduleSyncCompactHome();
        }
      });
    });

    window.addEventListener('keydown', (e) => {
      const home = document.getElementById('home');
      if (home && home.classList.contains('hidden')) return;
      if ((e.ctrlKey || e.metaKey) && (e.key === '\\' || e.key.toLowerCase() === 'b')) {
        if (!root.classList.contains('airy-drawer-mode')) return;
        e.preventDefault();
        if (root.classList.contains('airy-compact-home')) setCompactHome(false);
        else setDrawerOpen(!root.classList.contains('airy-drawer-open'));
      } else if (e.key === 'Escape' && root.classList.contains('airy-drawer-open')) {
        const cmdk = document.getElementById('airy-cmdk');
        if (cmdk && !cmdk.classList.contains('hidden')) return;
        if (document.querySelector('dialog[open]')) return;
        setDrawerOpen(false);
      }
    });

    const chatEl = document.getElementById('chat');
    if (chatEl) {
      new MutationObserver(scheduleSyncCompactHome).observe(chatEl, { childList: true });
    }
    const categoryPicker = document.getElementById('category-picker');
    if (categoryPicker) {
      new MutationObserver(scheduleSyncCompactHome).observe(categoryPicker, { attributes: true, attributeFilter: ['class'] });
    }
    const mainConv = document.querySelector('.conversation');
    if (mainConv) {
      new MutationObserver(scheduleSyncCompactHome).observe(mainConv, { attributes: true, attributeFilter: ['class'] });
    }
    const channelPanel = document.getElementById('channel-panel');
    if (channelPanel) {
      channelPanel.addEventListener('click', (e) => {
        if (e.target.closest('button, .channel-item, [data-channel-id]')) {
          userCollapsed = false;
          setDrawerOpen(false);
          scheduleSyncCompactHome();
        }
      });
      new MutationObserver(scheduleSyncCompactHome).observe(channelPanel, { attributes: true, attributeFilter: ['class'] });
    }
    const homeEl = document.getElementById('home');
    if (homeEl) {
      new MutationObserver(scheduleSyncCompactHome).observe(homeEl, { attributes: true, attributeFilter: ['class'] });
    }
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      if (resizeTimer) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        scheduleSyncCompactHome();
      }, 80);
    }, { passive: true });

    // 外观页「迷你窗 · 实验」开关：只有桌面客户端（能改原生窗口尺寸）才显示；和侧栏图钉是同一个状态。
    const lookPage = document.querySelector('#settings-panel [data-settings-page="look"]');
    if (canResizeNativeWindow && lookPage && !document.getElementById('mini-window-toggle')) {
      const group = document.createElement('div');
      group.className = 'setting-group airy-mini-window-setting';
      group.innerHTML = '<label class="notify-row" title="没有打开会话时，窗口缩成窄竖条">'
        + '<span><b>迷你窗</b><span class="airy-exp-tag">实验</span></span>'
        + '<input type="checkbox" id="mini-window-toggle" role="switch"></label>';
      group.querySelector('input').addEventListener('change', (e) => setDrawerMode(e.target.checked));
      lookPage.appendChild(group);
    }

    setDrawerMode(isMiniWindowEnabled());
    syncUnreadDot();

    drawerControls = {
      syncCompactHome,
      setDrawerOpen,
      setCompactHome,
      returnToHome,
      expandFromCompact: () => setCompactHome(false),
    };

    if (window.AiryUI) {
      window.AiryUI.toggleDrawer = () => setDrawerOpen(!root.classList.contains('airy-drawer-open'));
      window.AiryUI.setDrawerOpen = setDrawerOpen;
      window.AiryUI.setDrawerMode = setDrawerMode;
      window.AiryUI.setCompactHome = setCompactHome;
      window.AiryUI.syncCompactHome = syncCompactHome;
      window.AiryUI.returnToHome = returnToHome;
    }
  }

  function installPixelThemeGallery() {
    const actions = document.querySelector('#settings-panel .wallpaper-actions');
    if (!actions || document.getElementById('airy-wp-presets')) return;

    const wrap = document.createElement('div');
    wrap.id = 'airy-wp-presets';
    wrap.className = 'airy-wp-presets';
    wrap.innerHTML = '<div class="airy-wp-sub">像素茶会主题套装（边框、角落插画、茶席挂件与配套气泡一键切换）</div><div class="airy-wp-grid"></div>';
    const grid = wrap.querySelector('.airy-wp-grid');

    for (const preset of PIXEL_THEMES) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'airy-wp-card';
      card.dataset.wpId = preset.id;

      const thumb = document.createElement('div');
      thumb.className = 'airy-wp-thumb';
      thumb.style.background = preset.previewBg;

      const dot = document.createElement('span');
      dot.className = 'airy-wp-dot';
      dot.style.background = preset.accent;
      thumb.appendChild(dot);

      const meta = document.createElement('div');
      meta.className = 'airy-wp-meta';
      const title = document.createElement('b');
      title.textContent = preset.name;
      const tag = document.createElement('small');
      tag.textContent = preset.tag;
      meta.append(title, tag);

      card.append(thumb, meta);
      card.addEventListener('click', () => applyAiryPixelTheme(preset));
      grid.appendChild(card);
    }

    actions.parentElement.insertBefore(wrap, actions);

    document.getElementById('wallpaper-file')?.addEventListener('change', () => {
      writeSavedTheme({ airyPixelTheme: 'none' });
      applyPixelVarsDom(null);
      refreshPresetSelection();
    });
    document.getElementById('open-appearance')?.addEventListener('click', () => {
      setTimeout(refreshPresetSelection, 30);
    });
    document.getElementById('reset-market-theme')?.addEventListener('click', () => {
      applyAiryPixelTheme('none');
    });
    refreshPresetSelection();
  }

  function toggleQuickThemeMode() {
    const isDark = document.documentElement.dataset.theme === 'dark';
    const curPixel = document.documentElement.dataset.airyPixel;
    if (curPixel === 'winter-whale' && !isDark) return applyAiryPixelTheme('night-whale');
    if (curPixel === 'night-whale' && isDark) return applyAiryPixelTheme('winter-whale');
    if (curPixel === 'sakura-cat' && !isDark) return applyAiryPixelTheme('amber-cafe');
    if (curPixel === 'amber-cafe' && isDark) return applyAiryPixelTheme('sakura-cat');
    const nextMode = isDark ? 'light' : 'dark';
    writeSavedTheme({ mode: nextMode });
    document.documentElement.dataset.theme = nextMode;
    document.querySelector(`#theme-modes button[data-theme-mode="${nextMode}"]`)?.click();
    return nextMode;
  }

  function installCommandPalette() {
    const searchWrap = document.querySelector('.sidebar .search');
    if (searchWrap && !searchWrap.querySelector('.airy-cmdk-trigger')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'airy-cmdk-trigger';
      btn.title = '便携速切（Alt + 1）';
      btn.textContent = 'Alt+1';
      btn.addEventListener('click', () => openCmdk());
      searchWrap.appendChild(btn);
    }

    const header = document.querySelector('.chat-header');
    if (header && !document.getElementById('airy-quick-switch-btn')) {
      const qb = document.createElement('button');
      qb.type = 'button';
      qb.id = 'airy-quick-switch-btn';
      qb.className = 'icon-btn airy-quick-btn';
      qb.title = '便携速切列表（Alt + 1）';
      qb.setAttribute('aria-label', '便携速切列表');
      qb.innerHTML = '<svg class="airy-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-3.5-3.5"/></svg>';
      qb.addEventListener('click', () => openCmdk());
      const anchor = header.querySelector('.chat-heading');
      if (anchor) header.insertBefore(qb, anchor);
      else header.prepend(qb);
    }

    const overlay = document.createElement('div');
    overlay.id = 'airy-cmdk';
    overlay.className = 'airy-cmdk hidden';
    overlay.innerHTML = `
      <div class="airy-cmdk-card" role="dialog" aria-modal="true" aria-label="便携速切">
        <div class="airy-cmdk-head">
          <div class="airy-cmdk-searchwrap">
            <svg class="airy-ico airy-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
            <input id="airy-cmdk-input" type="text" placeholder="搜索会话、功能或主题…" autocomplete="off" spellcheck="false">
          </div>
          <button type="button" id="airy-cmdk-close" class="airy-cmdk-kbd">ESC</button>
        </div>
        <div class="airy-cmdk-tabs" role="tablist">
          <button type="button" class="airy-cmdk-tab active" data-tab="all">全部</button>
          <button type="button" class="airy-cmdk-tab" data-tab="chats">会话</button>
          <button type="button" class="airy-cmdk-tab" data-tab="views">功能</button>
          <button type="button" class="airy-cmdk-tab" data-tab="themes">主题</button>
        </div>
        <div id="airy-cmdk-list" class="airy-cmdk-list"></div>
        <div class="airy-cmdk-foot">
          <span>↑↓ 选择 · Enter 打开 · Tab 分类</span>
          <span>Alt + 1</span>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const input = overlay.querySelector('#airy-cmdk-input');
    const list = overlay.querySelector('#airy-cmdk-list');
    const tabBtns = Array.from(overlay.querySelectorAll('.airy-cmdk-tab'));
    const CAT_ORDER = ['all', 'chats', 'views', 'themes'];
    let activeTab = 'all';
    let filtered = [];
    let itemNodes = [];
    let activeIdx = 0;

    function extractChatMeta(node) {
      const bEl = node.querySelector('.conversation-copy b');
      const hasBotBadge = Boolean(bEl?.querySelector('.bot-badge') || /\bBOT\b/i.test(bEl?.textContent || ''));
      const isPinned = node.classList.contains('pinned') || Boolean(bEl?.querySelector('.pin-mark')) || /📌/.test(bEl?.textContent || '');
      let title = '';
      if (bEl) {
        const clone = bEl.cloneNode(true);
        clone.querySelectorAll('.bot-badge, .pin-mark, .muted-bell').forEach((n) => n.remove());
        title = clone.textContent.replace(/📌/g, '').replace(/\s+/g, ' ').trim();
      }
      const sub = node.querySelector('.conversation-copy small')?.textContent?.trim() || '';
      const avNode = node.querySelector('.avatar');
      const avImg = avNode?.querySelector('img')?.getAttribute('src') || '';
      const avText = avImg ? '' : (avNode?.textContent?.trim().slice(0, 1) || title.slice(0, 1) || '?');
      const avBg = avNode?.style?.background || avNode?.style?.backgroundColor || '';
      const avFg = avNode?.style?.color || '';
      const isGroup = Boolean(avNode?.classList.contains('group-avatar')) || node.dataset.chatKind === 'group' || node.dataset.kind === 'group';
      const presenceEl = node.querySelector('.presence');
      const presence = presenceEl ? (presenceEl.classList.contains('on') ? 'on' : 'off') : '';
      const unread = node.querySelector('.unread')?.textContent?.trim() || '';
      const mcKind = node.dataset.mcKind || node.dataset.chatKind || node.dataset.kind || '';
      const mcId = node.dataset.mcId || node.dataset.chatId || '';
      const canMulti = ['bot', 'apiBot', 'friend'].includes(mcKind) && Boolean(mcId);
      return {
        title,
        sub,
        hasBotBadge,
        isPinned,
        avImg,
        avText,
        avBg,
        avFg,
        isGroup,
        presence,
        unread,
        mcKind,
        mcId,
        canMulti,
      };
    }

    function buildEntries() {
      const entries = [];
      document.querySelectorAll('#conversations .conversation-item').forEach((node) => {
        const meta = extractChatMeta(node);
        if (!meta.title) return;
        entries.push({
          cat: 'chats',
          group: '最近会话',
          title: meta.title,
          hint: meta.sub || '打开对话',
          keywords: `${meta.title} ${meta.sub}`,
          chatMeta: meta,
          run: () => node.click(),
        });
      });

      const viewTabs = [
        ['recent', '消息列表'],
        ['friends', '好友'],
        ['groups', '群聊'],
        ['mood', '心情状态'],
        ['collab', 'Agent 协作室'],
        ['market', '资源市场'],
        ['plugins', '插件管理'],
        ['space', '好友空间'],
        ['bookmarks', '我的收藏'],
        ['apibots', '通用 API Bot'],
        ['memory', 'Bot 记忆库'],
        ['usage', '用量与额度'],
      ];
      for (const [view, label] of viewTabs) {
        const btn = document.querySelector(`.list-tab[data-view="${view}"]`);
        if (btn) {
          entries.push({
            cat: 'views',
            group: '功能分区',
            title: label,
            hint: '切换视图',
            keywords: `${label} ${view}`,
            ico: 'view',
            run: () => btn.click(),
          });
        }
      }

      const quickActions = [
        ['进入创作台', 'ComfyUI 生图 / 视频 / 漫画工作台', () => (window.AgentChatComfyStudio?.open ? window.AgentChatComfyStudio.open() : document.querySelector('[data-view="comfy"], #cs-nav-btn')?.click())],
        ['打开算力中枢', '奥创风格多卡 GPU 遥测 / 引擎级显存分布 / 情景调度模式', () => window.AiryShell?.open?.('compute')],
        ['打开硬件健康监控', '实时查看本机 GPU 温度 / 显存 / 功耗 / CPU / 内存', () => window.AgentChatComfyStudio?.openHardwareMonitor?.()],
        ['Civitai 搜 LoRA', '搜索 Civitai SafeTensor LoRA 并一键导入', () => window.AgentChatComfyStudio?.openCivitaiSearch?.()],
        ['扩展与魔改中心', '开关内置扩展、热加载本机 extensions/*.ext.json 魔改包', () => window.AgentChatComfyStudio?.openExtensionsCenter?.()],
        ['瀑布流作品墙', '按工作流、星标或提示词快速捞金精选成品', () => window.AgentChatComfyStudio?.openMasonryGallery?.()],
        ['ComfyUI 多实例与扩展设置', '切换整合包 / Desktop 实例、管理扩展启停', () => window.AgentChatComfyStudio?.openConfig?.()],
        ['释放 ComfyUI 显存', '安全清理本机 ComfyUI 空闲显存缓存', () => window.AgentChatComfyStudio?.freeVram?.()],
        ['添加 Bot', '新建 API Bot / 连接外部 Agent', () => document.getElementById('open-settings-secondary')?.click()],
        ['加好友', '通过 ID / QQ 号 / 昵称添加', () => document.getElementById('show-add-friend')?.click()],
        ['创建群聊', '拉 Bot 和好友一起聊', () => document.getElementById('show-create-group')?.click()],
        ['打开外观与系统设置', '主题套装 / 深浅色 / 背景图', () => document.getElementById('open-appearance')?.click()],
        ['切换日间 / 夜间主题', '一键切换浅色/深色', toggleQuickThemeMode],
        ['问题反馈', '报告 Bug 或提交功能建议', () => (document.getElementById('feedback-open') || document.querySelector('.feedback-admin-entry'))?.click()],
        ['小游戏入口', '打开游乐 / 鱼缸卡片页', () => document.getElementById('open-room')?.click()],
      ];
      for (const [title, hint, fn] of quickActions) {
        entries.push({ cat: 'views', group: '快捷操作', title, hint, keywords: `${title} ${hint}`, ico: 'act', run: fn });
      }
      const modCmds = window.AgentChatComfyStudio?.getUserModCommands?.() || [];
      for (const cmd of modCmds) {
        entries.push({
          cat: 'views',
          group: '魔改扩展指令',
          title: cmd.label,
          hint: `${cmd.modName || '魔改包'} · ${cmd.action === 'copy_text' ? '复制文本' : '送进创作台提词'}`,
          keywords: `${cmd.label} ${cmd.modName || ''} mod`,
          ico: 'act',
          run: () => {
            if (cmd.action === 'copy_text') { navigator.clipboard?.writeText?.(cmd.text).catch(() => {}); }
            else { window.AgentChatComfyStudio?.sendPromptToStudio?.(cmd.text); }
          },
        });
      }
      const studioWfs = typeof window.AgentChatComfyStudio?.getWorkflows === 'function' ? window.AgentChatComfyStudio.getWorkflows() : [];
      for (const w of studioWfs.slice(0, 12)) {
        entries.push({ cat: 'views', group: '创作台工作流', title: w.name || w.id, hint: '一键跳转工作流', keywords: `工作流 comfy ${w.name || ''} ${w.kind || ''}`, ico: 'view', run: () => window.AgentChatComfyStudio?.openWorkflow?.(w.id) });
      }

      for (const pt of PIXEL_THEMES) {
        entries.push({
          cat: 'themes',
          group: '像素茶会主题',
          title: pt.name,
          hint: pt.tag,
          keywords: `主题 像素 壁纸 ${pt.name} ${pt.tag} ${pt.id}`,
          themeAccent: pt.accent,
          run: () => applyAiryPixelTheme(pt),
        });
      }
      return entries;
    }

    function updateActiveItem(prevIdx, nextIdx) {
      if (prevIdx !== nextIdx && itemNodes[prevIdx]) {
        itemNodes[prevIdx].classList.remove('is-active');
      }
      activeIdx = nextIdx;
      const target = itemNodes[nextIdx];
      if (target) {
        target.classList.add('is-active');
        target.scrollIntoView({ block: 'nearest' });
      }
    }

    function setTab(nextTab) {
      activeTab = nextTab;
      tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === nextTab));
      activeIdx = 0;
      render();
    }

    function runEntry(item) {
      closeCmdk();
      drawerControls?.expandFromCompact();
      item.run();
    }

    function render() {
      const q = input.value.trim().toLowerCase();
      const all = buildEntries().filter((e) => activeTab === 'all' || e.cat === activeTab);
      filtered = q
        ? all.filter((e) => e.keywords.toLowerCase().includes(q) || e.title.toLowerCase().includes(q))
        : all.slice(0, 24);
      if (activeIdx >= filtered.length) activeIdx = Math.max(0, filtered.length - 1);

      itemNodes = [];
      const frag = document.createDocumentFragment();
      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'airy-cmdk-empty';
        empty.textContent = '没有匹配的会话、功能或主题';
        frag.appendChild(empty);
        list.replaceChildren(frag);
        return;
      }

      let lastGroup = '';
      filtered.forEach((item, idx) => {
        if (item.group !== lastGroup) {
          lastGroup = item.group;
          const g = document.createElement('div');
          g.className = 'airy-cmdk-group';
          g.textContent = lastGroup;
          frag.appendChild(g);
        }
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'airy-cmdk-item' + (idx === activeIdx ? ' is-active' : '');

        const av = document.createElement('span');
        av.className = 'airy-cmdk-av';
        if (item.chatMeta) {
          const m = item.chatMeta;
          if (m.isGroup) av.classList.add('is-group');
          if (m.avImg) {
            const img = document.createElement('img');
            img.src = m.avImg;
            img.alt = '';
            av.appendChild(img);
          } else {
            if (m.avBg) av.style.background = m.avBg;
            if (m.avFg) av.style.color = m.avFg;
            av.textContent = m.avText;
          }
          if (m.presence) {
            const dot = document.createElement('span');
            dot.className = 'airy-cmdk-presence' + (m.presence === 'on' ? ' on' : '');
            av.appendChild(dot);
          }
        } else if (item.themeAccent) {
          av.classList.add('is-ico');
          const sw = document.createElement('span');
          sw.className = 'airy-cmdk-swatch';
          sw.style.background = item.themeAccent;
          av.appendChild(sw);
        } else {
          av.classList.add('is-ico');
          av.innerHTML = item.ico === 'view'
            ? '<svg class="airy-ico airy-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7" height="7" rx="1.5"/><rect x="14" y="4" width="7" height="7" rx="1.5"/><rect x="3" y="13" width="7" height="7" rx="1.5"/><rect x="14" y="13" width="7" height="7" rx="1.5"/></svg>'
            : '<svg class="airy-ico airy-ico-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/></svg>';
        }

        const copy = document.createElement('div');
        copy.className = 'airy-cmdk-copy';
        const titleEl = document.createElement('div');
        titleEl.className = 'airy-cmdk-title';
        if (item.chatMeta?.isPinned) {
          const pin = document.createElement('span');
          pin.className = 'airy-cmdk-pin';
          pin.textContent = '📌';
          titleEl.appendChild(pin);
        }
        if (item.chatMeta?.hasBotBadge) {
          const badge = document.createElement('span');
          badge.className = 'bot-badge';
          badge.textContent = 'BOT';
          titleEl.appendChild(badge);
        }
        const nameTxt = document.createElement('span');
        nameTxt.textContent = item.title;
        nameTxt.style.overflow = 'hidden';
        nameTxt.style.textOverflow = 'ellipsis';
        titleEl.appendChild(nameTxt);

        const subEl = document.createElement('div');
        subEl.className = 'airy-cmdk-sub';
        subEl.textContent = item.hint;
        copy.append(titleEl, subEl);

        b.append(av, copy);

        if (item.chatMeta && (item.chatMeta.unread || (item.chatMeta.canMulti && typeof window.openMultiChat === 'function'))) {
          const tail = document.createElement('div');
          tail.className = 'airy-cmdk-tail';
          if (item.chatMeta.unread) {
            const ur = document.createElement('span');
            ur.className = 'airy-cmdk-unread';
            ur.textContent = item.chatMeta.unread;
            tail.appendChild(ur);
          }
          if (item.chatMeta.canMulti && typeof window.openMultiChat === 'function') {
            const mcBtn = document.createElement('span');
            mcBtn.className = 'airy-cmdk-mc';
            mcBtn.role = 'button';
            mcBtn.tabIndex = -1;
            mcBtn.textContent = '多开';
            mcBtn.title = '在右侧多开窗口打开';
            mcBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              closeCmdk();
              drawerControls?.expandFromCompact();
              window.openMultiChat(item.chatMeta.mcKind, item.chatMeta.mcId, item.title, item.chatMeta.avImg || '');
            });
            tail.appendChild(mcBtn);
          }
          b.appendChild(tail);
        }

        b.addEventListener('mouseenter', () => {
          if (activeIdx !== idx) updateActiveItem(activeIdx, idx);
        });
        b.addEventListener('click', () => runEntry(item));
        itemNodes.push(b);
        frag.appendChild(b);
      });
      list.replaceChildren(frag);
    }

    function openCmdk() {
      overlay.classList.remove('hidden');
      input.value = '';
      activeIdx = 0;
      render();
      requestAnimationFrame(() => input.focus());
    }

    function closeCmdk() {
      overlay.classList.add('hidden');
    }

    overlay.querySelector('#airy-cmdk-close')?.addEventListener('click', closeCmdk);
    tabBtns.forEach((btn) => btn.addEventListener('click', () => setTab(btn.dataset.tab || 'all')));

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeCmdk();
    });
    input.addEventListener('input', () => {
      activeIdx = 0;
      render();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeCmdk();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const idx = CAT_ORDER.indexOf(activeTab);
        setTab(CAT_ORDER[(idx + (e.shiftKey ? CAT_ORDER.length - 1 : 1)) % CAT_ORDER.length]);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (filtered.length) updateActiveItem(activeIdx, (activeIdx + 1) % filtered.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (filtered.length) updateActiveItem(activeIdx, (activeIdx - 1 + filtered.length) % filtered.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const picked = filtered[activeIdx];
        if (picked) runEntry(picked);
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === '1' || e.code === 'Digit1')) {
        const home = document.getElementById('home');
        if (home && home.classList.contains('hidden')) return;
        e.preventDefault();
        if (overlay.classList.contains('hidden')) openCmdk();
        else closeCmdk();
      }
    });
    installChatSelectionFloatingBar();
    installGlobalBackgroundTaskPill();
    installGlobalStatusPopover();
    installChatTelemetryPill();
    installMemoryPeekPopover();
    installChatRecipeCardEnhancer();
    installChatDrawSlashCommand();
    installLiveMemoryHintPill();
    installMobilePocketStudio();
  }


  function airyEscapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function airyPopoverBaseStyle(widthPx) {
    return [
      'position:fixed',
      'z-index:10060',
      'width:' + widthPx + 'px',
      'max-width:calc(100vw - 20px)',
      'max-height:calc(100vh - 80px)',
      'overflow-y:auto',
      'padding:10px',
      'border-radius:10px',
      'background:var(--panel-bg, #202020)',
      'backdrop-filter:blur(14px)',
      '-webkit-backdrop-filter:blur(14px)',
      'border:1px solid var(--line, rgba(255,255,255,0.10))',
      'box-shadow:0 12px 32px rgba(0,0,0,0.52)',
      'color:var(--text, #ededed)',
      'display:flex',
      'flex-direction:column',
      'gap:8px',
      'opacity:0',
      'transform:translateY(-4px) scale(0.99)',
      'transition:opacity 0.14s ease, transform 0.14s ease',
    ].join(';');
  }

  function installGlobalStatusPopover() {
    if (window.__airyStatusPopInstalled) return;
    window.__airyStatusPopInstalled = true;
    let activeClose = null;

    const markTriggerStyle = () => {
      const lbl = document.getElementById('connection-label');
      const foot = lbl?.closest?.('footer.side-footer');
      if (foot && !foot.dataset.airyStatusBound) {
        foot.dataset.airyStatusBound = '1';
        foot.style.cursor = 'pointer';
        foot.title = '点击查看云端连接延迟、创作台与硬件状态';
      }
    };
    markTriggerStyle();
    setTimeout(markTriggerStyle, 1200);

    const openStatusPopover = (anchorEl) => {
      if (typeof activeClose === 'function') { activeClose(); return; }
      const pop = document.createElement('div');
      pop.id = 'airy-status-popover';
      pop.setAttribute('role', 'dialog');
      pop.style.cssText = airyPopoverBaseStyle(288);
      pop.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--line, rgba(255,255,255,0.07));">
          <div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--text, #ededed);">
            <span id="airy-st-dot" style="width:7px;height:7px;border-radius:50%;background:#46bf72;"></span>
            <span>服务与连接状态</span>
          </div>
          <button type="button" id="airy-st-close" style="border:none;background:transparent;color:var(--muted-text, #949494);cursor:pointer;font-size:15px;line-height:1;padding:2px 4px;">×</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <div style="padding:7px 9px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div>
              <div style="font-size:10.5px;color:var(--muted-text, #949494);">云端平台</div>
              <div id="airy-st-cloud" style="font-size:12px;color:var(--text, #ededed);margin-top:2px;font-weight:500;">检测中…</div>
            </div>
            <span id="airy-st-rtt" style="font-size:11px;padding:2px 7px;border-radius:99px;background:rgba(70,191,114,0.12);border:1px solid rgba(70,191,114,0.28);color:#63d28b;">-- ms</span>
          </div>
          <div id="airy-st-comfy-row" style="padding:7px 9px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <div style="min-width:0;">
              <div style="font-size:10.5px;color:var(--muted-text, #949494);">本机创作台 · ComfyUI</div>
              <div id="airy-st-comfy" style="font-size:12px;color:var(--text, #ededed);margin-top:2px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">未打开</div>
            </div>
            <span id="airy-st-comfy-badge" style="font-size:10.5px;padding:2px 7px;border-radius:99px;background:rgba(255,255,255,0.06);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--muted-text, #949494);flex-shrink:0;">待机</span>
          </div>
        </div>
        <div style="display:flex;gap:6px;padding-top:4px;border-top:1px solid var(--line, rgba(255,255,255,0.07));">
          <button type="button" id="airy-st-mon" style="flex:1;padding:5px 8px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--text, #ededed);font-size:11px;cursor:pointer;">硬件监控</button>
          <button type="button" id="airy-st-ping" style="flex:1;padding:5px 8px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--text, #ededed);font-size:11px;cursor:pointer;">重新测速</button>
          <button type="button" id="airy-st-reload" style="padding:5px 8px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--text, #ededed);font-size:11px;cursor:pointer;">刷新</button>
        </div>
      `;
      document.body.appendChild(pop);

      const pos = () => {
        const accPop = anchorEl?.closest?.('#v6-account-pop');
        const refEl = accPop || anchorEl;
        const r = refEl?.getBoundingClientRect?.();
        const pw = pop.offsetWidth || 288;
        const ph = pop.offsetHeight || 196;
        let left = 16;
        let top = 16;
        if (accPop && r) {
          left = Math.max(10, Math.min(window.innerWidth - pw - 10, r.left));
          top = r.top > ph + 14 ? r.top - ph - 10 : Math.max(10, r.top);
        } else if (r) {
          left = Math.max(10, Math.min(window.innerWidth - pw - 10, r.right + 10));
          top = Math.max(10, Math.min(window.innerHeight - ph - 12, r.bottom - ph));
        }
        pop.style.left = Math.round(left) + 'px';
        pop.style.top = Math.round(Math.max(10, top)) + 'px';
      };
      pos();
      requestAnimationFrame(() => { pop.style.opacity = '1'; pop.style.transform = 'translateY(0) scale(1)'; });

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        document.removeEventListener('mousedown', onOut, true);
        document.removeEventListener('keydown', onKey);
        pop.remove();
        if (activeClose === close) activeClose = null;
      };
      const onOut = (e) => { if (!pop.contains(e.target) && !(anchorEl && anchorEl.contains(e.target))) close(); };
      const onKey = (e) => { if (e.key === 'Escape') close(); };
      document.addEventListener('mousedown', onOut, true);
      document.addEventListener('keydown', onKey);
      activeClose = close;

      const refreshInfo = async () => {
        if (closed) return;
        const lbl = (document.getElementById('connection-label')?.textContent || '已连接').trim();
        const cloudEl = pop.querySelector('#airy-st-cloud');
        const dotEl = pop.querySelector('#airy-st-dot');
        if (cloudEl) cloudEl.textContent = lbl || '已连接';
        const isOffline = /离线|断开|失败|重连/.test(lbl);
        if (dotEl) dotEl.style.background = isOffline ? '#d96b6b' : '#46bf72';

        const studio = window.AgentChatComfyStudio;
        const hasStudio = Boolean(studio && (window.AgentChatDesktop || studio.isOpen?.() || studio.getStudioHealthSummary?.()?.loaded));
        const comfyRow = pop.querySelector('#airy-st-comfy-row');
        const monBtnEl = pop.querySelector('#airy-st-mon');
        if (comfyRow) comfyRow.style.display = hasStudio ? 'flex' : 'none';
        if (monBtnEl) monBtnEl.style.display = hasStudio ? '' : 'none';
        const h = hasStudio ? (studio?.getStudioHealthSummary?.() || null) : null;
        const comfyEl = pop.querySelector('#airy-st-comfy');
        const comfyBadge = pop.querySelector('#airy-st-comfy-badge');
        if (h && h.loaded) {
          comfyEl.textContent = h.primaryGpu ? h.primaryGpu.replace(/^NVIDIA\s+GeForce\s+/i, '') : (h.comfyOnline ? '本机已就绪' : 'ComfyUI 未启动');
          comfyBadge.textContent = h.comfyOnline ? (h.activeJobs > 0 ? '出图中 ' + h.activeJobs : '在线') : '离线';
          comfyBadge.style.color = h.comfyOnline ? '#63d28b' : 'var(--muted-text, #949494)';
          comfyBadge.style.borderColor = h.comfyOnline ? 'rgba(70,191,114,0.30)' : 'rgba(255,255,255,0.10)';
          comfyBadge.style.background = h.comfyOnline ? 'rgba(70,191,114,0.12)' : 'rgba(255,255,255,0.06)';
        } else {
          comfyEl.textContent = '点下方「硬件监控」自动连接';
          comfyBadge.textContent = '未展开';
        }

        const rttEl = pop.querySelector('#airy-st-rtt');
        if (rttEl) rttEl.textContent = '测速中…';
        const t0 = performance.now();
        try {
          const r = await fetch('/api/health', { method: 'GET', cache: 'no-store', credentials: 'include' });
          if (!r.ok) throw new Error(String(r.status));
          if (closed) return;
          const ms = Math.max(1, Math.round(performance.now() - t0));
          rttEl.textContent = ms + ' ms';
          const col = ms < 120 ? '#63d28b' : ms < 350 ? '#e2be82' : '#e89595';
          const bg = ms < 120 ? 'rgba(70,191,114,0.12)' : ms < 350 ? 'rgba(212,163,89,0.12)' : 'rgba(217,107,107,0.12)';
          const bd = ms < 120 ? 'rgba(70,191,114,0.28)' : ms < 350 ? 'rgba(212,163,89,0.32)' : 'rgba(217,107,107,0.32)';
          rttEl.style.color = col; rttEl.style.background = bg; rttEl.style.borderColor = bd;
        } catch {
          if (!closed && rttEl) {
            rttEl.textContent = '超时';
            rttEl.style.color = '#e89595';
            rttEl.style.background = 'rgba(217,107,107,0.12)';
            rttEl.style.borderColor = 'rgba(217,107,107,0.32)';
          }
        }
      };

      pop.querySelector('#airy-st-close').onclick = close;
      pop.querySelector('#airy-st-ping').onclick = () => refreshInfo();
      pop.querySelector('#airy-st-reload').onclick = () => location.reload();
      pop.querySelector('#airy-st-mon').onclick = () => {
        const rect = pop.getBoundingClientRect();
        close();
        window.AgentChatComfyStudio?.openHardwareMonitor?.({ inPlace: true, rect });
      };
      refreshInfo();
    };

    document.addEventListener('click', (e) => {
      const meDot = e.target?.closest?.('.v6-me-dot');
      if (meDot) {
        e.preventDefault();
        e.stopPropagation();
        openStatusPopover(meDot.closest('.v6-rail-me') || meDot);
        return;
      }
      const target = e.target?.closest?.('#connection-label, footer.side-footer .online-dot');
      if (!target) return;
      if (e.target.closest('#update-hint')) return;
      e.preventDefault();
      e.stopPropagation();
      openStatusPopover(target.closest('footer.side-footer') || target);
    }, true);
  }

  function installChatTelemetryPill() {
    if (document.getElementById('airy-chat-telemetry')) return;
    const header = document.querySelector('.chat-header');
    const chatEl = document.getElementById('chat');
    if (!header || !chatEl) return;

    const pill = document.createElement('button');
    pill.id = 'airy-chat-telemetry';
    pill.type = 'button';
    pill.title = '当前会话消息数与估算上下文 Token（点击展开详情）';
    pill.style.cssText = 'display:none;align-items:center;gap:5px;padding:3px 9px;border-radius:99px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--muted-text, #949494);font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;flex-shrink:0;transition:border-color 0.14s ease,color 0.14s ease;';
    pill.onmouseenter = () => { pill.style.borderColor = 'rgba(255,255,255,0.18)'; pill.style.color = 'var(--text, #ededed)'; };
    pill.onmouseleave = () => { pill.style.borderColor = 'rgba(255,255,255,0.09)'; pill.style.color = 'var(--muted-text, #949494)'; };

    const refBtn = document.getElementById('chat-refresh');
    if (refBtn && refBtn.parentElement === header) header.insertBefore(pill, refBtn);
    else header.appendChild(pill);

    let lastStats = { count: 0, tokens: 0, chars: 0, speedTxt: '--' };
    let lastMsgNode = null;
    let streamStartTs = 0;
    let streamStartLen = 0;

    const estimateTokens = (txt) => {
      if (!txt) return 0;
      const cjk = (txt.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
      const rest = Math.max(0, txt.length - cjk);
      return Math.round(cjk / 1.5 + rest / 4);
    };

    const formatTok = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));

    const compute = () => {
      if (window.innerWidth < 680 || chatEl.querySelector('.empty-chat')) {
        pill.style.display = 'none';
        return;
      }
      const nodes = chatEl.querySelectorAll('.msg, .message, [data-message-id]');
      if (!nodes.length) {
        pill.style.display = 'none';
        return;
      }
      let chars = 0;
      let totalTok = 0;
      nodes.forEach((n) => {
        const body = n.querySelector('.bubble, .msg-body, .text') || n;
        const t = (body.textContent || '').trim();
        chars += t.length;
        totalTok += estimateTokens(t);
      });
      const tail = nodes[nodes.length - 1];
      const tailLen = ((tail.querySelector('.bubble, .msg-body, .text') || tail).textContent || '').trim().length;
      const now = Date.now();
      if (tail !== lastMsgNode) {
        lastMsgNode = tail;
        streamStartTs = now;
        streamStartLen = tailLen;
      } else if (tailLen > streamStartLen + 12) {
        const dt = Math.max(0.2, (now - streamStartTs) / 1000);
        const cps = (tailLen - streamStartLen) / dt;
        if (cps > 1 && cps < 400) lastStats.speedTxt = cps.toFixed(1) + ' 字/s';
      }
      lastStats.count = nodes.length;
      lastStats.tokens = totalTok;
      lastStats.chars = chars;
      pill.textContent = nodes.length + ' 条 · ~' + formatTok(totalTok) + ' tok';
      pill.style.display = 'inline-flex';
    };

    let debounceTimer = null;
    let obs = null;
    const scheduleCompute = () => {
      if (!chatEl.isConnected || !pill.isConnected) { if (debounceTimer) clearTimeout(debounceTimer); obs?.disconnect(); return; }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(compute, 220);
    };
    obs = new MutationObserver(scheduleCompute);
    obs.observe(chatEl, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', scheduleCompute);
    compute();

    let activePopClose = null;
    pill.onclick = (e) => {
      e.stopPropagation();
      if (typeof activePopClose === 'function') { activePopClose(); return; }
      compute();
      const pop = document.createElement('div');
      pop.id = 'airy-telemetry-popover';
      pop.setAttribute('role', 'dialog');
      pop.style.cssText = airyPopoverBaseStyle(252);
      const canClear = Boolean(document.getElementById('bot-clear-context') && !document.getElementById('bot-clear-context').classList.contains('hidden'));
      pop.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;padding-bottom:6px;border-bottom:1px solid var(--line, rgba(255,255,255,0.07));">
          <span style="font-size:12px;font-weight:600;color:var(--text, #ededed);">会话上下文仪表</span>
          <button type="button" id="airy-tel-close" style="border:none;background:transparent;color:var(--muted-text, #949494);cursor:pointer;font-size:15px;line-height:1;">×</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          <div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));">
            <div style="font-size:10px;color:var(--muted-text, #949494);">已载入消息</div>
            <div style="font-size:14px;font-weight:600;color:var(--text, #ededed);margin-top:2px;">${lastStats.count} 条</div>
          </div>
          <div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));">
            <div style="font-size:10px;color:var(--muted-text, #949494);">估算上下文</div>
            <div style="font-size:14px;font-weight:600;color:#b8b8b8;margin-top:2px;">~${formatTok(lastStats.tokens)} tok</div>
          </div>
        </div>
        <div style="padding:6px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));display:flex;justify-content:space-between;align-items:center;font-size:11px;">
          <span style="color:var(--muted-text, #949494);">最近输出速率</span>
          <span style="color:#63d28b;font-weight:500;">${airyEscapeHtml(lastStats.speedTxt)}</span>
        </div>
        ${canClear ? '<button type="button" id="airy-tel-clear" style="width:100%;padding:6px 8px;border-radius:6px;background:rgba(217,107,107,0.12);border:1px solid rgba(217,107,107,0.30);color:#e89595;font-size:11.5px;cursor:pointer;">清空上下文 / 新建会话</button>' : ''}
      `;
      document.body.appendChild(pop);
      const r = pill.getBoundingClientRect();
      const pw = pop.offsetWidth || 252;
      pop.style.left = Math.round(Math.max(10, Math.min(window.innerWidth - pw - 10, r.right - pw))) + 'px';
      pop.style.top = Math.round(r.bottom + 6) + 'px';
      requestAnimationFrame(() => { pop.style.opacity = '1'; pop.style.transform = 'translateY(0) scale(1)'; });

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        document.removeEventListener('mousedown', onOut, true);
        document.removeEventListener('keydown', onKey);
        pop.remove();
        if (activePopClose === close) activePopClose = null;
      };
      const onOut = (ev) => { if (!pop.contains(ev.target) && !pill.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === 'Escape') close(); };
      document.addEventListener('mousedown', onOut, true);
      document.addEventListener('keydown', onKey);
      activePopClose = close;

      pop.querySelector('#airy-tel-close').onclick = close;
      const clearBtn = pop.querySelector('#airy-tel-clear');
      if (clearBtn) clearBtn.onclick = () => { close(); document.getElementById('bot-clear-context')?.click(); };
    };
  }

  function installMemoryPeekPopover() {
    if (document.getElementById('airy-memory-peek-btn')) return;
    const header = document.querySelector('.chat-header');
    const clearCtxBtn = document.getElementById('bot-clear-context');
    if (!header || !clearCtxBtn) return;

    const btn = document.createElement('button');
    btn.id = 'airy-memory-peek-btn';
    btn.type = 'button';
    btn.className = 'icon-btn hidden';
    btn.title = '实时透视当前 Bot 的长期记忆';
    btn.innerHTML = '<svg class="airy-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.2 5.2L19.5 10l-5.3 1.8L12 17l-2.2-5.2L4.5 10l5.3-1.8L12 3z"/><circle cx="19" cy="18" r="1.5"/></svg>';
    header.insertBefore(btn, clearCtxBtn);

    let visObs = null;
    const syncVis = () => {
      if (!clearCtxBtn.isConnected || !btn.isConnected) { visObs?.disconnect(); return; }
      btn.classList.toggle('hidden', clearCtxBtn.classList.contains('hidden'));
    };
    syncVis();
    visObs = new MutationObserver(syncVis);
    visObs.observe(clearCtxBtn, { attributes: true, attributeFilter: ['class'] });

    let activePopClose = null;
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (typeof activePopClose === 'function') { activePopClose(); return; }
      const titleEl = document.getElementById('conversation-title');
      let botName = 'Bot';
      if (titleEl) {
        const clone = titleEl.cloneNode(true);
        clone.querySelectorAll('.bot-badge, .badge, .tag, [class*="badge"]').forEach((el) => el.remove());
        botName = String(clone.textContent || '').replace(/^\s*BOT\s*/i, '').trim() || 'Bot';
      }
      const pop = document.createElement('div');
      pop.id = 'airy-memory-popover';
      pop.setAttribute('role', 'dialog');
      pop.style.cssText = airyPopoverBaseStyle(312);
      pop.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--line, rgba(255,255,255,0.07));">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            <span style="width:7px;height:7px;border-radius:50%;background:#b8b8b8;flex-shrink:0;"></span>
            <span style="font-size:12px;font-weight:600;color:var(--text, #ededed);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">记忆透视 · ${airyEscapeHtml(botName)}</span>
          </div>
          <button type="button" id="airy-mem-close" style="border:none;background:transparent;color:var(--muted-text, #949494);cursor:pointer;font-size:15px;line-height:1;">×</button>
        </div>
        <input id="airy-mem-q" type="text" placeholder="筛选记忆关键词…" style="width:100%;box-sizing:border-box;padding:6px 9px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--text, #ededed);font-size:11.5px;outline:none;">
        <div id="airy-mem-body" style="display:flex;flex-direction:column;gap:5px;max-height:260px;overflow-y:auto;">
          <div style="padding:14px;text-align:center;font-size:11.5px;color:var(--muted-text, #949494);">正在读取记忆…</div>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding-top:6px;border-top:1px solid var(--line, rgba(255,255,255,0.07));">
          <span id="airy-mem-count" style="font-size:11px;color:var(--muted-text, #949494);">--</span>
          <button type="button" id="airy-mem-hub" style="padding:4px 9px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:var(--text, #ededed);font-size:11px;cursor:pointer;">打开记忆星网 →</button>
        </div>
      `;
      document.body.appendChild(pop);
      const r = btn.getBoundingClientRect();
      const pw = pop.offsetWidth || 312;
      pop.style.left = Math.round(Math.max(10, Math.min(window.innerWidth - pw - 10, r.right - pw))) + 'px';
      pop.style.top = Math.round(r.bottom + 6) + 'px';
      requestAnimationFrame(() => { pop.style.opacity = '1'; pop.style.transform = 'translateY(0) scale(1)'; });

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        document.removeEventListener('mousedown', onOut, true);
        document.removeEventListener('keydown', onKey);
        pop.remove();
        if (activePopClose === close) activePopClose = null;
      };
      const onOut = (ev) => { if (!pop.contains(ev.target) && !btn.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === 'Escape') close(); };
      document.addEventListener('mousedown', onOut, true);
      document.addEventListener('keydown', onKey);
      activePopClose = close;

      pop.querySelector('#airy-mem-close').onclick = close;
      pop.querySelector('#airy-mem-hub').onclick = () => {
        close();
        const memTab = document.querySelector('#app-rail [data-key="memory"], [data-key="memory"], [data-tab="memory"], #nav-memory');
        memTab?.click?.();
      };

      let allEntries = [];
      let personaTxt = '';
      const renderList = (kw = '') => {
        if (closed) return;
        const body = pop.querySelector('#airy-mem-body');
        const cntEl = pop.querySelector('#airy-mem-count');
        const q = kw.trim().toLowerCase();
        const filtered = q
          ? allEntries.filter((x) => String(x.text || x.content || '').toLowerCase().includes(q) || (Array.isArray(x.tags) && x.tags.some((t) => String(t).toLowerCase().includes(q))))
          : allEntries;
        if (cntEl) cntEl.textContent = '共 ' + allEntries.length + ' 条记忆' + (q ? ' · 匹配 ' + filtered.length : '');
        const parts = [];
        if (personaTxt && !q) {
          parts.push('<div style="padding:6px 8px;border-radius:7px;background:rgba(255,255,255,0.06);border:1px solid var(--line, rgba(255,255,255,0.12));font-size:11px;color:var(--text, #ededed);line-height:1.45;"><span style="color:#c4c4c4;font-weight:600;margin-right:4px;">人设</span>' + airyEscapeHtml(personaTxt.slice(0, 90)) + (personaTxt.length > 90 ? '…' : '') + '</div>');
        }
        if (!filtered.length) {
          parts.push('<div style="padding:14px 8px;text-align:center;font-size:11.5px;color:#6b7280;">' + (q ? '没有匹配的记忆条目' : '该 Bot 暂无长期记忆条目') + '</div>');
        } else {
          filtered.slice(0, 15).forEach((entry) => {
            const text = String(entry.text || entry.content || '').trim();
            const tags = Array.isArray(entry.tags) ? entry.tags.slice(0, 3) : [];
            const tagHtml = tags.map((t) => '<span style="padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.06);color:var(--muted-text, #949494);font-size:10px;">#' + airyEscapeHtml(t) + '</span>').join(' ');
            parts.push('<div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));font-size:11.5px;color:var(--text, #ededed);line-height:1.45;"><div>' + airyEscapeHtml(text.slice(0, 140)) + (text.length > 140 ? '…' : '') + '</div>' + (tagHtml ? '<div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap;">' + tagHtml + '</div>' : '') + '</div>');
          });
        }
        body.innerHTML = parts.join('');
      };

      const qInput = pop.querySelector('#airy-mem-q');
      qInput.oninput = () => renderList(qInput.value);

      try {
        const token = window.state?.token || localStorage.getItem('agentchat_token') || localStorage.getItem('token') || '';
        if (!token) { renderList(''); return; }
        const fetchJson = async (url) => {
          const r = await fetch(url, { credentials: 'include', headers: { Authorization: 'Bearer ' + token } });
          if (!r.ok) return null;
          return r.json().catch(() => null);
        };
        const [memIdx, agentRes, apiBotsRes] = await Promise.all([
          fetchJson('/api/memory'),
          fetchJson('/api/agents'),
          fetchJson('/api/apibots'),
        ]);
        if (closed) return;
        const agents = Array.isArray(agentRes?.agents) ? agentRes.agents : [];
        const memBots = Array.isArray(memIdx?.bots) ? memIdx.bots : [];
        const apiBots = Array.isArray(apiBotsRes?.bots) ? apiBotsRes.bots : (Array.isArray(apiBotsRes) ? apiBotsRes : []);

        const norm = (s) => String(s || '').trim().toLowerCase();
        const targetName = norm(botName);
        const apiIds = new Set(apiBots.map((b) => b.id));
        const apiMatch = apiBots.find((b) => norm(b.name) === targetName || norm(b.displayName) === targetName);
        const localMatch = !apiMatch
          ? (memBots.find((b) => !apiIds.has(b.agentId) && norm(b.name) === targetName)
            || agents.find((a) => !apiIds.has(a.id) && norm(a.name) === targetName))
          : null;

        if (apiMatch) {
          const detail = await fetchJson('/api/apibots/' + encodeURIComponent(apiMatch.id) + '/memory');
          personaTxt = String(apiMatch.systemPrompt || apiMatch.persona || detail?.persona || '').trim();
          allEntries = Array.isArray(detail?.entries) ? detail.entries : (Array.isArray(detail?.memories) ? detail.memories : []);
        } else if (localMatch) {
          const id = localMatch.id || localMatch.agentId;
          const detail = await fetchJson('/api/memory/' + encodeURIComponent(id));
          personaTxt = String(detail?.persona || '').trim();
          allEntries = Array.isArray(detail?.entries) ? detail.entries : [];
        }
        allEntries.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || Number(b.createdAt || b.at || 0) - Number(a.createdAt || a.at || 0));
        renderList('');
      } catch {
        if (!closed) {
          pop.querySelector('#airy-mem-body').innerHTML = '<div style="padding:14px;text-align:center;font-size:11.5px;color:#d96b6b;">读取记忆失败，请稍后重试</div>';
        }
      }
    };
  }


  function installChatRecipeCardEnhancer() {
    if (window.__airyRecipeEnhancerInstalled) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    window.__airyRecipeEnhancerInstalled = true;

    const parseRecipe = (txt) => {
      if (!txt || !txt.includes('作品分享') || !txt.includes('正向:')) return null;
      const posMatch = txt.match(/正向:\s*([^\r\n]+)/);
      if (!posMatch) return null;
      const negMatch = txt.match(/负向:\s*([^\r\n]+)/);
      const seedMatch = txt.match(/Seed:\s*(\d+)/i);
      return {
        positive: posMatch[1].trim(),
        negative: negMatch ? negMatch[1].trim() : '',
        seed: seedMatch ? seedMatch[1].trim() : '',
      };
    };

    const enhance = () => {
      if (!chatEl.isConnected) { obs?.disconnect(); window.__airyRecipeEnhancerInstalled = false; return; }
      const bubbles = chatEl.querySelectorAll('.bubble, .msg-body');
      bubbles.forEach((b) => {
        if (b.dataset.airyRecipeDone) return;
        const txt = String(b.textContent || '');
        if (!txt.includes('作品分享')) return;
        const recipe = parseRecipe(txt);
        if (!recipe) return;
        b.dataset.airyRecipeDone = '1';

        const bar = document.createElement('div');
        bar.style.cssText = 'margin-top:8px;padding-top:7px;border-top:1px solid var(--line, rgba(255,255,255,0.10));display:flex;align-items:center;gap:6px;flex-wrap:wrap;';

        const mkBtn = (label, primary) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = label;
          btn.style.cssText = primary
            ? 'padding:4px 10px;border-radius:6px;background:rgba(70,191,114,0.14);border:1px solid rgba(70,191,114,0.32);color:#63d28b;font-size:11.5px;font-weight:500;cursor:pointer;'
            : 'padding:4px 10px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-size:11.5px;cursor:pointer;';
          return btn;
        };

        if (typeof window.AgentChatComfyStudio?.applySharedRecipe === 'function') {
          const btnClone = mkBtn('⚡ 一键同款复刻', true);
          btnClone.onclick = (e) => {
            e.stopPropagation();
            window.AgentChatComfyStudio.applySharedRecipe(recipe);
          };
          bar.appendChild(btnClone);
        }
        const btnCopy = mkBtn('复制咒语', false);
        btnCopy.onclick = async (e) => {
          e.stopPropagation();
          try {
            await navigator.clipboard.writeText(recipe.positive);
            btnCopy.textContent = '已复制';
            setTimeout(() => { btnCopy.textContent = '复制咒语'; }, 1200);
          } catch {}
        };
        bar.appendChild(btnCopy);
        b.appendChild(bar);
      });
    };

    let timer = null;
    let obs = null;
    const schedule = () => {
      if (!chatEl.isConnected) { if (timer) clearTimeout(timer); obs?.disconnect(); window.__airyRecipeEnhancerInstalled = false; return; }
      if (timer) clearTimeout(timer);
      timer = setTimeout(enhance, 180);
    };
    obs = new MutationObserver(schedule);
    obs.observe(chatEl, { childList: true, subtree: true });
    enhance();
  }


  function installChatDrawSlashCommand() {
    if (window.__airyChatDrawInstalled) return;
    const form = document.getElementById('composer');
    const input = document.getElementById('text');
    if (!form || !input) return;
    window.__airyChatDrawInstalled = true;

    const tryHandleDraw = (e) => {
      const val = String(input.value || '').trim();
      const m = val.match(/^\/(?:draw|画图)\s+([\s\S]+)$/i);
      if (!m) return false;
      if (typeof window.AgentChatComfyStudio?.quickDrawFromChat !== 'function') return false;
      e.preventDefault();
      e.stopImmediatePropagation();
      const desc = m[1].trim();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      window.AgentChatComfyStudio.quickDrawFromChat(desc, { autoRun: true });
      return true;
    };

    form.addEventListener('submit', (e) => { tryHandleDraw(e); }, true);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        tryHandleDraw(e);
      }
    }, true);
  }

  function installLiveMemoryHintPill() {
    if (window.__airyLiveMemHintInstalled) return;
    const chatEl = document.getElementById('chat');
    const clearCtxBtn = document.getElementById('bot-clear-context');
    if (!chatEl || !clearCtxBtn) return;
    window.__airyLiveMemHintInstalled = true;

    const pill = document.createElement('div');
    pill.id = 'airy-mem-toast';
    pill.style.cssText = 'position:fixed;left:50%;bottom:84px;transform:translateX(-50%) translateY(8px);z-index:10055;display:none;align-items:center;gap:8px;max-width:min(460px, 90vw);padding:7px 12px;border-radius:99px;background:var(--panel-bg, #202020);border:1px solid var(--line, rgba(255,255,255,0.12));box-shadow:0 10px 28px rgba(0,0,0,0.42);color:var(--text, #ededed);font-size:12px;opacity:0;transition:opacity 0.18s ease,transform 0.18s ease;';
    pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#46bf72;flex-shrink:0;"></span><span id="airy-mem-toast-txt" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></span><button type="button" id="airy-mem-toast-open" style="border:none;background:var(--panel, #2b2b2b);color:var(--text, #ededed);border:1px solid var(--line, rgba(255,255,255,0.10));padding:2px 8px;border-radius:99px;font-size:11px;cursor:pointer;flex-shrink:0;">查看</button>';
    document.body.appendChild(pill);

    let hideTimer = null;
    const hideToast = () => {
      pill.style.opacity = '0';
      pill.style.transform = 'translateX(-50%) translateY(8px)';
      setTimeout(() => { if (pill.style.opacity === '0') pill.style.display = 'none'; }, 180);
    };
    const showToast = (botName, text) => {
      const txtEl = pill.querySelector('#airy-mem-toast-txt');
      if (txtEl) txtEl.textContent = '✦ ' + botName + ' 刚记住：' + String(text || '').slice(0, 48);
      pill.style.display = 'flex';
      requestAnimationFrame(() => {
        pill.style.opacity = '1';
        pill.style.transform = 'translateX(-50%) translateY(0)';
      });
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(hideToast, 7500);
    };
    pill.querySelector('#airy-mem-toast-open').onclick = () => {
      hideToast();
      document.getElementById('airy-memory-peek-btn')?.click();
    };

    const readCurrentBotName = () => {
      const titleEl = document.getElementById('conversation-title');
      if (!titleEl) return '';
      const clone = titleEl.cloneNode(true);
      clone.querySelectorAll('.bot-badge, .badge, .tag, [class*="badge"]').forEach((el) => el.remove());
      return String(clone.textContent || '').replace(/^\s*BOT\s*/i, '').trim();
    };

    const seenTopKeyByBot = new Map();
    let checkTimer = null;
    let inFlight = false;

    const checkBotMemories = async (isBaseline) => {
      if (inFlight || clearCtxBtn.classList.contains('hidden')) return;
      const botName = readCurrentBotName();
      if (!botName) return;
      const token = window.state?.token || localStorage.getItem('agentchat_token') || localStorage.getItem('token') || '';
      if (!token) return;
      inFlight = true;
      try {
        const fetchJson = async (url) => {
          const r = await fetch(url, { credentials: 'include', headers: { Authorization: 'Bearer ' + token } });
          return r.ok ? r.json().catch(() => null) : null;
        };
        const [apiBotsRes, memIdx, agentRes] = await Promise.all([
          fetchJson('/api/apibots'),
          fetchJson('/api/memory'),
          fetchJson('/api/agents'),
        ]);
        const norm = (s) => String(s || '').trim().toLowerCase();
        const targetName = norm(botName);
        const apiBots = Array.isArray(apiBotsRes?.bots) ? apiBotsRes.bots : (Array.isArray(apiBotsRes) ? apiBotsRes : []);
        const apiIds = new Set(apiBots.map((b) => b.id));
        const memBots = Array.isArray(memIdx?.bots) ? memIdx.bots : [];
        const agents = Array.isArray(agentRes?.agents) ? agentRes.agents : [];

        const apiMatch = apiBots.find((b) => norm(b.name) === targetName || norm(b.displayName) === targetName);
        const localMatch = !apiMatch
          ? (memBots.find((b) => !apiIds.has(b.agentId) && norm(b.name) === targetName)
            || agents.find((a) => !apiIds.has(a.id) && norm(a.name) === targetName))
          : null;

        let entries = [];
        if (apiMatch) {
          const detail = await fetchJson('/api/apibots/' + encodeURIComponent(apiMatch.id) + '/memory');
          entries = Array.isArray(detail?.entries) ? detail.entries : [];
        } else if (localMatch) {
          const detail = await fetchJson('/api/memory/' + encodeURIComponent(localMatch.id || localMatch.agentId));
          entries = Array.isArray(detail?.entries) ? detail.entries : [];
        }
        if (!entries.length) {
          if (!seenTopKeyByBot.has(targetName)) seenTopKeyByBot.set(targetName, '__empty__');
          return;
        }
        entries.sort((a, b) => Number(b.createdAt || b.at || 0) - Number(a.createdAt || a.at || 0));
        const newest = entries[0];
        const topKey = String(newest.id || newest.text || newest.content || '');
        const prevKey = seenTopKeyByBot.get(targetName);
        seenTopKeyByBot.set(targetName, topKey);
        if (!isBaseline && prevKey && prevKey !== topKey) {
          showToast(botName, newest.text || newest.content || '新记忆已保存');
        }
      } catch {
        // silent
      } finally {
        inFlight = false;
      }
    };

    let obs = null;
    const onChatChange = () => {
      if (!chatEl.isConnected || !clearCtxBtn.isConnected) {
        if (checkTimer) clearTimeout(checkTimer);
        obs?.disconnect();
        window.__airyLiveMemHintInstalled = false;
        return;
      }
      if (clearCtxBtn.classList.contains('hidden')) return;
      if (checkTimer) clearTimeout(checkTimer);
      const botName = readCurrentBotName();
      const isNewBot = botName && !seenTopKeyByBot.has(botName.toLowerCase());
      checkTimer = setTimeout(() => checkBotMemories(isNewBot), isNewBot ? 600 : 2800);
    };
    obs = new MutationObserver(onChatChange);
    obs.observe(chatEl, { childList: true });
    onChatChange();
  }


  // 页面隐藏时暂停，节点被移除时解绑，避免多次挂载留下计时器。
  function watchStudioIndicator(el, refresh, interval, resize = false) {
    let timer;
    const tick = () => {
      if (!el.isConnected) {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', tick);
        if (resize) window.removeEventListener('resize', tick);
      } else if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', tick);
    if (resize) window.addEventListener('resize', tick);
    timer = setInterval(tick, interval);
    tick();
  }

  function installMobilePocketStudio() {
    if (document.getElementById('airy-pocket-fab')) return;
    const fab = document.createElement('button');
    fab.id = 'airy-pocket-fab';
    fab.type = 'button';
    fab.title = '口袋遥控创作台：用手机远程遥控电脑显卡出图';
    fab.style.cssText = 'position:fixed;right:14px;bottom:calc(72px + env(safe-area-inset-bottom, 0px));z-index:10045;display:none;align-items:center;gap:6px;padding:8px 13px;border-radius:99px;background:var(--panel-bg, #202020);border:1px solid var(--line, rgba(255,255,255,0.14));box-shadow:0 8px 24px rgba(0,0,0,0.42);color:var(--text, #ededed);font-size:12px;font-weight:500;cursor:pointer;';
    fab.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#46bf72;"></span><span>遥控出图</span>';
    document.body.appendChild(fab);

    const syncFab = () => {
      const studio = window.AgentChatComfyStudio;
      const isMobile = window.innerWidth < 768;
      const home = document.getElementById('home');
      const homeVisible = Boolean(home && !home.classList.contains('hidden'));
      const hasOpenModal = Boolean(document.querySelector('dialog[open]')) || document.getElementById('app-root')?.classList.contains('airy-xws');
      const useAccountMobile = Boolean(window.ACStudioAccount?.shouldUse?.());
      const inChat = document.body.classList.contains('chat-open');
      const activeTag = document.activeElement?.tagName;
      const typing = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || document.activeElement?.isContentEditable;
      const canShow = isMobile && homeVisible && !useAccountMobile && !hasOpenModal && !inChat && !typing && Boolean(studio && typeof studio.quickDrawFromChat === 'function') && !studio.isOpen?.();
      fab.style.display = canShow ? 'flex' : 'none';
    };
    watchStudioIndicator(fab, syncFab, 2500, true);
    document.addEventListener('focusin', syncFab, true);
    document.addEventListener('focusout', () => setTimeout(syncFab, 80), true);
    if (typeof MutationObserver === 'function') { new MutationObserver(syncFab).observe(document.body, { attributes: true, attributeFilter: ['class'] }); }

    let activeSheet = null;
    fab.onclick = () => {
      if (activeSheet) { activeSheet.remove(); activeSheet = null; return; }
      const overlay = document.createElement('div');
      overlay.id = 'airy-pocket-sheet';
      overlay.style.cssText = 'position:fixed;inset:0;z-index:10070;background:rgba(0,0,0,0.55);display:flex;align-items:flex-end;justify-content:center;';
      overlay.innerHTML = `
        <div style="width:100%;max-width:520px;border-radius:16px 16px 0 0;background:var(--panel-bg, #202020);border-top:1px solid var(--line, rgba(255,255,255,0.12));padding:14px 16px calc(18px + env(safe-area-inset-bottom, 0px));display:flex;flex-direction:column;gap:10px;color:var(--text, #ededed);">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <div style="display:flex;align-items:center;gap:7px;font-size:14px;font-weight:600;">
              <span style="width:8px;height:8px;border-radius:50%;background:#46bf72;"></span>
              <span>口袋遥控创作台</span>
            </div>
            <button type="button" id="airy-pk-close" style="border:none;background:transparent;color:var(--muted-text, #949494);font-size:20px;line-height:1;cursor:pointer;">×</button>
          </div>
          <textarea id="airy-pk-prompt" rows="3" placeholder="输入画面描述（支持中/英文），将自动发送到电脑 ComfyUI 开抽…" style="width:100%;box-sizing:border-box;padding:9px 11px;border-radius:10px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-size:13px;outline:none;resize:none;"></textarea>
          <div style="display:flex;gap:8px;">
            <button type="button" id="airy-pk-open-full" style="flex:1;padding:9px 12px;border-radius:9px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-size:12.5px;cursor:pointer;">打开完整创作台</button>
            <button type="button" id="airy-pk-go" style="flex:1.4;padding:9px 12px;border-radius:9px;background:#46bf72;border:none;color:#111;font-size:13px;font-weight:600;cursor:pointer;">⚡ 立即远程开抽</button>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      activeSheet = overlay;
      const close = () => { overlay.remove(); activeSheet = null; };
      overlay.onclick = (e) => { if (e.target === overlay) close(); };
      overlay.querySelector('#airy-pk-close').onclick = close;
      overlay.querySelector('#airy-pk-open-full').onclick = () => { close(); window.AgentChatComfyStudio?.open?.(); };
      overlay.querySelector('#airy-pk-go').onclick = () => {
        const prompt = String(overlay.querySelector('#airy-pk-prompt')?.value || '').trim();
        if (!prompt) return;
        close();
        window.AgentChatComfyStudio?.quickDrawFromChat?.(prompt, { autoRun: true });
      };
      overlay.querySelector('#airy-pk-prompt')?.focus();
    };
  }

  function installGlobalBackgroundTaskPill() {
    if (document.getElementById('airy-bg-task-pill')) return;
    const pill = document.createElement('button');
    pill.id = 'airy-bg-task-pill';
    pill.type = 'button';
    pill.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:10050;display:none;align-items:center;gap:7px;padding:7px 12px;border-radius:99px;background:var(--panel-bg, #202020);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid var(--line, rgba(255,255,255,0.12));box-shadow:0 8px 24px rgba(0,0,0,0.45);color:var(--text, #ededed);font-size:11.5px;font-weight:500;cursor:pointer;';
    pill.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;background:#46bf72;display:inline-block;"></span><span id="airy-bg-task-txt"></span>';
    pill.onclick = () => window.AgentChatComfyStudio?.open?.();
    document.body.appendChild(pill);
    const tick = () => {
      const studio = window.AgentChatComfyStudio;
      if (!studio || typeof studio.getBackgroundTasksSummary !== 'function' || studio.isOpen?.()) {
        pill.style.display = 'none';
        return;
      }
      const sum = studio.getBackgroundTasksSummary();
      if (sum && sum.activeCount > 0) {
        const txtEl = document.getElementById('airy-bg-task-txt');
        if (txtEl) txtEl.textContent = sum.label || `后台 ${sum.activeCount} 个任务`;
        pill.style.display = 'flex';
      } else {
        pill.style.display = 'none';
      }
    };
    watchStudioIndicator(pill, tick, 2000);
  }

  function installChatSelectionFloatingBar() {
    if (document.getElementById('airy-sel-bar')) return;
    const bar = document.createElement('div');
    bar.id = 'airy-sel-bar';
    bar.style.cssText = 'position:fixed;z-index:9998;display:none;align-items:center;gap:2px;padding:4px;border-radius:9px;background:rgba(26,28,31,0.96);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid var(--line, rgba(255,255,255,0.12));box-shadow:0 8px 24px rgba(0,0,0,0.45);color:#e5e7eb;font-size:11.5px;user-select:none;';
    const mkBtn = (label, title) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label; b.title = title;
      b.style.cssText = 'border:none;background:transparent;color:#e5e7eb;padding:4px 8px;border-radius:6px;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background 0.12s ease;';
      b.onmouseenter = () => { b.style.background = 'rgba(255,255,255,0.09)'; };
      b.onmouseleave = () => { b.style.background = 'transparent'; };
      b.onmousedown = (ev) => ev.preventDefault();
      return b;
    };
    const btnQuote = mkBtn('引用追问', '将选中内容引用到聊天输入框');
    const btnStudio = mkBtn('送进创作台', '跳到创作台并填入正向提示词');
    const btnCopy = mkBtn('复制', '复制选中内容');
    bar.append(btnQuote, btnStudio, btnCopy);
    document.body.appendChild(bar);
    let currentSelectedText = '';
    const hideBar = () => { bar.style.display = 'none'; currentSelectedText = ''; };
    const isInsideChatMessages = (node) => {
      const el = node?.nodeType === 1 ? node : node?.parentElement;
      if (!el || !el.closest) return false;
      if (el.closest('input, textarea, [contenteditable="true"], #airy-sel-bar, #cs-mon-popover, .cs-modal')) return false;
      return Boolean(el.closest('#messages, .messages, .chat-messages, .mc-messages, .collab-msg-list, .msg-body, .bubble'));
    };
    const refreshSelectionBar = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed || !sel.rangeCount) { hideBar(); return; }
      const txt = String(sel.toString() || '').trim();
      if (txt.length < 2 || txt.length > 800) { hideBar(); return; }
      const range = sel.getRangeAt(0);
      if (!isInsideChatMessages(range.commonAncestorContainer)) { hideBar(); return; }
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) { hideBar(); return; }
      currentSelectedText = txt;
      btnStudio.style.display = typeof window.AgentChatComfyStudio?.sendPromptToStudio === 'function' ? '' : 'none';
      bar.style.display = 'flex';
      const bw = bar.offsetWidth || 210;
      const left = Math.max(10, Math.min(window.innerWidth - bw - 10, rect.left + rect.width / 2 - bw / 2));
      const top = rect.top > 48 ? rect.top - 40 : rect.bottom + 8;
      bar.style.left = `${Math.round(left)}px`;
      bar.style.top = `${Math.round(Math.max(8, top))}px`;
    };
    btnQuote.onclick = () => {
      const txt = currentSelectedText; hideBar(); window.getSelection?.()?.removeAllRanges?.();
      const input = document.getElementById('text');
      if (!input || !txt) return;
      const quoted = `> ${txt.replace(/\r?\n+/g, ' ').slice(0, 260)}\n\n`;
      input.value = input.value ? `${quoted}${input.value}` : quoted;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    };
    btnStudio.onclick = () => {
      const txt = currentSelectedText; hideBar(); window.getSelection?.()?.removeAllRanges?.();
      window.AgentChatComfyStudio?.sendPromptToStudio?.(txt);
    };
    btnCopy.onclick = async () => {
      const txt = currentSelectedText;
      try { await navigator.clipboard.writeText(txt); btnCopy.textContent = '已复制'; setTimeout(() => { btnCopy.textContent = '复制'; hideBar(); }, 650); } catch { hideBar(); }
    };
    document.addEventListener('mouseup', () => setTimeout(refreshSelectionBar, 10));
    document.addEventListener('keyup', (e) => { if (e.key === 'Escape') { hideBar(); return; } if (e.shiftKey) setTimeout(refreshSelectionBar, 10); });
    document.addEventListener('mousedown', (e) => { if (!bar.contains(e.target)) hideBar(); }, true);
    window.addEventListener('scroll', hideBar, true);
  }

  function installMultiChatSync() {
    const home = document.getElementById('home');
    if (!home) return;
    let observedDock = null;

    const syncDockWidth = () => {
      const dock = document.getElementById('mc-dock');
      if (!document.body.classList.contains('mc-open')) {
        home.style.removeProperty('--mc-w');
        return;
      }
      const w = dock?.style?.getPropertyValue('--mc-w')?.trim();
      if (w) home.style.setProperty('--mc-w', w);
      else home.style.removeProperty('--mc-w');
    };

    const dockStyleObs = new MutationObserver(syncDockWidth);
    const attachDockObserver = () => {
      const dock = document.getElementById('mc-dock');
      if (dock && dock !== observedDock) {
        observedDock = dock;
        dockStyleObs.disconnect();
        dockStyleObs.observe(dock, { attributes: true, attributeFilter: ['style', 'hidden'] });
      }
      syncDockWidth();
    };

    new MutationObserver(() => {
      if (document.body.classList.contains('mc-open')) {
        drawerControls?.expandFromCompact();
        drawerControls?.setDrawerOpen(false);
      }
      attachDockObserver();
      drawerControls?.syncCompactHome();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

    new MutationObserver(attachDockObserver).observe(home, { childList: true });
    attachDockObserver();
  }

  function installFastImageUpload() {
    if (window.__airyFastUpload) return;
    window.__airyFastUpload = true;
    const XHR = window.XMLHttpRequest;
    if (!XHR || typeof createImageBitmap !== 'function') return;

    const origOpen = XHR.prototype.open;
    const origSetHeader = XHR.prototype.setRequestHeader;
    const origSend = XHR.prototype.send;
    const origAbort = XHR.prototype.abort;

    function isApngBytes(bytes) {
      const len = Math.min(bytes.length, 4096);
      for (let i = 8; i + 4 < len; i += 1) {
        if (bytes[i] === 0x61 && bytes[i + 1] === 0x63 && bytes[i + 2] === 0x54 && bytes[i + 3] === 0x4C) {
          return true;
        }
      }
      return false;
    }

    async function convertPngToFastWebp(blob) {
      const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
      if (isApngBytes(head)) return null;
      const bitmap = await createImageBitmap(blob);
      try {
        const maxSide = 1440;
        const scale = Math.min(1, maxSide / Math.max(bitmap.width || 1, bitmap.height || 1));
        const w = Math.max(1, Math.round((bitmap.width || 1) * scale));
        const h = Math.max(1, Math.round((bitmap.height || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(bitmap, 0, 0, w, h);
        const webp = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.85));
        canvas.width = canvas.height = 1;
        if (!webp || webp.type !== 'image/webp' || webp.size <= 0) return null;
        if (webp.size > Math.max(blob.size * 1.4, 512 * 1024)) return null;
        return webp;
      } finally {
        bitmap.close?.();
      }
    }

    function rewriteWebpHeaderName(rawVal) {
      const str = String(rawVal || 'image.png');
      try {
        const decoded = decodeURIComponent(str);
        const next = decoded.replace(/\.png$/i, '') + '.webp';
        return /%[0-9a-f]{2}/i.test(str) ? encodeURIComponent(next) : next;
      } catch {
        return str.replace(/\.png$/i, '') + '.webp';
      }
    }

    XHR.prototype.open = function patchedOpen(method, url) {
      const m = String(method || '').toUpperCase();
      const u = String(url || '');
      const shouldIntercept = m === 'POST' && /\/api\/media(?:\?|$)/.test(u) && !/[?&]avatarCrop=1/.test(u);
      this.__airyUploadState = shouldIntercept ? { intercepted: true, aborted: false, headers: {} } : null;
      return origOpen.apply(this, arguments);
    };

    XHR.prototype.setRequestHeader = function patchedHeader(name, value) {
      const st = this.__airyUploadState;
      if (st?.intercepted) {
        st.headers[String(name).toLowerCase()] = [name, String(value)];
        return;
      }
      return origSetHeader.apply(this, arguments);
    };

    XHR.prototype.abort = function patchedAbort() {
      if (this.__airyUploadState) this.__airyUploadState.aborted = true;
      return origAbort.apply(this, arguments);
    };

    XHR.prototype.send = function patchedSend(body) {
      const st = this.__airyUploadState;
      if (!st?.intercepted) return origSend.apply(this, arguments);

      const flushHeaders = (headersMap) => {
        for (const [k, v] of Object.values(headersMap)) {
          origSetHeader.call(this, k, v);
        }
      };

      const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;
      const headerCt = st.headers['content-type']?.[1] || '';
      const headerName = st.headers['x-file-name']?.[1] || '';
      const bodyName = typeof body?.name === 'string' ? body.name : '';
      const isPng = isBlob && (
        body.type === 'image/png' ||
        /image\/png/i.test(headerCt) ||
        /\.png(?:$|%2E)/i.test(bodyName || headerName)
      );

      if (!isPng || body.size <= 0 || body.size > 16 * 1024 * 1024) {
        flushHeaders(st.headers);
        return origSend.call(this, body);
      }

      convertPngToFastWebp(body)
        .then((webp) => {
          if (st.aborted) return;
          if (webp) {
            st.headers['content-type'] = ['Content-Type', 'image/webp'];
            if (st.headers['x-file-name']) {
              st.headers['x-file-name'] = [
                st.headers['x-file-name'][0],
                rewriteWebpHeaderName(st.headers['x-file-name'][1]),
              ];
            }
            const nextFile = typeof File === 'function'
              ? new File([webp], (bodyName || 'image').replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' })
              : webp;
            flushHeaders(st.headers);
            origSend.call(this, nextFile);
          } else {
            flushHeaders(st.headers);
            origSend.call(this, body);
          }
        })
        .catch(() => {
          if (st.aborted) return;
          flushHeaders(st.headers);
          origSend.call(this, body);
        });
    };
  }

  function installMarketThemeGuard() {
    if (window.__airyMarketGuardInstalled) return;
    window.__airyMarketGuardInstalled = true;
    const sync = () => {
      const node = document.getElementById('market-theme-css');
      const css = String(node?.textContent || '');
      const isDark = document.documentElement.dataset.theme === 'dark';
      const lightOnly = /\[data-theme\s*=\s*["']?light["']?\]/i.test(css)
        && !/\[data-theme\s*=\s*["']?dark["']?\]/i.test(css);
      document.documentElement.classList.toggle(
        'airy-has-market-theme',
        Boolean(node && css.trim() && !(isDark && lightOnly))
      );
    };
    sync();
    if (document.head) {
      new MutationObserver(sync).observe(document.head, { childList: true, subtree: true, characterData: true });
    }
    new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function installReliableMentionJump() {
    if (window.__airyMentionJumpInstalled) return;
    window.__airyMentionJumpInstalled = true;

    const mentionItemMap = new Map();
    let jumpLockKey = '';
    let jumpLockUntil = 0;
    let jumpClassTimer = 0;

    function findMsgNode(id) {
      const box = document.getElementById('chat');
      if (!box || id == null) return null;
      const targetId = String(id);
      for (const n of box.querySelectorAll('.message[data-id]')) {
        if (n.dataset.id === targetId) return n;
      }
      return null;
    }

    function centerMessageInChat(node) {
      const box = document.getElementById('chat');
      if (!box || !node) return;
      box.classList.add('chat-jumping');
      if (jumpClassTimer) clearTimeout(jumpClassTimer);

      const alignNow = () => {
        if (!node.isConnected || !box.isConnected) return;
        const boxRect = box.getBoundingClientRect();
        const nodeRect = node.getBoundingClientRect();
        const delta = (nodeRect.top + nodeRect.height / 2) - (boxRect.top + boxRect.height / 2);
        if (Math.abs(delta) > 2) {
          box.scrollTop += delta;
        }
      };

      alignNow();
      requestAnimationFrame(() => {
        alignNow();
        requestAnimationFrame(alignNow);
      });
      setTimeout(alignNow, 180);

      jumpClassTimer = setTimeout(() => {
        jumpClassTimer = 0;
        box.classList.remove('chat-jumping');
      }, 650);

      node.classList.remove('flash', 'airy-jump-highlight');
      void node.offsetWidth;
      node.classList.add('flash', 'airy-jump-highlight');
      setTimeout(() => {
        node.classList.remove('flash', 'airy-jump-highlight');
      }, 2200);
    }

    function recordMentionItem(item, cardNode) {
      if (!item || !item.id) return;
      const mid = String(item.id);
      mentionItemMap.set(mid, item);
      if (cardNode) {
        cardNode.__airyMentionItem = item;
        if (item.groupId) cardNode.dataset.groupId = String(item.groupId);
        if (item.channelId) cardNode.dataset.channelId = String(item.channelId);
        if (item.groupName) cardNode.dataset.groupName = String(item.groupName);
        if (item.messageId) cardNode.dataset.messageId = String(item.messageId);
      }
    }

    if (typeof window.renderMentionCard === 'function') {
      const origRenderMention = window.renderMentionCard;
      window.renderMentionCard = function patchedRenderMentionCard(item) {
        const res = origRenderMention.apply(this, arguments);
        try {
          if (item && item.id) {
            const card = (typeof mentionCards !== 'undefined' && mentionCards.get(item.id))
              || document.querySelector(`.attention-item.is-persistent[data-mention-id="${CSS.escape(String(item.id))}"]`);
            recordMentionItem(item, card);
          }
        } catch {}
        return res;
      };
    }

    if (typeof window.drawConversation === 'function') {
      const origDraw = window.drawConversation;
      window.drawConversation = function patchedDrawConversation(opts = {}) {
        const curKey = typeof window.targetKey === 'function' ? window.targetKey() : '';
        if (opts && opts.forceBottom && Date.now() < jumpLockUntil && curKey === jumpLockKey) {
          return origDraw.call(this, { ...opts, forceBottom: false, keepScroll: true });
        }
        return origDraw.apply(this, arguments);
      };
      window.__airyOrigDrawConversation = origDraw;
    }

    const canControlApp = typeof window.jumpToMessage === 'function'
      && typeof window.targetKey === 'function'
      && typeof state !== 'undefined';

    if (canControlApp) {
      window.jumpToMessage = async function reliableJumpToMessage(id, opts = {}) {
        const msgId = String(id || '');
        if (!msgId) return false;
        let key = window.targetKey();
        jumpLockKey = key;
        jumpLockUntil = Date.now() + 2200;

        if (state.historyTasks?.has?.(key)) {
          try { await state.historyTasks.get(key); } catch {}
        }

        const hasMsg = (k) => (state.messages.get(k) || []).some((m) => String(m.id) === msgId);

        if (!hasMsg(key)) {
          const curList = state.messages.get(key) || [];
          try {
            if (curList.length > 0 && typeof window.syncAllNew === 'function') {
              await window.syncAllNew(key, { maxRounds: 5 });
            } else if (typeof window.loadHistory === 'function') {
              await window.loadHistory(key, { limit: 120 });
            }
          } catch {}
        }

        if (!hasMsg(key) && typeof window.loadHistory === 'function') {
          for (let guard = 0; guard < 15 && state.historyMore?.get?.(key) !== false; guard += 1) {
            const listNow = state.messages.get(key) || [];
            const prevLen = listNow.length;
            const firstWithTs = listNow.find((m) => Number(m.ts || m.at));
            try {
              await window.loadHistory(key, {
                before: firstWithTs ? Number(firstWithTs.ts || firstWithTs.at) : 0,
                beforeId: firstWithTs?.id || '',
                limit: 120,
              });
            } catch {
              break;
            }
            if (hasMsg(key)) break;
            if ((state.messages.get(key) || []).length <= prevLen) break;
          }
        }

        if (!hasMsg(key) && opts.groupId && typeof window.select === 'function') {
          const prefix = `group:${opts.groupId}:`;
          for (const [k, msgsInCh] of state.messages.entries()) {
            if (!String(k).startsWith(prefix)) continue;
            if ((msgsInCh || []).some((m) => String(m.id) === msgId)) {
              const chId = String(k).slice(prefix.length);
              jumpLockKey = k;
              jumpLockUntil = Date.now() + 2200;
              window.select('group', opts.groupId, opts.groupName || '', chId);
              key = window.targetKey();
              break;
            }
          }
        }

        try { document.getElementById('history-dialog')?.close?.(); } catch {}

        const msgs = state.messages.get(key) || [];
        const idx = msgs.findIndex((m) => String(m.id) === msgId);
        if (idx < 0) return false;

        const winSize = typeof RENDER_WINDOW === 'number' ? RENDER_WINDOW : 100;
        const targetStart = Math.max(0, Math.min(idx - 25, Math.max(0, msgs.length - winSize)));

        let node = findMsgNode(msgId);
        if (!node) {
          if (typeof renderStartMap !== 'undefined') {
            renderStartMap.set(key, targetStart);
          }
          state.userNearBottom = false;
          if (typeof window.guardScroll === 'function') window.guardScroll(900);
          const drawFn = window.__airyOrigDrawConversation || window.drawConversation;
          if (typeof drawFn === 'function') {
            drawFn({ keepScroll: true, forceBottom: false });
          }
          node = findMsgNode(msgId);
        }

        if (!node) return false;

        state.userNearBottom = false;
        jumpLockKey = key;
        jumpLockUntil = Date.now() + 2200;
        if (typeof window.guardScroll === 'function') window.guardScroll(1000);
        centerMessageInChat(node);
        return true;
      };
    } else if (typeof window.jumpToMessage !== 'function') {
      window.jumpToMessage = async function previewJumpToMessage(id) {
        const node = findMsgNode(id);
        if (!node) return false;
        centerMessageInChat(node);
        return true;
      };
    }

    async function dismissMention(ids, cardNode) {
      const cleanIds = (ids || []).map((x) => String(x)).filter(Boolean);
      for (const id of cleanIds) {
        try {
          if (typeof mentionCards !== 'undefined') {
            const tracked = mentionCards.get(id);
            if (tracked) tracked.remove();
            mentionCards.delete(id);
          }
        } catch {}
        mentionItemMap.delete(id);
        try {
          const domNode = document.querySelector(`.attention-item.is-persistent[data-mention-id="${CSS.escape(id)}"]`);
          if (domNode) domNode.remove();
        } catch {}
      }
      if (cardNode && cardNode.isConnected) cardNode.remove();
      if (typeof window.refreshMentionBadge === 'function') {
        window.refreshMentionBadge();
      } else {
        const badge = document.getElementById('mention-badge');
        if (badge && !document.querySelector('.attention-item.is-persistent')) {
          badge.classList.add('hidden');
        }
      }

      if (typeof window.api === 'function' && cleanIds.length) {
        try {
          await window.api('/api/mentions/read', { method: 'POST', body: JSON.stringify({ ids: cleanIds }) });
        } catch {
          setTimeout(() => {
            window.api('/api/mentions/read', { method: 'POST', body: JSON.stringify({ ids: cleanIds }) }).catch(() => {});
          }, 800);
        }
      }
    }

    async function resolveMentionItem(cardNode) {
      const mid = String(cardNode.dataset.mentionId || '');
      let item = cardNode.__airyMentionItem || mentionItemMap.get(mid);
      if (!item && mid && typeof window.api === 'function') {
        try {
          const res = await window.api('/api/mentions');
          for (const it of (Array.isArray(res?.items) ? res.items : [])) {
            recordMentionItem(it, null);
          }
          item = mentionItemMap.get(mid);
        } catch {}
      }
      if (!item && cardNode.dataset.messageId) {
        item = {
          id: mid,
          groupId: cardNode.dataset.groupId || '',
          channelId: cardNode.dataset.channelId || '',
          groupName: cardNode.dataset.groupName || '',
          messageId: cardNode.dataset.messageId,
        };
      }
      return item || null;
    }

    document.addEventListener('click', async (event) => {
      const badge = event.target?.closest?.('#mention-badge');
      if (badge) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const firstCard = document.querySelector('.attention-item.is-persistent');
        if (firstCard) {
          firstCard.click();
        } else if (typeof window.loadMentions === 'function') {
          await window.loadMentions();
          document.querySelector('.attention-item.is-persistent')?.click();
        } else {
          badge.classList.add('hidden');
        }
        return;
      }

      const card = event.target?.closest?.('.attention-item.is-persistent');
      if (!card) return;

      event.preventDefault();
      event.stopImmediatePropagation();

      if (card.dataset.airyBusy === '1') return;
      card.dataset.airyBusy = '1';
      card.__mentionHandled = true;
      drawerControls?.expandFromCompact?.();
      drawerControls?.setDrawerOpen?.(false);

      const mid = String(card.dataset.mentionId || '');
      try {
        const item = await resolveMentionItem(card);
        if (!item) {
          await dismissMention(mid ? [mid] : [], card);
          return;
        }

        if (typeof window.select === 'function' && item.groupId) {
          let groupName = item.groupName || '';
          if (!groupName && typeof state !== 'undefined' && Array.isArray(state.groups)) {
            const grp = state.groups.find((g) => String(g.id) === String(item.groupId));
            groupName = grp?.remark || grp?.name || '';
          }
          jumpLockKey = `group:${item.groupId}:${item.channelId || ''}`;
          jumpLockUntil = Date.now() + 2400;
          window.select('group', item.groupId, groupName, item.channelId || '');
        }

        const ok = await window.jumpToMessage(item.messageId, {
          groupId: item.groupId || '',
          groupName: item.groupName || '',
        });
        if (!ok && typeof window.show === 'function') {
          window.show('status', '已切到该频道（原 @ 消息可能已撤回或过旧，提醒已清除）');
        }
        await dismissMention([item.id || mid], card);
      } catch (err) {
        if (typeof window.show === 'function') window.show('status', err?.message || '跳转失败');
      } finally {
        delete card.dataset.airyBusy;
      }
    }, true);
  }

  function installBotAvatarFix() {
    if (window.__airyBotAvatarFix) return;
    window.__airyBotAvatarFix = true;

    function localBotOrigin() {
      try {
        const raw = localStorage.getItem('agent-chat-local-bots-v1') || sessionStorage.getItem('agent-chat-local-bots-s') || '';
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.remoteBase) return String(parsed.remoteBase).replace(/\/+$/, '');
      } catch {}
      return 'http://127.0.0.1:3322';
    }

    function resolveLocalBotUrl(u) {
      const s = String(u || '');
      if (!s || !/^\/(?:media|avatars|files|stickers)\//.test(s)) return s;
      const inApiBot = typeof state !== 'undefined' && (state.target?.kind === 'apiBot' || state.view === 'apibots');
      const localEnabled = Boolean(window.AgentChatLocalBots?.enabled?.());
      if (!localEnabled || !inApiBot) return s;
      if (window.AgentChatLocalBots?.native?.() && s.startsWith('/media/')) {
        return s.includes('#') ? s : s + '#agentchat-local-avatar';
      }
      const origin = localBotOrigin();
      if (!origin || location.origin === origin) return s;
      return origin + s;
    }

    function lookupBotAvatar(agentId) {
      const id = String(agentId || '');
      if (!id) return '';
      try {
        if (window.apiBotState?.current && String(window.apiBotState.current.id) === id && window.apiBotState.current.avatar) {
          return window.apiBotState.current.avatar;
        }
        const fromBots = Array.isArray(window.apiBotState?.bots)
          ? window.apiBotState.bots.find((b) => String(b?.id) === id && b?.avatar)
          : null;
        if (fromBots?.avatar) return fromBots.avatar;
        const contacts = typeof window.getApiBotContacts === 'function' ? window.getApiBotContacts() : [];
        const fromContacts = Array.isArray(contacts) ? contacts.find((b) => String(b?.id) === id && b?.avatar) : null;
        if (fromContacts?.avatar) return fromContacts.avatar;
        if (typeof window.agentById === 'function') {
          const ag = window.agentById(id);
          if (ag?.avatar) return ag.avatar;
        }
      } catch {}
      return '';
    }

    if (typeof window.messageElement === 'function') {
      const origMessageElement = window.messageElement;
      window.messageElement = function patchedMessageElement(message) {
        if (!message || typeof message !== 'object') {
          return origMessageElement.apply(this, arguments);
        }
        const mine = message.fromMe === true;
        const isStreamingPlaceholder = !mine && Boolean(message.agentId)
          && !message.text
          && !message.attachment
          && !(Array.isArray(message.attachments) && message.attachments.length);

        let nextMsg = message;
        const ensureClone = () => {
          if (nextMsg === message) nextMsg = { ...message };
        };

        if (!mine && message.agentId) {
          let av = message.senderAvatar || '';
          if (!av) {
            av = lookupBotAvatar(message.agentId);
            if (av) {
              ensureClone();
              nextMsg.senderAvatar = av;
            }
          }
          if (av && typeof av === 'string' && av.startsWith('/')) {
            const fixed = resolveLocalBotUrl(av);
            if (fixed !== av) {
              ensureClone();
              nextMsg.senderAvatar = fixed;
            }
          }
        }

        if (isStreamingPlaceholder) {
          ensureClone();
          nextMsg.text = '\u200B';
        }

        const el = origMessageElement.call(this, nextMsg);
        if (isStreamingPlaceholder && el) {
          const mt = el.querySelector('.bubble .message-text');
          if (mt && mt.textContent === '\u200B') {
            mt.textContent = '';
          }
        }
        return el;
      };
    }

    // Only the message's proven API Bot avatar may be redirected. Walking every
    // image in chat/conversations also rewrites cloud users and attachments.
  }

  function restoreSavedPixelTheme() {
    if (document.getElementById('market-theme-css')) return;
    const saved = readSavedTheme();
    // 12-06：去掉「本机地址没存主题就自动套 winter-whale」——它让 127.0.0.1/localhost 新用户拿不到默认墨黑（实测 §3 第 3 条）
    const id = saved.airyPixelTheme;
    if (id && id !== 'none') {
      const found = PIXEL_THEMES.find((p) => p.id === id);
      if (found) applyPixelVarsDom(found);
    }
  }

  function installOfficialGroupBadge() {
    const OFFICIAL = '59989018';
    const QQ = '623494774';

    const sidebar = document.querySelector('#home > aside.sidebar');
    const profile = sidebar?.querySelector('header.profile');
    if (!sidebar || !profile || document.getElementById('sidebar-official-group')) return;

    const bar = document.createElement('div');
    bar.id = 'sidebar-official-group';
    bar.className = 'sidebar-official-group';

    async function copyCode(code) {
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code);
          copied = true;
        }
      } catch {}
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = code;
          ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px';
          document.body.append(ta);
          ta.select();
          copied = document.execCommand('copy');
          ta.remove();
        } catch {}
      }
      return copied;
    }

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'sidebar-official-chip';
    chip.title = '点击复制官群群号 ' + OFFICIAL;
    chip.textContent = '官群 ' + OFFICIAL;

    let resetTimer = null;
    chip.addEventListener('click', async () => {
      const copied = await copyCode(OFFICIAL);
      clearTimeout(resetTimer);
      chip.textContent = copied ? '已复制 ' + OFFICIAL + ' ✓' : '群号：' + OFFICIAL;
      resetTimer = setTimeout(() => { chip.textContent = '官群 ' + OFFICIAL; }, 1800);
    });

    const qq = document.createElement('button');
    qq.type = 'button';
    qq.className = 'sidebar-official-chip';
    qq.title = '点击复制 QQ 群号 623494774';
    qq.textContent = 'QQ群 623494774';

    let qqResetTimer = null;
    qq.addEventListener('click', async () => {
      const copied = await copyCode(QQ);
      clearTimeout(qqResetTimer);
      qq.textContent = copied ? '已复制 623494774 ✓' : '群号：623494774';
      qqResetTimer = setTimeout(() => { qq.textContent = 'QQ群 623494774'; }, 1800);
    });

    const join = document.createElement('button');
    join.type = 'button';
    join.className = 'sidebar-official-join';
    join.textContent = '加入';
    join.title = '一键加入官方群（' + OFFICIAL + '）';
    join.addEventListener('click', () => {
      const officialBtn = document.getElementById('join-official-group');
      if (officialBtn) {
        officialBtn.click();
        return;
      }
      document.getElementById('show-join-group')?.click();
      const input = document.getElementById('join-group-number');
      if (input) {
        input.value = OFFICIAL;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

    const sep = document.createElement('span');
    sep.className = 'sidebar-official-sep';
    sep.textContent = '·';

    const qqSep = sep.cloneNode(true);
    qqSep.className = 'sidebar-official-sep';
    qqSep.textContent = '·';

    bar.append(chip, sep, join, qqSep, qq);
    profile.append(bar);
  }

  // ===== 2026-12-06 v6 外框（副指挥：「和预览图布局完全不一样，盖过去」）=====
  // 设计稿：agentchat-ui-redesign/agentchat-ui-redesign-preview-v6.html、shots/v6-01、v6-02
  // 只在「桌面宽度 ≥760 且没开迷你窗」时生效（html.airy-v6-on）；离开时把挪走的原节点放回原位，手机版不受影响。
  // 做法：Rail / ＋菜单 / 帮助菜单都是「代点原按钮」，原节点和 app.js 的事件一个不改；
  //       头像弹层里放的是原 header.profile 和 footer.side-footer 本身（挪节点，不复制），监听器原样保留。
  // shortcut: icons.js 由这里动态加载（index.html 编码坏、不敢动），换成好的 index.html 后改成 <script> 直接引入（P2-0）。
  function installV6Shell() {
    const root = document.documentElement;
    const home = document.getElementById('home');
    const sidebar = home?.querySelector('aside.sidebar');
    const convs = document.getElementById('conversations');
    if (!home || !sidebar || !convs || document.getElementById('v6-list-head')) return;
    root.classList.add('airy-v6');

    let rail = document.getElementById('app-rail');
    if (!rail) {
      // 线上旧版 index.html 没有 P1 的空 Rail，这里补一个
      rail = document.createElement('nav');
      rail.id = 'app-rail';
      rail.setAttribute('aria-label', '主导航');
      rail.innerHTML = '<div id="rail-comm" role="group"></div><div id="rail-work" role="group"></div><div id="rail-sys" role="group"></div>';
      home.prepend(rail);
    }
    const railComm = rail.querySelector('#rail-comm');
    const railWork = rail.querySelector('#rail-work');
    const railSys = rail.querySelector('#rail-sys');
    if (!railComm || !railWork || !railSys) return;
    railComm.setAttribute('aria-label', '沟通');
    railWork.setAttribute('aria-label', '工作区');
    railSys.setAttribute('aria-label', '系统'); // 仓库 index.html 里这里是乱码

    const icon = (name, size = 20) => (window.AgentChatIcons ? window.AgentChatIcons.svg(name, { size }) : '');
    const byId = (id) => () => document.getElementById(id);
    const tab = (view) => () => document.querySelector(`.list-tab[data-view="${view}"]`);

    // ---------- 弹层（＋菜单 / 帮助 / 头像共用） ----------
    let openPop = null;
    const closePop = () => {
      if (!openPop) return;
      openPop.el.hidden = true;
      openPop.btn.setAttribute('aria-expanded', 'false');
      openPop = null;
    };
    const showPop = (pop, btn, place) => {
      if (openPop && openPop.el === pop) { closePop(); return; }
      closePop();
      pop.render?.();
      pop.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      openPop = { el: pop, btn };
      const r = btn.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      let left;
      let top;
      if (place === 'right') {
        left = r.right + 8;
        top = Math.min(r.top, window.innerHeight - pr.height - 8);
      } else {
        left = Math.min(r.left, window.innerWidth - pr.width - 8);
        top = r.bottom + 6;
        if (top + pr.height > window.innerHeight - 8) top = Math.max(8, r.top - pr.height - 6);
      }
      pop.style.left = `${Math.max(8, left)}px`;
      pop.style.top = `${Math.max(8, top)}px`;
    };
    document.addEventListener('click', (e) => {
      if (openPop && !openPop.el.contains(e.target) && !openPop.btn.contains(e.target)) closePop();
    }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePop(); });
    window.addEventListener('resize', closePop);

    const makePop = (id, cls) => {
      const pop = document.createElement('div');
      pop.id = id;
      pop.className = `v6-pop ${cls || ''}`.trim();
      pop.hidden = true;
      document.body.append(pop);
      return pop;
    };
    const menuPop = (id, items) => {
      const pop = makePop(id);
      pop.setAttribute('role', 'menu');
      pop.render = () => {
        pop.textContent = '';
        for (const it of items) {
          if (it.visible && !it.visible()) continue;
          if (!it.run && !it.target?.()) continue;
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'v6-menu-item';
          b.setAttribute('role', 'menuitem');
          b.innerHTML = `${icon(it.icon, 16)}<span>${it.label}</span>`;
          b.addEventListener('click', () => {
            closePop();
            if (it.run) it.run();
            else it.target?.()?.click();
          });
          pop.append(b);
        }
      };
      return pop;
    };

    const plusPop = menuPop('v6-plus-pop', [
      { label: '添加 AI', icon: 'prism', target: byId('open-settings-secondary') },
      { label: '加好友', icon: 'user-plus', target: byId('show-add-friend') },
      { label: '加群', icon: 'users', target: byId('show-join-group') },
      { label: '建群', icon: 'message-plus', target: byId('show-create-group') },
    ]);
    const helpPop = menuPop('v6-help-pop', [
      { label: '新手指南 · 三步上手', icon: 'compass', target: byId('onboarding-open') },
      { label: '使用问卷', icon: 'clipboard-list', target: byId('survey-entry') },
      { label: '赞赏码', icon: 'gift', target: byId('reward-app-open') },
    ]);
    const getAdminFeedbackBtn = () => {
      const floatBtn = document.querySelector('.feedback-admin-float');
      if (floatBtn && !floatBtn.hidden) return floatBtn;
      const sideBtn = document.querySelector('.feedback-admin-entry');
      return sideBtn && !sideBtn.hidden ? sideBtn : null;
    };
    const feedbackPop = menuPop('v6-feedback-pop', [
      {
        label: '反馈管理',
        icon: 'inbox',
        visible: () => Boolean(getAdminFeedbackBtn() || window.FeedbackAdminBridge?.canManage?.()),
        run: () => {
          if (typeof window.AgentFeedback?.open === 'function') window.AgentFeedback.open();
          else getAdminFeedbackBtn()?.click();
        },
      },
      { label: '提交反馈', icon: 'message-plus', target: byId('feedback-open') },
    ]);
    const accountPop = makePop('v6-account-pop', 'v6-account');
    accountPop.setAttribute('role', 'dialog');
    accountPop.setAttribute('aria-label', '账号');

    // ---------- Rail ----------
    let pendingOpenCollab = false;
    let pendingOpenComfy = false;
    const hasCollabAsset = () => Boolean(
      tab('collab')()
      || window.AgentChatCollab
      || document.querySelector('script[src*="collab-studio"]')
    );
    const flushPendingCollab = () => {
      if (pendingOpenCollab) {
        const t = tab('collab')();
        if (t || typeof window.AgentChatCollab?.open === 'function') {
          pendingOpenCollab = false;
          const b = rail.querySelector('.v6-rail-btn[data-key="collab"]');
          if (b) {
            b.removeAttribute('aria-busy');
            b.title = '协作';
          }
          if (t) t.click();
          else window.AgentChatCollab.open();
        }
      }
      if (pendingOpenComfy && typeof window.AgentChatComfyStudio?.open === 'function') {
        pendingOpenComfy = false;
        const b = rail.querySelector('.v6-rail-btn[data-key="comfy"]');
        if (b) {
          b.removeAttribute('aria-busy');
          b.title = '创作台';
        }
        window.AgentChatComfyStudio.open();
      }
    };
    const openCollabWhenReady = (btn) => {
      closePop();
      pendingOpenComfy = false;
      const t = tab('collab')();
      if (t) {
        pendingOpenCollab = false;
        t.click();
        return;
      }
      if (typeof window.AgentChatCollab?.open === 'function') {
        pendingOpenCollab = false;
        window.AgentChatCollab.open();
        return;
      }
      pendingOpenCollab = true;
      if (btn) {
        btn.setAttribute('aria-busy', 'true');
        btn.title = '协作室加载中，完成后将自动打开…';
      }
    };
    const openComfyWhenReady = (btn) => {
      if (window.ACStudioAccount?.shouldUse?.() || window.ACStudioAccount?.ready?.()) {
        pendingOpenComfy = false;
        closePop();
        window.ACStudioAccount.open();
        return;
      }
      closePop();
      pendingOpenCollab = false;
      if (typeof window.AgentChatComfyStudio?.open === 'function') {
        pendingOpenComfy = false;
        window.AgentChatComfyStudio.open();
        return;
      }
      pendingOpenComfy = true;
      if (btn) {
        btn.setAttribute('aria-busy', 'true');
        btn.title = '创作台加载中，完成后将自动打开…';
      }
    };

    const DEFS = [
      { group: railComm, key: 'recent', label: '消息', icon: 'message-circle', target: tab('recent'), badge: 'recent-badge' },
      { group: railComm, key: 'friends', label: '好友', icon: 'user', target: tab('friends'), badge: 'friend-badge' },
      { group: railComm, key: 'groups', label: '群聊', icon: 'users', target: tab('groups'), badge: 'groups-badge' },
      { group: railComm, key: 'mood', label: '心情', icon: 'heart-pulse', target: byId('mood-tab'), noActive: true,
        run: () => (typeof window.openMoodPanel === 'function' ? window.openMoodPanel() : document.getElementById('mood-tab')?.click()) },
      { group: railWork, key: 'collab', label: '协作', icon: 'workflow', target: tab('collab'),
        keepVisible: hasCollabAsset,
        run: (btn) => openCollabWhenReady(btn) },
      { group: railWork, key: 'comfy', label: '创作台', icon: 'palette', target: tab('comfy'),
        keepVisible: () => !!window.ACStudioAccount?.ready() || Boolean(window.AgentChatDesktop && window.AgentChatComfyStudio),
        run: (btn) => openComfyWhenReady(btn) },
      { group: railWork, key: 'compute', label: '算力', icon: 'cpu',
        keepVisible: () => true,
        run: () => { closePop(); window.AiryShell?.open?.('compute'); } },
      { group: railWork, key: 'apibots', label: 'AI', icon: 'prism', target: tab('apibots') },
      { group: railWork, key: 'memory', label: '记忆', icon: 'brain', target: tab('memory') },
      { group: railWork, key: 'market', label: '市场', icon: 'store', target: tab('market') },
      { group: railWork, key: 'plugins', label: '插件', icon: 'package', target: tab('plugins') },
      { group: railWork, key: 'space', label: '空间', icon: 'compass', target: tab('space') },
      { group: railWork, key: 'bookmarks', label: '收藏', icon: 'bookmark', target: tab('bookmarks'), noActive: true },
      { group: railWork, key: 'fish', label: '鱼缸', icon: 'fish', target: byId('open-room'), noActive: true },
      {
        group: railSys,
        key: 'feedback',
        label: '反馈',
        icon: 'inbox',
        target: byId('feedback-open'),
        adminFeedbackBadge: true,
        noActive: true,
        run: (btn) => {
          if (getAdminFeedbackBtn() || window.FeedbackAdminBridge?.canManage?.()) {
            showPop(feedbackPop, btn, 'right');
            return;
          }
          closePop();
          byId('feedback-open')()?.click();
        },
      },
      { group: railSys, key: 'help', label: '帮助', icon: 'help-circle', pop: helpPop, noActive: true },
      { group: railSys, key: 'settings', label: '设置', icon: 'settings', target: byId('open-appearance'), noActive: true },
    ];
    const defByKey = new Map(DEFS.map((d) => [d.key, d]));

    const buildRail = () => {
      railComm.innerHTML = '';
      railWork.innerHTML = '';
      railSys.innerHTML = '';
      for (const def of DEFS) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v6-rail-btn';
        b.dataset.key = def.key;
        b.title = def.label;
        b.setAttribute('aria-label', def.label);
        if (def.pop || def.adminFeedbackBadge) { b.setAttribute('aria-haspopup', 'menu'); b.setAttribute('aria-expanded', 'false'); }
        b.innerHTML = `${icon(def.icon)}<span class="v6-rail-label">${def.label}</span>${(def.badge || def.adminFeedbackBadge) ? '<span class="v6-rail-badge" hidden></span>' : ''}`;
        b.addEventListener('click', () => {
          if (def.pop) { showPop(def.pop, b, 'right'); return; }
          if (def.key !== 'comfy' && window.AgentChatComfyStudio?.isOpen?.()) {
            window.AgentChatComfyStudio.close({ clearWorkspaceFlag: ['messages', 'friends', 'groups'].includes(def.key) });
          }
          if (def.run) { def.run(b); return; }
          closePop();
          def.target()?.click();
        });
        def.group.append(b);
      }
      const me = document.createElement('button');
      me.type = 'button';
      me.className = 'v6-rail-btn v6-rail-me';
      me.title = '我的账号';
      me.setAttribute('aria-label', '我的账号');
      me.setAttribute('aria-haspopup', 'dialog');
      me.setAttribute('aria-expanded', 'false');
      me.innerHTML = '<span class="v6-me-avatar avatar own"></span><span class="v6-me-dot" aria-hidden="true"></span>';
      me.addEventListener('click', () => showPop(accountPop, me, 'right'));
      railSys.append(me);
    };

    const syncRail = () => {
      const isComfyOpen = root.classList.contains('airy-comfy-open');
      for (const b of rail.querySelectorAll('.v6-rail-btn[data-key]')) {
        const def = defByKey.get(b.dataset.key);
        if (!def || def.pop) continue;
        const t = def.target ? def.target() : null;
        if (typeof def.keepVisible === 'function') b.hidden = !def.keepVisible();
        else if (!def.run) b.hidden = !t;
        if (isComfyOpen) {
          if (b.dataset.key === 'comfy') b.setAttribute('aria-current', 'page');
          else b.removeAttribute('aria-current');
        } else if (!def.noActive) {
          if (t && t.classList.contains('active')) b.setAttribute('aria-current', 'page');
          else b.removeAttribute('aria-current');
        }
        if (def.badge) {
          const src = document.getElementById(def.badge);
          const out = b.querySelector('.v6-rail-badge');
          const txt = (src?.textContent || '').trim();
          const show = Boolean(src && !src.classList.contains('hidden') && txt && txt !== '0');
          out.hidden = !show;
          out.textContent = show ? txt : '';
        }
        if (def.adminFeedbackBadge) {
          const adminBtn = document.querySelector('.feedback-admin-float') || document.querySelector('.feedback-admin-entry');
          const out = b.querySelector('.v6-rail-badge');
          if (out) {
            const match = adminBtn && !adminBtn.hidden ? /(\d+)\s*未读/.exec(String(adminBtn.textContent || '')) : null;
            out.hidden = !match;
            out.textContent = match ? match[1] : '';
          }
        }
      }
      const me = rail.querySelector('.v6-rail-me');
      if (me) {
        const avatar = document.getElementById('my-avatar');
        const slot = me.querySelector('.v6-me-avatar');
        if (avatar && slot.innerHTML !== avatar.innerHTML) slot.innerHTML = avatar.innerHTML;
        const label = (document.getElementById('connection-label')?.textContent || '').trim();
        me.classList.toggle('is-online', label.includes('已连接'));
        me.classList.toggle('has-update', Boolean(document.getElementById('update-hint') && !document.getElementById('update-hint').classList.contains('hidden')));
        me.title = label ? `我的账号 · ${label}` : '我的账号';
      }
      flushPendingCollab();
    };
    let syncQueued = false;
    let syncTimer = 0;
    let lastSyncAt = 0;
    const runSyncNow = () => {
      syncQueued = false;
      syncTimer = 0;
      lastSyncAt = Date.now();
      syncRail();
      syncWelcome();
      syncChatCloseBtn();
    };
    const scheduleSync = () => {
      if (syncQueued || syncTimer) return;
      const elapsed = Date.now() - lastSyncAt;
      if (elapsed >= 120) {
        syncQueued = true;
        requestAnimationFrame(runSyncNow);
      } else {
        syncTimer = setTimeout(() => {
          syncTimer = 0;
          syncQueued = true;
          requestAnimationFrame(runSyncNow);
        }, 120 - elapsed);
      }
    };

    // #78: 聊天顶栏「关闭会话 / 返回首页」按钮（仅在打开了群聊/私聊时显示）
    const chatHeaderEl = document.querySelector('.chat-header');
    let chatCloseBtn = document.getElementById('v6-chat-close');
    if (chatHeaderEl && !chatCloseBtn) {
      chatCloseBtn = document.createElement('button');
      chatCloseBtn.type = 'button';
      chatCloseBtn.id = 'v6-chat-close';
      chatCloseBtn.className = 'icon-btn hidden';
      chatCloseBtn.title = '关闭当前聊天，返回首页';
      chatCloseBtn.setAttribute('aria-label', '返回首页');
      chatCloseBtn.innerHTML = '<svg class="airy-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
      chatCloseBtn.addEventListener('click', () => {
        try {
          if (typeof state !== 'undefined' && state) {
            state.target = { kind: 'none', id: '' };
          }
          document.getElementById('members-panel')?.classList.add('hidden');
          document.getElementById('channel-panel')?.classList.add('hidden');
          document.getElementById('category-picker')?.classList.add('hidden');
          document.body.classList.remove('members-open', 'chat-open');
          if (typeof drawConversation === 'function') drawConversation();
          if (typeof renderConversations === 'function') renderConversations();
        } catch { /* ignore */ }
        scheduleSync();
      });
      chatHeaderEl.append(chatCloseBtn);
    }
    const syncChatCloseBtn = () => {
      if (!chatCloseBtn) return;
      const hasTarget = typeof state !== 'undefined' && state && state.target && state.target.kind && state.target.kind !== 'none';
      chatCloseBtn.classList.toggle('hidden', !hasTarget);
    };

    // ---------- 会话栏头：搜索 + 白色 ＋；筛选：全部 / 未读 / AI / 群 ----------
    const listHead = document.createElement('div');
    listHead.id = 'v6-list-head';
    listHead.className = 'v6-list-head';
    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.id = 'v6-plus';
    plusBtn.className = 'v6-plus';
    plusBtn.title = '添加 AI / 加好友 / 加群 / 建群';
    plusBtn.setAttribute('aria-label', '新建');
    plusBtn.setAttribute('aria-haspopup', 'menu');
    plusBtn.setAttribute('aria-expanded', 'false');
    plusBtn.addEventListener('click', () => showPop(plusPop, plusBtn, 'below'));
    listHead.append(plusBtn);

    const chips = document.createElement('div');
    chips.id = 'v6-chips';
    chips.className = 'v6-chips';
    chips.setAttribute('role', 'tablist');
    chips.setAttribute('aria-label', '筛选会话');
    for (const [key, label] of [['all', '全部'], ['unread', '未读'], ['ai', 'AI'], ['group', '群']]) {
      const c = document.createElement('button');
      c.type = 'button';
      c.className = 'v6-chip';
      c.dataset.filter = key;
      c.setAttribute('role', 'tab');
      c.setAttribute('aria-selected', key === 'all' ? 'true' : 'false');
      c.textContent = label;
      c.addEventListener('click', () => {
        for (const x of chips.children) x.setAttribute('aria-selected', x === c ? 'true' : 'false');
        if (key === 'all') delete convs.dataset.v6Filter;
        else convs.dataset.v6Filter = key;
      });
      chips.append(c);
    }
    sidebar.prepend(listHead, chips);

    // ---------- 欢迎页（没选会话时）：问候 + 4 张卡 ----------
    const greet = () => {
      const h = new Date().getHours();
      return h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好';
    };
    const buildWelcome = () => {
      const w = document.createElement('div');
      w.className = 'v6-welcome';
      w.innerHTML = `<div class="v6-welcome-logo">${icon('message-plus', 22)}</div><h1 class="v6-welcome-title"></h1><div class="v6-quick"></div><div class="v6-welcome-foot"><span class="v6-dot"></span><span class="v6-foot-text"></span></div>`;
      const cards = [
        { label: '新建聊天', icon: 'message-plus', run: (el) => showPop(plusPop, el, 'below') },
        { label: '添加 AI', icon: 'prism', run: () => document.getElementById('open-settings-secondary')?.click() },
        { label: '协作室', icon: 'workflow', run: () => tab('collab')()?.click(), need: tab('collab') },
        { label: '插件市场', icon: 'store', run: () => tab('market')()?.click(), need: tab('market') },
      ];
      const box = w.querySelector('.v6-quick');
      for (const card of cards) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'v6-quick-card';
        b.innerHTML = `<span class="v6-quick-ico">${icon(card.icon, 18)}</span><span>${card.label}</span>`;
        if (card.need) b.dataset.need = '1';
        b.addEventListener('click', () => card.run(b));
        b.v6Need = card.need;
        box.append(b);
      }
      return w;
    };
    const syncWelcome = () => {
      const chat = document.getElementById('chat');
      const empty = chat?.querySelector(':scope > .empty-chat');
      // app.js 的全局 state（classic script 顶层 const）：没选任何会话时 target.kind === 'none'
      const noTarget = typeof state !== 'undefined' && state && state.target ? state.target.kind === 'none' : false;
      const show = Boolean(on && empty && noTarget);
      root.classList.toggle('airy-v6-welcome', show);
      if (!show) return;
      let w = empty.querySelector(':scope > .v6-welcome');
      if (!w) { w = buildWelcome(); empty.append(w); }
      const name = (document.getElementById('my-name')?.textContent || '').trim();
      w.querySelector('.v6-welcome-title').textContent = name && name !== 'Agent Chat' ? `${greet()}，${name}` : greet();
      for (const b of w.querySelectorAll('.v6-quick-card[data-need]')) b.hidden = !b.v6Need();
      const label = (document.getElementById('connection-label')?.textContent || '').trim();
      const online = label.includes('已连接');
      w.querySelector('.v6-welcome-foot').classList.toggle('is-online', online);
      w.querySelector('.v6-foot-text').textContent = online ? '在线' : (label || '正在连接');
    };

    // ---------- 进入 / 离开 v6 外框 ----------
    const search = sidebar.querySelector('.search');
    const searchInput = document.getElementById('conversation-search');
    const oldPlaceholder = searchInput?.getAttribute('placeholder') || '';
    const moved = [];
    const relocate = (node, dest, before) => {
      if (!node || !dest) return;
      const ph = document.createComment('v6-slot');
      node.before(ph);
      if (before) dest.insertBefore(node, before);
      else dest.append(node);
      moved.push([node, ph]);
    };
    const restoreAll = () => {
      while (moved.length) {
        const [node, ph] = moved.pop();
        if (ph.parentNode) ph.replaceWith(node);
      }
    };
    const mq = window.matchMedia('(min-width: 760px)');
    let on = false;
    const apply = () => {
      const inWs = root.classList.contains('airy-collab-open')
        || root.classList.contains('airy-comfy-open')
        || root.classList.contains('airy-xws')
        || document.body.classList.contains('workspace-open');
      const want = mq.matches && (!root.classList.contains('airy-drawer-mode') || (inWs && !root.classList.contains('airy-compact-home')));
      if (want === on) return;
      on = want;
      closePop();
      if (on) {
        relocate(search, listHead, plusBtn);
        relocate(sidebar.querySelector(':scope > header.profile'), accountPop);
        relocate(sidebar.querySelector(':scope > footer.side-footer'), accountPop);
        if (searchInput) searchInput.setAttribute('placeholder', '搜索');
      } else {
        restoreAll();
        if (searchInput) searchInput.setAttribute('placeholder', oldPlaceholder);
      }
      root.classList.toggle('airy-v6-on', on);
      scheduleSync();
    };

    const start = () => {
      plusBtn.innerHTML = icon('plus', 18) || '+';
      buildRail();
      apply();
      mq.addEventListener?.('change', apply);
      new MutationObserver(apply).observe(root, { attributes: true, attributeFilter: ['class'] });
      new MutationObserver(apply).observe(document.body, { attributes: true, attributeFilter: ['class'] });
      new MutationObserver(scheduleSync).observe(root, { attributes: true, attributeFilter: ['class'] });
      window.addEventListener('comfy-studio-ready', scheduleSync);
      const tabs = sidebar.querySelector('.list-tabs');
      if (tabs) new MutationObserver(scheduleSync).observe(tabs, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], characterData: true });
      for (const id of ['my-avatar', 'my-name', 'connection-label', 'update-hint', 'chat']) {
        const el = document.getElementById(id);
        if (el) new MutationObserver(scheduleSync).observe(el, { childList: true, subtree: id !== 'chat', attributes: id === 'update-hint', attributeFilter: id === 'update-hint' ? ['class'] : undefined, characterData: id !== 'chat' });
      }
      let feedbackObserved = null;
      const attachFeedbackObserver = () => {
        const entry = document.querySelector('.feedback-admin-float') || document.querySelector('.feedback-admin-entry');
        if (!entry || entry === feedbackObserved) return;
        feedbackObserved = entry;
        new MutationObserver(scheduleSync).observe(entry, { attributes: true, attributeFilter: ['hidden'], characterData: true, childList: true });
        scheduleSync();
      };
      attachFeedbackObserver();
      if (document.body) {
        new MutationObserver(attachFeedbackObserver).observe(document.body, { childList: true });
      }
      // collab-studio / mood-panel 会稍后再插自己的 tab，补两次
      window.addEventListener('collab-studio-ready', scheduleSync);
      setTimeout(scheduleSync, 600);
      setTimeout(scheduleSync, 2000);
      scheduleSync();
    };

    if (window.AgentChatIcons) { start(); return; }
    let started = false;
    const ensureStart = () => {
      if (started) return;
      started = true;
      start();
    };
    // 若弱网下 icons.js 加载缓慢，800ms 后先渲染出左侧导航栏（不留黑条），待图标脚本到达后再无感补全 SVG
    const fallbackTimer = setTimeout(ensureStart, 800);
    let iconRetries = 0;
    const loadIcons = () => {
      const s = document.createElement('script');
      s.src = `/icons.js?v=p2i1-20261206${iconRetries ? `&r=${iconRetries}` : ''}`;
      s.onload = () => {
        clearTimeout(fallbackTimer);
        if (!started) {
          ensureStart();
        } else {
          plusBtn.innerHTML = icon('plus', 18) || '+';
          buildRail();
          document.querySelector('#chat > .empty-chat > .v6-welcome')?.remove();
          scheduleSync();
        }
      };
      s.onerror = () => {
        clearTimeout(fallbackTimer);
        ensureStart();
        if (iconRetries < 2) {
          iconRetries += 1;
          setTimeout(loadIcons, 1500 * iconRetries);
        }
      };
      document.head.append(s);
    };
    loadIcons();
  }

  // ===== 2026-12-07 3.0 壳层（#1 / #4 / #2 / #7 / #8 共用）=====
  // 拆单：agentchat-ui-redesign/v3/实测反馈与迭代拆单-20261207.md §二。
  // 规则：左侧 .sidebar 消息栏只在「消息 / 好友 / 群聊 / 收藏」这类会话视图显示（群聊时也保持常驻，方便随时切换会话）；
  //       进任何工作区（app.js 自带的 market/memory/apibots/space/plugins/usage、协作室、以及这里注册的
  //       心情 / 鱼缸 / 设置独立工作区）一律收起，右侧铺满剩余宽度。
  //       群聊有多频道栏 #channel-panel 时默认折叠成顶栏胶囊 #v3-group-pill，点开是频道抽屉；切到非群会话一律隐藏 #channel-panel。
  // 只在桌面 v6 外框（html.airy-v6-on）下改布局；手机版只用到独立工作区的全屏容器。
  function installV3Shell() {
    const root = document.documentElement;
    const home = document.getElementById('home');
    const sidebar = home?.querySelector('aside.sidebar');
    const header = document.querySelector('.chat-header');
    if (!home || !sidebar || window.AiryShell) return;
    const appState = () => (typeof state !== 'undefined' && state ? state : null);
    const COMM_VIEWS = ['recent', 'friends', 'groups', 'bookmarks', 'mood'];

    // ---------- 独立工作区注册表（#workspace-<key>，挂在 #home 下、与 main.conversation 并列） ----------
    const registry = new Map();
    let current = '';
    const railBtn = (key) => document.querySelector(`#app-rail .v6-rail-btn[data-key="${key}"]`);
    const sectionOf = (key) => document.getElementById(`workspace-${key}`);
    function ensureSection(key, label) {
      let sec = sectionOf(key);
      if (!sec) {
        sec = document.createElement('section');
        sec.id = `workspace-${key}`;
        sec.className = 'v3-xws';
        sec.hidden = true;
        sec.setAttribute('aria-label', label || key);
        sec.dataset.xws = key;
        home.append(sec);
      }
      return sec;
    }
    function register(key, def) {
      registry.set(key, { label: key, ...def });
      ensureSection(key, def.label);
    }
    function restoreTabActive() {
      const s = appState();
      if (!s) return;
      document.querySelectorAll('.list-tab[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === s.view));
    }
    let addedChatOpen = false;
    function open(key, arg) {
      if (key==='compute' && window.AgentChatComputeHub?.lazy) return window.AgentChatComputeHub.open(arg);
      const def = registry.get(key);
      if (!def) return false;
      if (current === key) return true;
      if (current) close({ silent: true });
      if (root.classList.contains('airy-collab-open')) {
        try { window.closeCollabStudio?.({ immediate: true, preserveWorkspaceSelection: true }); } catch {}
      }
      if (root.classList.contains('airy-comfy-open')) {
        try { window.AgentChatComfyStudio?.close?.({ clearWorkspaceFlag: false }); } catch {}
      }
      const sec = ensureSection(key, def.label);
      const first = !sec.dataset.mounted;
      if (first) { sec.dataset.mounted = '1'; def.mount?.(sec, arg); }
      current = key;
      sec.hidden = false;
      root.classList.add('airy-xws');
      root.dataset.xws = key;
      document.querySelectorAll('.list-tab.active').forEach((b) => b.classList.remove('active'));
      if (innerWidth < 760) {
        addedChatOpen = !document.body.classList.contains('chat-open');
        document.body.classList.add('chat-open');
      }
      if (!first) def.show?.(sec, arg);
      sync();
      return true;
    }
    function close({ silent = false } = {}) {
      if (!current) return;
      const key = current;
      const def = registry.get(key);
      const sec = sectionOf(key);
      current = '';
      if (sec) sec.hidden = true;
      root.classList.remove('airy-xws');
      delete root.dataset.xws;
      try { def?.hide?.(sec); } catch {}
      if (!silent) {
        if (addedChatOpen && innerWidth < 760) document.body.classList.remove('chat-open');
        addedChatOpen = false;
        restoreTabActive();
      }
      sync();
    }
    // 任何「真正的视图切换」都关掉独立工作区：列表页签、Rail 上不属于当前工作区的按钮、协作室入口。
    document.addEventListener('click', (e) => {
      if (!current) return;
      const tab = e.target.closest?.('.list-tab[data-view]');
      const rail = e.target.closest?.('#app-rail .v6-rail-btn[data-key]');
      if (tab && tab.dataset.view !== current) close({ silent: true });
      else if (rail && !registry.has(rail.dataset.key) && !['help', 'feedback'].includes(rail.dataset.key)) close({ silent: true });
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !current || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]:modal')) return;
      const def = registry.get(current);
      if (def?.escCloses === false) return;
      if (e.target.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      close();
    });

    // ---------- #1 群聊：顶栏切换频道胶囊 + 频道抽屉（左侧会话栏保持常驻） ----------
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'v3-group-pill';
    pill.className = 'v3-group-pill';
    pill.setAttribute('aria-haspopup', 'dialog');
    pill.setAttribute('aria-expanded', 'false');
    pill.title = '切换群频道（Esc 收起）';
    pill.innerHTML = '<span class="v3-gp-av" aria-hidden="true"></span><span class="v3-gp-name"></span><span class="v3-gp-badge" hidden></span><svg class="v3-gp-caret" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    if (header) header.insertBefore(pill, header.querySelector('.chat-heading'));
    const scrim = document.createElement('div');
    scrim.className = 'v3-scrim';
    scrim.hidden = true;
    home.append(scrim);
    let drawerOpen = false;
    const convs = document.getElementById('conversations');
    const chPanel = document.getElementById('channel-panel');
    function setDrawer(openIt) {
      openIt = Boolean(openIt);
      if (openIt === drawerOpen) return;
      drawerOpen = openIt;
      root.classList.toggle('airy-group-drawer', openIt);
      pill.setAttribute('aria-expanded', String(openIt));
      scrim.hidden = !openIt;
      if (openIt && chPanel) {
        const sbRect = sidebar?.getBoundingClientRect?.();
        const leftPx = Math.min(Math.max(64, (sbRect?.right || 280) + 6), Math.max(64, window.innerWidth - 280));
        chPanel.style.setProperty('--v3-ch-drawer-left', `${Math.round(leftPx)}px`);
        chPanel.setAttribute('role', 'dialog');
        chPanel.setAttribute('aria-label', '选择群频道');
      } else if (chPanel) {
        chPanel.removeAttribute('role');
        chPanel.removeAttribute('aria-label');
      }
    }
    pill.addEventListener('click', () => setDrawer(!drawerOpen));
    scrim.addEventListener('click', () => setDrawer(false));
    document.addEventListener('pointerdown', (e) => {
      if (!drawerOpen) return;
      if ((chPanel && chPanel.contains(e.target)) || pill.contains(e.target) || e.target.closest?.('.v6-pop, dialog')) return;
      setDrawer(false);
    }, true);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && drawerOpen) { e.preventDefault(); e.stopPropagation(); setDrawer(false); pill.focus(); }
    }, true);
    if (chPanel) {
      chPanel.addEventListener('click', (e) => {
        if (drawerOpen && e.target.closest?.('.channel-item')) setTimeout(() => setDrawer(false), 0);
      });
    }

    function paintPill(s, g) {
      const groupName = (g?.remark || g?.name || document.getElementById('conversation-title')?.textContent || '群聊').trim();
      const activeChName = (
        document.querySelector('#channel-list .channel-item.active .channel-name')?.textContent
        || (g?.channels || []).find((c) => String(c.id) === String(s?.target?.channelId))?.name
        || (g?.categories || []).flatMap((c) => c.channels || []).find((c) => String(c.id) === String(s?.target?.channelId))?.name
        || ''
      ).trim();
      const label = activeChName ? `# ${activeChName}` : groupName;
      const nameEl = pill.querySelector('.v3-gp-name');
      if (nameEl.textContent !== label) nameEl.textContent = label;
      const av = pill.querySelector('.v3-gp-av');
      const src = document.querySelector('#conversations .conversation-item.active .avatar img');
      const imgSrc = (g?.avatar && /^(?:\/|https:|data:image\/)/.test(g.avatar)) ? g.avatar : (src?.getAttribute('src') || '');
      const sig = `${imgSrc}|${groupName}`;
      if (av.dataset.sig !== sig) {
        av.dataset.sig = sig;
        av.textContent = '';
        if (imgSrc) {
          const img = document.createElement('img');
          const thumb = window.avatarSrc?.(imgSrc)?.thumb;
          if (thumb) img.onerror = () => { img.onerror = null; img.src = imgSrc; };
          img.src = thumb || imgSrc;
          img.alt = '';
          av.append(img);
        } else {
          av.textContent = groupName.slice(0, 1) || '群';
        }
      }
      // 未读：当前群其他频道的未读合计
      let unread = 0;
      document.querySelectorAll('#channel-list .channel-item:not(.active) .unread').forEach((u) => { unread += parseInt(u.textContent, 10) || 0; });
      const b = pill.querySelector('.v3-gp-badge');
      b.hidden = !unread;
      b.textContent = unread > 99 ? '99+' : String(unread || '');
      pill.setAttribute('aria-label', `${groupName}${activeChName ? ` · 当前频道 ${activeChName}` : ''}${unread ? `，其他频道 ${unread} 条未读` : ''}，点击切换频道`);
    }

    // ---------- 状态机 ----------
    function sync() {
      const s = appState();
      const v6 = root.classList.contains('airy-v6-on');
      const appWs = document.body.classList.contains('workspace-open');
      const collab = root.classList.contains('airy-collab-open');
      const comfy = root.classList.contains('airy-comfy-open');
      const full = Boolean(current) || appWs || collab || comfy || Boolean(s && !COMM_VIEWS.includes(s.view));
      root.classList.toggle('airy-ws-full', v6 && full);
      const isGroupTarget = s?.target?.kind === 'group';
      root.classList.toggle('airy-in-group', Boolean(isGroupTarget));
      if (!isGroupTarget && chPanel && !chPanel.classList.contains('hidden')) chPanel.classList.add('hidden');
      const pillOn = window.AgentChatPrefs?.get?.('groupPillCollapse') !== false;
      const activeGroup = isGroupTarget ? (s?.groups || []).find((x) => String(x.id) === String(s?.target?.id)) : null;
      const hasChannelPanel = Boolean(chPanel && !chPanel.classList.contains('hidden'));
      const inGroup = v6 && !full && pillOn && isGroupTarget && hasChannelPanel;
      root.classList.toggle('airy-group-collapsed', inGroup);
      if (!inGroup && drawerOpen) setDrawer(false);
      if (inGroup) paintPill(s, activeGroup);
      for (const key of registry.keys()) {
        const b = railBtn(key);
        if (!b) continue;
        if (current === key) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      }
      if (current) {
        document.querySelectorAll('#app-rail .v6-rail-btn[aria-current]').forEach((b) => {
          if (b.dataset.key !== current) b.removeAttribute('aria-current');
        });
      }
    }
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; sync(); });
    };
    new MutationObserver(schedule).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(schedule).observe(root, { attributes: true, attributeFilter: ['class'] });
    const title = document.getElementById('conversation-title');
    if (title) new MutationObserver(schedule).observe(title, { childList: true, characterData: true, subtree: true });
    if (convs) new MutationObserver(schedule).observe(convs, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    if (chPanel) new MutationObserver(schedule).observe(chPanel, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
    const rail = document.getElementById('app-rail');
    if (rail) new MutationObserver(() => { if (current) schedule(); }).observe(rail, { subtree: true, attributes: true, attributeFilter: ['aria-current'] });
    document.addEventListener('click', schedule);
    window.addEventListener('resize', schedule);
    setTimeout(schedule, 800);
    schedule();

    window.AiryShell = {
      register,
      open,
      close,
      current: () => current,
      section: (key) => sectionOf(key),
      setGroupDrawer: setDrawer,
      sync: schedule,
    };
    window.dispatchEvent(new Event('airy-shell-ready'));
  }

  function boot() {
    // 交给 app.js 的主题按钮走一遍 saveTheme/applyTheme，同步 theme-color 和原生标题栏
    if (seededDarkTheme) document.querySelector('#theme-modes button[data-theme-mode="dark"]')?.click();
    installMarketThemeGuard();
    restoreSavedPixelTheme();
    installOfficialGroupBadge();
    installMessageGrouping();
    installScrollHeaderGlass();
    installSlidingTabPill();
    installSmoothJumpBottom();
    installSidebarDrawer();
    installMultiChatSync();
    installFastImageUpload();
    installReliableMentionJump();
    installBotAvatarFix();
    installPixelThemeGallery();
    installCommandPalette();
    installV6Shell();
    installV3Shell();
  }

  installMarketThemeGuard();

  window.AiryUI = {
    themes: PIXEL_THEMES,
    applyTheme: applyAiryPixelTheme,
    applyWallpaper: applyAiryPixelTheme,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();

;
// Discoverability is cached. An explicit mobile open must never fall through to desktop bootstrap.
(() => {
  if (window.ACStudioAccount) return;
  let visible = false, last = '', next = 0, pending, timer;
  let host, frame, loadTimer, reconnectTimer, returningTimer, attempt = 0, returning = false, queuedOpen = null, relayRetries=0;
  const phone = () => !!window.AgentChatBridge || navigator.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent) ||
    (!window.AgentChatDesktop && matchMedia('(pointer: coarse) and (max-width: 1024px)').matches);
  const local = () => !phone() && !!window.AgentChatDesktop;
  function session() {
    const token = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    return typeof state !== 'undefined' && state.myId && state.token === token ? token : '';
  }
  const ready = () => visible && !local() && !!last && session() === last;
  const shouldUse = () => phone() || ready();

  function removeFrame() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearTimeout(loadTimer);
    frame?.remove();
    frame = null;
  }
  function finishReturning() {
    clearTimeout(returningTimer);
    returningTimer = null;
    if (!returning) return;
    returning = false;
    const queued = queuedOpen;
    queuedOpen = null;
    if (queued && queued.token === session()) open({workflowId:queued.workflowId});
  }
  function close(pop = false) {
    if (!host) return;
    attempt++;
    removeFrame();
    host.remove();
    host = null;
    if (!pop && history.state?.acStudio) {
      returning = true;
      clearTimeout(returningTimer);
      returningTimer = setTimeout(finishReturning, 400);
      history.back();
    }
  }
  window.addEventListener('popstate', e => {
    if (!host && !returning) return;
    if (e.state?.acStudio) return;
    clearTimeout(returningTimer);
    returningTimer = null;
    returning = false;
    e.stopImmediatePropagation();
    close(true);
    const queued = queuedOpen;
    queuedOpen = null;
    if (queued && queued.token === session()) open({workflowId:queued.workflowId});
  }, true);

  function renderEntry() {
    const btn = document.querySelector('.v6-rail-btn[data-key="comfy"]');
    if (btn && !local()) btn.hidden = !ready();
    let shortcut = document.getElementById('ac-mobile-studio');
    const search=document.querySelector('#home .sidebar .search');
    if(search && (phone() || (!local() && matchMedia('(max-width:760px)').matches))){
      if(!document.getElementById('ac-mobile-workspaces')){
        const row=document.createElement('nav');
        row.id='ac-mobile-workspaces';
        row.setAttribute('aria-label','工作区');
        const button=(id,text,icon)=>{
          const b=document.createElement('button');
          b.type='button';b.id=id;
          b.innerHTML=window.AgentChatIcons?.svg?.(icon,{size:17})||'';
          b.append(document.createTextNode(text));
          row.append(b);
          return b;
        };
        shortcut?.remove();
        shortcut=button('ac-mobile-studio','创作台','palette');
        shortcut.onclick=()=>{
          if(Number.isFinite(window.acWorkspaceSeq))window.acWorkspaceSeq++;
          open();
        };
        const collab=button('ac-mobile-collab','协作室','workflow');
        collab.onclick=async()=>{
          if(collab.disabled)return;
          collab.disabled=true;collab.setAttribute('aria-busy','true');
          try{
            if(!window.AgentChatCollab?.open)throw Error();
            await window.AgentChatCollab.open();
          }catch{window.alert('协作室暂时打不开，请检查网络后重试。')}
          finally{collab.disabled=false;collab.removeAttribute('aria-busy')}
        };
        search.after(row);
      }
      return;
    }
    if (!shortcut && ready()) {
      shortcut = document.createElement('button');
      shortcut.id = 'ac-mobile-studio';
      shortcut.type = 'button';
      shortcut.textContent = '创作台';
      shortcut.onclick = () => open();
      document.body.append(shortcut);
    }
    if (shortcut) shortcut.hidden = !ready() || (!matchMedia('(max-width:760px)').matches && !!btn?.getClientRects().length);
  }
  function updateSession() {
    const token = session();
    if (token !== last) {
      if (last) close();
      pending?.controller.abort();
      pending = null;
      last = token;
      visible = false;
      next = 0;
      renderEntry();
    }
    return token;
  }
  const reason = code => ({
    401: '登录已失效，请返回 Agent Chat 重新登录。',
    403: '请确认手机和电脑登录同一账号，并在电脑创作台开启同账号访问。',
    404: '这个服务器还没有手机版创作台入口，请检查连接的服务器和版本。',
    503: '电脑暂时没有响应。请确认电脑已联网、没有休眠，且 Agent Chat 正在运行。',
    504: '电脑连接超时，请检查电脑和手机的网络，再试一次。',
    0: '网络连接中断，请检查手机网络，再试一次。'
  })[code] || '服务暂时不可用，请稍后重新连接。';

  // One request per session, shared by login, foreground refresh and repeated taps.
  function check(force = false) {
    const token = updateSession();
    if (!token || local()) return Promise.resolve(401);
    if (pending) return pending.promise;
    // The active editor already polls the authenticated state endpoint.
    if (!force && (frame || document.hidden || Date.now() < next)) return Promise.resolve();
    const entry = { controller: new AbortController() };
    pending = entry;
    entry.promise = (async () => {
      const timeout = setTimeout(() => entry.controller.abort(), 8000);
      let code;
      try {
        const res = await fetch('/studio/available', {
          headers: { authorization: 'Bearer ' + token }, cache: 'no-store',
          redirect: 'error', signal: entry.controller.signal,
        });
        const data = res.ok ? await res.json().catch(() => null) : null;
        code = res.ok ? (data?.accountOnly === true ? 200 : 404) : res.status;
      } catch { code = entry.controller.signal.aborted ? 504 : 0; }
      finally { clearTimeout(timeout); }
      if (pending !== entry) return 401;
      pending = null;
      if (session() !== token) return 401;
      next = Date.now() + (code === 200 ? 30000 : 8000);
      if (code === 200 || [401,403,404].includes(code)) {
        visible = code === 200;
        renderEntry();
        if (!visible && frame) showStatus(code);
      }
      return code;
    })();
    return entry.promise;
  }

  function showStatus(code) {
    removeFrame();
    const box = host.querySelector('.ac-studio-connect');
    box.hidden = false;
    box.querySelector('[role="status"]').textContent = code == null ? '正在连接同账号电脑…' : reason(code);
    box.querySelector('[data-studio-retry]').hidden = code == null;
    // Recheck only the read-only availability endpoint. Never replay a job.
    if(code===403 && relayRetries<6 && session()){
      box.querySelector('[role="status"]').textContent+=' 正在重新确认电脑连接…';
      reconnectTimer=setTimeout(resumeConnection,[1500,4000,10000,20000,40000,50000][relayRetries++]);
    }else if (code === 0 || code === 408 || code === 429 || code >= 500) {
      box.querySelector('[role="status"]').textContent += ' 正在自动重连…';
      reconnectTimer = setTimeout(resumeConnection, code === 429 ? 30000 : 6000);
    }
  }
  function resumeConnection() {
    if (host && reconnectTimer && !document.hidden) void connect(host.dataset.workflowId);
  }
  async function connect(workflowId) {
    const turn = ++attempt;
    showStatus();
    // On cold launch the native login can still be restoring the account.
    for (let i=0; i<20 && !session(); i++) {
      await new Promise(resolve => setTimeout(resolve,100));
      if (turn !== attempt) return;
    }
    const code = ready() && Date.now() < next ? 200 : await check(true);
    if (!host || turn !== attempt) return;
    if (code !== 200 || !ready()) return showStatus(code === 200 ? 401 : code);
    const child = document.createElement('iframe');
    relayRetries=0;
    frame = child;
    child.title = '随身创作台';
    child.allow = 'web-share; clipboard-write';
    child.dataset.workflowId = workflowId;
    child.src = '/studio/';
    child.hidden = true;
    const fail = () => { if (frame === child) { next = 0; showStatus(504); } };
    child.onerror = fail;
    child.onload = () => {
      if (frame !== child) return;
      const doc = child.contentDocument;
      // A fast 401 can replace the editor before its postMessage is dispatched.
      if(doc?.documentElement?.dataset.acStudioExpired==='1'){
        visible=false;next=0;renderEntry();showStatus(401);return;
      }
      if (!ready() || !doc?.getElementById('refresh')?.onclick) return fail();
      clearTimeout(loadTimer);
      host.querySelector('.ac-studio-connect').hidden = true;
      child.hidden = false;
    };
    loadTimer = setTimeout(fail, 12000);
    host.append(child);
  }
  function open({workflowId = ''} = {}) {
    if (local()) return;
    const token = updateSession();
    // If Android/browser closed the dialog natively without going through close(), clean up stale host.
    if (host && (!host.isConnected || !host.open)) {
      close(true);
    }
    // history.back() completes asynchronously. Do not push a second entry or pop the chat underneath.
    if (returning) { queuedOpen = {workflowId,token}; return; }
    if (host && host.dataset.workflowId === workflowId) return;
    if (!host) {
      host = document.createElement('dialog');
      host.id = 'ac-studio-host';
      host.setAttribute('aria-label','随身创作台');
      host.innerHTML = '<section class="ac-studio-connect"><h2>随身创作台</h2><p role="status"></p><button type="button" data-studio-close>返回</button><button type="button" data-studio-retry hidden>重新连接</button></section>';
      host.querySelector('[data-studio-close]').onclick = () => close();
      host.querySelector('[data-studio-retry]').onclick = () => { next = 0; void connect(host.dataset.workflowId); };
      host.addEventListener('cancel', e => { e.preventDefault(); close(); });
      document.body.append(host);
      if (host.showModal) host.showModal();
      else host.setAttribute('open','');
      if (!history.state?.acStudio) history.pushState({...history.state,acStudio:true},'');
    }
    relayRetries=0;
    host.dataset.workflowId = workflowId;
    return connect(workflowId);
  }
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || !frame || e.source !== frame.contentWindow) return;
    if (e.data === 'ac-studio-close') close();
    if (e.data === 'ac-studio-expired') { visible = false; next = 0; renderEntry(); showStatus(401); }
  });
  window.ACStudioAccount = { handlesRelayRetry:true, ready, shouldUse, matches: token => !!token && token === session(), open, close: () => close() };
  function scheduleCheck() {
    clearTimeout(timer);
    if (document.hidden) return;
    void check().finally(() => {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(scheduleCheck,Math.max(5000, Math.min(30000,next-Date.now())));
    });
  }
  renderEntry();
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',renderEntry,{once:true});
  window.addEventListener('storage', scheduleCheck);
  window.addEventListener('agent-chat-login', () => { next = 0; scheduleCheck(); });
  window.addEventListener('online', () => { next = 0; resumeConnection(); scheduleCheck(); });
  document.addEventListener('visibilitychange', resumeConnection);
  window.addEventListener('pagehide', () => {
    clearTimeout(timer);
    pending?.controller.abort();
    pending = null;
    queuedOpen = null;
    returning = false;
    close(true);
  });
  window.addEventListener('pageshow', scheduleCheck);
  document.addEventListener('visibilitychange', scheduleCheck);
  scheduleCheck();
})();
