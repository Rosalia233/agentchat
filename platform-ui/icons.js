/*!
 * AgentChat 共享图标模块 · platform-ui/icons.js · v1.1.0（Phase 2-0；v1.1 补协作室 Emoji 替换用图标）
 * ------------------------------------------------------------------
 * 规范：设计方案-Phase0.md v3 §1.6（R-I1 ~ R-I7）
 *   - 统一 viewBox 0 0 24 24，图形落在 2–22 安全区（细长形状 1.5–22.5）
 *   - stroke-width 1.65；渲染尺寸 <= 16px 时自动切到 1.75
 *   - stroke-linecap / stroke-linejoin 一律 round；颜色只用 currentColor
 *   - 导航图标带 .i-fill 填充层：未选 0 => 选中 .14 柔光内填
 *   - 状态点 dot() 是纯 CSS 6px 圆点，running 带呼吸环
 * 零依赖、零网络请求；普通 <script> 加载，挂到 window.AgentChatIcons。
 * 请排在 app.min.js / collab-studio.js 之前加载。
 *
 * 路径来源：大部分图标改编自 Lucide（https://lucide.dev），
 * 已按本规范重调；spark / prism / store / logo 为 AgentChat 自绘。
 *
 * Lucide 许可（ISC License）：
 *   Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022
 *   as part of Feather (MIT). All other copyright (c) for Lucide are held
 *   by Lucide Contributors 2022.
 *
 *   Permission to use, copy, modify, and/or distribute this software for any
 *   purpose with or without fee is hereby granted, provided that the above
 *   copyright notice and this permission notice appear in all copies.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
 *   WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
 *   MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
 *   ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
 *   WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
 *   ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
 *   OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
 */
