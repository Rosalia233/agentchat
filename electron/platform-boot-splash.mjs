// 桌面版启动前置页 + 窗口底色（2026-12-07 3.0 开屏）。
// 纯函数 + 同步读写，不依赖 electron，方便单测；main 进程负责把 nativeTheme / userData 路径喂进来。
// 视觉和网页开屏（platform-ui/index.html #app-boot-splash）同一套：墨黑 #161616 / 浅 #F8F8F8 + K2 几何 A + 精密仪器环（刻度环、虚线环、扫描弧、角标、十字网格）+ 1px 刻度指针，
// 这样「前置页 → 网页开屏」交接时不跳色、不换 Logo。
import fs from 'node:fs';

export const BOOT_COLORS = Object.freeze({ dark: '#161616', light: '#F8F8F8' });
const PIXEL_BOOT_MAP = Object.freeze({
  'winter-whale': { theme: 'light', bg: '#f5f6fc', accent: '#46569b' },
  'sakura-cat': { theme: 'light', bg: '#fdf6f9', accent: '#d9698f' },
  'matcha-study': { theme: 'light', bg: '#f3f8f5', accent: '#3f9b7d' },
  'night-whale': { theme: 'dark', bg: '#0d1422', accent: '#59a6ff' },
  'amber-cafe': { theme: 'dark', bg: '#141214', accent: '#e0803a' },
});
const K2_PATH = 'M32 11L52 52L45.5 52L40.04 40.8L23.96 40.8L18.5 52L12 52ZM32 24.33L38.38 37.4L25.62 37.4Z';

const isTheme = (value) => value === 'dark' || value === 'light';
function normalizeHexColor(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return '';
}
function cleanPixelId(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  if (!s || s === 'none') return '';
  return /^[a-z0-9-]{1,32}$/.test(s) ? s : '';
}
function normalizeThemeProfile(input) {
  if (typeof input === 'string') {
    return isTheme(input) ? { theme: input, bg: '', accent: '', pixel: '' } : null;
  }
  if (!input || typeof input !== 'object') return null;
  const pixel = cleanPixelId(input.pixel);
  const preset = pixel && PIXEL_BOOT_MAP[pixel] ? PIXEL_BOOT_MAP[pixel] : null;
  const theme = isTheme(input.theme) ? input.theme : (preset ? preset.theme : '');
  if (!isTheme(theme)) return null;
  const bg = normalizeHexColor(input.bg) || (preset && preset.theme === theme ? preset.bg : '');
  const accent = normalizeHexColor(input.accent) || (preset && preset.theme === theme ? preset.accent : '');
  return { theme, bg, accent, pixel };
}
// 内联进 <script> 的字符串：服务器地址是用户填的，转义 < 防止 </script> 截断
const inlineJson = (value) => JSON.stringify(String(value ?? '')).replace(/</g, '\\u003c');

/** 窗口初始底色：上次网页实际用的主题优先，没有就跟系统。 */
export function windowBackground(theme) {
  if (theme && typeof theme === 'object') {
    const profile = normalizeThemeProfile(theme);
    if (!profile) return BOOT_COLORS.light;
    return profile.bg || BOOT_COLORS[profile.theme];
  }
  return BOOT_COLORS[isTheme(theme) ? theme : 'light'];
}

/** 读上次网页实际用的完整主题配置（含底色/强调色/像素预设）；文件不存在或坏了返回 null，不抛。 */
export function readUiThemeProfile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeThemeProfile(parsed);
  } catch {
    return null;
  }
}

/** 读上次网页实际用的主题（dark / light）；文件不存在或坏了返回 null，不抛。 */
export function readUiTheme(file) {
  return readUiThemeProfile(file)?.theme || null;
}

