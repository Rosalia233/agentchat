/* 官方群角标挂载脚本（collab-studio 同类：classic IIFE，可直接用 <script> 加载）
 * 用途：在主界面左上角 brand/侧边栏顶部容器内，插入「官方群:59989018 欢迎大家~」高亮角标。
 * 说明：不改动任何现有 HTML/CSS 文件，采用 MutationObserver 动态注入 + inline style。
 * 兼容：同时挂 window.mountOfficialGroupBadge 并尝试 CommonJS 导出，classic/打包皆可用。
 */
(() => {
  'use strict';

  // 官方群号（可公开，非敏感凭据）。
  const OFFICIAL_GROUP_ID = '59989018';
  const BADGE_CLASS = 'official-group-badge';

  // 左上角 brand/侧边栏顶部的候选容器选择器（按优先级）。
  // - 主界面：<aside class="sidebar"> 内 <header class="profile"> 为左上角 brand 区
  // - 兼容部分构建里可能存在的 .brand / .app-header .brand 顶栏
  const BRAND_SELECTORS = [
    '.sidebar > header.profile',
    '.sidebar header.profile',
    '.sidebar > .profile',
    '.brand',
    '.app-header .brand',
    '.app-header',
  ];

  function buildBadgeText(text) {
    const raw = String(text == null ? '' : text).trim();
    if (raw) return raw;
    const id = String(OFFICIAL_GROUP_ID || '').trim();
    const shown = id || 'xxx';
    return '官方群:' + shown + ' 欢迎大家~';
  }

  function applyBadgeStyle(span) {
    // 轻微高亮样式，内联，避免触碰 css 文件。
    span.style.display = 'inline-block';
    span.style.marginLeft = '8px';
    span.style.padding = '1px 8px';
    span.style.borderRadius = '10px';
    span.style.fontSize = '12px';
    span.style.lineHeight = '18px';
    span.style.fontWeight = '600';
    span.style.whiteSpace = 'nowrap';
    span.style.verticalAlign = 'middle';
    span.style.color = '#7a4b00';
    span.style.background = 'linear-gradient(90deg, #fff3cd, #ffe196)';
    span.style.border = '1px solid #ffd15c';
    span.style.boxShadow = '0 1px 2px rgba(0,0,0,.08)';
    span.style.cursor = 'default';
    span.style.userSelect = 'text';
  }

  function findBrandContainer() {
    for (const sel of BRAND_SELECTORS) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  function ensureBadge(text) {
    const host = findBrandContainer();
    if (!host) return false;
    if (host.querySelector('.' + BADGE_CLASS)) return true; // 已存在，幂等
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.textContent = buildBadgeText(text);
    applyBadgeStyle(badge);
    // 优先插入到 .profile-text（保持与品牌名同排），否则直接追加到容器末尾。
    const textSlot = host.querySelector('.profile-text') || host;
    textSlot.appendChild(badge);
    return true;
  }

  /**
   * 挂载官方群角标。
   * @param {string} [text] 角标文案，缺省按 OFFICIAL_GROUP_ID 生成「官方群:59989018 欢迎大家~」
   * @returns {{ stop: () => void }} 返回句柄，可调用 stop() 断开观察。
   */
  function mountOfficialGroupBadge(text) {
    // 立即尝试一次（若 DOM 已就绪）。
    const tryMount = () => ensureBadge(text);
    if (typeof document !== 'undefined' && document.readyState !== 'loading') {
      tryMount();
    } else if (typeof document !== 'undefined') {
      document.addEventListener('DOMContentLoaded', tryMount, { once: true });
    }

    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return { stop() {} };
    }

    // 监听 DOM 变更：单页应用切换视图/重渲染侧边栏后，若角标被移除则重新注入。
    const observer = new MutationObserver(() => {
      tryMount();
    });
    observer.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
    });

    return {
      stop() {
        try { observer.disconnect(); } catch (e) { /* noop */ }
      },
    };
  }

  // 全局挂载（classic script 场景）。
  if (typeof window !== 'undefined') {
    window.mountOfficialGroupBadge = mountOfficialGroupBadge;
    window.OFFICIAL_GROUP_ID = OFFICIAL_GROUP_ID;
  }

  // 兼容 CommonJS/打包器（避免 bundler 报错；浏览器 classic 下忽略）。
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = mountOfficialGroupBadge;
    module.exports.mountOfficialGroupBadge = mountOfficialGroupBadge;
    module.exports.OFFICIAL_GROUP_ID = OFFICIAL_GROUP_ID;
  }

  // 自动挂载：脚本在页面底部同步加载，DOM 已就绪，直接尝试。
  if (typeof document !== 'undefined') {
    mountOfficialGroupBadge();
  }
})();
