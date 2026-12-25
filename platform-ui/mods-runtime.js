/* mods-runtime.js —— #9（2026-12-07）在群聊里套用群主的声明式魔改
 * 只做三件事，且全部是「白名单数据 → 受控 DOM」：
 *   1) 主题：只把 8 个 --mod-* 变量（客户端再校验一次格式）setProperty 到 main.conversation；
 *   2) 布局 / 背景图案：只切换 data-mod-layout / data-mod-pattern 两个枚举属性；
 *   3) 挂件：公告 / 链接 / 时钟，全部 textContent 渲染；链接只放 https 与站内路径，rel=noopener noreferrer。
 * 不执行任何脚本、不用 innerHTML。访客默认「安全预览」（只套颜色）并可一键切回标准视图；偏好在 设置 → 隐私与陌生人防护。
 */
(function () {
  'use strict';
  const VARS = {
    '--mod-accent': 'color', '--mod-bg': 'color', '--mod-surface': 'color', '--mod-ink': 'color',
    '--mod-bubble-in': 'color', '--mod-bubble-out': 'color', '--mod-radius': 'radius', '--mod-font-scale': 'scale',
  };
  const COLOR = /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\))$/i;
  const okValue = (type, v) => (type === 'color' ? COLOR.test(String(v)) : type === 'radius' ? /^(?:[0-9]|1[0-9]|2[0-8])px$/.test(String(v)) : /^(?:0\.(?:8[5-9]|9\d)|1(?:\.(?:[01]\d|2[0-5]))?)$/.test(String(v)));
  const okUrl = (u) => /^\/(?!\/)/.test(u) || /^https:\/\//i.test(u);
  const cache = new Map();
  let currentKey = '', viewMode = null, override = '';
  const token = () => localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
  const appState = () => (typeof state !== 'undefined' ? state : null);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };

  async function fetchMod(groupId, force) {
    const hit = cache.get(groupId);
    if (!force && hit && Date.now() - hit.at < 60000) return hit.data;
    try {
      const r = await fetch(`/api/mods/group/${encodeURIComponent(groupId)}`, { headers: { authorization: `Bearer ${token()}` }, cache: 'no-store' });
      const d = r.ok ? await r.json() : null;
      cache.set(groupId, { at: Date.now(), data: d });
      return d;
    } catch { return null; }
  }
  async function readViewMode() {
    if (viewMode) return viewMode;
    try {
      const r = await fetch('/api/safety/prefs', { headers: { authorization: `Bearer ${token()}` } });
      viewMode = (r.ok && (await r.json()).prefs?.othersModsView) || 'safe';
    } catch { viewMode = 'safe'; }
    return viewMode;
  }
  function clear() {
    const conv = document.querySelector('#home > main.conversation');
    if (!conv) return;
    for (const k of Object.keys(VARS)) conv.style.removeProperty(k);
    delete conv.dataset.mod; delete conv.dataset.modLayout; delete conv.dataset.modPattern;
    document.getElementById('mod-strip')?.remove();
  }
  function render(groupId, data, mode) {
    clear();
    const cfg = data?.config;
    if (!cfg) return;
    const conv = document.querySelector('#home > main.conversation');
    const header = conv?.querySelector('.chat-header');
    if (!conv || !header) return;
    const effective = data.isOwner ? 'full' : (override || mode);
    if (effective !== 'standard') {
      for (const [k, v] of Object.entries(cfg.theme?.vars || {})) if (VARS[k] && okValue(VARS[k], v)) conv.style.setProperty(k, String(v));
      conv.dataset.mod = effective;
    }
    if (effective === 'full') {
      if (['standard', 'compact', 'cozy'].includes(cfg.layout)) conv.dataset.modLayout = cfg.layout;
      if (['dots', 'grid', 'waves'].includes(cfg.theme?.pattern)) conv.dataset.modPattern = cfg.theme.pattern;
    }
    const strip = el('div', 'mod-strip');
    strip.id = 'mod-strip';
    strip.setAttribute('role', 'region');
    strip.setAttribute('aria-label', '群自定义外观');
    if (!data.isOwner) {
      const bar = el('div', 'mod-banner');
      bar.append(el('span', '', effective === 'standard' ? '群主为这个群自定义了外观（当前是标准视图）' : effective === 'safe' ? '群主自定义了外观 · 安全预览（只套配色）' : '群主自定义了外观 · 完整外观'));
      const toggle = el('button', 'mod-banner-btn', effective === 'standard' ? '预览自定义外观' : '切回标准视图');
      toggle.type = 'button';
      toggle.onclick = () => { override = effective === 'standard' ? 'safe' : 'standard'; render(groupId, data, mode); };
      bar.append(toggle);
      if (effective === 'safe') {
        const full = el('button', 'mod-banner-btn', '看完整外观');
        full.type = 'button';
        full.onclick = () => { override = 'full'; render(groupId, data, mode); };
        bar.append(full);
      }
      const report = el('button', 'mod-banner-btn', '举报');
      report.type = 'button';
      report.onclick = async () => {
        try { await fetch('/api/safety/report', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}` }, body: JSON.stringify({ kind: 'group-mod', targetId: groupId, groupId, reason: '群魔改外观' }) }); report.textContent = '已举报'; report.disabled = true; } catch { /* ignore */ }
      };
      bar.append(report);
      strip.append(bar);
    }
    if (effective === 'full') {
      for (const w of (cfg.widgets || []).slice(0, 6)) {
        if (w.type === 'notice' && typeof w.text === 'string') strip.append(el('div', 'mod-widget mod-notice', w.text.slice(0, 200)));
        if (w.type === 'links' && Array.isArray(w.items)) {
          const box = el('div', 'mod-widget mod-links');
          for (const it of w.items.slice(0, 5)) {
            if (!it || !okUrl(String(it.url || ''))) continue;
            const a = el('a', '', String(it.label || '').slice(0, 20));
            a.href = String(it.url);
            a.target = '_blank';
            a.rel = 'noopener noreferrer nofollow';
            box.append(a);
          }
          if (box.childElementCount) strip.append(box);
        }
        if (w.type === 'clock') {
          const c = el('div', 'mod-widget mod-clock');
          const tick = () => { if (!c.isConnected) return; const d = new Date(); c.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; setTimeout(tick, 15000); };
          strip.append(c);
          setTimeout(tick, 0);
        }
      }
    }
    if (strip.childElementCount) header.after(strip);
  }
  async function sync(force = false) {
    const s = appState();
    const key = s?.target?.kind === 'group' ? String(s.target.id) : '';
    if (!force && key === currentKey) return;
    if (key !== currentKey) override = '';
    currentKey = key;
    if (!key) { clear(); return; }
    const [data, mode] = await Promise.all([fetchMod(key, force), readViewMode()]);
    if (currentKey !== key) return;
    render(key, data, mode);
  }
  window.AgentChatMods = { refresh: (force) => { viewMode = null; sync(true); if (force) cache.clear(); } };
  const title = document.getElementById('conversation-title');
  if (title) new MutationObserver(() => sync()).observe(title, { childList: true, characterData: true, subtree: true });
  setTimeout(() => sync(), 1200);
})();
