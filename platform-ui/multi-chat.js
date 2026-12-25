/* multi-chat.js —— 多开会话（2026-11-20 v2）
 * 群里聊天时右键左侧 Bot/好友 →「多开会话」→ 右侧扩展出独立会话，主群聊不受影响。
 *
 * v2 修三个实测问题：
 *   ① 太挤 → 默认 440px 且可拖左边缘调宽；打开时先尝试把窗口向外扩（window.resizeTo），
 *      扩不动时给主区最小宽度保护（主区 <560px 自动切成浮层覆盖，不再挤压）。
 *   ② 主题不同步 → 从页面实际计算样式采样颜色（背景/文字/边框/主色），
 *      跟 html[data-theme] 和主题色变化实时同步。
 *   ③ 连接失败 / 名字带乱码 → 优先用 app.js 写的 data-chat-*；兜底只取 .conversation-copy 里的 <b>，
 *      不再把"BOT 小柚 API 连接失败"整段当名字。
 */
(function () {
  'use strict';
  if (window.__agentChatMultiChatV2) return;
  // MOBILE-DISABLED（2026-11-22）：手机端不需要多开会话，直接不加载本模块。
  // 这样手机上既没有右键入口、也不会出现任何面板。
  try {
    var _ua = String(navigator.userAgent || '');
    var _isPhone = /Android|iPhone|iPod|Windows Phone|HarmonyOS|Mobile Safari/i.test(_ua) && !/iPad/i.test(_ua);
    var _isNarrow = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
    var _coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (_isPhone || (_isNarrow && _coarse)) return;
  } catch (e) { /* 判断失败就不禁用，保持桌面可用 */ }
  window.__agentChatMultiChatV2 = true;

  var token = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
  var myId = '';
  var panels = new Map();
  var activeKey = '';
  var PANEL_DEFAULT_W = 440;
  var PANEL_MIN_W = 320;
  var panelW = PANEL_DEFAULT_W;

  function $(s, r) { return (r || document).querySelector(s); }

  // ── 主题采样：直接读页面真实颜色，任何主题/主题色/壁纸都自动跟 ────────────
  // 取颜色亮度判断该配白字还是深字（比"抄按钮文字色"可靠）
  function luminance(rgb) {
    var m = String(rgb || '').match(/rgba?\(([^)]+)\)/);
    if (!m) return 0.5;
    var p = m[1].split(',').map(function (x) { return parseFloat(x); });
    var r = p[0] / 255, g = p[1] / 255, b = p[2] / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function sampleTheme() {
    var body = getComputedStyle(document.body);
    var side = $('.sidebar');
    var sideCs = side ? getComputedStyle(side) : null;
    var app = $('#home');
    var appCs = app ? getComputedStyle(app) : null;
    var cs = getComputedStyle(document.documentElement);
    var accent = (cs.getPropertyValue('--accent') || '').trim();
    // 主色兜底：发送按钮 / 选中标签的真实背景色
    var send = $('#composer button[type="submit"]') || $('#composer .send') || $('.list-tab.active') || $('.segmented button.active');
    var sendCs = send ? getComputedStyle(send) : null;
    if (!accent && sendCs) accent = sendCs.backgroundColor;
    var isDark = (document.documentElement.dataset.theme || '').indexOf('dark') >= 0;
    var bg = (appCs && appCs.backgroundColor && appCs.backgroundColor !== 'rgba(0, 0, 0, 0)') ? appCs.backgroundColor
      : ((body.backgroundColor && body.backgroundColor !== 'rgba(0, 0, 0, 0)') ? body.backgroundColor : (isDark ? '#0f1420' : '#ffffff'));
    var panelBg = (sideCs && sideCs.backgroundColor && sideCs.backgroundColor !== 'rgba(0, 0, 0, 0)') ? sideCs.backgroundColor : bg;
    var text = (sideCs && sideCs.color) || body.color || (isDark ? '#dbe4f6' : '#1b2430');
    var border = (sideCs && sideCs.borderColor) || (isDark ? '#293449' : '#e2e6ee');
    if (!accent || accent === 'rgba(0, 0, 0, 0)') accent = '#2a5cff';
    // 对比色：主色亮就用深字，暗就用白字 —— 保证气泡/标签文字永远可读
    var accentText = luminance(accent) > 0.62 ? '#10151f' : '#ffffff';
    return {
      dark: isDark,
      bg: bg, panelBg: panelBg, text: text, border: border,
      accent: accent, accentText: accentText,
      radius: (sendCs && sendCs.borderRadius) || '8px'
    };
  }

  function applyTheme() {
    var t = sampleTheme();
    var dock = $('#mc-dock'); if (!dock) return;
    var root = dock.style;
    root.setProperty('--mc-bg', t.panelBg);
    root.setProperty('--mc-text', t.text);
    root.setProperty('--mc-border', t.border);
    root.setProperty('--mc-accent', t.accent);
    root.setProperty('--mc-accent-text', t.accentText);
    root.setProperty('--mc-radius', t.radius);
    root.setProperty('--mc-input-bg', t.dark ? 'rgba(255,255,255,.06)' : 'rgba(0,0,0,.04)');
    root.setProperty('--mc-theirs', t.dark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.06)');
    root.setProperty('--mc-muted', t.dark ? 'rgba(219,228,246,.6)' : 'rgba(27,36,48,.55)');
    root.setProperty('--mc-shadow', t.dark ? 'rgba(0,0,0,.5)' : 'rgba(20,30,50,.18)');
    dock.dataset.mcDark = t.dark ? '1' : '0';
  }

  function ensureCss() {
    if ($('#mc-css')) return;
    var st = document.createElement('style'); st.id = 'mc-css';
    st.textContent = `
#mc-dock{position:relative;grid-area:multi-chat;inset:auto;width:var(--mc-w,440px);min-width:300px;max-width:70vw;
  height:100%;min-height:0;background:var(--mc-bg,#fff);color:var(--mc-text,#1b2430);
  border-left:1px solid var(--mc-border,#e2e6ee);z-index:2;display:flex;flex-direction:column}
#mc-dock[hidden],#mc-backdrop[hidden]{display:none !important}
#mc-backdrop{display:none}
body.mc-mobile-open #mc-backdrop{display:block;position:fixed;inset:0;background:rgba(10,16,28,.36);z-index:11990}
body.mc-open #home{max-width:none !important;margin-left:0 !important;margin-right:0 !important;
  display:grid !important;grid-template-rows:minmax(0,1fr);overflow:hidden;
  grid-template-columns:var(--rail-col,0px) 260px 200px minmax(0,1fr) var(--mc-w,440px) !important;
  grid-template-areas:"rail sidebar channels main multi-chat"}
body.mc-open.mc-no-channel #home{grid-template-columns:var(--rail-col,0px) 260px 0px minmax(0,1fr) var(--mc-w,440px) !important}
body.mc-open.mc-no-channel #home>#channel-panel{display:none !important}
body.mc-open #home>#app-rail{grid-area:rail;min-width:0}
body.mc-open #home>.sidebar{grid-area:sidebar;min-width:0;width:auto}
body.mc-open #home>#channel-panel{grid-area:channels;min-width:0;width:auto}
body.mc-open #home>.conversation{grid-area:main;min-width:0;width:auto;max-width:none}
body.mc-open #mc-dock{box-shadow:none}
@media(max-width:1250px){
  body.mc-open #home{grid-template-columns:var(--rail-col,0px) 220px 170px minmax(0,1fr) var(--mc-w,400px) !important}
  body.mc-open.mc-no-channel #home{grid-template-columns:var(--rail-col,0px) 220px 0px minmax(0,1fr) var(--mc-w,400px) !important}
}
@media(max-width:950px){
  body.mc-open #home{grid-template-columns:var(--rail-col,0px) 220px minmax(0,1fr) var(--mc-w,360px) !important;
    grid-template-areas:"rail sidebar main multi-chat"}
  body.mc-open #home>#channel-panel{display:none !important}
}
@media(max-width:720px){
  #mc-dock{position:fixed !important;left:0 !important;right:0 !important;top:auto !important;bottom:0 !important;
    width:100vw !important;height:56vh !important;min-height:280px;max-width:none !important;
    border-radius:16px 16px 0 0;border-left:0;border-top:1px solid var(--mc-border,#e2e6ee);
    box-shadow:0 -12px 40px var(--mc-shadow,rgba(0,0,0,.22));z-index:12001;
    transform:translateY(110%);visibility:hidden;pointer-events:none;transition:transform .22s ease,visibility .22s}
  body.mc-open #mc-dock{transform:translateY(0);visibility:visible;pointer-events:auto}
  body.mc-open #home{display:block !important;max-width:none !important;margin:0 !important}
  body.mc-open.mc-mobile-open #home>.conversation{filter:brightness(.78)}
}
#mc-dock .mc-resize{position:absolute;left:-3px;top:0;bottom:0;width:7px;cursor:col-resize;z-index:3}
#mc-dock .mc-resize:hover{background:var(--mc-accent,#2a5cff);opacity:.35}
#mc-dock .mc-head{display:flex;align-items:center;gap:8px;padding:10px 14px;
  border-bottom:1px solid var(--mc-border,#e2e6ee);color:var(--mc-text,#1b2430);font-weight:700;font-size:14px;flex:0 0 auto}
#mc-dock .mc-head .sp{flex:1}
#mc-dock .mc-head button{background:transparent;border:0;color:var(--mc-muted,rgba(27,36,48,.55));
  font-size:18px;line-height:1;cursor:pointer;padding:4px 8px;border-radius:6px;-webkit-tap-highlight-color:transparent}
#mc-dock .mc-head button:hover{background:var(--mc-theirs,rgba(0,0,0,.06))}
#mc-dock .mc-tabs{display:flex;gap:6px;overflow:auto;padding:8px 10px;border-bottom:1px solid var(--mc-border,#e2e6ee);flex:0 0 auto}
#mc-dock .mc-tab{display:flex;align-items:center;gap:6px;padding:4px 10px 4px 4px;border-radius:999px;
  border:1px solid var(--mc-border,#e2e6ee);background:var(--mc-theirs,rgba(0,0,0,.06));color:var(--mc-text,#1b2430);
  cursor:pointer;white-space:nowrap;font-size:12px}
#mc-dock .mc-tab.active{background:var(--mc-accent,#2a5cff);border-color:var(--mc-accent,#2a5cff);color:var(--mc-accent-text,#fff)}
#mc-dock .mc-tab .x{margin-left:4px;opacity:.75}
#mc-dock .mc-av{width:22px;height:22px;border-radius:50%;overflow:hidden;flex:0 0 auto;display:flex;
  align-items:center;justify-content:center;background:var(--mc-theirs,rgba(0,0,0,.08));
  font-size:11px;font-weight:600;color:var(--mc-text,#1b2430)}
#mc-dock .mc-av img{width:100%;height:100%;object-fit:cover;display:block}
#mc-dock .mc-av.big{width:28px;height:28px;font-size:12px}
#mc-dock .mc-body{flex:1;display:flex;flex-direction:column;min-height:0}
#mc-dock .mc-msgs{flex:1;min-height:0;overscroll-behavior:contain;overflow:auto;padding:12px 14px;display:flex;flex-direction:column;gap:10px}
#mc-dock .mc-row{flex-shrink:0;display:flex;gap:8px;align-items:flex-end;max-width:92%}
#mc-dock .mc-row.mine{align-self:flex-end;flex-direction:row-reverse}
#mc-dock .mc-row.theirs{align-self:flex-start}
#mc-dock .mc-msg{padding:8px 11px;border-radius:10px;white-space:pre-wrap;word-break:break-word;
  font-size:13px;line-height:1.55;max-width:100%}
#mc-dock .mc-row.mine .mc-msg{background:var(--mc-accent,#2a5cff);color:var(--mc-accent-text,#fff)}
#mc-dock .mc-row.theirs .mc-msg{background:var(--mc-theirs,rgba(0,0,0,.06));color:var(--mc-text,#1b2430)}
#mc-dock .mc-msg img{max-width:170px;max-height:170px;border-radius:8px;display:block}
#mc-dock .mc-form{display:flex;gap:6px;padding:10px 12px;border-top:1px solid var(--mc-border,#e2e6ee);
  align-items:center;flex:0 0 auto}
#mc-dock .mc-form input{flex:1;min-width:0;background:var(--mc-input-bg,rgba(0,0,0,.04));
  border:1px solid var(--mc-border,#e2e6ee);color:var(--mc-text,#1b2430);
  border-radius:var(--mc-radius,8px);padding:9px 11px;outline:0;font-size:13px}
#mc-dock .mc-form input:focus{border-color:var(--mc-accent,#2a5cff)}
#mc-dock .mc-form.mc-dragover{border-top-color:var(--mc-accent,#2a5cff);background:rgba(42,92,255,.07);
  outline:1px dashed var(--mc-accent,#2a5cff);outline-offset:-3px}
#mc-dock .mc-emoji-btn{background:transparent;border:1px solid var(--mc-border,#e2e6ee);color:var(--mc-text,#1b2430);
  border-radius:var(--mc-radius,8px);width:34px;height:34px;cursor:pointer;font-size:16px;line-height:1;flex:0 0 auto}
#mc-dock .mc-form button[type=submit]{padding:9px 14px;border-radius:var(--mc-radius,8px);border:0;
  background:var(--mc-accent,#2a5cff);color:var(--mc-accent-text,#fff);cursor:pointer;font-size:13px;flex:0 0 auto}
#mc-dock .mc-stickers{border-top:1px solid var(--mc-border,#e2e6ee);max-height:190px;overflow:auto;padding:8px 10px;display:none}
#mc-dock .mc-stickers.open{display:block}
#mc-dock .mc-st-title{font-size:11px;color:var(--mc-muted,rgba(27,36,48,.55));margin:6px 0 4px}
#mc-dock .mc-st-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(46px,1fr));gap:6px}
#mc-dock .mc-st{width:100%;aspect-ratio:1;border:1px solid transparent;border-radius:8px;background:transparent;cursor:pointer;padding:2px;overflow:hidden}
#mc-dock .mc-st:hover{border-color:var(--mc-accent,#2a5cff);background:var(--mc-theirs,rgba(0,0,0,.05))}
#mc-dock .mc-st img{width:100%;height:100%;object-fit:contain;display:block}
#mc-dock .mc-empty{margin:auto;color:var(--mc-muted,rgba(27,36,48,.55));font-size:13px;text-align:center;padding:24px}
/* === width-fix 20261129 弱执行师：多开会话保证主会话可用宽度（≥721 统一隐藏频道栏=与 airy mc-open 设计一致；主会话随窗口平滑增长；dock 宽度与轨道一致避免溢出）=== */
@media(min-width:721px){
  body.mc-open #mc-dock{width:clamp(300px,24vw,var(--mc-w,380px)) !important;min-width:0 !important}
  body.mc-open #home{grid-template-columns:var(--rail-col,0px) 220px minmax(0,1fr) auto !important;grid-template-areas:"rail sidebar main multi-chat" !important}
  body.mc-open #home>#channel-panel{display:none !important}
}
@media(min-width:721px) and (max-width:1300px){
  body.mc-open #mc-dock{width:clamp(280px,27vw,var(--mc-w,360px)) !important}
  body.mc-open #home{grid-template-columns:var(--rail-col,0px) 200px minmax(0,1fr) auto !important}
}
@media(min-width:721px) and (max-width:1000px){
  body.mc-open #mc-dock{width:clamp(260px,30vw,var(--mc-w,340px)) !important}
  body.mc-open #home{grid-template-columns:var(--rail-col,0px) 180px minmax(0,1fr) auto !important}
}
`;
    document.head.appendChild(st);
  }

  function ensureDock() {
    var existing = $('#mc-dock');
    if (existing) {
      // 兼容旧版残留面板：补上关闭标记，保证 × 一定能关。
      var hideBtn = $('#mc-hide', existing);
      if (hideBtn && !hideBtn.hasAttribute('data-mc-close')) hideBtn.setAttribute('data-mc-close', '1');
      if (!document.getElementById('mc-backdrop')) {
        var bd = document.createElement('div'); bd.id = 'mc-backdrop'; bd.hidden = true;
        document.body.appendChild(bd);
      }
      return;
    }
    var backdrop = document.createElement('div'); backdrop.id = 'mc-backdrop';
    backdrop.onclick = function () { closeDock(); };
    document.body.appendChild(backdrop);
    var dock = document.createElement('div'); dock.id = 'mc-dock';
    dock.hidden = true;   // 默认隐藏，只有明确打开 Bot/好友的多开会话才显示
    dock.innerHTML = '<div class="mc-resize"></div><div class="mc-head"><span>多开会话</span><span class="sp"></span>'
      + '<button type="button" id="mc-wider" title="加宽">⇔</button><button type="button" id="mc-hide" data-mc-close="1" title="关闭多开会话" aria-label="关闭多开会话">×</button></div>'
      + '<div class="mc-tabs"></div><div class="mc-body"><div class="mc-empty">右键左侧的 Bot 或好友，选「多开会话」</div></div>';
    var backdrop = document.getElementById('mc-backdrop');
    if (backdrop) backdrop.hidden = true;
    var home = $('#home') || document.body;
    home.appendChild(dock);
    $('#mc-hide').onclick = function () { closeDock(); };
    $('#mc-wider').onclick = function () { setPanelWidth(panelW >= 620 ? 440 : panelW + 120); };
    setupResize($('.mc-resize', dock), dock);
    applyTheme();
  }

  function setPanelWidth(w) {
    panelW = Math.max(PANEL_MIN_W, Math.min(Math.floor(innerWidth * 0.7), w));
    var dock = $('#mc-dock'); if (dock) dock.style.setProperty('--mc-w', panelW + 'px');
    layoutMode();
  }

  // 并排网格：侧栏、频道、主聊天、多开面板分别占列，不覆盖任何输入区域。
  function layoutMode() {
    if (!$('#home')) return;
    document.body.classList.remove('mc-push', 'mc-overlay');
    var channels = $('#channel-panel');
    var noChannel = !channels || channels.classList.contains('hidden');
    document.body.classList.toggle('mc-no-channel', noChannel);
  }

  function setupResize(handle, dock) {
    if (!handle) return;
    handle.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var startX = e.clientX, startW = panelW;
      function move(ev) { setPanelWidth(startW + (startX - ev.clientX)); }
      function up() { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); }
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });
  }

  // 不要拉宽软件窗口（用户明确要求：多开会话时不要改变窗口尺寸）。
  // 面板只是浮层，超出部分被面板覆盖，不需要也不允许 resizeBy。

  // 关闭必须彻底：撤掉 body 状态、隐藏 dock/遮罩、断连接、清空标签，
  // 这样没有任何残留能让面板"自己弹回来"。
  function closeDock() {
    document.body.classList.remove('mc-open', 'mc-push', 'mc-overlay', 'mc-mobile-open');
    var dock = $('#mc-dock'); if (dock) { dock.hidden = true; dock.style.removeProperty('--mc-w'); }
    var backdrop = $('#mc-backdrop'); if (backdrop) backdrop.hidden = true;
    for (var p of panels.values()) {
      try { if (p.ws) p.ws.close(); } catch {}
      p.ws = null;
      try { if (p.container && p.container.parentNode) p.container.parentNode.removeChild(p.container); } catch {}
    }
    panels.clear();
    activeKey = '';
    try { renderTabs(); } catch {}
  }
  window.closeMultiChat = closeDock;

  function keyOf(kind, id) { return (kind === 'bot' && isAb(id) ? 'apiBot' : kind) + ':' + id; }
  function isAb(id) { return /^ab_/.test(String(id || '')); }
  // kind 归一：app.js 的会话项有时把 API Bot 标成 'bot'，但 id 是 ab_* —— 必须走 HTTP 分支，
  // 否则会去连 WS 私聊，表现为"连接失败"。
  function normKind(kind, id) { return (kind === 'bot' && isAb(id)) ? 'apiBot' : kind; }

  function renderTabs() {
    var root = $('#mc-dock .mc-tabs'); if (!root) return;
    root.replaceChildren();
    for (var p of panels.values()) {
      var b = document.createElement('button'); b.type = 'button';
      b.className = 'mc-tab' + (p.key === activeKey ? ' active' : '');
      b.title = p.name;
      b.append(avatarEl(p, false));
      var label = document.createElement('span');
      label.textContent = p.name + (p.unread ? ' (' + p.unread + ')' : '');
      b.append(label);
      b.onclick = (function (k) { return function () { showPanel(k); }; })(p.key);
      var x = document.createElement('span'); x.className = 'x'; x.textContent = '×';
      x.onclick = (function (k) { return function (e) { e.stopPropagation(); removePanel(k); }; })(p.key);
      b.append(x); root.append(b);
    }
  }

  // 本地思考型模型会把 <think>…</think> 混进 content；流式增量里尤其明显。
  // 显示前统一剥掉（未闭合的整段丢弃），避免把内部推理给用户看。
  function cleanDisplay(text) {
    var t = String(text == null ? '' : text);
    t = t.replace(/<think>[\s\S]*?<\/think>/gi, '');
    t = t.replace(/<\/think>/gi, '');
    var open = t.search(/<think>/i);
    if (open >= 0) t = t.slice(0, open);
    return t;
  }

  function renderMsgs(p) {
    if (!p.listEl) return;
    var previousTop = p.listEl.scrollTop;
    var nearBottom = !p.rendered || p.listEl.scrollHeight - previousTop - p.listEl.clientHeight < 80;
    p.listEl.replaceChildren();
    if (!p.msgs.length) {
      var e = document.createElement('div'); e.className = 'mc-empty'; e.textContent = '还没有聊天记录'; p.listEl.append(e); return;
    }
    for (var m of p.msgs) {
      var row = document.createElement('div');
      row.className = 'mc-row ' + (m.mine ? 'mine' : 'theirs');
      var bubble = document.createElement('div');
      bubble.className = 'mc-msg';
      var text = cleanDisplay(m.text);
      if (text) bubble.append(document.createTextNode(text));
      // 图片/表情包附件
      var atts = Array.isArray(m.attachments) && m.attachments.length ? m.attachments : (m.attachment ? [m.attachment] : []);
      for (var a of atts) {
        if (!a || !(a.url || a.thumb)) continue;
        if (a.kind && a.kind !== 'image') { bubble.append(document.createTextNode('[' + a.kind + ']')); continue; }
        var im = document.createElement('img');
        im.src = localUrl(a.thumb || a.url); im.alt = '图片';
        im.onerror = function () { this.style.display = 'none'; };
        bubble.append(im);
      }
      if (!bubble.childNodes.length) {
        if (m.pending) { bubble.textContent = '…'; bubble.style.opacity = '.6'; }
        else bubble.textContent = '';
      }
      // 空消息（既无文字也无附件、且非占位）不渲染整行
      if (!bubble.childNodes.length || (bubble.childNodes.length === 1 && !bubble.textContent && !bubble.querySelector('img'))) {
        if (!m.pending) continue;
      }
      // 对方消息带头像；自己的不带头像（更接近聊天软件）
      if (!m.mine) row.append(avatarEl(p, false));
      row.append(bubble);
      p.listEl.append(row);
    }
    p.listEl.scrollTop = nearBottom ? p.listEl.scrollHeight : previousTop;
    p.rendered = true;
  }

  // 表情包：内置三套 + 我的收藏，点击即以图片附件发出
  async function loadStickers(p) {
    p.stickersLoaded = true;
    p.stickersEl.replaceChildren();
    var loading = document.createElement('div');
    loading.className = 'mc-st-title'; loading.textContent = '加载中…';
    p.stickersEl.append(loading);
    var auth = token ? { authorization: 'Bearer ' + token } : {};
    try {
      var r1 = await fetch('/api/stickers/builtin', { headers: auth });
      var d1 = await r1.json();
      var r2 = await fetch('/api/stickers', { headers: auth });
      var d2 = await r2.json();
      var builtin = Array.isArray(d1.stickers) ? d1.stickers : [];
      var mine = Array.isArray(d2.stickers) ? d2.stickers : [];
      var packs = Array.isArray(d1.packs) ? d1.packs : [{ id: 'whale' }, { id: 'qq' }, { id: 'qqfull' }];
      p.stickersEl.replaceChildren();
      var groups = [{ id: 'mine', name: '我的收藏', items: mine }];
      for (var pk of packs) groups.push({ id: pk.id, name: pk.name || pk.id, items: builtin.filter(function (x) { return x.pack === pk.id; }) });
      for (var g of groups) {
        if (!g.items.length) continue;
        var t = document.createElement('div'); t.className = 'mc-st-title'; t.textContent = g.name;
        var grid = document.createElement('div'); grid.className = 'mc-st-grid';
        for (var st of g.items) {
          var b = document.createElement('button');
          b.type = 'button'; b.className = 'mc-st'; b.title = st.name || '表情';
          var img = document.createElement('img');
          img.src = localUrl(st.url); img.loading = 'lazy'; img.alt = st.name || '';
          b.append(img);
          b.onclick = (function (url) { return function () {
            p.stickersEl.classList.remove('open');
            sendAttachmentMsg(p, { kind: 'image', url: url });
          }; })(st.url);
          grid.append(b);
        }
        p.stickersEl.append(t, grid);
      }
      if (!p.stickersEl.childNodes.length) {
        var none = document.createElement('div'); none.className = 'mc-st-title'; none.textContent = '还没有表情包';
        p.stickersEl.append(none);
      }
    } catch (e) {
      p.stickersEl.replaceChildren();
      var err = document.createElement('div'); err.className = 'mc-st-title'; err.textContent = '表情加载失败';
      p.stickersEl.append(err);
    }
  }

  // 发一个附件（表情包/图片）：回显职责统一交给下游 send → doSend → sendApiBot/doSendWs，
  // 本函数不再自己 push，避免与下游重复回显（表情包入口曾出现 2 条本人附件消息）。
  function sendAttachmentMsg(p, att) {
    send(p, '', [att]);
  }

  // ── 粘贴/拖拽附件上传 ─────────────────────────────────────────────────────
  // 优先复用全局 window.uploadFile（app.js 以普通脚本加载时可用，返回含 kind/url/name/size 的对象）；
  // 若 app.js 以 module 方式加载、window.uploadFile 拿不到，则用 mcUploadFile 兜底，
  // 逻辑照抄 app.js 的 uploadFile/postAttachment：图片/视频/语音≤30MB 走 /api/media，其余≤200MB 走 /api/files。
  function mcUploadFile(file) {
    return new Promise(function (resolve, reject) {
      var type = file.type || '';
      var media = /^(image|video|audio)\//.test(type);
      var url, headers;
      if (media) {
        if (file.size > 30 * 1024 * 1024) { reject(new Error('图片、视频、语音不能超过 30MB')); return; }
        url = '/api/media';
        headers = { 'content-type': type };
      } else {
        if (file.size > 200 * 1024 * 1024) { reject(new Error('文件不能超过 200MB')); return; }
        url = '/api/files';
        headers = { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name || 'file.bin') };
      }
      if (token) headers.authorization = 'Bearer ' + token;
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.timeout = 120000;
      xhr.responseType = 'json';
      for (var k in headers) { if (Object.prototype.hasOwnProperty.call(headers, k)) xhr.setRequestHeader(k, headers[k]); }
      xhr.ontimeout = function () { reject(new Error('上传超时，请检查网络后重试')); };
      xhr.onload = function () {
        var data = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(new Error((data && data.error) || '上传失败'));
      };
      xhr.onerror = xhr.onabort = function () { reject(new Error('上传连接中断，请重新添加附件')); };
      xhr.send(file);
    });
  }

  function mcUpload(file) {
    if (typeof window.uploadFile === 'function') {
      try { return Promise.resolve(window.uploadFile(file)); } catch (e) { return Promise.reject(e); }
    }
    return mcUploadFile(file);
  }

  // 从 paste / drop 事件里取全部文件：先 files，空时再遍历 items 用 getAsFile() 兜底
  //（覆盖"截图只存在于 clipboardData.items"这类情况）。
  function mcFilesFromEvent(e) {
    var dt = (e.clipboardData || e.dataTransfer || null);
    var out = [];
    if (!dt) return out;
    if (dt.files && dt.files.length) {
      for (var i = 0; i < dt.files.length; i++) if (dt.files[i]) out.push(dt.files[i]);
    }
    if (!out.length && dt.items && dt.items.length) {
      for (var j = 0; j < dt.items.length; j++) {
        var it = dt.items[j];
        if (it && it.kind === 'file') { try { var f = it.getAsFile(); if (f) out.push(f); } catch (x) {} }
      }
    }
    return out;
  }

  // 仅判断"这次 drag/drop 是否携带文件"，不要求能拿到 File 实体。
  // 浏览器保护模式下 dragover 阶段 dataTransfer.files 往往为空、getAsFile() 返回 null，
  // 但 dataTransfer.types 会包含 'Files'，据此可正确 preventDefault() 让拖拽能落下。
  function mcEventHasFiles(e) {
    var dt = (e && (e.dataTransfer || e.clipboardData)) || null;
    if (!dt) return false;
    if (dt.files && dt.files.length) return true;
    if (dt.types && dt.types.length) {
      for (var i = 0; i < dt.types.length; i++) {
        var t = dt.types[i];
        if (t === 'Files' || t === 'application/x-moz-file') return true;
        if (typeof t === 'string' && (t.indexOf('Files') >= 0 || /\/.*/.test(t) && /^(image|video|audio|application)\//.test(t))) return true;
      }
    }
    if (dt.items && dt.items.length) {
      for (var j = 0; j < dt.items.length; j++) { if (dt.items[j] && dt.items[j].kind === 'file') return true; }
    }
    return false;
  }

  // 顺序上传一批文件，收集成功后作为一条带附件消息发出（复用已有 send(p,'',[att...])）
  function mcUploadAndSend(p, files) {
    if (!files || !files.length) return;
    var atts = [];
    var seq = Promise.resolve();
    files.forEach(function (f) {
      seq = seq.then(function () {
        return mcUpload(f).then(function (att) { if (att) atts.push(att); })
          .catch(function (err) { alert('上传失败：' + (err && err.message ? err.message : err)); });
      });
    });
    seq.then(function () { if (atts.length) send(p, '', atts); });
  }

  function buildPanel(rawKind, id, name, avatar) {
    var kind = normKind(rawKind, id);
    var key = keyOf(kind, id);
    var box = document.createElement('div'); box.className = 'mc-body';
    var list = document.createElement('div'); list.className = 'mc-msgs';
    var stickers = document.createElement('div'); stickers.className = 'mc-stickers';
    var form = document.createElement('form'); form.className = 'mc-form';
    var emojiBtn = document.createElement('button');
    emojiBtn.type = 'button'; emojiBtn.className = 'mc-emoji-btn'; emojiBtn.textContent = '☺'; emojiBtn.title = '表情包';
    var input = document.createElement('input'); input.placeholder = '发给 ' + name + '…';
    input.title = '支持粘贴/拖拽图片和文件';
    var btn = document.createElement('button'); btn.type = 'submit'; btn.textContent = '发送';
    form.append(emojiBtn, input, btn);
    // 粘贴图片/文件：从剪贴板取到文件后阻止默认，再上传发送（p 由下方闭包引用，事件触发时已就绪）
    input.addEventListener('paste', function (e) {
      var files = mcFilesFromEvent(e);
      if (files.length) { e.preventDefault(); mcUploadAndSend(p, files); }
    });
    // 拖拽图片/文件到输入区：悬停高亮，落点上传发送
    form.addEventListener('dragover', function (e) {
      // 用 types 判断文件拖入（保护模式下 files/getAsFile() 为空但 types 含 Files），确保 preventDefault 让拖拽可落下
      if (mcEventHasFiles(e)) { e.preventDefault(); e.stopPropagation(); form.classList.add('mc-dragover'); }
    });
    form.addEventListener('dragleave', function (e) {
      if (!form.contains(e.relatedTarget)) form.classList.remove('mc-dragover');
    });
    form.addEventListener('drop', function (e) {
      var files = mcFilesFromEvent(e);
      if (mcEventHasFiles(e)) { e.preventDefault(); e.stopPropagation(); form.classList.remove('mc-dragover'); }
      if (files.length) { mcUploadAndSend(p, files); }
    });
    box.append(list, stickers, form);
    var p = {
      key: key, kind: kind, id: id, name: name, avatar: avatar || '',
      container: box, listEl: list, stickersEl: stickers, inputEl: input,
      msgs: [], ws: null, unread: 0, loaded: false, sessionId: '', stickersLoaded: false
    };
    form.onsubmit = function (e) {
      e.preventDefault();
      var text = input.value.trim(); if (!text) return;
      send(p, text); input.value = '';
    };
    emojiBtn.onclick = function () {
      var open = stickers.classList.toggle('open');
      if (open && !p.stickersLoaded) loadStickers(p);
    };
    return p;
  }

  // 头像元素（有图用图，没有用名字首字）
  function avatarEl(p, big) {
    var d = document.createElement('span');
    d.className = 'mc-av' + (big ? ' big' : '');
    // 优先接口拿到的真实头像（列表 DOM 里 API Bot 只渲染首字）
    var av = (p && (avatarMap[p.key] || p.avatar)) || '';
    if (String(av).indexOf('letter:') === 0) av = '';
    if (av) {
      var img = document.createElement('img');
      img.src = localUrl(av);
      img.alt = '';
      img.onerror = function () { img.remove(); d.textContent = (p.name || '?').slice(0, 1); };
      d.append(img);
    } else {
      var letter = (p && p.avatar && String(p.avatar).indexOf('letter:') === 0) ? String(p.avatar).slice(7) : '';
      d.textContent = letter || (p && p.name ? p.name : '?').slice(0, 1);
    }
    return d;
  }

  // 头像缓存：会话列表 DOM 里 API Bot 常常只显示首字（头像 URL 只存在 /api/apibots 里），
  // 所以启动时拉一份 id→avatar，头像到位后刷新标签页和已开面板。
  var avatarMap = {};
  var avatarPromise = null;
  // local-bots 绑定（本机授权）：/api/apibots 要求的是 web-bot-token，不是平台账号 token。
  function localBotBinding() {
    try {
      var raw = localStorage.getItem('agent-chat-local-bots-v1') || sessionStorage.getItem('agent-chat-local-bots-s') || '';
      var v = raw ? JSON.parse(raw) : null;
      if (v && v.enabled !== false && (v.token || v.native === true)) return v;
    } catch {}
    try {
      var m = document.cookie.match(/(?:^|;\s*)agent-chat-local-bots-v1=([^;]*)/);
      if (m) { var w = JSON.parse(decodeURIComponent(m[1])); if (w && w.token) return w; }
    } catch {}
    return null;
  }

  function prefetchAvatars() {
    if (avatarPromise) return avatarPromise;
    avatarPromise = (async function () {
      // ① /api/local-mood/bots：本机专用只读接口（无鉴权、不受代理限制），带真实头像。
      //    这是最稳的来源 —— 心情面板一直用它。
      try {
        var base = localBase();
        var d = await (await fetch(base + '/api/local-mood/bots', { cache: 'no-store' })).json();
        for (var b of (d.bots || [])) {
          if (!b || !b.id) continue;
          if (b.avatar) avatarMap['apiBot:' + b.id] = b.avatar;
          avatarMap['bot:' + b.id] = avatarMap['bot:' + b.id] || (b.avatar || '');
        }
      } catch {}
      // ② 兜底：localStorage 里主程序缓存的联系人（含 avatar）
      try {
        var cache = JSON.parse(localStorage.getItem('agent-chat-api-bot-contacts-v1') || '{}');
        for (var k in cache) {
          for (var c of (cache[k] || [])) {
            if (c && c.id && c.avatar && !avatarMap['apiBot:' + c.id]) avatarMap['apiBot:' + c.id] = c.avatar;
          }
        }
      } catch {}
      try { renderTabs(); } catch {}
      for (var p of panels.values()) { try { renderMsgs(p); } catch {} }
    })();
    return avatarPromise;
  }

  // 本机回环基址（local-bots 模式下 media/接口都从 127.0.0.1:3322 取）
  function localBase() {
    try {
      var bind = localBotBinding();
      if (bind && bind.remoteBase) return String(bind.remoteBase).replace(/\/+$/, '');
    } catch {}
    return 'http://127.0.0.1:3322';
  }

  // 本机配对时 /media /stickers 相对地址要换成回环绝对地址，否则图片显示不出来
  function localUrl(u) {
    var s = String(u || '');
    if (!/^\/(?:media|files|stickers|avatars)\//.test(s)) return s;
    var base = '';
    try {
      var raw = localStorage.getItem('agent-chat-local-bots-v1') || localStorage.getItem('agent-chat-local-bots-s');
      if (raw) base = String(JSON.parse(raw).remoteBase || '');
    } catch {}
    if (!base) {
      try { var b = JSON.parse(localStorage.getItem('agent-chat-local-bots-v1') || '{}'); base = b.remoteBase || ''; } catch {}
    }
    if (!base) base = 'http://127.0.0.1:3322';
    return base.replace(/\/$/, '') + s;
  }

  function showPanel(key) {
    var p = panels.get(key); if (!p || !['bot', 'apiBot', 'friend'].includes(p.kind)) return;
    if (window.AgentChatCollab && typeof window.AgentChatCollab.close === 'function' && window.AgentChatCollab.isOpen && window.AgentChatCollab.isOpen()) {
      try { window.AgentChatCollab.close({ clearWorkspaceFlag: true, immediate: true }); } catch {}
    }
    document.documentElement.classList.remove('airy-collab-open', 'airy-collab-chat-docked', 'airy-collab-chat-collapsed');
    ensureCss(); ensureDock();
    $('#mc-dock').hidden = false;
    $('#mc-backdrop').hidden = false;
    document.body.classList.add('mc-open');
    if (innerWidth <= 720) document.body.classList.add('mc-mobile-open');
    else document.body.classList.remove('mc-mobile-open');
    layoutMode();
    activeKey = key; renderTabs();
    $('#mc-dock .mc-body').replaceChildren(p.container);
    p.unread = 0; renderTabs(); renderMsgs(p);
    connectWs(p); loadHistory(p);
    try { p.inputEl.focus(); } catch {}
  }

  function removePanel(key) {
    var p = panels.get(key); if (!p) return;
    try { if (p.ws) p.ws.close(); } catch {}
    panels.delete(key);
    if (!panels.size) { activeKey = ''; closeDock(); renderTabs(); return; }
    if (activeKey === key) { var first = panels.keys().next().value; showPanel(first); }
    else renderTabs();
  }

  async function whoami() {
    if (myId) return;
    try {
      var r = await fetch('/api/me', { headers: token ? { authorization: 'Bearer ' + token } : {}, cache: 'no-store' });
      var d = await r.json();
      myId = String((d.user || d.account || {}).id || '');
    } catch { myId = ''; }
  }

  async function loadHistory(p) {
    if (p.loaded) return; p.loaded = true;
    try {
      if (p.kind === 'apiBot') {
        var rt = await fetch('/api/apibots/' + encodeURIComponent(p.id) + '/sessions', { headers: token ? { authorization: 'Bearer ' + token } : {} });
        var dt = await rt.json();
        var list = Array.isArray(dt.sessions) ? dt.sessions : [];
        if (!p.sessionId && list.length) p.sessionId = list[0].id || '';
        if (p.sessionId) {
          var r3 = await fetch('/api/apibots/' + encodeURIComponent(p.id) + '/sessions/' + encodeURIComponent(p.sessionId), { headers: token ? { authorization: 'Bearer ' + token } : {} });
          var d3 = await r3.json();
          var sess = d3.session || d3;
          var msgs2 = (sess.messages || []).map(function (m) {
            var atts = Array.isArray(m.attachments) ? m.attachments : (m.attachment ? [m.attachment] : (Array.isArray(m.images) ? m.images.map(function (u) { return { kind: 'image', url: u }; }) : []));
            return { text: String(m.content || ''), mine: m.role === 'user', at: m.at || 0, attachments: atts };
          });
          for (var m2 of msgs2) if (!p.msgs.some(function (x) { return x.text === m2.text && x.at === m2.at; })) p.msgs.push(m2);
          p.msgs.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
        }
        renderMsgs(p);
        return;
      }
      var r = await fetch('/api/history?chat=' + encodeURIComponent(p.key) + '&limit=80', { headers: token ? { authorization: 'Bearer ' + token } : {} });
      var d = await r.json();
      var msgs = (d.messages || []).map(function (m) {
        var atts = Array.isArray(m.attachments) && m.attachments.length ? m.attachments : (m.attachment ? [m.attachment] : []);
        return { text: String(m.text || ''), mine: m.fromMe === true, at: m.at || m.ts || 0, attachments: atts };
      });
      msgs.sort(function (a, b) { return a.at - b.at; });
      for (var m of msgs) {
        var dup = p.msgs.some(function (x) { return x.text === m.text && x.at === m.at && x.mine === m.mine; });
        if (!dup) p.msgs.push(m);
      }
      renderMsgs(p);
    } catch { /* 历史失败不影响实时 */ }
  }

  function connectWs(p) {
    if (p.kind === 'apiBot') return;   // API Bot 走 HTTP
    if (p.ws && p.ws.readyState === WebSocket.OPEN) return;
    try { if (p.ws) p.ws.close(); } catch {}
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var q = new URLSearchParams({ role: 'user', token: token, platform: 'multi-chat' });
    var ws = new WebSocket(proto + location.host + '/connect?' + q.toString());
    p.ws = ws;
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type !== 'private-message' && m.type !== 'group-message') return;
      var other = m.agentId || (m.userId === myId ? m.peerId : m.userId);
      var mkey = m.agentId ? (isAb(m.agentId) ? 'apiBot:' + m.agentId : 'bot:' + m.agentId) : 'friend:' + other;
      if (mkey !== p.key) return;
      var mine = m.fromMe === true || (m.userId === myId && !m.fromAgent && !m.agentId);
      p.msgs.push({ text: String(m.text || ''), mine: mine, at: m.at || Date.now(),
        attachments: Array.isArray(m.attachments) && m.attachments.length ? m.attachments : (m.attachment ? [m.attachment] : []),
        images: Array.isArray(m.images) ? m.images : [] });
      if (p.listEl.isConnected) { renderMsgs(p); }
      else { p.unread += 1; renderTabs(); }
    };
  }

  function doSend(p, text, attachments) {
    if (p.kind === 'apiBot') { sendApiBot(p, text, attachments); return; }
    doSendWs(p, text, attachments);
  }

  function doSendWs(p, text, attachments) {
    var id = crypto.randomUUID ? crypto.randomUUID() : ('m-' + Date.now());
    var peerId = p.kind === 'bot' ? myId : p.id;
    var agentId = p.kind === 'bot' ? p.id : '';
    if (!p.ws || p.ws.readyState !== WebSocket.OPEN) return;
    var atts = Array.isArray(attachments) ? attachments : [];
    p.ws.send(JSON.stringify({
      type: 'message', id: id, kind: 'private', peerId: peerId, agentId: agentId,
      groupId: '', channelId: '', text: text || '',
      attachment: atts[0] || null, attachments: atts
    }));
    p.msgs.push({ text: text || '', mine: true, at: Date.now(), attachments: atts });
    renderMsgs(p);
  }

  async function sendApiBot(p, text, attachments) {
    // 回显本人这条消息：无附件时回显文字；有附件时回显文字+附件（附件消息只推一次，避免重复/漏显）
    var atts = Array.isArray(attachments) ? attachments : [];
    p.msgs.push({ text: text || '', mine: true, at: Date.now(), attachments: atts });
    renderMsgs(p);
    var ph = { text: '', mine: false, at: Date.now(), pending: true };
    p.msgs.push(ph); renderMsgs(p);
    try {
      var res = await fetch('/api/apibots/' + encodeURIComponent(p.id) + '/chat', {
        method: 'POST',
        headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json' },
        body: JSON.stringify({ text: text || '', sessionId: p.sessionId || '', stream: true, attachments: Array.isArray(attachments) ? attachments : [] })
      });
      if (!res.ok) {
        var err = {}; try { err = await res.json(); } catch {}
        ph.text = '（发送失败：' + (err.error || res.status) + '）'; ph.pending = false; renderMsgs(p); return;
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
        var idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          var block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          var line = block.split('\n').find(function (l) { return l.indexOf('data:') === 0; });
          if (!line) continue;
          var data; try { data = JSON.parse(line.slice(5)); } catch { continue; }
          if (data.type === 'session' && data.sessionId) p.sessionId = data.sessionId;
          if (data.type === 'delta') { ph.text += data.text; renderMsgs(p); }
          if (data.type === 'error') { ph.text += '\n（' + data.error + '）'; }
          if (data.type === 'done') { if (typeof data.text === 'string') ph.text = data.text; }
        }
      }
      ph.pending = false;
      if (!ph.text) ph.text = '（没有回复）';
      renderMsgs(p);
    } catch (e) {
      ph.text = '（发送失败：' + (e.message || e) + '）';
      ph.pending = false; renderMsgs(p);
    }
  }

  function send(p, text, attachments) {
    if (p.kind === 'apiBot') { doSend(p, text, attachments); return; }
    if (p.ws && p.ws.readyState === WebSocket.OPEN) { doSend(p, text, attachments); return; }
    connectWs(p);
    var t = Date.now();
    var timer = setInterval(function () {
      if (p.ws && p.ws.readyState === WebSocket.OPEN) { clearInterval(timer); doSend(p, text, attachments); }
      else if (Date.now() - t > 4000) { clearInterval(timer); alert('本机连接暂时不可用'); }
    }, 200);
  }

  async function openMulti(rawKind, id, name, avatar) {
    var kind = normKind(rawKind, id);
    // 只允许明确的一对一对象；群聊绝不允许创建多开面板。
    if (!['bot', 'apiBot', 'friend'].includes(kind) || !id) return false;
    await whoami(); ensureCss(); ensureDock(); prefetchAvatars();
    var key = keyOf(kind, id);
    if (!panels.has(key)) panels.set(key, buildPanel(kind, id, name, avatar));
    else { if (name) panels.get(key).name = name; if (avatar) panels.get(key).avatar = avatar; }
    showPanel(key);
  }
  window.openMultiChat = openMulti;

  // ── 给左侧会话按钮打标 ────────────────────────────────────────────────────
  function cleanName(btn) {
    // 只取 .conversation-copy 里的 <b>，去掉徽章/置顶/铃铛/未读等子元素
    var b = btn.querySelector('.conversation-copy b');
    if (b) {
      var clone = b.cloneNode(true);
      for (var junk of clone.querySelectorAll('i,em,span,.pin-mark,.muted-bell')) junk.remove();
      var t = (clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    return '';
  }

  function tagButtons() {
    var root = $('#conversations'); if (!root) return;
    for (var btn of root.querySelectorAll('button.conversation-item')) {
      if (btn.dataset.mcTagged === '1') {
        // 名称可能因改名/状态变化而变，顺手刷新
        var cn = cleanName(btn);
        if (cn && btn.dataset.mcName !== cn && btn.dataset.chatName !== cn) btn.dataset.mcName = cn;
        continue;
      }
      var kind = btn.dataset.chatKind || '';
      var cid = btn.dataset.chatId || '';
      var cname = btn.dataset.chatName || '';
      if (!kind && btn.dataset.apiBotId) { kind = 'apiBot'; cid = btn.dataset.apiBotId; }
      if (!kind) {
        var src = typeof btn.onclick === 'function' ? Function.prototype.toString.call(btn.onclick) : '';
        var m = /select\(\s*['"](bot|apiBot|friend)['"]\s*,\s*(?:['"]([^'"]+)['"]|([\w$.]+))\s*(?:,\s*(?:['"]([^'"]*)['"]|([\w$.]+)))?/.exec(src);
        if (m) { kind = m[1]; cid = m[2] || ''; cname = m[4] || ''; }
      }
      if (!kind || !cid) continue;
      if (kind !== 'bot' && kind !== 'apiBot' && kind !== 'friend') continue;
      var display = cname || cleanName(btn);
      if (!display) display = cid;
      // 头像：会话项里的 .avatar 或 <img> 都能取
      var av = '';
      var im = btn.querySelector('.avatar img');
      if (im) av = im.getAttribute('src') || '';
      else { var avEl = btn.querySelector('.avatar'); if (avEl) av = 'letter:' + (avEl.textContent || '').trim().slice(0,1); }
      btn.dataset.mcTagged = '1';
      btn.dataset.mcKind = kind; btn.dataset.mcId = cid; btn.dataset.mcName = display;
      if (!av && btn.dataset.chatAvatar) av = btn.dataset.chatAvatar;
      btn.dataset.mcAvatar = av;
    }
  }

  // 不再劫持每个按钮的 oncontextmenu（以前那样若在输入框/账号框上误触发，
  // 会把"多开会话"塞进任何右键菜单，甚至把面板弹出来又关不掉）。
  // 改为**全局捕获**：只有右键点在左侧会话列表项上、且该会话确实是 Bot/好友时才追加，
  // 其余一律原样放行，绝不改动别的输入框/菜单。
  var mcMenuWired = false;
  function wireContextMenu() {
    if (mcMenuWired) return;
    mcMenuWired = true;
    document.addEventListener('contextmenu', function (event) {
      try {
        var t = event.target;
        if (!t || !t.closest) return;
        var btn = t.closest('#conversations button.conversation-item');
        if (!btn) return;                                  // 不是左侧会话项 → 完全不管
        var kind = btn.dataset.mcKind || btn.dataset.chatKind || '';
        var cid = btn.dataset.mcId || btn.dataset.chatId || '';
        if (!kind || !cid) return;
        if (kind !== 'bot' && kind !== 'apiBot' && kind !== 'friend') return;
        // 原菜单由 app.js 自己的 handler 渲染；我们只在它渲染完之后追加一项。
        setTimeout(function () {
          var menu = document.getElementById('context-menu');
          if (!menu || menu.classList.contains('hidden')) return;
          if (menu.querySelector('#mc-context-item')) return;
          var item = document.createElement('button');
          item.type = 'button'; item.id = 'mc-context-item'; item.textContent = '多开会话';
          item.onclick = function (e) {
            e.stopPropagation();
            try { hideContextMenu(); } catch {}
            openMulti(btn.dataset.mcKind, btn.dataset.mcId, btn.dataset.mcName, btn.dataset.mcAvatar);
          };
          menu.append(item);
        }, 0);
      } catch { /* 任何异常都不影响原有右键菜单 */ }
    }, true);
  }

  function boot() { ensureCss(); ensureDock(); wireContextMenu(); wireClose(); tagButtons(); applyTheme(); prefetchAvatars(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  // 关闭入口用**事件委托**，不依赖创建时绑定（按钮被重建/换版本也一定生效）。
  var mcCloseWired = false;
  function wireClose() {
    if (mcCloseWired) return;
    mcCloseWired = true;
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[data-mc-close]') || t.id === 'mc-backdrop') {
        e.preventDefault(); e.stopPropagation();
        closeDock();
      }
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.body.classList.contains('mc-open')) closeDock();
    }, true);
  }
  var tagTimer = 0;
  var scheduleTagButtons = function () {
    if (tagTimer) return;
    tagTimer = setTimeout(function () { tagTimer = 0; tagButtons(); }, 180);
  };
  var mo = new MutationObserver(scheduleTagButtons);
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(tagButtons, 1500);

  // 主题/主题色/窗口尺寸变化 → 重新采样
  try {
    new MutationObserver(function () { applyTheme(); layoutMode(); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  } catch {}
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  } catch {}
  var themeTimer = setInterval(applyTheme, 3000);   // 主题色/壁纸改动没有可靠事件，轮询兜底
  window.addEventListener('resize', function () { layoutMode(); });
})();