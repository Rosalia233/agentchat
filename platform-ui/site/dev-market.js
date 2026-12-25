// Agent Chat 官网开发专区 & 公开插件市场脚本 (/dev & /plugins)
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // 主题同步（与官网首页共用 agent-chat-site-theme）
  function setTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t === 'dark' ? '#161616' : '#F8F8F8');
    try { localStorage.setItem('agent-chat-site-theme', t); } catch {}
  }

  try {
    const saved = localStorage.getItem('agent-chat-site-theme');
    if (saved === 'light' || saved === 'dark') setTheme(saved);
  } catch {}

  $('theme-btn')?.addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  // 顶部导航阴影线
  const nav = $('nav');
  if (nav) {
    const onScroll = () => nav.classList.toggle('scrolled', window.scrollY > 12);
    addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // 开发专区代码块一键复制
  function copyText(text, btn) {
    const label = btn.textContent;
    const mark = () => {
      btn.textContent = '✓ 已复制';
      setTimeout(() => { btn.textContent = label; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(mark).catch(() => fallbackCopy(text, mark));
    } else {
      fallbackCopy(text, mark);
    }
  }

  function fallbackCopy(text, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) { done(); return; }
    } catch {}
    window.prompt('复制代码内容', text);
  }

  for (const btn of document.querySelectorAll('.copy-btn[data-copy]')) {
    btn.addEventListener('click', () => {
      const codeEl = $(`code-${btn.dataset.copy}`);
      if (codeEl) copyText(codeEl.textContent || '', btn);
    });
  }

  // 公开插件市场 (/plugins)
  const marketApp = $('market-app');
  if (!marketApp) return;

  const grid = $('market-grid');
  const qInput = $('market-q');
  const sortSelect = $('market-sort');
  const chips = Array.from(document.querySelectorAll('.market-chip[data-kind]'));

  const state = {
    kind: 'all',
    sort: 'hot',
    q: '',
    items: [],
    officialConnectors: [],
  };

  function formatBytes(v) {
    const n = Number(v) || 0;
    if (!n) return '';
    if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  function renderStats() {
    const installableCount = state.items.filter((x) => x.installable).length;
    const totalDownloads = state.items.reduce((acc, x) => acc + (Number(x.downloadCount) || 0), 0);
    if ($('stat-total')) $('stat-total').textContent = String(state.items.length + state.officialConnectors.length);
    if ($('stat-installable')) $('stat-installable').textContent = String(installableCount);
    if ($('stat-official')) $('stat-official').textContent = String(state.officialConnectors.length);
    if ($('stat-downloads')) $('stat-downloads').textContent = String(totalDownloads);
  }

  function buildCard(entry) {
    const card = document.createElement('article');
    card.className = 'm-card';

    const head = document.createElement('div');
    head.className = 'm-card-head';
    const title = document.createElement('h3');
    title.className = 'm-card-title';
    title.textContent = entry.title;

    const badge = document.createElement('span');
    if (entry.isOfficial) {
      badge.className = 'plug-badge sky';
      badge.textContent = entry.badgeText || '官方连接器';
    } else if (entry.installable) {
      badge.className = 'plug-badge ok';
      badge.textContent = '可一键安装';
    } else {
      badge.className = 'plug-badge';
      badge.textContent = '外部工具包';
    }
    head.append(title, badge);
    card.append(head);

    const meta = document.createElement('div');
    meta.className = 'm-card-meta';
    for (const part of entry.metaParts.filter(Boolean)) {
      const span = document.createElement('span');
      span.textContent = part;
      meta.append(span);
    }
    if (meta.children.length) card.append(meta);

    const note = document.createElement('p');
    note.className = 'm-card-note';
    note.textContent = entry.description || '点击下方直接下载压缩包，包内附说明文档。';
    card.append(note);

    if (entry.tags && entry.tags.length) {
      const tags = document.createElement('div');
      tags.className = 'm-tags';
      for (const t of entry.tags.slice(0, 5)) {
        const tag = document.createElement('span');
        tag.className = 'm-tag';
        tag.textContent = t;
        tags.append(tag);
      }
      card.append(tags);
    }

    const foot = document.createElement('div');
    foot.className = 'm-card-foot';
    const hint = document.createElement('span');
    hint.className = 'm-hint';
    hint.textContent = entry.installable
      ? '客户端「从文件安装」直接启用'
      : (entry.isOfficial ? 'Bot 外部桥接包' : '下载后按压缩包内说明使用');

    const dl = document.createElement('a');
    dl.className = 'btn primary';
    dl.style.height = '32px';
    dl.style.fontSize = '13px';
    dl.href = entry.url;
    dl.setAttribute('download', entry.file || '');
    dl.textContent = entry.size ? `下载 (${formatBytes(entry.size)})` : '下载 (.zip)';
    foot.append(hint, dl);
    card.append(foot);

    return card;
  }

  function renderCards() {
    if (!grid) return;
    const kw = state.q.trim().toLowerCase();
    const list = [];

    if (state.kind === 'all' || state.kind === 'official') {
      const seenKeys = new Set();
      for (const c of state.officialConnectors) {
        const dedupeKey = `${c.platform || c.key}:${c.title}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        const hay = `${c.title} ${c.subtitle || ''} ${c.notes || ''} ${c.platform || ''} ${c.key}`.toLowerCase();
        if (kw && !hay.includes(kw)) continue;
        list.push({
          isOfficial: true,
          installable: false,
          title: c.title,
          badgeText: ({ qqa: 'QQA 连接器', dsh: 'DSH 桥接' })[c.platform] || '官方连接器',
          metaParts: [
            c.version ? `v${c.version}` : '',
            '官方维护',
            formatBytes(c.size),
          ],
          description: [c.subtitle, c.notes].filter(Boolean).join(' · '),
          tags: [c.platform ? c.platform.toUpperCase() : '', '官方直链'].filter(Boolean),
          url: c.url,
          file: c.name,
          size: c.size,
        });
      }
    }

    if (state.kind !== 'official') {
      for (const it of state.items) {
        if (state.kind === 'installable' && !it.installable) continue;
        if (state.kind === 'external' && it.installable) continue;
        const hay = `${it.title} ${it.author || ''} ${it.note || ''} ${(it.tags || []).join(' ')}`.toLowerCase();
        if (kw && !hay.includes(kw)) continue;
        list.push({
          isOfficial: false,
          installable: Boolean(it.installable),
          title: it.title || it.key,
          metaParts: [
            it.author ? `作者: ${it.author}` : '',
            formatBytes(it.size),
            it.downloadCount ? `${it.downloadCount} 次下载` : '',
            it.ratingCount ? `★ ${it.rating}` : '',
          ],
          description: it.note || '',
          tags: Array.isArray(it.tags) ? it.tags : [],
          url: it.downloadUrl,
          file: it.file,
          size: it.size,
        });
      }
    }

    if (!list.length) {
      grid.innerHTML = '<p class="muted">没有找到匹配的插件，试试清空筛选条件或更换关键词。</p>';
      return;
    }

    grid.replaceChildren();
    for (const item of list) {
      grid.append(buildCard(item));
    }
  }

  async function fetchMarket() {
    if (grid) grid.innerHTML = '<p class="muted">正在读取插件列表…</p>';
    try {
      const qs = new URLSearchParams({ sort: state.sort });
      const resp = await fetch(`/api/public/market/plugins?${qs.toString()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      state.items = Array.isArray(data.items) ? data.items : [];
      state.officialConnectors = Array.isArray(data.officialConnectors) ? data.officialConnectors : [];
      renderStats();
      renderCards();
    } catch (err) {
      if (grid) grid.innerHTML = `<p class="muted">读取插件市场失败：${err.message || err}</p>`;
    }
  }

  qInput?.addEventListener('input', () => {
    state.q = qInput.value;
    renderCards();
  });

  sortSelect?.addEventListener('change', () => {
    state.sort = sortSelect.value || 'hot';
    fetchMarket();
  });

  for (const chip of chips) {
    chip.addEventListener('click', () => {
      state.kind = chip.dataset.kind || 'all';
      for (const c of chips) c.classList.toggle('on', c === chip);
      renderCards();
    });
  }

  fetchMarket();
})();