/** 记下网页实际用的主题（支持 dark/light 字符串或 {theme,bg,accent,pixel}）；值不对就不写。返回是否写入。 */
export function writeUiTheme(file, theme) {
  const next = normalizeThemeProfile(theme);
  if (!next) return false;
  try {
    const prev = readUiThemeProfile(file);
    if (prev && prev.theme === next.theme && prev.bg === next.bg && prev.accent === next.accent && prev.pixel === next.pixel) {
      return false;
    }
    const payload = { v: 1, theme: next.theme };
    if (next.bg) payload.bg = next.bg;
    if (next.accent) payload.accent = next.accent;
    if (next.pixel) payload.pixel = next.pixel;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 启动前置页（data: URL 里的完整 HTML）。
 * @param {{text:string, withButtons:boolean, target:string, localPort:number|string, theme:'dark'|'light'|object, bg?:string, accent?:string, pixel?:string, retryUrl?:string}} options
 */
export function bootSplashHtml({ text, withButtons, target, localPort, theme, bg: bgOpt, accent: accentOpt, pixel: pixelOpt, retryUrl = '' }) {
  const profile = typeof theme === 'object' && theme
    ? normalizeThemeProfile({
        ...theme,
        ...(bgOpt !== undefined ? { bg: bgOpt } : {}),
        ...(accentOpt !== undefined ? { accent: accentOpt } : {}),
        ...(pixelOpt !== undefined ? { pixel: pixelOpt } : {}),
      })
    : normalizeThemeProfile({
        theme: isTheme(theme) ? theme : 'light',
        bg: bgOpt,
        accent: accentOpt,
        pixel: pixelOpt,
      });
  const dark = (profile?.theme || 'light') === 'dark';
  const bg = profile?.bg || windowBackground(dark ? 'dark' : 'light');
  const accent = profile?.accent || '';
  const ink = dark ? '#EDEDED' : '#141414';
  const mute = dark ? '#949494' : '#8A8A8A';
  const line = dark ? 'rgba(255,255,255,.1)' : 'rgba(0,0,0,.1)';
  const tick = dark ? 'rgba(255,255,255,.26)' : 'rgba(0,0,0,.24)';
  const scanColor = accent || 'currentColor';
  const nodeColor = accent || 'currentColor';
  const needleColor = accent || ink;
  // 和网页开屏 --bs-o-* 同一套透明度，前置页 → 网页开屏切换时环的深浅不跳
  const o = dark
    ? { grid: 0.06, ring: 0.22, major: 0.42, dash: 0.2, scan: accent ? 0.85 : 0.6, node: accent ? 0.85 : 0.6, corner: 0.48 }
    : { grid: 0.055, ring: 0.2, major: 0.38, dash: 0.2, scan: accent ? 0.85 : 0.55, node: accent ? 0.85 : 0.55, corner: 0.42 };
  const buttons = withButtons === true;
  const rawRetry = typeof retryUrl === 'string' ? retryUrl.trim() : '';
  const fallbackTarget = typeof target === 'string' && /^https?:\/\//i.test(target.trim())
    ? `${target.trim().replace(/\/+$/, '')}/app/`
    : '';
  const safeRetryUrl = rawRetry || fallbackTarget;
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:${bg};color:${ink};-webkit-font-smoothing:antialiased;
      font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;
      display:flex;align-items:center;justify-content:center;flex-direction:column}
    .bs-grid{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;opacity:${o.grid}}
    .bs-grid path{fill:none;stroke:currentColor;stroke-width:1}
    .bs-stage{position:relative;flex:none;width:min(280px,72vw,42vh);height:min(280px,72vw,42vh)}
    .bs-deco{position:absolute;inset:0;width:100%;height:100%;overflow:visible;fill:none;stroke:currentColor;stroke-width:1}
    .bs-ring{transform-box:view-box;transform-origin:50% 50%;will-change:transform}
    .bs-ticks{animation:spin 60s linear infinite}
    .bs-t1{stroke-width:5;stroke-opacity:${o.ring};stroke-dasharray:.09 .91;stroke-dashoffset:.045}
    .bs-t2{stroke-width:10;stroke-opacity:${o.major};stroke-dasharray:.015 .985;stroke-dashoffset:.0075}
    .bs-inner{animation:spin 40s linear infinite reverse}
    .bs-dash{stroke-opacity:${o.dash};stroke-dasharray:.4 .6}
    .bs-nodes{stroke:none;fill:${nodeColor};fill-opacity:${o.node}}
    .bs-sweep{animation:spin 2.4s linear infinite}
    .bs-scan{stroke:${scanColor};stroke-opacity:${o.scan}}
    .bs-corners{stroke-opacity:${o.corner}}
    .off .bs-ring{animation-play-state:paused}
    .off :is(.bs-sweep,.bs-nodes){opacity:.3}
    .bs-mark{position:absolute;left:50%;top:50%;margin:-28px 0 0 -28px;width:56px;height:56px;display:block}
    .scale{position:relative;width:145px;height:9px;margin-top:30px;
      background:repeating-linear-gradient(90deg,${tick} 0 1px,transparent 1px 12px) left bottom/100% 4px no-repeat,
        linear-gradient(${line},${line}) left bottom/100% 1px no-repeat}
    .scale i{position:absolute;left:0;bottom:0;width:1px;height:9px;background:${needleColor};animation:s 1.8s cubic-bezier(.65,0,.35,1) infinite alternate}
    .off .scale i{display:none}
    @keyframes s{to{transform:translateX(144px)}}
    @keyframes spin{to{transform:rotate(1turn)}}
    @media (prefers-reduced-motion:reduce){.scale i{animation:none;left:72px}.bs-ring{animation:none}}
    p{margin:16px 0 0;min-height:18px;font-size:12px;letter-spacing:.04em;color:${mute};text-align:center;max-width:420px}
    .btns{display:none;gap:10px;margin-top:18px}
    button{height:34px;padding:0 18px;border-radius:8px;border:1px solid ${line};background:transparent;color:${ink};font-family:inherit;font-size:13px;font-weight:500;line-height:32px;cursor:pointer}
    button.primary{background:${ink};border-color:${ink};color:${bg}}
    small{margin-top:12px;color:${mute};font-size:11.5px;max-width:420px;text-align:center}
    small:empty{display:none}
    .foot{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);width:min(520px,calc(100vw - 40px));display:grid;grid-template-columns:repeat(3,1fr);
      font:10px/1.5 ui-monospace,"Cascadia Mono",Consolas,monospace;letter-spacing:.14em;white-space:nowrap;font-variant-numeric:tabular-nums;color:${mute};opacity:.75}
    .foot>:nth-child(2){text-align:center}
    .foot>:last-child{text-align:right}
  </style></head><body class="${buttons ? 'off' : ''}">
    <svg class="bs-grid" aria-hidden="true"><defs><pattern id="gp" width="48" height="48" x="50%" y="50%" patternUnits="userSpaceOnUse" patternTransform="translate(-24 -24)"><path d="M24.5 20v9M20 24.5h9"/></pattern><radialGradient id="gg"><stop offset=".3" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient><mask id="gm"><rect width="100%" height="100%" fill="url(#gg)"/></mask></defs><rect width="100%" height="100%" fill="url(#gp)" mask="url(#gm)"/></svg>
    <div class="bs-stage">
      <svg class="bs-deco" viewBox="0 0 280 280" aria-hidden="true"><defs><rect id="nd" x="138.5" y="42.5" width="3" height="3"/></defs>
        <g class="bs-ring bs-ticks"><circle class="bs-t1" cx="140" cy="140" r="128" pathLength="72"/><circle class="bs-t2" cx="140" cy="140" r="128" pathLength="12"/></g>
        <g class="bs-ring bs-inner"><circle class="bs-dash" cx="140" cy="140" r="96" pathLength="90"/><g class="bs-nodes"><use href="#nd"/><use href="#nd" transform="rotate(120 140 140)"/><use href="#nd" transform="rotate(240 140 140)"/></g></g>
        <g class="bs-ring bs-sweep"><path class="bs-scan" d="M140 28A112 112 0 0 1 237 84"/></g>
        <path class="bs-corners" d="M96 106V96h10M174 96h10v10M184 174v10h-10M106 184H96v-10"/></svg>
      <svg class="bs-mark" viewBox="0 0 64 64" aria-hidden="true"><path d="${K2_PATH}" fill="${ink}" fill-rule="evenodd"/></svg>
    </div>
    <div class="scale" aria-hidden="true"><i></i></div>
    <p id="msg" role="status"></p>
    <div class="btns" id="btns">
      <button class="primary" onclick="retry()">重试</button>
      <button onclick="local()">先用本机</button>
    </div>
    <small id="hint"></small>
    <div class="foot" aria-hidden="true"><span>AGENT CHAT · 3.0</span><span id="clock">T+00.00s</span><span>K2 / BOOT</span></div>
    <script>
      window.retry = () => {
        try {
          if (window.AgentChatDesktop && typeof window.AgentChatDesktop.retryLoad === 'function') {
            window.AgentChatDesktop.retryLoad();
            return;
          }
        } catch {}
        const retryTarget = ${inlineJson(safeRetryUrl)};
        if (retryTarget) {
          location.href = retryTarget;
          return;
        }
        location.reload();
      };
      window.local = () => { location.href = 'http://127.0.0.1:' + ${inlineJson(localPort)} + '/app?remote-failed=1'; };
      document.getElementById('msg').textContent = ${inlineJson(text)};
      if (${buttons}) {
        document.getElementById('btns').style.display = 'flex';
        document.getElementById('hint').textContent = '连的是 ' + ${inlineJson(target)};
      }
      // 底栏读数 = 本页真实经过的时间；减弱动效下不刷新
      if (!matchMedia('(prefers-reduced-motion:reduce)').matches) {
        const clock = document.getElementById('clock');
        const tickClock = () => { clock.textContent = 'T+' + (performance.now() / 1e3).toFixed(2).padStart(5, '0') + 's'; requestAnimationFrame(tickClock); };
        tickClock();
      }
    </script>
  </body></html>`;
}
