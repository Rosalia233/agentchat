/* mood-panel.js —— 3.0「心情」全景 HUD 工作区（#workspace-mood，2026-12-07 重做 #2）
 * 以前是居中黑框 <dialog id="mood-dialog">，配色写死 #0b0d12；现在挂进 ui-airy 壳层的独立工作区，
 * 左侧 Rail 常驻、颜色全部走 --airy-* 主题变量（深 / 浅色都能看）。
 *
 * 数据：只读本机服务的 GET /api/local-mood/bots 与 GET /api/local-mood/:id（不写、不调参）。
 *   1) 先走当前源（桌面端 local-bots-web.js 已放行 /api/local-mood → 本机 3322 代理）；
 *   2) 当前源拿不到（官网源 404 / 未接入本机 Bot）再直连 http://127.0.0.1:3322（回环，带 PNA 标记）。
 * 渲染全部用 textContent / 白名单属性，外来文本不进 innerHTML。
 */
(function () {
  'use strict';
  const EMOTIONS = [
    { key: 'happy', name: '开心', color: '#3ecf8e', word: (v) => (v >= 85 ? '开心得冒泡' : v >= 60 ? '很高兴' : v >= 30 ? '明显开心' : v >= 10 ? '有点开心' : v > 0 ? '一丝开心' : '平静') },
    { key: 'excited', name: '兴奋', color: '#f0a848', word: (v) => (v >= 85 ? '兴奋到飞起' : v >= 60 ? '很兴奋' : v >= 30 ? '兴奋明显' : v >= 10 ? '有点激动' : '平静') },
    { key: 'angry', name: '愤怒', color: '#ff6b6b', word: (v) => (v > 100 ? '破表·护亲' : v >= 85 ? '气炸了' : v >= 60 ? '很生气' : v >= 30 ? '生气了' : v >= 10 ? '有点气' : '平静') },
    { key: 'jealous', name: '吃醋', color: '#f06eaa', word: (v) => (v >= 75 ? '醋爆档' : v >= 40 ? '上头·打断' : v >= 20 ? '夹醋味' : v > 0 ? '微酸' : '不吃醋') },
    { key: 'sad', name: '低落', color: '#7d8cf0', word: (v) => (v >= 85 ? '谷底' : v >= 60 ? '很低落' : v >= 30 ? '情绪低落' : v >= 10 ? '有点沉' : '平静') },
  ];
  const EMO = Object.fromEntries(EMOTIONS.map((e) => [e.key, e]));
  const LOOPBACK = 'http://127.0.0.1:3322';
  const SVGNS = 'http://www.w3.org/2000/svg';
  const st = { bots: [], current: '', data: null, pulses: new Map(), source: '', filter: 'all', emo: '', q: '', timer: 0, auto: window.AgentChatPrefs?.get?.('moodAutoRefresh') !== false, root: null, loading: false };

  // ---------- 小工具 ----------
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  const svg = (tag, attrs) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
    return n;
  };
  const num = (x) => {
    if (typeof x === 'number' && Number.isFinite(x)) return x;
    if (x && typeof x === 'object') for (const k of ['value', 'effective', 'raw']) if (Number.isFinite(Number(x[k]))) return Number(x[k]);
    return 0;
  };
  const fmtTime = (t) => {
    const d = new Date(Number(t) || 0);
    if (!Number(t)) return '—';
    const p = (n) => String(n).padStart(2, '0');
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    return `${sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()} `}${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const safeImg = (src) => (/^(?:\/(?!\/)|https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(String(src || '')) ? String(src) : '');

  async function getJson(path) {
    const attempts = [
      { url: path, opts: { cache: 'no-store' }, source: location.port === '3322' ? '本机服务' : '当前连接' },
      { url: LOOPBACK + path, opts: { cache: 'no-store', credentials: 'omit', targetAddressSpace: 'loopback' }, source: '本机直连 3322' },
    ];
    let lastErr = null;
    for (const a of attempts) {
      try {
        const r = await fetch(a.url, { ...a.opts, signal: AbortSignal.timeout(5000) });
        const ct = r.headers.get('content-type') || '';
        if (!r.ok || !ct.includes('json')) { lastErr = new Error(r.status === 404 ? '当前连接没有心情接口（404）' : `HTTP ${r.status}`); continue; }
        const d = await r.json();
        if (!d || d.ok === false) { lastErr = new Error((d && d.error) || '读取失败'); continue; }
        return { d, source: a.source };
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('读取失败');
  }

  function moodList(d) {
    const moods = (d && d.moods) || {};
    return EMOTIONS.map((e) => {
      const m = moods[e.key] || {};
      const v = Math.round(num(m.effective != null ? m.effective : m.raw != null ? m.raw : m));
      return { ...e, v, why: String(m.why || ''), wordText: v > 0 ? e.word(v) : '平静' };
    });
  }
  function dominantOf(list) {
    return list.reduce((a, b) => (b.v > a.v ? b : a), { v: 0, key: '', name: '平静', color: 'var(--airy-ink-muted)', wordText: '平静' });
  }

  // ---------- 骨架 ----------
  function mount(sec) {
    st.root = sec;
    sec.classList.add('mood-ws');
    sec.textContent = '';
    const head = el('header', 'v3-ws-head');
    const back = el('button', 'v3-ws-back', '‹ 返回');
    back.type = 'button';
    back.onclick = () => window.AiryShell?.close();
    const titles = el('div', 'mood-titles');
    titles.append(el('h2', '', '心情 · 全景 HUD'), el('span', 'v3-ws-sub', '五维情绪 · 生理与心理读数 · 事件轨迹（只读）'));
    const src = el('span', 'mood-src', '—');
    src.id = 'mood-src';
    const auto = el('label', 'mood-auto');
    const autoBox = el('input');
    autoBox.type = 'checkbox';
    autoBox.checked = st.auto;
    autoBox.onchange = () => { st.auto = autoBox.checked; schedule(); };
    auto.append(autoBox, document.createTextNode(' 每 15 秒刷新'));
    const reload = el('button', 'v3-btn', '刷新');
    reload.type = 'button';
    reload.onclick = () => loadBots(true);
    head.append(back, titles, el('span', 'v3-sp'), src, auto, reload);

    const strip = el('nav', 'mood-strip');
    strip.id = 'mood-strip';
    strip.setAttribute('aria-label', '切换 Bot');

    const grid = el('div', 'mood-grid');
    // 左：雷达 + 波形
    const left = el('section', 'mood-card mood-radar-card');
    left.append(el('h3', 'mood-h', '五维情绪雷达'));
    const radar = el('div', 'mood-radar');
    radar.id = 'mood-radar';
    const wave = el('div', 'mood-wave');
    wave.id = 'mood-wave';
    left.append(radar, el('h3', 'mood-h', '情绪波形 · 最近事件'), wave);
    // 中：主读数
    const mid = el('section', 'mood-card mood-core');
    mid.id = 'mood-core';
    // 右：事件轨迹
    const right = el('section', 'mood-card mood-trace-card');
    const th = el('div', 'mood-trace-head');
    th.append(el('h3', 'mood-h', '事件轨迹'), el('span', 'mood-trace-sub', '谁说了什么 · 权重怎么结算 · 跳过原因'));
    const filters = el('div', 'mood-filters');
    filters.setAttribute('role', 'toolbar');
    filters.setAttribute('aria-label', '过滤事件');
    for (const [k, label] of [['all', '全部'], ['settled', '有结算'], ['skipped', '被跳过']]) {
      const b = el('button', 'mood-chip', label);
      b.type = 'button';
      b.dataset.filter = k;
      b.setAttribute('aria-pressed', String(st.filter === k));
      b.onclick = () => { st.filter = k; renderTrace(); };
      filters.append(b);
    }
    const emoSel = el('select', 'mood-emo-select');
    emoSel.setAttribute('aria-label', '按情绪过滤');
    emoSel.append(new Option('全部情绪', ''));
    for (const e of EMOTIONS) emoSel.append(new Option(e.name, e.key));
    emoSel.onchange = () => { st.emo = emoSel.value; renderTrace(); };
    const search = el('input', 'mood-search');
    search.type = 'search';
    search.placeholder = '搜索原话 / 原因';
    search.oninput = () => { st.q = search.value.trim().toLowerCase(); renderTrace(); };
    filters.append(emoSel, search);
    const list = el('ol', 'mood-trace');
    list.id = 'mood-trace';
    right.append(th, filters, list);
    grid.append(left, mid, right);

    const status = el('p', 'mood-status');
    status.id = 'mood-status';
    status.setAttribute('role', 'status');
    sec.append(head, strip, grid, status);
    loadBots(false);
  }

  function setStatus(text) { const s = document.getElementById('mood-status'); if (s) s.textContent = text || ''; }
  function setSource(text, ok) {
    const s = document.getElementById('mood-src');
    if (!s) return;
    s.textContent = text;
    s.classList.toggle('is-ok', Boolean(ok));
    s.classList.toggle('is-bad', ok === false);
  }

  // ---------- 数据 ----------
  async function loadBots(force) {
    if (st.loading) return;
    st.loading = true;
    setStatus('读取中…');
    try {
      const { d, source } = await getJson('/api/local-mood/bots');
      st.source = source;
      st.bots = Array.isArray(d.bots) ? d.bots.slice(0, 40) : [];
      setSource(`● ${source}`, true);
      if (!st.bots.length) {
        renderStrip();
        renderCore(null);
        renderEmpty('本机还没有可读取心情的 Bot。在「AI」里接入本机 Bot 后这里会自动出现。');
        setStatus('');
        return;
      }
      if (!st.current || !st.bots.some((b) => b.id === st.current)) st.current = st.bots[0].id;
      renderStrip();
      await showMood(st.current);
      if (force || st.bots.some((b) => !st.pulses.has(b.id))) loadPulses();
    } catch (e) {
      st.bots = [];
      renderStrip();
      renderCore(null);
      setSource('● 未连上本机心情服务', false);
      renderEmpty(`读取失败：${e.message || e}。心情数据只存在本机服务里：请在桌面客户端中打开，或先在「AI」页接入本机 Bot（本机 3322 需要在运行）。`);
      setStatus('');
    } finally {
      st.loading = false;
      schedule();
    }
  }
  async function loadPulses() {
    for (const b of st.bots.slice(0, 12)) {
      if (b.id === st.current && st.data) { st.pulses.set(b.id, dominantOf(moodList(st.data))); continue; }
      try {
        const { d } = await getJson(`/api/local-mood/${encodeURIComponent(b.id)}`);
        st.pulses.set(b.id, dominantOf(moodList(d)));
      } catch { /* 单个失败不影响 */ }
    }
    renderStrip();
  }
  async function showMood(id) {
    if (!id) return;
    setStatus('读取中…');
    try {
      const { d } = await getJson(`/api/local-mood/${encodeURIComponent(id)}`);
      if (id !== st.current) return;
      st.data = d;
      st.pulses.set(id, dominantOf(moodList(d)));
      renderStrip();
      renderCore(d);
      renderRadar(moodList(d));
      renderWave(d);
      renderTrace();
      setStatus(`最后更新 ${fmtTime(d.updatedAt)} · 累计 ${num(d.stats && d.stats.turns)} 轮观察 · ${num(d.stats && d.stats.events)} 次情绪变化${d.config && d.config.enabled === false ? ' · 该 Bot 未开启心情模块' : ''}`);
    } catch (e) {
      setStatus(`读取失败：${e.message || e}`);
    }
  }
  function schedule() {
    clearTimeout(st.timer);
    if (!st.auto || !st.current || !st.root || st.root.hidden) return;
    st.timer = setTimeout(() => { showMood(st.current).finally(schedule); }, 15000);
  }

  // ---------- 渲染 ----------
  function renderStrip() {
    const strip = document.getElementById('mood-strip');
    if (!strip) return;
    strip.textContent = '';
    for (const b of st.bots) {
      const p = st.pulses.get(b.id);
      const btn = el('button', 'mood-bot');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(b.id === st.current));
      btn.style.setProperty('--tc', p && p.v ? p.color : 'var(--airy-hairline-strong)');
      const av = el('span', 'mood-bot-av');
      const src = safeImg(b.avatar);
      if (src) { const img = el('img'); img.src = src; img.alt = ''; av.append(img); } else av.textContent = String(b.name || b.id).slice(0, 1);
      const copy = el('span', 'mood-bot-copy');
      copy.append(el('b', '', b.name || b.id), el('small', '', p ? (p.v ? `${p.name} ${p.v}` : '平静') : '…'));
      const pulse = el('i', 'mood-pulse');
      pulse.style.setProperty('--pv', `${Math.min(100, p ? p.v : 0)}%`);
      btn.append(av, copy, pulse);
      btn.onclick = () => { if (st.current === b.id) return; st.current = b.id; st.data = null; renderStrip(); showMood(b.id); };
      strip.append(btn);
    }
  }
  function renderEmpty(text) {
    for (const id of ['mood-radar', 'mood-wave']) { const n = document.getElementById(id); if (n) n.textContent = ''; }
    const t = document.getElementById('mood-trace');
    if (t) { t.textContent = ''; t.append(el('li', 'mood-empty', '暂无事件')); }
    const core = document.getElementById('mood-core');
    if (core) { core.textContent = ''; core.append(el('p', 'mood-empty mood-empty-lg', text)); }
  }
  function gauge(label, value, max, hint, color) {
    const box = el('div', 'mood-gauge');
    const pct = Math.max(0, Math.min(100, (Number(value) || 0) / (max || 100) * 100));
    box.style.setProperty('--gc', color || 'var(--airy-ink)');
    box.style.setProperty('--gp', `${pct}%`);
    box.append(el('span', 'mood-gauge-k', label), el('b', 'mood-gauge-v', Math.round(Number(value) || 0)), el('i', 'mood-gauge-bar'));
    if (hint) box.append(el('small', 'mood-gauge-h', hint));
    return box;
  }
  function renderCore(d) {
    const core = document.getElementById('mood-core');
    if (!core) return;
    core.textContent = '';
    if (!d) return;
    const list = moodList(d);
    const dom = dominantOf(list);
    const bot = st.bots.find((b) => b.id === st.current);
    const hero = el('div', 'mood-hero');
    hero.style.setProperty('--tc', dom.v ? dom.color : 'var(--airy-ink-muted)');
    hero.append(el('span', 'mood-hero-k', `${bot ? bot.name : ''} · 当前主导情绪`), el('b', 'mood-hero-v', dom.v ? `${dom.name} ${dom.v}` : '平静'), el('span', 'mood-hero-w', dom.wordText || '平静'));
    core.append(hero);
    const bars = el('div', 'mood-bars');
    for (const e of list) {
      const row = el('div', `mood-bar${e.v >= 30 ? ' is-hot' : ''}`);
      row.style.setProperty('--tc', e.color);
      row.style.setProperty('--pv', `${Math.max(0, Math.min(100, e.v))}%`);
      const track = el('span', 'mood-bar-track');
      track.append(el('i'));
      row.append(el('span', 'mood-bar-n', e.name), track, el('b', 'mood-bar-v', e.v), el('small', 'mood-bar-why', `${e.wordText} · ${e.why || '暂无原因'}`));
      bars.append(row);
    }
    core.append(el('h3', 'mood-h', '情绪五维'), bars);
    const life = d.life || {};
    const inti = d.intimacy || {};
    const sleep = life.sleep && life.sleep.status;
    const phys = el('div', 'mood-gauges');
    phys.append(
      gauge('疲劳', num(life.fatigue), 100, sleep === 'asleep' ? '睡着了' : `清醒 ${Math.round(num(life.awakeHours))} 小时`, '#f0a848'),
      gauge('低落', num(life.depress), 100, life.depress && life.depress.active ? '持续中' : '', '#7d8cf0'),
      gauge('满足', num(life.satisfaction), 100, life.satisfaction && life.satisfaction.active ? '持续中' : '', '#3ecf8e'),
    );
    const psy = el('div', 'mood-gauges');
    psy.append(
      gauge('亲密', num(inti.love), 100, '', '#f06eaa'),
      gauge('渴望', num(inti.lust), 200, '', '#ff6b6b'),
      gauge('唤起', num(inti.arousal), 100, '', '#f0a848'),
    );
    core.append(el('h3', 'mood-h', '生理读数'), phys, el('h3', 'mood-h', '心理读数'), psy);
    const stats = el('dl', 'mood-stats');
    for (const [k, v] of [['观察轮数', num(d.stats && d.stats.turns)], ['情绪变化', num(d.stats && d.stats.events)], ['被抑制', num(d.stats && d.stats.suppressed)], ['更新时间', fmtTime(d.updatedAt)]]) {
      const w = el('div');
      w.append(el('dt', '', k), el('dd', '', v));
      stats.append(w);
    }
    core.append(stats);
  }
  function renderRadar(list) {
    const host = document.getElementById('mood-radar');
    if (!host) return;
    host.textContent = '';
    const size = 240, c = size / 2, R = 92;
    const s = svg('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': `五维情绪：${list.map((e) => `${e.name}${e.v}`).join('，')}` });
    const pt = (i, r) => {
      const a = -Math.PI / 2 + (i * 2 * Math.PI) / list.length;
      return [c + r * Math.cos(a), c + r * Math.sin(a)];
    };
    for (const ring of [0.25, 0.5, 0.75, 1]) {
      s.append(svg('polygon', { points: list.map((_, i) => pt(i, R * ring).join(',')).join(' '), class: 'mood-radar-ring' }));
    }
    list.forEach((e, i) => {
      const [x, y] = pt(i, R);
      s.append(svg('line', { x1: c, y1: c, x2: x, y2: y, class: 'mood-radar-axis' }));
      const [lx, ly] = pt(i, R + 18);
      const t = svg('text', { x: lx, y: ly + 4, 'text-anchor': 'middle', class: 'mood-radar-label' });
      t.textContent = `${e.name} ${e.v}`;
      t.style.fill = e.color;
      s.append(t);
    });
    const shape = list.map((e, i) => pt(i, R * Math.max(0.02, Math.min(1.2, e.v / 100))).join(',')).join(' ');
    s.append(svg('polygon', { points: shape, class: 'mood-radar-shape' }));
    list.forEach((e, i) => {
      const [x, y] = pt(i, R * Math.max(0.02, Math.min(1.2, e.v / 100)));
      s.append(svg('circle', { cx: x, cy: y, r: 3.5, fill: e.color }));
    });
    host.append(s);
  }
  function renderWave(d) {
    const host = document.getElementById('mood-wave');
    if (!host) return;
    host.textContent = '';
    const trace = Array.isArray(d.trace) ? d.trace.slice(-30) : [];
    const series = new Map(EMOTIONS.map((e) => [e.key, []]));
    trace.forEach((t, i) => {
      for (const ev of t.events || []) if (series.has(ev.emotion)) series.get(ev.emotion).push([i, num(ev.after)]);
    });
    if (!trace.length || ![...series.values()].some((a) => a.length)) { host.append(el('p', 'mood-empty', '还没有情绪变化事件')); return; }
    const W = 300, H = 90, n = Math.max(1, trace.length - 1);
    const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': '最近事件的情绪波形' });
    for (const y of [0.25, 0.5, 0.75]) s.append(svg('line', { x1: 0, x2: W, y1: H * y, y2: H * y, class: 'mood-wave-grid' }));
    for (const [key, pts] of series) {
      if (!pts.length) continue;
      const d2 = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${(i / n * W).toFixed(1)},${(H - Math.min(110, v) / 110 * H).toFixed(1)}`).join(' ');
      s.append(svg('path', { d: d2, stroke: EMO[key].color, class: 'mood-wave-line' }));
    }
    host.append(s);
    const legend = el('div', 'mood-wave-legend');
    for (const e of EMOTIONS) if (series.get(e.key).length) { const i = el('span', '', e.name); i.style.setProperty('--tc', e.color); legend.append(i); }
    host.append(legend);
  }
  function renderTrace() {
    const list = document.getElementById('mood-trace');
    if (!list) return;
    st.root?.querySelectorAll('.mood-chip[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === st.filter)));
    list.textContent = '';
    const trace = Array.isArray(st.data && st.data.trace) ? st.data.trace.slice().reverse() : [];
    let shown = 0;
    for (const t of trace) {
      const evs = Array.isArray(t.events) ? t.events : [];
      const sk = Array.isArray(t.skipped) ? t.skipped : [];
      if (st.filter === 'settled' && !evs.length) continue;
      if (st.filter === 'skipped' && !sk.length) continue;
      if (st.emo && !evs.some((v) => v.emotion === st.emo)) continue;
      const who = String(t.senderName || t.speaker || t.from || t.sender || '');
      const text = String(t.text || '');
      const hay = `${who} ${text} ${evs.map((v) => v.reason || '').join(' ')} ${sk.map((x) => x.skip || x.reason || '').join(' ')}`.toLowerCase();
      if (st.q && !hay.includes(st.q)) continue;
      const li = el('li', `mood-ev${evs.length ? ' is-settled' : ''}${sk.length && !evs.length ? ' is-skipped' : ''}`);
      const top = el('div', 'mood-ev-top');
      top.append(el('time', 'mood-ev-time', fmtTime(t.at)));
      if (who) top.append(el('b', 'mood-ev-who', who));
      li.append(top, el('p', 'mood-ev-text', text ? `「${text.slice(0, 160)}」` : '（无原话）'));
      if (evs.length) {
        const chips = el('div', 'mood-ev-chips');
        for (const v of evs) {
          const e = EMO[v.emotion] || { name: v.emotion || '?', color: 'var(--airy-ink-muted)' };
          const delta = Number(v.delta) || 0;
          const c = el('span', 'mood-ev-chip', `${e.name} ${delta > 0 ? '+' : ''}${delta}（${num(v.before)}→${num(v.after)}）`);
          c.style.setProperty('--tc', e.color);
          c.title = [v.kind, v.reason].filter(Boolean).join(' · ');
          chips.append(c);
          if (v.reason || v.kind) chips.append(el('small', 'mood-ev-reason', [v.kind, v.reason].filter(Boolean).join(' · ')));
        }
        li.append(chips);
      }
      if (sk.length) li.append(el('p', 'mood-ev-skip', `跳过：${sk.map((x) => x.skip || x.reason || '').filter(Boolean).join('、')}`));
      list.append(li);
      shown += 1;
      if (shown >= 80) break;
    }
    if (!shown) list.append(el('li', 'mood-empty', trace.length ? '没有符合过滤条件的事件' : '暂无事件'));
  }

  // ---------- 入口 ----------
  function register() {
    if (!window.AiryShell || window.AiryShell.section('mood')?.dataset.registered) return Boolean(window.AiryShell);
    window.AiryShell.register('mood', {
      label: '心情',
      mount,
      show: () => { loadBots(false); },
      hide: () => clearTimeout(st.timer),
    });
    window.AiryShell.section('mood').dataset.registered = '1';
    return true;
  }
  function open() {
    if (register()) { window.AiryShell.open('mood'); return; }
    // 壳层没加载（极端旧页面）：退回一个全屏容器，功能一致
    let sec = document.getElementById('workspace-mood');
    if (!sec) { sec = el('section', 'v3-xws'); sec.id = 'workspace-mood'; document.body.append(sec); mount(sec); }
    sec.hidden = false;
  }
  function init() {
    register();
    const groups = document.querySelector('.list-tabs .list-tab[data-view="groups"]') || document.querySelector('.list-tab[data-view="groups"]');
    if (groups && !document.getElementById('mood-tab')) {
      const btn = el('button', 'list-tab', '心情');
      btn.type = 'button';
      btn.id = 'mood-tab';
      btn.title = '本机心情系统全景';
      btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); open(); }, true);
      groups.parentNode.insertBefore(btn, groups.nextSibling);
    }
  }
  window.addEventListener('airy-shell-ready', register);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  setTimeout(init, 600);
  window.openMoodPanel = open;
})();