(function (root) {
  'use strict';

  var VERSION = '1.1.0';
  var STROKE = 1.65;        // 默认描边
  var STROKE_SMALL = 1.75;  // <= 16px
  var DEFAULT_SIZE = 20;

  /* ---------- 路径小工具（只在本文件内部用） ---------- */
  function P(d) { return '<path d="' + d + '"/>'; }
  function C(cx, cy, r) { return '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '"/>'; }
  function R(x, y, w, h, rx) { return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + rx + '"/>'; }

  var HEART = 'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z';
  var BUBBLE = 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z';
  var GEAR = 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z';
  var BRAIN_L = 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z';
  var BRAIN_R = 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z';
  var FISH_BODY = 'M6.5 12c.94-3.46 4.94-6 8.5-6 3.56 0 6.06 2.54 7 6-.94 3.47-3.44 6-7 6s-7.56-2.53-8.5-6Z';
  var AWNING = 'M3 9.5h18V10a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0Z';
  var SPARK = 'M12 3Q13.2 10.8 21 12 13.2 13.2 12 21 10.8 13.2 3 12 10.8 10.8 12 3Z';
  var PRISM_FACE = 'M12 2.75 3 18.25 12 21.25Z';
  var PLAY = 'M6 5.2v13.6a1 1 0 0 0 1.53.85l10.9-6.8a1 1 0 0 0 0-1.7L7.53 4.35A1 1 0 0 0 6 5.2Z';  // 包围盒中心 x≈12.5（光学右偏 0.5）

  /*
   * ICONS[name] = [描边层, 填充层?]
   * 有填充层的图标支持双态（active）与实心（solid）。
   */
  var ICONS = {
    /* —— 沟通导航（双态） —— */
    'message-circle': [P(BUBBLE), P(BUBBLE)],
    'user': [P('M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2') + C(12, 7, 4), C(12, 7, 4) + P('M5 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2Z')],
    'users': [P('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2') + C(9, 7, 4) + P('M22 21v-2a4 4 0 0 0-3-3.87') + P('M16 3.13a4 4 0 0 1 0 7.75'),
      C(9, 7, 4) + P('M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2Z')],
    'heart-pulse': [P(HEART) + P('M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27'), P(HEART)],

    /* —— 工作区导航（双态） —— */
    'workflow': [R(3, 3, 8, 8, 2) + P('M7 11v4a2 2 0 0 0 2 2h4') + R(13, 13, 8, 8, 2), R(3, 3, 8, 8, 2) + R(13, 13, 8, 8, 2)],
    'cpu': [R(4, 4, 16, 16, 2) + R(9, 9, 6, 6, 1) + P('M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2'), R(4, 4, 16, 16, 2)],
    'prism': [P('M12 2.75 3 18.25 12 21.25 21 18.25Z') + P('M12 2.75v18.5'), P(PRISM_FACE)],
    'brain': [P(BRAIN_L) + P(BRAIN_R) + P('M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4') + P('M17.6 6.5a3 3 0 0 0 .4-1.38') + P('M6 5.12a3 3 0 0 0 .4 1.38') + P('M3.48 10.9a4 4 0 0 1 .58-.4') + P('M19.94 10.5a4 4 0 0 1 .58.4') + P('M6 18a4 4 0 0 1-1.97-.52') + P('M19.97 17.48A4 4 0 0 1 18 18'),
      P(BRAIN_L) + P(BRAIN_R)],
    'store': [P('M3 9.5 4.6 4.2A1.7 1.7 0 0 1 6.2 3h11.6a1.7 1.7 0 0 1 1.6 1.2L21 9.5') + P(AWNING) + P('M4 12.24V19a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6.76') + P('M10 21v-4a2 2 0 0 1 4 0v4'), P(AWNING)],
    'bookmark': [P('m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z'), P('m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2Z')],
    'fish': [P(FISH_BODY) + P('M18 12v.5') + P('M16 17.93a9.77 9.77 0 0 1 0-11.86') + P('M7 10.67C7 8 5.58 5.97 2.73 5.5c-1 1.5-1 5 .23 6.5-1.24 1.5-1.24 5-.23 6.5C5.58 18.03 7 16 7 13.33'), P(FISH_BODY)],
    'layout-grid': [R(3, 3, 7, 7, 1.5) + R(14, 3, 7, 7, 1.5) + R(14, 14, 7, 7, 1.5) + R(3, 14, 7, 7, 1.5), R(3, 3, 7, 7, 1.5) + R(14, 3, 7, 7, 1.5) + R(14, 14, 7, 7, 1.5) + R(3, 14, 7, 7, 1.5)],

    /* —— 系统 —— */
    'inbox': [P('M22 12h-6l-2 3h-4l-2-3H2') + P('M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z'),
      P('M2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6h-6l-2 3h-4l-2-3Z')],
    'help-circle': [C(12, 12, 10) + P('M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3') + P('M12 17h.01'), C(12, 12, 10)],
    'settings': [P(GEAR) + C(12, 12, 3), P(GEAR)],
    'log-out': [P('M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4') + P('m16 17 5-5-5-5') + P('M21 12H9')],
    'log-in': [P('M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4') + P('m10 17 5-5-5-5') + P('M15 12H3')],
    'compass': [C(12, 12, 10) + P('m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36Z'), P('m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36Z')],
    'clipboard-list': [R(8, 2, 8, 4, 1) + P('M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2') + P('M12 11h4') + P('M12 16h4') + P('M8 11h.01') + P('M8 16h.01')],
    'gift': [R(3, 8, 18, 4, 1) + P('M12 8v13') + P('M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7') + P('M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5')],
    'megaphone': [P('m3 11 18-5v12L3 14v-3Z') + P('M11.6 16.8a3 3 0 1 1-5.8-1.6')],
    'user-plus': [P('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2') + C(9, 7, 4) + P('M19 8v6') + P('M22 11h-6')],
    'user-circle': [C(12, 12, 10) + C(12, 10, 3) + P('M7 20.66V19a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v1.66')],
    'message-plus': [P(BUBBLE) + P('M8 12h8') + P('M12 8v8')],
    'repeat': [P('m17 2 4 4-4 4') + P('M3 11v-1a4 4 0 0 1 4-4h14') + P('m7 22-4-4 4-4') + P('M21 13v1a4 4 0 0 1-4 4H3')],
    'bell': [P('M10.27 21a2 2 0 0 0 3.46 0') + P('M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33')],
    'bell-off': [P('M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5') + P('M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7') + P('M10.3 21a1.94 1.94 0 0 0 3.4 0') + P('m2 2 20 20')],
    'info': [C(12, 12, 10) + P('M12 16v-4') + P('M12 8h.01')],
    'palette': [C(13.5, 6.5, 0.5) + C(17.5, 10.5, 0.5) + C(8.5, 7.5, 0.5) + C(6.5, 12.5, 0.5) + P('M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2Z')],
    'monitor': [R(2, 3, 20, 14, 2) + P('M8 21h8') + P('M12 17v4')],
    'smartphone': [R(5, 2, 14, 20, 2) + P('M12 18h.01')],
    'lock': [R(3, 11, 18, 11, 2) + P('M7 11V7a5 5 0 0 1 10 0v4')],
    'clock': [C(12, 12, 10) + P('M12 6v6l4 2')],

    /* —— 通用动作 —— */
    'search': [C(11, 11, 8) + P('m21 21-4.3-4.3')],
    'plus': [P('M5 12h14') + P('M12 5v14')],
    'minus': [P('M5 12h14')],
    'more-horizontal': [C(12, 12, 1) + C(19, 12, 1) + C(5, 12, 1)],
    'chevron-down': [P('m6 9 6 6 6-6')],
    'chevron-up': [P('m18 15-6-6-6 6')],
    'chevron-right': [P('m9 18 6-6-6-6')],
    'chevron-left': [P('m15 18-6-6 6-6')],
    'arrow-up': [P('m5 12 7-7 7 7') + P('M12 19V5')],
    'arrow-down': [P('M12 5v14') + P('m19 12-7 7-7-7')],
    'arrow-left': [P('m12 19-7-7 7-7') + P('M19 12H5')],
    'arrow-right': [P('M5 12h14') + P('m12 5 7 7-7 7')],
    'x': [P('M18 6 6 18') + P('m6 6 12 12')],
    'check': [P('M20 6 9 17l-5-5')],
    'copy': [R(8, 8, 14, 14, 2) + P('M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2')],
    'download': [P('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4') + P('m7 10 5 5 5-5') + P('M12 15V3')],
    'upload': [P('M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4') + P('m17 8-5-5-5 5') + P('M12 3v12')],
    'pin': [P('M12 17v5') + P('M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z')],
    'edit': [P('M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5Z') + P('m15 5 4 4')],
    'trash': [P('M3 6h18') + P('M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6') + P('M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2') + P('M10 11v6') + P('M14 11v6')],
    'refresh': [P('M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8') + P('M21 3v5h-5') + P('M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16') + P('M8 16H3v5')],
    'external-link': [P('M15 3h6v6') + P('M10 14 21 3') + P('M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6')],
    'filter': [P('M22 3H2l8 9.46V19l4 2v-8.54Z')],
    'send': [P('M14.54 21.69a.5.5 0 0 0 .94-.03l6.5-19a.5.5 0 0 0-.64-.64l-19 6.5a.5.5 0 0 0-.03.94l7.93 3.18a2 2 0 0 1 1.11 1.11Z') + P('m21.85 2.15-10.94 10.94')],
    'paperclip': [P('m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48')],
    'image': [R(3, 3, 18, 18, 2) + C(9, 9, 2) + P('m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21')],
    'smile': [C(12, 12, 10) + P('M8 14s1.5 2 4 2 4-2 4-2') + P('M9 9h.01') + P('M15 9h.01')],
    'mic': [P('M12 19v3') + P('M19 10v2a7 7 0 0 1-14 0v-2') + R(9, 2, 6, 13, 3)],
    'at-sign': [C(12, 12, 4) + P('M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8')],
    'hash': [P('M4 9h16') + P('M4 15h16') + P('M10 3 8 21') + P('M16 3l-2 18')],
    'panel-right': [R(3, 3, 18, 18, 2) + P('M15 3v18')],
    'sun': [C(12, 12, 4) + P('M12 2v2') + P('M12 20v2') + P('m4.93 4.93 1.41 1.41') + P('m17.66 17.66 1.41 1.41') + P('M2 12h2') + P('M20 12h2') + P('m6.34 17.66-1.41 1.41') + P('m19.07 4.93-1.41 1.41')],
    'moon': [P('M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z')],
    'star': [P('M12 2.5l2.94 5.96 6.56.95-4.75 4.63 1.12 6.53L12 17.5l-5.87 3.07 1.12-6.53L2.5 9.41l6.56-.95Z')],
    'zap': [P('M13 2 3 14h9l-1 8 10-12h-9l1-8Z')],
    'shuffle': [P('m18 14 4 4-4 4') + P('m18 2 4 4-4 4') + P('M2 18h1.97a4 4 0 0 0 3.3-1.7l5.45-8.6a4 4 0 0 1 3.3-1.7H22') + P('M2 6h1.97a4 4 0 0 1 3.6 2.2') + P('M22 18h-6.04a4 4 0 0 1-3.3-1.8l-.36-.45')],
    'x-circle': [C(12, 12, 10) + P('m15 9-6 6') + P('m9 9 6 6')],

    /* —— 协作室 / 代码 —— */
    'git-branch': [P('M6 3v12') + C(18, 6, 3) + C(6, 18, 3) + P('M18 9a9 9 0 0 1-9 9')],
    'git-merge': [C(18, 18, 3) + C(6, 6, 3) + P('M6 21V9a9 9 0 0 0 9 9')],
    'git-commit': [C(12, 12, 3) + P('M3 12h6') + P('M15 12h6')],
    'git-pull-request': [C(18, 18, 3) + C(6, 6, 3) + P('M13 6h3a2 2 0 0 1 2 2v7') + P('M6 9v12')],
    'play': [P(PLAY), P(PLAY)],
    'pause': [R(14, 4, 4, 16, 1) + R(6, 4, 4, 16, 1)],
    'stop': [R(5, 5, 14, 14, 2)],
    'package': [P('M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73Z') + P('M12 22V12') + P('m3.3 7 7.7 4.73a2 2 0 0 0 2 0L20.7 7') + P('m7.5 4.27 9 5.15')],
    'folder': [P('M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z')],
    'file-code': [P('M10 12.5 8 15l2 2.5') + P('m14 12.5 2 2.5-2 2.5') + P('M14 2v4a2 2 0 0 0 2 2h4') + P('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z')],
    'code': [P('m16 18 6-6-6-6') + P('m8 6-6 6 6 6')],
    'terminal': [P('m4 17 6-6-6-6') + P('M12 19h8')],
    'check-circle': [C(12, 12, 10) + P('m9 12 2 2 4-4'), C(12, 12, 10)],
    'alert-triangle': [P('m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3') + P('M12 9v4') + P('M12 17h.01')],

    /* —— v1.1（12-06）：替换协作室 / 模型回复里的 Emoji 用 —— */
    'shield': [P('M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1Z')],
    'book-open': [P('M12 7v14') + P('M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3Z')],
    'wrench': [P('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z')],
    'unlock': [R(3, 11, 18, 11, 2) + P('M7 11V7a5 5 0 0 1 9.9-1')],
    'key': [P('M2.59 17.41A2 2 0 0 0 2 18.83V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.17a2 2 0 0 0 1.41-.59l.82-.81a6.5 6.5 0 1 0-4-4Z') + C(16.5, 7.5, 0.5)],
    'target': [C(12, 12, 10) + C(12, 12, 6) + C(12, 12, 2)],
    'save': [P('M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z') + P('M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7') + P('M7 3v4a1 1 0 0 0 1 1h7')],
    'ban': [C(12, 12, 10) + P('m4.9 4.9 14.2 14.2')],
    'globe': [C(12, 12, 10) + P('M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20') + P('M2 12h20')],
    'file': [P('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z') + P('M14 2v4a2 2 0 0 0 2 2h4')],
    'file-text': [P('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z') + P('M14 2v4a2 2 0 0 0 2 2h4') + P('M10 9H8') + P('M16 13H8') + P('M16 17H8')],
    'cloud': [P('M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z')],
    'lightbulb': [P('M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5') + P('M9 18h6') + P('M10 22h4')],
    'eye': [P('M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0') + C(12, 12, 3)],
    'coins': [C(8, 8, 6) + P('M18.09 10.37A6 6 0 1 1 10.34 18') + P('M7 6h1v4') + P('m16.71 13.88.7.71-2.82 2.82')],
    'bar-chart': [P('M3 3v16a2 2 0 0 0 2 2h16') + P('M18 17V9') + P('M13 17V5') + P('M8 17v-3')],
    'trending-up': [P('M22 7 13.5 15.5 8.5 10.5 2 17') + P('M16 7h6v6')],
    'bug': [P('m8 2 1.88 1.88') + P('M14.12 3.88 16 2') + P('M9 7.13v-1a3 3 0 1 1 6 0v1') + P('M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6') + P('M12 20v-9') + P('M6.53 9C4.6 8.8 3 7.1 3 5') + P('M6 13H2') + P('M3 21c0-2.1 1.7-3.9 3.8-4') + P('M20.97 5c0 2.1-1.6 3.8-3.5 4') + P('M22 13h-4') + P('M17.2 17c2.1.1 3.8 1.9 3.8 4')],
    'link': [P('M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71') + P('M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71')],
    'hourglass': [P('M5 22h14') + P('M5 2h14') + P('M17 22v-4.17a2 2 0 0 0-.59-1.42L12 12l-4.41 4.41A2 2 0 0 0 7 17.83V22') + P('M7 2v4.17a2 2 0 0 0 .59 1.42L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2')],
    'undo': [P('M9 14 4 9l5-5') + P('M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11')],
    'layers': [P('M12 2.5 21.5 7.5 12 12.5 2.5 7.5Z') + P('m2.5 12 9.5 5 9.5-5') + P('m2.5 16.5 9.5 5 9.5-5')],
    'flag': [P('M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.33 2q2 0 3.07-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.53')],
    'calendar': [R(3, 4, 18, 18, 2) + P('M16 2v4') + P('M8 2v4') + P('M3 10h18')],
    /* 实验台语义（自绘）：烧瓶 = 测试/评测，原子 = 模型/推理 */
    'flask': [P('M9 2.5h6') + P('M10 2.5v6.2L4.6 18.4A2 2 0 0 0 6.35 21.5h11.3a2 2 0 0 0 1.75-3.1L14 8.7V2.5') + P('M7.2 15h9.6')],
    'atom': [C(12, 12, 1) + P('M20.2 20.2c2.04-2.03.02-7.36-4.5-11.9-4.54-4.52-9.87-6.54-11.9-4.5-2.04 2.03-.02 7.36 4.5 11.9 4.54 4.52 9.87 6.54 11.9 4.5Z') + P('M15.7 15.7c4.52-4.54 6.54-9.87 4.5-11.9-2.03-2.04-7.36-.02-11.9 4.5-4.52 4.54-6.54 9.87-4.5 11.9 2.03 2.04 7.36.02 11.9-4.5Z')],

    /* —— AI 专用（自绘几何） —— */
    'spark': [P(SPARK), P(SPARK)],
    'logo': [P(BUBBLE) + P('M12 8q.4 3.6 4 4-3.6.4-4 4-.4-3.6-4-4 3.6-.4 4-4Z'), P('M12 8q.4 3.6 4 4-3.6.4-4 4-.4-3.6-4-4 3.6-.4 4-4Z')]
  };

  /* 现有 Emoji / 粗糙字符 => 图标（R-I7）。用转义写，源码里不出现 Emoji 本体。 */
  var EMOJI = {
    '\u{1F500}': 'git-merge',      // 合并（切换语义时改用 shuffle）
    '\u{1F680}': 'play',           // 启动 / 运行；发布语义改用 upload
    '\u{1F4CC}': 'pin',
    '\u{1F33F}': 'git-branch',
    '\u{2705}': 'check-circle',
    '\u{2B07}\u{FE0F}': 'download', '\u{2B07}': 'download',
    '\u{2B06}\u{FE0F}': 'upload', '\u{2B06}': 'upload',
    '\u{2699}\u{FE0F}': 'settings', '\u{2699}': 'settings',
    '\u{1F4E6}': 'package',
    '\u{1F4E5}': 'inbox',
    '\u{1F4C1}': 'folder', '\u{1F4C2}': 'folder',
    '\u{2728}': 'spark',             // 只在 AI 语义下用
    '\u{1F504}': 'refresh',
    '\u{1F4CB}': 'clipboard-list',
    '\u{1F517}': 'link',
    '\u{1F4BB}': 'code',
    '\u{1F916}': 'prism',
    '\u{1F9E0}': 'brain',
    '\u{1F4AC}': 'message-circle',
    '\u{1F465}': 'users',
    '\u{1F514}': 'bell',
    '\u{1F512}': 'lock',
    '\u{1F50D}': 'search',
    '\u{26A0}\u{FE0F}': 'alert-triangle', '\u{26A0}': 'alert-triangle',
    '\u{274C}': 'x-circle',
    '\u{23F8}\u{FE0F}': 'pause',
    '\u{23F9}\u{FE0F}': 'stop',
    /* 粗糙字符黑名单（R-I1） */
    '\u{25BE}': 'chevron-down', '\u{25B4}': 'chevron-up', '\u{25B8}': 'chevron-right', '\u{25C2}': 'chevron-left',
    '\u{2713}': 'check', '\u{2714}': 'check', '\u{2715}': 'x', '\u{2716}': 'x', '\u{D7}': 'x',
    '\u{2726}': 'spark', '\u{2727}': 'spark', '\u{2605}': 'star', '\u{2606}': 'star',
    '\u{22EF}': 'more-horizontal', '\u{270F}': 'edit', '\u{2665}': 'gift',
    '\u{21BB}': 'refresh', '\u{2192}': 'arrow-right', '\u{2190}': 'arrow-left', '\u{2191}': 'arrow-up', '\u{2193}': 'arrow-down',
    '\u{FF0B}': 'plus', '\u{FF1F}': 'help-circle',
    /* v1.1（12-06）：协作室界面 + 模型回复里常见的 Emoji（统计自 collab-studio.js 与真实回复） */
    '\u{26A1}': 'zap', '\u{1F525}': 'zap',
    '\u{1F6E1}': 'shield', '\u{1F6E1}\u{FE0F}': 'shield',
    '\u{1F4DD}': 'edit',
    '\u{1F9EA}': 'flask', '\u{1F52C}': 'flask', '\u{2697}': 'flask', '\u{2697}\u{FE0F}': 'flask', '\u{269B}': 'atom', '\u{269B}\u{FE0F}': 'atom',
    '\u{23F3}': 'hourglass', '\u{231B}': 'hourglass',
    '\u{21A9}': 'undo', '\u{21A9}\u{FE0F}': 'undo', '\u{23EA}': 'undo',
    '\u{1F527}': 'wrench', '\u{1F6E0}': 'wrench', '\u{1F6E0}\u{FE0F}': 'wrench', '\u{1F528}': 'wrench',
    '\u{1F4D6}': 'book-open', '\u{1F4D5}': 'book-open', '\u{1F4DA}': 'book-open', '\u{1F4D8}': 'book-open',
    '\u{1F513}': 'unlock', '\u{1F510}': 'lock', '\u{1F511}': 'key', '\u{1F5DD}': 'key',
    '\u{1F91D}': 'users', '\u{1F464}': 'user', '\u{1F44B}': 'message-circle', '\u{1F5E8}': 'message-circle',
    '\u{1F9E9}': 'layers', '\u{1F9F1}': 'package', '\u{1F3D7}': 'package',
    '\u{23F1}': 'clock', '\u{23F1}\u{FE0F}': 'clock', '\u{23F0}': 'clock', '\u{231A}': 'clock',
    '\u{1F3AF}': 'target', '\u{1F4BE}': 'save',
    '\u{1F5A5}': 'monitor', '\u{1F5A5}\u{FE0F}': 'monitor', '\u{1F4F1}': 'smartphone', '\u{1F4DF}': 'terminal',
    '\u{1F5D1}': 'trash', '\u{1F5D1}\u{FE0F}': 'trash',
    '\u{1F6AB}': 'ban', '\u{26D4}': 'ban', '\u{1F6D1}': 'stop',
    '\u{1F310}': 'globe', '\u{1F4C4}': 'file', '\u{1F4C3}': 'file-text', '\u{1F4DC}': 'file-text', '\u{1F4D1}': 'file-text', '\u{1F5C2}': 'folder', '\u{1F5C2}\u{FE0F}': 'folder',
    '\u{2601}': 'cloud', '\u{2601}\u{FE0F}': 'cloud',
    '\u{1F4A1}': 'lightbulb', '\u{1F441}': 'eye', '\u{1F441}\u{FE0F}': 'eye', '\u{1F440}': 'eye',
    '\u{25B6}': 'play', '\u{25B6}\u{FE0F}': 'play', '\u{23F8}': 'pause', '\u{23F9}': 'stop',
    '\u{1FA99}': 'coins', '\u{1F4B0}': 'coins',
    '\u{1F4CE}': 'paperclip', '\u{1F195}': 'plus', '\u{2795}': 'plus',
    '\u{1F4CA}': 'bar-chart', '\u{1F4C8}': 'trending-up',
    '\u{1F4E4}': 'upload', '\u{1F33F}\u{FE0F}': 'git-branch',
    '\u{1F389}': 'spark', '\u{1F38A}': 'spark', '\u{2B50}': 'star', '\u{1F31F}': 'star',
    '\u{2139}': 'info', '\u{2139}\u{FE0F}': 'info', '\u{1F9ED}': 'compass',
    '\u{1F41B}': 'bug', '\u{1F50E}': 'search', '\u{1F5BC}': 'image', '\u{1F5BC}\u{FE0F}': 'image',
    '\u{1F4A5}': 'alert-triangle', '\u{2757}': 'alert-triangle', '\u{203C}\u{FE0F}': 'alert-triangle',
    '\u{1F4A4}': 'moon', '\u{1F305}': 'sun', '\u{2600}': 'sun', '\u{2600}\u{FE0F}': 'sun',
    '\u{1F517}\u{FE0F}': 'link', '\u{2753}': 'help-circle', '\u{2754}': 'help-circle',
    '\u{2611}': 'check-circle', '\u{2611}\u{FE0F}': 'check-circle', '\u{2714}\u{FE0F}': 'check', '\u{1F44D}': 'check',
    '\u{274E}': 'x-circle', '\u{2716}\u{FE0F}': 'x', '\u{1F44E}': 'x',
    '\u{1F3C1}': 'flag', '\u{1F6A9}': 'flag', '\u{1F4CD}': 'pin',
    '\u{1F4C5}': 'calendar', '\u{1F4C6}': 'calendar',
    '\u{1F4E3}': 'megaphone', '\u{1F4E2}': 'megaphone', '\u{1F381}': 'gift',
    '\u{1F3F7}': 'hash', '\u{1F3F7}\u{FE0F}': 'hash', '\u{1F516}': 'bookmark'
  };

  var STATUS = { online: '在线', busy: '忙碌', offline: '离线', error: '出错', running: '运行中' };

  var CSS = [
    '.ac-ico{display:inline-block;flex:none;vertical-align:middle}',
    '.ac-ico .i-fill{transition:fill-opacity var(--dur,160ms) ease}',
    '.ac-ico.is-active .i-fill,.is-active>.ac-ico .i-fill,[aria-current="page"]>.ac-ico .i-fill,[aria-selected="true"]>.ac-ico[data-nav] .i-fill{fill-opacity:.14}',
    '.ac-ico.is-solid .i-fill{fill-opacity:1}',
    '.ac-ico[data-icon-missing]{visibility:hidden}',
    '.ac-dot{position:relative;display:inline-block;flex:none;width:6px;height:6px;border-radius:50%;background:currentColor;color:var(--ink-tertiary,#8A8A93);vertical-align:middle}',
    '.ac-dot[data-status="online"],.ac-dot[data-status="running"]{color:var(--success,#16A34A)}',
    '.ac-dot[data-status="busy"]{color:var(--warning,#D97706)}',
    '.ac-dot[data-status="error"]{color:var(--danger,#DC2626)}',
    '.ac-dot[data-status="running"]::after{content:"";position:absolute;inset:0;border-radius:inherit;background:currentColor;animation:ac-breathe 1.6s ease-out infinite}',
    '.ac-dot.is-ring{box-shadow:0 0 0 2px var(--ac-dot-ring,var(--bg-list,#fff))}',
    '@keyframes ac-breathe{0%{transform:scale(1);opacity:.5}100%{transform:scale(2.34);opacity:0}}',
    '@media (prefers-reduced-motion:reduce){.ac-dot[data-status="running"]::after{animation:none;opacity:0}.ac-ico .i-fill{transition:none}}'
  ].join('\n');

  var hasOwn = Object.prototype.hasOwnProperty;
  var warned = {};

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function has(name) { return typeof name === 'string' && hasOwn.call(ICONS, name); }
  function names() { return Object.keys(ICONS).sort(); }
  function warnOnce(key, msg) {
    if (warned[key]) return;
    warned[key] = true;
    var con = typeof console !== 'undefined' ? console : root.console;
    if (con && con.warn) con.warn('[AgentChatIcons] ' + msg);
  }

  /** svg(name, { size=20, label, cls, active, solid }) => SVG 字符串 */
  function svg(name, opts) {
    opts = opts || {};
    var size = Number(opts.size);
    if (!(size > 0) || !isFinite(size)) size = DEFAULT_SIZE;
    var known = has(name);
    if (!known) warnOnce('n:' + name, '未知图标 "' + name + '"，已输出同尺寸空占位');
    var def = known ? ICONS[name] : null;
    var fillable = !!(def && def[1]);
    var cls = 'ac-ico' + (fillable && opts.active ? ' is-active' : '') + (fillable && opts.solid ? ' is-solid' : '') + (opts.cls ? ' ' + esc(opts.cls) : '');
    var a11y = opts.label ? ' role="img" aria-label="' + esc(opts.label) + '"' : ' aria-hidden="true" focusable="false"';
    var head = '<svg class="' + cls + '" xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (size <= 16 ? STROKE_SMALL : STROKE) +
      '" stroke-linecap="round" stroke-linejoin="round"' + a11y;
    if (!known) return head + ' data-icon-missing="' + esc(name) + '"></svg>';
    var fill = fillable
      ? '<g class="i-fill" fill="currentColor" fill-opacity="' + (opts.solid ? '1' : opts.active ? '.14' : '0') + '" stroke="none">' + def[1] + '</g>'
      : '';
    return head + ' data-icon="' + name + '"' + (fillable ? ' data-nav=""' : '') + '>' + fill + def[0] + '</svg>';
  }

  /** el(name, opts) => SVGElement（无 DOM 环境返回 null） */
  function el(name, opts) {
    if (typeof document === 'undefined' || !document.createElement) {
      warnOnce('nodom', 'el() 需要 DOM 环境');
      return null;
    }
    ensureStyle();
    var t = document.createElement('template');
    t.innerHTML = svg(name, opts);
    return t.content.firstElementChild;
  }

  /** dot(status, { label, cls }) => 6px 状态点字符串；label:'' 表示纯装饰（旁边已有短词） */
  function dot(status, opts) {
    opts = opts || {};
    if (!hasOwn.call(STATUS, status)) {
      warnOnce('s:' + status, '未知状态 "' + status + '"，按 offline 处理');
      status = 'offline';
    }
    var label = opts.label === undefined ? STATUS[status] : opts.label;
    var a11y = label ? ' role="img" aria-label="' + esc(label) + '"' : ' aria-hidden="true"';
    return '<span class="ac-dot' + (opts.cls ? ' ' + esc(opts.cls) : '') + '" data-status="' + status + '"' + a11y + '></span>';
  }

  function ensureStyle() {
    if (typeof document === 'undefined' || !document.createElement) return;
    if (document.getElementById('ac-icons-style')) return;
    var s = document.createElement('style');
    s.id = 'ac-icons-style';
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  var api = {
    version: VERSION,
    svg: svg,
    el: el,
    dot: dot,
    names: names,
    has: has,
    emoji: Object.freeze(EMOJI),
    statuses: Object.freeze(Object.keys(STATUS)),
    css: CSS
  };
  Object.freeze(api);

  ensureStyle();
  root.AgentChatIcons = api;
  if (typeof module === 'object' && module && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
