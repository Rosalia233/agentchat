(() => {
  const style = document.createElement('style');
  style.textContent = '@media(min-width:900px){.sidebar,.channel-panel{position:relative;flex-shrink:0;min-width:0}.panel-resize-handle{position:absolute;right:0;top:0;bottom:0;width:7px;cursor:col-resize;touch-action:none;z-index:10;background:transparent;transition:background-color .15s}.panel-resize-handle:hover,.panel-resize-handle:focus{background:#789bea66}}@media(max-width:899px){.panel-resize-handle{display:none}.sidebar,.channel-panel{width:revert!important}}.composer-area form{flex-wrap:wrap}.composer-area textarea{order:-1;flex:1 1 100%}.composer-tool{margin-bottom:0}body.is-resizing{user-select:none!important;cursor:col-resize!important}body.is-resizing .conversation{pointer-events:none}';
  document.head.append(style);

  // 2026-12-06 横屏回归 P1-6：会话栏 240–420（默认宽度由 ui-airy.css 的 --list-w 给出，288）；存储 key 不变，老用户超范围的宽度会被夹回范围内。
  for (const [selector, key, min, max] of [['.sidebar', 'contacts', 240, 420], ['#channel-panel', 'channels', 150, 340]]) {
    const panel = document.querySelector(selector);
    if (!panel) continue;

    let currentWidth = 0;
    let rafId = 0;
    let pendingWidth = 0;

    const clampWidth = (v) => Math.max(min, Math.min(max, innerWidth * 0.4, v));
    const applyWidth = (v) => {
      currentWidth = Math.round(clampWidth(v));
      panel.style.width = currentWidth + 'px';
      handle.setAttribute('aria-valuenow', String(currentWidth));
    };

    const handle = document.createElement('div');
    handle.className = 'panel-resize-handle';
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-valuemin', String(min));
    handle.setAttribute('aria-valuemax', String(max));
    handle.setAttribute('aria-label', '调整' + (key === 'contacts' ? '联系人' : '频道') + '宽度');
    handle.title = '拖动调整宽度，双击恢复默认';

    const saved = Number(localStorage.getItem('agentchat-panel-width-' + key));
    if (saved) applyWidth(saved);

    let drag = null;
    handle.onpointerdown = (e) => {
      drag = { x: e.clientX, width: panel.getBoundingClientRect().width };
      document.body.classList.add('is-resizing');
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
    };
    handle.onpointermove = (e) => {
      if (!drag) return;
      pendingWidth = drag.width + e.clientX - drag.x;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (drag) applyWidth(pendingWidth);
      });
    };
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
        applyWidth(pendingWidth);
      }
      document.body.classList.remove('is-resizing');
      if (currentWidth) {
        try { localStorage.setItem('agentchat-panel-width-' + key, String(currentWidth)); } catch {}
      }
    };
    handle.onpointerup = endDrag;
    handle.onpointercancel = endDrag;
    handle.ondblclick = () => {
      // 恢复默认：去掉行内宽度，交回 CSS 默认值
      panel.style.width = '';
      currentWidth = 0;
      handle.removeAttribute('aria-valuenow');
      try { localStorage.removeItem('agentchat-panel-width-' + key); } catch {}
    };
    handle.onkeydown = (e) => {
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        applyWidth(panel.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? -16 : 16));
        try { localStorage.setItem('agentchat-panel-width-' + key, String(currentWidth)); } catch {}
        e.preventDefault();
      }
    };
    panel.append(handle);
  }
})();
