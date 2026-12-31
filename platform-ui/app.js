const $ = (id) => document.getElementById(id);

const state = {
  token: localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '',
  // 2026-11-11：转发表支持搜索和多频道群组展开
  forwardQuery: '',
  forwardExpanded: '',
  ws: null,
  target: { kind: 'none', id: '', channelId: '' },
  // 用户当前是不是贴着聊天底部。由滚动事件维护，重绘时用来决定要不要跟新消息。
  userNearBottom: true,
  // 群内在线成员（group-presence-list 下发，成员面板绿点用）
  groupOnlineFriends: new Set(),
  // 置顶会话（好友/Bot/群）：存 chatKey，列表排序时排最前面
  pinnedChats: (() => {
    try { return new Set(JSON.parse(localStorage.getItem('agent-chat-pinned-chats') || '[]')); } catch { return new Set(); }
  })(),
  // 通过好友申请批下来的 Bot
  approvedBots: [],
  agents: [],
  groups: [],
  friends: [],
  friendRequests: [],
  outgoingRequests: [],
  stickers: [],
  builtinStickers: [],
  stickerTab: 'mine',
  myId: '',
  // 2026-11-12：Bot 备注（我这边怎么叫它）
  botRemarks: {},
  // 2026-11-11：是不是管理员（服务端 account.admin 或固定站长 ID）
  admin: false,
  myPublicId: '',
  myQq: '',
  myName: 'Agent Chat',
  myAvatar: '',
  heartbeatTimer: null,
  reconnectTimer: null,
  lastPong: 0,
  view: 'recent',
  onlineFriends: new Set(),
  tunnel: null,
  network: null,
  messages: new Map(),
  unread: new Map(),
  latest: new Map(),
  seen: new Set(),
  pendingMedia: [],
  pendingResend: null,   // 2026-11-10：断线时暂存的待发消息
  profileAgentId: '',
  inviteGroupId: '',
  mentions: [],
  historyLoaded: new Set(),
  // 群设置卡是折叠还是展开：记在这里，renderMembers() 整块重建时才不会被打回原形。
  groupSettingsOpen: new Map(),
  historyMore: new Map(),
  historyLoading: new Set(),
  historyTasks: new Map(),
  editing: null,
  toastedRequests: new Set(),
  requestToasts: new Map(),
  fixedSetup: null,
  updateInfo: null,
  // 桌面壳自己的版本（preload 的 version()）；浏览器/安卓为''，改用服务端给的 appVersion。
  desktopVersion: '',
  groupFilesId: '',
  // 已经弹过公告的「群:版本号」，避免每次刷新社交列表都再弹一遍。
  announcementShown: new Set(),
  // 手机端：新消息横幅 + 震动（可关）
  // 每个会话的免打扰名单（本地）：这个会话来消息不弹横幅、不震动、不响
  mutedChats: (() => {
    try { return new Set(JSON.parse(localStorage.getItem('agent-chat-muted-chats') || '[]')); } catch { return new Set(); }
  })(),
  // 2026-11-14：群聊消息屏蔽名单（本地）。key 格式：'bot:<agentId>' 或 'user:<userId>'
  // 只影响自己看到的内容，不通知服务器。
  blockedSenders: (() => {
    try { return new Set(JSON.parse(localStorage.getItem('agent-chat-blocked-senders') || '[]')); } catch { return new Set(); }
  })(),
  // +1 复读：记录每个会话里同一句话被点了几次，点一下就自动发同一句。
  plusOnes: new Map(),
  notifyPrefs: (() => {
    try {
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem('agent-chat-notify') || '{}') || {}; } catch { saved = {}; }
      return { banner: true, vibrate: true, sound: true, dnd: false, ...saved };
    } catch { return { banner: true, vibrate: true, sound: true, dnd: false }; }
  })(),
  // CHAT-PREFS（2026-11-22）：聊天显示偏好。「发送后自动滚动到底部」「手机键盘回车直接发送」「显示角色心声」。
  chatPrefs: (() => {
    try {
      const saved = JSON.parse(localStorage.getItem('agent-chat-chat-prefs') || '{}') || {};
      const mobileEnterRaw = localStorage.getItem('agent-chat-mobile-enter-send');
      const mobileEnterSend = saved.mobileEnterSend !== undefined
        ? saved.mobileEnterSend !== false
        : (mobileEnterRaw === null ? true : mobileEnterRaw !== '0' && mobileEnterRaw !== 'false');
      const showInnerVoice = saved.showInnerVoice !== false;
      try { document.documentElement?.classList?.toggle?.('hide-inner-voice', !showInnerVoice); } catch {}
      return { autoScroll: true, showInnerVoice, ...saved, mobileEnterSend };
    } catch { return { autoScroll: true, mobileEnterSend: true, showInnerVoice: true }; }
  })(),
  // 每个群上次停在哪个频道：切回群聊时直接回到那个区，不用每次重新找。
  lastChannel: new Map(),
  // 频道面板里收起来的分组（只记在内存，刷新页面回到全展开）。
  collapsedCategories: new Set(),
  // 手机上频道抽屉是否展开。
  channelDrawer: false,
  // 进群先停在「分组选择区」：多分组群必须先挑一个分组，选中后记住，下次直接进。
  categoryLobby: new Map(),
  // 群文件面板当前显示哪个分组（'' = 全群）。
  groupFilesCat: ''
};

function auth() { return state.token ? { authorization: `Bearer ${state.token}` } : {}; }
// 2026-11-13：浏览器的 fetch 网络错误是英文原话（"Failed to fetch"），
// 用户看不懂。统一转成人话，并区分「连不上」和「服务端问题」。
function friendlyFetchError(error) {
  const name = String(error?.name || '');
  const message = String(error?.message || '');
  if (['TimeoutError', 'AbortError'].includes(name)) return '连接服务器超时，请检查网络后重试';
  if (/Failed to fetch|NetworkError|Load failed|ERR_CONNECTION/i.test(message)) {
    return '连不上服务器。请检查网络或代理设置，然后重试';
  }
  return message || '请求失败，请重试';
}

async function api(path, options = {}) {
  const requestSession = state.token;
  let response;
  try {
    response = await fetch(path, { ...options, headers: { 'content-type': 'application/json', ...auth(), ...options.headers } });
  } catch (error) {
    throw new Error(friendlyFetchError(error));
  }
  let data;
  try { data = await response.json(); }
  catch { throw new Error(response.status >= 500 ? `服务暂时不可用（${response.status}），请稍后重试` : `接口响应格式异常（${response.status}）`); }
  if (!response.ok) {
    if (response.status === 401 && state.token && requestSession === state.token) {
      state.token = '';
      clearAndroidPushAuth();
      localStorage.removeItem('agent-chat-token');
      localStorage.removeItem('qqa-platform-token');
      // 刷新后登录框要说清楚为什么回到这里（init 读完即删）
      try { sessionStorage.setItem('agent-chat-auth-expired', '1'); } catch {}
      location.reload();
    }
    const error = new Error(data.error || response.status);error.status=response.status;throw error;
  }
  return data;
}
let statusClearTimer = null;
function show(id, text, presence = '') {
  const element = $(id);
  if (!element) return;
  if(id==='status' && text && window.AgentChatUX)text=window.AgentChatUX.explain(text);
  if (id === 'conversation-subtitle' && (presence === 'on' || presence === 'offline')) {
    element.innerHTML = '<i class="presence ' + presence + '" aria-hidden="true"></i>' + esc(text);
    return;
  }
  element.textContent = text;
  if(id==='status'&&text&&element.offsetParent===null){let notice=document.getElementById('action-feedback');if(!notice){notice=document.createElement('div');notice.id='action-feedback';notice.setAttribute('role','status');notice.style.cssText='position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:10000;padding:12px 18px;border-radius:10px;background:#26345b;color:white;max-width:90vw;box-shadow:0 4px 20px #0003';document.body.append(notice);}notice.textContent=text;clearTimeout(notice.timer);notice.timer=setTimeout(()=>notice.remove(),8000);}
  // 底部状态提示是一次性的，几秒后自己消失，别一直贴着输入框。
  if (id === 'status') {
    clearTimeout(statusClearTimer);
    if (text) {
      statusClearTimer = setTimeout(() => {
        if (element.textContent === text) element.textContent = '';
      }, 3200);
    }
  }
}

// 飘一条能点的提示。好友申请这种"不点就一直卡着"的事必须主动冒出来，
// 否则用户停在消息页，永远不知道好友页里躺着一条申请。
function toast(text, options = {}) {
  const stack = $('toast-stack');
  if (!stack) return;
  const box = document.createElement('div');
  box.className = `toast${options.warn ? ' warn' : ''}`;
  const copy = document.createElement('span');
  copy.className = 'toast-text';
  copy.textContent = text;
  box.append(copy);
  if (options.action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action';
    button.textContent = options.action;
    button.onclick = () => { box.remove(); options.onAction?.(); };
    box.append(button);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.onclick = () => box.remove();
  box.append(close);
  stack.append(box);
  if (options.timeout !== 0) setTimeout(() => box.remove(), options.timeout || 9000);
  return box;
}
// HTML-ESCAPE-ATTR（2026-10-30，安全审计）
// 原来用 div.textContent -> div.innerHTML 来转义，那条路径**只转义 & < >**，
// 不转义引号。而这个函数被用在 20 多处属性位置上：src="${esc(url)}" 等。
// 于是 `x" onerror="alert(1)` 这样的图片地址 / 机器人头像 / Bot 名字就能逃出属性，
// 在消息列表里执行任意脚本 —— 而群里的 Bot 名与头像来自别的账号，属于跨账号 XSS。
// 改成显式转义五个字符（含 ' " ），属性位置安全；文本位置同样安全。
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── 外观设置：深浅色 / 主题色 / 聊天背景图 ──────────────────────────────
// 存在 localStorage，跟着这台机器走；背景图本身是上传到 /api/media 的，
// 只在这个浏览器里引用，不占账号数据结构。换账号也不会串。
const THEME_KEY = 'agent-chat-theme';
const ACCENTS = [
  { name: '默认蓝', value: '#3373df' },
  { name: '青竹', value: '#3f9b7d' },
  { name: '暖橙', value: '#e0803a' },
  { name: '莓紫', value: '#9c6ad4' },
  { name: '樱粉', value: '#d9698f' },
  { name: '石墨', value: '#5b6573' }
];
function readTheme() {
  try { return JSON.parse(localStorage.getItem(THEME_KEY) || '{}') || {}; } catch { return {}; }
}
function saveTheme(patch, { replace = false } = {}) {
  const next = replace ? { ...patch } : { ...readTheme(), ...patch };
  localStorage.setItem(THEME_KEY, JSON.stringify(next));
  applyTheme(next);
  return next;
}
function systemDark() { return window.matchMedia?.('(prefers-color-scheme: dark)').matches; }
function installThemeChatGeometry() {
  const chat = document.querySelector('.messages');
  if (!chat || chat.dataset.themeBackdropObserved) return;
  chat.dataset.themeBackdropObserved = '1';
  const update = () => {
    const rect = chat.getBoundingClientRect();
    const style = document.documentElement.style;
    style.setProperty('--theme-chat-width', rect.width + 'px');
    style.setProperty('--theme-chat-right-gap', Math.max(0, innerWidth - rect.right) + 'px');
    style.setProperty('--theme-chat-bottom-gap', Math.max(0, innerHeight - rect.bottom) + 'px');
  };
  new ResizeObserver(update).observe(chat);
  window.addEventListener('resize', update);
  window.visualViewport?.addEventListener('resize', update);
  window.visualViewport?.addEventListener('scroll', update);
  update();
}
/**
 * 安卓 WebView 从另一个页面（比如鱼缸）回来时，visualViewport 的缩放可能没复位，
 * 整页会被压成一条窄带。这里在页面恢复时强制把缩放拉回 1。
 */
function resetViewportZoom() {
  try {
    const vv = window.visualViewport;
    if (!vv) return;
    // 缩放明显偏离 1 才处理，正常状态不动，避免打断用户手动缩放
    // 顺手修一下 100dvh：安卓 WebView 有时把 dvh 算成很小的值，整页被压扁
    const app = document.querySelector('.app');
    if (app) {
      const h = app.getBoundingClientRect().height;
      const viewportH = vv.height || window.innerHeight;
      if (h > 0 && viewportH > 0 && h < viewportH * 0.55) {
        // 高度明显不对：强制用 visualViewport 高度
        document.documentElement.style.setProperty('--app-height-fix', viewportH + 'px');
        app.style.height = viewportH + 'px';
      } else {
        app.style.height = '';
        document.documentElement.style.removeProperty('--app-height-fix');
      }
    }
    if (Math.abs(vv.scale - 1) > 0.05) {
      // 重置 meta viewport 是唯一能真正改 WebView 缩放的可靠办法
      const meta = document.querySelector('meta[name="viewport"]');
      if (meta) {
        const original = meta.getAttribute('content') || '';
        meta.setAttribute('content', 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover');
        setTimeout(() => {
          meta.setAttribute('content', original);
        }, 60);
      }
    }
  } catch { /* 忽略 */ }
}

function repairThemeChatBackdrop(css) {
  if (!css.includes('--sleep-wall:') || !css.includes('--px-frame:') || css.includes('sleep-backdrop-scroll-v3')) return css;
  return css + `
/* sleep-backdrop-scroll-v3 */
:root:not(.has-wallpaper) .messages::before{position:fixed!important;right:var(--theme-chat-right-gap,0px)!important;bottom:var(--theme-chat-bottom-gap,0px)!important;width:min(calc(var(--theme-chat-width,100vw)*.84),780px)!important}
@media(max-width:759px){:root:not(.has-wallpaper) .messages::before{width:var(--theme-chat-width,100vw)!important}}
@media(max-height:500px){:root:not(.has-wallpaper) .messages::before{width:min(calc(var(--theme-chat-width,100vw)*.62),540px)!important}}
`;
}

function isLightOnlyMarketTheme(customCss) {
  const css = String(customCss || '');
  if (!css.trim()) return false;
  const targetsLight = /\[data-theme\s*=\s*["']?light["']?\]/i.test(css);
  const targetsDark = /\[data-theme\s*=\s*["']?dark["']?\]/i.test(css);
  return targetsLight && !targetsDark;
}

const PIXEL_BOOT_COLORS = Object.freeze({
  'winter-whale': { theme: 'light', bg: '#f5f6fc', accent: '#46569b' },
  'sakura-cat': { theme: 'light', bg: '#fdf6f9', accent: '#d9698f' },
  'matcha-study': { theme: 'light', bg: '#f3f8f5', accent: '#3f9b7d' },
  'night-whale': { theme: 'dark', bg: '#0d1422', accent: '#59a6ff' },
  'amber-cafe': { theme: 'dark', bg: '#141214', accent: '#e0803a' }
});
function normalizeHexColor(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return '';
}
function buildBootThemeProfile(theme = readTheme(), darkOverride = null) {
  const root = document.documentElement;
  const dark = darkOverride === null
    ? (root.dataset.theme === 'dark')
    : Boolean(darkOverride);
  const modeName = dark ? 'dark' : 'light';
  const pixel = (theme?.airyPixelTheme && theme.airyPixelTheme !== 'none')
    ? String(theme.airyPixelTheme)
    : (root.dataset.airyPixel && root.dataset.airyPixel !== 'none' ? String(root.dataset.airyPixel) : '');
  const px = pixel ? PIXEL_BOOT_COLORS[pixel] : null;
  const rawCustomCss = String(theme?.customCss || '');
  const skipMarketInDark = dark && isLightOnlyMarketTheme(rawCustomCss);
  const customVars = (!skipMarketInDark && theme?.customVars && typeof theme.customVars === 'object') ? theme.customVars : {};
  const bg = normalizeHexColor(customVars['--bg']) || (px && px.theme === modeName ? px.bg : '');
  const accent = normalizeHexColor(customVars['--accent']) || normalizeHexColor(theme?.accent) || (px && px.theme === modeName ? px.accent : '');
  return { theme: modeName, bg, accent, pixel };
}
function syncNativeBootTheme(theme = readTheme(), darkOverride = null) {
  const profile = buildBootThemeProfile(theme, darkOverride);
  const root = document.documentElement;
  if (profile.bg) root.style.setProperty('--bs-custom-bg', profile.bg);
  else root.style.removeProperty('--bs-custom-bg');
  if (profile.accent) root.style.setProperty('--bs-accent', profile.accent);
  else root.style.removeProperty('--bs-accent');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', profile.bg || (profile.theme === 'dark' ? '#161616' : '#f8f8f8'));
  nativeTheme(profile.theme, profile);
  return profile;
}
function applyTheme(theme = readTheme()) {
  installThemeChatGeometry();
  const root = document.documentElement;
  const hasSaved = localStorage.getItem(THEME_KEY) !== null;
  const mode = theme.mode || (hasSaved ? 'system' : 'dark');
  const dark = mode === 'dark' || (mode !== 'light' && systemDark());
  root.dataset.theme = dark ? 'dark' : 'light';
  // 市场主题：任意 CSS 变量 + 自定义 CSS，仅在适配当前明暗模式时注入（纯浅色市场主题如雪融鲸帽在深色下不生效）。
  const customVars = theme.customVars && typeof theme.customVars === 'object' ? theme.customVars : {};
  const rawCustomCss = repairThemeChatBackdrop(String(theme.customCss || ''));
  const skipMarketInDark = dark && isLightOnlyMarketTheme(rawCustomCss);
  const customCss = skipMarketInDark ? '' : rawCustomCss;
  for (const [key, value] of Object.entries(customVars)) {
    if (!/^--[a-zA-Z0-9_-]{1,40}$/.test(key)) continue;
    if (skipMarketInDark) root.style.removeProperty(key);
    else root.style.setProperty(key, String(value).slice(0, 200));
  }
  if (skipMarketInDark || !Object.prototype.hasOwnProperty.call(customVars, '--accent')) {
    if (theme.accent) root.style.setProperty('--accent', theme.accent);
    else root.style.removeProperty('--accent');
  }
  let styleNode = document.getElementById('market-theme-css');
  if (customCss) {
    if (!styleNode) {
      styleNode = document.createElement('style');
      styleNode.id = 'market-theme-css';
      document.head.append(styleNode);
    }
    // The market validates theme size; preserve embedded full-resolution artwork.
    if (styleNode.textContent !== customCss) styleNode.textContent = customCss;
  } else if (styleNode) {
    styleNode.remove();
  }
  if (theme.wallpaper) {
    const nextWallpaper = `url("${String(theme.wallpaper).replace(/"/g, '%22')}")`;
    if (root.style.getPropertyValue('--wallpaper') !== nextWallpaper) root.style.setProperty('--wallpaper', nextWallpaper);
    root.style.setProperty('--wallpaper-blur', `${Number(theme.blur) || 0}px`);
    root.style.setProperty('--wallpaper-dim', Number(theme.dim ?? 12) / 100);
    root.classList.add('has-wallpaper');
  } else {
    root.style.removeProperty('--wallpaper');
    root.classList.remove('has-wallpaper');
  }
  syncNativeBootTheme(theme, dark);
}
// 2026-11-29 后台切回前台时仅校对主题变量，避免整页重设触发白屏闪烁（fb_1bf12e38）
function ensureThemeIntegrity() {
  try {
    const theme = readTheme();
    const root = document.documentElement;
    const mode = theme.mode || 'system';
    const expectedDark = mode === 'dark' || (mode !== 'light' && systemDark());
    const expectedTheme = expectedDark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', expectedDark ? '#161616' : '#f4f6f9');
    const hasWallpaper = Boolean(theme.wallpaper);
    const missingTheme = root.dataset.theme !== expectedTheme;
    const missingWallpaper = hasWallpaper && (!root.classList.contains('has-wallpaper') || !root.style.getPropertyValue('--wallpaper'));
    const marketCss = document.getElementById('market-theme-css')?.textContent || '';
    const rawCustomCss = repairThemeChatBackdrop(String(theme.customCss || ''));
    const expectedMarketCss = (expectedDark && isLightOnlyMarketTheme(rawCustomCss)) ? '' : rawCustomCss;
    const missingMarketCss = marketCss !== expectedMarketCss;
    if (missingTheme || missingWallpaper || missingMarketCss) applyTheme(theme);
  } catch { /* 忽略 */ }
}
function resetTheme() {
  // 只清市场主题带来的变量和 CSS，保留用户自己选的深浅色/主题色/背景。
  const theme = readTheme();
  const keep = { mode: theme.mode || 'system', accent: theme.accent || '', wallpaper: theme.wallpaper || '', blur: theme.blur, dim: theme.dim };
  localStorage.setItem(THEME_KEY, JSON.stringify(keep));
  const root = document.documentElement;
  if (theme.customVars && typeof theme.customVars === 'object') {
    for (const key of Object.keys(theme.customVars)) root.style.removeProperty(key);
  }
  const styleNode = document.getElementById('market-theme-css');
  if (styleNode) styleNode.remove();
  applyTheme(keep);
  renderThemeControls();
}
function renderThemeControls() {
  const theme = readTheme();
  document.querySelectorAll('#theme-modes button').forEach((button) => button.classList.toggle('active', (theme.mode || 'system') === button.dataset.themeMode));
  const box = $('accent-swatches');
  if (box) {
    box.replaceChildren();
    for (const accent of ACCENTS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'swatch';
      button.title = accent.name;
      button.style.background = accent.value;
      button.classList.toggle('active', (theme.accent || '#3373df').toLowerCase() === accent.value);
      button.onclick = () => { saveTheme({ accent: accent.value }); renderThemeControls(); };
      box.append(button);
    }
  }
  if ($('accent-color')) $('accent-color').value = theme.accent || '#3373df';
  const activeThemeLabel = $('active-market-theme');
  if (activeThemeLabel) activeThemeLabel.textContent = theme.marketTheme ? `当前市场主题：${theme.marketTheme}` : '';
  if ($('wallpaper-blur')) $('wallpaper-blur').value = String(Number(theme.blur) || 0);
  if ($('wallpaper-dim')) $('wallpaper-dim').value = String(Number(theme.dim ?? 12));
  const preview = $('wallpaper-preview');
  if (preview) {
    preview.classList.toggle('hidden', !theme.wallpaper);
    preview.innerHTML = theme.wallpaper ? `<img src="${esc(theme.wallpaper)}" alt=""><span>当前背景</span>` : '';
  }
}
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if ((readTheme().mode || 'system') === 'system') applyTheme();
});
function targetKey(target = state.target) {
  // 群聊分频道（2026-10-31）：group:<群>:<频道>；没选频道时退回老的 group:<群>。
  if (target.kind === 'group' && target.channelId) return `group:${target.id}:${target.channelId}`;
  return `${target.kind}:${target.id}`;
}
// 2026-11-29：判断某个会话此刻是否「真的可见」，供未读红点判断使用。
//   除会话必须是当前激活会话外，以下任一情况都视为不可见：
//   - 页面在后台（document.hidden）；
//   - 桌面处于首页紧凑态（html.airy-compact-home）或协作室占屏（html.airy-collab-open）；
//   - 打开了工作台（.conversation.has-workspace）；
//   - 分组选择器（#category-picker）没有隐藏；
//   - 手机窄屏（innerWidth < 760）但没有进入聊天（缺 body.chat-open）。
function isConversationCurrentlyVisible(key) {
  if (!key || key !== targetKey()) return false;
  if (document.hidden) return false;
  const html = document.documentElement;
  if (html.classList.contains('airy-compact-home')) return false;
  if (html.classList.contains('airy-collab-open')) return false;
  if (document.querySelector('.conversation.has-workspace')) return false;
  const picker = document.getElementById('category-picker');
  if (picker && !picker.classList.contains('hidden')) return false;
  if (window.innerWidth < 760 && !document.body.classList.contains('chat-open')) return false;
  return true;
}
window.isConversationCurrentlyVisible = isConversationCurrentlyVisible;
// ── 群频道分组（Discord 式）─────────────────────────────────────────────
// 群成员/权限/公告/禁言都还是按群算，频道只切消息流和历史，所以老群不加频道照样能用。
function groupById(id) { return state.groups.find((group) => group.id === id); }
function groupCategories(group) {
  const list = [...(group?.categories || [])].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  return list.length ? list : [{ id: 'cat_default', name: '闲聊', order: 0 }];
}
function groupChannelsOf(group, categoryId) {
  const fallback = groupCategories(group)[0].id;
  return (group?.channels || []).filter(ch => (ch.categoryId || fallback) === categoryId).sort(byChannelOrder);
}
function byChannelOrder(a,b) { return (Number(a.order)||0) - (Number(b.order)||0); }
function groupAllChannels(group) {
  const cats = groupCategories(group);
  const buckets = new Map(cats.map(c => [c.id, []]));
  const orphaned = [];
  for (const channel of group?.channels || []) {
    (buckets.get(channel.categoryId || cats[0].id) || orphaned).push(channel);
  }
  const out = [];
  for (const bucket of buckets.values()) out.push(...bucket.sort(byChannelOrder));
  if (orphaned.length) {
    const ids = new Set(out.map(ch => ch.id));
    for (const ch of orphaned) if (!ids.has(ch.id)) { out.push(ch); ids.add(ch.id); }
  }
  return out;
}
function groupDefaultChannel(group) { return groupAllChannels(group)[0] || null; }
function groupChannelById(group, channelId) {
  const list = groupAllChannels(group);
  return list.find((channel) => channel.id === channelId) || list[0] || null;
}
function groupChannelKey(groupId, channelId) { return `group:${groupId}${channelId ? `:${channelId}` : ''}`; }
// 左侧列表里群的"最后一句"：所有频道 + 老的无频道记录里取最新那条。
function groupLatest(group, channels = groupAllChannels(group)) {
  let best = state.latest.get(`group:${group.id}`) || null;
  for (const channel of channels) {
    const item = state.latest.get(groupChannelKey(group.id, channel.id));
    if (item && (!best || Number(item.at || 0) >= Number(best.at || 0))) best = item;
  }
  return best;
}
function groupUnread(group, channels = groupAllChannels(group)) {
  let total = 0;
  for (const channel of channels) {
    const ck = groupChannelKey(group.id, channel.id);
    // 2026-11-12 反馈 #20：免打扰的频道不计红点
    if (state.mutedChats.has(ck)) continue;
    total += state.unread.get(ck) || 0;
  }
  // 整个群都免打扰 → 直接不计（含没有频道的旧群）
  if (state.mutedChats.has('group:' + group.id)) return 0;
  return total;
}
// ── 频道面板（Discord 式分组）──────────────────────────────────────────
// 群主/管理员能建分组、建频道、改名、删；普通成员只能看和切换。
// 老群没有这些数据也不报错 —— groupCategories()/groupChannelsOf() 会兜底成「闲聊 / 闲聊区」。
// ── 分组选择区（2026-11-01）─────────────────────────────────────────────
// 多分组的群不再一进来就掉进某个频道：先看到所有分组，挑一个再聊。
// 每个分组有自己的公告、聊天记录、群文件；群级公告是"总公告"，谁都看得到。
function categoryLobbyGroup() {
  if (state.target.kind !== 'group' || state.target.channelId) return null;
  const group = groupById(state.target.id);
  return group && groupCategories(group).length > 1 ? group : null;
}
function categoryOfChannel(group, channel) {
  if (!group || !channel) return null;
  return groupCategories(group).find((item) => item.id === channel.categoryId) || null;
}
function categoryByChannelId(group, channelId) {
  return categoryOfChannel(group, groupChannelById(group, channelId));
}
/** 分组公告还没读？ */
function categoryPending(group, category) {
  if (!group || !category || category.announcementRequired !== true || !category.announcement) return false;
  if (group.ownerId === state.myId || (group.admins || []).includes(state.myId)) return false;
  return category.announcementPending === true;
}
function categoryUnread(group, category) {
  let total = 0;
  for (const channel of groupChannelsOf(group, category.id)) total += state.unread.get(groupChannelKey(group.id, channel.id)) || 0;
  return total;
}
function renderCategoryPicker() {
  if(state.target.kind==='apiBot'){$('category-picker')?.classList.add('hidden');$('chat')?.classList.remove('hidden');document.querySelector('.composer-area')?.classList.add('hidden');return;}
  const picker = $('category-picker');
  const list = $('category-picker-list');
  const group = categoryLobbyGroup();
  if (!picker || !list) return;
  // 分组选择区里没有"当前频道"，输入框发不出去：整块收起来，别让人对着它会疑惑。
  const composer = document.querySelector('.composer-area');
  if (!group) {
    picker.classList.add('hidden');
    $('chat').classList.remove('hidden');
    if (composer) composer.classList.remove('hidden');
    return;
  }
  picker.classList.remove('hidden');
  $('chat').classList.add('hidden');
  if (composer) composer.classList.add('hidden');
  const cats = groupCategories(group);
  $('category-picker-sub').textContent = `${group.name || '群聊'} · ${cats.length} 个分组，每个分组有自己的公告、聊天记录和群文件`;
  list.replaceChildren();
  // 总群组公告：全群都能看，跨分组。置顶一条，点开就是普通公告阅读器。
  if (group.announcement) {
    const banner = document.createElement('button');
    banner.type = 'button';
    banner.className = 'category-broadcast';
    banner.innerHTML = `<b>📢 总群组公告</b><span>${esc(String(group.announcement).slice(0, 60))}${String(group.announcement).length > 60 ? '…' : ''}</span>`;
    banner.onclick = () => openAnnouncementReader(group);
    list.append(banner);
  }
  for (const category of cats) {
    const channels = groupChannelsOf(group, category.id);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'category-card';
    const unread = categoryUnread(group, category);
    const pending = categoryPending(group, category);
    const announceLine = category.announcement
      ? `<small class="category-announce ${pending ? 'pending' : ''}">📢 ${esc(String(category.announcement).slice(0, 42))}${String(category.announcement).length > 42 ? '…' : ''}</small>`
      : '<small class="category-announce muted">还没有分组公告</small>';
    card.innerHTML = `<div class="category-card-top"><b>${esc(category.name)}</b>${unread ? `<span class="unread">${unread > 99 ? '99+' : unread}</span>` : ''}${pending ? '<span class="category-pending">公告待读</span>' : ''}</div>`
      + `<div class="category-channels">${channels.slice(0, 4).map((channel) => `<span># ${esc(channel.name)}</span>`).join('')}${channels.length > 4 ? `<span class="muted">+${channels.length - 4}</span>` : ''}${!channels.length ? '<span class="muted">还没有频道</span>' : ''}</div>`
      + announceLine;
    card.onclick = () => enterCategory(group, category);
    list.append(card);
  }
}
/** 进到某个分组：默认落在它第一个频道。 */
function enterCategory(group, category) {
  const channels = groupChannelsOf(group, category.id);
  const channel = channels[0] || groupDefaultChannel(group);
  if (!channel) { show('status', '这个分组还没有频道'); return; }
  state.categoryLobby.delete(group.id);
  select('group', group.id, group.name, channel.id);
}
/** 回分组选择区（聊天头那颗「▦」）。 */
function openCategoryLobby() {
  const group = state.target.kind === 'group' ? groupById(state.target.id) : null;
  if (!group) return;
  const name = group.name;
  select('group', group.id, name, '__lobby__');
}
function renderChannelPanel() {
  const panel = $('channel-panel');
  const list = $('channel-list');
  if (!panel || !list) return;
  const group = state.target.kind === 'group' ? groupById(state.target.id) : null;
  const channels = groupAllChannels(group || {});
  // 分组选择区不需要频道栏：先挑分组，挑完才谈频道。
  const showPanel = Boolean(group) && !categoryLobbyGroup() && (channels.length > 1 || groupCategories(group).length > 1);
  // 手机上频道栏是浮层：不能自己弹出来盖住聊天，得等用户点顶栏那颗「#」。
  panel.classList.toggle('hidden', !showPanel || (innerWidth < 760 && !state.channelDrawer));
  // 手机上顶栏那颗「#」：有频道才出现，点开是抽屉。
  const toggle = $('channel-toggle');
  if (toggle) toggle.classList.toggle('hidden', !showPanel || innerWidth >= 760);
  // 「▦」回分组选择区：多分组群才出现（在分组里才显示，选择区里不显示）。
  const back = $('category-back');
  if (back) back.classList.toggle('hidden', !group || groupCategories(group).length < 2 || categoryLobbyGroup() !== null);
  if (!showPanel) { list.replaceChildren(); state.channelDrawer = false; return; }
  // DEBUG: 看看未读数据到底长什么样
  if (window.__debugUnread) {
    console.log('[unread-debug] group=', group.id, 'channels=', groupAllChannels(group).map(c => c.id));
    console.log('[unread-debug] state.unread=', [...state.unread.entries()]);
  }
  const isAdmin = group.ownerId === state.myId || (group.admins || []).includes(state.myId);
  const totalUnread = groupAllChannels(group).reduce((sum, ch) => sum + (state.unread.get(groupChannelKey(group.id, ch.id)) || 0), 0);
  $('channel-group-name').textContent = (group.remark || group.name || '群聊');
  const groupNameEl = $('channel-group-name');
  if (groupNameEl && totalUnread) {
    // 2026-11-12 反馈 #20：免打扰的群不显示顶栏红点
    const mutedGroup = state.mutedChats.has('group:' + group.id);
    groupNameEl.innerHTML = esc(group.remark || group.name || '群聊') + (mutedGroup ? '' : `<span class="unread group-total-unread">${totalUnread > 99 ? '99+' : totalUnread}</span>`);
  }
  $('channel-manage').classList.toggle('hidden', !isAdmin);
  list.replaceChildren();
  for (const category of groupCategories(group)) {
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'channel-category';
    const collapsed = state.collapsedCategories.has(category.id);
    // 这个分组下所有频道 + 它自己的公告的未读，折叠着也要显示
    let categoryUnread = 0;
    for (const ch of groupChannelsOf(group, category.id)) {
      categoryUnread += state.unread.get(groupChannelKey(group.id, ch.id)) || 0;
    }
    head.innerHTML = `<i class="chev ${collapsed ? '' : 'open'}">›</i><span>${esc(category.name)}</span>`
      + (categoryUnread ? `<span class="unread category-unread">${categoryUnread > 99 ? '99+' : categoryUnread}</span>` : '');
    head.onclick = () => {
      if (state.collapsedCategories.has(category.id)) state.collapsedCategories.delete(category.id);
      else state.collapsedCategories.add(category.id);
      renderChannelPanel();
    };
    head.oncontextmenu = (event) => {
      event.preventDefault();
      const items = [];
      const catKey = `group:${group.id}:category:${category.id}`;
      const catQuiet = state.mutedChats.has(catKey);
      items.push({
        label: catQuiet ? `取消「${category.name}」免打扰` : `整个「${category.name}」免打扰`,
        onClick: () => {
          if (catQuiet) state.mutedChats.delete(catKey);
          else state.mutedChats.add(catKey);
          saveMutedChats();
          renderChannelPanel();
          show('status', catQuiet ? `「${category.name}」恢复提醒` : `「${category.name}」已免打扰`);
        }
      });
      if (isAdmin) items.push(...categoryMenu(group, category));
      showContextMenu(event, items);
    };
    list.append(head);
    if (collapsed) continue;
    for (const channel of groupChannelsOf(group, category.id)) {
      const button = document.createElement('button');
      button.type = 'button';
      const active = state.target.kind === 'group' && state.target.id === group.id && state.target.channelId === channel.id;
      const unread = state.unread.get(groupChannelKey(group.id, channel.id)) || 0;
      button.className = `channel-item ${active ? 'active' : ''}`;
      button.innerHTML = `<span class="channel-hash">#</span><span class="channel-name">${esc(channel.name)}</span>${unread ? `<span class="unread">${unread > 99 ? '99+' : unread}</span>` : ''}`;
      button.title = channel.topic || channel.name;
      // 右键频道：单独设免打扰
      button.oncontextmenu = (event) => {
        event.preventDefault();
        const ck = groupChannelKey(group.id, channel.id);
        const quiet = state.mutedChats.has(ck);
        showContextMenu(event, [
          {
            label: quiet ? '取消这个频道的免打扰' : '这个频道免打扰',
            onClick: () => {
              if (quiet) state.mutedChats.delete(ck);
              else state.mutedChats.add(ck);
              saveMutedChats();
              renderChannelPanel();
              renderConversations();
              show('status', quiet ? `「${channel.name}」恢复提醒` : `「${channel.name}」已免打扰`);
            }
          }
        ]);
      };
      button.onclick = () => { state.channelDrawer = false; select('group', group.id, group.name, channel.id); };
      if (isAdmin) button.oncontextmenu = (event) => { event.preventDefault(); showContextMenu(event, channelMenu(group, channel)); };
      list.append(button);
    }
  }
  // 管理员多一颗「新频道」，随手加，不用先进管理弹窗。
  if (isAdmin) {
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'channel-add';
    add.textContent = '＋ 新频道';
    add.onclick = () => openChannelManager();
    list.append(add);
  }
}
function channelMenu(group, channel) {
  const ck = groupChannelKey(group.id, channel.id);
  const quiet = state.mutedChats.has(ck);
  const items = [
    { label: '切换到这个频道', onClick: () => select('group', group.id, group.name, channel.id) },
    {
      label: quiet ? '取消这个频道的免打扰' : '这个频道免打扰',
      onClick: () => {
        if (quiet) state.mutedChats.delete(ck);
        else state.mutedChats.add(ck);
        saveMutedChats();
        renderChannelPanel();
        renderConversations();
        show('status', quiet ? `「${channel.name}」恢复提醒` : `「${channel.name}」已免打扰`);
      }
    },
    { separator: true }
  ];
  if (state.target.kind === 'group' && state.target.id === group.id) {
    items.push({ label: '改频道名 / 话题', onClick: () => openChannelManager(channel.id) });
  }
  items.push({
    label: '删除频道', danger: true, onClick: async () => {
      const yes = await confirmAction({ title: '删除频道', message: `删掉「${channel.name}」？聊天记录会留着，但入口没了。至少要留一个频道。`, okText: '删除' });
      if (!yes) return;
      await channelAction(group.id, 'channel-delete', { id: channel.id });
    }
  });
  return items;
}
function categoryMenu(group, category) {
  return [
    { label: '新建频道到这里', onClick: () => openChannelManager('', category.id) },
    { label: '重命名分组', onClick: () => openChannelManager('', category.id, category.id) },
    { separator: true },
    {
      label: '删除分组', danger: true, onClick: async () => {
        const yes = await confirmAction({ title: '删除分组', message: `删掉「${category.name}」这个分组？里面的频道会挪到第一个分组，不会丢。`, okText: '删除' });
        if (!yes) return;
        await channelAction(group.id, 'category-delete', { id: category.id });
      }
    }
  ];
}
async function channelAction(groupId, action, payload = {}) {
  try {
    const data = await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'POST', body: JSON.stringify({ action, ...payload }) });
    if (data.group) {
      const group = state.groups.find((item) => item.id === groupId);
      if (group) Object.assign(group, { categories: data.group.categories || [], channels: data.group.channels || [], defaultChannelId: data.group.defaultChannelId || '' });
      syncAndroidPushAuth();
      // 当前频道被删了：挪到默认频道，别把人留在空会话里。
      if (state.target.kind === 'group' && state.target.id === groupId) {
        const alive = groupChannelById(group, state.target.channelId);
        if (!alive || alive.id !== state.target.channelId) {
          state.target.channelId = alive?.id || '';
          if (alive) state.lastChannel.set(groupId, alive.id);
        }
      }
    }
    renderChannelPanel();
    renderCategoryPicker();
    renderConversations();
    if (state.target.kind === 'group' && state.target.id === groupId) {
      renderMembers();
      drawConversation();
    }
    return data;
  } catch (error) { show('status', error.message); return null; }
}
// 频道管理弹窗：一次看全所有分组和频道，改名字/挪分组/新建都在这里。
function openChannelManager(channelId = '', categoryId = '', renameCategoryId = '') {
  const group = state.target.kind === 'group' ? groupById(state.target.id) : null;
  if (!group) return;
  const body = $('channel-manager-body');
  $('channel-manager-title').textContent = `频道管理 · ${group.name || ''}`;
  body.replaceChildren();
  const refresh = () => openChannelManager(channelId, categoryId, renameCategoryId);
  for (const category of groupCategories(group)) {
    const block = document.createElement('div');
    block.className = 'channel-manager-category';
    const head = document.createElement('div');
    head.className = 'channel-manager-head';
    const name = document.createElement('b');
    name.textContent = category.name;
    head.append(name);
    const rename = document.createElement('button');
    rename.type = 'button'; rename.textContent = '改名';
    rename.onclick = async () => {
      const next = await askText({ title: '重命名分组', label: '分组名字', value: category.name, okText: '改名' });
      if (next === null) return;
      const data = await channelAction(group.id, 'category-update', { id: category.id, name: next });
      if (data) refresh();
    };
    const addChannel = document.createElement('button');
    addChannel.type = 'button'; addChannel.textContent = '＋ 频道';
    addChannel.onclick = async () => {
      const label = await askText({ title: '新建频道', label: '频道名字', placeholder: '比如 攻略区 / 人设区 / 插件区', okText: '创建' });
      if (label === null || !label.trim()) return;
      const data = await channelAction(group.id, 'channel-create', { name: label.trim(), categoryId: category.id });
      if (data) refresh();
    };
    head.append(rename, addChannel);
    if (groupCategories(group).length > 1) {
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'danger-text'; del.textContent = '删分组';
      del.onclick = async () => {
        const yes = await confirmAction({ title: '删除分组', message: `删掉「${category.name}」？里面的频道会挪到第一个分组。`, okText: '删除' });
        if (!yes) return;
        const data = await channelAction(group.id, 'category-delete', { id: category.id });
        if (data) refresh();
      };
      head.append(del);
    }
    block.append(head);
    const rows = document.createElement('div');
    rows.className = 'channel-manager-rows';
    const channels = groupChannelsOf(group, category.id);
    if (!channels.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = '这个分组还没有频道。';
      rows.append(empty);
    }
    for (const channel of channels) {
      const row = document.createElement('div');
      row.className = 'channel-manager-row';
      row.innerHTML = `<span class="channel-hash">#</span><span class="channel-name">${esc(channel.name)}</span><small>${esc(channel.topic || '')}</small>`;
      const edit = document.createElement('button');
      edit.type = 'button'; edit.textContent = '编辑';
      edit.onclick = async () => {
        const nextName = await askText({ title: '编辑频道', label: '频道名字', value: channel.name, okText: '下一步' });
        if (nextName === null) return;
        const nextTopic = await askText({ title: '编辑频道', label: '频道话题（可留空）', value: channel.topic || '', placeholder: '一句话说明这个区聊什么', okText: '保存' });
        if (nextTopic === null) return;
        channelAction(group.id, 'channel-update', { id: channel.id, name: nextName, topic: nextTopic }).then((data) => { if (data) refresh(); });
      };
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'danger-text'; del.textContent = '删';
      del.onclick = async () => {
        const yes = await confirmAction({ title: '删除频道', message: `删掉「${channel.name}」？聊天记录会留着，但入口没了。`, okText: '删除' });
        if (!yes) return;
        const data = await channelAction(group.id, 'channel-delete', { id: channel.id });
        if (data) refresh();
      };
      row.append(edit, del);
      rows.append(row);
    }
    block.append(rows);
    body.append(block);
  }
  // 新分组
  const addCategory = document.createElement('button');
  addCategory.type = 'button';
  addCategory.className = 'primary full';
  addCategory.textContent = '＋ 新建分组';
  addCategory.onclick = async () => {
    const label = await askText({ title: '新建分组', label: '分组名字', placeholder: '比如 闲聊区 / 攻略区 / 人设区 / 插件区', okText: '创建' });
    if (label === null || !label.trim()) return;
    const data = await channelAction(group.id, 'category-create', { name: label.trim() });
    if (data) refresh();
  };
  body.append(addCategory);
  openDialog('channel-manager-dialog');
}
function openDialog(id) { $(id).showModal(); }
// 所有"会丢东西"的操作都先过这一关：删除 Bot、解散群聊、把 Bot 踢出群。
// 返回 Promise<boolean>，点取消 / 按 Esc / 点背景都算取消。
function confirmAction({ title = '确认操作', message = '', okText = '确定删除', danger = true } = {}) {
  return new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    const ok = $('confirm-ok');
    ok.textContent = okText;
    ok.classList.toggle('danger', danger);
    const finish = (value) => {
      ok.onclick = null; $('confirm-cancel').onclick = null; dialog.oncancel = null; dialog.onclose = null;
      if (dialog.open) dialog.close();
      resolve(value);
    };
    ok.onclick = () => finish(true);
    $('confirm-cancel').onclick = () => finish(false);
    dialog.oncancel = (event) => { event.preventDefault(); finish(false); };
    dialog.showModal();
  });
}
// 浏览器里 window.prompt 在 Electron 中直接返回 null（点了没反应就是这个原因）。
// 这里做一个自己的输入框：跟 confirmAction 一样是 Promise，取消返回 null。
function askText({ title = '输入', label = '', value = '', placeholder = '', hint = '', okText = '确定', maxlength = 200 } = {}) {
  return new Promise((resolve) => {
    const dialog = $('ask-dialog');
    $('ask-title').textContent = title;
    $('ask-label-line').firstChild.textContent = label || '';
    const input = $('ask-input');
    input.value = value ?? '';
    input.placeholder = placeholder || '';
    input.maxLength = maxlength;
    $('ask-hint').textContent = hint || '';
    const ok = $('ask-ok');
    ok.textContent = okText;
    const finish = (result) => {
      ok.onclick = null; $('ask-cancel').onclick = null;
      input.onkeydown = null; dialog.oncancel = null; dialog.onclose = null;
      if (dialog.open) dialog.close();
      resolve(result);
    };
    ok.onclick = () => finish(input.value);
    $('ask-cancel').onclick = () => finish(null);
    // 回车直接确认（输入框是单行，没有换行需求）
    input.onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); finish(input.value); } };
    dialog.oncancel = (event) => { event.preventDefault(); finish(null); };
    dialog.showModal();
    // 选中原文字：改名时直接打新的，不用先删。
    setTimeout(() => { input.focus(); input.select(); }, 20);
  });
}
let contextMenuCleanup = null;
function hideContextMenu() {
  $('context-menu').classList.add('hidden');
  $('context-menu').replaceChildren();
  if (contextMenuCleanup) { contextMenuCleanup(); contextMenuCleanup = null; }
}
// 右键菜单：QQ 那种"点空白就消失、点菜单项就执行"的轻量实现。
function showContextMenu(event, items) {
  event.preventDefault();
  event.stopPropagation();
  hideContextMenu();
  const menu = $('context-menu');
  const fishPanel=document.getElementById('fish-overlay');
  (fishPanel&&!fishPanel.hidden?fishPanel:document.body).append(menu);menu.style.zIndex='20000';
  for (const item of items) {
    if (item.separator) { const line = document.createElement('div'); line.className = 'context-sep'; menu.append(line); continue; }
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = item.label;
    if (item.danger) button.classList.add('danger');
    button.onclick = async (clickEvent) => { hideContextMenu(); try { await item.onClick(clickEvent); } catch(error) { show('status',error.message||'操作失败，请重试'); } };
    menu.append(button);
  }
  menu.classList.remove('hidden');
  // 先显示再量尺寸，贴边时向内收，避免菜单被窗口切掉。
  const box = menu.getBoundingClientRect();
  const x = Math.min(event.clientX, innerWidth - box.width - 8);
  const y = Math.min(event.clientY, innerHeight - box.height - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
  const close = (e) => { if (!menu.contains(e.target)) hideContextMenu(); };
  document.addEventListener('mousedown', close, true);
  document.addEventListener('contextmenu', close, true);
  window.addEventListener('blur', hideContextMenu);
  document.addEventListener('keydown', onEsc, true);
  function onEsc(e) { if (e.key === 'Escape') hideContextMenu(); }
  contextMenuCleanup = () => {
    document.removeEventListener('mousedown', close, true);
    document.removeEventListener('contextmenu', close, true);
    window.removeEventListener('blur', hideContextMenu);
    document.removeEventListener('keydown', onEsc, true);
  };
}
// ── TOUCH-LONGPRESS（2026-10-30，安卓端要"和电脑一模一样"）──────────────
// 安卓 WebView 里 oncontextmenu 根本不会因为"长按"触发（那是桌面右键事件），
// 于是「改消息/撤回/删除 Bot/退群」这些右键菜单在手机上完全点不出来 —— 功能都在，
// 只是没有入口。这里把长按（500ms 不动）合成为一个 contextmenu 事件派发回去，
// 所有现有的 oncontextmenu 处理器一行不用改。
// 细节：手指一挪动超过 10px 就取消（那是滚动，不是长按）；长按成功后再来的 click
// 用 once 捕获吞掉，避免"长按弹出菜单的同时又把那条消息点开"。
(() => {
  if (window.__agentChatLongPress) return;
  window.__agentChatLongPress = true;
  let timer = null, startX = 0, startY = 0, fired = false, target = null;
  const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
  document.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return clear();
    const touch = event.touches[0];
    startX = touch.clientX; startY = touch.clientY; fired = false;
    target = event.target;
    clear();
    timer = setTimeout(() => {
      timer = null; fired = true;
      const node = target;
      if (!node || !node.dispatchEvent) return;
      const made = new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, view: window,
        clientX: startX, clientY: startY, button: 2
      });
      node.dispatchEvent(made);
      try { if (window.AgentChatBridge?.vibrate) window.AgentChatBridge.vibrate(12); else navigator.vibrate?.(12); } catch { /* 忽略 */ }
    }, 500);
  }, { passive: true });
  document.addEventListener('touchmove', (event) => {
    if (!timer) return;
    const touch = event.touches[0];
    if (!touch) return clear();
    if (Math.abs(touch.clientX - startX) > 10 || Math.abs(touch.clientY - startY) > 10) clear();
  }, { passive: true });
  document.addEventListener('touchend', () => clear(), { passive: true });
  document.addEventListener('touchcancel', () => clear(), { passive: true });
  // 长按已经弹菜单了，紧跟着的那一次 click 不要执行（否则会顺手点进某个会话）
  document.addEventListener('click', (event) => {
    if (!fired) return;
    fired = false;
    if(!target || !(target===event.target || target.contains?.(event.target)))return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
})();

function agentById(id) { return state.agents.find((agent) => agent.id === id) || (state.guestAgents || []).find(agent => agent.id === id); }
function avatarSrc(avatar) {
  const original = String(avatar || '');
  const match = /^(\/media\/[^/?#]+\.png)([?#].*)?$/i.exec(original);
  if (!match || /-t128\.png$/i.test(match[1])) return original;
  const thumb = match[1].replace(/\.png$/i, '-t128.png') + (match[2] || '');
  return { thumb, original };
}
// A failed thumbnail or a radio handover is not a permanent deletion.
const failedAvatarUrls = new Map();
function avatarFailed(url) {
  if ((failedAvatarUrls.get(url)||0)>Date.now()) return true;
  failedAvatarUrls.delete(url);
  return false;
}
const waitingAvatars=new Set();
let avatarRetryTimer;
function queueAvatarRetry(img){
  const attempts=Number(img.dataset.avatarAttempts||0);
  img._retryAt=attempts>=3?Infinity:Date.now()+1400*2**attempts;
  if(waitingAvatars.size>=120&&!waitingAvatars.has(img))waitingAvatars.delete(waitingAvatars.values().next().value);
  waitingAvatars.add(img);
  if(!avatarRetryTimer && attempts<3)avatarRetryTimer=setTimeout(recoverAvatars,1400);
}
function recoverAvatars(wake=false){
  clearTimeout(avatarRetryTimer);avatarRetryTimer=null;
  if(document.hidden||navigator.onLine===false)return;
  let slots=8,next=Infinity;
  const now=Date.now();
  for(const img of waitingAvatars){
    const src=img.dataset.retryAvatar;
    if(!img.isConnected||!src||window.MediaCache?.isMissing?.(src)){waitingAvatars.delete(img);continue;}
    if(wake){img._retryAt=now;img.dataset.avatarAttempts='0';}
    if(img._retryAt>now){next=Math.min(next,img._retryAt);continue;}
    if(!slots){next=Math.min(next,now+180);continue;}
    waitingAvatars.delete(img);
    failedAvatarUrls.delete(src);
    slots--;
    img.dataset.avatarAttempts=String(Number(img.dataset.avatarAttempts||0)+1);
    img.src=src;
  }
  if(Number.isFinite(next))avatarRetryTimer=setTimeout(recoverAvatars,Math.max(50,next-now));
}
window.addEventListener('online',()=>recoverAvatars(true));
document.addEventListener('visibilitychange',()=>{if(!document.hidden)recoverAvatars(true)});
window.__acAvatarFail = function(img, toOriginal = false) {
  const cur=img.getAttribute('src')||'';
  if(cur && !cur.startsWith('data:')){
    if(failedAvatarUrls.size>=500)failedAvatarUrls.delete(failedAvatarUrls.keys().next().value);
    failedAvatarUrls.set(cur,Date.now()+15000);
  }
  const orig=img.dataset.originalSrc;
  if(toOriginal && !img.dataset.fb && orig && !window.MediaCache?.isMissing?.(orig)){
    img.dataset.fb='1';img.src=orig;return;
  }
  const p=img.closest('.avatar');
  if(!p)return;
  const src=orig||cur;
  if(img.dataset.retryAvatar===src && !window.MediaCache?.isMissing?.(src)){
    queueAvatarRetry(img);
    return;
  }
  if(!img.dataset.retryAvatar && src.startsWith('/media/') && !window.MediaCache?.isMissing?.(src)){
    img.dataset.retryAvatar=src;
    img.hidden=true;
    const fallback=document.createTextNode(img.dataset.name||'?');
    p.append(fallback);
    img.addEventListener('load',()=>{fallback.remove();img.hidden=false;delete img.dataset.retryAvatar;delete img.dataset.avatarAttempts;failedAvatarUrls.delete(src);waitingAvatars.delete(img)},{once:true});
    queueAvatarRetry(img);
    return;
  }
  img.onerror=null;
  p.textContent=img.dataset.name||'?';
};
function avatarImg(avatar, name = '') {
  const source = avatarSrc(avatar);
  const nm = esc((name || '?').slice(0, 1) || '?');
  if (!source) return nm;
  // AVATAR-3LEVEL（2026-11-23）：头像文件被清理后，记录失效 URL，避免重复重绘时产生 404 请求风暴。
  if (typeof source === 'string') {
    if (window.MediaCache?.isMissing?.(source)) return nm;
    return `<img src="${esc(source)}" data-name="${nm}" onerror="window.__acAvatarFail(this,false)" alt="">`;
  }
  const thumbBad = avatarFailed(source.thumb) || window.MediaCache?.isMissing?.(source.thumb);
  const origBad = window.MediaCache?.isMissing?.(source.original);
  if (thumbBad && origBad) return nm;
  if (thumbBad) {
    return `<img src="${esc(source.original)}" data-name="${nm}" onerror="window.__acAvatarFail(this,false)" alt="">`;
  }
  return `<img src="${esc(source.thumb)}" data-original-src="${esc(source.original)}" data-name="${nm}" onerror="window.__acAvatarFail(this,true)" alt="">`;
}
function avatarMarkup(name, avatar = '', cls = '') {
  // AVATAR-FALLBACK：记录首字，图片加载失败时由全局 error 监听回退到首字
  return `<span class="avatar ${cls}" data-name="${esc((name || 'Q').slice(0, 1))}">${avatar ? avatarImg(avatar, name) : esc((name || 'Q').slice(0, 1))}</span>`;
}
/** 左上角自己的头像：有自定义图就显示图，没有就还是首字。 */
function renderMyAvatar() {
  const box = $('my-avatar');
  if (!box) return;
  box.innerHTML = state.myAvatar ? avatarImg(state.myAvatar, state.myName || 'A') : esc((state.myName || 'A').slice(0, 1));
}

function conversationKey(message) {
  // 群消息按频道分会话：几千人的群分流靠这个，不然所有区混成一条河。
  if (message.kind === 'group') return groupChannelKey(message.groupId, message.channelId || '');
  if (message.userId === state.myId) {
    if (message.agentId) return `bot:${message.agentId}`;
    // 自己发给好友的：会话按对方账号存（和对方发过来时同一个 key，聊天记录才连得上）
    if (message.peerId && message.peerId !== state.myId) return `friend:${message.peerId}`;
    return `private:${message.peerId || state.myId}`;
  }
  // 别人发来的：Bot 回复走 bot:，真人走 friend:
  if (message.agentId) return `bot:${message.agentId}`;
  return `friend:${message.userId}`;
}
function isMine(message) { return message.fromMe === true || (message.userId === state.myId && !message.fromAgent && !message.agentId); }
function rememberSeen(id) {
  if (!id) return false;
  if (state.seen.has(id)) return true;
  state.seen.add(id);
  if (state.seen.size > 3000) state.seen.delete(state.seen.values().next().value);
  return false;
}
// 会话列表/通知里的一句话摘要：文件显示文件名，比干巴巴的"[文件]"好认。
function previewText(message) {
  if (message?.revoked) return message.revokedByAdmin ? '[消息已被管理员撤回]' : '[消息已撤回]';
  const att = message.attachment;
  if (message.text) return message.text;
  if (att?.kind === 'file') return `[文件] ${att.name || ''}`.trim();
  const multi = Array.isArray(message.attachments) ? message.attachments.filter((a) => a && (a.kind === 'image' || (!a.kind && a.url))).length : 0;
  if (multi > 1) return `[${multi} 张图片]`;
  if (att?.kind === 'image') return '[图片]';
  if (att?.kind === 'video') return '[视频]';
  if (att?.kind === 'audio') return '[语音]';
  return '';
}
// 消息时间：服务端推的是 at，聊天记录里存的是 ts，两个都得认（见下面 messageTime）。
// 一条消息落进会话时永远按时间排好。
// 之前是"谁先到谁排前面"，于是 Bot 主动发的那条如果比历史先到，
// 历史补进来以后就全堆在它下面，看起来像跑到了最上面。
function insertMessage(list, message) {
  const at = messageTime(message);
  let index = list.length;
  if (at > 0) {
    index = list.findIndex((item) => {
      const other = messageTime(item);
      return other > 0 && other > at;
    });
    if (index < 0) index = list.length;
  }
  list.splice(index, 0, message);
  return index;
}
// 兜底：整段按时间稳排（时间相同的保持原顺序，不来回抖）。
function sortMessages(list) {
  return list
    .map((item, order) => ({ item, order, at: messageTime(item) }))
    .sort((a, b) => {
      // 没有时间的排到最后（不能当成 0 排到最前）
      if (!a.at && !b.at) return a.order - b.order;
      if (!a.at) return 1;
      if (!b.at) return -1;
      return (a.at - b.at) || (a.order - b.order);
    })
    .map((entry) => entry.item);
}
function storeMessage(key, message, { retainHistory = false } = {}) {
  if (!state.messages.has(key)) state.messages.set(key, []);
  const messages = state.messages.get(key);
  // 去重：自己发的消息本地先插入一条，服务端广播回来时不能再来一条 —— 两条时间差几百毫秒，
  // 排序时会来回跳，看起来就是"她的回复跑到我上面去了"。
  if (message.id) {
    const dup = messages.find((item) => String(item.id) === String(message.id));
    if (dup) {
      // 用服务端那份的时间补全（本地那份可能没有 ts），但不重复插入
      if (!dup.ts && message.ts) dup.ts = message.ts;
      if (!dup.at && message.at) dup.at = message.at;
      return;
    }
  }
  const previousLast = messages.at(-1);
  const index = insertMessage(messages, message);
  const appended = index === messages.length - 1 &&
    !(previousLast && !messageTime(previousLast) && messageTime(message));
  const evicted = !retainHistory && messages.length > 300 ? messages.shift() : null;
  const change = {messages, message, previousLast, appended, evicted};
  const at = messageTime(message) || Date.now();
  // 2026-11-15：被屏蔽的发送者不更新「最后一条消息」预览，
  //   否则会话列表那一行还挂着对方说的话。
  if (!isMine(message) && isSenderBlocked(message)) return change;
  const previous = state.latest.get(key);
  if (!previous || at >= Number(previous.at || 0)) {
    state.latest.set(key, { text: previewText(message), at, channelId: message.channelId || '', channelName: message.channelName || '', senderKey: senderBlockKey(message) });
  }
  return change;
}

// #59 修复：发送时本地用本机 Date.now() 先画气泡，服务端另用自己的时钟入库并回送
// message-ack{ id, at, chat }。按同一消息 ID 把本地气泡时间对齐服务端时间，再按时间
// 稳排一次 + 保持滚动位置重绘，修「机器人回复排在提问上方」的倒序问题。只改时间字段，
// 附件/引用原样保留；acks 幂等（相同 at 直接跳过），不会重复插入或抖动。
function mergeMessageAck(ack) {
  const id = String((ack && ack.id) || '');
  const at = Number(ack && ack.at) || 0;
  if (!id || !at) return;
  let foundKey = ack.chat || null;
  let box = foundKey ? state.messages.get(foundKey) : null;
  let found = box ? box.find((m) => String(m.id) === id) : null;
  if (!found) {
    for (const [key, arr] of state.messages) {
      const hit = arr.find((m) => String(m.id) === id);
      if (hit) { found = hit; foundKey = key; box = arr; break; }
    }
  }
  if (!found || !box) return;
  if (Number(found.at) === at) return; // 已对齐，幂等跳过
  found.at = at;
  if (!found.ts) found.ts = at;
  const sorted = box.slice().sort((a, b) => messageTime(a) - messageTime(b));
  box.length = 0;
  for (const item of sorted) box.push(item);
  if (foundKey === targetKey()) drawConversation({ keepScroll: true });
}

// QQ 那种语音条：一个喇叭 + 时长，点一下播放。原生 controls 太占地方，
// 而且在窄屏上会把气泡撑到快满宽。
// 这些 Audio 对象是脱离 DOM 的，所以"同一时间只放一条"得自己记着谁在响。
let playingVoice = null;
function voiceElement(attachment) {
  const bubble = document.createElement('button');
  bubble.type = 'button';
  bubble.className = 'voice-bubble';
  bubble.innerHTML = '<svg class="voice-icon" viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M4 9.5h3.2L12 5.6v12.8L7.2 14.5H4z" fill="currentColor"/>'
    + '<path d="M15.4 8.6a4.8 4.8 0 0 1 0 6.8M17.9 6.1a8.3 8.3 0 0 1 0 11.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>'
    + '</svg><span class="voice-duration">0:00</span>';
  const icon = bubble.querySelector('.voice-icon');
  const label = bubble.querySelector('.voice-duration');
  const audio = new Audio(attachment.url);
  audio.preload = 'metadata';
  let duration = Number(attachment.duration) || 0;
  const format = (seconds) => {
    if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
    const total = Math.round(seconds);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };
  const resize = () => {
    // 时长越长气泡越宽，1 秒到 60 秒之间插值，太长就截住。
    const ratio = Math.min(1, Math.max(0.12, duration / 60));
    bubble.style.minWidth = `${72 + Math.round(ratio * 130)}px`;
  };
  if (duration > 0) { label.textContent = format(duration); resize(); }
  const updateDuration = () => {
    // MediaRecorder 的流式 WebM 初次加载可能返回 Infinity，保留录音计时。
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    duration = audio.duration;
    label.textContent = format(duration);
    resize();
  };
  audio.addEventListener('loadedmetadata', updateDuration);
  audio.addEventListener('durationchange', updateDuration);
  // 加载失败才退回「语音」；有存时长的话照常显示长度，别把已知信息弄丢。
  audio.addEventListener('error', () => { if (!duration) label.textContent = '语音'; });
  audio.addEventListener('play', () => { bubble.classList.add('playing'); icon.classList.add('playing'); });
  const stop = () => { bubble.classList.remove('playing'); icon.classList.remove('playing'); };
  audio.addEventListener('pause', () => { if (playingVoice === audio) playingVoice = null; stop(); });
  audio.addEventListener('ended', () => { if (playingVoice === audio) playingVoice = null; stop(); });
  bubble.onclick = () => {
    if (audio.paused) {
      // 同一时间只放一条，别叠在一起。
      if (playingVoice && playingVoice !== audio) playingVoice.pause();
      playingVoice = audio;
      audio.play().catch(() => {
        playingVoice = null;
        label.textContent = '点不开';
      });
    } else audio.pause();
  };
  return bubble;
}

function fileSize(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function fileIcon(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '压缩包';
  if (['doc', 'docx', 'pdf', 'txt', 'md', 'rtf'].includes(ext)) return '文档';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '表格';
  if (['ppt', 'pptx'].includes(ext)) return '演示';
  if (['exe', 'msi', 'apk'].includes(ext)) return '程序';
  if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return '音频';
  if (['mp4', 'mov', 'mkv', 'avi', 'webm'].includes(ext)) return '视频';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return '图片';
  return '文件';
}

// 文件消息：一个卡片，点一下就是下载（浏览器直接走 /files/<hash> 的 attachment）。
function fileElement(attachment) {
  const link = document.createElement('a');
  link.className = 'file-card';
  link.href = attachment.url;
  link.download = attachment.name || '';
  link.rel = 'noopener';
  link.onclick = (e) => {
    if (typeof window.agentChatSaveFile === 'function') {
      e.preventDefault();
      window.agentChatSaveFile({ url: attachment.url, filename: attachment.name || '' }).catch(() => {});
    }
  };
  const icon = document.createElement('span');
  icon.className = 'file-icon';
  icon.textContent = fileIcon(attachment.name);
  const copy = document.createElement('span');
  copy.className = 'file-copy';
  copy.innerHTML = `<b>${esc(attachment.name || '文件')}</b><small>${esc(fileSize(attachment.size) || '点击下载')}</small>`;
  const arrow = document.createElement('span');
  arrow.className = 'file-download';
  arrow.textContent = '↓';
  link.append(icon, copy, arrow);
  return link;
}

function attachmentPreview(attachment) {
  const url = String(attachment?.url || '');
  if (!url) return '';
  if (attachment.thumb) return attachment.thumb;
  if ((!attachment.kind || attachment.kind === 'image') && !url.includes('#agentchat-local-avatar')) {
    const m = url.match(/^(\/media\/[a-zA-Z0-9._-]+)\.(png|jpe?g|gif)([?#].*)?$/i);
    if (m && !/-t128$/i.test(m[1])) {
      return `${m[1]}-${m[2]}-p960.webp${m[3] || ''}`;
    }
  }
  return url;
}

function displayChatImage(image, url) {
  if (window.MediaCache?.displayImage) window.MediaCache.displayImage(image, url);
  else image.src = url;
}

/**
 * 2026-11-20: 图片已失效（媒体被清理或上传失败）时的占位。
 *   原来 onerror 最终变成 null，浏览器渲染成空白块，用户一脸问号。
 */
function brokenImagePlaceholder(attachment, onRetry = null) {
  const canRetry = typeof onRetry === 'function'
    && attachment?.kind !== 'file'
    && !window.MediaCache?.isMissing?.(attachment?.url);
  const box = document.createElement(canRetry ? 'button' : 'div');
  if (canRetry) box.type = 'button';
  box.className = 'message-image-broken' + (canRetry ? ' is-retryable' : '');
  box.textContent = canRetry
    ? '图片加载慢 · 点此重试'
    : (attachment?.kind === 'file' ? '文件已失效' : '图片已失效');
  box.title = canRetry
    ? '网络较慢导致图片暂未加载完，点击重新拉取'
    : '这张图已经不在服务器上了（媒体文件会定期清理）';
  if (canRetry) {
    box.onclick = (event) => {
      event.stopPropagation();
      onRetry();
    };
  }
  return box;
}

function appendRetryParam(url, bust) {
  const s = String(url || '');
  if (!bust || !s || s.startsWith('blob:') || s.startsWith('data:') || s.includes('#agentchat-local-avatar')) return s;
  return s + (s.includes('?') ? '&' : '?') + '_r=' + encodeURIComponent(String(bust));
}

function clearImageLoadingState(image) {
  image.classList.remove('is-loading');
  image.closest?.('.media-grid-cell')?.classList.remove('is-loading');
}

function bindAttachmentImage(image, attachment, onFailure = null, options = {}) {
  const rawPreview = attachmentPreview(attachment);
  const bust = options?.retryBust;
  const preview = appendRetryParam(rawPreview, bust);
  const fullUrl = appendRetryParam(attachment.url, bust);
  const needsBridge = String(rawPreview || '').includes('#agentchat-local-avatar')
    || state.view === 'apibots'
    || state.target?.kind === 'apiBot';
  const hasExplicitLazy = image.loading === 'lazy' && options?.eager === undefined;
  const eager = options?.eager !== undefined ? options.eager !== false : !hasExplicitLazy;
  image.loading = eager ? 'eager' : 'lazy';
  image.decoding = 'async';
  try { image.fetchPriority = eager ? 'high' : 'low'; } catch { /* ignore */ }
  const cached = (!bust && !needsBridge)
    ? (window.MediaCache?.peek?.(rawPreview) || window.MediaCache?.peek?.(attachment?.url) || '')
    : '';
  if (!cached) {
    image.classList.add('is-loading');
    image.closest?.('.media-grid-cell')?.classList.add('is-loading');
  }
  image.addEventListener('load', () => {
    clearImageLoadingState(image);
    const c = $('chat');
    if (c?.contains(image) && state.userNearBottom !== false) c.scrollTop = c.scrollHeight;
  }, { once: true });
  const failClean = (event) => {
    clearImageLoadingState(image);
    if (typeof onFailure === 'function') onFailure(event);
  };
  const handleErr = rawPreview === attachment.url ? failClean : () => {
    image.onerror = failClean;
    if (needsBridge) displayChatImage(image, fullUrl);
    else image.src = fullUrl;
  };
  image.onerror = handleErr;
  if (cached) image.src = cached;
  else if (needsBridge) displayChatImage(image, preview);
  else image.src = preview;
}

function mediaElement(attachment, options = {}) {
  if (!attachment?.url) return null;
  if (attachment.kind === 'file') return fileElement(attachment);
  if (attachment.kind === 'video') {
    // 消息里只放一个封面，点开在独立弹窗里播。
    // 直接在消息列表里播的话，来一条新消息触发重绘就会把播放器销毁、视频从头开始。
    const box = document.createElement('button');
    box.type = 'button';
    box.className = 'video-thumb';
    box.innerHTML = '<span class="video-play">▶</span><span class="video-label">视频</span>';
    box.onclick = (event) => { event.stopPropagation(); openVideoPlayer(attachment); };
    return box;
  }
  if (attachment.kind === 'audio') return voiceElement(attachment);
  const image = document.createElement('img');
  image.alt = '图片'; image.className = 'message-image';
  // 2026-11-10：表情包缩小显示（方形贴纸用 280x340 太占地方）
  if (attachment.name === STICKER_MARK) image.classList.add('message-sticker');
  // 2026-11-20：最终加载失败时换成可见的占位，而不是留个空白块；瞬时慢网允许点击重试
  bindAttachmentImage(image, attachment, () => {
    const box = brokenImagePlaceholder(attachment, () => {
      const fresh = mediaElement(attachment, { eager: true, retryBust: Date.now() });
      if (fresh && box.isConnected) box.replaceWith(fresh);
    });
    if (image.isConnected) image.replaceWith(box);
  }, options);
  image.onclick = (event) => { event.stopPropagation(); openImageViewer(attachment); };
  // 右键/长按交给外层消息处理：图片消息也能引用、转发、撤回。
  return image;
}

function mediaGridCellElement(attachment, options = {}) {
  const cell = document.createElement('button');
  cell.type = 'button';
  cell.className = 'media-grid-cell';
  const img = document.createElement('img');
  img.alt = '图片';
  cell.append(img);
  bindAttachmentImage(img, attachment, () => {
    const box = brokenImagePlaceholder(attachment, () => {
      const fresh = mediaGridCellElement(attachment, { eager: true, retryBust: Date.now() });
      if (box.isConnected) box.replaceWith(fresh);
    });
    if (img.isConnected && img.parentElement) img.parentElement.replaceWith(box);
  }, options);
  cell.onclick = () => openImageViewer(attachment);
  return cell;
}

// ── 消息收藏（2026-11-07）────────────────────────────────────────
// 只保存在本机 localStorage，不上传、不占服务器空间。
const BOOKMARK_KEY = 'agent-chat-message-bookmarks';
let bookmarkSet = new Set();
try { bookmarkSet = new Set(JSON.parse(localStorage.getItem(BOOKMARK_KEY) || '[]')); } catch { bookmarkSet = new Set(); }
function saveBookmarks() {
  try { localStorage.setItem(BOOKMARK_KEY, JSON.stringify([...bookmarkSet].slice(-2000))); } catch { /* 本地满了就算了 */ }
}
function toggleMessageBookmark(message) {
  const id = String(message.id || '');
  if (!id) return;
  if (bookmarkSet.has(id)) {
    bookmarkSet.delete(id);
    show('status', '已取消收藏');
  } else {
    let records = {};
    try { records = JSON.parse(localStorage.getItem('agent-chat-bookmark-records') || '{}') || {}; } catch { records = {}; }
    records[id] = {
      id, text: String(message.text || '').slice(0, 500),
      senderName: message.senderName || '', at: Number(message.at || message.ts || Date.now()),
      attachment: message.attachment ? { kind: message.attachment.kind || 'image', url: message.attachment.url || '', name: message.attachment.name || '' } : null,
      chatName: state.target.name || ''
    };
    try { localStorage.setItem('agent-chat-bookmark-records', JSON.stringify(records).slice(0, 1800000)); } catch { /* 忽略 */ }
    bookmarkSet.add(id);
    show('status', '已收藏这条消息');
  }
  saveBookmarks();
  document.body.classList.toggle('has-bookmarks', bookmarkSet.size > 0);
}
function renderBookmarks() {
  const box = $('bookmark-list');
  if (!box) return;
  box.replaceChildren();
  let records = {};
  try { records = JSON.parse(localStorage.getItem('agent-chat-bookmark-records') || '{}'); } catch { records = {}; }
  const list = [...bookmarkSet].map((id) => records[id]).filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0));
  if (!list.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '还没有收藏。右键或长按一条消息，选择「收藏这条消息」。';
    box.append(empty);
    return;
  }
  for (const item of list) {
    const row = document.createElement('article');
    row.className = 'bookmark-row';
    const head = document.createElement('div');
    head.className = 'bookmark-head';
    const who = document.createElement('b');
    who.textContent = item.senderName || '消息';
    const when = document.createElement('small');
    when.textContent = item.at ? new Date(item.at).toLocaleString() : '';
    head.append(who, when);
    // 2026-11-15: 收藏里的图片要真的显示出来。
    //   原来只写一行 [图片/文件]，用户以为"收藏的图片坏了/地址不可用"。
    const attach = item.attachment && item.attachment.url ? item.attachment : null;
    if (attach && (attach.kind === 'image' || !attach.kind)) {
      const thumb = document.createElement('img');
      thumb.className = 'bookmark-thumb';
      thumb.loading = 'lazy';
      thumb.alt = attach.name || '收藏的图片';
      bindAttachmentImage(thumb, attach, () => {
        thumb.replaceWith(Object.assign(document.createElement('span'), {
          className: 'bookmark-broken',
          textContent: '[图片已失效]'
        }));
      });
      thumb.onclick = () => {
        if (typeof openImageViewer === 'function') openImageViewer(attach);
      };
      row.append(thumb);
    }
    const text = document.createElement('p');
    text.textContent = item.text || (item.attachment ? (attach ? '' : '[文件]') : '');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'bookmark-remove';
    remove.textContent = '取消收藏';
    remove.onclick = () => {
      bookmarkSet.delete(String(item.id));
      saveBookmarks();
      renderBookmarks();
    };
    row.append(head, text, remove);
    box.append(row);
  }
}
function messageTime(message) { return Number(message.ts || message.at || 0); }
function canRevoke(message) {
  if (message.revoked) return false;
  if (window.__revokeDebug) {
    const g = state.groups.find((x) => x.id === state.target.id);
    console.log('[canRevoke]', JSON.stringify({
      myId: state.myId, targetKind: state.target.kind, targetId: state.target.id,
      groupFound: !!g, groupOwner: g?.ownerId, admins: g?.admins,
      isMine: isMine(message), senderName: message.senderName
    }));
  }
  // 群主/管理员：群里任何人的消息都能撤（不限两分钟）
  if (state.target.kind === 'group') {
    const group = state.groups.find((g) => g.id === state.target.id);
    if (group) {
      const isOwner = group.ownerId === state.myId;
      const isAdmin = isOwner || (group.admins || []).includes(state.myId);
      if (isAdmin) return true;
    }
  }
  // 普通人：只能撤自己两分钟内的
  return isMine(message) && Date.now() - messageTime(message) <= 2 * 60 * 1000;
}

/**
 * 点引用块跳回原消息（2026-11-05）
 * 原消息可能还没加载（历史只翻了最近 60 条）：一边往前翻页一边找，找到再滚过去闪一下。
 */
async function jumpToQuotedMessage(messageId) {
  const id = String(messageId || '');
  if (!id) return false;
  const key = targetKey();
  const find = () => {
    const box = $('chat');
    if (!box) return null;
    for (const node of box.querySelectorAll('.message[data-id]')) {
      if (node.dataset.id === id) return node;
    }
    return null;
  };
  let target = find();
  // 不在当前 DOM 里：可能还没翻到那一页，继续往前翻（最多 20 页）
  for (let i = 0; !target && i < 20; i += 1) {
    if (state.historyMore.get(key) === false) break;
    const beforeCount = (state.messages.get(key) || []).length;
    await loadOlder();
    if ((state.messages.get(key) || []).length === beforeCount) break;
    target = find();
  }
  if (!target) {
    show('status', '这条原消息太久远了，还没翻到');
    return false;
  }
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  try {
    target.animate(
      [
        { boxShadow: '0 0 0 0 rgba(64,132,255,0)' },
        { boxShadow: '0 0 0 3px rgba(64,132,255,.55)' },
        { boxShadow: '0 0 0 0 rgba(64,132,255,0)' }
      ],
      { duration: 1200, easing: 'ease-out' }
    );
  } catch { /* 老内核不支持就算了 */ }
  return true;
}

// 2026-11-14：屏蔽功能 —— 判断这条消息的发送者是否被自己屏蔽
function senderBlockKey(message) {
  if (!message) return '';
  if (message.agentId) return 'bot:' + message.agentId;
  if (message.userId) return 'user:' + message.userId;
  return '';
}
function isSenderBlocked(message) {
  const key = senderBlockKey(message);
  return !!(key && state.blockedSenders.has(key));
}
// 保存屏蔽名单
function saveBlockedSenders() {
  try { localStorage.setItem('agent-chat-blocked-senders', JSON.stringify([...state.blockedSenders])); } catch { /* 忽略 */ }
}
// 屏蔽 / 解除
function setSenderBlocked(key, blocked) {
  if (!key) return;
  if (blocked) state.blockedSenders.add(key);
  else state.blockedSenders.delete(key);
  saveBlockedSenders();
  // 2026-11-15：屏蔽时把这个人的会话未读清零。
  //   屏蔽 key 是 user:<id>，会话 key 是 friend:<id> —— 两种都要清。
  if (blocked) {
    const parts = String(key).split(':');
    const kind = parts[0];
    const id = parts.slice(1).join(':');
    const keys = kind === 'bot'
      ? ['bot:' + id]
      : ['friend:' + id, 'user:' + id];
    let dirty = false;
    for (const k of keys) {
      if (state.unread.has(k)) { state.unread.delete(k); dirty = true; }
    }
    if (dirty) { try { refreshUnreadBadge(); } catch { /* 忽略 */ } }
  }
  // 立刻重绘当前会话
  try { if (typeof renderChat === 'function') renderChat(); } catch { /* 忽略 */ }
  try { renderMembers(); } catch { /* 忽略 */ }
}

// 2026-11-29 长文展开状态持久化（fb_20738c2f）：重绘/流式/新消息后保持展开，不跳回折叠
const expandedMessageIds = new Set();
function messageExpandKey(message) {
  if (!message) return '';
  if (message.id) return String(message.id);
  if (message.clientId) return String(message.clientId);
  // 2026-12-02 (#44b): stable fallback key so expand state survives redraws.
  return `${targetKey()}:${message.ts || message.at || 0}:${message.senderId || message.senderName || ''}:${String(message.text || '').slice(0, 48)}`;
}

function renderParenAsideText(el, raw) {
  const text = String(raw || '');
  el.textContent = '';
  const re = /(\([^()\n]{1,300}\)|（[^（）\n]{1,300}）)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    const span = document.createElement('span');
    span.className = 'paren-aside';
    span.textContent = m[0];
    el.appendChild(span);
    last = m.index + m[0].length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}
window.renderParenAsideText = renderParenAsideText;

function formatInnerThoughtDisplay(raw) {
  let clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  while ((clean.startsWith('（') && clean.endsWith('）') && !clean.slice(1, -1).includes('）'))
    || (clean.startsWith('(') && clean.endsWith(')') && !clean.slice(1, -1).includes(')'))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean ? '（' + clean + '）' : '';
}
window.formatInnerThoughtDisplay = formatInnerThoughtDisplay;

function messageElement(message, options = {}) {
  const mine = isMine(message);
  // 2026-11-14：被屏蔽的发送者，消息直接不渲染
  if (!mine && isSenderBlocked(message)) return null;
  const element = document.createElement('div');
  const isGroupBotMsg = !mine && state.target.kind === 'group' && Boolean(message.agentId);
  element.className = `message ${mine ? 'mine' : 'theirs'}${message.revoked ? ' revoked' : ''}${isGroupBotMsg ? ' is-bot-msg' : ''}`;
  if (message.id) element.dataset.id = String(message.id);
  if (message.revoked) {
    const revokeText = message.revokedByAdmin
      ? `该消息已被管理员「${esc(message.revokedBy || '管理员')}」撤回`
      : (isMine(message) ? '你撤回了一条消息' : `${esc(message.senderName || '对方')}撤回了一条消息`);
    element.innerHTML = `<div class="message-body"><div class="bubble revoked-bubble">${revokeText}</div></div>`;
    return element;
  }
  const avatar = isMine(message) ? state.myAvatar : (message.senderAvatar || (message.agentId ? agentById(message.agentId)?.avatar : ''));
  // @ 列表：每个名字单独一个高亮块，中间用空格分开，不再粘成一串
  const mentionText = Array.isArray(message.mentions) && message.mentions.length
    ? message.mentions.map((id) => `<span class="mention-tag">@${esc(agentById(id)?.name || 'Bot')}</span>`).join(' ')
    : '';
  const edited = message.editedAt ? '<span class="edited-tag">已编辑</span>' : '';
  // 2026-11-14：群消息里显示发送者头衔
  const senderTitle = (() => {
    if (mine || state.target.kind !== 'group') return '';
    const g = state.groups.find((it) => it.id === state.target.id);
    if (!g) return '';
    const key = message.agentId || message.userId;
    return key ? ((g.titles || {})[key] || '') : '';
  })();
  // FLASH-FIX：仅新到达的消息播一次入场动画，重绘重建的旧消息不闪。
  if (message.__fresh) { element.classList.add('msg-new'); delete message.__fresh; setTimeout(() => element.classList.remove('msg-new'), 400); }
  element.innerHTML = `<div class="avatar-wrap">${avatarMarkup(message.senderName, avatar)}</div><div class="message-body"><div class="message-meta">${mine ? mentionText : `${message.agentId ? botBadge() : ''}${isGroupBotMsg ? `<span class="sender-name bot-sender-name">${esc(message.senderName || 'Agent')}</span>` : esc(message.senderName || 'Agent')}${senderTitle ? `<em class="sender-title">${esc(senderTitle)}</em>` : ''}`}${edited}</div><div class="bubble"></div></div>`;
  // 详情面板（2026-11-05）：本地 Bot 和 API Bot 都要能打开。
  // 之前只认 agentById()（本地 Agent），API Bot 不在 state.agents 里，
  // 整个绑定被跳过；而且 kind 写死 'local'，类型也不对。
  // API Bot 会话的 target.kind 是 'apiBot'，本地 Bot 是 'bot'，两种都算
  const isBotChat = state.target.kind === 'bot' || state.target.kind === 'apiBot';
  const dataBotId = message.agentId || (!mine && isBotChat ? state.target.id : '');
  if (dataBotId) {
    const apiBot = (window.apiBotState?.bots || []).find((b) => b.id === dataBotId);
    const localAgent = agentById(dataBotId);
    const botInfo = apiBot
      ? { kind: 'api', name: apiBot.name }
      : (localAgent ? { kind: 'local', name: localAgent.name } : null);
    if (botInfo) {
      const avatarWrap = element.querySelector('.avatar-wrap');
      if (avatarWrap) {
        avatarWrap.title = '右键打开详情面板';
        // 2026-11-22：右键头像直接能改 Bot 设置（用户反馈原来藏在多层菜单里找不到人设/上下文入口）
        avatarWrap.oncontextmenu = (event) => {
          const items = [{
            label: '打开详情面板',
            onClick: () => openBotDataPanel(botInfo.kind, dataBotId, botInfo.name || message.senderName),
          }];
          if (botInfo.kind === 'api' && typeof window.openApiBotEdit === 'function') {
            items.unshift({ label: '⚙ 编辑 Bot 设置（人设 / 上下文）', onClick: () => window.openApiBotEdit((window.apiBotState?.bots || []).find((b) => b.id === dataBotId)) });
          }
          showContextMenu(event, items);
        };
      }
    }
  }
  const sentAt=Number(message.at||message.ts);if(Number.isFinite(sentAt)&&sentAt>0){const stamp=document.createElement('time');stamp.className='message-time';stamp.dateTime=new Date(sentAt).toISOString();stamp.textContent=new Date(sentAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});stamp.title=new Date(sentAt).toLocaleString();element.querySelector('.message-meta').append(stamp);}
  // 「+1」：别人发的话，点一下就原样再发一遍（QQ 那种复读）
  const bubbleForPlus = element.querySelector('.bubble');
  if (bubbleForPlus && !mine && canPlusOne(message)) {
    const plus = document.createElement('button');
    plus.type = 'button';
    plus.className = 'message-plusone';
    plus.textContent = '+1';
    plus.title = '发一样的话';
    plus.onclick = (event) => { event.stopPropagation(); plusOneMessage(message); };
    // 放进气泡所在的容器，跟气泡同一行末尾，不再绝对定位飘在角落
    bubbleForPlus.parentElement.appendChild(plus);
  }
  const innerThoughtText = !mine && !message.revoked && message.innerThought
    ? formatInnerThoughtDisplay(message.innerThought)
    : '';
  if (innerThoughtText) {
    const thoughtEl = document.createElement('div');
    thoughtEl.className = 'inner-thought-aside';
    thoughtEl.textContent = innerThoughtText;
    element.querySelector('.message-body')?.append(thoughtEl);
  }
  // 2026-11-17：消息点赞条（挂在气泡下面）
  try {
    const bar = renderReactionBar(message);
    if (bar && element.querySelector('.message-body')) {
      element.querySelector('.message-body').append(bar);
    }
  } catch { /* 忽略 */ }

  if (message.quote) {
    const quote = document.createElement('div');
    quote.className = 'message-quote';
    quote.textContent = (message.quote.senderName || '消息') + '：' + (message.quote.text || (message.quote.attachment ? '[图片/文件]' : ''));
    // 点引用跳回原消息（2026-11-05）：有 id 才挂，老记录没有 id 就保持纯展示。
    if (message.quote.id) {
      quote.classList.add('message-quote-link');
      quote.dataset.quoteId = String(message.quote.id);
      quote.title = '点击跳回这条引用';
      quote.setAttribute('role', 'button');
      quote.tabIndex = 0;
      quote.style.cursor = 'pointer';
      quote.onclick = (event) => { event.stopPropagation(); jumpToQuotedMessage(message.quote.id); };
      quote.onkeydown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          jumpToQuotedMessage(message.quote.id);
        }
      };
    }
    element.querySelector('.message-body').prepend(quote);
  }
  // 群聊里点/右键群友头像：看资料、私聊、禁言（Nono 2026-10-31）。
  // 群消息的 userId 就是发言人；Bot 发言的 userId 是它主人，所以 Bot 消息不挂这个入口。
  // 从 /api/history 拉回来的旧消息只有 fromMe，没有 userId；群聊里按说话人名字反查一下，
  // 不然只有刚刚实时收到的那条能点开头像。
  if (!message.agentId && !message.fromMe && message.senderName) {
    const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
    if (group) {
      const hit = (group.members || []).find((item) => item.displayName === message.senderName);
      if (hit) message.userId = hit.id;
    }
  }
  // Bot 消息也要挂入口：之前这里写了 !message.agentId，导致群里点 Bot 头像完全没反应。
  if (!mine && state.target.kind === 'group' && (message.agentId || (message.userId && message.userId !== state.myId))) {
    const wrap = element.querySelector('.avatar-wrap');
    if (wrap) {
      wrap.classList.add('clickable');
      wrap.title = '查看资料';
      wrap.oncontextmenu = (event) => {
        const group = state.target.kind === 'group'
          ? state.groups.find((item) => item.id === state.target.id)
          : null;
        if (group) {
          // Bot 消息的 userId 是主人，@ 的目标要用 agentId
          const isBot = !!message.agentId;
          const targetId = isBot ? message.agentId : message.userId;
          const bot = isBot ? (group.agents || []).find((item) => item.id === message.agentId) : null;
          const member = !isBot ? (group.members || []).find((item) => item.id === message.userId) : null;
          const name = bot?.name || member?.displayName || message.senderName || '群友';
          if (targetId) {
            const items = [{ label: '＠ ' + name, onClick: () => mentionMember(targetId, name) }];
            // 2026-11-14：屏蔽此人（含 Bot）
            const blockKey = isBot ? ('bot:' + targetId) : ('user:' + targetId);
            const blocked = state.blockedSenders.has(blockKey);
            items.push({
              label: blocked ? ('解除屏蔽 ' + name) : ('屏蔽 ' + name + ' 的消息'),
              onClick: () => {
                setSenderBlocked(blockKey, !blocked);
                show('status', (blocked ? '已解除屏蔽：' : '已屏蔽：') + name);
              }
            });
            // Bot 和真人一样能看资料
            items.push({
              label: '查看资料',
              onClick: () => {
                if (isBot) {
                  const info = memberCardContext(message.agentId);
                  if (info && (info.bot || info.member)) openMemberCard(message.agentId);
                  else openFallbackBotCard(message);
                } else {
                  openMemberCard(message.userId);
                }
              }
            });
            showContextMenu(event, items);
            return;
          }
        }
        openMemberCard(message.userId, event);
      };
      wrap.onclick = () => {
        // Bot 消息：优先用 agentId 打开 Bot 资料卡；找不到就退回主人资料
        if (message.agentId) {
          const info = memberCardContext(message.agentId);
          if (info && (info.bot || info.member)) openMemberCard(message.agentId);
          else openFallbackBotCard(message);
        } else {
          openMemberCard(message.userId);
        }
      };

      // ── 手机端长按头像：@ 这个人（手机没有右键）──
      // 只有群聊才有意义；好友私聊点 @ 没对象。
      let avatarHoldTimer = null;
      let avatarMoved = false;
      wrap.addEventListener('touchstart', (event) => {
        if (event.touches.length !== 1) return;
        if (state.target.kind !== 'group') return;
        avatarMoved = false;
        const touch = event.touches[0];
        avatarHoldTimer = setTimeout(() => {
          avatarHoldTimer = null;
          if (avatarMoved) return;
          // 长按触发：@ 这个人
          try { if (window.AgentChatBridge?.vibrate) window.AgentChatBridge.vibrate(18); else navigator.vibrate?.(18); } catch { /* 忽略 */ }
          const group = state.groups.find((item) => item.id === state.target.id);
          if (!group) return;
          const isBot = !!message.agentId;
          const targetId = isBot ? message.agentId : message.userId;
          const bot = isBot ? (group.agents || []).find((item) => item.id === message.agentId) : null;
          const member = !isBot ? (group.members || []).find((item) => item.id === message.userId) : null;
          const name = bot?.name || member?.displayName || message.senderName || '群友';
          if (targetId) mentionMember(targetId, name);
        }, 550);
      }, { passive: true });

      wrap.addEventListener('touchmove', () => { avatarMoved = true; }, { passive: true });
      for (const name of ['touchend', 'touchcancel']) {
        wrap.addEventListener(name, () => {
          if (avatarHoldTimer) { clearTimeout(avatarHoldTimer); avatarHoldTimer = null; }
        }, { passive: true });
      }
    }
  }
  const bubble = element.querySelector('.bubble');
  if (message.text) {
    const text = document.createElement('div');
    text.className = 'message-text';
    renderParenAsideText(text, message.text);
    // 长文折叠：超过 12 行或 500 字就先收起，点"展开"再看全文，避免刷屏
    if (message.text.length > 500 || message.text.split('\n').length > 12) {
      const expandKey = messageExpandKey(message);
      const isExpanded = Boolean(expandKey && expandedMessageIds.has(expandKey));
      if (!isExpanded) text.classList.add('is-collapsed');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'message-text-toggle';
      toggle.textContent = isExpanded ? '收起' : '展开全文';
      toggle.onclick = (event) => {
        event.stopPropagation();
        const collapsed = text.classList.toggle('is-collapsed');
        if (expandKey) {
          if (collapsed) expandedMessageIds.delete(expandKey);
          else expandedMessageIds.add(expandKey);
        }
        toggle.textContent = collapsed ? '展开全文' : '收起';
      };
      bubble.append(text, toggle);
    } else {
      bubble.append(text);
    }
  }
  // 多图（2026-11-04）：一条消息里可以带多张图，排成九宫格。
  const attList = Array.isArray(message.attachments) && message.attachments.length
    ? message.attachments
    : (message.attachment ? [message.attachment] : []);
  // 2026-11-19：附件还在上传时（url 是本地 blob），标记一下，别让用户以为发丢了。
  const _anyPending = attList.some((a) => a && (a.pendingUpload === true || String(a.url || '').startsWith('blob:')));
  if (attList.length > 1 && attList.every((a) => a && (a.kind === 'image' || (!a.kind && a.url)))) {
    const grid = document.createElement('div');
    grid.className = 'message-media-grid';
    // 2 张并排，3 张以上三列
    grid.classList.add(attList.length === 2 ? 'cols-2' : 'cols-3');
    for (const att of attList) {
      grid.append(mediaGridCellElement(att, options));
    }
    bubble.append(grid);
  } else {
    const media = mediaElement(message.attachment, options);
    if (media) bubble.append(media);
  }
  if (_anyPending) {
    const tip = document.createElement('div');
    tip.className = 'attachment-pending-tip';
    tip.textContent = '图片上传中…';
    bubble.append(tip);
  }
  if (!bubble.childNodes.length) return null;

  // 发送时间：别人（theirs）右下角，自己（mine）左下角
  {
    const at = Number(message.ts || message.at || 0);
    if (at > 0) {
      const time = document.createElement('time');
      time.className = 'message-time';
      time.dateTime = new Date(at).toISOString();
      time.textContent = formatMessageTime(at);
      bubble.append(time);
    }
  }
  const openMessageMenu = (event) => {
    const items = [];
    if (message.text) items.push({ label: '复制文字', onClick: async () => { show('status', await copyText(message.text) ? '文字已复制' : '复制失败'); } });
    const imgList = Array.isArray(message.attachments) && message.attachments.length
      ? message.attachments
      : (message.attachment ? [message.attachment] : []);
    const imgs = imgList.filter((a) => a && (a.kind === 'image' || (!a.kind && a.url)));
    if (imgs.length > 1) {
      items.push({ label: `查看全部 ${imgs.length} 张`, onClick: () => openImageViewer(imgs[0]) });
      items.push({ label: '全部保存', onClick: async () => { for (const a of imgs) await downloadImage(a); } });
    } else if (imgs.length === 1) {
      items.push({ label: '查看原图', onClick: () => openImageViewer(imgs[0]) });
      items.push({ label: '保存图片', onClick: () => downloadImage(imgs[0]) });
      items.push({ label: '收藏为表情包', onClick: (event) => collectSticker(event, imgs[0].url) });
    }
    items.push({ label: bookmarkSet.has(String(message.id)) ? '取消收藏这条消息' : '收藏这条消息', onClick: () => toggleMessageBookmark(message) });
    if (['group','friend','bot','apiBot'].includes(state.target.kind)) items.push({ label: '引用', onClick: () => quoteMessage(message) });
    items.push({ label: '转发', onClick: () => openForwardPicker(message) });
    // 2026-11-17：加表情（右键/长按才出现，不占界面）
    items.push({ separator: true });
    items.push({ label: '加表情', onClick: (event) => openReactionPickerAt(message, event) });

    // 群里的 Bot 消息：群主/管理员可以直接管这个 Bot（Nono: bot不能禁言和移出）
    if (state.target.kind === 'group' && message.agentId) {
      const group = state.groups.find((item) => item.id === state.target.id);
      const bot = (group?.agents || []).find((item) => item.id === message.agentId);
      const isOwner = group?.ownerId === state.myId;
      const isAdmin = isOwner || (group?.admins || []).includes(state.myId);
      const ownsBot = bot?.ownerId === state.myId;
      if (group && bot && (isAdmin || ownsBot)) {
        items.push({ separator: true });
        if (bot.muted) {
          items.push({
            label: '解除这个 Bot 的禁言',
            onClick: async () => {
              await groupAction(group.id, 'unmute', bot.id);
              show('status', `${bot.name} 已解除禁言`);
            }
          });
        } else {
          items.push({
            label: '禁言这个 Bot',
            onClick: async () => {
              const seconds = await pickMuteDuration(bot.name);
              if (seconds) {
                await groupAction(group.id, 'mute', bot.id, seconds);
                show('status', `${bot.name} 已禁言`);
              }
            }
          });
        }
        if (isAdmin || ownsBot) {
          items.push({
            label: '把这个 Bot 移出群',
            danger: true,
            onClick: async () => {
              const yes = await confirmAction({
                title: '移出群聊',
                message: `确定把「${bot.name}」移出「${group.name}」吗？Bot 本身不会被删除。`,
                okText: '移出'
              });
              if (yes) {
                await groupAction(group.id, 'remove', bot.id);
                show('status', `${bot.name} 已移出群`);
              }
            }
          });
        }
      }
    }
    if (mine) {
      items.push({ label: '编辑', onClick: () => openEdit(message) });
    }
    // 撤回：不只自己发的 —— 群主/管理员也能撤别人的（canRevoke 里判断）
    if (canRevoke(message)) {
      items.push({
        label: mine ? '撤回' : '撤回这条（管理员）',
        danger: true,
        onClick: () => revokeMessage(message)
      });
    }
    showContextMenu(event, items);
  };
  element.oncontextmenu = openMessageMenu;

  // 长按消息（手机）：图片或气泡都弹出完整菜单，图片消息同样能引用/撤回。
  let holdTimer = null;
  element.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    holdTimer = setTimeout(() => {
      holdTimer = null;
      showContextMenu(
        { clientX: touch.clientX, clientY: touch.clientY, preventDefault() {}, stopPropagation() {} },
        []
      );
      openMessageMenu({ clientX: touch.clientX, clientY: touch.clientY, preventDefault() {}, stopPropagation() {} });
    }, 550);
  }, { passive: true });
  for (const name of ['touchend', 'touchmove', 'touchcancel']) {
    element.addEventListener(name, () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } }, { passive: true });
  }
  return element;
}

// Agent Chat 1.4：消息操作与输入体验。
// ── 图片查看器：缩放 / 平移 ─────────────────────────────
const imageViewer = {
  scale: 1, min: 0.1, max: 8, x: 0, y: 0,
  dragging: false, startX: 0, startY: 0, originX: 0, originY: 0,
};

function viewerApply() {
  const img = $('image-viewer-img');
  if (!img) return;
  img.style.transform = `translate(${imageViewer.x}px, ${imageViewer.y}px) scale(${imageViewer.scale})`;
  img.style.cursor = imageViewer.scale > 1 ? (imageViewer.dragging ? 'grabbing' : 'grab') : 'default';
  const label = $('image-viewer-scale');
  if (label) label.textContent = Math.round(imageViewer.scale * 100) + '%';
}

function viewerFit() {
  const img = $('image-viewer-img');
  if (!img) return;
  imageViewer.scale = 1;
  imageViewer.x = 0;
  imageViewer.y = 0;
  img.style.maxWidth = '100%';
  img.style.maxHeight = '100%';
  viewerApply();
}

function viewerSetScale(next) {
  const img = $('image-viewer-img');
  if (!img) return;
  imageViewer.scale = Math.min(imageViewer.max, Math.max(imageViewer.min, next));
  if (imageViewer.scale > 1) {
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
  }
  viewerApply();
}

/**
 * 收集当前会话里所有的图片附件，用于查看器左右翻页。
 * 返回 [{ url, name }...]，按消息顺序。
 */
function collectConversationImages() {
  const key = targetKey();
  const list = state.messages.get(key) || [];
  const images = [];
  const seen = new Set();
  // 2026-11-10 修复（群友反馈"左右箭头顺序乱"）：
  //   原来只读 m.attachment（单附件），而多图消息存的是 m.attachments（数组）。
  //   结果多图消息里的图一张都收集不到，点开任意一张都被 unshift 到最前面，
  //   索引永远是 0，左右翻页看起来就是乱的。
  //   现在两种都读，按消息顺序 + 消息内附件顺序展开，并去重。
  const push = (a) => {
    if (!a?.url) return;
    const isImage = a.kind === 'image' || (!a.kind && /^image\//.test(a.type || ''));
    if (!isImage) return;
    const sig = a.url + '|' + (a.name || '');
    if (seen.has(sig)) return;
    seen.add(sig);
    images.push({ ...a, name: a.name || '图片' });
  };
  for (const m of list) {
    if (Array.isArray(m.attachments) && m.attachments.length) {
      for (const a of m.attachments) push(a);
    } else {
      push(m.attachment);
    }
  }
  return images;
}

function openImageViewer(attachment, options = {}) {
  // 记住当前查看的图片在整个会话图片列表里的位置，方便左右翻
  const images = collectConversationImages();
  let index = images.findIndex((x) => x.url === attachment.url);
  if (index < 0) {
    // 2026-11-10：找不到说明这张图不在当前会话列表里（转发/引用/已删除）。
    // 原来 unshift 到最前面会让索引变 0，用户点第 3 张却从第 1 张开始翻 —— 看起来就是"顺序乱"。
    // 现在把这张图追加到末尾，索引指向它自己，翻页仍然从正确位置开始。
    images.push({ ...attachment, name: attachment.name || '图片' });
    index = images.length - 1;
  }
  imageViewer.images = images;
  imageViewer.index = index;
  showViewerImage(index);
  $('image-viewer-save').onclick = () => downloadImage(images[index] || attachment);
  openDialog('image-viewer-dialog');
  updateViewerPager();
}

/** 切到第 n 张图（循环） */
let viewerPreview, viewerLoadStatus;
function showViewerImage(n) {
  const images = imageViewer.images || [];
  if (!images.length) return;
  const total = images.length;
  const index = ((n % total) + total) % total;
  imageViewer.index = index;
  const item = images[index];
  const img = $('image-viewer-img');
  if (!viewerPreview) {
    viewerPreview = document.createElement('img');
    viewerPreview.alt = '';
    viewerPreview.setAttribute('aria-hidden', 'true');
    viewerPreview.decoding = 'async';
    viewerPreview.style.pointerEvents = 'none';
    viewerPreview.onerror = () => { viewerPreview.hidden = true; };
    viewerLoadStatus = document.createElement('button');
    viewerLoadStatus.type = 'button';
    viewerLoadStatus.style.cssText = 'position:absolute;right:12px;bottom:16px;z-index:5;font-size:12px;';
    viewerLoadStatus.setAttribute('aria-live', 'polite');
    viewerLoadStatus.onclick = () => showViewerImage(imageViewer.index);
    img.before(viewerPreview);
    img.after(viewerLoadStatus);
  }

  // 切图时重置缩放和位移
  imageViewer.scale = 1;
  imageViewer.x = 0;
  imageViewer.y = 0;
  viewerApply();

  const preview = attachmentPreview(item);
  viewerPreview.removeAttribute('src');
  viewerPreview.hidden = preview === item.url;
  if (!viewerPreview.hidden) {
    const cachedPreview = window.MediaCache?.peek?.(preview);
    if (cachedPreview) viewerPreview.src = cachedPreview;
    else displayChatImage(viewerPreview, preview);
  }
  viewerLoadStatus.hidden = false;
  viewerLoadStatus.disabled = true;
  viewerLoadStatus.textContent = '正在加载原图…';
  img.onload = () => {
    viewerPreview.hidden = true;
    viewerLoadStatus.hidden = true;
    viewerFit();
  };
  img.onerror = () => {
    viewerLoadStatus.disabled = false;
    viewerLoadStatus.textContent = '原图加载失败 · 重试';
  };
  img.removeAttribute('src');
  img.decoding = 'async';
  img.fetchPriority = 'high';
  const cachedFull = window.MediaCache?.peek?.(item.url);
  if (cachedFull) img.src = cachedFull;
  else displayChatImage(img, item.url);
  $('image-viewer-title').textContent = item.name || '查看原图';
  $('image-viewer-save').onclick = () => downloadImage(item);
  viewerFit();
  updateViewerPager();
}

/** 更新页码/按钮状态 */
function updateViewerPager() {
  const total = (imageViewer.images || []).length;
  const pager = $('image-viewer-pager');
  if (!pager) return;
  if (total <= 1) { pager.classList.add('hidden'); return; }
  pager.classList.remove('hidden');
  const label = $('image-viewer-page');
  if (label) label.textContent = `${imageViewer.index + 1} / ${total}`;
}

function viewerPrev() { showViewerImage((imageViewer.index || 0) - 1); }
function viewerNext() { showViewerImage((imageViewer.index || 0) + 1); }

function bindImageViewer() {
  const body = $('image-viewer-body');
  const img = $('image-viewer-img');
  if (!body || !img) return;
  $('image-viewer-dialog').addEventListener('close', () => {
    img.onload = img.onerror = null;
    img.removeAttribute('src');
    viewerPreview?.removeAttribute('src');
  });

  // 左右翻页按钮：用 pointerdown 直接触发，不等 click（拖拽逻辑会吞 click）
  for (const [id, fn] of [['image-viewer-prev', viewerPrev], ['image-viewer-next', viewerNext]]) {
    const btn = $(id);
    if (!btn) continue;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    });
  }

  // 键盘左右键翻页
  document.addEventListener('keydown', (e) => {
    const dlg = $('image-viewer-dialog');
    if (!dlg?.open) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); viewerPrev(); }
    if (e.key === 'ArrowRight') { e.preventDefault(); viewerNext(); }
  });

  // 手机左右滑动翻页
  let touchStartX = 0, touchStartY = 0, touchStartTime = 0, swiping = false;
  body.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    touchStartTime = Date.now();
    swiping = false;
  }, { passive: true });
  body.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - touchStartX;
    const dy = e.touches[0].clientY - touchStartY;
    // 横向位移明显大于纵向才算翻页手势（否则是在拖动图片）
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) swiping = true;
  }, { passive: true });
  body.addEventListener('touchend', (e) => {
    if (!swiping) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;
    const dt = Date.now() - touchStartTime;
    // 快速滑动：位移 > 60px 且时间 < 800ms
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 800) {
      if (dx < 0) viewerNext();
      else viewerPrev();
    }
    swiping = false;
  }, { passive: true });

  $('image-viewer-zoom-in').onclick = () => viewerSetScale(imageViewer.scale * 1.25);
  $('image-viewer-zoom-out').onclick = () => viewerSetScale(imageViewer.scale / 1.25);
  $('image-viewer-fit').onclick = () => viewerFit();
  $('image-viewer-original').onclick = () => {
    const natural = img.naturalWidth || 1;
    const shown = img.getBoundingClientRect().width / (imageViewer.scale || 1);
    viewerSetScale(natural / Math.max(1, shown));
  };

  body.addEventListener('wheel', (event) => {
    event.preventDefault();
    const before = imageViewer.scale;
    const next = Math.min(imageViewer.max, Math.max(imageViewer.min, before * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
    if (next === before) return;
    const rect = body.getBoundingClientRect();
    const mx = event.clientX - rect.left - rect.width / 2;
    const my = event.clientY - rect.top - rect.height / 2;
    imageViewer.x -= mx * (next / before - 1);
    imageViewer.y -= my * (next / before - 1);
    viewerSetScale(next);
  }, { passive: false });

  body.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    // 点在翻页按钮/工具栏上时不要启动拖拽 —— setPointerCapture 会把后续 click 吞掉，
    // 表现就是"点左右箭头没反应"。
    if (event.target.closest?.('.image-viewer-nav, .image-viewer-pager, .image-viewer-toolbar, button')) return;
    imageViewer.dragging = true;
    imageViewer.startX = event.clientX;
    imageViewer.startY = event.clientY;
    imageViewer.originX = imageViewer.x;
    imageViewer.originY = imageViewer.y;
    body.setPointerCapture?.(event.pointerId);
    viewerApply();
  });
  body.addEventListener('pointermove', (event) => {
    if (!imageViewer.dragging) return;
    imageViewer.x = imageViewer.originX + (event.clientX - imageViewer.startX);
    imageViewer.y = imageViewer.originY + (event.clientY - imageViewer.startY);
    viewerApply();
  });
  const stop = () => { imageViewer.dragging = false; viewerApply(); };
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) body.addEventListener(ev, stop);

  img.addEventListener('dblclick', (event) => {
    event.preventDefault();
    if (imageViewer.scale > 1.01) viewerFit();
    else viewerSetScale(2);
  });

  let pinchStart = null;
  body.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 2) return;
    const [a, b] = event.touches;
    pinchStart = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale: imageViewer.scale };
  }, { passive: true });
  body.addEventListener('touchmove', (event) => {
    if (event.touches.length !== 2 || !pinchStart) return;
    event.preventDefault();
    const [a, b] = event.touches;
    viewerSetScale(pinchStart.scale * (Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / Math.max(1, pinchStart.dist)));
  }, { passive: false });
  body.addEventListener('touchend', () => { pinchStart = null; }, { passive: true });

  document.addEventListener('keydown', (event) => {
    if (!$('image-viewer-dialog')?.open) return;
    if (event.key === '+' || event.key === '=') { event.preventDefault(); viewerSetScale(imageViewer.scale * 1.25); }
    else if (event.key === '-' || event.key === '_') { event.preventDefault(); viewerSetScale(imageViewer.scale / 1.25); }
    else if (event.key === '0') { event.preventDefault(); viewerFit(); }
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindImageViewer);
else bindImageViewer();
// 2026-11-19：iOS Safari 不支持 <a download>，会直接打开图片页（且没有返回按钮）。
//   iOS 只能靠「长按图片 → 存储到照片」，所以给一个可长按的大图弹层。
function isIOSDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function downloadImage(attachment) {
  const url = String(attachment?.url || '');
  if (!url) return;
  if (isIOSDevice()) {
    showIOSSavingSheet(url, attachment?.name || '图片');
    return;
  }
  const filename = attachment.name || url.split('/').pop() || 'image.png';
  if (typeof window.agentChatSaveFile === 'function') {
    window.agentChatSaveFile({ url, filename }).catch(() => {});
    return;
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}

/** iOS 专用：弹出可长按保存的图片层（带明确的关闭按钮） */
function showIOSSavingSheet(url, name) {
  let sheet = document.getElementById('ios-save-sheet');
  if (!sheet) {
    sheet = document.createElement('div');
    sheet.id = 'ios-save-sheet';
    sheet.className = 'ios-save-sheet';
    sheet.innerHTML = '<div class="ios-save-card">'
      + '<div class="ios-save-head"><b>保存图片</b><button type="button" class="ios-save-close" aria-label="关闭">✕</button></div>'
      + '<p class="ios-save-tip">长按下面这张图，选「存储到照片」</p>'
      + '<img class="ios-save-img" alt="" draggable="false">'
      + '<button type="button" class="ios-save-done">保存好了，返回</button>'
      + '</div>';
    document.body.append(sheet);
    const close = () => { sheet.classList.remove('open'); };
    sheet.querySelector('.ios-save-close').onclick = close;
    sheet.querySelector('.ios-save-done').onclick = close;
    sheet.addEventListener('click', (event) => { if (event.target === sheet) close(); });
  }
  sheet.querySelector('.ios-save-img').src = url;
  sheet.querySelector('.ios-save-img').alt = name || '图片';
  sheet.classList.add('open');
}
function quoteMessage(message) {
  if(state.target.kind==='apiBot'){
    const input=$('apibot-chat-input');if(!input)return;
    const excerpt=String(message.text||'[图片/文件]').slice(0,2000).split('\n').map(line=>'> '+line).join('\n');
    input.value='> '+(message.senderName||'消息')+'：\n'+excerpt+'\n\n'+input.value;input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();return;
  }
  state.quoted = {
    id: message.id,
    senderName: message.senderName || '消息',
    text: message.text || '',
    attachment: message.attachment || null,
    // 记下被引用的是不是 Bot：服务端据此判断"引用 = 对那个 Bot 说话"
    senderAgentId: message.agentId || ''
  };
  renderQuoteHint();
  $('text').focus();
}
function renderQuoteHint() {
  const box = $('quote-hint');
  if (!box) return;
  box.classList.toggle('hidden', !state.quoted);
  box.replaceChildren();
  if (!state.quoted) return;
  const text = document.createElement('span');
  text.textContent = '引用 ' + state.quoted.senderName + '：' + (state.quoted.text || '[图片/文件]');
  const close = document.createElement('button');
  close.type = 'button'; close.textContent = '×';
  close.onclick = () => { state.quoted = null; renderQuoteHint(); };
  box.append(text, close);
}
function openForwardPicker(message) {
  state.forwardMessage = message;
  state.forwardQuery = '';
  state.forwardExpanded = '';
  renderForwardPicker();
  openDialog('forward-dialog');
}

function renderForwardPicker() {
  const box = $('forward-list');
  if (!box) return;
  box.replaceChildren();

  const q = String(state.forwardQuery || '').trim().toLowerCase();
  const match = (txt) => !q || String(txt || '').toLowerCase().includes(q);

  const friends = state.friends.filter((item) => match(item.displayName));
  const groups = state.groups.filter((item) => {
    if (match(item.name)) return true;
    // 搜索时也匹配分组名/频道名，方便直接找到
    return (item.categories || []).some((c) => match(c.name))
      || (item.channels || []).some((ch) => match(ch.name));
  });

  // 搜索框（好友/群多的时候有用）
  if (state.friends.length + state.groups.length > 6) {
    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'forward-search';
    input.placeholder = '搜索好友或群…';
    input.value = state.forwardQuery;
    input.oninput = () => { state.forwardQuery = input.value; renderForwardPicker(); };
    box.append(input);
  }

  if (!friends.length && !groups.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = q ? '没有匹配的好友或群聊' : '还没有可转发的好友或群聊';
    box.append(empty);
    $('forward-status').textContent = '';
    return;
  }

  // 好友
  for (const item of friends) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'forward-choice';
    button.textContent = '好友 · ' + (item.displayName || item.id);
    button.onclick = () => forwardTo({ kind: 'friend', id: item.id, name: item.displayName });
    box.append(button);
  }

  // 群聊
  for (const group of groups) {
    const cats = groupCategories(group);
    const channels = groupAllChannels(group);
    const multi = cats.length > 1 || channels.length > 1;

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'forward-choice forward-group';
    head.textContent = '群聊 · ' + group.name + (multi ? `（${cats.length} 个分组 / ${channels.length} 个频道）` : '');
    if (multi) {
      head.onclick = () => {
        state.forwardExpanded = state.forwardExpanded === group.id ? '' : group.id;
        renderForwardPicker();
      };
      box.append(head);
      if (state.forwardExpanded === group.id) {
        // 按分组展开，每个频道一个按钮
        const wrap = document.createElement('div');
        wrap.className = 'forward-channels';
        for (const cat of cats) {
          const list = groupChannelsOf(group, cat.id);
          if (!list.length) continue;
          const title = document.createElement('div');
          title.className = 'forward-cat-title';
          title.textContent = cat.name;
          wrap.append(title);
          for (const ch of list) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'forward-choice forward-channel';
            b.textContent = '　# ' + (ch.name || ch.id);
            b.onclick = () => forwardTo({ kind: 'group', id: group.id, name: group.name, channelId: ch.id, channelName: ch.name });
            wrap.append(b);
          }
        }
        box.append(wrap);
      }
      continue;
    }

    // 只有一个频道：直接发
    const only = channels[0] || null;
    head.onclick = () => forwardTo({
      kind: 'group', id: group.id, name: group.name,
      channelId: only ? only.id : '', channelName: only ? only.name : '',
    });
    box.append(head);
  }

  $('forward-status').textContent = '';
}
async function forwardTo(target) {
  const message = state.forwardMessage;
  if (!message) return;
  const previous = state.target;
  state.target = { kind: target.kind, id: target.id, channelId: target.channelId || '' };
  try {
    if (state.ws?.readyState !== WebSocket.OPEN) throw new Error('连接已断开，请稍后重试');
    const prefix = message.text ? '【转发自 ' + (message.senderName || '消息') + '】' + message.text : '';
    sendPayload(prefix, message.attachment || null);
    $('forward-dialog').close();
    state.forwardMessage = null;
    const where = target.kind === 'group'
      ? (target.channelName ? `${target.name} · ${target.channelName}` : target.name)
      : target.name;
    show('status', '已转发到 ' + where);
  } catch (error) { $('forward-status').textContent = error.message; }
  finally { state.target = previous; }
}


// 编辑：只改平台这份显示记录。Bot 已经收到的原话留在它自己的记忆里，不会被平台改写。
function openEdit(message) {
  state.editing = message;
  $('edit-text').value = message.text || '';
  openDialog('edit-dialog');
  setTimeout(() => $('edit-text').focus(), 30);
}
async function saveEdit() {
  const message = state.editing;
  if (!message) return;
  const text = $('edit-text').value.trim();
  if (!text) { $('edit-status').textContent = '消息不能为空'; return; }
  try {
    const data = await api('/api/history/edit', { method: 'POST', body: JSON.stringify({ chat: targetKey(), id: message.id, text }) });
    applyMessageUpdate(targetKey(), data.message);
    $('edit-dialog').close();
    state.editing = null;
    show('status', '已修改');
  } catch (error) { $('edit-status').textContent = error.message; }
}
async function revokeMessage(message) {
  const mine = isMine(message);
  const yes = await confirmAction({
    title: mine ? '撤回消息' : '撤回这条消息',
    message: mine
      ? '撤回后这边会显示「你撤回了一条消息」。Bot 已经看到的原话会留在它自己的记忆里，平台不会去改它的记忆。'
      : `这是「${message.senderName || '群友'}」发的消息。撤回后群里所有人都会看到「该消息已被管理员撤回」。`,
    okText: '撤回'
  });
  if (!yes) return;
  try {
    const data = await api('/api/history/revoke', { method: 'POST', body: JSON.stringify({ chat: targetKey(), id: message.id }) });
    applyMessageUpdate(targetKey(), data.message);
    show('status', '已撤回');
  } catch (error) { show('status', error.message); }
}
// 本地合并一条被改过/撤回的消息；服务端也会推 message-updated 给所有窗口。
function syncLatestForUpdatedMessage(key, list, updated) {
  if (!key || !updated) return;
  const last = Array.isArray(list) && list.length ? list[list.length - 1] : null;
  const curLatest = state.latest.get(key);
  const isLatest = (last && String(last.id) === String(updated.id))
    || (curLatest && updated.ts && Number(curLatest.at || 0) === Number(updated.ts));
  if (isLatest) {
    state.latest.set(key, {
      ...(curLatest || {}),
      text: previewText(updated),
      at: Number(updated.ts || curLatest?.at || Date.now()),
      channelId: updated.channelId || curLatest?.channelId || '',
      channelName: updated.channelName || curLatest?.channelName || ''
    });
  }
}
function replaceRenderedMessageNode(message, previous) {
  const chat = $('chat');
  const mid = String(message?.id || '');
  if (!chat || !mid) return false;
  for (const node of chat.querySelectorAll('.message[data-id]')) {
    if (node.dataset.id === mid) {
      const nextNode = messageElement(message);
      if (nextNode) node.replaceWith(nextNode);
      else node.remove();
      if (renderedConversation?.nodes.get(previous) === node) {
        renderedConversation.nodes.delete(previous);
        if (nextNode) renderedConversation.nodes.set(message, nextNode);
      }
      if (previous && renderedConversation?.last === previous) renderedConversation.last = message;
      return true;
    }
  }
  return false;
}
function applyMessageUpdate(key, message) {
  if (!state.messages.has(key)) state.messages.set(key, []);
  const list = state.messages.get(key);
  const index = list.findIndex((item) => String(item.id) === String(message.id));
  const previous = list[index];
  if (index >= 0) {
    const merged = { ...list[index], ...message };
    if (merged.revoked) { merged.text = ''; merged.attachment = null; merged.attachments = undefined; }
    list[index] = merged;
  } else {
    insertMessage(list, message);
  }
  const updated = list.find((item) => String(item.id) === String(message.id)) || message;
  syncLatestForUpdatedMessage(key, list, updated);
  if (updated.revoked && updated.id) {
    const mid = String(updated.id);
    if (typeof mentionCards !== 'undefined' && mentionCards?.has?.(mid)) {
      mentionCards.get(mid)?.remove();
      mentionCards.delete(mid);
    }
  }
  if (key === targetKey()) {
    const replaced = replaceRenderedMessageNode(updated, previous);
    if (!replaced && (index < 0 || renderedConversation?.key !== key)) drawConversation();
  }
  renderConversations();
}

function friendById(id) { return state.friends.find((friend) => friend.id === id); }
function currentName() {
  if (state.target.kind === 'bot') return agentById(state.target.id)?.name || 'Agent';
  if (state.target.kind === 'friend') return friendById(state.target.id)?.displayName || state.target.id;
  if (state.target.kind === 'group') return state.groups.find((group) => group.id === state.target.id)?.name || 'Bot 群聊';
  return '';
}
// ── 聊天记录：从平台记录里翻历史 ──────────────────────────────────────
// 消息本身早就存进服务端了，这里只负责按会话往回翻页；关掉软件再打开也还在。
const HISTORY_CACHE_KEY = 'agent-chat-hist-cache-v1';
let historyCacheObj = null;
const pendingHistoryCache = new Map();
let historyFlushTimer;
function loadHistoryCacheStore() {
  if (historyCacheObj) return historyCacheObj;
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_CACHE_KEY) || '{}');
    historyCacheObj = parsed && typeof parsed === 'object' ? parsed : {};
  } catch { historyCacheObj = {}; }
  return historyCacheObj;
}
function historyCacheBucketKey(key) {
  return state.myId && key ? `${state.myId}\u0000${key}` : '';
}
function compactCachedMessage(m) {
  if (!m || typeof m !== 'object') return null;
  return {
    id: m.id || '',
    ts: Number(m.ts) || 0,
    at: Number(m.at) || 0,
    fromMe: m.fromMe === true,
    senderId: m.senderId || '',
    senderName: m.senderName || '',
    senderAvatar: m.senderAvatar || '',
    agentId: m.agentId || '',
    text: typeof m.text === 'string' ? m.text.slice(0, 4000) : '',
    attachment: m.attachment || null,
    attachments: Array.isArray(m.attachments) ? m.attachments.slice(0, 9) : undefined,
    mentions: Array.isArray(m.mentions) ? m.mentions.slice(0, 20) : undefined,
    quote: m.quote || null,
    editedAt: m.editedAt || 0,
    revoked: m.revoked === true || undefined,
    revokedBy: m.revokedBy || undefined,
    revokedByAdmin: m.revokedByAdmin === true || undefined,
    channelId: m.channelId || '',
    channelName: m.channelName || '',
  };
}
function readCachedHistory(key) {
  const bucket = historyCacheBucketKey(key);
  if (!bucket) return [];
  const store = loadHistoryCacheStore();
  const entry = store[bucket];
  if (!entry || !Array.isArray(entry.messages)) return [];
  return entry.messages.map((m) => ({ ...m, fromMe: m.fromMe === true, _fromCache: true }));
}
function clearCachedHistoryBucket(key) {
  const bucket = historyCacheBucketKey(key);
  if (!bucket) return;
  pendingHistoryCache.delete(bucket);
  const store = loadHistoryCacheStore();
  if (!Object.prototype.hasOwnProperty.call(store, bucket)) return;
  delete store[bucket];
  historyCacheObj = store;
  try { localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(historyCacheObj)); } catch { /* 存储配额满时静默忽略 */ }
}
// Coalesce a burst of messages across rooms into one synchronous storage write.
function flushHistoryCache(){
  clearTimeout(historyFlushTimer);historyFlushTimer=null;
  if(!pendingHistoryCache.size)return;
  const store=loadHistoryCacheStore();
  let changed=false;
  for(const [bucket,key] of pendingHistoryCache){
    if(historyCacheBucketKey(key)!==bucket)continue;
    const list=state.messages.get(key);
    if(!list?.length){
      if(Object.prototype.hasOwnProperty.call(store,bucket)){delete store[bucket];changed=true;}
      continue;
    }
    store[bucket]={savedAt:Date.now(),messages:list.slice(-30).map(compactCachedMessage).filter(Boolean)};
    changed=true;
  }
  pendingHistoryCache.clear();
  if(!changed)return;
  const sorted=Object.entries(store).sort((a,b)=>(Number(b[1]?.savedAt)||0)-(Number(a[1]?.savedAt)||0));
  for(const cap of [24,12]){
    historyCacheObj=Object.fromEntries(sorted.slice(0,cap));
    try{localStorage.setItem(HISTORY_CACHE_KEY,JSON.stringify(historyCacheObj));break;}catch{}
  }
}
function scheduleSaveCachedHistory(key) {
  const bucket=historyCacheBucketKey(key);
  if(!bucket)return;
  pendingHistoryCache.set(bucket,key);
  if(!historyFlushTimer)historyFlushTimer=setTimeout(flushHistoryCache,250);
}
window.addEventListener('pagehide',flushHistoryCache);
document.addEventListener('visibilitychange',()=>{if(document.hidden)flushHistoryCache();});
// Coalesce the same page only. A scroll-up during a refresh must still fetch
// the requested cursor. Serialize distinct pages to keep reconciliation ordered.
const historyPages = new Map();
const historyRetries = new Map();
function loadHistory(key, options = {}) {
  const session = state.token;
  const page = JSON.stringify([key, options.before || 0, options.beforeId || '']);
  const current = historyPages.get(page);
  if (current && current.session === session) return current.task;
  if (!options.before && !options.beforeId) {
    clearTimeout(historyRetries.get(key));
    historyRetries.delete(key);
  }
  const previous = state.historyTasks.get(key);
  const run = () => session === state.token ? fetchHistoryPage(key, options) : undefined;
  const task = (previous ? previous.then(run, run) : Promise.resolve(run())).finally(() => {
    if (historyPages.get(page)?.task === task) historyPages.delete(page);
    if (state.historyTasks.get(key) === task) state.historyTasks.delete(key);
  });
  historyPages.set(page,{session,task});
  state.historyTasks.set(key, task);
  return task;
}
async function fetchHistoryPage(key, { before = 0, beforeId = '', limit = 60, _retried = false, _retryCount = 0 } = {}) {
  if (state.historyLoading.has(key)) return;
  state.historyLoading.add(key);
  const retryToken = state.token;
  const reqStartedAt = Date.now();
  try {
    // 2026-11-19：limit 不再写死 60。服务端每页最多 200 条。
    const params = new URLSearchParams({ chat: key, limit: String(Math.min(200, Math.max(1, limit))) });
    if (before) params.set('before', String(before));
    if (beforeId) params.set('beforeId', beforeId);
    const token = state.token;
    const data = await api('/api/history?' + params.toString(), { signal: AbortSignal.timeout(25000) });
    if (state.token !== token) return 0;
    const incoming = (data.messages || []).map((message) => ({ ...message, fromMe: message.fromMe === true, _fromCache: false }));
    if (!state.messages.has(key)) state.messages.set(key, []);
    let list = state.messages.get(key);
    let addedCount = 0;
    let changed = false;
    if (before || beforeId) {
      // 老消息按时间去插，并按 id 去重（重连/重复翻页时不会长出一堆重复气泡）。
      // 翻页时可能有新消息正在进来，不能无脑 unshift 到最前面。
      const known = new Set(list.map((item) => item.id).filter(Boolean));
      const older = incoming.filter(item => {
        if (!item.id) return true;
        if (known.has(item.id)) return false;
        known.add(item.id);
        return true;
      });
      addedCount = older.length;
      if (addedCount > 0) changed = true;
      for (const message of older) insertMessage(list, message);
    } else if (incoming.length === 0 && data.hasMore !== true) {
      // 首屏服务端已明确返回空历史（如管理员清空了群聊）：清除所有本地缓存与旧消息，仅保留请求发出后的最新实时/待发消息
      const liveKept = list.filter((item) => {
        if (!item || item._fromCache === true) return false;
        if (item.pending || item.localOnly || item.attachment?.pendingUpload) return true;
        return messageTime(item) >= reqStartedAt;
      });
      if (liveKept.length !== list.length) changed = true;
      list = sortMessages(liveKept);
      state.messages.set(key, list);
      if (!list.length) {
        state.latest.delete(key);
        clearCachedHistoryBucket(key);
      } else {
        const last = list[list.length - 1];
        state.latest.set(key, { text: previewText(last), at: messageTime(last), channelId: last.channelId || '', channelName: last.channelName || '' });
      }
    } else {
      const incomingIds = new Set(incoming.map((m) => m?.id).filter(Boolean));
      const oldestIncomingAt = incoming.length
        ? Math.min(...incoming.map((m) => messageTime(m)).filter((t) => Number.isFinite(t) && t > 0))
        : 0;
      // 剔除服务端已清空/删除的过期本地缓存，以及落在服务端最新页窗口内的已删消息
      const filtered = list.filter((item) => {
        if (!item) return false;
        if (!item.id) return item._fromCache !== true;
        if (incomingIds.has(item.id)) return true;
        if (item.pending || item.localOnly || item.attachment?.pendingUpload) return true;
        if (item._fromCache === true) return false;
        const itemAt = messageTime(item);
        if (data.hasMore !== true && itemAt < reqStartedAt) return false;
        if (oldestIncomingAt > 0 && itemAt >= oldestIncomingAt && itemAt < reqStartedAt) return false;
        return true;
      });
      if (filtered.length !== list.length) {
        changed = true;
        list = filtered;
        state.messages.set(key, list);
      }
      const byId = new Map();
      for (const item of list) {
        if (item?.id) byId.set(item.id, item);
      }
      for (const message of incoming) {
        const existing = message?.id ? byId.get(message.id) : null;
        if (!existing) {
          if (message?.id) byId.set(message.id, message);
          insertMessage(list, message);
          addedCount += 1;
          changed = true;
        } else {
          if (existing._fromCache) existing._fromCache = false;
          if (Boolean(message.revoked) !== Boolean(existing.revoked)) {
            existing.revoked = message.revoked === true;
            existing.revokedBy = message.revokedBy;
            existing.revokedByAdmin = message.revokedByAdmin === true;
            existing.text = message.text;
            changed = true;
          }
          if ((Number(message.editedAt) || 0) > (Number(existing.editedAt) || 0)) {
            existing.editedAt = message.editedAt;
            existing.text = message.text;
            changed = true;
          }
          const correctedVoice = message.attachment?.kind === 'audio' && existing.attachment?.kind === 'video'
            && existing.attachment.url === message.attachment.url;
          if (message.attachment && (!existing.attachment || existing.attachment.pendingUpload || correctedVoice)) {
            existing.attachment = message.attachment;
            if (Array.isArray(message.attachments)) existing.attachments = message.attachments;
            changed = true;
          } else if (Array.isArray(message.attachments) && message.attachments.length && (!Array.isArray(existing.attachments) || !existing.attachments.length)) {
            existing.attachments = message.attachments;
            changed = true;
          }
        }
      }
      // 已经有实时消息先落进空列表时，历史一补回来就必须整体再排一次，
      // 不然那条主动消息会卡在最上面。
      const sortedList = sortMessages(list);
      state.messages.set(key, sortedList);
      // 左侧列表的"最后一句"按服务端对齐后的最新消息刷新，避免残留已清空的旧预览
      if (!sortedList.length) {
        state.latest.delete(key);
        clearCachedHistoryBucket(key);
      } else {
        const last = sortedList[sortedList.length - 1];
        state.latest.set(key, { text: previewText(last), at: messageTime(last), channelId: last.channelId || '', channelName: last.channelName || '' });
      }
    }
    state.historyMore.set(key, data.hasMore === true);
    state.historyLoaded.add(key);
    scheduleSaveCachedHistory(key);
    return { added: addedCount, changed, total: (state.messages.get(key) || []).length, hasMore: data.hasMore === true };
  } catch (error) {
    if (retryToken !== state.token || targetKey() !== key) return;
    show('status', error.message);
    // 2026-12-03：只要当前会话的首屏历史还没真正拉成（!historyLoaded），就算已经发/收到实时消息也要退避补拉，
    // 避免只剩一条新消息 +「↑ 查看更早的消息」卡住。
    const attempt = _retryCount || (_retried ? 1 : 0);
    if (!before && !beforeId && !state.historyLoaded.has(key) && attempt < 4) {
      const delayMs = [1200, 2200, 4500][attempt] || 4500;
      clearTimeout(historyRetries.get(key));
      const retry = setTimeout(() => {
        historyRetries.delete(key);
        if (state.token !== retryToken || state.historyLoaded.has(key) || targetKey() !== key || document.hidden) return;
        loadHistory(key, { before, beforeId, limit, _retryCount: attempt + 1 })
          .then(() => {
            if (targetKey() === key) {
              drawConversation({ forceBottom: state.userNearBottom !== false });
              renderConversations();
            }
          })
          .catch(() => {});
      }, delayMs);
      historyRetries.set(key, retry);
    }
  } finally {
    state.historyLoading.delete(key);
  }
}

let renderedConversation = null;
function conversationAtBottom(box) {
  // 2026-11-17：以几何实测为准，不采信可能被误写的缓存标记。
  return box.scrollHeight - box.scrollTop - box.clientHeight <= 24;
}

function drawConversation({ keepScroll = false, forceBottom = false } = {}) {
  if(state.target.kind==='apiBot')return;
  const box = $('chat');
  if (box.classList.contains('api-contact-chat')) {
    box.classList.remove('api-contact-chat');
    document.querySelector('.composer-area')?.classList.remove('hidden');
  }
  const key = targetKey();
  const sameConversation = renderedConversation?.key === key;
  const oldTop = box.scrollTop;
  const atBottom = !sameConversation || (!keepScroll && state.userNearBottom !== false && (!box.clientHeight || conversationAtBottom(box)));
  const readingAnchor = sameConversation && !forceBottom && !atBottom ? window.ChatViewport.capture(box) : null;
  box.replaceChildren();
  const messages = state.messages.get(key) || []; // 写入路径已经按时间排序，切换时只渲染窗口。
  const nodes = new WeakMap();

  // 2026-11-17：窗口化。只渲染 start..end 这一段。
  const total = messages.length;
  const anchorIndex = readingAnchor ? messages.findIndex(message => String(message.id) === readingAnchor.id) : -1;
  const defaultStart = windowStart(key, total);
  const start = anchorIndex < 0 ? defaultStart : Math.min(defaultStart, anchorIndex);
  if (start < defaultStart) renderStartMap.set(key, start);
  const visible = messages.slice(start);
  const view = {key, messages, nodes, last: messages.at(-1), start, end: total};
  renderedConversation = view;

  if (total) {
    const top = document.createElement('div');
    top.className = 'history-top';
    const hiddenBefore = start;
    const hasMoreRemote = state.historyMore.get(key) !== false;
    if (hiddenBefore > 0) {
      const more = document.createElement('button');
      more.type = 'button';
      more.textContent = `↑ 还有 ${hiddenBefore} 条更早的消息`;
      more.onclick = () => expandWindow(key, -WINDOW_STEP);
      top.append(more);
    } else if (hasMoreRemote) {
      if (state.historyLoading.has(key)) {
        top.textContent = '正在加载历史消息…';
      } else {
        const more = document.createElement('button');
        more.type = 'button';
        more.textContent = '↑ 查看更早的消息';
        more.onclick = () => loadOlder();
        top.append(more);
      }
    } else {
      top.textContent = '没有更早的消息了';
    }
    box.append(top);
  }
  if (!total) {
    const empty = document.createElement('div');
    empty.className = 'empty-chat';
    const name = currentName() || 'Q';
    const loading = state.historyLoading.has(key);
    const emptyLine = loading ? '正在加载聊天记录…' : state.target.kind === 'bot' ? `和 ${esc(name)} 聊天`
      : state.target.kind === 'friend' ? `和 ${esc(name)} 聊天`
      : '开始一段新会话';
    const emptyHint = loading ? '' : state.target.kind === 'bot' ? '在下方输入问题，点「发送」开始聊天。'
      : state.target.kind === 'friend' ? '在下方给好友发消息，或点图片图标分享照片。'
      : '在下方发消息给群成员。想单独问 AI，可以另开对话。';
    empty.innerHTML = `<div class="empty-logo">${esc(name.slice(0, 1))}</div><p>${emptyLine}</p><span>${emptyHint}</span>`;
    if (!loading && state.target.kind === 'group') {
      const ai=document.createElement('button');
      ai.type='button';ai.className='ux-action';ai.dataset.uxView='apibots';ai.textContent='选择 AI 助手';
      empty.append(ai);
    }
    box.append(empty);
    return;
  }
  // 2026-11-17：DocumentFragment 一次性挂载，避免逐条触发样式重算。
  // 2026-12-10：仅尾部最近 8 条消息 eager + high priority，历史老图全部 lazy，避免几十张离屏旧图把底部新图堵死。
  const frag = document.createDocumentFragment();
  const eagerFrom = Math.max(0, visible.length - 8);
  for (let idx = 0; idx < visible.length; idx += 1) {
    const message = visible[idx];
    const element = messageElement(message, { eager: idx >= eagerFrom });
    if (element) {
      nodes.set(message, element);
      frag.append(element);
    }
  }
  box.append(frag);
  guardScroll();
  if (forceBottom || atBottom) {
    state.userNearBottom = true;
    box.scrollTop = box.scrollHeight;
  } else {
    state.userNearBottom = false;
    window.ChatViewport.restore(box, readingAnchor, oldTop);
    const restoredTop = box.scrollTop;
    // 分组样式在 MutationObserver 安排的下一帧里改变消息高度。
    queueMicrotask(() => requestAnimationFrame(() => {
      if (renderedConversation === view && Math.abs(box.scrollTop - restoredTop) < 2) {
        window.ChatViewport.restore(box, readingAnchor, oldTop);
      }
    }));
  }
  syncMuteState();
  updateBottomButton();
  box.dataset.drawn = '1';
  // 2026-11-17：拉取当前会话可见消息的点赞数据
  try {
    const _msgs = state.messages.get(targetKey()) || [];
    const _ids = _msgs.slice(-80).map((m) => String(m.id || '')).filter(Boolean);
    if (_ids.length) {
      // 2026-11-20：用 reactionChecked 判重，没有反应的消息也不会被反复请求
      const _missing = _ids.filter((id) => !reactionChecked.has(id));
      if (_missing.length) loadReactions(_missing);
    }
  } catch { /* 忽略 */ }
}

// 2026-11-17：扩展渲染窗口。delta 为负是往上（更早），正数是往下（更新）。
function expandWindow(key, delta) {
  if (key !== targetKey()) return;
  const messages = state.messages.get(key) || [];
  const total = messages.length;
  const cur = windowStart(key, total);
  const next = Math.max(0, Math.min(total, cur + delta));
  if (next === cur) return;
  renderStartMap.set(key, next);
  drawConversation({ keepScroll: true });
}

function showStoredMessage(key, change, forceBottom = false) {
  if (!change) return;
  scheduleSaveCachedHistory(key);
  if (key !== targetKey()) return;
  const box = $('chat');
  const view = renderedConversation;
  if (!change.appended || !change.previousLast || view?.key !== key ||
      view.messages !== change.messages || view.last !== change.previousLast ||
      !box.firstElementChild?.classList.contains('history-top')) {
    drawConversation({forceBottom});
    return;
  }
  const atBottom = forceBottom || conversationAtBottom(box);
  appendIncomingMessages(box, view, change, atBottom);
}

function appendIncomingMessages(box, view, change, atBottom) {
  const key = view.key;
  const removed = change.evicted && view.nodes.get(change.evicted);
  const oldTop = removed && !atBottom ? box.scrollTop : 0;
  const anchor = removed && !atBottom ? window.ChatViewport?.capture(box) : null;
  removed?.remove();
  // FLASH-FIX：只有"追加真实新消息"才播入场动画；整段重绘走不到这里。
  change.message.__fresh = true;
  const element = messageElement(change.message);
  if (element) {
    view.nodes.set(change.message, element);
    box.append(element);
  }
  if (change.evicted && view.start > 0) {
    view.start--;
    if (renderStartMap.has(key)) renderStartMap.set(key, view.start);
    const more = box.firstElementChild?.querySelector('button');
    if (more && view.start > 0) more.textContent = `↑ 还有 ${view.start} 条更早的消息`;
    if (more && view.start === 0) {
      if (state.historyMore.get(key) !== false) {
        more.textContent = '↑ 查看更早的消息';
        more.onclick = () => loadOlder();
      } else {
        more.replaceWith(document.createTextNode('没有更早的消息了'));
      }
    }
  }
  view.last = change.message;
  view.end = change.messages.length;
  if (atBottom) {
    box.scrollTop = box.scrollHeight;
    state.userNearBottom = true;
    bottomUnread = 0;
  } else if (removed) {
    window.ChatViewport?.restore(box,anchor,oldTop);
  }
  updateBottomButton();
}

let chatListTimer = 0, refreshChatChannels = false;
function scheduleChatLists(channels = false) {
  refreshChatChannels ||= channels;
  if (chatListTimer) return;
  chatListTimer = setTimeout(() => {
    chatListTimer = 0;
    const updateChannels = refreshChatChannels;
    refreshChatChannels = false;
    renderConversations();
    if (updateChannels) {
      renderChannelPanel();
      renderCategoryPicker();
    }
  }, 96);
}

// 全员禁言：输入框直接锁掉，并挂一条说明。群主和管理员不受影响。
function syncMuteState() {
  const banner = $('mute-banner');
  const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
  const muted = !!(group && group.muteAll && group.ownerId !== state.myId && !(group.admins || []).includes(state.myId));
  // 公告没读完也锁输入框：跟禁言用同一套锁，只是提示语不一样。服务端还有第二道锁。
  // 2026-11-01：分组公告也锁，而且优先显示分组那一条（就在你眼前这个区）。
  const category = group ? categoryByChannelId(group, state.target.channelId) : null;
  const catUnread = !!(group && categoryPending(group, category));
  const unread = !!(group && announcementPending(group)) || catUnread;
  const locked = muted || unread;
  $('composer').classList.toggle('muted-group', locked);
  $('text').disabled = locked;
  $('text').placeholder = muted
    ? '全员禁言中，只有群主和管理员可以发言'
    : catUnread ? `先看完「${category.name}」的公告才能在这里发言`
      : unread ? '先看完群公告才能发言' : (group ? `发消息给 ${group.name}` : $('text').placeholder);
  $('media-input').closest('label').classList.toggle('disabled', locked);
  $('file-input').closest('label').classList.toggle('disabled', locked);
  $('voice-button').classList.toggle('disabled', locked);
  $('emoji-button').classList.toggle('disabled', locked);
  banner.classList.toggle('hidden', !locked);
  if (!locked) {
    $('mute-banner-title').textContent = '';
    $('mute-banner-sub').textContent = '';
  } else if (catUnread) {
    $('mute-banner-title').textContent = `📢「${category.name}」的公告还没看完`;
    $('mute-banner-sub').textContent = '看完这个分组的公告才能在这里发言';
  } else if (unread) {
    $('mute-banner-title').textContent = '📢 群公告还没看完';
    $('mute-banner-sub').textContent = '看完公告才能在这个群里发言';
  } else {
    $('mute-banner-title').textContent = '🔇 全员禁言中';
    $('mute-banner-sub').textContent = '只有群主和管理员可以发言';
  }
  $('announcement-banner-open').classList.toggle('hidden', !unread);
  $('announcement-banner-open').onclick = () => {
    if (catUnread) openAnnouncementReader(group, category);
    else if (unread) openAnnouncementReader(group);
  };
}

// ── 群公告（2026-10-31）──────────────────────────────────────────────────
// 规则：群主/管理员写公告，可勾"新成员必须看完才能聊天"。
// 强制阅读只挡普通成员，而且服务端也会拦 —— 前端弹窗只是把人请到公告前面。
function announcementPending(group) {
  if (!group || group.announcementRequired !== true || !group.announcement) return false;
  if (group.ownerId === state.myId || (group.admins || []).includes(state.myId)) return false;
  return group.announcementPending === true;
}
function markAnnouncementRead(group) {
  if (!group) return;
  group.announcementPending = false;
  if (Array.isArray(state.groups)) {
    const same = state.groups.find((item) => item.id === group.id);
    if (same) same.announcementPending = false;
  }
  syncMuteState();
  renderMembers();
}
// 只读弹窗：必须滑到底，按钮才会亮；Esc / 点背景都关不掉。
// category 传了就是分组公告，不传就是总群组公告。
function openAnnouncementReader(group, category = null) {
  if (!group) return;
  const text = category ? category.announcement : group.announcement;
  if (!text) return;
  const dialog = $('announcement-read-dialog');
  const body = $('announcement-read-body');
  const ok = $('announcement-read-ok');
  const required = category ? category.announcementRequired === true : group.announcementRequired === true;
  const when = Number(category ? category.announcementAt : group.announcementAt) || 0;
  const scopeName = category ? `「${category.name}」分组公告` : '群公告';
  $('announcement-read-title').textContent = `${scopeName} · ${group.name || '群聊'}`;
  $('announcement-read-meta').textContent = [when ? new Date(when).toLocaleString('zh-CN') : '', required ? (category ? '本分组要求先看完公告才能聊天' : '本群要求先看完公告才能聊天') : ''].filter(Boolean).join(' · ');
  body.textContent = text;
  body.classList.remove('at-bottom');
  ok.disabled = true;
  ok.textContent = '看完了';
  $('announcement-read-hint').textContent = '把公告滑到底，按钮才会亮。';
  const checkBottom = () => {
    // 留 2px 容差：缩放/取整会让 scrollTop 差一点点。
    const done = body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
    if (done) {
      body.classList.add('at-bottom');
      ok.disabled = false;
      $('announcement-read-hint').textContent = required ? '点下面的按钮确认已读，之后就能正常聊天了。' : '点下面的按钮关闭。';
    }
  };
  body.onscroll = checkBottom;
  // 内容短到不用滚：直接算读完。
  requestAnimationFrame(() => { checkBottom(); if (body.scrollHeight <= body.clientHeight + 2) { ok.disabled = false; body.classList.add('at-bottom'); } });
  const finish = async () => {
    ok.onclick = null; dialog.oncancel = null;
    if (dialog.open) dialog.close();
    try {
      if (category) {
        await api(`/api/groups/${encodeURIComponent(group.id)}`, { method: 'POST', body: JSON.stringify({ action: 'category-ack', categoryId: category.id }) });
        markCategoryAnnouncementRead(group, category);
      } else {
        await api(`/api/groups/${encodeURIComponent(group.id)}`, { method: 'POST', body: JSON.stringify({ action: 'announcement-ack' }) });
        markAnnouncementRead(group);
      }
    } catch (error) { show('status', error.message); }
  };
  ok.onclick = finish;
  dialog.oncancel = (event) => { event.preventDefault(); };  // 必须点按钮
  if (!dialog.open) dialog.showModal();
}
// 群主/管理员编辑公告：传 category 就是编这个分组的，不传就是总群组公告。
function openAnnouncementEditor(group, category = null) {
  if (!group) return;
  const dialog = $('announcement-dialog');
  const text = category ? category.announcement : group.announcement;
  const required = category ? category.announcementRequired === true : group.announcementRequired === true;
  $('announcement-dialog-title').textContent = category ? `编辑「${category.name}」分组公告` : '编辑总群组公告';
  $('announcement-dialog-note').textContent = category
    ? '这条公告只在这个分组里显示，只挡进这个分组的人。'
    : '总群组公告全群都能看到，不管在哪个分组。';
  $('announcement-text').value = text || '';
  $('announcement-required').checked = required;
  $('announcement-cancel').onclick = () => dialog.close();
  $('announcement-save').onclick = async () => {
    const next = $('announcement-text').value.trim();
    const needRead = $('announcement-required').checked;
    if (needRead && !next) { show('status', '先写公告内容，再勾"必须阅读"'); return; }
    try {
      const payload = category
        ? { action: 'category-announcement', categoryId: category.id, announcement: next, announcementRequired: needRead }
        : { action: 'rules', announcement: next, announcementRequired: needRead };
      const data = await api(`/api/groups/${encodeURIComponent(group.id)}`, { method: 'POST', body: JSON.stringify(payload) });
      if (data.group) {
        if (category) {
          const fresh = (data.group.categories || []).find((item) => item.id === category.id);
          if (fresh) Object.assign(category, fresh);
          const live = groupCategories(group).find((item) => item.id === category.id);
          if (live) Object.assign(live, fresh || {});
          const snapshot = state.groups.find((item) => item.id === group.id);
          if (snapshot) snapshot.categories = data.group.categories || snapshot.categories;
        } else {
          Object.assign(group, {
            announcement: data.group.announcement, announcementAt: data.group.announcementAt,
            announcementRequired: data.group.announcementRequired, announcementPending: data.group.announcementPending
          });
        }
      }
      dialog.close();
      renderMembers();
      renderCategoryPicker();
      syncMuteState();
      show('status', next ? (category ? '分组公告已保存' : '群公告已保存') : (category ? '分组公告已清空' : '群公告已清空'));
    } catch (error) { show('status', error.message); }
  };
  dialog.showModal();
}
function markCategoryAnnouncementRead(group, category) {
  if (!group || !category) return;
  category.announcementPending = false;
  const live = groupCategories(group).find((item) => item.id === category.id);
  if (live) live.announcementPending = false;
  syncMuteState();
  renderMembers();
  renderCategoryPicker();
}
// 「分组公告」总览：一次看到所有分组的公告状态，点一条就编辑。
function openCategoryAnnouncementManager(group) {
  if (!group) return;
  const body = $('category-announcement-body');
  $('category-announcement-title').textContent = `分组公告 · ${group.name || ''}`;
  body.replaceChildren();
  const cats = groupCategories(group);
  for (const category of cats) {
    const row = document.createElement('div');
    row.className = 'channel-manager-row';
    const text = category.announcement || '';
    row.innerHTML = `<span class="channel-name">${esc(category.name)}</span><small>${text ? esc(text.slice(0, 40)) + (text.length > 40 ? '…' : '') + (category.announcementRequired ? ' · 必须阅读' : '') : '未设置'}</small>`;
    const edit = document.createElement('button');
    edit.type = 'button'; edit.textContent = text ? '编辑' : '写一条';
    edit.onclick = () => {
      $('category-announcement-dialog').close();
      openAnnouncementEditor(group, category);
    };
    row.append(edit);
    body.append(row);
  }
  $('category-announcement-dialog').showModal();
}

// 往上翻到顶部就自动接更早的一页，跟 QQ 一样。
async function loadOlder() {
  const key = targetKey();
  if (state.historyMore.get(key) === false) return;
  const list = state.messages.get(key) || [];
  const oldest = list.find((item) => Number(item.ts || item.at));
  const before = oldest ? Number(oldest.ts || oldest.at) : 0;
  const beforeCount = list.length;
  await loadHistory(key, { before, beforeId: oldest?.id || '' });
  const afterCount = (state.messages.get(key) || []).length;
  const added = afterCount - beforeCount;
  // 2026-11-17：窗口化后，新拉的历史在数组前面，但窗口起点可能还停在后面。
  //   把窗口起点往前挪 added 条，用户才能看到刚拉到的东西；同时保持视口不动。
  if (added > 0) {
    const cur = windowStart(key, afterCount);
    renderStartMap.set(key, Math.max(0, cur));
  }
  if (targetKey() === key) drawConversation({ keepScroll: true });
}

function notifyTitle(message) {
  // 私聊用 Bot 名字当标题，群里带上群名，一眼知道是谁在说话。
  const who = message.senderName || 'Agent';
  return message.kind === 'group'
    ? `${who} · ${state.groups.find((item) => item.id === message.groupId)?.name || '群聊'}`
    : who;
}
// 浏览器要求通知权限必须由用户手势触发；挂在第一次点击/按键上问一次就够。
let notifyPermissionAsked = false;
function requestNotifyPermission() {
  if (notifyPermissionAsked || typeof Notification !== 'function') return;
  if (Notification.permission !== 'default') return;
  notifyPermissionAsked = true;
  try { Notification.requestPermission().catch(() => { /* 忽略 */ }); } catch { /* 忽略 */ }
}
document.addEventListener('click', requestNotifyPermission, { once: true, capture: true });
document.addEventListener('keydown', requestNotifyPermission, { once: true, capture: true });

function notifyBody(message) {
  return message.attachment?.kind === 'file' ? `[文件] ${message.attachment.name || ''}`
    : message.attachment?.kind === 'image' ? '[图片]'
    : message.attachment?.kind === 'video' ? '[视频]'
    : message.attachment?.kind === 'audio' ? '[语音]'
    : String(message.text || '').slice(0, 90);
}

// ── 通知节流 ──────────────────────────────────────────────
// 群里一热闹，每条消息弹一次系统通知 + 横幅 = 刷屏。
// 规则：同一个会话 8 秒内最多弹一次；全局 4 秒最多一条；同一会话 30 秒内超过 5 条就静默。
const notifyThrottle = {
  perChat: new Map(),   // chatKey -> 上次弹的时间
  globalAt: 0,
  burst: new Map()      // chatKey -> { start, count }
};
function notifyAllowed(key) {
  const now = Date.now();
  // 全局最小间隔
  if (now - notifyThrottle.globalAt < 4000) return false;
  // 同一会话最小间隔
  const last = notifyThrottle.perChat.get(key) || 0;
  if (now - last < 8000) return false;
  // 爆量保护：30 秒内同一个会话超过 5 条就静默，直到窗口重置
  const burst = notifyThrottle.burst.get(key);
  if (burst && now - burst.start < 30000) {
    if (burst.count >= 5) return false;
    burst.count += 1;
  } else {
    notifyThrottle.burst.set(key, { start: now, count: 1 });
  }
  notifyThrottle.perChat.set(key, now);
  notifyThrottle.globalAt = now;
  // 清掉过期记录，别越攒越多
  if (notifyThrottle.perChat.size > 200) {
    for (const [k, at] of notifyThrottle.perChat) if (now - at > 120000) notifyThrottle.perChat.delete(k);
  }
  return true;
}

function parseGroupTargetKey(tKey) {
  const parts = String(tKey || '').split(':');
  if (parts[0] !== 'group' || !parts[1]) return null;
  const groupId = parts[1];
  if (parts.length === 2) return { groupId, channelId: '', categoryId: '' };
  if (parts[2] === 'category' && parts.length >= 4) return { groupId, channelId: '', categoryId: parts.slice(3).join(':') };
  if (parts[2] === 'channel' && parts.length >= 4) return { groupId, channelId: parts.slice(3).join(':'), categoryId: '' };
  return { groupId, channelId: parts.slice(2).join(':'), categoryId: '' };
}

function isTargetKeyMuted(tKey, mutedChats = state.mutedChats, groups = state.groups) {
  const key = String(tKey || '').trim();
  if (!key || !mutedChats) return false;
  if (mutedChats.has(key)) return true;
  const parsed = parseGroupTargetKey(key);
  if (!parsed) return false;
  if (mutedChats.has(`group:${parsed.groupId}`)) return true;
  if (parsed.categoryId && mutedChats.has(`group:${parsed.groupId}:category:${parsed.categoryId}`)) return true;
  if (parsed.channelId) {
    if (mutedChats.has(groupChannelKey(parsed.groupId, parsed.channelId))) return true;
    if (mutedChats.has(`group:${parsed.groupId}:channel:${parsed.channelId}`)) return true;
    const g = (groups || []).find((x) => String(x?.id || '') === parsed.groupId);
    const cat = g ? categoryByChannelId(g, parsed.channelId) : null;
    if (cat && mutedChats.has(`group:${parsed.groupId}:category:${cat.id}`)) return true;
  }
  return false;
}

function expandMutedChatsForAndroid(mutedChats, groups) {
  const out = new Set();
  const addGroupChannelBoth = (gid, cid) => {
    if (!gid || !cid) return;
    out.add(groupChannelKey(gid, cid));
    out.add(`group:${gid}:channel:${cid}`);
  };
  for (const raw of mutedChats || []) {
    const key = String(raw || '').trim();
    if (!key) continue;
    out.add(key);
    const parsed = parseGroupTargetKey(key);
    if (parsed && parsed.channelId) addGroupChannelBoth(parsed.groupId, parsed.channelId);
  }
  for (const g of groups || []) {
    const gid = String(g?.id || '').trim();
    if (!gid) continue;
    const groupMuted = Boolean(mutedChats?.has?.(`group:${gid}`));
    if (groupMuted) out.add(`group:${gid}`);
    for (const ch of groupAllChannels(g)) {
      const cid = String(ch?.id || '').trim();
      if (!cid) continue;
      const cat = categoryByChannelId(g, cid);
      const catMuted = Boolean(cat && mutedChats?.has?.(`group:${gid}:category:${cat.id}`));
      const chMuted = Boolean(mutedChats?.has?.(groupChannelKey(gid, cid)) || mutedChats?.has?.(`group:${gid}:channel:${cid}`));
      if (groupMuted || catMuted || chMuted) addGroupChannelBoth(gid, cid);
    }
  }
  return [...out];
}

function saveMutedChats() {
  try { localStorage.setItem('agent-chat-muted-chats', JSON.stringify([...state.mutedChats])); } catch { /* 忽略 */ }
  syncAndroidPushAuth();
}

// 跨入口去重 + Android 原生桥接 / Web Notification 统一调度。
function dispatchPlatformNotification(opts = {}) {
  try {
    const dedupeId = String(opts.eventId || '').trim();
    const seen = (window.__agentChatNotifiedIds ||= new Set());
    if (dedupeId) {
      if (seen.has(dedupeId)) return false;
      seen.add(dedupeId);
      if (seen.size > 300) {
        const oldest = seen.values().next().value;
        if (oldest) seen.delete(oldest);
      }
    }
    if (state.notifyPrefs?.dnd === true) return false;
    const tKey = String(opts.targetKey || '').trim();
    if (tKey && isTargetKeyMuted(tKey)) return false;
    const title = String(opts.title || 'AgentChat').slice(0, 80);
    const body = String(opts.body || '').slice(0, 160);
    const category = String(opts.category || 'message');
    const urgent = opts.urgent === true;
    const bridge = window.AgentChatBridge;
    if (bridge) {
      if (bridge.isVisible?.() && !opts.forceNative) return false;
      if (typeof bridge.notifyWithId === 'function') {
        bridge.notifyWithId(dedupeId, title, body, category, urgent);
        return true;
      }
      if (typeof bridge.notify === 'function') {
        bridge.notify(title, body);
        return true;
      }
      return false;
    }
    if (typeof Notification !== 'function') return false;
    if (Notification.permission === 'default') requestNotifyPermission();
    if (Notification.permission !== 'granted') return false;
    if (!opts.allowForeground && !document.hidden && document.hasFocus?.()) return false;
    // 普通消息由 WebAudio 控制音量，避免系统提示音叠加或绕过静音。
    const silent = opts.appSound === true || state.notifyPrefs.sound === false || notifyVolume() === 0;
    const notice = new Notification(title, { body, silent });
    notice.onclick = () => { try { window.focus(); } catch { /* 忽略 */ } notice.close(); };
    setTimeout(() => { try { notice.close(); } catch { /* 忽略 */ } }, 9000);
    return true;
  } catch {
    return false;
  }
}
window.AgentChatNotify = dispatchPlatformNotification;

let _lastServerPushPrefsSig = '';
function syncServerPushPrefs(dnd, mutedList) {
  try {
    if (!state.token || !state.myId) return;
    const payload = JSON.stringify({ dnd: Boolean(dnd), mutedChats: Array.isArray(mutedList) ? mutedList : [] });
    if (payload === _lastServerPushPrefsSig) return;
    _lastServerPushPrefsSig = payload;
    fetch('/api/push/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: payload,
    }).catch(() => { _lastServerPushPrefsSig = ''; });
  } catch { /* 忽略 */ }
}

function syncAndroidPushAuth() {
  try {
    const expandedMuted = expandMutedChatsForAndroid(state.mutedChats, state.groups);
    const isDnd = state.notifyPrefs?.dnd === true;
    syncServerPushPrefs(isDnd, expandedMuted);
    const bridge = window.AgentChatBridge;
    if (!bridge || typeof bridge.setPushAuth !== 'function') return;
    if (!state.token || !state.myId) return;
    const origin = (typeof location !== 'undefined' && /^https?:/i.test(location.origin || '')) ? location.origin : '';
    if (!origin) return;
    const enabled = state.notifyPrefs?.bgPush !== false && !isDnd;
    const muted = JSON.stringify(expandedMuted);
    bridge.setPushAuth(origin, String(state.token), String(state.myId), Boolean(enabled), isDnd, muted);
  } catch { /* 忽略 */ }
}

function clearAndroidPushAuth() {
  try { window.AgentChatBridge?.clearPushAuth?.(); } catch { /* 忽略 */ }
}

// 窗口没在前台才弹通知：网页自己看得见的时候不打扰。
// 安卓走 AgentChatBridge.notifyWithId（系统通知栏）；桌面版用标准 Web Notification。
function nativeNotify(message) {
  try {
    // 2026-11-15：屏蔽的发送者不弹系统通知（双保险）
    if (isSenderBlocked(message)) return;
    const ck = conversationKey(message);
    // 先过一遍节流，不然刷屏
    if (!notifyAllowed(ck)) return;
    const eventId = message?.id ? `${message.kind === 'group' ? 'gm:' : 'pm:'}${message.id}` : '';
    dispatchPlatformNotification({
      eventId,
      title: notifyTitle(message),
      appSound: true,
      body: notifyBody(message),
      targetKey: ck,
      category: message.mentioned ? 'mention' : (message.kind === 'group' ? 'group' : 'message'),
      urgent: Boolean(message.mentioned),
    });
  } catch { /* 忽略 */ }
}

// 一声很轻的提示音：用 WebAudio 现场合成，不占带宽也不用带音频文件。
let notifyAudioCtx = null;
function notifyVolume() {
  const value = state.notifyPrefs.volume;
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 50;
}
function playNotifySound() {
  if (!notifyVolume()) return;
  if (state.notifyPrefs.dnd) return;
  if (state.notifyPrefs.sound === false) return;
  try {
    notifyAudioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (notifyAudioCtx.state === 'suspended') notifyAudioCtx.resume();
    const now = notifyAudioCtx.currentTime;
    const osc = notifyAudioCtx.createOscillator();
    const gain = notifyAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.exponentialRampToValueAtTime(1180, now + 0.07);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.18 * notifyVolume() / 100, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(gain).connect(notifyAudioCtx.destination);
    osc.start(now); osc.stop(now + 0.24);
  } catch { /* 浏览器不给放就算了 */ }
}
function notifyPrefsSave() {
  try { localStorage.setItem('agent-chat-notify', JSON.stringify(state.notifyPrefs)); } catch { /* 忽略 */ }
  syncAndroidPushAuth();
}
function shakeDevice(pattern) {
  if (state.notifyPrefs.dnd) return;
  if (state.notifyPrefs.vibrate === false) return;
  try {
    if (window.AgentChatBridge?.vibrate) { window.AgentChatBridge.vibrate(Array.isArray(pattern) ? 40 : pattern); return; }
  } catch { /* 忽略 */ }
  try { navigator.vibrate?.(pattern); } catch { /* 忽略 */ }
}
function showMessageBanner(message) {
  if (state.notifyPrefs.dnd) return;
  // 2026-11-15：屏蔽的发送者不弹横幅（双保险）
  if (isSenderBlocked(message)) return;
  if (state.notifyPrefs.banner === false) return;
  const stack = $('toast-stack');
  if (!stack) return;

  // 一个会话只留一张卡片：同群/同好友再来消息就更新那张，不再堆新的。
  const chatKey = conversationKey(message);
  const safeKey = String(chatKey).replace(/[^a-zA-Z0-9_-]/g, '_');
  let card = stack.querySelector(`.message-toast[data-chat="${safeKey}"]`);
  const isNew = !card;

  if (!card) {
    card = document.createElement('div');
    card.className = 'toast message-toast';
    card.dataset.chat = safeKey;
    const who = document.createElement('b');
    who.className = 'message-toast-who';
    const text = document.createElement('span');
    text.className = 'toast-text';
    const close = document.createElement('button');
    close.className = 'toast-close'; close.type = 'button'; close.textContent = '×';
    close.onclick = (event) => { event.stopPropagation(); card.remove(); };
    card.append(who, text, close);
    card.onclick = (event) => {
      if (event.target === close) return;
      card.remove();
      const current = card._message || message;
      const target = current.kind === 'group'
        ? { kind: 'group', id: current.groupId, channelId: current.channelId || '' }
        : (current.agentId ? { kind: 'bot', id: current.agentId, channelId: '' } : { kind: 'friend', id: current.peerId || current.userId, channelId: '' });
      if (!target.id) return;
      const name = target.kind === 'group'
        ? (state.groups.find((g) => g.id === target.id)?.name || '群聊')
        : target.kind === 'bot'
          ? (agentById(target.id)?.name || 'Bot')
          : (state.friends.find((f) => f.id === target.id)?.displayName || '好友');
      select(target.kind, target.id, name, target.channelId || '');
      drawConversation({ forceBottom: true });
    };
    stack.append(card);
  }

  // 更新内容（后来的消息覆盖前面的，显示最新那条）
  card._message = message;
  card.querySelector('.message-toast-who').textContent = message.senderName || (message.kind === 'group' ? '群消息' : '新消息');
  // 通知只显示摘要：超过 60 字就截断，完整内容去会话里看
  const rawText = message.text || (message.attachment?.kind === 'image' ? '[图片]' : '[消息]');
  const preview = rawText.length > 60 ? rawText.slice(0, 60) + '…' : rawText;
  card.querySelector('.toast-text').textContent = preview;

  // 同一个群累计几条就显示 "等 N 条"
  const count = (Number(card.dataset.count) || 1) + (isNew ? 0 : 1);
  card.dataset.count = String(count);
  let more = card.querySelector('.toast-more');
  if (count > 1) {
    if (!more) {
      more = document.createElement('span');
      more.className = 'toast-more';
      card.append(more);
    }
    more.textContent = `等 ${count} 条`;
  }

  // 重置自动消失计时
  clearTimeout(card._timer);
  card._timer = setTimeout(() => card.remove(), 6000);

  // 只有新卡片才震一下，连续消息别一直抖
  if (isNew) shakeDevice([0, 35, 45, 35]);
}
// ── +1：点一下就把这句话原样再发一遍 ─────────────────
function canPlusOne(message) {
  if (!message || message.revoked) return false;
  if (message.kind === 'system') return false;
  // 只对纯文本和图片消息开放，撤回/系统消息不参与
  return Boolean(message.text || message.attachment);
}
function plusOneMessage(message) {
  if (!canPlusOne(message)) return;
  const key = targetKey();
  const fingerprint = message.text || message.attachment?.url || '';
  const count = state.plusOnes.get(key + '::' + fingerprint) || 0;
  state.plusOnes.set(key + '::' + fingerprint, count + 1);
  sendPayload(message.text || '', message.attachment || null);
  // 给点过的地方一个反馈
  if (count > 0) show('status', '已 +1');
}
function receiveMessage(message) {
  const key = conversationKey(message);
  const chat = $('chat');
  // 2026-11-15 修复「屏蔽了还在弹通知」：
  //   原来只有渲染层过滤（messageElement 返回 null），
  //   receiveMessage 这个总入口没判断屏蔽名单，
  //   所以被屏蔽的人发消息照样进未读、照样弹通知、照样响。
  //   现在：消息照样存进历史（解除屏蔽后能看到），
  //   但不计未读、不弹通知、不响不震、不进 @ 提醒。
  const blockedSender = !isMine(message) && isSenderBlocked(message);
  const change = storeMessage(key, message);
  if (!change) return;
  if (key === targetKey() && !isMine(message) && !blockedSender && !conversationAtBottom(chat)) bottomUnread++;
  const visible = isConversationCurrentlyVisible(key);
  if (key === targetKey()) showStoredMessage(key,change);
  // 2026-11-29：非本人且未屏蔽的新消息，只要当前会话不可见，就累加未读红点并刷新会话列表。
  if (!isMine(message) && !blockedSender && !visible) {
    state.unread.set(key, (state.unread.get(key) || 0) + 1);
    refreshUnreadBadge();
    renderConversations();
  }
  if (!blockedSender) notifyMentioned(message);
  if (!isMine(message) && !blockedSender) {
    // 好友私聊：对方发来时 userId 是对方、peerId 是我 —— 要用"对方"的 id 当 key，
    // 否则免打扰/未读都会算到自己头上。
    const friendKey = isMine(message)
      ? (message.peerId || message.userId || '')
      : (message.userId || message.peerId || '');
    const chatKey = message.kind === 'group'
      ? 'group:' + (message.groupId || '')
      : (message.agentId ? 'bot:' + message.agentId : 'friend:' + friendKey);
    // 群消息再看频道和分组级别的免打扰
    let quiet = state.mutedChats.has(key) || state.mutedChats.has(chatKey);
    if (!quiet && message.kind === 'group') {
      const gid = message.groupId || '';
      const cid = message.channelId || '';
      if (cid && state.mutedChats.has(groupChannelKey(gid, cid))) quiet = true;
      if (!quiet && cid) {
        const g = state.groups.find((x) => x.id === gid);
        const cat = g ? categoryByChannelId(g, cid) : null;
        if (cat && state.mutedChats.has(`group:${gid}:category:${cat.id}`)) quiet = true;
      }
    }
    if (!quiet && !state.notifyPrefs.dnd) {
      if (document.hidden || !document.hasFocus()) window.AgentChatDesktop?.attention?.(true);
      nativeNotify(message);
      showMessageBanner(message);
      playNotifySound();
    }
  }
  scheduleChatLists(message.kind === 'group');
}
function updateAgentStatus(online, name, agentId) {
  $('external-agents')?.refreshStatus?.();
  if (!agentId) return;
  const isOnline = Boolean(online);
  const agent = agentById(agentId);
  if (agent) { agent.online = isOnline; agent.connectedName = name || agent.connectedName || agent.name; }
  for (const group of state.groups || []) {
    const gAgent = (group.agents || []).find((entry) => String(entry?.id) === String(agentId));
    if (!gAgent) continue;
    gAgent.online = isOnline;
    if (name) gAgent.name = gAgent.name || name;
    const agentsOnline = (group.agents || []).filter((entry) => entry?.online === true).length;
    const usersOnline = Number.isFinite(Number(group.usersOnline))
      ? Number(group.usersOnline)
      : (group.members || []).filter((m) => m?.online === true).length;
    group.agentsOnline = agentsOnline;
    group.onlineCount = usersOnline + agentsOnline;
    if (state.target.kind === 'group' && String(state.target.id) === String(group.id)) {
      renderMembers();
    }
  }
  if (state.target.kind === 'bot' && state.target.id === agentId) {
    show('conversation-subtitle', isOnline ? '本地 Agent 在线' : '本地 Agent 离线', isOnline ? 'on' : 'offline');
  }
  renderConversations();
}

function connect(replace = null) {
  const previous = state.ws;
  if (!state.token || (replace && previous !== replace)) return;
  if (!replace && previous && (previous.readyState === WebSocket.CONNECTING || previous.readyState === WebSocket.OPEN)) return;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.ws = null;
  previous?.close();
  stopHeartbeat();
  const token = state.token;
  show('connection-label', '正在连接平台…');
  const protocol = location.protocol === 'https:' ? 'wss://' : 'ws://';
  // 把"我是哪个平台、现在什么版本"一起报上去：服务端发布新版本时才知道该推 exe 还是 apk。
  const who = new URLSearchParams({ role: 'user', token, platform: platformName() });
  const localVersion = localAppVersion();
  if (localVersion) who.set('appVersion', localVersion);
  const ws = new WebSocket(`${protocol}${location.host}/connect?${who}`);
  state.ws = ws;
  const handshakeTimer = setTimeout(() => {
    if (state.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
    disconnected();
    ws.close();
  }, 12000);
  ws.onmessage = (event) => {
    if (state.ws !== ws) return;
    noteWsActivity();
    // 2026-11-20：坏数据不能让整个 onmessage 崩掉（否则后面所有消息都不处理）
    let message;
    try { message = JSON.parse(event.data); }
    catch (error) { console.warn('[ws] 收到无法解析的消息，已忽略:', String(event.data).slice(0, 120)); return; }
    if (message.type === 'pong' || message.type === 'ping') return;
    if (message.type === 'fish-room-invite') { window.AgentFishOverlay?.showInvite(message); return; }
    if (message.type === 'feedback-pending') window.AgentFeedback?.refresh();
    if (message.type === 'message-ack') { mergeMessageAck(message); return; }
    if (message.type === 'private-message' || message.type === 'group-message') {
      // 自己发的消息靠 id 去重（发送时已在本窗口落过一份）。
      if (!rememberSeen(message.id)) receiveMessage(message);
    }
    if (message.type === 'message-updated') applyMessageUpdate(message.chat, message.message);
    if (message.type === 'message-revoked') {
      // 2026-11-29 撤回广播：覆盖群管理员撤回、普通群成员自撤、好友私聊撤回与多端同步
      const key = message.chat || ('group:' + (message.groupId || ''));
      const list = state.messages.get(key) || [];
      const mid = String(message.id || '');
      const target = list.find((m) => String(m.id) === mid);
      if (target) {
        target.revoked = true;
        target.text = '';
        target.attachment = null;
        target.attachments = undefined;
        if (message.byAdmin) {
          target.revokedByAdmin = true;
          target.revokedBy = message.operatorName || '管理员';
        } else {
          target.revokedByAdmin = false;
          delete target.revokedBy;
        }
        syncLatestForUpdatedMessage(key, list, target);
        if (typeof mentionCards !== 'undefined' && mentionCards?.has?.(mid)) {
          mentionCards.get(mid)?.remove();
          mentionCards.delete(mid);
        }
        if (key === targetKey()) {
          if (!replaceRenderedMessageNode(target)) drawConversation();
        }
        renderConversations();
      } else {
        const curLatest = state.latest.get(key);
        if (curLatest) {
          state.latest.set(key, { ...curLatest, text: message.byAdmin ? '[消息已被管理员撤回]' : '[消息已撤回]' });
          renderConversations();
        }
      }
    }
    if (message.type === 'survey-invite') {
      window.__showSurveyEnvelope?.(message);
    }
    if (message.type === 'platform-notice') {
      // 全平台公告：手机端和桌面端都会收到
      window.__showPlatformNotice?.(message);
    }
    if (message.type === 'reaction-updated') {
      // 2026-11-17：别人点赞了，实时更新
      // 2026-11-20：同时清掉「已查」标记，下次重绘能重新拉取最新状态
      const mid = String(message.messageId || '');
      if (mid) {
        reactionChecked.delete(mid);
        reactionCache.set(mid, message.reactions || {});
        refreshReactionBars(mid);
      }
    }
    if (message.type === 'mention-batch') {
      // 2026-11-15：登录补推离线期间被 @ 的提醒
      const list = Array.isArray(message.items) ? message.items : [];
      list.sort((a, b) => Number(a.at) - Number(b.at));
      for (const it of list) renderMentionCard(it);
    }
    if (message.type === 'platform-notice-batch') {
      // 2026-11-12：登录时补发离线期间错过的公告。逐条弹，不叠在一起。
      const list = Array.isArray(message.items) ? message.items : [];
      const pending = list.filter((it) => it && it.id);
      if (pending.length) {
        // 一条一条弹：等上一条关了再弹下一条
        let i = 0;
        const next = () => {
          if (i >= pending.length) return;
          const item = pending[i++];
          window.__showPlatformNotice?.(item, next);
        };
        next();
      }
    }
    if (message.type === 'delivery-pending') show('status', message.text || '她不在线，消息已经暂存');
    if (message.type === 'announcement-required') {
      // 服务端拦下来了：说明本地这份快照过期了，拉一次最新的再把人请到公告前面。
      loadSocial().then(() => {
        const group = state.groups.find((item) => item.id === message.groupId);
        if (!group) return;
        // 分组公告（scope:'category'）和总公告是两个弹窗，别弹错那一个。
        const category = message.categoryId ? groupCategories(group).find((item) => item.id === message.categoryId) : null;
        if (category) openAnnouncementReader(group, category);
        else openAnnouncementReader(group);
      });
      show('status', message.error || '先看完群公告再发言');
    }
    if (message.type === 'social-updated') loadSocial();
    if (message.type === 'tunnel-state') {
      applyTunnelState(message);
    }
    if (message.type === 'group-presence-list') {
      // 群内在线名单（登录时下发一次），成员面板绿点靠它初始化
      state.groupOnlineFriends = new Set(Array.isArray(message.ids) ? message.ids : []);
      renderMembers();
      renderConversations();
      return;
    }
    if (message.type === 'friend-presence') {
      if (message.online) state.onlineFriends.add(message.id); else state.onlineFriends.delete(message.id);
      renderConversations();
      if (state.target.kind === 'friend' && state.target.id === message.id) select('friend', message.id, currentName());
    }
    if (message.type === 'group-presence') {
      const group = state.groups.find((item) => (item.members || []).some((member) => member.id === message.id));
      if (group) {
        const member = (group.members || []).find((entry) => entry.id === message.id);
        if (member) member.online = message.online === true;
        if (state.target.kind === 'group' && state.target.id === group.id) renderMembers();
      }
    }
    if (message.type === 'friend-presence-list') {
      state.onlineFriends = new Set(Array.isArray(message.ids) ? message.ids : []);
      renderMembers();
      renderConversations();
    }
    if (message.type === 'friend-request') {
      loadSocial().then(() => { if ($('friend-dialog')?.open) renderFriendDialog(); });
      const who = message.from?.displayName || message.from?.publicId || message.from?.id || '有人';
      show('status', `${who} 申请加你为好友`);
      dispatchPlatformNotification({
        eventId: `fr:${message.from?.id || message.from?.publicId || 'user'}:${Number(message.at) || Date.now()}`,
        title: '新的好友申请',
        body: `${who} 申请加你为好友`,
        targetKey: 'social:friend',
        category: 'social',
      });
    }
    if (message.type === 'friend-accepted') {
      loadSocial();
      show('status', `${message.friend?.displayName || message.friend?.id || '对方'} 同意了你的好友申请`);
    }
    if (message.type === 'profile-updated') {
      const profile = message.profile || {};
      if (profile.id === state.myId) {
        // 自己这一端也要跟着变（另一个设备改的，或者本机保存后服务端回推）。
        state.myName = profile.displayName || state.myName;
        state.myAvatar = profile.avatar || '';
        state.myQq = profile.qq || '';
        show('my-name', state.myName);
        renderMyAvatar();
        renderMySettingsAvatar();
      } else {
        state.friends = state.friends.map((friend) => friend.id === profile.id ? { ...friend, displayName: profile.displayName, avatar: profile.avatar } : friend);
        for (const group of state.groups) {
          group.members = (group.members || []).map((member) => member.id === profile.id ? { ...member, displayName: profile.displayName, avatar: profile.avatar } : member);
        }
        renderConversations();
        renderMembers();
      }
    }
    if (message.type === 'agent-updated') loadSocial();
    if (message.type === 'botchat-request' || message.type === 'botchat-result') refreshBotChat();
    if (message.type === 'group-join-request') {
      // 只有群主/管理员会收到这条：群里显示一行"XX 申请加入"，红点走消息提示。
      loadSocial().then(() => { if (state.target.kind === 'group' && state.target.id === message.groupId) renderMembers(); });
      const who = message.from?.displayName || message.from?.publicId || '有人';
      const gName = message.groupName || message.name || '群聊';
      show('status', `${who} 申请加入「${gName}」`);
      dispatchPlatformNotification({
        eventId: `gjr:${message.groupId || 'group'}:${message.from?.id || message.from?.publicId || 'user'}:${Number(message.at) || Date.now()}`,
        title: '入群申请提醒',
        body: `${who} 申请加入「${gName}」`,
        targetKey: message.groupId ? `group:${message.groupId}` : 'social:group',
        category: 'social',
      });
    }
    if (message.type === 'group-joined') {
      loadSocial().then(() => { if (state.target.kind === 'group' && state.target.id === message.groupId) renderMembers(); });
      show('status', `已加入群聊「${message.name || ''}」`);
    }
    if (message.type === 'group-files-updated') {
      // 有人传/删了群文件：本地条目数跟着变，面板开着就顺手刷新。
      const group = state.groups.find((item) => item.id === message.groupId);
      if (group) group.fileCount = Math.max(0, Number(message.count) || group.fileCount || 0);
      if (state.groupFilesId === message.groupId && !$('group-files-dialog').hidden) loadGroupFiles();
      if (state.target.kind === 'group' && state.target.id === message.groupId) renderMembers();
    }
    if (message.type === 'update-available') {
      // 服务端只负责喊一声"有新版本了"，具体大小/下载地址按本机平台再查一次，
      // 免得桌面端被推了安卓包、或者网页端拿到别人的版本号。
      if (message.latest || message.version) showUpdateHint({ ...message, latest: message.latest || message.version });
      refreshUpdate({ silent: true }).then((info) => {
        if (info?.available) {
          showUpdateHint(info);
          showUpdateBanner(info);
        }
      }).catch(() => {});
    }
    if (message.type === 'server-restarting') {
      // 2026-11-19：服务端要重启了，别立刻重连，等它起来再连。
      //   配合服务端优雅退出，把 400+ 客户端的重连打散，避免 502 风暴。
      state.serverRestartAt = Date.now();
      const wait = Math.max(3000, Number(message.retryAfterMs) || 3000);
      // 每个人错峰：基础等待 + 0~3 秒随机
      state.serverRestartDelay = wait + Math.random() * 3000;
      show('connection-label', '服务器正在更新，稍后自动重连…');
    }
    if (message.type === 'agent-status') updateAgentStatus(message.online, message.agentName, message.agentId);
    if (message.type === 'apibot-proactive') {
      try { window.dispatchEvent(new CustomEvent('agent-chat-apibot-proactive', { detail: message })); } catch {}
      const aid = message.id ? `apibot:${message.id}` : '';
      dispatchPlatformNotification({
        eventId: aid,
        appSound: true,
        title: message.botName || '妹妹',
        body: String(message.text || '给你发了一条主动消息').slice(0, 90),
        targetKey: message.botId ? `apibot:${message.botId}` : 'apibot',
        category: 'apibot',
      });
      if (!state.notifyPrefs.dnd && !state.mutedChats.has('apibot:' + message.botId) && (!message.id || !window.__deliveredProactiveIds?.has?.(message.id))) {
        show('status', `${message.botName || '妹妹'}：${String(message.text || '').slice(0, 36)}`);
        playNotifySound();
      }
    }
    if (message.type === 'collab-push') {
      dispatchPlatformNotification({
        eventId: String(message.eventId || ''),
        title: String(message.title || '协作室动态'),
        body: String(message.body || ''),
        targetKey: message.roomId ? `collab:${message.roomId}` : 'collab',
        category: 'collab',
        urgent: Boolean(message.urgent),
      });
    }
    if (message.type === 'error') show('status', message.error);
  };
  function disconnected() {
    clearTimeout(handshakeTimer);
    if (ws._staleProbeTimer) { clearTimeout(ws._staleProbeTimer); ws._staleProbeTimer = null; }
    if (state.ws !== ws) return;
    state.ws = null;
    stopHeartbeat();
    state.wsFailures = (state.wsFailures || 0) + 1;
    if (state.wsFailures === 2 && state.token === token) {
      fetch('/api/me', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) }).then((response) => {
        if (response.status === 401 && state.token === token && state.ws?.readyState !== WebSocket.OPEN) {
          state.token = '';
          clearAndroidPushAuth();
          localStorage.removeItem('agent-chat-token');
          localStorage.removeItem('qqa-platform-token');
          try { sessionStorage.setItem('agent-chat-auth-expired', '1'); } catch {}
          location.reload();
        }
      }).catch(() => {});
    }
    show('connection-label', '连接断开，正在重连');
    // 2026-11-11 修复「切到后台卡住」：
    //   原来 document.hidden 就直接 return，后台断开后再也不重连，
    //   用户切回前台要重新握手 + 补拉历史，感觉像卡死。
    //   现在后台也保持重连，只是间隔放长到 10 秒，减少无谓消耗。
    clearTimeout(state.reconnectTimer);
    // 2026-11-19 修复「莫名其妙连接失败」（反馈 #32）：
    //   原来固定 2.5 秒重连，服务器一重启 400+ 客户端会【同时】锤进来，
    //   瞬时并发把一部分握手打掉，用户就看到「连不上、重开也不行」。
    //   现在改成指数退避 + 随机抖动，把重连分散到不同时刻。
    const fails = Math.max(0, (state.wsFailures || 1) - 1);
    const base = document.hidden ? 2000 : 800;
    const backoff = Math.min(base * Math.pow(2, Math.min(fails, 4)), 15000);
    // 抖动比例随失败次数放大：第 1 次 0-40%，之后逐步到 0-100%
    const jitterRatio = Math.min(0.4 + fails * 0.15, 1);
    const jitter = Math.random() * backoff * jitterRatio;
    let delay = Math.round(backoff * 0.6 + jitter);
    // 2026-11-19：服务端主动通知要重启时，按它给的等待时间错峰，不要抢跑
    if (state.serverRestartDelay) {
      delay = Math.max(delay, Math.round(state.serverRestartDelay));
      state.serverRestartDelay = 0;
    }
    console.log(`[ws] ${fails + 1} 次失败，${delay}ms 后重连`);
    state.reconnectTimer = setTimeout(connect, delay);
  }
  ws.onclose = disconnected;
  ws.onopen = () => {
    clearTimeout(handshakeTimer);
    if (state.ws !== ws) return;
    // 连上了就清零，下次断线重新从最短延迟开始
    state.wsFailures = 0;
    noteWsActivity();
    show('connection-label', '平台已连接');
    startHeartbeat(ws);
    syncAndroidPushAuth();
    // 2026-11-15：连接建立后拉一次未读 @（服务端也会推 mention-batch，这里是双保险）
    setTimeout(() => { if (state.ws === ws) loadMentions().catch(() => {}); }, 400);
    // 重连成功后把断线期间漏掉的消息拉回来（锁屏/切后台时 WS 会被系统掐掉）。
    if (state.wsOpened) syncAfterReconnect(ws);
    else historySyncedAt = Date.now();
    state.wsOpened = true;
    state.pendingResend = null;
  };
  ws.onerror = () => { if (state.ws === ws) show('connection-label', '连接失败，正在重试'); };
}

// ── 手机端连接保活 ────────────────────────────────────────────────
// 安卓锁屏/切后台后 WebView 的 JS 会被冻结，服务端的 ping 我们收不到也回不了，
// 等回到前台那条 WS 早就是具尸体。onclose 不一定触发，界面还显示"已连接"，
// 用户发了消息才发现根本没出去。三件事一起解决：
//   1) 应用层心跳 —— 我们自己发 ping，发现连着没回应就主动断开重连。
//   2) visibilitychange —— 回到前台立刻检查连接，不等那 2.5 秒定时器。
//   3) 重连成功后补拉当前会话的历史，把断线期间漏掉的消息补回来。

function startHeartbeat(ws) {
  stopHeartbeat();
  const intervalMs = document.hidden ? 25000 : 20000;
  state.heartbeatTimer = setInterval(() => {
    if (state.ws !== ws) return;
    // 后台定时器常被浏览器/WebView 节流唤醒：放宽阈值并在疑似超时时先发一次探测，5s 无回包再重连，避免误杀活连接。
    const staleLimit = document.hidden ? 120000 : 60000;
    const now = Date.now();
    if (now - state.lastPong > staleLimit) {
      if (ws.readyState === WebSocket.OPEN && !ws._staleProbeTimer) {
        const probeAt = now;
        try { ws.send(JSON.stringify({ type: 'ping', at: probeAt })); } catch { connect(ws); return; }
        ws._staleProbeTimer = setTimeout(() => {
          ws._staleProbeTimer = null;
          if (state.ws !== ws) return;
          if ((state.lastPong || 0) < probeAt) connect(ws);
        }, 5000);
        return;
      }
      if (!ws._staleProbeTimer) connect(ws);
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'ping', at: now })); } catch { /* 忽略 */ }
      if (historySyncPending) syncAfterReconnect(ws);
    }
  }, intervalMs);
}

function stopHeartbeat() {
  if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; }
}

function noteWsActivity() { state.lastPong = Date.now(); }

// 断线重连后：重新拉好友/群列表（可能有人改过资料），再补当前会话的历史。
/**
 * 2026-11-14：重连后的轻量同步。
 * 只拉最小数据集，不全量重绘 —— 目标是 100ms 内完成。
 */
async function syncLight(ws) {
  try {
    const social = await api('/api/social', { signal: AbortSignal.timeout(8000) });
    if (state.ws !== ws) return false;
    const prevGroupIds = (state.groups || []).map((g) => g.id).join(',');
    state.groups = social.groups || [];
    syncAndroidPushAuth();
    state.friends = social.friends || [];
    state.onlineFriends = new Set(state.friends.filter((f) => f.online).map((f) => f.id));
    state.friendRequests = social.incomingRequests || [];
    state.approvedBots = social.approvedBots || [];
    state.outgoingRequests = social.outgoingRequests || [];
    if (social && typeof social.botRemarks === 'object') state.botRemarks = social.botRemarks || {};
    const nextGroupIds = state.groups.map((g) => g.id).join(',');
    if (prevGroupIds !== nextGroupIds && state.target.kind === 'group') renderMembers();
    notifyPendingRequests();
    renderConversations();
    return true;
  } catch {
    return false;
  }
}

// 服务端历史按 before/beforeId 向前翻。先用会话摘要筛出断线期间有变化的会话。
let historySyncedAt = 0;
let reconnectSync = null;
let historySyncPending = false;
const botContextReset = new Map();

async function fetchMissedMessages(key, since, maxRounds = Infinity) {
  const pages = [];
  const params = new URLSearchParams({ chat: key, limit: '200' });
  while (pages.length < maxRounds) {
    const data = await api('/api/history?' + params, { signal: AbortSignal.timeout(12000) });
    const messages = data.messages || [];
    pages.unshift(messages.filter(message => messageTime(message) >= since));
    const oldest = messages[0];
    const before = oldest && messageTime(oldest);
    const beforeId = String(oldest?.id || '');
    if (!data.hasMore || !before || before < since ||
        (params.get('before') === String(before) && (params.get('beforeId') || '') === beforeId)) break;
    params.set('before', String(before));
    if (beforeId) params.set('beforeId', beforeId);
    else params.delete('beforeId');
  }
  return pages.flat();
}

function refreshVisibleConversation() {
  const key = targetKey();
  if (state.target.kind === 'none' || state.target.kind === 'apiBot' || !isConversationCurrentlyVisible(key)) return;
  const list = state.messages.get(key);
  if (list && (renderedConversation?.messages !== list || renderedConversation.last !== list.at(-1))) drawConversation();
  if (state.unread.delete(key)) {
    refreshUnreadBadge();
    renderConversations();
  }
}

function mergeMissedMessages(key, messages) {
  const added = [];
  for (const item of messages) {
    if (rememberSeen(item.id)) continue;
    const message = { ...item, fromMe: item.fromMe === true };
    if (storeMessage(key, message, { retainHistory: true })) added.push(message);
  }
  return added;
}

async function syncAllNew(key, { maxRounds } = {}) {
  const last = state.messages.get(key)?.at(-1);
  const since = last && messageTime(last);
  if (!since) return 0;
  const reset = botContextReset.get(key);
  if (reset?.pending) return 0;
  const messages = await fetchMissedMessages(key, since, maxRounds);
  return botContextReset.get(key) === reset ? mergeMissedMessages(key, messages).length : 0;
}

function syncAfterReconnect(ws) {
  if (state.ws !== ws || !state.token) return;
  if (reconnectSync?.ws === ws) return reconnectSync.task;
  if (!document.hidden) ensureThemeIntegrity();

  historySyncPending = true;
  const sync = { ws };
  reconnectSync = sync;
  const token = state.token;
  const since = historySyncedAt;
  const through = Date.now();
  const current = () => state.ws === ws && state.token === token;
  sync.task = (async () => {
    syncLight(ws).catch(() => {});
    const activeKey = targetKey();
    if (state.target.kind !== 'none' && state.target.kind !== 'apiBot' && activeKey && !state.historyLoaded.has(activeKey)) {
      loadHistory(activeKey).then(() => {
        if (targetKey() === activeKey) {
          drawConversation({ forceBottom: state.userNearBottom !== false });
          renderConversations();
        }
      }).catch(() => {});
    }
    if (!personalStickersLoaded && !personalStickersRequest) {
      loadPersonalStickers().catch(() => {});
    }
    const { summaries } = await api('/api/history/summaries', { signal: AbortSignal.timeout(12000) });
    if (!current()) return;
    const chats = new Set();
    for (const [key, summary] of Object.entries(summaries || {})) {
      if (Number(summary.at) < since || !/^(bot|friend|group):/.test(key)) continue;
      // 默认频道的读取接口也返回旧版未分频道的群消息。
      const [, groupId] = /^group:([^:]+)$/.exec(key) || [];
      const defaultChannel = groupId && groupById(groupId)?.channels?.[0];
      chats.add(defaultChannel ? groupChannelKey(groupId, defaultChannel.id) : key);
    }
    const keys = [...chats];
    let next = 0;
    let failed = false;
    await Promise.all(Array.from({ length: Math.min(keys.length, 3) }, async () => {
      while (current() && next < keys.length) {
        const key = keys[next++];
        const reset = botContextReset.get(key);
        if (reset?.pending) continue;
        try {
          await state.historyTasks.get(key);
          const messages = await fetchMissedMessages(key, since);
          if (!current()) return;
          if (botContextReset.get(key) !== reset) continue;
          const added = mergeMissedMessages(key, messages);
          if (!added.length) continue;
          const count = added.filter(message => !isMine(message) && !isSenderBlocked(message)).length;
          if (isConversationCurrentlyVisible(key)) {
            // 同一个数组也可能在中间插入消息，不能只靠比对最后一条判断是否重绘。
            if (!conversationAtBottom($('chat'))) bottomUnread += count;
            drawConversation();
          } else if (count) {
            state.unread.set(key, (state.unread.get(key) || 0) + count);
          }
          refreshUnreadBadge();
          renderConversations();
        } catch {
          failed = true;
        }
      }
    }));
    if (current() && !failed) {
      historySyncedAt = Math.max(historySyncedAt, through);
      historySyncPending = false;
    }
  })().catch(() => {}).finally(() => {
    if (reconnectSync === sync) reconnectSync = null;
    if (current()) refreshVisibleConversation();
  });
  return sync.task;
}

// 回到前台：先看 WS 是不是还活着，死了立刻重连，不用等定时器。
let foregroundProbeTimer = null;
let lastWakeProbeAt = 0;
// 2026-12-02 (#55a): unified wake probe shared by visibilitychange/pageshow/online/focus.
function probeAndSyncOnWake() {
  clearTimeout(foregroundProbeTimer);
  if (!state.token) return;
  const ws = state.ws;
  if (!document.hidden) {
    ensureThemeIntegrity();
    try { window.AgentChatDesktop?.attention?.(false); } catch { /* 忽略 */ }
  }
  if (ws?.readyState !== WebSocket.OPEN) {
    connect();
    return;
  }
  startHeartbeat(ws);
  refreshVisibleConversation();
  if (state.target.kind !== 'none' && state.target.kind !== 'apiBot') {
    const activeKey = targetKey();
    if (activeKey && !state.historyLoaded.has(activeKey)) {
      loadHistory(activeKey).then(() => {
        if (targetKey() === activeKey) {
          drawConversation({ forceBottom: state.userNearBottom !== false });
          renderConversations();
        }
      }).catch(() => {});
    }
  }
  restoreStickerIndex();
  if ((!personalStickersLoaded || personalStickersToken !== state.token) && !personalStickersRequest) {
    loadPersonalStickers().catch(() => {});
  }
  const probe = Date.now();
  try { ws.send(JSON.stringify({ type: 'ping', at: probe })); } catch { connect(ws); return; }
  foregroundProbeTimer = setTimeout(() => {
    if (state.ws !== ws) return;
    if (state.lastPong < probe) connect(ws);
    else syncAfterReconnect(ws);
  }, 5000);
}
function throttledWakeProbe(minGap = 1200) {
  const now = Date.now();
  if (now - lastWakeProbeAt < minGap) return;
  lastWakeProbeAt = now;
  probeAndSyncOnWake();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  throttledWakeProbe();
});
document.addEventListener('resume', () => {
  ensureThemeIntegrity();
  throttledWakeProbe();
});
addEventListener('pageshow', (event) => {
  if (event.persisted) throttledWakeProbe();
});
addEventListener('online', () => {
  throttledWakeProbe(0);
});
addEventListener('focus', () => {
  if (document.hidden) return;
  if (state.ws?.readyState !== WebSocket.OPEN || (Date.now() - (state.lastPong || 0)) >= 10000) {
    throttledWakeProbe();
  }
});

function botBadge() { return '<span class="bot-badge" title="Bot">BOT</span>'; }
// A node owns its snapshot. A filtered or removed row can be collected immediately.
const conversationRows = new WeakMap();
function conversationButton(item, previous) {
  const old = previous && conversationRows.get(previous);
  const active = state.target.kind === item.kind && state.target.id === item.id;
  const muted = state.mutedChats.has(item.key);
  const count = muted ? 0 : item.kind === 'group' ? item.groupCount : (state.unread.get(item.key) || 0);
  const className = 'conversation-item' + (active ? ' active' : '') + (item.pinned ? ' pinned' : '');
  const tags = (item.unreadChannels || []).slice(0,3)
    .map(c => `<em class="channel-unread-tag">#${esc(c.name)}${c.n > 1 ? ' ' + c.n : ''}</em>`).join('');
  const reusable = old && old.user === state.myId && old.id === item.id && old.name === item.name &&
    old.avatar === item.avatar && old.publicId === item.publicId;
  const button = reusable ? previous : document.createElement('button');
  if (!reusable) {
    button.dataset.chatKind = item.kind;
    button.dataset.chatId = item.id;
    button.dataset.chatName = item.name || '';
    if (item.kind === 'apiBot') button.dataset.apiBotId = item.id;
    button.innerHTML = avatarMarkup(item.name, item.avatar, item.kind === 'group' ? 'group-avatar' : '') +
      '<span class="conversation-copy"><b></b><small></small></span>' + (item.kind === 'group' ? '' : '<i class="presence"></i>');
    bindConversationActions(button,item);
  }
  if (!reusable || old.active !== active || old.pinned !== item.pinned) button.className = className;
  if (!reusable || old.muted !== muted || old.pinned !== item.pinned) {
    button.querySelector('.conversation-copy b').innerHTML = (item.pinned ? '<i class="pin-mark" title="已置顶">📌</i>' : '') +
      (item.kind === 'bot' || item.kind === 'apiBot' || item.kind === 'character' ? botBadge() : '') + esc(item.name) +
      (muted ? '<i class="muted-bell">🔕</i>' : '');
  }
  if (!reusable || old.sub !== item.sub) button.querySelector('.conversation-copy small').textContent = item.sub || '';
  if (!reusable || old.tags !== tags) {
    const copy = button.querySelector('.conversation-copy');
    copy.querySelector('.channel-unread-row')?.remove();
    if (tags) copy.insertAdjacentHTML('beforeend', '<span class="channel-unread-row">'+tags+'</span>');
  }
  if (item.kind !== 'group' && (!reusable || old.online !== item.online)) {
    const presence = button.querySelector('.presence');
    presence.className = 'presence ' + (item.online ? 'on online' : 'offline');
    presence.title = item.online ? '在线' : '离线';
  }
  if (!reusable || old.count !== count) {
    const badge = button.querySelector('.unread');
    if (count) {
      const next = badge || document.createElement('span');
      next.className = 'unread unread-badge' + (item.kind === 'group' ? '' : ' dm-unread-badge');
      next.textContent = count > 99 ? '99+' : String(count);
      if (!badge) button.append(next);
    } else badge?.remove();
  }
  conversationRows.set(button,{...item,user:state.myId,active,muted,count,tags});
  return button;
}

function bindConversationActions(btn,item) {
  if(item.kind==='character'){
    btn.onclick=()=>window.ACCharacterFriends?.open(item.id);
    return;
  }
  // 群：多分组的先进分组选择区；单分组的直接进它唯一的频道。
  btn.onclick = () => {
    if (item.kind !== 'group') return select(item.kind, item.id, item.name);
    const group = state.groups.find((entry) => entry.id === item.id);
    if (groupCategories(group).length > 1) return select('group', item.id, item.name, '__lobby__');
    const channel = groupChannelById(group, group?.defaultChannelId || '');
    return select('group', item.id, item.name, channel?.id || '');
  };
  // 菜单只在 buildConversationMenu 里写一次 —— 桌面右键和手机长按共用同一份，
  // 以前手机长按是另写的一套，少了「免打扰」「查看资料」，两边行为对不上。
  const buildConversationMenu = () => {
    const chatKey = item.kind + ':' + item.id;
    const muted = state.mutedChats.has(chatKey);
    const items = [];

    // 好友 / 本地 Bot / API Bot 都能看资料
    if (item.kind === 'friend') {
      items.push({ label: '查看资料', onClick: () => openFriendCard(item.id) });
    } else if (item.kind === 'bot') {
      if (state.agents.some((a) => String(a.id) === String(item.id))) {
        items.push({ label: '查看资料', onClick: () => openProfile(item.id) });
      } else {
        items.push({ label: '查看 Bot 信息', onClick: () => show('status', `${item.name}${item.ownerName ? ' · 主人：' + item.ownerName : ' · 好友的 Bot'}`) });
      }
    } else if (item.kind === 'apiBot') {
      // API Bot（含从 QQ Agent 一键导入的）：点开就是完整详情面板，
      // 里面能改名字、头像、模型、人设，也能看技能/记忆/能力。
      items.push({ label: '查看资料', onClick: () => openBotDataPanel('api', item.id, item.name) });
      items.push({ label: '改名字和头像', onClick: () => openApiBotEditById(item.id) });
    }

    // 改备注：API Bot 也允许（只改自己看到的称呼，不动 Bot 本身）
    items.push({ label: '改备注', onClick: () => openRemarkDialog(item.kind, item.id) });

    // 置顶：好友 / Bot / 群都能置顶，列表里排最前面
    {
      const pinned = state.pinnedChats.has(chatKey);
      items.push({
        label: pinned ? '取消置顶' : '置顶',
        onClick: () => {
          if (pinned) state.pinnedChats.delete(chatKey);
          else state.pinnedChats.add(chatKey);
          try { localStorage.setItem('agent-chat-pinned-chats', JSON.stringify([...state.pinnedChats])); } catch { /* 忽略 */ }
          renderConversations();
          show('status', pinned ? `已取消置顶「${item.name}」` : `已置顶「${item.name}」`);
        }
      });
    }

    // 免打扰
    items.push({
      label: muted ? '取消免打扰' : '消息免打扰',
      onClick: () => {
        if (muted) state.mutedChats.delete(chatKey);
        else state.mutedChats.add(chatKey);
        saveMutedChats();
        renderConversations();
        show('status', muted ? '已恢复提醒' : '这个会话已免打扰');
      }
    });

    // 群：可以单独设每个频道/分组的免打扰
    if (item.kind === 'group') {
      const group = state.groups.find((g) => g.id === item.id);
      if (group) {
        const categories = groupCategories(group);
        const channels = groupAllChannels(group);
        // 分组多的群先给分组免打扰
        if (categories.length > 1) {
          for (const cat of categories) {
            const catKey = `group:${group.id}:category:${cat.id}`;
            const catMuted = state.mutedChats.has(catKey);
            items.push({
              label: catMuted ? `「${cat.name}」恢复提醒` : `「${cat.name}」整个分组免打扰`,
              onClick: () => {
                if (catMuted) state.mutedChats.delete(catKey);
                else state.mutedChats.add(catKey);
                saveMutedChats();
                renderConversations();
                show('status', catMuted ? `「${cat.name}」恢复提醒` : `「${cat.name}」已免打扰`);
              }
            });
          }
        }
        // 频道免打扰（频道少的时候也列出来）
        if (channels.length > 1) {
          for (const ch of channels) {
            const chKey = groupChannelKey(group.id, ch.id);
            const chMuted = state.mutedChats.has(chKey);
            items.push({
              label: chMuted ? `#${ch.name} 恢复提醒` : `#${ch.name} 免打扰`,
              onClick: () => {
                if (chMuted) state.mutedChats.delete(chKey);
                else state.mutedChats.add(chKey);
                saveMutedChats();
                renderConversations();
                show('status', chMuted ? `#${ch.name} 恢复提醒` : `#${ch.name} 已免打扰`);
              }
            });
          }
        }
      }
    }

    items.push({ label: '打开聊天', onClick: () => select(item.kind, item.id, item.name) });
    if(item.kind==='friend')items.push({separator:true},{label:'删除好友',danger:true,onClick:()=>removeFriend(item.id)});
    if (item.kind === 'bot') {
      if (state.agents.some((a) => String(a.id) === String(item.id))) {
        items.push({ label: '打开详情面板', onClick: () => openBotDataPanel('local', item.id, item.name) }, { separator: true }, { label: '删除这个 Bot', danger: true, onClick: () => removeAgent(item.id) });
      } else {
        items.push({ separator: true }, { label: '移除这个 Bot', danger: true, onClick: () => removeFriendBotContact(item.id, item.name) });
      }
    }
    return items;
  };

  // 桌面：右键
  btn.oncontextmenu = (event) => {
    event.preventDefault();
    showContextMenu(event, buildConversationMenu());
  };

  // 手机：长按（和右键同一份菜单）
  let holdTimer = null;
  btn.addEventListener('touchstart', (event) => {
    if (holdTimer) clearTimeout(holdTimer);
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (!btn.isConnected) return;
      try { if (window.AgentChatBridge?.vibrate) window.AgentChatBridge.vibrate(20); else navigator.vibrate?.(20); } catch { /* 忽略 */ }
      showContextMenu(
        { clientX: touch.clientX, clientY: touch.clientY, preventDefault() {}, stopPropagation() {} },
        buildConversationMenu()
      );
    }, 550);
  }, { passive: true });
  for (const name of ['touchend', 'touchmove', 'touchcancel']) {
    btn.addEventListener(name, () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } }, { passive: true });
  }
}

// 创建群聊弹窗里"挑哪些 Bot 一起进群"。之前这块是空的 —— 弹窗打开时没人填内容。
function renderAgentPicker() {
  const box = $('agent-picker');
  if (!box) return;
  box.replaceChildren();
  // 本地 Bot + API Bot 都要能在建群时选中
  const apiBots = (window.apiBotState?.bots || []).map((b) => ({ id: b.id, name: b.name, avatar: b.avatar, isApiBot: true }));
  // 2026-11-19：同上，按「有没有 API Bot 配置」分类，不看 isApiBot 标记。
  const _apiIds = new Set(apiBots.map((b) => String(b.id)));
  const allAgents = [
    ...state.agents.filter((a) => !_apiIds.has(String(a.id))).map((a) => ({ ...a, isApiBot: false })),
    ...apiBots.filter((b) => !state.agents.some((a) => String(a.id) === String(b.id) && !_apiIds.has(String(b.id))))
  ];
  if (!allAgents.length) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = '还没有 Bot。先点左上角 ＋ 添加一个，或在「API Bot」页新建一个，再来建群。';
    box.append(hint);
    return;
  }
  for (const agent of allAgents) {
    const label = document.createElement('label');
    label.className = 'pick-item';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = agent.id;
    const mark = document.createElement('span');
    mark.className = 'pick-avatar';
    mark.innerHTML = avatarMarkup(agent.name, agent.avatar);
    const text = document.createElement('span');
    text.className = 'pick-copy';
    text.innerHTML = `<b>${esc(agent.name)}</b><small>${agent.isApiBot ? 'API Bot' : (agent.online ? '在线' : '离线')}</small>`;
    label.append(input, mark, text);
    box.append(label);
  }
}

// 创建群聊时挑好友：只列还没进群的好友。
function renderMemberPicker() {
  const box = $('member-picker');
  if (!box) return;
  box.replaceChildren();
  if (!state.friends.length) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = '还没有好友。建个只有 Bot 的群也行，之后再加好友。';
    box.append(hint);
    return;
  }
  for (const friend of state.friends) {
    const label = document.createElement('label');
    label.className = 'pick-item';
    const input = document.createElement('input');
    input.type = 'checkbox'; input.value = friend.id;
    const mark = document.createElement('span'); mark.className = 'pick-avatar'; mark.innerHTML = avatarMarkup(friend.displayName, friend.avatar || '');
    const text = document.createElement('span'); text.className = 'pick-copy';
    text.innerHTML = `<b>${esc(friend.displayName)}</b><small>好友 · ${esc(friend.id)}</small>`;
    label.append(input, mark, text);
    box.append(label);
  }
}

// 邀请进群：Bot + 好友都能拉。Bot 只能选自己绑定的；好友只能选已经是好友的。
// 群主开了"带 Bot 权限"的普通成员，也能在这里拉自己的 Bot。
function renderInvitePicker() {
  const box = $('invite-picker');
  if (!box) return;
  const group = state.groups.find((item) => item.id === state.inviteGroupId);
  box.replaceChildren();
  if (!group) return;
  const inGroup = new Set((group.agents || []).map((item) => item.id));
  const isOwner = group.ownerId === state.myId;
  const canBots = isOwner || group.canBringBots === true;
  // 群友反馈（2026-11-04）：一键导入的 Bot（API Bot）拉不进群。
  // 原因：这里原来只数 state.agents（本地 Agent），API Bot 在 apiBotState 里，压根没进候选。
  // 现在把两者合并 —— 和「加好友」「@ 面板」那几处的做法保持一致。
  // 候选来源（2026-11-05）：优先用 getApiBotContacts()。
  // apiBotState.bots 只有在打开过 API Bot 面板后才有数据，
  // 没进过面板就是空的 —— 群里邀请 Bot 时会一个都不显示。
  const contactBots = (window.getApiBotContacts?.() || []);
  const stateBots = (window.apiBotState?.bots || []);
  // 合并两个来源，按 id 去重
  const mergedBots = [];
  const seenIds = new Set();
  for (const b of [...contactBots, ...stateBots]) {
    if (!b?.id || seenIds.has(b.id)) continue;
    seenIds.add(b.id);
    mergedBots.push(b);
  }
  const apiBotAgents = mergedBots
    .map((b) => ({ id: b.id, name: b.name, avatar: b.avatar || '', online: b.status === 'ready' || b.status === 'busy', isApiBot: true }));
  // 2026-11-19：同会话列表，按配置存在与否分。
  const _inviteApiIds = new Set(apiBotAgents.map((b) => String(b.id)));
  const allAgents = [
    ...state.agents.filter((a) => !_inviteApiIds.has(String(a.id))).map((a) => ({ ...a, isApiBot: false })),
    ...apiBotAgents,
  ];
  const candidates = canBots ? allAgents.filter((agent) => !inGroup.has(agent.id)) : [];
  $('invite-subtitle').textContent = !canBots
    ? `「${group.name}」还没有给你拉 Bot 进群的权限`
    : candidates.length
      ? `「${group.name}」还能拉这些 Bot 进来`
      : `「${group.name}」里的 Bot 已经都在了`;
  for (const agent of candidates) {
    const label = document.createElement('label');
    label.className = 'pick-item';
    const input = document.createElement('input');
    input.type = 'checkbox'; input.value = agent.id;
    const mark = document.createElement('span'); mark.className = 'pick-avatar'; mark.innerHTML = avatarMarkup(agent.name, agent.avatar);
    const text = document.createElement('span'); text.className = 'pick-copy';
    text.innerHTML = `<b>${esc(agent.name)}</b><small>${agent.isApiBot ? 'API Bot' : (agent.online ? '在线' : '离线')}</small>`;
    label.append(input, mark, text);
    box.append(label);
  }
  if (!canBots) {
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = '可以让群主在成员面板里给你开权限，或者等群主设成"所有人都能带 Bot"。';
    box.append(hint);
  }
  // 好友那一栏
  const friendBox = $('invite-friend-picker');
  if (friendBox) {
    friendBox.replaceChildren();
    const canInvite = isOwner || (group.admins || []).includes(state.myId);
    const inGroupMembers = new Set((group.members || []).map((item) => item.id));
    const friendCandidates = canInvite ? state.friends.filter((friend) => !inGroupMembers.has(friend.id)) : [];
    for (const friend of friendCandidates) {
      const label = document.createElement('label');
      label.className = 'pick-item';
      const input = document.createElement('input');
      input.type = 'checkbox'; input.value = friend.id;
      const mark = document.createElement('span'); mark.className = 'pick-avatar'; mark.innerHTML = avatarMarkup(friend.displayName, friend.avatar || '');
      const text = document.createElement('span'); text.className = 'pick-copy';
      text.innerHTML = `<b>${esc(friend.displayName)}</b><small>好友 · ${esc(friend.id)}</small>`;
      label.append(input, mark, text);
      friendBox.append(label);
    }
    if (!friendCandidates.length) {
      const hint = document.createElement('p');
      hint.className = 'muted';
      hint.textContent = canInvite ? '（没有可邀请的好友）' : '（邀请好友需要群主或管理员权限）';
      friendBox.append(hint);
    }
  }
  $('confirm-invite').disabled = !candidates.length && !(friendBox && friendBox.querySelector('input'));
}

/**
 * 「第一次见到这个会话」的时间，用来给没有聊天记录的新好友/新群排序。
 *
 * 为什么需要：服务端 friends 只存 ID 数组（["21240935", ...]），没有加好友时间。
 * 新加的好友一条消息都没有，排序按 0 算就永远沉在列表最底下，找不到。
 *
 * 做法：前端每次渲染时把没见过的会话记下来，存 localStorage。
 * 第一次见到 = 刚加的好友，自然就排到上面。
 */
const FIRST_SEEN_KEY = 'agent-chat-first-seen';
// Read the fallback timestamps once per list, never from the sort comparator.
function sortConversationItems(list) {
  let firstSeen, dirty = false;
  const now = Date.now();
  for (const item of list) {
    item.key = item.kind + ':' + item.id;
    item.pinned = state.pinnedChats.has(item.key);
    item.at = Number(item.kind === 'group' || item.kind === 'character' ? item.latestAt : state.latest.get(item.key)?.at) || 0;
    if (item.at) continue;
    if (!firstSeen) {
      firstSeen = Object.create(null);
      try { Object.assign(firstSeen,JSON.parse(localStorage.getItem(FIRST_SEEN_KEY)||'{}')); } catch {}
    }
    if (!Number(firstSeen[item.key])) {
      firstSeen[item.key] = now;
      dirty = true;
    }
    item.at = Number(firstSeen[item.key]);
  }
  if (dirty) {
    const recent = Object.entries(firstSeen).sort((a,b)=>b[1]-a[1]).slice(0,500);
    try { localStorage.setItem(FIRST_SEEN_KEY,JSON.stringify(Object.fromEntries(recent))); } catch {}
  }
  list.sort((a,b)=>Number(b.pinned)-Number(a.pinned) || b.at-a.at);
}

function reconcileConversationRows(box, header, list, filter) {
  const previous = new Map();
  for (const row of Array.from(box.children)) {
    const snapshot = conversationRows.get(row);
    if (snapshot) previous.set(snapshot.key,row);
    else row.remove();
  }
  if (header.childNodes.length) box.prepend(header);
  const desired = [];
  for (const item of list) {
    if (filter && !item.name.toLowerCase().includes(filter)) continue;
    const row = conversationButton(item,previous.get(item.key));
    desired.push(row);
    previous.delete(item.key);
  }
  const keep = new Set(desired);
  for (const row of Array.from(box.children)) if (conversationRows.has(row) && !keep.has(row)) row.remove();
  let cursor = box.querySelector('.conversation-item');
  for (const row of desired) {
    if (row === cursor) cursor = cursor.nextElementSibling;
    else if (row.parentNode === box && box.moveBefore) box.moveBefore(row,cursor);
    else box.insertBefore(row,cursor);
  }
}

function renderConversations() {
  const filter = $('conversation-search').value.trim().toLowerCase();
  const box = document.createDocumentFragment();
  syncWorkspace();
  const cardContacts=window.ACCharacterFriends?.contacts()||[];
  const apiContacts=typeof getApiBotContacts==='function'?getApiBotContacts():[];
  // 2026-11-15：会话列表的 sub 也要过滤屏蔽 —— 防止旧数据里 latest 还留着对方的话。
  const safeSub = (kind, id, fallback) => {
    const k = kind === 'bot' ? 'bot:' + id : 'friend:' + id;
    const latest = state.latest.get(k);
    if (latest && latest.senderKey && state.blockedSenders.has(latest.senderKey)) return '已屏蔽';
    // 兜底：老数据的 latest 没有 senderKey，去消息列表看最后一条是谁发的。
    //   否则升级前就屏蔽的人，预览还挂着对方的话。
    if (latest) {
      const list = state.messages.get(k);
      if (Array.isArray(list) && list.length) {
        const last = list[list.length - 1];
        if (last && !isMine(last) && isSenderBlocked(last)) return '已屏蔽';
      }
    }
    return latest?.text || fallback;
  };
  // 2026-11-19：不再用 isApiBot / ab_ 前缀硬编码判断。
  //   判据改成「有没有 API Bot 配置」：有配置的走 apiContacts，
  //   没配置的（哪怕标记残留成 isApiBot:true）按本地 Agent 显示，
  //   这样椿花/桐子这类「配置丢了但连接还在」的 Bot 才能正常出现并在线。
  const _apiConfigured = new Set(apiContacts.map((b) => String(b.id)));
  const _ownAgentIds = new Set(state.agents.map((a) => String(a.id)));
  const _approvedBotMap = new Map((state.approvedBots || []).map((b) => [String(b.id), b]));
  const bots = [...state.agents, ...(state.guestAgents || [])].filter(a => !_apiConfigured.has(String(a.id))).map((agent) => {
    const isGuest = !_ownAgentIds.has(String(agent.id));
    const approvedMeta = isGuest ? _approvedBotMap.get(String(agent.id)) : null;
    return {
      kind: 'bot', id: agent.id, name: (state.botRemarks || {})[agent.id] || agent.name || 'Agent',
      avatar: agent.avatar || approvedMeta?.avatar || '', online: agent.online,
      sub: safeSub('bot', agent.id, isGuest ? `${agent.online ? '在线' : '离线'} · 好友的 Bot` : `${agent.online ? '在线' : '离线'} · 本地 Agent`),
      ...(isGuest ? { approvedBot: true, ownerName: approvedMeta?.ownerName || '' } : {})
    };
  });
  bots.push(...apiContacts.map(b=>({kind:'apiBot',id:b.id,name:(state.botRemarks||{})[b.id]||b.name,avatar:b.avatar,online:b.status==='ready'||b.status==='busy',sub:(()=>{const l=state.latest.get('apiBot:'+b.id);if(l&&l.senderKey&&state.blockedSenders.has(l.senderKey))return '已屏蔽';return l?.text||apiBotContactStatus(b);})()})));
  bots.push(...cardContacts);
  const friends = state.friends.map((friend) => ({
    kind: 'friend', id: friend.id, name: friend.remark || friend.displayName || friend.id, avatar: friend.avatar || '',
    online: state.onlineFriends.has(friend.id),
    sub: safeSub('friend', friend.id, '好友 · 点开聊天'),
    publicId: friend.publicId || friend.id
  }));
  const groups = state.groups.map((group) => {
    const channelList = groupAllChannels(group);
    const latest = groupLatest(group,channelList);
    // 多个频道时，最后一句前面标上"哪个区"：一个群几十个区，不标就不知道在聊什么。
    const tag = channelList.length > 1 && latest?.channelName ? `[${latest.channelName}] ` : '';
    // 有未读时，副标题优先说"哪里在响"
    // 2026-11-15：群预览也要过滤屏蔽
    const latestBlocked = latest && latest.senderKey && state.blockedSenders.has(latest.senderKey);
    let sub = latestBlocked ? '已屏蔽' : `${tag}${latest?.text || (channelList.length > 1 ? `${channelList.length} 个频道` : `${(group.agents || []).length} 个 Bot`)}`;
    const unreadChannels = [];
    for (const ch of channelList) {
      const n = state.unread.get(groupChannelKey(group.id, ch.id)) || 0;
      if (n > 0) unreadChannels.push({ name: ch.name, n });
    }
    if (unreadChannels.length) {
      const total = unreadChannels.reduce((sum, x) => sum + x.n, 0);
      sub = unreadChannels.length === 1
        ? `${total} 条新消息 · #${unreadChannels[0].name}`
        : `${total} 条新消息 · ${unreadChannels.length} 个频道`;
    }
    return {
      kind: 'group', id: group.id, name: group.remark || group.name, avatar: '',
      sub, unreadChannels, latestAt:latest?.at, groupCount:groupUnread(group,channelList)
    };
  });
  // 「消息」= 有聊天记录的会话（按最后一句排序），「好友」= Bot + 真人好友，「群聊」= 群。
  let list;
  // 通过申请批下来的 Bot，也当"好友"显示
  const onlineAgents = new Set(state.agents.filter(a=>a.online).map(a=>a.id));
  const botIds = new Set(bots.map(b=>b.id));
  const approved = (state.approvedBots || []).filter(b=>!botIds.has(b.id)).map((b) => ({
    kind: 'bot', id: b.id, name: b.name, avatar: b.avatar || '',
    online: onlineAgents.has(b.id),
    sub: state.latest.get('bot:' + b.id)?.text || '已同意 · 可以聊天',
    approvedBot: true, ownerName: b.ownerName || ''
  }));

  if (state.view === 'groups') list = groups;
  else if (state.view === 'friends') list = [...bots, ...approved, ...friends];
  else list = [...bots, ...approved, ...friends, ...groups];
  sortConversationItems(list);
  if (!list.length && !filter) {
    const hint = document.createElement('div');
    hint.className = 'list-empty';
    hint.textContent = state.view === 'groups'
      ? '还没有群聊。点下面「＋ 创建群聊」，把 Bot 和好友拉进来一起聊。'
      : state.view === 'friends'
        ? '还没有好友。点上面「＋ 加好友」，输入对方账号就能互相聊天。'
        : '点击左上角 ＋，逐个添加本地 Agent。添加后的 Bot 会固定显示在这里。';
    box.append(hint);
  }
  // 好友申请是"要你动手"的事：消息页和好友页都置顶，群里不打扰。
  if (state.view !== 'groups' && state.friendRequests.length) {
    const head = document.createElement('div');
    head.className = 'list-section-title';
    head.textContent = `好友申请 · ${state.friendRequests.length}（等你处理）`;
    box.append(head);
    for (const request of state.friendRequests) {
      const row = document.createElement('div');
      row.className = 'friend-request-row';
      const botHint = request.botId
        ? ` · 想加你的 Bot「${esc(request.botName || 'Bot')}」`
        : ' · 想加你为好友';
      row.innerHTML = `<div class="request-main">${avatarMarkup(request.displayName, request.avatar || '')}<span class="request-copy"><b>${esc(request.displayName)}</b><small>数字 ID ${esc(request.publicId || request.id)}${botHint}</small></span></div>`;
      const actions = document.createElement('div');
      actions.className = 'request-actions';
      const accept = document.createElement('button');
      accept.className = 'primary'; accept.textContent = '同意';
      accept.onclick = () => acceptFriend(request.id, request.botId || '');
      const reject = document.createElement('button');
      reject.textContent = '拒绝';
      reject.onclick = () => rejectFriend(request.id);
      actions.append(reject, accept);
      row.append(actions);
      box.append(row);
    }
    if (state.view === 'friends') {
      const divider = document.createElement('div');
      divider.className = 'list-section-title';
      divider.textContent = '我的好友';
      box.append(divider);
    }
  }
  reconcileConversationRows($('conversations'),box,list,filter);
}

function renderFriendBadge() {
  const badge = $('friend-badge');
  if (!badge) return;
  // 好友标签角标 = 好友未读消息 + 待处理的好友申请
  let unread = 0;
  for (const [key, n] of state.unread.entries()) {
    if (String(key).startsWith('friend:')) unread += Number(n) || 0;
  }
  const count = unread + (state.friendRequests?.length || 0);
  badge.textContent = count > 99 ? '99+' : String(count);
  badge.classList.toggle('hidden', !count);
}
// 每个申请只飘一次，别每轮刷新都糊用户一脸；处理完/过期了要把对应那条收掉。
function notifyPendingRequests() {
  const alive = new Set(state.friendRequests.map((request) => request.id));
  for (const [id, box] of state.requestToasts) {
    if (!alive.has(id)) { box.remove(); state.requestToasts.delete(id); }
  }
  for (const request of state.friendRequests) {
    if (state.toastedRequests.has(request.id)) continue;
    state.toastedRequests.add(request.id);
    const box = toast(`${request.displayName || request.id} 想加你为好友`, {
      action: '去处理',
      timeout: 12000,
      onAction: () => {
        if (state.view !== 'friends') {
          state.view = 'friends';
          document.querySelectorAll('.list-tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.view === 'friends'));
        }
        renderConversations();
      }
    });
    if (box) state.requestToasts.set(request.id, box);
  }
}
// 加好友弹窗：上面搜人，下面列"别人申请加我"的，点同意就成好友。
function renderFriendDialog() {
  const box = $('friend-requests');
  if (!box) return;
  box.replaceChildren();
  if (!state.friendRequests.length) return;
  const title = document.createElement('p');
  title.className = 'muted';
  title.textContent = '好友申请';
  box.append(title);
  for (const request of state.friendRequests) {
    const row = document.createElement('div');
    row.className = 'friend-request-row';
    row.innerHTML = `<div class="request-main">${avatarMarkup(request.displayName, request.avatar || '')}<span class="request-copy"><b>${esc(request.displayName)}</b><small>数字 ID ${esc(request.publicId || request.id)}</small></span></div>`;
    const actions = document.createElement('div');
    actions.className = 'request-actions';
    const accept = document.createElement('button');
    accept.className = 'primary'; accept.textContent = '同意';
    accept.onclick = () => acceptFriend(request.id);
    const reject = document.createElement('button');
    reject.textContent = '拒绝';
    reject.onclick = () => rejectFriend(request.id);
    actions.append(reject, accept);
    row.append(actions);
    box.append(row);
  }
}
// 全角数字统一成半角，不然「１２３」和「123」在框里看着一样、后端却对不上。
function normalizeDigits(value) {
  return String(value || '').replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/[\s\u200B-\u200D\uFEFF]/g, '');
}
async function sendFriendRequest(botInfo = null) {
  const typed = botInfo?.ownerId || $('friend-id').value.trim();
  const id = normalizeDigits(typed);
  const result = $('friend-result');
  if (!id) { result.textContent = '请填写对方的数字 ID、QQ 号或昵称'; return; }
  try {
    result.textContent = '正在查找…';
    // 先查一遍，把「查无此人」和「是他但不能加」分开说清楚，别让人猜。
    let found = null;
    try {
      found = (await api(`/api/friends/lookup?id=${encodeURIComponent(id)}`)).account || null;
    } catch (lookupError) {
      // 号码类输入最常见的原因是对方没绑 QQ；昵称/账号名则是打错字或重名。
      if (/^\d{5,12}$/.test(id)) {
        throw new Error('没找到这个号码。它既不是哪位好友的数字 ID，也不是谁绑定的 QQ 号 —— 让对方在「我的资料」里看一眼自己的 8 位数字 ID，或者把 QQ 号绑上。');
      }
      throw new Error(`没找到「${typed || id}」。数字 ID、绑定的 QQ 号、昵称都能搜；重名的话得用数字 ID。`);
    }
    if (found?.self) throw new Error('这是你自己的号码，不能加自己');
    if (found?.friend) throw new Error(`你们已经是好友了，「${found.displayName}」就在好友列表里`);
    if (found?.pending) throw new Error(`已经向「${found.displayName}」发过申请了，等对方同意就好`);
    result.textContent = '正在发送…';
    const payload = { id };
    if (botInfo?.botId) payload.botId = botInfo.botId;
    const data = await api('/api/friends/request', { method: 'POST', body: JSON.stringify(payload) });
    const who = data.target?.displayName || id;
    result.textContent = botInfo?.botName
      ? `已向「${who}」发送申请：想加你的 Bot「${botInfo.botName}」`
      : (data.pending ? `已向「${who}」发送好友申请，等对方同意` : '已发送');
    $('friend-id').value = '';
    await loadSocial();
    renderFriendDialog();
  } catch (error) { result.textContent = error.message; }
}
async function acceptFriend(id, botId = '') {
  try {
    await api('/api/friends/accept', { method: 'POST', body: JSON.stringify({ id, botId }) });
    await loadSocial();
    if (typeof renderFriendDialog === 'function') renderFriendDialog();
    show('status', botId ? '已同意，可以和他聊天了' : '你们已经是好友了');
  } catch (error) { show('status', error.message); }
}
async function rejectFriend(id) {
  try { await api('/api/friends/reject', { method: 'POST', body: JSON.stringify({ id }) }); await loadSocial(); renderFriendDialog(); }
  catch (error) { show('status', error.message); }
}
async function removeFriend(id) {
  const friend = friendById(id);
  const yes = await confirmAction({ title: '删除好友', message: `确定把「${friend?.displayName || id}」从好友里删掉吗？聊天记录还在，但以后不能再私聊。`, okText: '删除' });
  if (!yes) return;
  try {
    await api('/api/friends/remove', { method: 'POST', body: JSON.stringify({ id }) });
    if (state.target.kind === 'friend' && state.target.id === id) {
      state.target = { kind: 'none', id: '' };
      $('conversation-title').textContent = 'Agent Chat';
      $('conversation-subtitle').textContent = '选择对话开始聊天';
      drawConversation();
    }
    await loadSocial();
    show('status', '已删除好友');
  } catch (error) { show('status', error.message); }
}

async function loadSocial() {
  const token = state.token;
  const current = () => state.token === token;
  // 会话列表不等待表情包、Bot 列表或全局摘要；各自返回后独立刷新。
  const optional = (route, apply) => api(route, { signal: AbortSignal.timeout(10000) })
    .then(data => { if (current()) apply(data); }).catch(() => {});
  optional('/api/agents', data => {
    state.agents = data.agents || [];
    if (typeof refreshApiBotContacts === 'function') refreshApiBotContacts();
    if (typeof refreshBotChat === 'function') refreshBotChat();
    renderConversations();
    renderLoadedAgents();
  });
  restoreStickerIndex();
  if ((!personalStickersLoaded || personalStickersToken !== state.token) && !personalStickersRequest) {
    setTimeout(() => {
      if (current() && (!personalStickersLoaded || personalStickersToken !== state.token) && !personalStickersRequest) {
        loadPersonalStickers().catch(() => {});
      }
    }, 600);
  }
  optional('/api/history/summaries', data => {
    for (const [key, summary] of Object.entries(data.summaries || {})) {
      const previous = state.latest.get(key);
      if (!previous || Number(summary.at) >= Number(previous.at || 0)) state.latest.set(key, { ...summary, at: Number(summary.at) || 0 });
    }
    renderConversations();
    saveBootSnapshot();
    scheduleRecentHistoryPrefetch();
  });
  const social = await api('/api/social', { signal: AbortSignal.timeout(10000) });
  if (!current()) return;
  state.groups = social.groups || [];
  syncAndroidPushAuth();
  state.friends = social.friends || [];
  state.onlineFriends = new Set(state.friends.filter((friend) => friend.online).map((friend) => friend.id));
  if (state.target.kind === 'group') renderMembers();
  state.friendRequests = social.incomingRequests || [];
  // 通过好友申请批下来的 Bot（能直接聊）
  state.approvedBots = social.approvedBots || [];
  state.outgoingRequests = social.outgoingRequests || [];
  if(typeof refreshApiBotContacts==='function')refreshApiBotContacts();
  if (typeof refreshBotChat === 'function') refreshBotChat();
  renderFriendBadge();
  notifyPendingRequests();
  // 2026-11-12：Bot 备注
  if (social && typeof social.botRemarks === 'object') state.botRemarks = social.botRemarks || {};
  renderConversations();
  renderMembers();
  renderCategoryPicker();
  syncMuteState();
  // 公告刚发布/刚更新时人可能正停在这个群里：直接把公告请到眼前，别让他对着锁住的输入框发呆。
  if (state.target.kind === 'group') {
    const current = state.groups.find((item) => item.id === state.target.id);
    const here = current ? categoryByChannelId(current, state.target.channelId) : null;
    if (current && here && categoryPending(current, here)) {
      const stamp = `${current.id}:cat:${here.id}:${Number(here.announcementAt) || 0}`;
      if (!state.announcementShown.has(stamp)) {
        state.announcementShown.add(stamp);
        setTimeout(() => openAnnouncementReader(current, here), 80);
      }
    }
    if (current && announcementPending(current)) {
      const stamp = `${current.id}:${Number(current.announcementAt) || 0}`;
      if (!state.announcementShown.has(stamp)) {
        state.announcementShown.add(stamp);
        setTimeout(() => openAnnouncementReader(current), 80);
      }
    }
  }
  renderLoadedAgents();
  saveBootSnapshot();
  scheduleRecentHistoryPrefetch();
}

function renderLoadedAgents() {
  renderAgentPicker();
  show('agent-status', state.agents.length ? `${state.agents.length} 个 Bot` : '还没有 Bot');
  const box = $('agent-list');
  box.replaceChildren();
  for (const agent of state.agents) {
    const row = document.createElement('div');
    row.className = 'agent-manage-row';
    row.innerHTML = `${avatarMarkup(agent.name, agent.avatar)}<span class="manage-name"><b>${esc(agent.name)}</b><small>${agent.online ? '在线' : '离线'}</small></span>`;
    const edit = document.createElement('button');
    edit.textContent = '资料';
    edit.onclick = () => openProfile(agent.id);
    const persona = document.createElement('button');
    persona.textContent = '人设';
    persona.onclick = () => openBotPersona(agent);
    const groups = document.createElement('button');
    groups.textContent = '群组';
    groups.title = '限制这个 Bot 只能在哪些群说话';
    groups.onclick = () => openAgentGroups(agent);
    const remove = document.createElement('button');
    remove.className = 'danger-text';
    remove.textContent = '删除';
    remove.onclick = () => removeAgent(agent.id);
    row.append(edit, persona, groups, remove);
    box.append(row);
  }
}

// ── 3.0 动效：同一个元素只换内容的切换（切会话 / 切会话列表）补一个很短的入场；其余入场全在 motion-v3.css ──
const motionReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
function motionEnter(el, { y = 6, duration = 200 } = {}) {
  if (!el || motionReduced?.matches || typeof el.animate !== 'function') return;
  try { el.animate([{ opacity: 0, translate: `0 ${y}px` }, { opacity: 1, translate: '0 0' }], { duration, easing: 'cubic-bezier(.2,.8,.2,1)' }); } catch {}
}
window.AgentChatMotion = { enter: motionEnter };
let lastSelectMotionKey = '';

function select(kind, id, name, channelId = '') {
  window.ACCharacterFriends?.close();
  if(kind==='character')return window.ACCharacterFriends?.open(id);
  // 3.0 动效：真的换了会话才播（同一会话重复 select 不闪）
  const motionKey = `${kind}:${id}:${channelId}`;
  if (motionKey !== lastSelectMotionKey) {
    lastSelectMotionKey = motionKey;
    motionEnter($('chat'));
    motionEnter(document.querySelector('.chat-header .chat-heading'), { y: 0, duration: 160 });
  }
  // #49 voice hygiene: stop any playing voice when switching conversations.
  try { if (typeof playingVoice !== 'undefined' && playingVoice) { playingVoice.pause(); playingVoice = null; } } catch {}

  // 2026-11-19：只有「真的有 API Bot 配置」才走 API Bot 会话。
  //   原来用 ab_ 前缀判断，导致配置已丢失但连接还在的 Bot（椿花/桐子）
  //   点进去会空白 —— 因为 openApiBotConversation 找不到配置。
  if (kind === 'bot' && typeof getApiBotContacts === 'function' && getApiBotContacts().some((b) => String(b.id) === String(id)) && typeof openApiBotConversation === 'function') {
    $('channel-panel')?.classList.add('hidden');
    $('channel-toggle')?.classList.add('hidden');
    $('category-picker')?.classList.add('hidden');
    $('members-panel')?.classList.add('hidden');
    document.body.classList.remove('members-open');
    state.channelDrawer = false;
    return openApiBotConversation(id);
  }
  if (kind === 'apiBot' && typeof openApiBotConversation === 'function') {
    $('channel-panel')?.classList.add('hidden');
    $('channel-toggle')?.classList.add('hidden');
    $('category-picker')?.classList.add('hidden');
    $('members-panel')?.classList.add('hidden');
    document.body.classList.remove('members-open');
    state.channelDrawer = false;
    return openApiBotConversation(id);
  }
  if(typeof leaveApiBotConversation==='function')leaveApiBotConversation();
  if (['market', 'memory', 'apibots', 'space', 'plugins', 'usage'].includes(state.view)) { state.view = 'recent'; syncWorkspace(); }
  bottomUnread = 0;
  // 切会话：默认贴底（用户刚点进来当然想看最新的）
  state.userNearBottom = true;
  // 群聊进来先定位频道：指定的 → 上次待的 → 群默认频道。
  // '__lobby__' 是"先给我看分组选择区"的意思（多分组群从列表点进来时用）。
  let lobby = false;
  let channel = null;
  if (kind === 'group') {
    const group = groupById(id);
    if (channelId === '__lobby__' && groupCategories(group).length > 1) {
      lobby = true;
      // 这个哨兵只在函数内部用，绝不能留在 state.target 里 —— 否则子函数会以为"已经在某个频道"。
      channelId = '';
    } else {
      channel = groupChannelById(group, channelId || state.lastChannel.get(id) || group?.defaultChannelId || '');
      channelId = channel?.id || '';
    }
  } else {
    channelId = '';
  }
  state.target = { kind, id, channelId };
  if (kind === 'group' && channelId) state.lastChannel.set(id, channelId);
  // 切会话时把手机上的频道抽屉收起来，免得它盖在新会话上。
  state.channelDrawer = false;
  state.unread.delete(targetKey());
  refreshUnreadBadge();
  const agent = kind === 'bot' ? agentById(id) : null;
  const group = kind === 'group' ? state.groups.find((item) => item.id === id) : null;
  // 标题后面缀频道名：群大了以后"我在哪个区"必须一眼看见。
  // 手机上横向空间不够，标题只留群名，频道名挪到副标题去，别把标题挤成一条省略号。
  const compact = innerWidth < 760;
  let displayName = name;
  if (kind === 'friend') {
    const friend = state.friends.find((x) => x.id === id);
    if (friend?.remark) displayName = friend.remark;
  } else if (kind === 'group') {
    const g = state.groups.find((x) => x.id === id);
    if (g?.remark) displayName = g.remark;
  }
  const title = kind === 'group' && channel ? (compact ? `${displayName}` : `${displayName} · ${channel.name}`) : displayName;
  show('conversation-title', title);
  $('conversation-title').innerHTML = `${kind === 'bot' ? botBadge() : ''}${esc(title)}`;
  const subtitle = lobby
    ? `${group?.name || '群聊'} · ${groupCategories(group).length} 个分组 · 选一个分组进去聊`
    : kind === 'bot'
      ? (agent?.online ? '本地 Agent 在线' : '本地 Agent 离线')
      : kind === 'friend'
        ? (state.onlineFriends.has(id) ? '好友 · 在线' : '好友 · 消息会存进聊天记录')
        : (group ? (compact && channel && groupAllChannels(group).length > 1 ? `#${channel.name} · 群号 ${group.number || '—'}` : `群号 ${group.number || '—'}${channel && groupAllChannels(group).length > 1 ? ` · ${channel.name}` : ''}${group.joinMode === 'open' ? ' · 无需验证' : group.joinMode === 'question' ? ' · 答题进群' : ' · 需审批'}`) : 'Bot 群聊');
  const presenceKind = kind === 'bot' ? (agent?.online ? 'on' : 'offline')
    : (kind === 'friend' ? (state.onlineFriends.has(id) ? 'on' : 'offline') : null);
  show('conversation-subtitle', subtitle, presenceKind);
  $('member-count').classList.toggle('clickable', kind === 'group');
  // 群聊时显示群设置按钮（原来只有点"多少人"才能开面板，很多人不知道能点）
  $('group-settings')?.classList.toggle('hidden', kind !== 'group');
  show('member-count', group ? `${(group.members || []).length} 人 · ${(group.agents || []).length} 个 Bot` : '');
  // 频道面板：只有多频道/多分组的群才值得占一栏，老群不显示。
  renderChannelPanel();
  // 分组选择区：多分组群从列表点进来先停在这里。频道栏这时候也没意义，收起来。
  renderCategoryPicker();
  // MOBILE-MEMBERS（2026-10-30）：手机上成员面板是 85vw 的浮层，进群就自动开等于把聊天区整个盖掉。
  // 窄屏默认收起，点头部「N 个 Bot」再开。
  if (kind !== 'group') { $('members-panel').classList.add('hidden'); document.body.classList.remove('members-open'); }
  // 切到另一个群时，成员面板也要收起，避免带着上一个群的状态
  if (kind === 'group' && state.target.id && state.target.id !== id) { $('members-panel').classList.add('hidden'); document.body.classList.remove('members-open'); }
  $('bot-settings').classList.toggle('hidden', kind !== 'bot');
  $('bot-clear-context')?.classList.toggle('hidden', kind !== 'bot');
  // 换会话就把 @ 清空，免得把上一个群里的名字带到另一个群。
  state.mentions = [];
  state.quoted = null;
  renderQuoteHint();
  renderMentions();
  $('mention-button').classList.toggle('hidden', kind !== 'group');
  $('chat-files')?.classList.toggle('hidden', kind !== 'group');
  $('mention-panel').classList.add('hidden');
  $('text').placeholder = `发消息给 ${title}${isMobileInputMode() ? '（回车换行）' : ''}`;
  // 切会话一定贴底：用户点进来就是想看最新的，不能沿用上一个群的滚动位置
  state.userNearBottom = true;
  // 2026-11-17：切会话时重置渲染窗口到「最后 100 条」。
  renderStartMap.delete(targetKey());
  const key = targetKey();
  // SWR 秒开（2026-12-03）：若尚未从服务端拉完，就算已有几条实时 WS 新消息到达，也先把本地最近缓存合并进来秒开渲染
  if (!state.historyLoaded.has(key)) {
    const cached = readCachedHistory(key);
    if (cached.length) {
      const list = state.messages.get(key) || [];
      const known = new Set(list.map((item) => item?.id).filter(Boolean));
      for (const item of cached) {
        if (!item?.id || !known.has(item.id)) {
          if (item?.id) known.add(item.id);
          insertMessage(list, item);
        }
      }
      state.messages.set(key, sortMessages(list));
      if (!state.historyMore.has(key)) state.historyMore.set(key, true);
    }
  }
  const initialHistory = state.historyLoaded.has(key) ? null : loadHistory(key, { limit: RENDER_WINDOW });
  const instantSwitch = !!state.messages.get(key)?.length || window.innerWidth<760;
  // 2026-11-17：切会话淡入，消除硬切
  try { $('chat').classList.toggle('chat-switching',!instantSwitch); } catch { /* 忽略 */ }
  drawConversation({ forceBottom: true });
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      try { $('chat').classList.remove('chat-switching'); } catch { /* 忽略 */ }
    });
  });
  initialHistory?.then((res) => {
    if (targetKey() !== key) return;
    if (res && res.added === 0 && !res.changed && renderedConversation?.key === key && renderedConversation?.end === res.total) {
      const topEl = $('chat')?.querySelector('.history-top');
      if (topEl && !res.hasMore && !renderStartMap.get(key)) {
        topEl.textContent = '没有更早的消息了';
      }
      return;
    }
    drawConversation({ forceBottom: state.userNearBottom !== false });
    renderConversations();
  });
  renderConversations();
  if (!$('members-panel')?.classList.contains('hidden')) renderMembers();
  if (innerWidth < 760) {
    document.body.classList.add('chat-open');
    // 2026-11-19：进入会话压一条历史，iOS 左滑 / 安卓返回键可回到列表
    if (!(history.state && history.state.chatOpen)) {
      history.pushState({ chatOpen: true }, '');
    }
  }
  // 进群先看公告：总公告 / 分组公告各弹一次，同一条不反复打扰。
  if (group && !lobby) {
    const category = categoryByChannelId(group, channelId);
    if (category && categoryPending(group, category)) {
      const stamp = `${group.id}:cat:${category.id}:${Number(category.announcementAt) || 0}`;
      if (!state.announcementShown.has(stamp)) {
        state.announcementShown.add(stamp);
        setTimeout(() => { if (state.target.kind === 'group' && state.target.id === group.id && categoryPending(group, category)) openAnnouncementReader(group, category); }, 60);
      }
    }
    if (announcementPending(group)) {
      const stamp = `${group.id}:${Number(group.announcementAt) || 0}`;
      if (!state.announcementShown.has(stamp)) {
        state.announcementShown.add(stamp);
        setTimeout(() => { if (state.target.kind === 'group' && state.target.id === group.id && announcementPending(group)) openAnnouncementReader(group); }, 60);
      }
    }
  }
  // 群友反馈（2026-11-04）：打开聊天窗口手机就自动弹输入法，很烦。
  // 只在桌面端（有物理键盘）自动聚焦，手机/平板上让用户自己点输入框。
  const isTouch = window.matchMedia?.('(pointer: coarse)')?.matches
    || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  if (!isTouch) $('text')?.focus();
}

// 禁言时长：预设六档 + 自定义数字；返回值单位秒，null 表示取消。
function pickMuteDuration(name) {
  return new Promise((resolve) => {
    const dialog = $('mute-dialog');
    $('mute-message').textContent = `选择「${name}」的禁言时长。禁言期间它照样看群消息、照样记进记忆，只是不能说话。`;
    $('mute-number').value = '10';
    $('mute-unit').value = '60';
    document.querySelectorAll('#mute-presets button').forEach((button) => button.classList.remove('active'));
    const finish = (value) => {
      document.querySelectorAll('#mute-presets button').forEach((button) => { button.onclick = null; });
      $('mute-ok').onclick = null; $('mute-cancel').onclick = null; dialog.oncancel = null; dialog.onclose = null;
      if (dialog.open) dialog.close();
      resolve(value);
    };
    document.querySelectorAll('#mute-presets button').forEach((button) => {
      button.onclick = () => { document.querySelectorAll('#mute-presets button').forEach((item) => item.classList.toggle('active', item === button)); $('mute-number').value = String(Math.max(1, Math.round(Number(button.dataset.seconds) / Number($('mute-unit').value)))); };
    });
    $('mute-ok').onclick = () => {
      const amount = Number($('mute-number').value);
      if (!amount || amount <= 0) return;
      const seconds = Math.round(amount * Number($('mute-unit').value));
      finish(Math.max(60, Math.min(30 * 24 * 3600, seconds)));
    };
    $('mute-cancel').onclick = () => finish(null);
    dialog.oncancel = (event) => { event.preventDefault(); finish(null); };
    dialog.showModal();
  });
}

function muteLabel(until) {
  if (!until) return '禁言';
  const left = Number(until) - Date.now();
  if (left <= 0) return '禁言';
  const minutes = Math.ceil(left / 60000);
  if (minutes < 60) return `禁言 ${minutes}分`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) return `禁言 ${hours}小时`;
  return `禁言 ${Math.ceil(hours / 24)}天`;
}

// ── 群成员名片（2026-10-31）────────────────────────────────────────────
// QQ 的习惯：群里点开一个人的头像，能看到号码、能禁言、能直接开小窗。
// 资料只从本地这份 group.members 里取（服务端只把名单发给同群的人）。
function memberCardContext(memberId) {
  const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
  if (!group) return null;
  // 先当真人找，找不到再当 Bot 找 —— Bot 也要能看资料、@、私聊。
  let member = (group.members || []).find((item) => item.id === memberId) || null;
  let bot = null;
  if (!member) {
    const found = (group.agents || []).find((item) => item.id === memberId);
    if (found) {
      bot = { ...found, displayName: found.name };
      member = bot;
    }
  }
  const isOwner = group.ownerId === state.myId;
  const isAdmin = isOwner || (group.admins || []).includes(state.myId);
  const targetIsAdmin = (group.admins || []).includes(memberId);
  return {
    group, member, bot,
    canMute: !!member && !bot && isAdmin && memberId !== state.myId && memberId !== group.ownerId && (isOwner || !targetIsAdmin),
    canMuteBot: !!bot && (isAdmin || String(bot.ownerId || '') === String(state.myId)),
    mutedUntil: bot ? (Number(bot.muteUntil) || 0) : (Number(group.muteUntil?.[memberId]) || 0),
    isFriend: !bot && state.friends.some((friend) => friend.id === memberId)
  };
}
function openMemberCard(memberId, event) {
  if (event) { event.preventDefault(); event.stopPropagation(); }
  const info = memberCardContext(memberId);
  if (!info || !info.group) return;
  const { group, member, bot, canMute, canMuteBot, mutedUntil, isFriend } = info;
  const name = member?.displayName || memberId;
  $('member-card-title').textContent = name;
  $('member-card-name').textContent = name;
  $('member-card-avatar').innerHTML = member?.avatar ? avatarImg(member.avatar) : esc(name.slice(0, 1));
  const tag = bot
    ? (String(bot.ownerId || '') === String(state.myId) ? '我的 Bot' : `${bot.ownerName || '群友'} 的 Bot`)
    : memberId === group.ownerId ? '群主' : (group.admins || []).includes(memberId) ? '管理员' : '群成员';
  $('member-card-tag').textContent = `${group.name} · ${tag}`;
  $('member-card-id').textContent = member?.publicId ? `${member.publicId}` : (memberId === state.myId ? (state.myPublicId || '-') : '-');
  $('member-card-qq').textContent = bot ? (bot.online ? '在线' : '离线') : (member?.qq ? member.qq : (memberId === state.myId && state.myQq ? state.myQq : '未绑定'));
  $('member-card-status').textContent = '';

  // Bot：私聊按钮变成「和它聊天」
  const chat = $('member-card-chat');
  chat.classList.toggle('hidden', memberId === state.myId);
  if (bot) {
    const mine = String(bot.ownerId || '') === String(state.myId);
    chat.textContent = mine ? '和它聊天' : '申请聊天';
    chat.onclick = async () => {
      if (mine) {
        $('member-card-dialog').close();
        select('bot', memberId, name);
        return;
      }
      // 别人的 Bot：向主人申请一次，同意后才能私聊
      try {
        const res = await api('/api/botchat/request', { method: 'POST', body: JSON.stringify({ agentId: memberId }) });
        if (res.status === 'approved') {
          $('member-card-status').textContent = '主人已经同意过了，可以直接聊。';
          $('member-card-dialog').close();
          await refreshBotChat();
          select('bot', memberId, name);
        } else {
          $('member-card-status').textContent = '申请已发给主人，等他同意后就能聊。';
        }
      } catch (error) { $('member-card-status').textContent = error.message; }
    };
  } else {
    chat.textContent = '发私信';
    chat.onclick = () => {
      if (!isFriend) { $('member-card-status').textContent = '你们还不是好友，先加好友才能私聊。'; return; }
      $('member-card-dialog').close();
      select('friend', memberId, name);
    };
  }
  const addFriend = $('member-card-friend');
  if (bot) {
    // 加「这个 Bot」：申请发给它的主人，带上 botId，主人同意后就能和它聊
    const mine = String(bot.ownerId || '') === String(state.myId);
    const already = (state.approvedBots || []).some((b) => b.id === memberId);
    addFriend.classList.toggle('hidden', mine || already || !bot.ownerId);
    addFriend.textContent = '加这个 Bot';
    addFriend.onclick = async () => {
      try {
        const owner = state.friends.find((f) => f.id === bot.ownerId);
        const targetId = owner?.publicId || bot.ownerId;
        await api('/api/friends/request', {
          method: 'POST',
          body: JSON.stringify({ id: targetId, botId: memberId })
        });
        $('member-card-status').textContent = '申请已发给主人，他同意后你就能和这个 Bot 聊天。';
        addFriend.classList.add('hidden');
      } catch (error) { $('member-card-status').textContent = error.message; }
    };
  } else {
    addFriend.classList.toggle('hidden', isFriend || memberId === state.myId || !member?.publicId);
    addFriend.textContent = '加好友';
    addFriend.onclick = async () => {
      try {
        await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ id: member.publicId }) });
        $('member-card-status').textContent = '好友申请已发出，等对方同意。';
        addFriend.classList.add('hidden');
      } catch (error) { $('member-card-status').textContent = error.message; }
    };
  }
  const mute = $('member-card-mute');
  const unmute = $('member-card-unmute');
  const muted = mutedUntil && mutedUntil > Date.now();
  mute.classList.toggle('hidden', !canMute || muted);
  unmute.classList.toggle('hidden', !canMute || !muted);
  mute.onclick = async () => {
    const seconds = await pickMuteDuration(name);
    if (!seconds) return;
    await groupAction(group.id, 'mute', memberId, seconds);
    $('member-card-status').textContent = `已禁言 ${name}。`;
    const again = memberCardContext(memberId);
    openMemberCard(memberId);
    if (again) $('member-card-status').textContent = `已禁言 ${name}。`;
  };
  unmute.onclick = async () => {
    await groupAction(group.id, 'unmute', memberId);
    openMemberCard(memberId);
    $('member-card-status').textContent = `已解除 ${name} 的禁言。`;
  };
  openDialog('member-card-dialog');
}

/**
 * 2026-11-14（反馈 #10）：选频道的对话框。
 * 返回 null = 取消；返回 [] = 全禁；返回 [id...] = 白名单。
 */
function pickChannels(group, botName, current) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.style.cssText = 'width:min(460px,92vw);padding:0;border:0;border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.28);background:#fff';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid #e7ecf3';
    head.innerHTML = `<b style="font-size:16px">${esc(botName)} 能在哪些频道说话</b>`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button'; closeBtn.textContent = '关闭';
    closeBtn.style.cssText = 'padding:6px 14px;border-radius:8px;border:1px solid #d8e0ea;background:#f5f7fa;color:#5a6675;font-size:13px;cursor:pointer';
    closeBtn.onclick = () => { dlg.close(); };
    head.append(closeBtn);
    const body = document.createElement('div');
    body.style.cssText = 'padding:16px 20px';
    const tip = document.createElement('p');
    tip.style.cssText = 'margin:0 0 12px;font-size:12.5px;color:#7a8697';
    tip.textContent = current === null ? '现在：所有频道都响应' : (current.length ? '现在：只能在勾选的频道响应' : '现在：全禁（哪个频道都不响应）');
    body.append(tip);
    const channels = group.channels || [];
    const checked = new Set(Array.isArray(current) ? current : channels.map(c => c.id));
    for (const ch of channels) {
      const label = document.createElement('label');
      label.style.cssText = 'display:flex;align-items:center;gap:8px;padding:7px 0;font-size:14px;cursor:pointer';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = checked.has(ch.id); cb.value = ch.id;
      label.append(cb, document.createTextNode('#' + (ch.name || ch.id)));
      body.append(label);
    }
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;padding:0 20px 18px';
    const save = document.createElement('button');
    save.type = 'button'; save.textContent = '保存';
    save.style.cssText = 'flex:1;padding:9px;border-radius:8px;border:0;background:#3974d8;color:#fff;font-size:14px;cursor:pointer';
    save.onclick = () => {
      const picked = [...body.querySelectorAll('input[type=checkbox]:checked')].map(x => x.value);
      dlg.close();
      resolve(picked);
    };
    const clear = document.createElement('button');
    clear.type = 'button'; clear.textContent = '取消限制（全频道）';
    clear.style.cssText = 'flex:1;padding:9px;border-radius:8px;border:1px solid #d8e0ea;background:#fff;color:#5a6675;font-size:13px;cursor:pointer';
    clear.onclick = () => { dlg.close(); resolve(null); };
    actions.append(save, clear);
    dlg.append(head, body, actions);
    dlg.addEventListener('close', () => { dlg.remove(); resolve(null); }, { once: true });
    document.body.append(dlg);
    dlg.showModal();
  });
}

function renderMembers() {
  const box = $('members');
  box.replaceChildren();
  if (state.target.kind !== 'group') return;
  const group = state.groups.find((item) => item.id === state.target.id);
  if (!group) return;
  // 群名下面显示在线人数：真人和 Bot 分开算，别混成一个数。
  const headLine = $('members-online-count');
  if (headLine) {
    const usersOnline = Number(group.usersOnline);
    const agentsOnline = Number(group.agentsOnline);
    const usersTotal = Number(group.usersTotal);
    const agentsTotal = Number(group.agentsTotal);

    if (Number.isFinite(usersOnline) && Number.isFinite(agentsOnline)) {
      // 标签式：在线：x/y  bot：a/b
      const userTotal = usersTotal || (group.members || []).length;
      let text = `在线：${usersOnline}/${userTotal}`;
      if (agentsTotal) text += `   bot：${agentsOnline}/${agentsTotal}`;
      headLine.textContent = text;
    } else {
      // 老服务端兜底
      const online = Number(group.onlineCount) || 0;
      const total = Number(group.memberCount) || ((group.members || []).length + (group.agents || []).length);
      headLine.textContent = total ? `在线 ${online} / ${total}` : '';
    }
  }
  const isOwner = group.ownerId === state.myId;
  const isAdmin = isOwner || (group.admins || []).includes(state.myId);
  // 进群申请只有群主和管理员看得到：普通成员根本收不到这份数据。
  const joinRequests = group.joinRequests || [];
  if (isAdmin && joinRequests.length) {
    const head = document.createElement('div');
    head.className = 'members-section-title';
    head.textContent = `进群申请 · ${joinRequests.length}`;
    box.append(head);
    for (const request of joinRequests) {
      const row = document.createElement('div');
      row.className = 'friend-request-row';
      row.innerHTML = `<div class="request-main">${avatarMarkup(request.displayName, request.avatar || '')}<span class="request-copy"><b>${esc(request.displayName)}</b><small>数字 ID ${esc(request.publicId || request.id)}${request.answer ? ` · 回答：${esc(request.answer)}` : ''}</small></span></div>`;
      const actions = document.createElement('div');
      actions.className = 'request-actions';
      const reject = document.createElement('button');
      reject.textContent = '拒绝';
      reject.onclick = () => reviewJoinRequest(group.id, request.id, 'reject');
      const accept = document.createElement('button');
      accept.className = 'primary'; accept.textContent = '同意';
      accept.onclick = () => reviewJoinRequest(group.id, request.id, 'approve');
      actions.append(reject, accept);
      row.append(actions);
      box.append(row);
    }
  }
  const keyword = String(state.memberSearch || '').trim().toLowerCase();
  const allMembers = [...(group.members || []).map((item) => ({ ...item, bot: false })), ...(group.agents || []).map((item) => ({ ...item, displayName: item.name, bot: true }))];
  const filteredMembers = allMembers.filter((item) => !keyword || String(item.displayName || '').toLowerCase().includes(keyword));
  const visibleMembers = keyword ? filteredMembers : filteredMembers.slice(0, 8);
  for (const member of visibleMembers) {
    const row = document.createElement('div');
    row.className = 'member';
    const tag = member.bot
      ? (member.ownerId === group.ownerId ? '群主的 Bot' : `${member.ownerName || '成员'} 的 Bot`)
      : (member.id === group.ownerId ? '群主' : (group.admins || []).includes(member.id) ? '管理员' : '成员');
    const humanMuted = !member.bot ? Number(group.muteUntil?.[member.id]) || 0 : 0;
    const muteTag = member.bot ? (member.muted ? `<em class="muted-tag">${muteLabel(member.muteUntil)}</em>` : '') : (humanMuted ? `<em class="muted-tag">${muteLabel(humanMuted)}</em>` : '');
    const onlineNow = member.bot
      ? member.online === true
      : (member.online === true || state.onlineFriends.has(member.id) || state.groupOnlineFriends?.has(member.id) === true);
    // 2026-11-14：群头衔标签
    const titleTag = member.title ? `<em class="member-title">${esc(member.title)}</em>` : '';
    row.innerHTML = `${avatarMarkup(member.displayName, member.avatar || '', onlineNow ? 'presence-online' : '')}<span><b>${member.bot ? botBadge() : ''}${esc(member.displayName)}${titleTag}${muteTag}</b><small>${esc(tag)}</small></span>`;
    // 头像点开就是名片 —— Bot 也一样（看资料、@、私信申请、加好友、禁言）
    {
      const avatarEl = row.querySelector('.avatar-wrap, .avatar');
      if (avatarEl) {
        avatarEl.classList.add('clickable');
        avatarEl.title = '查看资料';
        avatarEl.onclick = () => openMemberCard(member.id);
        avatarEl.oncontextmenu = (event) => member.bot && member.ownerId === state.myId
          ? showContextMenu(event, [{ label: '打开详情面板', onClick: () => openBotDataPanel('local', member.id, member.displayName) }, { label: '查看资料', onClick: () => openMemberCard(member.id) }])
          : openMemberCard(member.id, event);
      }
    }
    // 群主：管所有 Bot、管成员；普通成员：只能管自己带来的 Bot。
    // 2026-10-31：原来每个 Bot 后面挂两个「禁」「一」小按钮，挤成一团还看不懂。
    // 现在统一成「⋯」菜单（手机长按，电脑右键也行），跟改消息/撤回是同一套习惯。
    const canManageBot = member.bot && (isAdmin || member.ownerId === state.myId);
    const canManageHuman = !member.bot && isOwner && member.id !== group.ownerId;
    const buildActions = (event) => {
      const items = [];
      if (member.bot && member.ownerId === state.myId) items.push({ label: '打开详情面板', onClick: () => openBotDataPanel('local', member.id, member.displayName) });
      // 群里对着成员就能 @ 他；Bot 也能 @（@Bot 等于把这条消息点名交给它）
      if (member.id !== state.myId) {
        items.push({ label: '＠ ' + member.displayName, onClick: () => mentionMember(member.id, member.displayName) });
      }
      if (member.bot && canManageBot) {
        items.push(member.muted
          ? { label: '解除禁言', onClick: async () => { const yes = await confirmAction({ title: '解除禁言', message: `让「${member.displayName}」重新能在群里说话？`, okText: '解除', danger: false }); if (yes) await groupAction(group.id, 'unmute', member.id); } }
          : { label: '禁言', onClick: async () => { const seconds = await pickMuteDuration(member.displayName); if (seconds) await groupAction(group.id, 'mute', member.id, seconds); } });
      }
      if (member.bot && canManageBot) {
        items.push({ label: '移出群聊', danger: true, onClick: async () => { const yes = await confirmAction({ title: '移出群聊', message: `确定把「${member.displayName}」移出「${group.name}」吗？Bot 本身不会被删除。`, okText: '移出' }); if (yes) await groupAction(group.id, 'remove', member.id); } });
      }
      // 2026-11-14：群主/管理员可以设置任何人（含 Bot）的头衔
      if (isAdmin && member.id !== state.myId) {
        items.push({
          label: member.title ? ('改头衔（现在是「' + member.title + '」）') : '设置头衔',
          onClick: async () => {
            const next = await askText({
              title: '设置群头衔',
              label: `给「${member.displayName}」一个头衔（最多 12 字，留空 = 清除）`,
              value: member.title || '',
              hint: '比如：群宠、首席摸鱼官、技术支持',
              okText: '保存',
              maxlength: 12,
            });
            if (next === null) return;
            try {
              await api('/api/groups/' + encodeURIComponent(group.id), {
                method: 'POST',
                body: JSON.stringify({ action: 'set-title', targetId: member.id, title: next }),
              });
              show('status', next.trim() ? '已设置头衔：' + next.trim() : '已清除头衔');
              await loadSocial();
              renderMembers();
            } catch (e) { show('status', e.message); }
          }
        });
      }
      if (isOwner && !member.bot && member.id !== group.ownerId) {
        const adminNow=(group.admins||[]).includes(member.id);
        items.push({label:adminNow?'取消管理员':'设为管理员',onClick:()=>changeGroupAdmin(group.id,member.id,!adminNow)});
        const allowed = group.botPolicy === 'all' || (group.botPerms || []).includes(member.id);
        items.push({ label: allowed ? '收回带 Bot 权限' : '允许带 Bot 进群', onClick: async () => {
          if (group.botPolicy === 'all') { show('status', '现在所有人默认都能带 Bot，先在群设置里切成"仅指定成员"'); return; }
          await groupAction(group.id, allowed ? 'revoke-bots' : 'grant-bots', member.id);
          show('status', allowed ? `已收回「${member.displayName}」的 Bot 权限` : `「${member.displayName}」现在可以拉自己的 Bot 进群了`);
        } });
        items.push({ label: '移出群聊', danger: true, onClick: async () => { const yes = await confirmAction({ title: '移出群聊', message: `确定把「${member.displayName}」移出「${group.name}」吗？`, okText: '移出' }); if (yes) await groupAction(group.id, 'remove', member.id); } });
      }
      if (items.length) showContextMenu(event, items);
    };
    // 普通成员也要能打开菜单 @ 别人（包括 Bot），这里不受管理权限限制。
    if (member.id !== state.myId && (!member.bot || true)) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'member-more';
      more.title = '更多';
      more.textContent = '⋯';
      more.onclick = (event) => buildActions(event);
      row.append(more);
      row.oncontextmenu = (event) => { event.preventDefault(); buildActions(event); };
    } else if (canManageBot || canManageHuman) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'member-more';
      more.title = '更多';
      more.textContent = '⋯';
      more.onclick = (event) => buildActions(event);
      row.append(more);
      row.oncontextmenu = (event) => {
        if (member.bot) { event.preventDefault(); buildActions(event); }
      };
    }
    box.append(row);
  }
  // 人多时只露前几排，其余进弹窗找；保证群设置始终伸手可及。
  if (!keyword && filteredMembers.length > visibleMembers.length) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'members-show-all';
    more.textContent = `查看全部群友（${filteredMembers.length}）`;
    more.onclick = () => openAllMembers(group);
    box.append(more);
  }

  // ── 群设置：全都收进一个可折叠的卡片里（Nono 2026-10-31：「感觉也有点粗糙了 应该收纳一下」）
  // 原来一条条虚线框堆在成员列表下面，像后台表单，还占掉半屏。现在默认只露一行摘要，
  // 想改哪项再展开 —— 常用的是聊天和成员，不是这些开关。
  // 2026-11-14：屏蔽名单（本地，只影响自己）
  if (state.blockedSenders.size) {
    const blockCard = document.createElement('div');
    blockCard.className = 'group-settings';
    const blockHead = document.createElement('button');
    blockHead.type = 'button';
    blockHead.className = 'group-settings-head';
    blockHead.innerHTML = `<b>已屏蔽 <span class="blocked-count">${state.blockedSenders.size}</span> 人</b><small class="summary">点开管理</small><i class="chev">›</i>`;
    const blockPanel = document.createElement('div');
    blockPanel.className = 'group-settings-body';
    blockPanel.hidden = true;
    blockHead.onclick = () => {
      const open = blockPanel.hidden;
      blockPanel.hidden = !open;
      blockHead.querySelector('.summary').style.opacity = open ? '0' : '1';
    };
    // 把 key 翻译成人名
    const resolveName = (key) => {
      const [kind, id] = key.split(':');
      if (kind === 'bot') {
        const bot = (group.agents || []).find((a) => a.id === id) || agentById(id);
        return bot?.name || ('Bot ' + id);
      }
      const member = (group.members || []).find((m) => m.id === id);
      return member?.displayName || ('群友 ' + id);
    };
    for (const key of [...state.blockedSenders]) {
      const row = document.createElement('div');
      row.className = 'group-settings-row';
      row.innerHTML = `<span>${esc(resolveName(key))}</span><em>${key.startsWith('bot:') ? 'Bot' : '群友'}</em>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'policy-switch';
      btn.textContent = '解除屏蔽';
      btn.onclick = () => { setSenderBlocked(key, false); renderMembers(); };
      row.append(btn);
      blockPanel.append(row);
    }
    if (!state.blockedSenders.size) blockPanel.append(document.createTextNode('（空）'));
    blockCard.append(blockHead, blockPanel);
    box.append(blockCard);
  }

  // 2026-11-14（反馈 #10，梦）：Bot 频道白名单
  if (isAdmin && (group.agents || []).length) {
    const botCard = document.createElement('div');
    botCard.className = 'group-settings';
    const botHead = document.createElement('button');
    botHead.type = 'button';
    botHead.className = 'group-settings-head';
    const restricted = Object.keys(group.botChannels || {}).length;
    botHead.innerHTML = `<b>Bot 频道</b><small class="summary">${restricted ? restricted + ' 个 Bot 已限制' : '所有频道都响应'}</small><i class="chev">›</i>`;
    const botPanel = document.createElement('div');
    botPanel.className = 'group-settings-body';
    botPanel.hidden = true;
    botHead.onclick = () => {
      const open = botPanel.hidden;
      botPanel.hidden = !open;
      botHead.querySelector('.summary').style.opacity = open ? '0' : '1';
    };
    const channels = group.channels || [];
    for (const agent of (group.agents || [])) {
      const allow = (group.botChannels || {})[agent.id];
      const row = document.createElement('div');
      row.className = 'group-settings-row bot-channel-row';
      const label = document.createElement('span');
      label.innerHTML = `${botBadge()}${esc(agent.name || agent.id)}<em class="bot-channel-state">${!Array.isArray(allow) ? '全频道' : (allow.length ? allow.length + ' 个频道' : '全禁')}</em>`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'policy-switch';
      btn.textContent = '设置';
      btn.onclick = async () => {
        // 用多选对话框
        const picked = await pickChannels(group, agent.name || agent.id, Array.isArray(allow) ? allow : null);
        if (picked === null) return;
        try {
          await api('/api/groups/' + encodeURIComponent(group.id), {
            method: 'POST',
            body: JSON.stringify({ action: 'set-bot-channels', agentId: agent.id, channels: picked }),
          });
          await loadSocial();
          renderMembers();
          show('status', picked === null ? '已取消限制' : '已设置 ' + (agent.name || agent.id) + ' 的频道');
        } catch (e) { show('status', e.message); }
      };
      row.append(label, btn);
      botPanel.append(row);
    }
    botCard.append(botHead, botPanel);
    box.append(botCard);
  }

  const settingsCard = document.createElement('div');
  settingsCard.className = 'group-settings';
  const wasOpen = state.groupSettingsOpen.get(group.id) === true;
  if (wasOpen) settingsCard.classList.add('open');
  const summaryBits = [];
  summaryBits.push(group.joinMode === 'open' ? '无需验证' : group.joinMode === 'question' ? '答题进群' : '需审批');
  if (group.muteAll) summaryBits.push('全员禁言');
  summaryBits.push(group.filePolicy === 'admin' ? '文件仅管理' : '文件所有人');
  if (group.announcement) summaryBits.push(announcementPending(group) ? '公告待读' : '有公告');
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'group-settings-head';
  head.innerHTML = `<b>群设置</b><small class="summary">${esc(summaryBits.join(' · '))}</small><i class="chev">›</i>`;
  const panel = document.createElement('div');
  panel.className = 'group-settings-body';
  panel.hidden = !wasOpen;
  // 展开就把摘要淡掉：摘要本来就是折叠时的代替品，展开后还有一行小字在上面纯属重复。
  const syncHead = () => {
    const open = settingsCard.classList.contains('open');
    panel.hidden = !open;
    head.querySelector('.summary').style.opacity = open ? '0' : '1';
    state.groupSettingsOpen.set(group.id, open);
  };
  head.onclick = () => { settingsCard.classList.toggle('open'); syncHead(); };
  syncHead();
  const addRow = (label, value, options = []) => {
    const row = document.createElement('div');
    row.className = 'group-settings-row';
    row.innerHTML = `<span>${esc(label)}</span><em class="${options.warn ? 'warn' : ''}">${value}</em>`;
    for (const option of options.buttons || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `policy-switch${option.on ? ' on' : ''}`;
      button.textContent = option.text;
      button.onclick = option.onClick;
      row.append(button);
    }
    panel.append(row);
    return row;
  };

  if (isAdmin) {
    // 2026-11-19：改群名（反馈 #33「没有改群名的功能」）
    addRow('群名', esc(group.name || '—'), {
      buttons: [{
        text: '改名',
        onClick: async () => {
          const next = await askText({ title: '改群名', label: '新的群名', value: group.name || '', placeholder: '最多 30 个字', okText: '保存', maxlength: 30 });
          if (next === null) return;
          const trimmed = String(next).trim();
          if (!trimmed) { show('status', '群名不能为空'); return; }
          if (trimmed === group.name) return;
          await saveGroupName(group.id, trimmed);
          renderMembers();
        }
      }]
    });
    addRow('群号', esc(group.number || '—'), { buttons: [{ text: '复制', onClick: async () => { if (await copyText(group.number || '')) show('status', '群号已复制'); } }] });
    addRow('加群方式', group.joinMode === 'open' ? '无需验证' : group.joinMode === 'question' ? '答题进群' : '需审批', {
      buttons: [{
        text: '修改', onClick: async () => {
          const mode = await askText({ title: '加群方式', label: 'approval 需审批 / question 答题 / open 无需验证', value: group.joinMode || 'approval', hint: '填 approval、question 或 open', okText: '下一步' });
          if (mode === null || !mode.trim()) return;
          if (!['approval', 'question', 'open'].includes(mode.trim())) { show('status', '只能是 approval、question 或 open'); return; }
          let question = group.joinQuestion || '';
          let answer = '';
          if (mode.trim() === 'question') {
            question = await askText({ title: '答题进群', label: '问题', value: question, okText: '下一步' }) ?? null;
            if (question === null) return;
            answer = await askText({ title: '答题进群', label: '答案（答对自动进群）', value: '', okText: '保存' }) ?? null;
            if (answer === null) return;
          }
          await saveGroupJoin(group.id, mode.trim(), question, answer);
        }
      }]
    });
    addRow('全员禁言', group.muteAll ? '已开启' : '关闭', {
      warn: group.muteAll,
      buttons: [{
        text: group.muteAll ? '解除' : '开启', on: group.muteAll,
        onClick: async () => {
          if (!group.muteAll) {
            const yes = await confirmAction({ title: '全员禁言', message: '开启后群里只有群主和管理员能发言，Bot 也只在群主/管理员名下才说话。随时可以关掉。', okText: '开启禁言', danger: false });
            if (!yes) return;
          }
          await setGroupRules(group.id, { muteAll: !group.muteAll });
          show('status', group.muteAll ? '已解除全员禁言' : '已开启全员禁言');
        }
      }]
    });
    addRow('群文件上传', group.filePolicy === 'admin' ? '仅群主/管理员' : '所有人', {
      buttons: [{
        text: group.filePolicy === 'admin' ? '放开' : '仅管理',
        onClick: async () => {
          await setGroupRules(group.id, { filePolicy: group.filePolicy === 'admin' ? 'all' : 'admin' });
          show('status', group.filePolicy === 'admin' ? '已放开：所有群成员都能上传群文件' : '已限制：只有群主和管理员能上传群文件');
        }
      }]
    });
    // 谁能带 Bot 进群：只给指定的人，或者全放开。
    const allowedCount = (group.botPerms || []).length;
    addRow('带 Bot 进群', group.botPolicy === 'all' ? '所有人' : allowedCount ? `指定 ${allowedCount} 人` : '仅群主', {
      buttons: [{
        text: group.botPolicy === 'all' ? '仅指定' : '所有人',
        onClick: async () => {
          await groupAction(group.id, 'bot-policy', group.botPolicy === 'all' ? 'owner' : 'all');
          show('status', group.botPolicy === 'all' ? '已改回：只有群主和指定成员能带 Bot' : '已放开：群里所有人都能带自己的 Bot 进来');
        }
      }]
    });
  }
  // 总群组公告：所有人都能看；群主/管理员多一个「编辑」。
  const hasAnnouncement = Boolean(group.announcement);
  addRow('总群组公告', hasAnnouncement ? (announcementPending(group) ? '待阅读' : '已发布') : '未设置', {
    warn: hasAnnouncement && announcementPending(group),
    buttons: [
      { text: hasAnnouncement ? '查看' : (isAdmin ? '写一条' : '—'), onClick: () => { if (hasAnnouncement) openAnnouncementReader(group); else if (isAdmin) openAnnouncementEditor(group); } },
      ...(isAdmin ? [{ text: '编辑', onClick: () => openAnnouncementEditor(group) }] : [])
    ]
  });
  // 当前分组的公告：跟总公告分开，各管各的分组。多分组群才单列一行。
  const hereCategory = categoryByChannelId(group, state.target.channelId);
  if (hereCategory && groupCategories(group).length > 1) {
    const catHas = Boolean(hereCategory.announcement);
    const catPending = categoryPending(group, hereCategory);
    addRow(`「${hereCategory.name}」公告`, catHas ? (catPending ? '待阅读' : '已发布') : '未设置', {
      warn: catHas && catPending,
      buttons: [
        { text: catHas ? '查看' : (isAdmin ? '写一条' : '—'), onClick: () => { if (catHas) openAnnouncementReader(group, hereCategory); else if (isAdmin) openAnnouncementEditor(group, hereCategory); } },
        ...(isAdmin ? [{ text: '编辑', onClick: () => openAnnouncementEditor(group, hereCategory) }] : []),
        // 每个分组的公告都能在这直接改：管理员从任意分组点进来都能编辑别的分组。
        ...(isAdmin ? [{ text: '全部', onClick: () => openCategoryAnnouncementManager(group) }] : [])
      ]
    });
  } else if (isAdmin && groupCategories(group).length > 1) {
    addRow('分组公告', `${groupCategories(group).filter((item) => item.announcement).length} 个分组已设置`, {
      buttons: [{ text: '管理', onClick: () => openCategoryAnnouncementManager(group) }]
    });
  }
  // 群文件也收进设置卡：原来它单独一颗大按钮，跟上面的开关不是一回事，看着乱。
  // 现在每个人都有一行，点「打开」进文件面板。分组里的文件默认只看当前分组。
  const fileCat = hereCategory && groupCategories(group).length > 1 ? hereCategory : null;
  addRow('群文件', `${group.fileCount || 0} 个`, { buttons: [{ text: '打开', onClick: () => openGroupFiles(group.id, fileCat?.id || '') }] });
  // 频道分组：管理员进去管，普通成员看到的是当前有几个区。
  const channelCount = groupAllChannels(group).length;
  addRow('频道分组', channelCount > 1 ? `${groupCategories(group).length} 个分组 · ${channelCount} 个频道` : '未分区', {
    buttons: [{ text: isAdmin ? '管理' : '切换', onClick: () => { if (isAdmin) openChannelManager(); else if (innerWidth >= 760) { $('channel-panel').classList.remove('hidden'); renderChannelPanel(); } else show('status', '点标题旁边的频道按钮切换频道'); } }]
  });
  settingsCard.append(head, panel);
  box.append(settingsCard);
  if (isOwner) {
    const inviteTop = document.createElement('button');
    inviteTop.className = 'members-invite'; inviteTop.textContent = '＋ 邀请 Bot / 好友';
    inviteTop.onclick = () => openInvite(group.id);
    box.append(inviteTop);
    const footer = document.createElement('div');
    footer.className = 'members-footer';
    const dissolve = document.createElement('button');
    dissolve.className = 'danger-text'; dissolve.textContent = '解散群聊';
    dissolve.onclick = () => dissolveGroup(group.id);
    footer.append(dissolve);
    box.append(footer);
  } else {
    const footer = document.createElement('div');
    footer.className = 'members-footer';
    if (group.canBringBots) {
      const add = document.createElement('button');
      add.className = 'invite-text'; add.textContent = '＋ 拉我的 Bot 进群';
      add.onclick = () => openInvite(group.id);
      footer.append(add);
    }
    const leave = document.createElement('button');
    leave.className = 'danger-text'; leave.textContent = '退出群聊';
    leave.onclick = () => leaveGroup(group.id);
    footer.append(leave);
    box.append(footer);
  }
}
async function groupAction(groupId, action, id, duration) {
  try { await api(`/api/groups/${groupId}`, { method: 'POST', body: JSON.stringify({ action, id, duration }) }); await loadSocial(); }
  catch (error) { show('status', error.message); }
}
// 群规（全员禁言 / 谁能传文件）：改完只刷新本地这一份 group 快照，不惊动整个社交列表。
async function setGroupRules(groupId, patch) {
  try {
    const data = await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'POST', body: JSON.stringify({ action: 'rules', ...patch }) });
    const group = state.groups.find((item) => item.id === groupId);
    if (group && data.group) Object.assign(group, {
      muteAll: data.group.muteAll, filePolicy: data.group.filePolicy, fileCount: data.group.fileCount,
      announcement: data.group.announcement, announcementAt: data.group.announcementAt,
      announcementRequired: data.group.announcementRequired, announcementPending: data.group.announcementPending
    });
    renderMembers();
    return true;
  } catch (error) { show('status', error.message); return false; }
}

// ── 群文件面板 ───────────────────────────────────────────────────────────
// 2026-11-01：文件按分组分。传了 categoryId 就只看这个分组的文件；
// 不传（老入口 / 单分组群）就是整个群。
async function openGroupFiles(groupId, categoryId = '') {
  state.groupFilesId = groupId;
  state.groupFilesCat = categoryId || '';
  const group = state.groups.find((item) => item.id === groupId);
  $('group-files-title').textContent = `群文件 · ${group?.name || ''}`;
  $('group-files-policy').textContent = '加载中…';
  $('group-file-list').replaceChildren();
  openDialog('group-files-dialog');
  await loadGroupFiles();
}
async function loadGroupFiles() {
  const groupId = state.groupFilesId;
  if (!groupId) return;
  const list = $('group-file-list');
  try {
    const categoryId = state.groupFilesCat || '';
    const query = categoryId ? `?cat=${encodeURIComponent(categoryId)}` : '';
    const data = await api(`/api/groups/${encodeURIComponent(groupId)}/files${query}`);
    const group = state.groups.find((item) => item.id === groupId);
    if (group) { group.fileCount = (data.files || []).length; group.filePolicy = data.filePolicy || group.filePolicy; }
    const category = categoryId ? groupCategories(group).find((item) => item.id === categoryId) : null;
    const scope = category ? `「${category.name}」分组 · ` : '';
    $('group-files-policy').textContent = data.canUpload
      ? `${scope}共 ${(data.files || []).length} 个文件 · 所有成员都能上传`
      : `${scope}共 ${(data.files || []).length} 个文件 · 只有群主和管理员能上传`;
    $('group-file-upload').classList.toggle('hidden', !data.canUpload);
    list.replaceChildren();
    // 分组切换条：多分组群才有意义。
    if (group && groupCategories(group).length > 1) {
      const tabs = document.createElement('div');
      tabs.className = 'group-file-tabs';
      const all = document.createElement('button');
      all.type = 'button'; all.textContent = '全部'; all.className = categoryId ? '' : 'active';
      all.onclick = async () => { state.groupFilesCat = ''; await loadGroupFiles(); };
      tabs.append(all);
      for (const item of groupCategories(group)) {
        const tab = document.createElement('button');
        tab.type = 'button'; tab.textContent = item.name; tab.className = item.id === categoryId ? 'active' : '';
        tab.onclick = async () => { state.groupFilesCat = item.id; await loadGroupFiles(); };
        tabs.append(tab);
      }
      list.append(tabs);
    }
    if (!data.files?.length) {
      const empty = document.createElement('p');
      empty.className = 'muted group-files-empty';
      empty.textContent = category ? '这个分组还没有群文件，点下面的按钮传第一个。' : '群文件还是空的，点下面的按钮传第一个。';
      list.append(empty);
      return;
    }
    for (const file of data.files) {
      const row = document.createElement('div');
      row.className = 'group-file-row';
      const link = document.createElement('a');
      link.className = 'group-file-main';
      link.href = file.url;
      link.download = file.name || '';
      link.onclick = (e) => {
        if (typeof window.agentChatSaveFile === 'function') {
          e.preventDefault();
          window.agentChatSaveFile({ url: file.url, filename: file.name || '' }).catch(() => {});
        }
      };
      link.innerHTML = `<span class="file-icon">${esc(fileIcon(file.name))}</span><span class="file-copy"><b>${esc(file.name)}</b><small>${esc(fileSize(file.size) || '—')} · ${esc(file.uploaderName || '')} · ${new Date(Number(file.at) || Date.now()).toLocaleDateString('zh-CN')}</small></span>`;
      row.append(link);
      const act = document.createElement('span');
      act.className = 'group-file-actions';
      const forward = document.createElement('button');
      forward.type = 'button'; forward.textContent = '发到聊天'; forward.title = '把这个文件作为文件消息发到当前群里';
      forward.onclick = () => { sendPayload('', { kind: 'file', url: file.url, name: file.name, size: file.size }); show('status', '已发到聊天'); };
      act.append(forward);
      const del = document.createElement('button');
      del.type = 'button'; del.textContent = '删'; del.title = '从群文件里删掉（不会删聊天里的消息）';
      del.onclick = async () => {
        const yes = await confirmAction({ title: '删除群文件', message: `把「${file.name}」从群文件里删掉？`, okText: '删除' });
        if (!yes) return;
        try { await api(`/api/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(file.id)}`, { method: 'DELETE' }); await loadGroupFiles(); renderMembers(); show('status', '已删除'); }
        catch (error) { show('status', error.message); }
      };
      act.append(del);
      row.append(act);
      list.append(row);
    }
  } catch (error) {
    $('group-files-policy').textContent = error.message;
  }
}
async function uploadGroupFiles(files) {
  const groupId = state.groupFilesId;
  if (!groupId) return;
  // 上传落到当前看的那个分组：分类视图里传的就归这个分类，全部视图里传的归默认分组。
  const categoryId = state.groupFilesCat || '';
  for (const file of files) {
    try {
      show('status', `正在上传 ${file.name} …`);
      const uploaded = await uploadFile(file);
      if (!uploaded?.url) continue;
      await api(`/api/groups/${encodeURIComponent(groupId)}/files`, {
        method: 'POST',
        body: JSON.stringify({ url: uploaded.url, name: uploaded.name || file.name, size: uploaded.size || file.size, kind: 'file', categoryId })
      });
    } catch (error) { show('status', error.message); }
  }
  show('status', '');
  await loadGroupFiles();
  renderMembers();
}
async function reviewJoinRequest(groupId, id, action) {
  try {
    await api('/api/groups/review', { method: 'POST', body: JSON.stringify({ groupId, id, action }) });
    await loadSocial();
    show('status', action === 'approve' ? '已同意，对方进群了' : '已拒绝这条申请');
  } catch (error) { show('status', error.message); }
}
// 2026-11-19：改群名（反馈 #33）
async function saveGroupName(groupId, name) {
  try {
    const data = await api(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'rename', name })
    });
    const group = state.groups.find((item) => item.id === groupId);
    if (group && data.group?.name) group.name = data.group.name;
    // 群名变了，标题和左侧列表都要跟着刷新
    if (state.target.kind === 'group' && state.target.id === groupId) {
      const title = data.group?.name || name;
      $('conversation-title').textContent = title;
      $('text').placeholder = `发消息给 ${title}`;
    }
    renderConversations();
    show('status', '群名已改为「' + (data.group?.name || name) + '」');
    return true;
  } catch (error) { show('status', error.message); return false; }
}

async function saveGroupJoin(groupId, joinMode, joinQuestion, joinAnswer) {
  try {
    await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'POST', body: JSON.stringify({ action: 'join-settings', joinMode, joinQuestion, joinAnswer }) });
    await loadSocial();
    show('status', '进群方式已更新');
    return true;
  } catch (error) { show('status', error.message); return false; }
}

function openInvite(groupId) {
  state.inviteGroupId = groupId;
  renderInvitePicker();
  openDialog('invite-dialog');
}

async function removeAgent(agentId) {
  // 2026-11-19：同上，按「有没有 API Bot 配置」判断，不看前缀。
  if (typeof getApiBotContacts === 'function' && getApiBotContacts().some((b) => String(b.id) === String(agentId)) && typeof deleteApiBotContact === 'function') return deleteApiBotContact(agentId);
  const agent = agentById(agentId);
  if (!agent) return;
  const yes = await confirmAction({
    title: '删除 Bot',
    message: `确定删除「${agent.name}」吗？本地 Agent 的历史和记忆不会被删除，只是从这台平台上摘掉；要重新连回来需要重新生成连接地址。`,
    okText: '删除'
  });
  if (!yes) return;
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' });
    if (state.target.kind === 'bot' && state.target.id === agentId) {
      state.target = { kind: 'none', id: '' };
      $('conversation-title').textContent = 'Agent Chat';
      $('conversation-subtitle').textContent = '选择对话开始聊天';
      $('bot-settings').classList.add('hidden');
      $('bot-clear-context')?.classList.add('hidden');
      drawConversation();
    }
    await loadSocial();
    show('status', '已删除');
  } catch (error) { show('status', error.message); }
}

async function removeFriendBotContact(agentId, displayName = '') {
  const id = String(agentId || '').trim();
  if (!id) return;
  const bot = agentById(id) || (state.approvedBots || []).find((b) => String(b.id) === id);
  const label = displayName || (state.botRemarks || {})[id] || bot?.name || '这个 Bot';
  const yes = await confirmAction({
    title: '移除 Bot 联系人',
    message: `确定移除「${label}」吗？只从你的好友/消息列表移除并撤销聊天授权，不会删除对方的 Bot 或记忆。`,
    okText: '移除'
  });
  if (!yes) return;
  try {
    await api('/api/botchat/remove', { method: 'POST', body: JSON.stringify({ agentId: id }) });
    state.guestAgents = (state.guestAgents || []).filter((a) => String(a.id) !== id);
    state.approvedBots = (state.approvedBots || []).filter((b) => String(b.id) !== id);
    if (state.target.kind === 'bot' && String(state.target.id) === id) {
      state.target = { kind: 'none', id: '' };
      $('conversation-title').textContent = 'Agent Chat';
      $('conversation-subtitle').textContent = '选择对话开始聊天';
      $('bot-settings')?.classList.add('hidden');
      $('bot-clear-context')?.classList.add('hidden');
      drawConversation();
    }
    renderConversations();
    await loadSocial();
    if (typeof refreshBotChat === 'function') await refreshBotChat();
    show('status', `已移除「${label}」`);
  } catch (error) { show('status', error.message || '移除失败'); }
}

async function leaveGroup(groupId) {
  const group = state.groups.find((item) => item.id === groupId);
  if (!group) return;
  const yes = await confirmAction({
    title: '退出群聊',
    message: `确定退出「${group.name}」吗？退出后就收不到这个群的消息了，Bot 本身不会被删除。`,
    okText: '退出'
  });
  if (!yes) return;
  try {
    await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'POST', body: JSON.stringify({ action: 'leave' }) });
    if (state.target.kind === 'group' && state.target.id === groupId) {
      state.target = { kind: 'none', id: '' };
      $('conversation-title').textContent = 'Agent Chat';
      $('conversation-subtitle').textContent = '选择对话开始聊天';
      $('members-panel').classList.add('hidden');
      drawConversation();
    }
    await loadSocial();
    show('status', '已退出群聊');
  } catch (error) { show('status', error.message); }
}

async function dissolveGroup(groupId) {
  const group = state.groups.find((item) => item.id === groupId);
  if (!group) return;
  const yes = await confirmAction({
    title: '解散群聊',
    message: `确定解散「${group.name}」吗？群里的 Bot 不会被删除，本地历史与记忆也不受影响。`,
    okText: '解散'
  });
  if (!yes) return;
  try {
    await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    if (state.target.kind === 'group' && state.target.id === groupId) {
      state.target = { kind: 'none', id: '' };
      $('conversation-title').textContent = 'Agent Chat';
      $('conversation-subtitle').textContent = '选择对话开始聊天';
      $('members-panel').classList.add('hidden');
      drawConversation();
    }
    await loadSocial();
    show('status', '群聊已解散');
  } catch (error) { show('status', error.message); }
}

// @ 功能：只有群聊才有。选中的人在输入框上方显示成小标签，发出去时带给平台，
// 平台只把消息递给被 @ 的 Bot；不选就是全群都收到（和以前一样）。
function renderMentions() {
  const box = $('reply-hint');
  if (!box) return;
  box.replaceChildren();
  const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
  if (!group || !state.mentions.length) return;
  const label = document.createElement('span');
  label.className = 'reply-hint-label';
  label.textContent = '提醒：';
  box.append(label);
  for (const id of state.mentions) {
    const agent = [...(group.agents || []), ...(group.members || []).map(m => ({...m, name:m.displayName || m.id}))].find((item) => item.id === id);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'mention-chip';
    chip.innerHTML = `@${esc(agent?.name || 'Bot')}<i>×</i>`;
    chip.onclick = () => { state.mentions = state.mentions.filter((value) => value !== id); renderMentions(); };
    box.append(chip);
  }
}
function renderMentionPanel() {
  const box = $('mention-list');
  if (!box) return;
  box.replaceChildren();
  const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
  if (!group) return;
  const keyword = String(state.mentionQuery || '').toLowerCase();
  const candidates = [
    ...(group.members || []).filter(item => item.id !== state.myId).map(item => ({ id: item.id, name: item.displayName, avatar: item.avatar, human: true, online: state.onlineFriends.has(item.id) })),
    ...(group.agents || []).map(item => ({ id: item.id, name: item.name, avatar: item.avatar, human: false, online: item.online }))
  ].filter(item => !keyword || String(item.name || '').toLowerCase().includes(keyword));

  // 群主/管理员才有「@全体成员」
  const canAtAll = group.ownerId === state.myId || (group.admins || []).includes(state.myId);
  if (canAtAll && !keyword) {
    const allRow = document.createElement('label');
    allRow.className = 'pick-item pick-all';
    const allBox = document.createElement('input');
    allBox.type = 'checkbox';
    allBox.checked = state.mentions.includes('@all');
    const allMark = document.createElement('span');
    allMark.className = 'pick-avatar pick-all-avatar';
    allMark.textContent = '全';
    const allText = document.createElement('span');
    allText.className = 'pick-copy';
    allText.innerHTML = '<b>@全体成员</b><small>提醒群里所有人（仅群主和管理员）</small>';
    allRow.append(allBox, allMark, allText);
    allRow.onclick = (event) => {
      if (event.target === allBox) return;
      event.preventDefault();
      allBox.checked = !allBox.checked;
      allBox.onchange();
    };
    allBox.onchange = () => {
      const input = $('text');
      if (allBox.checked) {
        state.mentions = [...new Set([...state.mentions, '@all'])];
        if (!input.value.includes('@全体成员')) {
          const at = Math.min(Math.max(0, input.selectionStart ?? input.value.length), input.value.length);
          input.value = input.value.slice(0, at) + '@全体成员 ' + input.value.slice(input.selectionEnd ?? at);
          input.focus();
          input.setSelectionRange(at + 6, at + 6);
        }
      } else {
        state.mentions = state.mentions.filter((v) => v !== '@all');
        input.value = input.value.split('@全体成员 ').join('').split('@全体成员').join('');
        input.focus();
      }
      renderMentions();
    };
    box.append(allRow);
  }
  // 勾选/取消都同步到输入框：勾上就自动补「@名字 」，取消就把这段文字删掉。
  function syncMentionText(agent, checked) {
    const input = $('text');
    const token = '@' + agent.name;
    if (checked) {
      // 已经手动打过完整名字就别重复插
      if (input.value.includes(token)) return;

      // 群友反馈（2026-11-04）：手动打了一半「@神」再勾选「神鲸」，
      // 会变成「@神@神鲸」。原因是只判断了完整 token，没管光标前的半截 @。
      // 这里把光标前那段不完整的 @xxx 先吃掉，再插入完整名字。
      let at = Number.isFinite(input.selectionStart) ? input.selectionStart : (Number.isFinite(state.mentionStart) ? state.mentionStart : input.value.length);
      at = Math.min(Math.max(0, at), input.value.length);

      // 先把「光标前」和「光标后」切开 —— 后面所有操作都基于这两段，
      // 不能再用会变化的 at 去切原字符串（那样会把刚删掉的半截又拼回来）。
      let before = input.value.slice(0, at);
      let after = input.value.slice(at);

      // 往回找最近的 @，且中间不能有空格（有空格说明是上个词，不是这次要补的）
      const tailMatch = /@[^\s@]*$/.exec(before);
      if (tailMatch) {
        // 把这段半截 @xxx 删掉，从 @ 的位置重新插入
        before = before.slice(0, before.length - tailMatch[0].length);
      }

      // 插入后收一下连续空格，避免「@神鲸  你好」这种双空格
      const merged = (before + token + ' ' + after).replace(/[ \t]{2,}/g, ' ');
      input.value = merged;
      const caret = Math.min(merged.length, before.length + token.length + 1);
      input.focus();
      input.setSelectionRange(caret, caret);
      return;
    }

    // 取消勾选：去掉「@名字 」（含尾随空格），再去掉残留的「@名字」
    input.value = input.value.split(token + ' ').join('').split(token).join('');
    // 顺手清掉可能留下的连续空格
    input.value = input.value.replace(/[ \t]{2,}/g, ' ').replace(/^\s+/, '');
    input.focus();
  }

  for (const agent of candidates) {
    const row = document.createElement('label');
    row.className = 'pick-item';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = state.mentions.includes(agent.id);
    input.onchange = () => {
      if (input.checked) {
        state.mentions = [...new Set([...state.mentions, agent.id])];
        syncMentionText(agent, true);
      } else {
        state.mentions = state.mentions.filter((value) => value !== agent.id);
        syncMentionText(agent, false);
      }
      renderMentions();
      input.focus();
    };
    const mark = document.createElement('span'); mark.className = 'pick-avatar'; mark.innerHTML = avatarMarkup(agent.name, agent.avatar);
    const text = document.createElement('span'); text.className = 'pick-copy';
    text.innerHTML = `<b>@${esc(agent.name)}</b><small>${agent.muted ? muteLabel(agent.muteUntil) : agent.online ? '在线' : '离线'}${agent.human ? '' : ' · Bot'}</small>`;
    row.append(input, mark, text);
    // 点整行也能勾选（原来只有真人行能点，Bot 行点了没反应）
    row.onclick = (event) => {
      if (event.target === input) return;
      event.preventDefault();
      input.checked = !input.checked;
      input.onchange();
    };
    box.append(row);
  }
}

let builtinStickerRequest, builtinStickerLoaded = false, builtinStickerError = '';
function loadBuiltinStickers() {
  if (builtinStickerRequest || builtinStickerLoaded) return;
  builtinStickerError = '';
  builtinStickerRequest = api('/api/stickers/builtin', { signal: AbortSignal.timeout(10000) }).then(data => {
    state.builtinStickers = Array.isArray(data.stickers) ? data.stickers : [];
    builtinStickerLoaded = true;
  }).catch(error => { builtinStickerError = error.message || '预设表情加载失败'; }).finally(() => {
    builtinStickerRequest = null;
    if (state.stickerTab === 'builtin') renderStickers();
  });
}

let personalStickersRequest, personalStickersLoaded = false, personalStickersError = '', personalStickersToken = '';

// Store only same-site media references. Never carry the previous login's collection forward.
const STICKER_INDEX='ac-favorite-index-v1';
function restoreStickerIndex(){
  if(!state.myId||!state.token||personalStickersToken===state.token)return;
  state.stickers=[];
  personalStickersToken=state.token;
  personalStickersLoaded=false;personalStickersError='';
  try{
    const item=JSON.parse(localStorage.getItem(STICKER_INDEX)||'null');
    if(item?.owner===state.myId && item.fp===bootTokenFingerprint(state.token) &&
       Date.now()-item.when<86400000 && Array.isArray(item.list))
      state.stickers=item.list.filter(x=>/^\/media\/[^/?#]+$/.test(x?.url));
  }catch{}
}
let stickerRevision=0;
function setPersonalStickers(items, token = state.token) {
  if(token!==state.token || !Array.isArray(items))return;
  const previous = state.stickers;
  const changed=previous.length!==items.length||items.some((v,i)=>v.id!==previous[i]?.id||v.url!==previous[i]?.url);
  const needsPaint=changed||(!personalStickersLoaded&&!items.length)||!!personalStickersError;
  state.stickers = items;
  if(state.myId && token && (changed||!personalStickersLoaded))try{
    const list=items.filter(x=>/^\/media\/[^/?#]+$/.test(x.url)).slice(0,100)
      .map(({id,url,kind})=>({id,url,kind}));
    localStorage.setItem(STICKER_INDEX,JSON.stringify({owner:state.myId,fp:bootTokenFingerprint(token),when:Date.now(),list}));
  }catch{}
  personalStickersLoaded = true;
  personalStickersToken = token || '';
  personalStickersError = '';
  if(state.stickerTab==='mine' && needsPaint)renderStickers();
}

async function refreshPersonalStickers() {
  const seq=++stickerRevision, reqToken=state.token, owner=state.myId;
  const data = await api('/api/stickers', { signal: AbortSignal.timeout(15000) });
  if(seq!==stickerRevision || state.token!==reqToken || owner!==state.myId)return;
  setPersonalStickers(data.stickers || [], reqToken);
}

async function loadPersonalStickers({ force = false } = {}) {
  restoreStickerIndex();
  if (personalStickersToken && personalStickersToken !== state.token) {
    personalStickersLoaded = false;
    personalStickersError = '';
    state.stickers = [];
  }
  if (personalStickersRequest && personalStickersRequest.ownerToken===state.token && !force) return personalStickersRequest;
  const ownerToken=state.token, expectedRevision=stickerRevision+1;
  personalStickersError = '';
  const req = refreshPersonalStickers()
    .catch((error) => {
      if(expectedRevision!==stickerRevision || ownerToken!==state.token || personalStickersRequest!==req)return;
      personalStickersError = error?.message || '收藏表情加载失败，请重试';
    })
    .finally(() => {
      if(personalStickersRequest!==req)return;
      personalStickersRequest=null;
      if(ownerToken!==state.token)return;
      if(personalStickersError && !state.stickers.length && state.stickerTab==='mine')renderStickers();
    });
  req.ownerToken=ownerToken;
  personalStickersRequest = req;
  return req;
}

function protectSticker(tile,img,url){
  let tried=false,tag,timer,failed=false;
  const retry=()=>{
    clearTimeout(timer);
    if(!tile.isConnected)return;
    tag?.remove();tag=null;tile.classList.remove('sticker-broken');
    img.src=appendRetryParam(url,Date.now());
  };
  img.addEventListener('error',()=>{
    if(!tile.isConnected)return;
    failed=true;
    if(!tried){
      tried=true;timer=setTimeout(retry,850);return;
    }
    tile.classList.add('sticker-broken');
    tile.title='图片暂未加载，点一下重试';tile.style.cursor='pointer';
    if(!tag){tag=document.createElement('span');tag.className='sticker-broken-tag';tag.textContent='重试';tile.append(tag)}
  });
  img.addEventListener('load',()=>{clearTimeout(timer);failed=false;tag?.remove();tag=null;tile.classList.remove('sticker-broken');tile.style.cursor='';tile.title=img.alt||'表情'});
  tile.addEventListener('click',e=>{
    if(failed){e.preventDefault();e.stopImmediatePropagation();retry()}
  },true);
}
function renderStickers() {
  const grid = $('emoji-grid');
  if (!grid || $('emoji-panel')?.classList.contains('hidden')) return;
  grid.replaceChildren();

  grid.scrollTop = 0;
  document.querySelector('.emoji-preview')?.classList.remove('show');
  // 顶部两个专栏（横向切换，保持上一版的轻量布局）
  const tabs = document.createElement('div');
  tabs.className = 'emoji-tabs';
  for (const [key, label] of [['mine', '我的收藏'], ['builtin', '预设表情']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = state.stickerTab === key ? 'active' : '';
    button.textContent = label;
    button.onclick = () => { state.stickerTab = key; renderStickers(); };
    tabs.append(button);
  }
  grid.append(tabs);

  const wrap = document.createElement('div');
  wrap.className = 'emoji-grid-inner';
  grid.append(wrap);

  // 2026-11-12 反馈修复：stickerTab 万一是个无效值，以前直接 return，
  // 结果整个面板空白，连「添加表情」按钮都没有 —— 用户以为坏了。
  // 现在兜底回「我的收藏」，保证总有上传入口。
  if (!['mine', 'builtin'].includes(state.stickerTab)) state.stickerTab = 'mine';
  if (state.stickerTab === 'builtin') {
    if (!builtinStickerLoaded && !builtinStickerError) loadBuiltinStickers();
    const list = window.filterQqcNativeStickers?.(state.builtinStickers || []) ?? (state.builtinStickers || []);
    if (!list.length) {
      const hint = document.createElement('p');
      hint.className = 'muted emoji-hint';
      hint.textContent = builtinStickerError || (builtinStickerLoaded ? '暂无可显示的预设表情' : '正在读取预设表情…');
      wrap.append(hint);
      if (builtinStickerError) {
        const retry = document.createElement('button');
        retry.type = 'button'; retry.textContent = '重新加载';
        retry.onclick = () => { loadBuiltinStickers(); renderStickers(); };
        wrap.append(retry);
      }
      return;
    }
    // 三套表情：鲸鱼表情排最上面（新一组），下面才是 QQ 两套
    const groups = [
      { id: 'whale', name: '鲸鱼表情' },
      { id: 'qq', name: 'QQ 表情' },
      { id: 'qqfull', name: 'QQ 全身小表情' }
    ];
    for (const group of groups) {
      const items = list.filter((item) => item.pack === group.id);
      if (!items.length) continue;
      const title = document.createElement('p');
      title.className = 'emoji-section-title';
      title.textContent = group.name;
      wrap.append(title);
      const row = document.createElement('div');
      row.className = 'emoji-row';
      for (const sticker of items) {
        const tile = document.createElement('div');
        tile.className = 'emoji-tile builtin';
        tile.title = sticker.name || '';
        tile.innerHTML = '<img src="' + esc(sticker.url) + '" alt="' + esc(sticker.name || '表情') + '" loading="lazy" decoding="async">';
        protectSticker(tile,tile.querySelector('img'),sticker.url);
        tile.onclick = () => sendAttachment({ kind: 'image', url: sticker.url });
        bindStickerHover(tile, sticker.url);
        row.append(tile);
      }
      wrap.append(row);
    }
    return;
  }

  // 2026-11-12 反馈修复：上传按钮原来放在列表最后，收藏一多就要滚到底才看得到，
  // 很多人（尤其安卓）以为「加不了表情包」。现在挪到最前面。
  restoreStickerIndex();
  if (personalStickersToken && personalStickersToken !== state.token) {
    personalStickersLoaded = false;
    personalStickersError = '';
    state.stickers = [];
  }
  if (!personalStickersLoaded && !personalStickersRequest && !personalStickersError) {
    loadPersonalStickers();
  }
  const addWrap = document.createElement('div');
  addWrap.className = 'emoji-add-row';
  wrap.append(addWrap);

  // 我的收藏
  // 2026-11-19：取消右上角常驻的删除按钮（太小容易误触/太大又挡图）。
  //   改成【长按（手机）/ 右键（电脑）】弹出菜单，选中「删除」才删。
  let tileIndex=0;
  for (const sticker of state.stickers) {
    const tile = document.createElement('div');
    tile.className = 'emoji-tile';
    const image = document.createElement('img');
    image.alt = '表情';
    image.loading = tileIndex++<8?'eager':'lazy';
    image.decoding = 'async';
    protectSticker(tile,image,sticker.url);
    // Favor original stickers so animated GIFs keep moving and don't need a second fetch.
    bindAttachmentImage(image, {...sticker,thumb:sticker.url});
    tile.append(image);
    tile.onclick = () => sendAttachment({ kind: 'image', url: sticker.url });
    bindStickerHover(tile, sticker.url);

    const doDelete = async () => {
      try {
        await api('/api/stickers/' + encodeURIComponent(sticker.id), { method: 'DELETE' });
        await refreshPersonalStickers();
        show('status', '已删除这个表情');
      } catch (error) { show('status', error.message); }
    };
    const askDelete = () => ({
      label: '删除这个表情',
      danger: true,
      onClick: doDelete
    });
    // 电脑：右键菜单
    tile.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      showContextMenu(event, [askDelete()]);
    });
    // 手机：长按 600ms 弹菜单（移动超过 8px 视为滚动，取消）
    let holdTimer = null, startX = 0, startY = 0;
    tile.addEventListener('touchstart', (event) => {
      if (event.touches.length !== 1) return;
      const t = event.touches[0];
      startX = t.clientX; startY = t.clientY;
      holdTimer = setTimeout(() => {
        holdTimer = null;
        try { window.AgentChatBridge?.vibrate?.(20) || navigator.vibrate?.(20); } catch { /* 忽略 */ }
        showContextMenu(
          { clientX: startX, clientY: startY, preventDefault() {}, stopPropagation() {} },
          [askDelete()]
        );
      }, 600);
    }, { passive: true });
    const cancelHold = () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };
    tile.addEventListener('touchmove', (event) => {
      const t = event.touches[0];
      if (!t) return;
      if (Math.abs(t.clientX - startX) > 8 || Math.abs(t.clientY - startY) > 8) cancelHold();
    }, { passive: true });
    for (const ev of ['touchend', 'touchcancel']) {
      tile.addEventListener(ev, cancelHold, { passive: true });
    }

    wrap.append(tile);
  }
  // 加表情：用按钮 + 隐藏 input，安卓 WebView 里 label 包 input 有时点不动。
  // 2026-11-19：不再占一个表情格（那样把收藏挤得很小），改成顶部工具栏的小按钮。
  const add = document.createElement('label');
  add.className = 'emoji-add-toolbar';
  add.textContent = '＋ 添加';
  add.title = '上传表情';
  // 2026-11-19 修复「不太灵敏」：
  //   把 file input 做成按钮内部的透明覆盖层 —— 用户点到的就是原生 input 本身，
  //   由系统直接弹选择器，不经过任何 JS 中转，iOS / 安卓 WebView 最稳。
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/png,image/jpeg,image/webp,image/gif,image/*';
  picker.multiple = true;
  picker.id = 'sticker-upload';
  picker.className = 'emoji-add-input';
  add.append(picker);
  picker.onchange = async () => {
    const files = [...picker.files];
    if (!files.length) return;
    add.textContent = '…';
    let ok = 0, fail = 0;
    for (const file of files) {
      try {
        const uploaded = await uploadFile(file);
        if (uploaded?.url) {
          await api('/api/stickers', { method: 'POST', body: JSON.stringify({ url: uploaded.url }) });
          ok++;
        }
      } catch (error) {
        fail++;
        show('status', '上传失败：' + (error.message || '未知错误'));
      }
    }
    picker.value = '';
    try { await refreshPersonalStickers(); }
    catch (error) { show('status', error.message); return; }
    if (ok) show('status', ok === 1 ? '表情已添加' : `已添加 ${ok} 个表情`);
    else if (fail) show('status', '表情没加上，可能是图片太大或格式不支持');
  };
  addWrap.append(add);
  if (!state.stickers.length) {
    const hint = document.createElement('p');
    hint.className = 'muted emoji-hint';
    if (personalStickersRequest && !personalStickersLoaded && !personalStickersError) {
      hint.textContent = '正在读取收藏表情…';
      wrap.append(hint);
    } else if (personalStickersError && !personalStickersLoaded) {
      hint.textContent = personalStickersError;
      wrap.append(hint);
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = '重新加载';
      retry.onclick = () => { loadPersonalStickers({ force: true }); renderStickers(); };
      wrap.append(retry);
    } else {
      hint.textContent = matchMedia('(pointer:coarse)').matches ? '还没有收藏。长按聊天图片收藏，或点 ＋ 上传。' : '还没有收藏。右键聊天图片，或点 ＋ 上传。';
      wrap.append(hint);
    }
  }
}

/**
 * 把任意形态的图片地址规范化成 /media/<filename>.
 * 2026-11-15: 群友反馈收藏图片显示地址不可用。
 *   消息里的 url 可能带域名/查询串/是缩略图，服务端只认相对路径就会拒。
 */
function normalizeMediaUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  let pathname = raw;
  try {
    if (/^https?:\/\//i.test(raw)) pathname = new URL(raw).pathname;
    else if (raw.startsWith('//')) pathname = new URL('https:' + raw).pathname;
  } catch { /* not a URL */ }
  pathname = pathname.split('#')[0].split('?')[0];
  const m = /\/media\/([\w.-]+)$/.exec(pathname);
  let name = m ? m[1] : '';
  if (!name) {
    const base = pathname.split('/').pop() || '';
    if (/^[\w.-]+$/.test(base)) name = base;
  }
  if (!name) return '';
  name = name.replace(/-t128\.png$/i, '.png');
  return /^[\w.-]+$/.test(name) ? '/media/' + name : '';
}

async function collectSticker(event, url) {
  // 右键菜单调用时不传 event，这里要容错（之前 event.preventDefault 抛错，
  // 所以"收藏为表情包"点了完全没反应）。
  if (event?.preventDefault) event.preventDefault();
  const normalized = normalizeMediaUrl(url);
  if (!normalized) { show('status', '这张图没有可用的地址，换一张试试'); return; }
  try {
    const data = await api('/api/stickers', { method: 'POST', body: JSON.stringify({ url: normalized }) });
    show('status', data?.duplicate ? '这张已经在表情包里了' : '已收藏为表情包');
    await refreshPersonalStickers();
    if (typeof state !== 'undefined') state.stickerTab = 'mine';
    if (typeof renderStickers === 'function') renderStickers();
  } catch (error) { show('status', error.message || '收藏失败'); }
}

function openProfile(agentId) {
  // 修（2026-11-05）：API Bot 不在 state.agents 里（它在 apiBotState.bots / 联系人缓存里），
  // 以前这里直接 return —— 右键「查看 Bot 资料」对 API Bot 毫无反应，改名字/头像也进不去。
  const agent = agentById(agentId)
    || (window.apiBotState?.bots || []).find((b) => b.id === agentId)
    || (typeof getApiBotContacts === 'function' ? getApiBotContacts().find((b) => b.id === agentId) : null);
  if (!agent) return;
  state.profileAgentId = agentId;
  $('profile-name').value = agent.name || 'Agent';
  const box = $('profile-avatar');
  delete box.dataset.url;
  box.innerHTML = agent.avatar ? avatarImg(agent.avatar) : esc((agent.name || 'Q').slice(0, 1));
  openDialog('profile-dialog');
}

async function animatedPng(file) {
  // APNG can arrive labeled image/png. Its animation header precedes the first image data chunk.
  for (let offset = 8; offset + 8 <= file.size;) {
    const header = new DataView(await file.slice(offset, offset + 8).arrayBuffer());
    const kind = header.getUint32(4);
    if (kind === 0x6163544c) return true; // acTL
    if (kind === 0x49444154 || kind === 0x49454e44) return false; // IDAT, IEND
    offset += 12 + header.getUint32(0);
  }
  return true;
}

async function compressImage(file, { chat = false } = {}) {
  const png = file.type === 'image/png';
  // UPLOAD-FAST：原来只压 png/jpeg，webp 等格式会几 MB 原样上传。
  // 现在任何 photo 类都尝试压缩（解不了码就回退原文件，不会更差）。
  const compressible = /^image\/(png|jpeg|jpg|webp|heic|heif|bmp)$/i.test(String(file.type || ''));
  if (!compressible || file.size <= 200 * 1024) return file;
  let bitmap, previewUrl = '';
  try {
    if (png && await animatedPng(file)) return file;
    if (typeof createImageBitmap === 'function') {
      try { bitmap = await createImageBitmap(file); } catch { /* Try the image decoder below. */ }
    }
    if (!bitmap) {
      previewUrl = URL.createObjectURL(file);
      bitmap = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = previewUrl;
      });
    }
    // UPLOAD-FAST（2026-11-23）：聊天图上限从 1600 降到 1280。
    //   手机上 1280 长边已经完全够看，体积再降约 35%，弱网上传明显更快。
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    if (!chat && scale >= 1 && file.size <= 800 * 1024) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    bitmap = null;
    const webpQuality = chat ? (png ? 0.80 : 0.75) : 0.9;
    const fallback = png ? 'image/png' : 'image/jpeg';
    let blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', webpQuality));
    if (blob?.type !== 'image/webp' && blob?.type !== fallback) {
      blob = await new Promise(resolve => canvas.toBlob(resolve, fallback, 0.82));
    }
    canvas.width = canvas.height = 1;
    if (blob?.type !== 'image/webp' && blob?.type !== fallback) return file;
    if (blob.size >= file.size) return file;
    const ext = blob.type === 'image/webp' ? '.webp' : (blob.type === 'image/png' ? '.png' : '.jpg');
    return new File([blob], (file.name || 'image').replace(/\.[^.]+$/, '') + ext, {type: blob.type});
  } catch {
    return file;
  } finally {
    bitmap?.close?.();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }
}

async function postAttachment(url, file, headers, progressOrOpts) {
  const opts = typeof progressOrOpts === 'function' ? { progress: progressOrOpts } : (progressOrOpts || {});
  const { progress, onAbort, maxRetries = 1 } = opts;
  if (progress || onAbort) {
    const timeoutMs = (file?.size || 0) <= 5 * 1024 * 1024 ? 25000 : 120000;
    let abortedByUser = false;
    let activeCancel = null;
    onAbort?.(() => {
      abortedByUser = true;
      try { activeCancel?.(); } catch { /* ignore */ }
    });
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (abortedByUser) throw Object.assign(new Error('已取消上传'), { cancelled: true });
      try {
        return await new Promise((resolve, reject) => {
          const request = new XMLHttpRequest();
          activeCancel = () => request.abort();
          request.open('POST', url);
          // 正常图片 25s、大文件 120s 超时，避免卡死在「确认中」两分钟
          request.timeout = timeoutMs;
          request.responseType = 'json';
          for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
          request.upload.onprogress = event => {
            if (event.lengthComputable && event.total) progress?.(Math.min(99, Math.round(event.loaded / event.total * 100)) + '%');
          };
          request.upload.onload = () => progress?.('确认中');
          request.onload = () => {
            activeCancel = null;
            const data = request.response;
            if (request.status >= 200 && request.status < 300 && data) { resolve(data); return; }
            const retryable = [0, 502, 503, 504].includes(request.status);
            reject(Object.assign(new Error(data?.error || '上传失败'), { retryable }));
          };
          request.ontimeout = () => {
            activeCancel = null;
            reject(Object.assign(new Error('上传超时，请检查网络后重试'), { retryable: true }));
          };
          request.onerror = () => {
            activeCancel = null;
            reject(Object.assign(new Error('上传连接中断，请重新添加附件'), { retryable: true }));
          };
          request.onabort = () => {
            activeCancel = null;
            if (abortedByUser) reject(Object.assign(new Error('已取消上传'), { cancelled: true }));
            else reject(Object.assign(new Error('上传连接中断，请重新添加附件'), { retryable: true }));
          };
          progress?.(attempt > 0 ? '重试中…' : '上传中');
          request.send(file);
        });
      } catch (err) {
        if (abortedByUser || err?.cancelled) throw Object.assign(new Error('已取消上传'), { cancelled: true });
        if (!err?.retryable || attempt >= maxRetries) throw err;
        progress?.('重试中…');
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { activeCancel = null; resolve(); }, 500);
          activeCancel = () => {
            clearTimeout(timer);
            activeCancel = null;
            reject(Object.assign(new Error('已取消上传'), { cancelled: true }));
          };
        });
      }
    }
  }
  const response = await fetch(url, { method: 'POST', headers, body: file });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '上传失败');
  return data;
}

async function uploadFile(file, { avatarCrop = false, progress, onAbort } = {}) {
  if (!avatarCrop && /^image\//.test(file.type || '')) {
    if (file.size > 30 * 1024 * 1024) throw Error('图片不能超过30MB');
    if (progress) {
      progress('处理中');
      file = await compressImage(file, { chat: true });
    } else file = await compressImage(file);
  }
  const type = file.type || '';
  const media = /^(image|video|audio)\//.test(type);
  // 图片/视频/语音走内联预览；其它一律当"文件"，按原文件名存，聊天里显示成文件卡片。
  if (media) {
    if (file.size > 30 * 1024 * 1024) throw new Error('图片、视频、语音不能超过 30MB');
    const uploaded = await postAttachment('/api/media' + (avatarCrop ? '?avatarCrop=1' : ''), file, { 'content-type': type, ...auth() }, { progress, onAbort });
    if (uploaded?.url && /^image\//.test(type)) {
      window.MediaCache?.put?.(uploaded.url, file);
      if (uploaded.thumb && uploaded.thumb !== uploaded.url) window.MediaCache?.put?.(uploaded.thumb, file);
    }
    return uploaded;
  }
  if (file.size > 200 * 1024 * 1024) throw new Error('文件不能超过 200MB');
  return postAttachment('/api/files', file, {
    'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name || 'file.bin'), ...auth()
  }, { progress, onAbort });
}

const pendingProgress = new WeakMap();

function renderPendingMedia() {
  const box = $('media-preview');
  box.replaceChildren();
  box.classList.toggle('hidden', !state.pendingMedia.length);
  state.pendingMedia.forEach((item, index) => {
    const tile = document.createElement('div');
    tile.className = 'pending-tile' + (item.uploading ? ' uploading' : '');
    tile.innerHTML = item.kind === 'video'
      ? `<video src="${esc(item.url)}" muted${item.uploading ? ' preload="metadata"' : ''}></video>`
      : item.kind === 'audio'
        ? '<div class="pending-audio">♪ 音频</div>'
        : item.kind === 'file'
          ? `<div class="pending-file"><b>${esc(fileIcon(item.name))}</b><span>${esc(item.name || '文件')}</span><small>${esc(fileSize(item.size))}</small></div>`
          : `<img src="${esc((!item.uploading && window.MediaCache?.peek?.(item.url)) || item.url)}" alt="" decoding="async"${item.uploading ? ' style="opacity:.55"' : ''}>`;
    if (item.uploading) {
      const spin = document.createElement('span');
      spin.className = 'pending-spinner';
      spin.textContent = item.progress;
      pendingProgress.set(item, spin);
      tile.append(spin);
    }
    const remove = document.createElement('button'); remove.textContent = '×';
    remove.title = item.uploading ? '取消上传' : '移除';
    remove.onclick = () => {
      const idx = state.pendingMedia.indexOf(item);
      if (idx >= 0) state.pendingMedia.splice(idx, 1);
      if (item.uploading) {
        item.cancelled = true;
        try { item.abort?.(); } catch { /* 忽略 */ }
      }
      if (item.localUrl) { try { URL.revokeObjectURL(item.localUrl); } catch { /* 忽略 */ } }
      renderPendingMedia();
    };
    tile.append(remove);
    box.append(tile);
  });
}

// ── 语音消息 ────────────────────────────────────────────────────────────
// 安卓壳 + 桌面壳：把主题变化同步给系统状态栏 / 原生启动页（桌面浏览器没有 Bridge，走 no-op）。
function nativeTheme(mode, profile = null) {
  const payload = profile && typeof profile === 'object' ? profile : { theme: mode === 'dark' ? 'dark' : 'light' };
  try { window.AgentChatDesktop?.setUiTheme?.(payload); } catch { /* 忽略 */ }
  try {
    if (window.AgentChatBridge?.setThemeProfile) window.AgentChatBridge.setThemeProfile(JSON.stringify(payload));
    else window.AgentChatBridge?.setTheme?.(payload.theme);
  } catch { /* 忽略 */ }
}
const voice = { recorder: null, stream: null, chunks: [], startedAt: 0, timer: 0, native: false };
// 安卓壳的 WebView 打开 http://192.168.x.x 时不算安全上下文，navigator.mediaDevices 直接不存在。
// 所以安卓走原生 MediaRecorder（AgentChatBridge 里的 startVoice/stopVoice），
// 浏览器和桌面版照旧走网页 MediaRecorder。
function nativeVoice() {
  const bridge = window.AgentChatBridge;
  return bridge && typeof bridge.startVoice === 'function' ? bridge : null;
}
function voiceSupported() {
  if (nativeVoice()) return true;
  return !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}
function voiceMime() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
  for (const type of candidates) if (window.MediaRecorder?.isTypeSupported?.(type)) return type;
  return '';
}
function voiceElapsed() {
  const seconds = Math.max(1, Math.floor((Date.now() - voice.startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
function voiceShowRecording() {
  $('voice-bar').classList.remove('hidden');
  $('voice-bar').classList.remove('recorded');
  $('voice-button').classList.add('recording');
  $('voice-hint').textContent = '正在录音，点麦克风结束';
  $('voice-send').classList.add('hidden');
}
function voiceShowRecorded(seconds) {
  $('voice-bar').classList.remove('hidden');
  $('voice-bar').classList.add('recorded');
  $('voice-button').classList.remove('recording');
  $('voice-time').textContent = seconds;
  $('voice-hint').textContent = '录好了';
  $('voice-send').classList.remove('hidden');
}
function voiceReset() {
  clearInterval(voice.timer);
  voice.timer = 0;
  voice.chunks = [];
  if (voice.stream) { voice.stream.getTracks().forEach((track) => track.stop()); voice.stream = null; }
  voice.recorder = null;
  voice.native = false;
  $('voice-bar').classList.add('hidden');
  $('voice-bar').classList.remove('recorded');
  $('voice-button').classList.remove('recording');
  $('voice-time').textContent = '0:00';
  $('voice-hint').textContent = '正在录音';
  $('voice-send').classList.add('hidden');
}
function voiceTick() {
  $('voice-time').textContent = voiceElapsed();
  if ((voice.native || voice.recorder) && Date.now() - voice.startedAt >= 59000) stopVoice();
}
async function startVoice() {
  if (voice.recorder || voice.native) return;
  if (!voiceSupported()) { show('status', '这个环境不支持录音，用 ＋ 选一个音频文件吧'); return; }
  const bridge = nativeVoice();
  if (bridge) {
    if (bridge.hasAudioPermission && !bridge.hasAudioPermission()) {
      bridge.requestAudioPermission?.();
      show('status', '允许麦克风后再点一次');
      return;
    }
    const problem = bridge.startVoice();
    if (problem) { show('status', problem); return; }
    voice.native = true;
    voice.startedAt = Date.now();
    voiceShowRecording();
    voiceTick();
    voice.timer = setInterval(voiceTick, 500);
    return;
  }
  try {
    voice.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    const name = error?.name || '';
    show('status', name === 'NotAllowedError' ? '麦克风被拒绝了，去系统设置里给 Agent Chat 开麦克风权限' : `打不开麦克风：${error?.message || name || '未知原因'}`);
    return;
  }
  const mimeType = voiceMime();
  try {
    voice.recorder = new MediaRecorder(voice.stream, mimeType ? { mimeType } : undefined);
  } catch (error) {
    show('status', '这个设备的录音格式不支持，用 ＋ 选一个音频文件吧');
    voiceReset();
    return;
  }
  voice.chunks = [];
  voice.startedAt = Date.now();
  // 2026-11-14（反馈 #6，久若「语音转文字」）：
  //   用浏览器自带的 Web Speech API 边录边识别，不需要任何 API key。
  //   Chrome / Edge 支持；安卓 WebView / Firefox 不支持 → 点「转文字」按钮时再提示。
  voice.transcript = '';
  voice.recognition = null;
  voiceRecognitionStart();

  voice.recorder.ondataavailable = (event) => { if (event.data && event.data.size) voice.chunks.push(event.data); };
  voice.recorder.onstop = () => {
    voiceRecognitionStop();
    const type = voice.recorder?.mimeType || mimeType || 'audio/webm';
    const blob = new Blob(voice.chunks, { type });
    const extension = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
    voice.pending = new File([blob], `voice-${Date.now()}.${extension}`, { type });
    voice.duration = Math.max(1, Math.round((Date.now() - voice.startedAt) / 1000));
    const seconds = voiceElapsed();
    voiceReset();
    voiceShowRecorded(seconds);
  };
  voice.recorder.start();
  voiceShowRecording();
  voiceTick();
  voice.timer = setInterval(voiceTick, 500);
}
// ── 2026-11-14（反馈 #6）：语音转文字 ──────────────────────
// 优先用浏览器原生 Web Speech API（Chrome / Edge 自带，免费、不用 key）。
// 不支持的话点按钮时给出明确提示，而不是静默失败。
function speechRecognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}
function voiceRecognitionStart() {
  const Ctor = speechRecognitionCtor();
  if (!Ctor) return;
  try {
    const rec = new Ctor();
    rec.lang = (navigator.language || 'zh-CN').startsWith('zh') ? 'zh-CN' : 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (event) => {
      let text = '';
      for (let i = 0; i < event.results.length; i++) {
        text += event.results[i][0].transcript;
      }
      voice.transcript = text.trim();
    };
    rec.onerror = () => { /* 识别失败不打断录音 */ };
    rec.onend = () => { /* 自动结束，忽略 */ };
    rec.start();
    voice.recognition = rec;
  } catch { voice.recognition = null; }
}
function voiceRecognitionStop() {
  if (!voice.recognition) return;
  try { voice.recognition.stop(); } catch { /* 忽略 */ }
  voice.recognition = null;
}

function stopVoice() {
  if (voice.native) {
    const seconds = voiceElapsed();
    clearInterval(voice.timer);
    voice.timer = 0;
    voice.native = false;
    let base64 = '';
    try { base64 = nativeVoice().stopVoice() || ''; } catch { base64 = ''; }
    if (!base64) { voiceReset(); show('status', '这次没录到声音，再试一次'); return; }
    // base64 -> Uint8Array -> Blob，避免 atob 出超长字符串时再拼一次。
    const raw = atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    voice.pending = new File([bytes], `voice-${Date.now()}.m4a`, { type: 'audio/mp4' });
    voice.duration = Math.max(1, Math.round((Date.now() - voice.startedAt) / 1000));
    voiceShowRecorded(seconds);
    return;
  }
  if (!voice.recorder) return;
  try { voice.recorder.stop(); } catch { voiceReset(); }
}
/**
 * 2026-11-14（反馈 #6，久若「语音转文字」）：把刚才录的话转成文字填进输入框。
 * 用户可以先改再发，也可以直接发。
 */
function voiceToText() {
  const text = String(voice.transcript || '').trim();
  if (text) {
    const box = $('text');
    if (box) {
      box.value = box.value ? (box.value + ' ' + text) : text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.focus();
    }
    // 转完就取消录音，不把语音发出去
    const pending = voice.pending;
    voice.pending = null;
    voiceReset();
    $('voice-bar').classList.add('hidden');
    try { if (pending) URL.revokeObjectURL?.(pending); } catch { /* 忽略 */ }
    show('status', '已转成文字，确认后发送');
    return;
  }
  // 没识别出内容
  if (!speechRecognitionCtor()) {
    show('status', '这个浏览器不支持语音识别（可以用 Chrome 或 Edge，或用电脑版）');
    return;
  }
  show('status', '还没识别出文字，再录一次试试（说完稍等一下再点）');
}

async function sendVoice() {
  const file = voice.pending;
  if (!file) return;
  voice.pending = null;
  $('voice-bar').classList.add('hidden');
  try {
    const uploaded = await uploadFile(file);
    const duration = voice.duration || 0;
    voice.duration = 0;
    if (uploaded?.url) sendPayload('', { kind: 'audio', url: uploaded.url, duration });
  } catch (error) { show('status', error.message); }
}
// 2026-11-14：语音转文字按钮
if ($('voice-to-text')) {
  $('voice-to-text').onclick = () => voiceToText();
}

if ($('voice-button')) {
  $('voice-button').onclick = () => { if (voice.recorder || voice.native) stopVoice(); else startVoice(); };
  $('voice-cancel').onclick = () => {
    if (voice.native) { try { nativeVoice().cancelVoice(); } catch { /* 忽略 */ } }
    voice.pending = null;
    voiceReset();
  };
  $('voice-send').onclick = sendVoice;
  // 60 秒自动收尾，别让用户录一条 5 分钟的。
}

async function addFiles(files) {
  if (!files.length) return;
  const failures = [];
  const jobs = files.map(file => {
    const isMedia = /^(image|video|audio)\//.test(file.type || '');
    const localUrl = isMedia ? URL.createObjectURL(file) : '';
    return {file, placeholder:{
      kind: isMedia ? (file.type.startsWith('video') ? 'video' : file.type.startsWith('audio') ? 'audio' : 'image') : 'file',
      url: localUrl,
      name: file.name,
      size: file.size,
      uploading: true,
      progress: '等待中',
      localUrl,
    }};
  });
  state.pendingMedia.push(...jobs.map(job=>job.placeholder));
  renderPendingMedia();

  // Keep selection order while local processing overlaps an upload.
  let next = 0;
  async function uploadNext() {
    while (next < jobs.length) {
      const { file, placeholder } = jobs[next++];
      try {
        const uploaded = await uploadFile(file, {
          progress: message => {
            if (placeholder.cancelled || placeholder.progress === message) return;
            placeholder.progress = message;
            const label = pendingProgress.get(placeholder);
            if (label) label.textContent = message;
          },
          onAbort: fn => { placeholder.abort = fn; }
        });
        if (placeholder.cancelled) continue;
        if (!uploaded?.url) throw new Error('服务器没有返回地址');
        const index = state.pendingMedia.indexOf(placeholder);
        if (index >= 0) state.pendingMedia[index] = uploaded.kind === 'file'
          ? { kind: 'file', url: uploaded.url, name: uploaded.name || file.name, size: uploaded.size || file.size }
          : { kind: uploaded.kind, url: uploaded.url };
      } catch (error) {
        if (!placeholder.cancelled && !error?.cancelled) {
          failures.push(file.name + '：' + (error?.message || '上传失败'));
        }
        const index = state.pendingMedia.indexOf(placeholder);
        if (index >= 0) state.pendingMedia.splice(index, 1);
      } finally {
        if (placeholder.localUrl) URL.revokeObjectURL(placeholder.localUrl);
        renderPendingMedia();
      }
    }
  }
  await Promise.all([uploadNext(), uploadNext(), uploadNext()]);
  if (failures.length) {
    // 失败时留在屏幕上，让用户能看清为什么
    show('status', '上传失败 — ' + failures.join('；'));
    console.warn('[upload] 失败:', failures);
    return;
  }
  show('status', '');
}

function sendPayload(text, attachment = null, extraAttachments = null) {
  const { kind, id, channelId } = state.target;
  // 多图合并（2026-11-04）：一次发多张图 = 一条消息，不是好几条。
  // attachment 仍然当「主附件」（兼容所有老代码），attachments 是完整数组。
  const attachments = Array.isArray(extraAttachments) && extraAttachments.length
    ? extraAttachments
    : (attachment ? [attachment] : []);
  // 2026-11-10 修复：原来 WS 不在 OPEN 状态就静默 return，用户点发送完全没反应。
  // 现在给出明确提示，并把这次要发的内容暂存，重连后可以手动重发。
  if (!text && !attachments.length) return;
  if (kind === 'none') { show('status', '请先选择一个聊天对象'); return; }
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    state.pendingResend = null;
    show('status', '连接已断开，正在重连，请稍后手动重发');
    connect();
    return;
  }
  // 全员禁言时前端先拦住：不用等服务器回错误，输入框直接就是锁着的。
  if (kind === 'group') {
    const group = state.groups.find((item) => item.id === id);
    if (group?.muteAll && group.ownerId !== state.myId && !(group.admins || []).includes(state.myId)) {
      show('status', '全员禁言中，只有群主和管理员可以发言');
      return;
    }
    if (group && announcementPending(group)) {
      show('status', '先看完群公告再发言');
      openAnnouncementReader(group);
      return;
    }
    // 分组公告：只在当前频道所属的分组里拦。
    const hereCat = categoryByChannelId(group, channelId);
    if (group && hereCat && categoryPending(group, hereCat)) {
      show('status', `先看完「${hereCat.name}」的公告再发言`);
      openAnnouncementReader(group, hereCat);
      return;
    }
  }
  // 离线 Bot 也允许发送（2026-11-05）：服务端本来就有离线信箱（outbox），
  // 她连上会自动补发。以前这里直接 return，用户看到的就是“发了没反应”，
  // 连聊天记录都不会留 —— 内置「添加 Bot」生成的连接 Bot 没连上时尤其明显。
  if (kind === 'bot' && !agentById(id)?.online) show('status', '这个 Bot 当前离线，消息先存着，等她连上会补发');
  const mentionGroup = kind === 'group' ? state.groups.find(item => item.id === id) : null;
  const mentions = mentionGroup ? state.mentions.filter(value => [...(mentionGroup.agents || []), ...(mentionGroup.members || [])].some(member => member.id === value)) : [];
  // 自己带一个 id 发出去：服务端沿用同一个 id 存档，之后翻历史不会跟本地这条重复。
  const messageId = (crypto.randomUUID ? crypto.randomUUID() : `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  // 目标：自己的 Bot = 发给自己（平台再转给那个 agent）；好友 = 发给对方账号。
  const peerId = kind === 'bot' ? state.myId : id;
  const groupChannel = kind === 'group' ? groupChannelById(state.groups.find((item) => item.id === id), channelId) : null;
  const sendChannelId = groupChannel?.id || '';
  state.ws.send(JSON.stringify({ type: 'message', id: messageId, kind: kind === 'group' ? 'group' : 'private', peerId, agentId: kind === 'bot' ? id : '', groupId: kind === 'group' ? id : '', channelId: kind === 'group' ? sendChannelId : '', text: text || '', attachment, attachments, mentions, quote: state.quoted || null }));
  rememberSeen(messageId);
  const message = { id: messageId, kind: kind === 'group' ? 'group' : 'private', groupId: kind === 'group' ? id : '', channelId: kind === 'group' ? sendChannelId : '', channelName: channelId && groupChannel ? groupChannel.name : '', userId: state.myId, peerId, agentId: kind === 'bot' ? id : '', senderName: state.myName, text: text || '', attachment, attachments, mentions, quote: state.quoted || null, at: Date.now(), fromMe: true };
  const key = targetKey();
  const change = storeMessage(key,message);
  state.mentions = [];
  state.quoted = null;
  renderQuoteHint();
  renderMentions();
  // 只有开着「发送后自动滚动」才强制贴底；关掉时保留用户当前阅读位置。
  showStoredMessage(key, change, state.chatPrefs.autoScroll !== false);
  scheduleChatLists();
  return messageId;
}
// 2026-11-10：表情包和普通图片要区分显示 —— 表情是小贴纸，不该占满屏幕。
// attachment.name 服务端会保留（cleanAttachment 白名单里有），用它当标记。
const STICKER_MARK = '__sticker__';
function sendAttachment(attachment) {
  // 复制一份再打标记，避免污染 state.stickers 里的原始对象
  const marked = { ...attachment, name: STICKER_MARK };
  sendPayload('', marked);
  $('emoji-panel').classList.add('hidden');
}

// COPY-FALLBACK（2026-10-30）：手机浏览器用 http://192.168.x.x 打开时不是"安全上下文"，
// navigator.clipboard 会直接 undefined —— 原来点"复制地址"只会弹"复制失败"。
// 加一条 textarea + execCommand 的老路，安卓 WebView 和 Safari 都认。
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 落到下面 */ }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch { return false; }
}

// 手机访问：显示这台电脑在局域网里的地址，方便手机浏览器直接打开。
async function loadLanAddresses() {
  const box = $('lan-address');
  if (!box) return;
  try {
    const data = await api('/api/network');
    state.network = data;
    const list = Array.isArray(data.addresses) ? data.addresses : [];
    // 远端访客（手机流量/别人家）看不到局域网地址，也没必要看 —— 直接藏掉整块本机设置。
    const tunnelBox = $('tunnel-box');
    const fixedBox = $('fixed-url-box');
    const lanOnly = document.querySelector('.lan-only');
    if (data.admin === false) {
      lanOnly?.classList.add('hidden');
      $('copy-lan')?.classList.add('hidden');
      tunnelBox?.classList.add('hidden');
      fixedBox?.classList.add('hidden');
      return;
    }
    lanOnly?.classList.remove('hidden');
    box.classList.remove('hidden');
    $('copy-lan')?.classList.remove('hidden');
    tunnelBox?.classList.remove('hidden');
    fixedBox?.classList.remove('hidden');
    if (!list.length) { box.textContent = '没找到局域网地址，请确认电脑已连上 Wi-Fi 或网线'; }
    else {
      box.innerHTML = list.map((ip) => `<code>${esc(data.scheme || 'http')}://${esc(ip)}:${esc(String(data.port || 3320))}</code>`).join('');
      box.dataset.address = `${data.scheme || 'http'}://${list[0]}:${data.port || 3320}`;
    }
    // 公网地址：优先用服务端算好的那条（固定域名 / 正在跑的隧道都有）。
    const publicBox = $('public-address');
    if (publicBox) {
      const origin = data.publicUrl || data.publicOrigin || (/^https?:/.test(location.origin) && !/^https?:\/\/(127\.0\.0\.1|localhost)/.test(location.origin) ? location.origin : '');
      if (origin) {
        publicBox.innerHTML = `<code>${esc(origin)}</code>`;
        publicBox.dataset.address = origin;
        publicBox.classList.remove('hidden');
        $('copy-public')?.classList.remove('hidden');
      } else {
        publicBox.classList.add('hidden');
        $('copy-public')?.classList.add('hidden');
      }
    }
    // 邀请卡片上写明「这个地址在外面/用流量也能连」还是「只能同一个 Wi-Fi」。
    const inviteHint = $('invite-hint');
    if (inviteHint) {
      inviteHint.textContent = data.publicUrl
        ? `把邀请发给朋友：用流量、在自己家 Wi-Fi 下都能打开 ${data.publicUrl}。`
        : '现在只有局域网地址，同一个 Wi-Fi 下才能连。想让朋友用流量也能进来，先把上面的公网访问打开。';
    }
    renderQrCard(data.publicUrl || '', data.tunnel);
    if (data.tunnel) applyTunnelState(data.tunnel);
  } catch (error) {
    box.textContent = error.message;
  }
}
// 一条能直接发到微信里的邀请：打开就能用，注册完加我账号。
// 手机用流量、或者两边 Wi-Fi 不一样时，局域网地址一定连不上 ——
// 所以能拿到公网地址就一定用公网地址，只有实在没有的时候才退回局域网，并且写清楚限制。
function inviteText() {
  const publicUrl = state.network?.publicUrl || $('public-address')?.dataset.address || '';
  const lanOrigin = $('lan-address')?.dataset.address || '';
  let origin = '';
  let note = '';
  if (publicUrl) origin = publicUrl;
  else if (lanOrigin) { origin = lanOrigin; note = '（这个地址只能跟我连同一个 Wi-Fi；不在一个网里连不上）'; }
  else origin = location.origin;
  // 兜底的 location.origin 在本机打开时就是 127.0.0.1 —— 发出去对别人毫无意义，得说清楚。
  if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(origin)) {
    note = '（这条是本机地址，别人打不开。先在「设置 → 连接」里把公网访问打开，或者用扫码那个码）';
  }
  return `来 Agent Chat 找我聊天：\n${origin}\n注册的时候账号随便起、只要不重名就行；进去以后点「＋ 加好友」，搜我的数字 ID ${state.myPublicId || state.myId}${state.myQq ? ` 或者 QQ 号 ${state.myQq}` : ''} 就能加到我。${note}`;
}
const copyInvite = $('copy-invite');
if (copyInvite) copyInvite.onclick = async () => {
  // 点的时候现拉一次：刚登录就点、或者页面还没读过网络信息时，
  // 别把 127.0.0.1 当成公网地址发出去。
  if (!state.network) { try { await loadLanAddresses(); } catch { /* 拿不到就用现有的 */ } }
  if (await copyText(inviteText())) show('status', '邀请已复制，发给朋友就行');
};
const copyLanButton = $('copy-lan');
if (copyLanButton) copyLanButton.onclick = async () => {
  const address = $('lan-address')?.dataset.address || $('lan-address')?.textContent || '';
  if (await copyText(address)) show('status', '地址已复制');
  else show('status', address);
};

// 扫码卡片：把公网地址做成二维码，手机相机一扫就开。
// 依赖 /api/qr（服务端生成 SVG），二维码内容是当前公网地址 + /app/。
// 注意不能用 <img src="/api/qr">：img 标签带不上登录凭证，接口会 401。
// 所以这里 fetch 回来再转成 blob URL。
let qrShownFor = '';
function qrUrlFor(origin) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) return '';
  return /\/app$/.test(base) ? `${base}/` : `${base}/app/`;
}
async function renderQrCard(origin, tunnelState) {
  const card = $('qr-card');
  if (!card) return;
  const target = qrUrlFor(origin);
  const label = $('qr-target');
  if (!target) { card.classList.add('hidden'); return; }
  card.classList.remove('hidden');
  if (label) label.textContent = target;
  if (qrShownFor === target) return;
  qrShownFor = target;
  const img = $('qr-image');
  if (!img) return;
  try {
    const response = await fetch(`/api/qr?text=${encodeURIComponent(target)}`, { headers: auth() });
    if (!response.ok) throw new Error('二维码生成失败');
    const blob = await response.blob();
    if (img.dataset.blob) { try { URL.revokeObjectURL(img.dataset.blob); } catch { /* 忽略 */ } }
    const url = URL.createObjectURL(blob);
    img.dataset.blob = url;
    img.src = url;
  } catch (error) {
    img.removeAttribute('src');
    if (label) label.textContent = error.message;
  }
}
const qrRefresh = $('qr-refresh');
if (qrRefresh) qrRefresh.onclick = () => {
  qrShownFor = '';
  renderQrCard(state.network?.publicUrl || '', state.tunnel);
  show('status', '二维码已重新生成');
};
// 「一键公网访问」状态机：idle / downloading / starting / running / error。
function applyTunnelState(tunnel) {
  state.tunnel = tunnel || null;
  const box = $('tunnel-box');
  if (!box || !tunnel) return;
  // 配了固定网址，临时隧道这张卡就没意义了 —— 两张卡都写「已配置」只会让人更糊涂。
  if (tunnel.fixed) { box.classList.add('hidden'); return; }
  const status = { idle: '未开启', downloading: '正在下载…', starting: '正在连接…', running: '已开启', error: '出错了', fixed: '已配置', unavailable: '不可用' }[tunnel.status] || tunnel.status;
  $('tunnel-status').textContent = tunnel.status === 'downloading' ? `正在下载 ${tunnel.progress || 0}%` : status;
  $('tunnel-status').className = `tunnel-status ${tunnel.status === 'running' || tunnel.status === 'fixed' ? 'on' : tunnel.status === 'error' ? 'bad' : ''}`;
  const button = $('toggle-tunnel');
  const running = tunnel.status === 'running';
  button.textContent = running ? '关闭公网访问' : tunnel.status === 'downloading' ? `下载中 ${tunnel.progress || 0}%` : tunnel.status === 'starting' ? '连接中…' : '开启公网访问';
  button.disabled = tunnel.status === 'downloading' || tunnel.status === 'starting';
  button.classList.toggle('danger-lite', running);
  const address = $('tunnel-address');
  if (running && tunnel.url) {
    address.textContent = tunnel.url;
    address.dataset.address = tunnel.url;
    address.classList.remove('hidden');
    $('copy-tunnel').classList.remove('hidden');
  } else {
    address.classList.add('hidden');
    $('copy-tunnel').classList.add('hidden');
  }
  if (tunnel.status === 'error' && tunnel.error) $('tunnel-hint').textContent = tunnel.error;
  else $('tunnel-hint').textContent = '要走固定地址/长期使用，还是买个域名配 Cloudflare Named Tunnel 更稳。';
}
const toggleTunnelButton = $('toggle-tunnel');
if (toggleTunnelButton) toggleTunnelButton.onclick = async () => {
  const running = state.tunnel?.status === 'running';
  toggleTunnelButton.disabled = true;
  try {
    const data = await api('/api/tunnel', { method: 'POST', body: JSON.stringify({ action: running ? 'stop' : 'start' }) });
    applyTunnelState(data.tunnel);
    if (data.tunnel?.status === 'running') show('status', '公网访问已开启');
  } catch (error) {
    $('tunnel-hint').textContent = error.message;
  } finally { toggleTunnelButton.disabled = false; }
};
const copyTunnelButton = $('copy-tunnel');
if (copyTunnelButton) copyTunnelButton.onclick = async () => {
  const address = $('tunnel-address')?.dataset.address || '';
  if (!address) return;
  if (await copyText(address)) show('status', '公网地址已复制');
  else show('status', address);
};
const copyPublicButton = $('copy-public');
if (copyPublicButton) copyPublicButton.onclick = async () => {
  const address = $('public-address')?.dataset.address || '';
  if (!address) { show('status', '还没有公网地址，先看下面的说明'); return; }
  if (await copyText(address)) show('status', '公网地址已复制');
  else show('status', address);
};

// ── 固定网址向导 ────────────────────────────────────────────────
// 后端 /api/tunnel/setup 已经把 cloudflared login/create/route dns 全做完了，
// 前端只需要：填域名 → 点一下 → 等用户在 Cloudflare 点 Authorize → 轮询进度。
// 授权那一步必须由人在浏览器点（Cloudflare 的规矩），这里把链接直接抛给他。
const FIXED_ACTIVE = ['login', 'login_wait', 'creating', 'dns', 'starting'];
let fixedPoll = null;

function stopFixedPoll() {
  if (fixedPoll) { clearInterval(fixedPoll); fixedPoll = null; }
}

function applyFixedState(setup, tunnel) {
  const box = $('fixed-url-box');
  if (!box || !setup) return;
  state.fixedSetup = setup;
  const phase = setup.phase || 'idle';
  const progress = $('fixed-url-progress');
  const message = $('fixed-url-message');
  const authorize = $('fixed-url-authorize');
  const startButton = $('fixed-url-start');
  // 服务一重启，setup.phase 就回到 idle（那是向导自己的进度，不落盘）；
  // 但 tunnel.json 还在。所以「配没配好」以 tunnel.fixed 为准，不然每次开机回来
  // 都显示「未配置」，人以为配置丢了，又去点一遍。
  const fixed = Boolean(tunnel?.fixed) || phase === 'done';
  const connected = fixed && tunnel?.status === 'running';
  const starting = fixed && tunnel?.status === 'starting';
  const text = {
    idle: '未配置', login: '等你授权', login_wait: '等你授权', creating: '正在创建…',
    dns: '正在绑定…', starting: '正在启动…', done: '已配置', error: '出错了'
  }[phase] || phase;
  const busy = FIXED_ACTIVE.includes(phase);
  const statusText = busy ? text
    : phase === 'error' ? '出错了'
      : connected ? '运行中'
        : starting ? '正在连接…'
          : fixed ? '已配置' : '未配置';
  $('fixed-url-status').textContent = statusText;
  $('fixed-url-status').className = `tunnel-status ${connected || starting ? 'on' : !fixed && phase === 'error' ? 'bad' : ''}`;
  progress.classList.toggle('hidden', !busy && phase !== 'error');
  startButton.disabled = busy;
  startButton.textContent = fixed ? '重新配置' : '一键配置固定网址';
  if (busy) message.textContent = setup.message || (phase === 'login' ? '等一下，正在准备授权链接…' : '正在跑 cloudflared…');
  else if (phase === 'error') message.textContent = setup.error || '配置失败了，再试一次。';
  authorize.classList.toggle('hidden', !(phase === 'login' && setup.url));
  const address = $('fixed-url-address');
  const host = setup.hostname || tunnel?.hostname || $('fixed-url-hostname').value.trim();
  if (fixed && host) {
    address.textContent = `https://${host}`;
    address.dataset.address = `https://${host}`;
    address.classList.remove('hidden');
    $('fixed-url-copy').classList.remove('hidden');
    $('fixed-url-clear').classList.remove('hidden');
    $('fixed-url-hostname').value = host;
    const name = setup.tunnelName || tunnel?.tunnelName;
    if (name) $('fixed-url-name').value = name;
    $('fixed-url-hint').textContent = connected
      ? '这个地址以后不变。开机时会自动连上。'
      : '配置好了，但隧道没连上 —— 检查 Cloudflare 后台那条隧道的 Public Hostname 是不是也指向它。';
  } else {
    address.classList.add('hidden');
    $('fixed-url-copy').classList.add('hidden');
    $('fixed-url-clear').classList.add('hidden');
  }
  if (phase === 'error') $('fixed-url-hint').textContent = setup.error || '';
}

async function refreshFixedState() {
  try {
    const data = await api('/api/tunnel/setup');
    applyFixedState(data.setup, data.tunnel);
    if (!FIXED_ACTIVE.includes(data.setup?.phase)) stopFixedPoll();
    return data;
  } catch { stopFixedPoll(); return null; }
}

const fixedStartButton = $('fixed-url-start');
if (fixedStartButton) fixedStartButton.onclick = async () => {
  const hostname = $('fixed-url-hostname').value.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const name = $('fixed-url-name').value.trim() || 'agent-chat';
  if (!hostname) { $('fixed-url-hint').textContent = '先填域名，比如 chat.example.com'; $('fixed-url-hostname').focus(); return; }
  fixedStartButton.disabled = true;
  $('fixed-url-hint').textContent = '正在叫 cloudflared…第一次可能要下载它，稍等十几秒。';
  try {
    const data = await api('/api/tunnel/setup', { method: 'POST', body: JSON.stringify({ hostname, tunnel: name }) });
    applyFixedState(data.setup, data.tunnel);
    stopFixedPoll();
    fixedPoll = setInterval(refreshFixedState, 1500);
  } catch (error) {
    $('fixed-url-hint').textContent = error.message;
    fixedStartButton.disabled = false;
  }
};
const fixedAuthorizeButton = $('fixed-url-authorize');
if (fixedAuthorizeButton) fixedAuthorizeButton.onclick = () => {
  const url = state.fixedSetup?.url;
  if (!url) { refreshFixedState(); return; }
  openExternal(url);
};
const fixedCancelButton = $('fixed-url-cancel');
if (fixedCancelButton) fixedCancelButton.onclick = async () => {
  try {
    const data = await api('/api/tunnel/setup', { method: 'POST', body: JSON.stringify({ action: 'cancel' }) });
    stopFixedPoll();
    applyFixedState(data.setup, data.tunnel);
    $('fixed-url-hint').textContent = '已取消。';
  } catch (error) { $('fixed-url-hint').textContent = error.message; }
};
const fixedCopyButton = $('fixed-url-copy');
if (fixedCopyButton) fixedCopyButton.onclick = async () => {
  const address = $('fixed-url-address')?.dataset.address || '';
  if (!address) return;
  if (await copyText(address)) show('status', '固定网址已复制');
  else show('status', address);
};
const fixedClearButton = $('fixed-url-clear');
if (fixedClearButton) fixedClearButton.onclick = async () => {
  const ok = await confirmAction({ title: '清除固定网址', message: '清除后公网就断了，临时隧道地址每次重启还会变。确定？', okText: '清除' });
  if (!ok) return;
  try {
    const data = await api('/api/tunnel', { method: 'POST', body: JSON.stringify({ action: 'clear-fixed' }) });
    $('fixed-url-address').classList.add('hidden');
    $('fixed-url-copy').classList.add('hidden');
    $('fixed-url-clear').classList.add('hidden');
    $('fixed-url-status').textContent = '未配置';
    $('fixed-url-status').className = 'tunnel-status';
    $('fixed-url-hint').textContent = '已清除。域名和 Cloudflare 上的隧道都没删，想再用填回来就行。';
    if (data.tunnel) applyTunnelState(data.tunnel);
  } catch (error) { $('fixed-url-hint').textContent = error.message; }
};

// 设置页签：外观 / 连接 / 账号。手机上页签挪到顶部横排（样式在 style.css），
// 再也不用一条长列表滑到底找东西。
function showSettingsTab(name) {
  if (['market', 'memory'].includes(name)) {
    $('settings-panel').close(); state.view = name; renderConversations(); return;
  }
  // SETTINGS-TAB-FIX（2026-11-23）：白名单漏了 'chat'，点「聊天」会静默回退到「外观」，
  //   用户反馈"聊天设置点了没反应"。这里补齐，并且以后新增 tab 只需改这一处。
  const wanted = ['look', 'chat', 'connect', 'market', 'memory', 'account'].includes(name) ? name : 'look';
  document.querySelectorAll('#settings-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.settingsTab === wanted));
  document.querySelectorAll('[data-settings-page]').forEach((page) => page.classList.toggle('active', page.dataset.settingsPage === wanted));
  const body = document.querySelector('#settings-panel .settings-body');
  if (body) body.scrollTop = 0;
}
document.querySelectorAll('#settings-tabs button').forEach((button) => {
  button.onclick = () => {
    const name = button.dataset.settingsTab;
    showSettingsTab(name);
    if (name === 'market') renderMarket();
    if (name === 'memory') renderMemory();
  };
});
function openSettings(tab = 'look') {
  if (['market', 'memory'].includes(tab)) { showSettingsTab(tab); return; }
  renderThemeControls();
  loadLanAddresses();
  refreshFixedState();
  renderServerDiagnosis();
  show('settings-account', state.myId ? `${state.myName} · 账号 ${state.myId} · 数字 ID ${state.myPublicId || state.myId}${state.myQq ? ` · QQ ${state.myQq}` : ''}` : '未登录');
  fillMyProfileForm();
  renderMySettingsAvatar();
  // 版本号本地就有，先填上，别让人对着一个 "-" 看；联网核对的结果回来再覆盖。
  if (state.desktopVersion) show('update-current-version', state.desktopVersion);
  else if (state.updateInfo?.current) show('update-current-version', state.updateInfo.current);
  else { show('update-current-version', '-'); refreshUpdate({ silent: true }); }
  showSettingsTab(tab);
  if (tab === 'market') renderMarket();
  if (tab === 'memory') renderMemory();
  openDialog('settings-panel');
}
$('open-appearance').onclick = async () => {
  openSettings('look');
  // 桌面端才有的"开机自启"开关；网页/手机上这一块没有意义，直接藏掉。
  const group = $('server-group');
  if (!window.AgentChatDesktop?.getAutostart) { group?.classList.add('hidden'); }
  else {
    group?.classList.remove('hidden');
    try {
      const info = await window.AgentChatDesktop.getAutostart();
      $('autostart-toggle').checked = Boolean(info?.enabled);
      $('autostart-toggle').disabled = !info?.supported;
      $('server-status').textContent = info?.supported
        ? (info.enabled ? '已经设成开机自启，开机后悄悄跑在托盘里。' : '没开自启：重启电脑后要手动打开一次。')
        : info?.portable
          ? '这是免安装版：每次运行路径都在变，开不了自启。装「Agent-Chat-1.0.2-Setup.exe」后就能开。'
          : '绿色版（免安装）没法注册开机自启，装到固定目录后就能开。';
    } catch { $('server-status').textContent = '读不到自启状态。'; }
  }
};
const autostartToggle = $('autostart-toggle');
if (autostartToggle) autostartToggle.onchange = async () => {
  try {
    const info = await window.AgentChatDesktop.setAutostart(autostartToggle.checked);
    $('server-status').textContent = info?.enabled ? '已设为开机自启。' : '已取消开机自启。';
    if (info && info.enabled === false && autostartToggle.checked) autostartToggle.checked = false;
  } catch (error) { $('server-status').textContent = error.message; }
};
document.querySelectorAll('#theme-modes button').forEach((button) => {
  button.onclick = () => { saveTheme({ mode: button.dataset.themeMode }); renderThemeControls(); };
});
$('accent-color').oninput = () => { saveTheme({ accent: $('accent-color').value }); renderThemeControls(); };
$('reset-market-theme').onclick = () => { resetTheme(); show('status', '已恢复默认外观'); };
$('pick-wallpaper').onclick = () => $('wallpaper-file').click();
$('wallpaper-file').onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const uploaded = await uploadFile(file);
    saveTheme({ wallpaper: uploaded.url });
    renderThemeControls();
  } catch (error) { alert(error.message); }
  event.target.value = '';
};
$('clear-wallpaper').onclick = () => {
  const theme = readTheme();
  delete theme.wallpaper;
  localStorage.setItem(THEME_KEY, JSON.stringify(theme));
  applyTheme(theme);
  renderThemeControls();
};
$('wallpaper-blur').oninput = () => saveTheme({ blur: Number($('wallpaper-blur').value) || 0 });
$('wallpaper-dim').oninput = () => saveTheme({ dim: Number($('wallpaper-dim').value) || 0 });
// 安卓壳里才有"换电脑"这件事：网页版换地址就是换个网址打开，不需要按钮。
if (window.AgentChatBridge && typeof window.AgentChatBridge.changeServer === 'function') {
  $('settings-server').classList.remove('hidden');
  $('settings-server').onclick = () => {
    try { window.AgentChatBridge.changeServer(); } catch { /* 忽略 */ }
  };
}
// 桌面版也要能换服务器：每个装了桌面版的人都只连自己电脑，就永远加不到别人的好友、进不了别人的群。
// 这是「搜不到群号 / 好友号不对」的真正原因 —— 不是搜索坏了，是两台电脑根本不在同一个服务器上。
function renderDesktopServer() {
  const box = $('settings-desktop-server');
  if (!box || !window.AgentChatDesktop?.getServer) return;
  window.AgentChatDesktop.getServer().then((info) => {
    if (!info?.ok) return;
    box.classList.remove('hidden');
    const now = $('settings-server-now');
    if (now) now.textContent = info.server || '本机';
  }).catch(() => {});
}
// 连的是哪台服务器：直接问服务器自己「你有几个账号」。
// 加不上好友十有八九是两边不在同一台服务器，这个数字最能说明问题。
async function renderServerDiagnosis() {
  const text = $('settings-server-diag-text');
  if (!text) return;
  text.textContent = '正在确认连的是哪台服务器…';
  try {
    const data = await api('/api/whoami-server');
    const where = data.server || '未知地址';
    const local = data.local ? '（就是这台电脑）' : '';
    text.textContent = `连的是 ${where}${local}：这台服务器上有 ${data.accounts} 个账号、${data.groups} 个群。`;
    if (data.accounts <= 2 && !data.local) {
      text.textContent += ' —— 数量这么少，多半两边连的不是同一台服务器，让对方也把地址填成这个。';
    }
    renderServerBadge(data);
  } catch (error) {
    text.textContent = `查不到：${error.message}`;
  }
}
// 右下角一直挂着「我在哪个服务器」：加不上好友时第一眼就能看出两边是不是同一台。
function renderServerBadge(data) {
  const badge = $('server-badge');
  if (!badge) return;
  const where = data?.server || '';
  if (!where) { badge.classList.add('hidden'); return; }
  const local = data.local || /^https?:\/\/(127\.0\.0\.1|localhost)/.test(where);
  // 群友反馈（2026-11-04）：左下角原来显示 onlineTotal（真人 + Bot），
  // 写成「62 人在线」会让人以为有 62 个真人 —— 其实一大半是 Bot 连接。
  // 现在分开写清楚：几个真人、几个 Bot。
  const users = Number(data.usersOnline) || 0;
  const agents = Number(data.agentsOnline) || 0;
  const onlineText = users > 0 || agents > 0
    ? ` · ${users} 人在线${agents > 0 ? ` · ${agents} 个 Bot` : ''}`
    : ' · 暂无人在线';
  badge.textContent = local
    ? `本机服务器 · ${data.accounts} 个账号${onlineText}`
    : `${where.replace(/^https?:\/\//, '')} · ${data.accounts} 个账号${onlineText}`;
  badge.classList.toggle('local', local);
  badge.classList.remove('hidden');
  badge.title = `你连的服务器：${where}\n上面有 ${data.accounts} 个账号、${data.groups} 个群。\n当前在线：${users} 位用户 + ${agents} 个 Bot。\n加不到好友时，先确认对方连的是同一个地址。`;
  badge.onclick = async () => { openSettings('account'); };
}
// 在线人数每 30 秒刷一次，别一直显示旧数字。
let serverBadgeTimer = null;
function startServerBadgeRefresh() {
  if (serverBadgeTimer) clearInterval(serverBadgeTimer);
  let loading = false;
  serverBadgeTimer = setInterval(async () => {
    if (document.hidden || loading || $('home')?.classList.contains('hidden')) return;
    loading = true;
    try {
      const data = await api('/api/whoami-server');
      if (!$('home')?.classList.contains('hidden')) renderServerBadge(data);
    } catch {} finally { loading = false; }
  }, 90000);
}
// 消息提醒设置：开关都即时生效，写进 localStorage。
function bindNotifySettings() {
  const volume = $('notify-volume');
  if (volume) {
    volume.value = notifyVolume();
    volume.oninput = () => {
      state.notifyPrefs.volume = volume.valueAsNumber;
      notifyPrefsSave();
    };
    $('notify-preview').onclick = playNotifySound;
  }
  const vibrateRow=$('notify-vibrate')?.closest('label');if(vibrateRow)vibrateRow.hidden=!!window.AgentChatDesktop||!matchMedia('(pointer:coarse)').matches;
  const map = [
    ['notify-banner', 'banner'],
    ['notify-vibrate', 'vibrate'],
    ['notify-sound', 'sound'],
    ['notify-dnd', 'dnd']
  ];
  for (const [id, key] of map) {
    const input = $(id);
    if (!input) continue;
    input.checked = state.notifyPrefs[key] !== false;
    if (key === 'dnd') input.checked = state.notifyPrefs.dnd === true;
    input.onchange = () => {
      state.notifyPrefs[key] = input.checked;
      notifyPrefsSave();
      // 免打扰开了的话，把其它开关置灰，让人一眼看到现在什么都不提醒
      syncNotifyInputs();
      show('notify-status', input.checked ? '已开启' : '已关闭');
      setTimeout(() => show('notify-status', ''), 1800);
    };
  }
  if (window.AgentChatBridge && !$('android-push-settings')) {
    const dndLabel = $('notify-dnd')?.closest('label');
    const hostGroup = dndLabel?.parentElement;
    if (hostGroup) {
      const box = document.createElement('div');
      box.id = 'android-push-settings';
      box.style.cssText = 'margin-top:10px;padding-top:10px;border-top:1px solid var(--line,rgba(128,128,128,.2));';
      box.innerHTML = [
        '<div style="font-size:13px;font-weight:600;margin-bottom:4px;">📱 手机后台主动推送</div>',
        '<label class="notify-row"><span><b>息屏/后台常驻接收</b><small>关闭页面或锁屏后由系统常驻服务继续接收私聊、@与Bot主动消息</small></span><input type="checkbox" id="notify-android-bg-push"></label>',
        '<p class="muted" id="android-push-perm-status" style="margin:6px 0;font-size:12px;"></p>',
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">',
        '<button type="button" class="ghost sm" id="android-open-notif-btn">系统通知权限</button>',
        '<button type="button" class="ghost sm" id="android-ignore-battery-btn">关闭电池优化</button>',
        '</div>',
      ].join('');
      const statusHint = $('notify-status');
      if (statusHint && statusHint.parentElement === hostGroup) hostGroup.insertBefore(box, statusHint);
      else hostGroup.appendChild(box);
      const bgToggle = $('notify-android-bg-push');
      if (bgToggle) {
        bgToggle.checked = state.notifyPrefs.bgPush !== false;
        bgToggle.onchange = () => {
          state.notifyPrefs.bgPush = bgToggle.checked;
          notifyPrefsSave();
          show('notify-status', bgToggle.checked ? '已开启手机后台主动推送' : '已关闭手机后台主动推送');
          setTimeout(() => show('notify-status', ''), 2000);
        };
      }
      const refreshAndroidPermStatus = () => {
        const b = window.AgentChatBridge;
        const el = $('android-push-perm-status');
        if (!b || !el) return;
        let notifOk = true;
        try { if (typeof b.areNotificationsEnabled === 'function') notifOk = b.areNotificationsEnabled(); } catch {}
        let batteryOk = false;
        try { if (typeof b.isIgnoringBatteryOptimizations === 'function') batteryOk = b.isIgnoringBatteryOptimizations(); } catch {}
        el.textContent = `通知权限：${notifOk ? '已开启' : '未开启（需授权）'} · 电池白名单：${batteryOk ? '已允许后台运行' : '建议关闭电池优化防杀后台'}`;
      };
      const notifBtn = $('android-open-notif-btn');
      if (notifBtn) notifBtn.onclick = () => { try { window.AgentChatBridge?.openNotificationSettings?.(); } catch {} };
      const batBtn = $('android-ignore-battery-btn');
      if (batBtn) batBtn.onclick = () => { try { window.AgentChatBridge?.requestIgnoreBatteryOptimizations?.(); } catch {} };
      refreshAndroidPermStatus();
      window.addEventListener('focus', refreshAndroidPermStatus);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAndroidPermStatus(); });
    }
  }
  syncNotifyInputs();
  bindChatPrefs();
}
function syncComposerEnterBehavior() {
  const input = $('text');
  if (!input) return;
  const mobileSend = !isMobileInputMode() || state.chatPrefs?.mobileEnterSend !== false;
  input.enterKeyHint = mobileSend ? 'send' : 'enter';
}
// CHAT-PREFS：把「聊天显示」里的开关接上，并即时存 localStorage。
function bindChatPrefs() {
  const save = () => {
    try {
      localStorage.setItem('agent-chat-chat-prefs', JSON.stringify(state.chatPrefs));
      localStorage.setItem('agent-chat-mobile-enter-send', state.chatPrefs.mobileEnterSend !== false ? '1' : '0');
    } catch { /* 忽略 */ }
  };
  const auto = $('chat-autoscroll');
  if (auto) {
    auto.checked = state.chatPrefs.autoScroll !== false;
    auto.onchange = () => {
      state.chatPrefs.autoScroll = auto.checked;
      save();
      show('notify-status', auto.checked ? '发送后会自动滚到底部' : '发送后不再跳到底部');
      setTimeout(() => show('notify-status', ''), 1800);
    };
  }
  const mobileEnter = $('chat-mobile-enter-send');
  if (mobileEnter) {
    mobileEnter.checked = state.chatPrefs.mobileEnterSend !== false;
    mobileEnter.onchange = () => {
      state.chatPrefs.mobileEnterSend = mobileEnter.checked;
      save();
      syncComposerEnterBehavior();
      show('notify-status', mobileEnter.checked ? '手机键盘右下角回车将直接发送' : '手机键盘右下角已切为换行');
      setTimeout(() => show('notify-status', ''), 1800);
    };
  }
  document.documentElement?.classList?.toggle?.('hide-inner-voice', state.chatPrefs.showInnerVoice === false);
  const innerVoice = $('chat-show-inner-voice');
  if (innerVoice) {
    innerVoice.checked = state.chatPrefs.showInnerVoice !== false;
    innerVoice.onchange = () => {
      state.chatPrefs.showInnerVoice = innerVoice.checked;
      document.documentElement?.classList?.toggle?.('hide-inner-voice', !innerVoice.checked);
      save();
      show('notify-status', innerVoice.checked ? '已开启角色心声显示' : '已隐藏角色心声');
      setTimeout(() => show('notify-status', ''), 1800);
    };
  }
}
function syncNotifyInputs() {
  for (const id of ['notify-preview','notify-volume']) {
    if ($(id)) $(id).disabled = state.notifyPrefs.dnd || state.notifyPrefs.sound === false;
  }
  if (state.notifyPrefs.dnd) window.AgentChatDesktop?.attention?.(false);
  const dnd = state.notifyPrefs.dnd === true;
  for (const id of ['notify-banner', 'notify-vibrate', 'notify-sound']) {
    const input = $(id);
    if (!input) continue;
    input.disabled = dnd;
    input.closest('.notify-row')?.classList.toggle('dim', dnd);
  }
}
bindNotifySettings();

async function openServerDialog() {
  if (!window.AgentChatDesktop?.getServer) return;
  const input = $('server-input');
  const status = $('server-status');
  status.textContent = '';
  try {
    const info = await window.AgentChatDesktop.getServer();
    input.value = info?.server || '';
    input.placeholder = info?.official || 'https://agent-chat.top';
  } catch { /* 读不到就留空 */ }
  openDialog('server-dialog');
}
async function saveServer(value) {
  const status = $('server-status');
  const outcome = await window.AgentChatDesktop.setServer(value);
  if (!outcome?.ok) { status.textContent = outcome?.error || '保存失败'; return false; }
  status.textContent = '保存好了，重启一下就生效…';
  setTimeout(() => { try { window.AgentChatDesktop.restart(); } catch { /* 忽略 */ } }, 600);
  return true;
}
if (window.AgentChatDesktop?.getServer) {
  renderDesktopServer();
  const change = $('settings-server-change');
  if (change) change.onclick = () => openServerDialog();
  $('server-save').onclick = () => saveServer($('server-input').value.trim());
  $('server-use-local').onclick = () => { $('server-input').value = ''; saveServer(''); };
}
const serverCheck = $('settings-server-check');
if (serverCheck) serverCheck.onclick = () => renderServerDiagnosis();
// 登录页那一份：第一次装、还没登录时也要能填。
if (window.AgentChatDesktop?.getServer) {
  const box = $('auth-server');
  const label = $('auth-server-label');
  const input = $('auth-server-input');
  window.AgentChatDesktop.getServer().then((info) => {
    if (!info?.ok) return;
    box.classList.remove('hidden');
    if (label) label.textContent = info.server || '本机';
    if (input) { input.value = info.server || ''; input.placeholder = info.official || 'https://agent-chat.top'; }
    // 还连在本机、也没有任何已存账号 = 全新安装。这时候给一个大按钮，
    // 让他一键连到官方服务器 —— 否则他会稀里糊涂用起一台只有自己的空服务器。
    const fresh = !info.server;
    const box2 = $('auth-first-box');
    if (box2 && fresh) box2.classList.remove('hidden');
  }).catch(() => {});
  $('auth-join-official').onclick = async () => {
    const status = $('auth-server-status');
    const outcome = await window.AgentChatDesktop.setServer('https://agent-chat.top');
    if (!outcome?.ok) { status.textContent = outcome?.error || '保存失败'; return; }
    status.textContent = '保存好了，正在连接到 agent-chat.top…';
    setTimeout(() => { try { window.AgentChatDesktop.restart(); } catch { /* 忽略 */ } }, 600);
  };
  $('auth-server-save').onclick = async () => {
    const status = $('auth-server-status');
    const outcome = await window.AgentChatDesktop.setServer(input.value.trim());
    if (!outcome?.ok) { status.textContent = outcome?.error || '保存失败'; return; }
    status.textContent = '保存好了，正在重连…';
    setTimeout(() => { try { window.AgentChatDesktop.restart(); } catch { /* 忽略 */ } }, 600);
  };
  $('auth-server-local').onclick = async () => {
    input.value = '';
    const status = $('auth-server-status');
    const outcome = await window.AgentChatDesktop.setServer('');
    if (!outcome?.ok) { status.textContent = outcome?.error || '保存失败'; return; }
    status.textContent = '切回本机，正在重启…';
    setTimeout(() => { try { window.AgentChatDesktop.restart(); } catch { /* 忽略 */ } }, 600);
  };
}
$('settings-logout').onclick = () => { if (confirm('确定退出登录吗？账号和 Bot 不会被删除。')) { try { if (typeof playingVoice !== 'undefined' && playingVoice) { playingVoice.pause(); playingVoice = null; } } catch {} clearAndroidPushAuth(); clearBootSnapshot(); localStorage.removeItem('agent-chat-token'); localStorage.removeItem('qqa-platform-token'); location.reload(); } };

// ── 我的资料（2026-10-31，Nono："不能自由改自己的头像名字啊，注册时没绑定后面也该能改"）──
// 之前这三件事埋在「设置」最底下，得滚到 620px 才能看见，手机上几乎是藏起来的。
// 现在：点左上角自己的头像 / 设置里的「编辑」都直接开这个弹窗，一屏改完。
function renderMySettingsAvatar() {
  const box = $('settings-my-avatar');
  if (box) box.innerHTML = state.myAvatar ? avatarImg(state.myAvatar) : esc((state.myName || 'A').slice(0, 1));
  const big = $('my-profile-avatar');
  if (big) big.innerHTML = state.myAvatar ? avatarImg(state.myAvatar) : esc((state.myName || 'A').slice(0, 1));
  if ($('settings-my-name')) $('settings-my-name').textContent = state.myName || '-';
  if ($('settings-my-id')) $('settings-my-id').textContent = `数字 ID ${state.myPublicId || state.myId || '-'}${state.myQq ? ` · QQ ${state.myQq}` : ' · 未绑定 QQ'}`;
  if ($('my-profile-name')) $('my-profile-name').textContent = state.myName || '-';
  if ($('my-profile-id')) $('my-profile-id').textContent = `数字 ID ${state.myPublicId || state.myId || '-'}`;
}
function fillMyProfileForm() {
  if ($('my-profile-nickname')) $('my-profile-nickname').value = state.myName || '';
  if ($('my-profile-qq')) $('my-profile-qq').value = state.myQq || '';
  if ($('my-profile-name')) $('my-profile-name').textContent = state.myName || '-';
  if ($('my-profile-id')) $('my-profile-id').textContent = `数字 ID ${state.myPublicId || state.myId || '-'}`;
  if ($('my-profile-qq-hint')) $('my-profile-qq-hint').textContent = state.myQq ? `当前绑定 QQ ${state.myQq}，别人可以用这个号加你。` : '没绑定也能正常用；随时可以绑，也可以解绑。';
  renderMySettingsAvatar();
  show('my-profile-status', '');
  show('my-profile-password-status', '');
}
function openMyProfile() {
  fillMyProfileForm();
  openDialog('my-profile-dialog');
}
$('my-avatar').onclick = () => openMyProfile();
$('my-avatar').title = '我的资料';
$('open-my-profile').onclick = () => openMyProfile();
$('my-profile-avatar-btn').onclick = () => $('my-profile-avatar-file').click();
$('my-profile-avatar-file').onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (!/^image\//.test(file.type || '')) { show('my-profile-status', '头像只能选图片'); event.target.value = ''; return; }
  if (file.size > 8 * 1024 * 1024) { show('my-profile-status', '头像图片别超过 8MB'); event.target.value = ''; return; }
  try {
    show('my-profile-status', '正在上传头像…');
    const uploaded = await uploadAvatar(file);
    if (!uploaded) { event.target.value = ''; return; }
    const data = await api('/api/me', { method: 'PATCH', body: JSON.stringify({ avatar: uploaded.url }) });
    state.myAvatar = data.user.avatar || '';
    renderMyAvatar(); renderMySettingsAvatar(); drawConversation();
    show('my-profile-status', '头像已更新，好友和群里也换好了。');
  } catch (error) { show('my-profile-status', error.message); }
  event.target.value = '';
};
$('my-profile-qq-clear').onclick = async () => {
  if (!state.myQq) { show('my-profile-status', '现在就没绑 QQ，不用解。'); return; }
  try {
    const data = await api('/api/me', { method: 'PATCH', body: JSON.stringify({ qq: '' }) });
    state.myQq = '';
    $('my-profile-qq').value = '';
    fillMyProfileForm();
    show('my-profile-status', 'QQ 号已解绑，数字 ID 还能继续用。');
    show('settings-account', `${state.myName} · 账号 ${state.myId} · 数字 ID ${state.myPublicId || state.myId}`);
  } catch (error) { show('my-profile-status', error.message); }
};
$('my-profile-save').onclick = async () => {
  const displayName = $('my-profile-nickname').value.trim();
  const qq = $('my-profile-qq').value.trim();
  if (!displayName) { show('my-profile-status', '昵称不能为空'); return; }
  if (displayName.length > 40) { show('my-profile-status', '昵称最多 40 个字'); return; }
  if (qq && !/^[1-9]\d{4,11}$/.test(qq)) { show('my-profile-status', 'QQ 号应为 5-12 位数字'); return; }
  const button = $('my-profile-save');
  button.disabled = true;
  try {
    const data = await api('/api/me', { method: 'PATCH', body: JSON.stringify({ displayName, qq }) });
    state.myName = data.user.displayName || state.myName;
    state.myQq = data.user.qq || '';
    show('my-name', state.myName);
    renderMyAvatar(); renderMySettingsAvatar();
    show('settings-account', `${state.myName} · 账号 ${state.myId} · 数字 ID ${state.myPublicId || state.myId}${state.myQq ? ` · QQ ${state.myQq}` : ''}`);
    renderConversations();
    drawConversation();
    show('my-profile-status', qq ? '资料已保存，现在别人也能用你的 QQ 号搜到你。' : '资料已保存。以前发过的消息保持原样。');
  } catch (error) { show('my-profile-status', error.message); }
  finally { button.disabled = false; }
};
$('my-profile-save-password').onclick = async () => {
  const oldPassword = $('my-profile-old-password').value;
  const newPassword = $('my-profile-new-password').value;
  const again = $('my-profile-new-password2').value;
  if (!oldPassword) { show('my-profile-password-status', '请先填原密码'); return; }
  if (newPassword !== again) { show('my-profile-password-status', '两次输入的新密码不一样'); return; }
  try {
    await api('/api/me/password', { method: 'POST', body: JSON.stringify({ oldPassword, newPassword }) });
    $('my-profile-old-password').value = ''; $('my-profile-new-password').value = ''; $('my-profile-new-password2').value = '';
    show('my-profile-password-status', '密码已改好。其它设备上的登录已经失效，这一台继续用。');
  } catch (error) { show('my-profile-password-status', error.message); }
};
$('feedback-open').onclick = () => { $('feedback-status').textContent = ''; openDialog('feedback-dialog'); };
// 设置里的「意见反馈」入口：先把设置关掉再弹，不然两个 dialog 叠在一起。
const OFFICIAL_GROUP_NUMBER = '59989018';
const copyOfficialGroup = $('copy-official-group');
if (copyOfficialGroup) copyOfficialGroup.onclick = async () => {
  if (await copyText(OFFICIAL_GROUP_NUMBER)) show('official-group-status', '群号已复制：' + OFFICIAL_GROUP_NUMBER);
  else show('official-group-status', '官群群号：' + OFFICIAL_GROUP_NUMBER);
};
const joinOfficialGroup = $('join-official-group');
if (joinOfficialGroup) joinOfficialGroup.onclick = async () => {
  joinOfficialGroup.disabled = true;
  show('official-group-status', '正在加入…');
  try {
    const data = await api('/api/groups/join', {
      method: 'POST',
      body: JSON.stringify({ number: OFFICIAL_GROUP_NUMBER })
    });
    if (data.joined) {
      show('official-group-status', '已经加入官群了，去「群聊」里看看。');
      await loadSocial();
    } else {
      show('official-group-status', '这个群需要审批，已经提交申请，等管理员通过。');
    }
  } catch (error) {
    show('official-group-status', error.message || '加入失败，可以在群聊页搜索群号手动加入。');
  } finally {
    joinOfficialGroup.disabled = false;
  }
};
let feedbackPendingFiles = [];
function renderFeedbackFiles() {
  const box = $('feedback-file-list');
  if (!box) return;
  if (!feedbackPendingFiles.length) { box.replaceChildren(); return; }
  box.replaceChildren(...feedbackPendingFiles.map((f, idx) => {
    const chip = document.createElement('div');
    chip.className = 'feedback-file-chip';
    const isImg = /^image\//i.test(f.type);
    const label = document.createElement('span');
    label.textContent = `${isImg ? '🖼️' : '📄'} ${f.name} (${f.size < 1024 * 1024 ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : (f.size / 1024 / 1024).toFixed(1) + ' MB'})`;
    const rm = document.createElement('button');
    rm.type = 'button'; rm.textContent = '×'; rm.title = '移除附件';
    rm.onclick = () => { feedbackPendingFiles.splice(idx, 1); renderFeedbackFiles(); };
    chip.append(label, rm);
    return chip;
  }));
}
function addFeedbackFiles(fileList) {
  const incoming = Array.from(fileList || []);
  for (const f of incoming) {
    if (feedbackPendingFiles.length >= 4) { $('feedback-status').textContent = '最多上传 4 个附件'; break; }
    if (f.size > 6 * 1024 * 1024) { $('feedback-status').textContent = `附件「${f.name}」超过 6 MB 限制`; continue; }
    const total = feedbackPendingFiles.reduce((s, x) => s + x.size, 0) + f.size;
    if (total > 15 * 1024 * 1024) { $('feedback-status').textContent = '所有附件合计不能超过 15 MB'; break; }
    feedbackPendingFiles.push(f);
  }
  renderFeedbackFiles();
}
if ($('feedback-files')) {
  $('feedback-files').onchange = () => {
    addFeedbackFiles($('feedback-files').files);
    $('feedback-files').value = '';
  };
}
if ($('feedback-text')) {
  $('feedback-text').addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgs = items.filter((it) => it.kind === 'file' && /^image\//i.test(it.type)).map((it) => it.getAsFile()).filter(Boolean);
    if (imgs.length) addFeedbackFiles(imgs);
  });
}
$('settings-feedback').onclick = () => { $('settings-panel').close(); $('feedback-status').textContent = ''; openDialog('feedback-dialog'); };
$('feedback-send').onclick = async () => {
  const text = $('feedback-text').value.trim();
  if (text.length < 2) { $('feedback-status').textContent = '多写一点吧，至少两个字'; return; }
  const button = $('feedback-send');
  button.disabled = true;
  $('feedback-status').textContent = feedbackPendingFiles.length ? '正在上传附件并发送反馈…' : '正在送到开发者收件箱…';
  try {
    const attachments = [];
    for (const f of feedbackPendingFiles) {
      const dataUrl = await new Promise((ok, no) => {
        const reader = new FileReader();
        reader.onload = () => ok(String(reader.result || ''));
        reader.onerror = () => no(new Error(`读取附件「${f.name}」失败`));
        reader.readAsDataURL(f);
      });
      attachments.push({ name: f.name || 'screenshot.png', mime: f.type || 'application/octet-stream', dataUrl });
    }
    const result = await api('/api/feedback', { method: 'POST', body: JSON.stringify({ kind: $('feedback-kind').value, text, contact: $('feedback-contact').value.trim(), attachments, page: location.pathname, platform: navigator.platform || '', client: navigator.userAgent }) });
    $('feedback-text').value = '';
    feedbackPendingFiles = [];
    renderFeedbackFiles();
    $('feedback-status').textContent = result.message || '收到啦，谢谢你的反馈。';
    toast('反馈已送到，我们会认真看');
  } catch (error) { $('feedback-status').textContent = error.message; }
  finally { button.disabled = false; }
};$('open-settings').onclick = () => {
  openDialog('settings-dialog');
  refreshDownloadDir().catch(() => {});
};
$('open-settings-secondary').onclick = () => openDialog('add-bot-dialog');
$('show-create-group').onclick = () => { $('group-name').value = ''; $('group-join-mode').value = 'approval'; $('group-join-question').value = ''; $('group-join-answer').value = ''; $('group-question-box').classList.add('hidden'); renderAgentPicker(); renderMemberPicker(); openDialog('group-dialog'); };
$('group-join-mode').onchange = () => $('group-question-box').classList.toggle('hidden', $('group-join-mode').value !== 'question');
// 加群：先按群号查，查到再决定要不要答题。
function resetJoinGroupDialog() {
  $('join-group-number').value = ''; $('join-group-answer').value = '';
  $('join-group-card').classList.add('hidden'); $('join-group-card').replaceChildren();
  $('join-group-answer-label').classList.add('hidden'); $('join-group-submit').classList.add('hidden');
  show('join-group-result', '');
  state.joinGroup = null;
}
state.joinGroup = null;
$('show-join-group').onclick = () => { resetJoinGroupDialog(); openDialog('join-group-dialog'); };
$('lookup-group').onclick = async () => {
  const number = $('join-group-number').value.trim();
  const result = $('join-group-result');
  if (!number) { result.textContent = '请填写群号'; return; }
  try {
    result.textContent = '正在查找…';
    const data = await api(`/api/groups/lookup?number=${encodeURIComponent(number)}`);
    state.joinGroup = data.group;
    const card = $('join-group-card');
    card.classList.remove('hidden');
    card.innerHTML = `<div class="join-group-name">${esc(data.group.name)}</div><p class="muted">群号 ${esc(data.group.number)} · ${data.group.memberCount} 人 · ${data.group.botCount} 个 Bot</p><p class="muted">群主：${esc(data.group.ownerName)} · ${data.group.joinMode === 'open' ? '无需验证，直接进群' : data.group.joinMode === 'question' ? '答题进群' : '需要群主或管理员同意'}</p>`;
    if (data.group.member) {
      result.textContent = '你已经在这个群里了';
      $('join-group-submit').classList.add('hidden');
      $('join-group-answer-label').classList.add('hidden');
      return;
    }
    if (data.group.pending) { result.textContent = '你已经申请过了，等群主或管理员处理'; }
    else result.textContent = '';
    const needsAnswer = data.group.joinMode === 'question';
    $('join-group-answer-label').classList.toggle('hidden', !needsAnswer);
    $('join-group-answer').value = '';
    if (needsAnswer && data.group.joinQuestion) $('join-group-answer-label').firstChild.textContent = `回答问题：${data.group.joinQuestion}`;
    else $('join-group-answer-label').firstChild.textContent = '回答问题';
    $('join-group-submit').classList.remove('hidden');
    $('join-group-submit').textContent = data.group.joinMode === 'open' ? '直接加入' : data.group.joinMode === 'question' ? '回答并申请' : '申请加入';
  } catch (error) { result.textContent = error.message; $('join-group-card').classList.add('hidden'); $('join-group-submit').classList.add('hidden'); }
};
$('join-group-submit').onclick = async () => {
  const group = state.joinGroup;
  const result = $('join-group-result');
  if (!group) return;
  try {
    const answer = $('join-group-answer').value.trim();
    if (group.joinMode === 'question' && !answer) { result.textContent = '这个群要回答问题，答对才能自动进群'; return; }
    const data = await api('/api/groups/join', { method: 'POST', body: JSON.stringify({ number: group.number, answer }) });
    if (data.joined) {
      $('join-group-dialog').close();
      await loadSocial();
      const joined = state.groups.find((item) => item.id === data.groupId);
      select('group', data.groupId, group.name, joined?.defaultChannelId || '');
      show('status', `已加入「${group.name}」`);
    } else {
      result.textContent = '申请已发出，等群主或管理员同意';
      $('join-group-submit').classList.add('hidden');
    }
  } catch (error) { result.textContent = error.message; }
};
$('show-add-friend').onclick = () => { $('friend-result').textContent = ''; $('friend-id').value = ''; renderFriendDialog(); openDialog('friend-dialog'); };
$('send-friend-request').onclick = () => sendFriendRequest();
$('friend-id').onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); sendFriendRequest(); } };
// 2026-11-29 Bot 清空上下文 / 新建会话（fb_20738c2f）
async function clearBotContext(agentId) {
  const id = String(agentId || (state.target.kind === 'bot' ? state.target.id : '') || '');
  if (!id) return;
  const agent = agentById(id);
  const name = (state.botRemarks || {})[id] || agent?.name || 'Bot';
  const yes = await confirmAction({
    title: '清空上下文 / 新建会话',
    message: `将删除与「${name}」的当前聊天记录，清空对话上下文并开始新会话。Bot、人设与长期记忆会保留。`,
    okText: '清空并新建'
  });
  if (!yes) return;
  const chatKey = `bot:${id}`;
  if (botContextReset.get(chatKey)?.pending) return;
  const reset = { pending: true };
  botContextReset.set(chatKey, reset);
  try {
    await state.historyTasks.get(chatKey);
    const result = await api('/api/history?chat=' + encodeURIComponent(chatKey), { method: 'DELETE' });
    state.messages.delete(chatKey);
    state.latest.delete(chatKey);
    state.historyMore.set(chatKey, false);
    state.unread.delete(chatKey);
    if (typeof renderStartMap !== 'undefined') renderStartMap.delete(chatKey);
    if (targetKey() === chatKey) drawConversation({ forceBottom: true });
    renderConversations();
    refreshUnreadBadge();
    show('status', result?.clearedContext ? `已清空「${name}」的对话上下文并重置会话` : `已清空「${name}」的对话上下文`);
  } catch (error) {
    show('status', error?.message || '清空上下文失败');
  } finally {
    reset.pending = false;
  }
}

$('bot-settings').onclick = (event) => {
  if (state.target.kind !== 'bot') return;
  const isMine = state.agents.some((a) => String(a.id) === String(state.target.id));
  if (isMine) return openProfile(state.target.id);
  const rect = $('bot-settings')?.getBoundingClientRect?.();
  const fakeEvent = rect
    ? { clientX: rect.right, clientY: rect.bottom + 6, preventDefault() {}, stopPropagation() {} }
    : event;
  showContextMenu(fakeEvent, [
    { label: '改备注', onClick: () => openRemarkDialog('bot', state.target.id) },
    { label: '清空上下文 / 新建会话', onClick: () => clearBotContext(state.target.id) },
    { separator: true },
    { label: '移除这个 Bot', danger: true, onClick: () => removeFriendBotContact(state.target.id, currentName()) }
  ]);
};
$('bot-clear-context')?.addEventListener('click', () => {
  if (state.target?.kind === 'bot') return clearBotContext();
  if (state.target?.kind === 'apiBot') return clearApiBotContext();
});

// #44c：API Bot 清空上下文 = 创建新会话（不动 Bot 人设与长期记忆）
async function clearApiBotContext() {
  const target = state.target;
  if (target?.kind !== 'apiBot') return;
  const bot = getApiBotContacts().find((item) => item.id === target.id);
  const name = bot?.name || 'Bot';
  const ok = await confirmAction({
    title: '清空上下文 / 新建会话',
    message: `将为「${name}」开始新的对话上下文，旧会话、Bot 人设和长期记忆会保留。`,
    okText: '新建会话',
    danger: false,
  });
  if (!ok || state.target !== target) return;
  if (apiBotState.activeRuns.has(target.id)) {
    show('status', '请先停止此 Bot 的回复，再新建会话');
    return;
  }
  const button = $('bot-clear-context');
  button.disabled = true;
  try {
    await createApiBotSession(target.id);
    if (state.target === target) {
      $('channel-panel')?.classList.add('hidden');
      await openApiBotConversation(target.id);
    }
  } catch (error) {
    show('status', error?.message || '清空上下文失败');
  } finally {
    button.disabled = false;
  }
}
// 2026-11-12 反馈 #9：左侧 tab 分组后，「更多」下拉
(function () {
  const btn = document.getElementById('tabs-overflow-btn');
  const menu = document.getElementById('tabs-overflow-menu');
  if (!btn || !menu) return;
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    menu.classList.toggle('hidden');
  });
  document.addEventListener('click', (event) => {
    if (!menu.contains(event.target) && event.target !== btn) menu.classList.add('hidden');
  });
  // 点了菜单里的 tab 就收起来
  menu.querySelectorAll('.list-tab').forEach((item) => {
    item.addEventListener('click', () => menu.classList.add('hidden'));
  });
})();

document.querySelectorAll('.list-tab').forEach((button) => {
  button.onclick = () => {
    if (!button.dataset.view) return;   // 「更多」按钮没有 data-view
    if (button.dataset.view === 'bookmarks') {
      state.view = 'recent';
      document.querySelectorAll('.list-tab').forEach((item) => item.classList.toggle('active', item === button));
      renderBookmarks();
      openDialog('bookmark-panel');
      return;
    }
    const viewChanged = state.view !== button.dataset.view;
    state.view = button.dataset.view;
    document.querySelectorAll('.list-tab').forEach((item) => item.classList.toggle('active', item === button));
    renderConversations();
    if (viewChanged) motionEnter($('conversations'), { y: 4, duration: 180 });
    // 切到哪个标签就把哪个的角标收掉
    const map = { recent: 'recent-badge', groups: 'groups-badge', friends: 'friend-badge' };
    const badge = map[button.dataset.view];
    if (badge) $(badge)?.classList.add('hidden');
  };
});

$('settings-dialog').addEventListener('close', () => {
  $('connection').textContent = '';
  $('connection').classList.add('hidden');
  $('copy-connection').classList.add('hidden');
});
$('create-agent').onclick = async () => {
  try {
    const data = await api('/api/agents', { method: 'POST', body: JSON.stringify({ name: $('agent-name').value }) });
    $('connection').classList.remove('hidden');
    $('copy-connection').classList.remove('hidden');
    $('connection').textContent = data.platformWs;
    $('agent-name').value = '';
    await loadSocial();
    show('agent-status', '连接地址已生成。请在外部 Agent 的连接面板粘贴并启动；连接成功后才能回复。');
  } catch (error) { show('agent-status', error.message); }
};
$('copy-connection').onclick = async () => {
  const text = $('connection').textContent;
  if (!text) return;
  if (await copyText(text)) show('agent-status', '连接地址已复制');
  else show('agent-status', '复制失败，请手动选择地址');
};

$('profile-avatar-file').onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const uploaded = await uploadAvatar(file);
    if (!uploaded) { event.target.value = ''; return; }
    $('profile-avatar').innerHTML = avatarImg(uploaded.url);
    $('profile-avatar').dataset.url = uploaded.url;
  } catch (error) { alert(error.message); }
};
$('save-profile').onclick = async () => {
  try {
    const avatar = $('profile-avatar').dataset.url;
    const payload = { name: $('profile-name').value, ...(avatar ? { avatar } : {}) };
    // 修（2026-11-05）：API Bot 走自己的接口（/api/apibots/:id）。
    // 以前一律打 /api/agents/:id，后端那个分支会把 API Bot 整个删掉 —— 改完名字 Bot 就没了。
    const isApiBot = (window.apiBotState?.bots || []).some((b) => b.id === state.profileAgentId)
      || (typeof getApiBotContacts === 'function' && getApiBotContacts().some((b) => b.id === state.profileAgentId));
    if (isApiBot) await api(`/api/apibots/${encodeURIComponent(state.profileAgentId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
    else await api(`/api/agents/${encodeURIComponent(state.profileAgentId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
    $('profile-dialog').close();
    if (typeof loadApiBots === 'function' && isApiBot) { await loadApiBots(); renderApiBotPanel(); }
    await loadSocial();
    if (state.target.kind === 'bot' && state.target.id === state.profileAgentId) {
      const agent = agentById(state.profileAgentId);
      if (agent) {
        show('conversation-title', agent.name);
        $('conversation-title').innerHTML = `${botBadge()}${esc(agent.name)}`;
      }
    }
    drawConversation();
  } catch (error) { alert(error.message); }
};

$('create-group').onclick = async () => {
  try {
    const agentIds = [...$('agent-picker').querySelectorAll('input:checked')].map((input) => input.value);
    const memberIds = [...$('member-picker').querySelectorAll('input:checked')].map((input) => input.value);
    const joinMode = $('group-join-mode').value;
    const joinQuestion = $('group-join-question').value.trim();
    const joinAnswer = $('group-join-answer').value.trim();
    if (joinMode === 'question' && (!joinQuestion || !joinAnswer)) throw new Error('设置了问题进群，就要把问题和答案都填上');
    const data = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name: $('group-name').value, agentIds, memberIds, joinMode, joinQuestion, joinAnswer }) });
    $('group-dialog').close();
    await loadSocial();
    select('group', data.group.id, data.group.name, data.group.defaultChannelId || '');
    show('status', `群聊建好了，群号 ${data.group.number}`);
  } catch (error) { alert(error.message); }
};

$('confirm-invite').onclick = async () => {
  const groupId = state.inviteGroupId;
  const ids = [...$('invite-picker').querySelectorAll('input:checked')].map((input) => input.value);
  const friendIds = [...$('invite-friend-picker').querySelectorAll('input:checked')].map((input) => input.value);
  if (!ids.length && !friendIds.length) { $('invite-dialog').close(); return; }
  try {
    // Bot 走 invite-bot（会校验"是不是自己的"），好友走 invite。
    for (const id of ids) await api(`/api/groups/${groupId}`, { method: 'POST', body: JSON.stringify({ action: 'invite-bot', id }) });
    for (const id of friendIds) await api(`/api/groups/${groupId}`, { method: 'POST', body: JSON.stringify({ action: 'invite', id }) });
    $('invite-dialog').close();
    await loadSocial();
    show('status', `已邀请 ${ids.length + friendIds.length} 位进群`);
  } catch (error) { alert(error.message); }
};

$('mention-button').onclick = () => {
  const panel = $('mention-panel');
  panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden')) { renderMentionPanel(); $('emoji-panel').classList.add('hidden'); }
};
$('emoji-button').onclick = () => {
  const panel = $('emoji-panel');
  panel.classList.toggle('hidden');
  $('mention-panel').classList.add('hidden');
  document.querySelector('.emoji-preview')?.classList.remove('show');
  // 2026-11-12 反馈修复：原来每次打开都把 stickerTab 清空，面板会显示「请选择预设表情或我的收藏」，
  // 用户（尤其安卓）以为坏掉了。现在保留上次选的 tab，默认「我的收藏」。
  if (!panel.classList.contains('hidden')) { if (!['mine','builtin'].includes(state.stickerTab)) state.stickerTab = 'mine'; renderStickers(); }
};
$('close-emoji').onclick = () => { $('emoji-panel').classList.add('hidden'); document.querySelector('.emoji-preview')?.classList.remove('show'); };
$('media-input').onchange = (event) => { addFiles([...event.target.files]); event.target.value = ''; };
$('file-input').onchange = (event) => { addFiles([...event.target.files]); event.target.value = ''; };

$('composer').onsubmit = (event) => {
  event.preventDefault();
  const input = $('text');
  const text = input.value.trim();
  const attachments = state.pendingMedia;
  if (!text && !attachments.length) return;
  if (attachments.some((item) => item.uploading)) {
    show('status', '附件正在上传，上传完成后即可发送');
    return;
  }
  if (!sendPayload(text, attachments[0] || null, attachments)) return;
  state.pendingMedia = [];
  input.value = '';
  input.style.height = '';
  input.scrollTop = 0;
  renderPendingMedia();
};
// 2026-11-29 移动端/触屏输入判定（fb_52390eee + fb_1bf12e38）
function isMobileInputMode() {
  try {
    if (window.matchMedia?.('(pointer: coarse)')?.matches) return true;
    if ('ontouchstart' in window && window.innerWidth <= 900) return true;
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  } catch { return false; }
}
syncComposerEnterBehavior();
$('text').onkeydown = (event) => {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
  if (isMobileInputMode() && state.chatPrefs?.mobileEnterSend === false) return;
  if (!event.shiftKey) { event.preventDefault(); $('composer').requestSubmit(); }
};
$('text').addEventListener('compositionend', () => window.ChatViewport.resizeComposer($('text')));
$('text').oninput = (event) => {
  const input = $('text');

  // 群友反馈（2026-11-04）：@ 完一个人，再把输入框内容删光，
  // 上面「提醒：@Bot」的标签还挂着。原因是 state.mentions 只在勾选/取消勾选时变，
  // 手动删掉文字没有同步清理。这里每次输入都核一遍：文字没了，标签也去掉。
  if (state.target.kind === 'group' && state.mentions.length) {
    const text = input.value;
    const group = state.groups.find((item) => item.id === state.target.id);
    if (group) {
      const all = [
        ...(group.agents || []),
        ...(group.members || []).map((m) => ({ ...m, name: m.displayName || m.id })),
      ];
      const kept = state.mentions.filter((id) => {
        if (id === '@all') return text.includes('@all') || text.includes('@全体成员');
        const member = all.find((item) => item.id === id);
        if (!member) return false;
        return text.includes('@' + (member.name || ''));
      });
      if (kept.length !== state.mentions.length) {
        state.mentions = kept;
        renderMentions();
      }
    }
  }

  const oldInputHeight = input.offsetHeight;
  if (!event.isComposing) window.ChatViewport.resizeComposer(input);
  // 输入框变高会压缩聊天区，把最新一条挤到看不见。变高后重新贴底。
  const grown = Math.max(0, input.offsetHeight - oldInputHeight);
  if (grown > 0) {
    const chatBox = $('chat');
    if (chatBox && state.userNearBottom !== false && chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < grown + 60) {
      chatBox.scrollTop = chatBox.scrollHeight;
    }
  }
  if (state.target.kind !== 'group') { $('mention-panel').classList.add('hidden'); return; }
  const before = input.value.slice(0, input.selectionStart);
  const match = /(?:^|\s)@([^@\s]{0,30})$/.exec(before);
  if (!match) { $('mention-panel').classList.add('hidden'); return; }
  state.mentionQuery = match[1].toLowerCase();
  state.mentionStart = before.length - match[1].length;
  renderMentionPanel();
  $('mention-panel').classList.remove('hidden');
};
$('member-search').oninput = (event) => { state.memberSearch = event.target.value; renderMembers(); };
$('conversation-search').oninput = renderConversations;
// 2026-11-19：抽出「返回聊天列表」的动作，供按钮和系统返回手势共用
function goBackToConversationList() {
  window.ACCharacterFriends?.close();
  $('members-panel')?.classList.add('hidden');
  document.body.classList.remove('members-open');
  document.body.classList.remove('chat-open');
  renderConversations();
  refreshUnreadBadge();
}

$('mobile-back').onclick = () => {
  // 有历史记录就后退（这样手机上能触发系统级的返回动画 / 左滑）
  if (history.state && history.state.chatOpen) { history.back(); return; }
  goBackToConversationList();
};

// 2026-11-19：iOS 左滑返回支持
//   进入会话时推一条 history 记录，系统左滑 / 返回键就能回到列表。
history.replaceState({ chatOpen: false }, '');
window.addEventListener('popstate', (event) => {
  const isOpen = !!(event.state && event.state.chatOpen);
  if (!isOpen) goBackToConversationList();
});

// 成员面板开关：窄屏浮层点右上 × 或再点一次头部人数关掉
// 群设置：点「人数」或右上角齿轮都能打开成员+设置面板
function toggleMembersPanel() {
  if (state.target.kind !== 'group') return;
  const panel = $('members-panel');
  const willOpen = panel.classList.contains('hidden');
  // 2026-11-11：桌面端也改成浮动抽屉（原来 290px 常驻会把群名挤扁）
  panel.classList.add('floating');
  panel.classList.toggle('hidden');
  document.body.classList.toggle('members-open', willOpen);
  if (willOpen) renderMembers();
}
function closeMembersPanel() {
  const panel = $('members-panel');
  if (!panel) return;
  panel.classList.add('hidden');
  document.body.classList.remove('members-open');
}
$('member-count').onclick = toggleMembersPanel;
$('group-settings').onclick = toggleMembersPanel;
$('close-members').onclick = closeMembersPanel;

// 成员面板：点面板外面任意空白处就关掉（反馈 1）。
// 之前只有右上角 × 和点头部人数两个入口，手机上很难点到。
document.addEventListener('pointerdown', (event) => {
  const panel = $('members-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (panel.contains(event.target)) return;
  // 点「成员」「群设置」按钮本身不算"外面"，那是切换
  if (event.target.closest?.('#member-count')) return;
  if (event.target.closest?.('#group-settings')) return;
  // 2026-11-11：面板现在所有尺寸都是浮动抽屉，点外面就关
  closeMembersPanel();
}, true);
$('channel-manage').onclick = () => openChannelManager();
$('category-back').onclick = () => openCategoryLobby();
$('channel-toggle').onclick = () => {
  const panel = $('channel-panel');
  if (!panel) return;
  state.channelDrawer = !state.channelDrawer;
  renderChannelPanel();
};
$('group-file-input').onchange = (event) => { uploadGroupFiles([...event.target.files]); event.target.value = ''; };
// label 里套 hidden input 在部分安卓 WebView 上点不开，这里显式转发一次点击
$('group-file-upload')?.addEventListener('click', (event) => {
  if (event.target?.id === 'group-file-input') return;
  event.preventDefault();
  $('group-file-input')?.click();
});

// ── 聊天记录：按类型筛选 + 关键词搜索 + 点一条跳回去 ──────────────────────
const historyState = { type: 'all', keyword: '', timer: 0 };
function historyChatKey() { return targetKey(); }
async function openChatHistory() {
  if (state.target.kind === 'none') { show('status', '先选一个会话'); return; }
  clearTimeout(historyState.timer);
  $('history-global').checked = false;
  historyState.type = 'all'; historyState.keyword = '';
  $('history-search').value = '';
  for (const tab of $('history-tabs').querySelectorAll('button')) tab.classList.toggle('on', tab.dataset.type === 'all');
  openDialog('history-dialog');
  await loadChatHistory();
}
// 2026-12 #83：全局搜索分页 + 跨会话。全局模式下 chat 传空，服务端按用户名下全部会话检索。
const historyPage = { request: 0, offset: 0, total: 0, pageSize: 50 };
async function loadChatHistory(reset = true) {
  const chat = historyChatKey();
  const global = !!$('history-global')?.checked;
  if (!global && (!chat || chat === 'none')) return;
  if (reset) historyPage.offset = 0;
  const request = ++historyPage.request;
  const box = $('history-results');
  box.scrollTop = 0;
  box.replaceChildren();
  $('history-count').textContent = '查询中…';
  try {
    const query = new URLSearchParams({ chat: global ? '' : chat, type: historyState.type, global: global ? '1' : '0', limit: String(historyPage.pageSize), offset: String(historyPage.offset) });
    if (historyState.keyword) query.set('q', historyState.keyword);
    const data = await api(`/api/history/search?${query}`);
    if (request !== historyPage.request) return;
    const label = { all: '全部', text: '文字', image: '图片', video: '视频', audio: '语音', link: '链接', file: '文件' }[historyState.type] || '全部';
    $('history-count').textContent = data.total ? `${label} · 共 ${data.total} 条${data.total > data.messages.length ? `（第 ${historyPage.offset + 1}–${historyPage.offset + data.messages.length} 条）` : ''}` : `${label} · 没有符合条件的记录`;
    if (!data.messages?.length) {
      const empty = document.createElement('p');
      empty.className = 'muted history-empty';
      empty.textContent = '换个类型或关键词试试。';
      box.append(empty);
      return;
    }
    for (const message of data.messages) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'history-row';
      const when = new Date(Number(message.ts) || Date.now());
      const stamp = `${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
      const att = message.attachment;
      const tag = att?.kind === 'file' ? '文件' : att?.kind === 'image' ? '图片' : att?.kind === 'video' ? '视频' : att?.kind === 'audio' ? '语音' : /https?:\/\//i.test(message.text || '') ? '链接' : '文字';
      const body = att?.kind === 'file' ? `📎 ${att.name || '文件'}（${fileSize(att.size) || '—'}）`
        : att?.kind === 'image' ? '[图片]'
        : att?.kind === 'video' ? '[视频]'
        : att?.kind === 'audio' ? '[语音]'
        : String(message.text || '');
      row.innerHTML = `<span class="history-tag">${tag}</span><span class="history-main"><b>${esc(message.senderName || (message.fromMe ? '我' : '对方'))}</b><span>${esc(body.slice(0, 120))}</span></span><small>${stamp}</small>`;
      if (global && message.chat) {
        const title = esc(historyTarget(message.chat)?.name || message.chat);
        row.innerHTML = `<span class="history-tag">会话</span><span class="history-main"><b>${title}</b><span>${esc(body.slice(0, 120))}</span></span><small>${stamp}</small>`;
        row.onclick = () => locationToConversation(message.chat, message.id);
      } else row.onclick = () => jumpToMessage(message.id);
      box.append(row);
    }
    if (data.total > historyPage.pageSize || historyPage.offset) {
      historyPage.total = Number(data.total) || 0;
      const nav = document.createElement('div');
      nav.className = 'history-pager';
      const prev = document.createElement('button');
      prev.type = 'button'; prev.className = 'btn ghost sm'; prev.textContent = '上一页';
      prev.disabled = historyPage.offset <= 0;
      prev.onclick = () => { historyPage.offset = Math.max(0, historyPage.offset - historyPage.pageSize); loadChatHistory(false); };
      const next = document.createElement('button');
      next.type = 'button'; next.className = 'btn ghost sm'; next.textContent = '下一页';
      next.disabled = historyPage.offset + historyPage.pageSize >= historyPage.total;
      next.onclick = () => { historyPage.offset += historyPage.pageSize; loadChatHistory(false); };
      const info = document.createElement('span');
      info.className = 'muted';
      info.textContent = `第 ${Math.floor(historyPage.offset / historyPage.pageSize) + 1} / ${Math.max(1, Math.ceil(historyPage.total / historyPage.pageSize))} 页`;
      nav.append(prev, info, next);
      box.append(nav);
    }
  } catch (error) { if (request === historyPage.request) $('history-count').textContent = error.message; }
}
function historyTarget(chat) {
  const [kind, id, channel] = chat.split(':');
  if (!id || !['friend', 'bot', 'group'].includes(kind)) return null;
  const group = kind === 'group' && groupById(id);
  const channelId = channel || group?.channels?.[0]?.id || '';
  const name = kind === 'friend' ? state.friends.find(f => f.id === id)?.displayName
    : kind === 'bot' ? agentById(id)?.name : group?.name;
  return { kind, id, channelId, name: name || id };
}
async function locationToConversation(chat, id) {
  const target = historyTarget(chat);
  if (!target) { $('history-count').textContent = '无法打开该会话'; return; }
  $('history-dialog').close();
  if (targetKey(target) !== targetKey()) await select(target.kind, target.id, target.name, target.channelId);
  if (targetKey(target) !== targetKey()) { show('status', '该会话已不可用'); return; }
  await jumpToMessage(id);
}
async function jumpToMessage(id) {
  const key = targetKey();
  const token = state.token;
  if (state.historyTasks.has(key)) await state.historyTasks.get(key);
  // 旧频道合并后可能超过单会话上限。命中、游标停滞或切换会话时停止。
  while (token === state.token && key === targetKey() && state.historyMore.get(key) !== false) {
    const list = state.messages.get(key) || [];
    if (list.some(item => String(item.id) === String(id))) break;
    const before = list.find(item => Number(item.ts || item.at));
    const page = await loadHistory(key, { before: Number(before?.ts || before?.at || 0), beforeId: before?.id || '', limit: 200 });
    if (!page?.added || state.messages.get(key)?.find(item => Number(item.ts || item.at)) === before) break;
  }
  if (token !== state.token || key !== targetKey()) return false;
  $('history-dialog').close();

  // 2026-11-20 修复「@ 提醒跳不到」：
  //   窗口化渲染只把最后 RENDER_WINDOW 条放进 DOM。
  //   目标消息在内存里、但不在窗口内时，DOM 里查不到 —— 先把窗口起点挪过去再重绘。
  let node = $('chat').querySelector(`[data-id="${CSS.escape(String(id))}"]`);
  if (!node) {
    const msgs = state.messages.get(key) || [];
    const idx = msgs.findIndex((item) => String(item.id) === String(id));
    if (idx >= 0) {
      // 让目标消息落在窗口靠后的位置，上下都留点上下文
      const targetStart = Math.max(0, Math.min(idx - 20, msgs.length - RENDER_WINDOW));
      renderStartMap.set(key, targetStart);
      guardScroll(300);
      drawConversation();
      node = $('chat').querySelector(`[data-id="${CSS.escape(String(id))}"]`);
    }
  }

  // 2026-11-15：改返回 boolean —— @ 提醒卡片要靠这个判断「到底跳没跳到」
  if (!node) { show('status', '这条消息在更早的记录里，往上翻一下就能看到'); return false; }
  node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1600);
  return true;
}
// 2026-11-13：聊天页「刷新最新消息」按钮（用户反馈需要软件内手动刷新）
(function () {
  const btn = document.getElementById('chat-refresh');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const key = targetKey();
    if (state.target.kind === 'none' || state.target.kind === 'apiBot') return;
    btn.disabled = true;
    btn.classList.add('spinning');
    try {
      const last = state.messages.get(key)?.at(-1);
      const since = last && messageTime(last);
      const added = since
        ? await syncAllNew(key)
        : await loadHistory(key).then(() => 0);
      await loadSocial().catch(() => {});
      if (targetKey() === key) drawConversation({ forceBottom: true });
      show('status', added > 0 ? ('已刷新，' + added + ' 条新消息') : '已是最新');
    } catch (error) {
      show('status', '刷新失败：' + error.message);
    } finally {
      btn.disabled = false;
      btn.classList.remove('spinning');
    }
  });
})();

$('chat-history').onclick = openChatHistory;
$('history-global').onchange = () => loadChatHistory();
$('announcement-banner-open').onclick = () => {
  const group = state.target.kind === 'group' ? state.groups.find((item) => item.id === state.target.id) : null;
  if (group) openAnnouncementReader(group);
};
$('history-search').oninput = () => {
  clearTimeout(historyState.timer);
  historyState.timer = setTimeout(() => { historyState.keyword = $('history-search').value.trim(); loadChatHistory(); }, 260);
};
$('history-tabs').onclick = (event) => {
  const tab = event.target.closest('button[data-type]');
  if (!tab) return;
  historyState.type = tab.dataset.type;
  for (const item of $('history-tabs').querySelectorAll('button')) item.classList.toggle('on', item === tab);
  loadChatHistory();
};
$('reward-app-open').onclick = () => openDialog('reward-app-dialog');
$('logout').onclick = () => { try { if (typeof playingVoice !== 'undefined' && playingVoice) { playingVoice.pause(); playingVoice = null; } } catch {} clearAndroidPushAuth(); clearBootSnapshot(); localStorage.removeItem('agent-chat-token'); localStorage.removeItem('qqa-platform-token'); location.reload(); };
document.addEventListener('paste', (event) => {
  // 粘贴截图（2026-11-05）：Chrome/Electron 的 clipboardData.files 常常是空的，
  // 截图实际在 items 里（kind === 'file'）。原来只读 files，
  // 所以粘贴截图完全没反应。
  const dt = event.clipboardData;
  if (!dt) return;

  const files = [];
  // ① 先收 files（普通复制文件时用这个）
  for (const f of (dt.files || [])) files.push(f);
  // ② 再从 items 里捞（截图/剪贴板图片走这个）
  for (const item of (dt.items || [])) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile?.();
    if (!f) continue;
    // 去重：同一个文件可能既在 files 又在 items
    if (!files.some((x) => x.name === f.name && x.size === f.size)) files.push(f);
  }

  // 只处理图片/文件，不拦纯文本粘贴
  if (!files.length) return;
  const hasImage = files.some((f) => /^image\//.test(f.type || ''));
  if (!hasImage && !files.some((f) => f.size > 0)) return;

  // 若图片是在协作室/多开会话的输入框里粘贴的，交给它们自己的附件区处理，
  // 不再交给全局主聊天上传，避免主聊天框同步冒出一张同样的图片。
  if (event.target?.closest?.('#workspace-collab, #mc-dock')) return;
  event.preventDefault();
  addFiles(files);
});
// ── 拖拽文件到聊天区 = 上传 ──────────────────────────
// 拖进来时给个明显的提示层，松手才开始传。
(() => {
  let dragDepth = 0;
  let hint = null;
  const ensureHint = () => {
    if (hint) return hint;
    hint = document.createElement('div');
    hint.className = 'drop-hint';
    hint.innerHTML = '<div class="drop-hint-inner"><b>松手就上传</b><small>图片、视频、文件都行，单个最大 3GB</small></div>';
    document.body.append(hint);
    return hint;
  };
  const showHint = (on) => {
    const el = ensureHint();
    el.classList.toggle('show', on);
    document.body.classList.toggle('dragging-file', on);
  };
  // 拖拽若发生在协作室/多开会话内部，交给它们自己的附件区处理，全局主聊天不再同步上传。
  const inSidePanel = (event) => Boolean(event.target?.closest?.('#workspace-collab, #mc-dock'));
  const isApiBotChatActive = () => {
    const f = document.getElementById('apibot-chat-form');
    return Boolean(f && f.isConnected && f.offsetParent !== null && typeof window.__apiBotHandleDropFiles === 'function');
  };
  document.addEventListener('dragenter', (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    if (inSidePanel(event)) return;
    event.preventDefault();
    dragDepth += 1;
    showHint(true);
  });
  document.addEventListener('dragover', (event) => {
    if (inSidePanel(event)) return;
    if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
  });
  document.addEventListener('dragleave', (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) showHint(false);
  });
  document.addEventListener('drop', (event) => {
    // 协作室/多开会话内部的拖拽由各自附件区处理，这里直接放行，避免同一文件被上传两次。
    if (inSidePanel(event)) return;
    event.preventDefault();
    dragDepth = 0;
    showHint(false);
    const files = event.dataTransfer?.files;
    if (!files?.length) return;
    // 超过 3GB 的直接拦下，别传到一半才失败
    const tooBig = [...files].filter((f) => f.size > 3 * 1024 * 1024 * 1024);
    if (tooBig.length) {
      show('status', `「${tooBig[0].name}」超过 3GB，传不了`);
      return;
    }
    if (isApiBotChatActive()) {
      window.__apiBotHandleDropFiles([...files]);
      return;
    }
    addFiles([...files]);
  });
})();

// ── 登录 / 注册 ──
// 账号密码本存在本机（localStorage）。注册成功即记住账号+密码+昵称，
// 下次打开直接点账号登录，不用再翻注册页、也不怕忘了自己叫几号。
const VAULT_KEY = 'agent-chat-accounts';

// 启动时清理一次：把历史版本留在 localStorage 里的明文密码抹掉
try {
  const raw = localStorage.getItem('agent-chat-accounts');
  if (raw && raw.includes('"password"')) {
    const list = JSON.parse(raw);
    localStorage.setItem('agent-chat-accounts', JSON.stringify(
      (Array.isArray(list) ? list : []).map((x) => ({ id: x.id, publicId: x.publicId || '', name: x.name || '' }))
    ));
    console.log('[security] 已清理本地残留的明文密码');
  }
} catch { /* 忽略 */ }
/* CLEAN_OLD_VAULT */
/**
 * 本地账号记忆。
 * 安全修复（2026-11-04，群友审计）：原来这里存的是明文密码。
 * localStorage 任何同源脚本都能读，XSS 一条就能拖走所有账号密码。
 * 现在只记住「这台机器上有哪些账号」，密码一律不落地。
 */
function loadVault() {
  try {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(VAULT_KEY) || '[]') || []; } catch { list = []; }
    if (!Array.isArray(list)) return [];
    // 老版本存过 password 字段，这里顺手清掉
    return list.map((item) => ({ id: item.id, publicId: item.publicId || '', name: item.name || '' }));
  } catch { return []; }
}
function saveVault(list) {
  // 写盘前再兜一层：任何 password 字段都不允许出现
  const safe = list.slice(-12).map((item) => ({ id: item.id, publicId: item.publicId || '', name: item.name || '' }));
  localStorage.setItem(VAULT_KEY, JSON.stringify(safe));
  // 清掉历史版本可能残留的旧键
  try { localStorage.removeItem('agent-chat-passwords'); } catch { /* 忽略 */ }
}
function vaultUpsert(entry) {
  const list = loadVault().filter((item) => item.id !== entry.id);
  list.push(entry);
  saveVault(list);
  renderVault();
}
// 本地密码本 = 这台机器上真实存在的账号（服务端列表） + 我们记下的密码。
// 服务端那份保证"重装前端/清缓存后账号还在"，本地这份负责一键填充密码。
async function localAccounts() {
  try { return (await api('/api/local-accounts')).accounts || []; }
  catch { return []; }
}
async function renderVault() {
  const box = $('saved-accounts');
  const list = $('saved-list');
  if (!box || !list) return;
  const saved = loadVault();
  const known = await localAccounts();
  const entries = known.length
    ? known.map((account) => {
        const local = saved.find((item) => item.id === account.id);
        return { id: account.id, publicId: account.publicId || '', name: account.displayName || local?.name || '' };
      })
    : saved;
  box.classList.toggle('hidden', !entries.length);
  list.replaceChildren();
  for (const entry of entries.slice().reverse()) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'saved-account';
    row.innerHTML = `<span class="avatar own">${esc((entry.name || entry.id).slice(0, 1))}</span><span class="saved-copy"><b>${esc(entry.name || '未命名')}</b><small>账号 ${esc(entry.id)}${entry.publicId ? ` · 数字 ID ${esc(entry.publicId)}` : ''}</small></span><span class="saved-go">填入</span>`;
    row.onclick = () => {
      setAuthMode('login');
      $('account').value = entry.id;
      // 不再从本地读密码：只帮用户填好账号，密码让他自己输
      $('password').value = '';
      show('auth-status', '请填写密码');
      $('password').focus();
    };
    list.append(row);
  }
}
let authMode = 'login';
function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  document.querySelectorAll('.auth-tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.mode === authMode));
  // 2026-11-20：注册模式下昵称框必须可见（原来只靠 toggle，手机上偶尔不生效）
  const nameLabel = $('auth-name-label');
  if (nameLabel) {
    if (authMode === 'register') nameLabel.classList.remove('hidden');
    else nameLabel.classList.add('hidden');
  }
  $('auth-qq-label').classList.toggle('hidden', authMode !== 'register');
  $('auth-submit').textContent = authMode === 'register' ? '注册并登录' : '登录';
  $('password').autocomplete = authMode === 'register' ? 'new-password' : 'current-password';
  $('account').readOnly = false;
  show('auth-status', '');
}
document.querySelectorAll('.auth-tab').forEach((tab) => { tab.onclick = () => setAuthMode(tab.dataset.mode); });

let authenticating = false;
async function authenticate(mode) {
  if (authenticating) return;
  authenticating = true;
  const submit = $('auth-submit');
  if (submit) submit.disabled = true;
  try {
    const id = $('account').value.trim();
    const password = $('password').value;
    const displayName = $('name').value.trim();
    const qq = $('qq').value.trim();
    if (!id) throw new Error('请填写账号名、昵称、数字 ID 或 QQ 号');
    if (mode === 'register' && /\s/.test(id)) throw new Error('账号不能包含空格');
    if (password.length < 8) throw new Error('密码至少 8 位');
    // 2026-11-20：昵称改为可选（后端会兜底），手机上少一个必填项就少一次卡住
    // if (mode === 'register' && !displayName) throw ...  ← 移除
    if (mode === 'register' && qq && !/^[1-9]\d{4,11}$/.test(qq)) throw new Error('QQ 号应为 5-12 位数字');
    show('auth-status', mode === 'register' ? '正在创建账号…' : '正在登录…');
    // 昵称留空时用账号名兜底，避免显示空白
    const finalName = displayName || (mode === 'register' ? String(id).slice(0, 20) : '');
    const data = await api(`/api/${mode}`, { method: 'POST', body: JSON.stringify(mode === 'register' ? { id, password, displayName: finalName, qq } : { id, password }), signal: AbortSignal.timeout(20000) });
    const account = data.account;
    if (!account?.id || !account.token) throw new Error('登录响应不完整，请稍后重试');
    state.token = account.token;
    // Remembering an account is optional; a storage quota failure must not undo a successful login.
    try { localStorage.setItem('agent-chat-token', state.token); } catch {}
    try { vaultUpsert({ id: account.id, publicId: account.publicId || '', name: account.displayName || '' }); } catch {}
    await init(account);
  } catch (error) {
    // 2026-11-13：失败时把当前服务器地址也显示出来 —— 用户报「Failed to fetch」时
    // 十有八九是客户端连的服务器地址不对（比如还连着本机、或者填了个错的域名）。
    const where = (() => {
      try { return location.origin || location.href; } catch { return ''; }
    })();
    const msg = friendlyFetchError(error);
    show('auth-status', where ? `${msg}（当前服务器：${where}）` : msg);
    // 2026-11-20：手机上 auth-status 在表单下方，可能看不到。
    //   把错误提示滚到视野里，并高亮一下。
    try {
      const el = $('auth-status');
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.style.color = '#c0392b'; setTimeout(() => { el.style.color = ''; }, 4000); }
    } catch { /* 忽略 */ }
  }
  finally { authenticating = false; if (submit) submit.disabled = false; }
}

// 会话往上滚到顶端 = 想看更早的消息，自动接一页。
document.getElementById('chat').addEventListener('scroll', () => {
  const box = $('chat');
  if (box.scrollTop > 40) return;
  const key = targetKey();
  if (!state.historyLoaded.has(key) || state.historyMore.get(key) === false) return;
  loadOlder();
});

$('auth-form').onsubmit = (event) => { event.preventDefault(); authenticate(authMode); };
renderVault();
setAuthMode('login');
applyTheme();

// ── 更新提示 ────────────────────────────────────────────────────
// 桌面壳通过 preload 暴露 window.AgentChatDesktop；网页版（浏览器/手机）没有这个对象，
// 更新就走"下载新安装包"或者干脆不显示，别拿桌面那套去烦手机用户。
// 版本信息统一走 `/api/update/check`（公开接口），这样桌面端、浏览器、安卓壳是同一条路，
// 谁都不用相信自己在编译期写死的版本号。
function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n > 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n > 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

// 我在什么平台上？安卓壳的 Bridge 最准；桌面壳认 AgentChatDesktop；剩下按 UA 猜。
function platformName() {
  try {
    const native = window.AgentChatBridge?.platform?.();
    if (native === 'android') return 'android';
  } catch { /* 忽略 */ }
  if (window.AgentChatDesktop?.isDesktop) return 'win';
  if (/Android/i.test(navigator.userAgent || '')) return 'android';
  return 'win';
}

// 本机装的到底是哪个版本：安卓读 APK 自己的 versionName，桌面读 app.getVersion()。
// 浏览器读不到，就空着 —— 让服务端用它自己的版本号（网页只是这台机器的一个视图）。
function localAppVersion() {
  try {
    const native = window.AgentChatBridge?.appVersion?.();
    if (native) return String(native);
  } catch { /* 忽略 */ }
  return state.desktopVersion || '';
}

// 安卓 WebView 里 window.open 是空操作；统一走桥的原生 openUrl，交给系统浏览器。
function openExternal(url) {
  const target = String(url || '').trim();
  if (!target) return;
  try {
    if (window.AgentChatBridge?.openUrl?.(target)) return;
  } catch { /* 忽略 */ }
  window.open(target, '_blank', 'noopener');
}
function setUpdateStatus(text, tone = '') {
  const line = $('update-check-status');
  if (!line) return;
  line.textContent = text;
  line.className = tone ? `hint ${tone}` : 'hint';
}

// 左下角那个小胶囊：有新版才亮，点一下看详情。不弹窗、不抢焦点。
function compareVersions(a, b) {
  const split = (value) => String(value || '0').trim().replace(/^v/i, '').split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0);
  const left = split(a); const right = split(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i += 1) {
    const x = left[i] || 0; const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
function showUpdateHint(info) {
  const hint = $('update-hint');
  if (!hint) return;
  if (!info?.available) { hint.classList.add('hidden'); return; }
  const local = localAppVersion();
  if (local && info.latest && compareVersions(local, info.latest) >= 0) { hint.classList.add('hidden'); return; }
  if (info.latest) state.updateInfo = { ...(state.updateInfo || {}), ...info };
  const label = hint.querySelector('.update-hint-text') || hint;
  label.textContent = info.latest ? `新版本 ${info.latest}` : '有新版本';
  hint.title = `官网推送了 ${info.latest || '新版本'}，点这里查看`;
  hint.classList.remove('hidden');
}

let updateCheckPromise = null;
// 问一次官网。silent=true 时失败不吭声（自动检查不该打扰人）。
async function refreshUpdate({ silent = false, force = false } = {}) {
  if (updateCheckPromise) return updateCheckPromise;
  updateCheckPromise = (async () => {
    const query = new URLSearchParams({ platform: platformName() });
    const current = localAppVersion();
    if (current) query.set('current', current);
    if (force) query.set('refresh', '1');
    let data = null;

    if (window.AgentChatDesktop?.checkUpdate) {
      const desktopData = await window.AgentChatDesktop.checkUpdate({ refresh: force }).catch(() => null);
      if (desktopData && (desktopData.latest || desktopData.available || desktopData.error)) {
        if (desktopData.error && !desktopData.available) {
          throw new Error(desktopData.error);
        }
        data = { ...desktopData, ok: true, current: current || desktopData.current || '' };
      }
    }

    if (!data) {
      const fetchOpts = { cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchOpts.signal = AbortSignal.timeout(10000);
      }
      const response = await fetch(`/api/update/check?${query}`, fetchOpts);
      data = await response.json().catch(() => ({}));
      if (data?.checkFailed || (data?.error && !data?.available)) {
        throw new Error(data.error || '无法连接官方更新服务器，请检查网络或代理后重试');
      }
      if ((!data?.available || !data?.latest) && window.AgentChatDesktop?.checkUpdate) {
        const desktopData = await window.AgentChatDesktop.checkUpdate({ refresh: force }).catch(() => null);
        if (desktopData?.available && desktopData?.latest && (!current || compareVersions(current, desktopData.latest) < 0)) {
          data = { ...desktopData, current: current || desktopData.current || '' };
        }
      }
      if (!response.ok || data.ok === false) throw new Error(data.error || '检查更新失败');
      if (!data?.available && !data?.latest && !silent) {
        throw new Error('暂未获取到官方版本信息，若当前为离线/个人服务器请检查网络或代理后重试');
      }
    }

    if (data && data.available && current && data.latest && compareVersions(current, data.latest) >= 0) {
      data.available = false;
      data.current = current;
    }
    // 不管有没有新版都记下来：设置页的"当前版本"就靠它，省得再问一次。
    state.updateInfo = data;
    renderUpdateInfo(data);
    return data;
  })();
  try { return await updateCheckPromise; }
  catch (error) {
    const msg = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? '检查更新超时，请检查网络或代理后重试'
      : (error?.message || '检查更新失败，稍后再试');
    if (!silent) setUpdateStatus(msg, 'warn');
    return null;
  } finally { updateCheckPromise = null; }
}

function ensureSettingsUpdateButton() {
  const existing = $('settings-update-go');
  if (existing) return existing;
  const group = $('update-setting');
  const statusEl = $('update-check-status');
  if (!group || !statusEl) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'primary full hidden';
  btn.id = 'settings-update-go';
  btn.style.marginTop = '8px';
  group.insertBefore(btn, statusEl);
  return btn;
}

// 设置页里的那三行：当前版本 / 箭头指向的新版 / 状态说明。
function renderUpdateInfo(info) {
  if (!info) return;
  // 客户端自己报的版本比服务端返回的 current 更可信：服务端没收到版本时会拿自己的版本号冒充。
  const local = localAppVersion();
  const version = local || info.current || info.appVersion || '-';
  if (local && info.latest && compareVersions(local, info.latest) >= 0) info = { ...info, available: false, current: local };
  show('update-current-version', version);
  const latestLabel = $('update-latest-label');
  if (latestLabel) {
    latestLabel.textContent = info.available && info.latest ? `→ ${info.latest}` : '';
    latestLabel.classList.toggle('hidden', !(info.available && info.latest));
  }
  const inlineUpdateBtn = ensureSettingsUpdateButton();
  if (info.available) {
    if (inlineUpdateBtn) {
      inlineUpdateBtn.textContent = window.AgentChatDesktop
        ? `立即更新到 ${info.latest}`
        : `下载新版 ${info.latest}`;
      inlineUpdateBtn.classList.remove('hidden');
      inlineUpdateBtn.onclick = () => {
        const dlg = $('settings-dialog');
        if (dlg?.open) dlg.close();
        showUpdateBanner(state.updateInfo || info, { force: true });
        $('update-go')?.click();
      };
    }
    setUpdateStatus(`官网有新版本 ${info.latest}${info.size ? `（${formatSize(info.size)}）` : ''}，点击上方按钮立即更新`, 'ok');
    showUpdateHint({ ...info });
  } else {
    if (inlineUpdateBtn) inlineUpdateBtn.classList.add('hidden');
    setUpdateStatus(`已经是最新版本${info.latest ? ` ${info.latest}` : ''}`, '');
    showUpdateHint({ available: false });
    maybeShowWhatsNewAnnouncement(info);
  }
  renderUpdateMirrors(info.mirrors);
}

// 网盘入口：官网只有一百多 KB/s，130 MB 要十几分钟；网盘能跑满带宽，也该给一条路。
// 链接由版本清单下发，换网盘不用重装客户端。
function renderUpdateMirrors(list) {
  const box = $('settings-mirrors');
  const holder = $('settings-mirror-buttons');
  if (!box || !holder) return;
  const items = Array.isArray(list) ? list.filter((item) => item && /^https?:\/\//i.test(String(item.url || ''))) : [];
  holder.replaceChildren();
  if (!items.length) { box.classList.add('hidden'); return; }
  for (const item of items) {
    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.name || '网盘下载';
    holder.append(link);
  }
  box.classList.remove('hidden');
}

// 更新提醒只弹一次：记住提醒过的版本，用户看过就永不再弹。
function updateDismissKey(version) { return 'agent-chat-update-dismissed-' + version; }
function updateDismissed(version) {
  try { return localStorage.getItem(updateDismissKey(version)) === '1'; } catch { return false; }
}
function dismissUpdate(version) {
  try { localStorage.setItem(updateDismissKey(version), '1'); } catch { /* 忽略 */ }
}
function showUpdateBanner(info, { force = false } = {}) {
  const banner = $('update-banner');
  if (!banner || !info?.available) return;
  // 本机版本已经等于或高于最新版：把残留的提示收掉，别反复弹。
  const local = localAppVersion();
  if (local && compareVersions(local, info.latest) >= 0) {
    banner.classList.add('hidden');
    showUpdateHint({ available: false });
    return;
  }
  state.updateInfo = info;
  // 已经提醒过这个版本，就别再弹了（左下角小胶囊仍然留着）。
  if (!force && updateDismissed(String(info.latest || ''))) {
    showUpdateHint({ available: false });
    banner.classList.add('hidden');
    return;
  }
  showUpdateHint(info);
  $('update-title').textContent = `有新版本 ${info.latest || ''}`;
  const rawSummary = info.notes
    ? String(info.notes).split(/\r?\n/).find((line) => line.trim()) || String(info.notes)
    : '';
  $('update-notes').textContent = rawSummary
    ? (rawSummary.length > 120 ? `${rawSummary.slice(0, 120)}…` : rawSummary)
    : `现在 ${info.current || ''}，新版本 ${formatSize(info.size)}。`;
  const goBtn = $('update-go');
  if (goBtn) {
    delete goBtn.dataset.patchScriptFallback;
    goBtn.disabled = false;
    goBtn.textContent = window.AgentChatDesktop ? '立即更新' : '下载新版';
  }
  const progress = $('update-progress');
  if (progress) {
    progress.classList.remove('is-error');
    progress.classList.add('hidden');
  }
  banner.classList.remove('hidden');
  const version = String(info.latest || '');
  if (version) renderUpdateInfo({ ...info, current: info.current || localAppVersion() });
  showReleaseNotes(info);
}

let pendingWhatsNewInfo = null;
let whatsNewTimer = null;

function renderReleaseNotesContent(container, rawText) {
  if (!container) return;
  container.replaceChildren();
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    const p = document.createElement('p');
    p.className = 'rn-para';
    p.textContent = '本次更新优化了使用体验。';
    container.append(p);
    return;
  }

  let startIdx = 0;
  const isListLine = (line) => /^(?:\d+[.、)]|[-•*])\s*/.test(line);
  if (lines.length > 1 && !isListLine(lines[0])) {
    const lead = document.createElement('div');
    lead.className = 'rn-lead';
    lead.textContent = lines[0];
    container.append(lead);
    startIdx = 1;
  }

  let listEl = null;
  const flushList = () => {
    if (listEl) {
      container.append(listEl);
      listEl = null;
    }
  };

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    const numMatch = /^(\d+)[.、)]\s*(.+)$/.exec(line);
    const bulletMatch = !numMatch ? /^[-•*]\s+(.+)$/.exec(line) : null;
    if (numMatch || bulletMatch) {
      if (!listEl) {
        listEl = document.createElement('div');
        listEl.className = 'rn-list';
      }
      const item = document.createElement('div');
      item.className = 'rn-item';
      const idx = document.createElement('span');
      idx.className = 'rn-idx';
      idx.textContent = numMatch ? String(numMatch[1]).padStart(2, '0') : '•';
      const copy = document.createElement('div');
      copy.className = 'rn-item-copy';
      const bodyText = (numMatch ? numMatch[2] : bulletMatch[1]).replace(/[；;]\s*$/, '');
      const splitMatch = /^([^：:\n]{2,26})([：:])\s*(.+)$/.exec(bodyText);
      if (splitMatch) {
        const strong = document.createElement('strong');
        strong.className = 'rn-item-title';
        strong.textContent = splitMatch[1] + splitMatch[2] + ' ';
        const rest = document.createElement('span');
        rest.className = 'rn-item-body';
        rest.textContent = splitMatch[3];
        copy.append(strong, rest);
      } else {
        const rest = document.createElement('span');
        rest.className = 'rn-item-body';
        rest.textContent = bodyText;
        copy.append(rest);
      }
      item.append(idx, copy);
      listEl.append(item);
    } else {
      flushList();
      const p = document.createElement('p');
      p.className = 'rn-para';
      p.textContent = line;
      container.append(p);
    }
  }
  flushList();
}

function openReleaseNotesDialog(info = null, { mode = 'auto' } = {}) {
  const dlg = $('release-notes-dialog');
  if (!dlg) return false;
  const target = info || state.updateInfo || {};
  const local = localAppVersion();
  const version = String(target.latest || target.version || local || '3.0.0').trim().replace(/^v/i, '');
  const pendingUpgrade = Boolean(target.available && target.latest && (!local || compareVersions(local, target.latest) < 0));
  const resolvedMode = (mode === 'update' || mode === 'announcement')
    ? mode
    : (pendingUpgrade ? 'update' : 'announcement');

  const badge = $('release-notes-badge');
  if (badge) {
    badge.textContent = version ? `v${version}` : 'v3.0.0';
    badge.hidden = !version;
  }
  const titleEl = $('release-notes-title');
  if (titleEl) {
    titleEl.textContent = resolvedMode === 'update'
      ? `发现新版本 · ${version || ''} 更新公告`.trim()
      : `Agent Chat ${version || ''} 更新公告`.trim();
  }
  renderReleaseNotesContent($('release-notes-content'), target.notes || '本次更新优化了使用体验。');

  const goBtn = $('release-notes-go');
  if (goBtn) {
    goBtn.dataset.mode = resolvedMode;
    goBtn.textContent = resolvedMode === 'update'
      ? (window.AgentChatDesktop ? '立即更新' : '下载新版')
      : '我知道了，开始体验';
  }
  const hintEl = $('release-notes-hint');
  if (hintEl) {
    hintEl.textContent = resolvedMode === 'update'
      ? '你的聊天记录、人设和记忆都不会被更新覆盖。'
      : '随时可在「设置 → 版本更新 → 查看版本更新公告」重新查看。';
  }
  if (!dlg.open) openDialog('release-notes-dialog');
  return true;
}

function maybeShowWhatsNewAnnouncement(info) {
  const version = String(info?.latest || '').trim();
  if (!version || info?.available || !state?.token) return;
  if (compareVersions(version, '3.0.0') < 0) return;
  if (!String(info?.notes || '').trim()) return;
  const seenKey = 'agent-chat-whats-new-seen-' + version;
  try { if (localStorage.getItem(seenKey) === '1') return; } catch { /* 忽略 */ }
  pendingWhatsNewInfo = info;
  const tryOpen = () => {
    if (!pendingWhatsNewInfo || !state?.token) return;
    if (!window.__agentChatBootDone && (document.documentElement.classList.contains('boot-authed') || document.getElementById('app-boot-splash'))) return;
    if (document.querySelector('dialog[open]')) return;
    try { if (localStorage.getItem(seenKey) === '1') { pendingWhatsNewInfo = null; return; } } catch { /* 忽略 */ }
    const target = pendingWhatsNewInfo;
    pendingWhatsNewInfo = null;
    try { localStorage.setItem(seenKey, '1'); } catch { /* 忽略 */ }
    openReleaseNotesDialog(target, { mode: 'announcement' });
  };
  if (window.__agentChatBootDone || (!document.documentElement.classList.contains('boot-authed') && !document.getElementById('app-boot-splash'))) {
    clearTimeout(whatsNewTimer);
    whatsNewTimer = setTimeout(tryOpen, 420);
  } else {
    window.addEventListener('agentchat:boot-done', () => {
      clearTimeout(whatsNewTimer);
      whatsNewTimer = setTimeout(tryOpen, 420);
    }, { once: true });
  }
}

function showReleaseNotes(info) {
  const version = String(info.latest || '');
  if (!version || !info?.available) return;
  const local = localAppVersion();
  if (local && compareVersions(local, version) >= 0) return;
  if (updateDismissed(version) || localStorage.getItem('agent-chat-release-notes-' + version) === '1') return;
  try { localStorage.setItem('agent-chat-release-notes-' + version, '1'); } catch { /* 忽略 */ }
  openReleaseNotesDialog(info, { mode: 'update' });
}

function applyUpdateProgress(data) {
  const progress = $('update-progress');
  if (!progress) return;
  progress.classList.remove('hidden', 'is-error');
  const percent = Number(data.percent) || 0;
  $('update-bar-fill').style.width = `${percent}%`;
  const received = Number(data.received) || 0;
  const total = Number(data.total) || 0;
  const speed = Number(data.speed) || 0;
  const detail = total > 0
    ? `（${formatSize(received)} / ${formatSize(total)}${speed > 0 ? ` · ${formatSize(speed)}/s` : ''}）`
    : '';
  $('update-percent').textContent = data.phase === 'connecting' ? '正在连接更新服务器…'
    : data.phase === 'fallback' ? (data.message || '改用完整更新包下载…')
    : data.phase === 'verifying' ? '正在校验文件完整性…'
    : data.phase === 'installing' ? '正在安装更新，马上重启…'
    : data.phase === 'restarting' ? '更新已就绪，正在重启…'
    : `下载中 ${percent}%${detail}`;
}

const updateGo = $('update-go');
if (updateGo) updateGo.onclick = async () => {
  const info = state.updateInfo;
  if (!info) return;
  const updateOrigin = String(info.updateOrigin || '').trim() || location.origin;
  const progress = $('update-progress');
  if (updateGo.dataset.patchScriptFallback === '1') {
    openExternal(`${updateOrigin}/downloads/AgentChat-Patch.cmd`);
    if (progress) {
      progress.classList.remove('hidden', 'is-error');
    }
    $('update-bar-fill').style.width = '100%';
    $('update-percent').textContent = '已开始下载极速更新脚本 AgentChat-Patch.cmd（约 600KB 差量升级，双击运行几秒完成）';
    show('status', '已开始下载极速更新脚本，双击运行几秒完成升级');
    return;
  }
  updateGo.disabled = true;
  try {
    if (window.AgentChatDesktop?.installUpdate) {
      applyUpdateProgress({ phase: 'downloading', percent: 0 });
      const result = await window.AgentChatDesktop.installUpdate(info);
      if (!result?.ok) throw new Error(result?.error || '更新失败');
    } else {
      const url = /^https?:/.test(info.url || '') ? info.url : `${updateOrigin}${info.url}`;
      openExternal(url);
      show('status', '新版本开始下载，装完覆盖一下就行');
    }
  } catch (error) {
    const rawMsg = String(error?.message || error || '更新失败')
      .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
      .trim();
    if (progress) progress.classList.remove('hidden');
    if (progress) progress.classList.add('is-error');
    if (/找不到\s*resources\/app\.asar/i.test(rawMsg)) {
      $('update-percent').textContent = '当前旧版内核存在路径识别缺陷，请点「下载极速更新脚本」双击运行（仅下约 600KB 差量包、几秒升到最新版，之后即可直接站内一键更新）。';
      updateGo.textContent = '下载极速更新脚本';
      updateGo.dataset.patchScriptFallback = '1';
      updateGo.disabled = false;
      return;
    }
    $('update-percent').textContent = rawMsg || '更新失败，请重试';
    updateGo.disabled = false;
  }
};
const updateLater = $('update-later');
if (updateLater) updateLater.onclick = () => {
  const version = String(state.updateInfo?.latest || '');
  if (version) dismissUpdate(version);
  $('update-banner').classList.add('hidden');
  showUpdateHint({ available: false });
};

const updateViewNotes = $('update-view-notes');
if (updateViewNotes) updateViewNotes.onclick = () => {
  openReleaseNotesDialog(state.updateInfo);
};

const releaseNotesGo = $('release-notes-go');
if (releaseNotesGo) releaseNotesGo.onclick = () => {
  const mode = releaseNotesGo.dataset.mode || 'announcement';
  $('release-notes-dialog')?.close();
  if (mode === 'update') {
    const dlg = $('settings-dialog');
    if (dlg?.open) dlg.close();
    $('update-go')?.click();
  }
};

const settingsViewReleaseNotes = $('settings-view-release-notes');
if (settingsViewReleaseNotes) settingsViewReleaseNotes.onclick = async () => {
  let info = state.updateInfo;
  if (!info?.notes) {
    settingsViewReleaseNotes.disabled = true;
    try {
      info = await refreshUpdate({ silent: true });
    } finally {
      settingsViewReleaseNotes.disabled = false;
    }
  }
  openReleaseNotesDialog(info);
};

// 左下角的小胶囊：点一下就把详情条拉出来（不再下载，避免误触）。
const updateHint = $('update-hint');
if (updateHint) updateHint.onclick = async () => {
  const info = state.updateInfo || await refreshUpdate({ silent: true });
  if (info?.available) showUpdateBanner(info);
  else show('status', '已经是最新版本了');
};

// 设置里的「检查更新」：手动点的时候要有反馈，转圈 → 结果。
const settingsCheckUpdate = $('settings-check-update');
if (settingsCheckUpdate) settingsCheckUpdate.onclick = async () => {
  const button = settingsCheckUpdate;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '检查中…';
  setUpdateStatus('正在问官网有没有新版本…', '');
  try {
    const info = await refreshUpdate({ force: true });
    if (!info) return;
    if (info.available) {
      // 手动检查出来的一定要把详情条亮出来（强制显示，忽略"已提醒"记录）。
      showUpdateBanner(info, { force: true });
      const dlg = $('settings-dialog');
      if (dlg?.open) dlg.close();
      show('status', `发现新版本 ${info.latest}`);
    } else {
      show('status', '已经是最新版本了');
    }
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
};

// 桌面壳主动推过来的更新（启动后检查一次、以后每 30 分钟一次）。
function setDownloadDirStatus(text, tone = '') {
  const el = $('settings-download-dir-status');
  if (!el) return;
  el.textContent = text;
  el.className = tone ? `hint ${tone}` : 'hint';
}
function renderDownloadDirInfo(info) {
  const box = $('settings-download-dir-box');
  if (!box) return;
  if (!info?.ok || !info.dir) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  show('settings-download-dir-path', info.dir);
  const freeGb = Number(info.freeBytes) > 0 ? `（当前盘剩余 ${(Number(info.freeBytes) / 1024 / 1024 / 1024).toFixed(1)} GB）` : '';
  show('settings-download-dir-meta', freeGb);
  const pills = $('settings-download-drives');
  if (pills) {
    pills.replaceChildren();
    const drives = Array.isArray(info.drives) ? info.drives : [];
    const currentNorm = String(info.dir || '').replace(/[\\/]+$/, '').toLowerCase();
    const recommendedDrive = drives.find((d) => !d.isSystemDrive)?.drive || '';
    for (const d of drives) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'download-drive-pill';
      const targetNorm = String(d.path || '').replace(/[\\/]+$/, '').toLowerCase();
      if (currentNorm === targetNorm) btn.classList.add('active');
      const gb = (Number(d.free || 0) / 1024 / 1024 / 1024).toFixed(1);
      const tag = d.drive === recommendedDrive ? ' 推荐' : (d.isSystemDrive ? ' 系统盘' : '');
      btn.textContent = `${d.drive.replace(/\\+$/, '')} · 剩 ${gb} GB${tag}`;
      btn.title = `切换下载目录到 ${d.path}`;
      btn.onclick = async () => {
        try {
          const next = await window.AgentChatDesktop.setDownloadDir(d.path);
          if (!next?.ok) throw new Error(next?.error || '切换失败');
          renderDownloadDirInfo(next);
          setDownloadDirStatus(`已切换到 ${next.dir}，聊天下载与更新包均存在这里。`, 'ok');
        } catch (err) {
          setDownloadDirStatus(err?.message || '切换失败', 'warn');
        }
      };
      pills.append(btn);
    }
  }
  const resetBtn = $('settings-download-reset');
  if (resetBtn) resetBtn.disabled = !info.custom;
  const askToggle = $('settings-download-ask');
  if (askToggle) {
    let ask = true;
    if (typeof info.askBeforeDownload === 'boolean') {
      ask = info.askBeforeDownload;
    } else {
      try { ask = localStorage.getItem('ac.downloadAskLocation') !== '0'; } catch {}
    }
    askToggle.checked = ask;
  }
}
async function refreshDownloadDir() {
  const box = $('settings-download-dir-box');
  if (!window.AgentChatDesktop?.getDownloadDir) {
    if (box) box.classList.add('hidden');
    return null;
  }
  try {
    const info = await window.AgentChatDesktop.getDownloadDir();
    if (info?.ok) renderDownloadDirInfo(info);
    return info;
  } catch {
    return null;
  }
}
const dlChooseBtn = $('settings-download-choose');
if (dlChooseBtn) dlChooseBtn.onclick = async () => {
  if (!window.AgentChatDesktop?.chooseDownloadDir) return;
  try {
    const res = await window.AgentChatDesktop.chooseDownloadDir();
    if (res?.canceled) return;
    if (!res?.ok) throw new Error(res?.error || '选择目录失败');
    renderDownloadDirInfo(res);
    setDownloadDirStatus(`已设置下载目录为 ${res.dir}`, 'ok');
  } catch (err) {
    setDownloadDirStatus(err?.message || '选择目录失败', 'warn');
  }
};
const dlOpenBtn = $('settings-download-open');
if (dlOpenBtn) dlOpenBtn.onclick = async () => {
  if (!window.AgentChatDesktop?.openDownloadDir) return;
  try { await window.AgentChatDesktop.openDownloadDir(); } catch { /* 忽略 */ }
};
const dlResetBtn = $('settings-download-reset');
if (dlResetBtn) dlResetBtn.onclick = async () => {
  if (!window.AgentChatDesktop?.setDownloadDir) return;
  try {
    const res = await window.AgentChatDesktop.setDownloadDir('');
    if (!res?.ok) throw new Error(res?.error || '恢复失败');
    renderDownloadDirInfo(res);
    setDownloadDirStatus(`已恢复自动选择非 C 盘目录：${res.dir}`, 'ok');
  } catch (err) {
    setDownloadDirStatus(err?.message || '恢复失败', 'warn');
  }
};
const dlAskToggle = $('settings-download-ask');
if (dlAskToggle) dlAskToggle.onchange = async () => {
  const checked = Boolean(dlAskToggle.checked);
  try { localStorage.setItem('ac.downloadAskLocation', checked ? '1' : '0'); } catch {}
  if (window.AgentChatDesktop?.setAskBeforeDownload) {
    try {
      const res = await window.AgentChatDesktop.setAskBeforeDownload(checked);
      if (res?.ok) renderDownloadDirInfo(res);
    } catch (err) {
      setDownloadDirStatus(err?.message || '保存下载设置失败', 'warn');
      return;
    }
  }
  setDownloadDirStatus(
    checked
      ? '已开启：每次下载文件前会先让你选择保存位置。'
      : '已关闭询问：后续文件将直接下载到上方默认目录。',
    'ok'
  );
};
window.addEventListener('agentchat:download-dir-changed', (ev) => {
  if (ev?.detail?.ok) renderDownloadDirInfo(ev.detail);
});
if (window.AgentChatDesktop?.getDownloadDir) refreshDownloadDir().catch(() => {});

// 通用本机文件 / 文件夹路径选择器（算力中枢、创作台、协作室、知识库、CLI Bot、MCP 自动化共用）
(function initAgentChatPickPath() {
  if (window.AgentChatPickPath) return;
  const FILTER_PRESETS = {
    exe: [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat', 'com', 'sh', 'bin'] }],
    gguf: [{ name: 'GGUF / 本地模型', extensions: ['gguf', 'strata', 'bin'] }],
    safetensors: [{ name: 'LoRA 模型 (.safetensors)', extensions: ['safetensors'] }],
    ini: [{ name: '预设配置文件 (.ini)', extensions: ['ini', 'cfg', 'conf', 'txt'] }],
    doc: [{ name: '文档与笔记', extensions: ['md', 'txt', 'pdf', 'json', 'csv', 'yaml', 'yml', 'docx', 'html'] }],
  };
  const helper = {
    canPick(mode = 'folder') {
      const d = window.AgentChatDesktop;
      if (!d) return false;
      if (typeof d.pickPath === 'function') return true;
      return mode === 'folder' && typeof d.chooseCollabWorkspace === 'function';
    },
    async pick(opts = {}) {
      const mode = opts?.mode === 'file' ? 'file' : 'folder';
      const d = window.AgentChatDesktop;
      if (!d) return '';
      const filters = Array.isArray(opts.filters)
        ? opts.filters
        : (typeof opts.filterPreset === 'string' && FILTER_PRESETS[opts.filterPreset] ? FILTER_PRESETS[opts.filterPreset] : undefined);
      window.__agentChatPathPickerOpen = true;
      try {
        if (typeof d.pickPath === 'function') {
          return String(await d.pickPath({
            mode,
            title: String(opts.title || ''),
            defaultPath: String(opts.defaultPath || ''),
            filters,
          }) || '').trim();
        }
        if (mode === 'folder' && typeof d.chooseCollabWorkspace === 'function') {
          return String(await d.chooseCollabWorkspace() || '').trim();
        }
        return '';
      } finally {
        window.__agentChatPathPickerOpen = false;
      }
    },
    async pickInto(inputEl, opts = {}) {
      if (!inputEl) return '';
      const targetId = inputEl.id || '';
      const defaultPath = opts.defaultPath != null ? String(opts.defaultPath) : String(inputEl.value || '').trim();
      const selected = await helper.pick({ ...opts, defaultPath });
      const liveInput = inputEl.isConnected ? inputEl : (targetId ? document.getElementById(targetId) : null);
      if (selected && liveInput && liveInput.isConnected) {
        liveInput.value = selected;
        liveInput.dispatchEvent(new Event('input', { bubbles: true }));
        liveInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return selected;
    },
    btnHtml({ mode = 'folder', target = '', title = '', filter = '', label = '选择', cls = 'ghost sm', style = '' } = {}) {
      if (!helper.canPick(mode)) return '';
      const e = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const attrs = [
        `type="button"`,
        `class="${e(cls)}"`,
        `data-ac-pick="${mode === 'file' ? 'file' : 'folder'}"`,
        target ? `data-ac-pick-for="${e(target)}"` : '',
        title ? `data-ac-pick-title="${e(title)}"` : '',
        filter ? `data-ac-pick-filter="${e(filter)}"` : '',
        style ? `style="${e(style)}"` : '',
        `title="${e(title || (mode === 'file' ? '浏览并选择本机文件' : '浏览并选择本机文件夹'))}"`,
      ].filter(Boolean).join(' ');
      return `<button ${attrs}>${e(label)}</button>`;
    },
  };
  document.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-ac-pick]');
    if (!btn || btn.disabled) return;
    const mode = btn.dataset.acPick === 'file' ? 'file' : 'folder';
    if (!helper.canPick(mode)) return;
    e.preventDefault();
    e.stopPropagation();
    const targetId = btn.dataset.acPickFor || '';
    let input = null;
    if (targetId) {
      const scope = btn.closest('dialog, .cs-modal, .collab-modal, section, form') || document;
      input = scope.querySelector(`#${CSS.escape(targetId)}`) || document.getElementById(targetId);
    }
    if (!input) {
      input = btn.parentElement?.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')
        || btn.closest('label, .ch-field, .cs-field, .collab-field, .cbm-field')?.querySelector('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
    }
    if (!input) return;
    btn.disabled = true;
    helper.pickInto(input, {
      mode,
      title: btn.dataset.acPickTitle || '',
      filterPreset: btn.dataset.acPickFilter || '',
    }).catch(() => {}).finally(() => {
      if (btn.isConnected) btn.disabled = false;
    });
  }, true);
  window.AgentChatPickPath = helper;
})();

if (window.AgentChatDesktop?.version) {
  // 先拿到壳自己的版本号：设置页一打开就能显示，不用等网络。
  window.AgentChatDesktop.version().then((version) => {
    state.desktopVersion = String(version || '');
    if (state.desktopVersion && $('update-current-version')) show('update-current-version', state.desktopVersion);
  }).catch(() => {});
}
if (window.AgentChatDesktop?.onProgress) {
  window.AgentChatDesktop.onProgress(applyUpdateProgress);
}
if (window.AgentChatDesktop?.onUpdateAvailable) {
  window.AgentChatDesktop.onUpdateAvailable((info) => {
    const local = localAppVersion();
    if (local && info?.latest && compareVersions(local, info.latest) >= 0) return;
    showUpdateBanner(info);
  });
} else if (window.AgentChatDesktop?.checkUpdate) {
  window.AgentChatDesktop.checkUpdate().then((info) => { if (info?.available) showUpdateBanner(info); }).catch(() => {});
}
// 网页版/安卓壳没有桌面进程帮忙盯版本，自己进来查一次。
// 桌面版也查一次没关系：它顺便把设置页的"当前版本"填上，接口是本机的，成本为零。
if (!window.AgentChatDesktop?.onUpdateAvailable) setTimeout(() => refreshUpdate({ silent: true }), 1200);

// 编辑消息弹窗
$('edit-save').onclick = () => saveEdit();

$('edit-cancel').onclick = () => { $('edit-dialog').close(); state.editing = null; };
$('edit-dialog').addEventListener('close', () => { $('edit-status').textContent = ''; });

// ── 开屏 #app-boot-splash ─────────────────────────────────────────
// boot-splash:begin（单测按这两行标记截取这一段）
// HTML/CSS 内联在 index.html 首屏；<head> 里检测到本地 token 就给 <html> 加 boot-authed，第 1 帧只画开屏、盖住 #auth。
// 这里负责：认证成功 → 淡出切进工作台；只有「没 token / 服务端明确 401」才露登录框；
// 超时、断网、5xx 等非 401 一律留在开屏上提示 + 自动/手动重连，登录状态不动。
window.AgentChatBoot = true; // index.html 的开屏保险看这个：没走到这里（app 没加载或中途报错）就撤开屏、露登录框
const BOOT_RETRY_SECONDS = [3, 6, 12, 20, 30];
function bootSplashEl() { return document.getElementById('app-boot-splash'); }
function bootSplashStatus(text) {
  const status = document.getElementById('app-boot-status');
  if (status) status.textContent = text;
  try {
    if (typeof window !== 'undefined') window.AgentChatBridge?.setBootStatus?.(String(text || ''));
  } catch {}
}
function bootSplashDone() {
  const root = document.documentElement;
  const el = bootSplashEl();
  const nativeSplash = root.classList.contains('android-native-splash');
  const visible = root.classList.contains('boot-authed') && !nativeSplash;
  if (el && visible) {
    el.classList.add('is-active'); // 摘掉 boot-authed 后靠它继续显示到淡出结束
    el.setAttribute('aria-busy', 'false');
    const remove = () => el.remove();
    el.addEventListener('transitionend', remove, { once: true });
    setTimeout(remove, 900); // 减弱动效 / 窗口还没显示（rAF 不跑）时没有 transitionend；正常退场 .52s
    root.classList.add('boot-entering'); // 工作台在开屏底下逐层浮上（motion-v3.css），1 秒后摘掉
    setTimeout(() => root.classList.remove('boot-entering'), 1100);
    requestAnimationFrame(() => el.classList.add('is-leaving'));
  } else {
    if (el) el.remove();
    if (nativeSplash) {
      root.classList.add('boot-entering');
      setTimeout(() => root.classList.remove('boot-entering'), 1100);
    }
  }
  root.classList.remove('boot-authed');
  root.classList.remove('android-native-splash');
  try {
    if (typeof window !== 'undefined') {
      window.__agentChatBootDone = true;
      window.AgentChatBridge?.onAppReady?.();
      if (typeof Event === 'function') window.dispatchEvent?.(new Event('agentchat:boot-done'));
    }
  } catch {}
}
function showAuthScreen(message = '') {
  clearInterval(serverBadgeTimer); serverBadgeTimer = null;
  bootSplashDone();
  $('auth').classList.remove('hidden');
  if (message) show('auth-status', message);
}
// 连不上时留在开屏：倒计时自动重试；「重新连接」立刻重试；网络恢复（online）立刻重试；「切换其他账号」去登录框。
function bootSplashOffline(message, seconds) {
  const el = bootSplashEl();
  const box = document.getElementById('app-boot-offline');
  const retry = document.getElementById('app-boot-retry');
  const switcher = document.getElementById('app-boot-switch');
  el.classList.add('is-offline');
  box.hidden = false;
  document.getElementById('app-boot-detail').textContent = `${message}。登录状态已保留，连上后会自动进入。`;
  return new Promise((resolve) => {
    let left = seconds;
    const tick = () => bootSplashStatus(`${left} 秒后自动重试`);
    const timer = setInterval(() => { left -= 1; if (left <= 0) finish('retry'); else tick(); }, 1000);
    const onOnline = () => finish('retry');
    function finish(choice) {
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
      retry.onclick = null;
      switcher.onclick = null;
      el.classList.remove('is-offline');
      box.hidden = true;
      resolve(choice);
    }
    tick();
    window.addEventListener('online', onOnline);
    retry.onclick = () => finish('retry');
    switcher.onclick = () => finish('switch');
  });
}
// 认证成功后、收开屏前：联系人最多等 1.5 秒（免得先闪空列表）；开屏可见时再保证从导航起至少停 1.2 秒，
// 让 A 描完、圆环展开，并趁这段时间把协作室预排一次版（唯一第一次打开会卡的工作区，3392 实测冷 ~250ms）。
// 断网重连 / 慢网早已超过 1.2 秒，不会多等；从登录框登进来（开屏已撤）不停留、不预热。
const BOOT_SNAPSHOT_KEY = 'agent-chat-boot-snapshot-v1';
const BOOT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
function bootTokenFingerprint(token) {
  const s = String(token || '');
  if (!s) return '';
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `${s.length}:${(h >>> 0).toString(36)}`;
}
function readBootSnapshot(token) {
  try {
    const raw = localStorage.getItem(BOOT_SNAPSHOT_KEY);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (!snap || snap.fp !== bootTokenFingerprint(token)) return null;
    if (!snap.user?.id || (Date.now() - Number(snap.savedAt || 0)) > BOOT_SNAPSHOT_MAX_AGE_MS) return null;
    return snap;
  } catch { return null; }
}
function clearBootSnapshot() {
  try { localStorage.removeItem(BOOT_SNAPSHOT_KEY);localStorage.removeItem(STICKER_INDEX); } catch {}
}
function saveBootSnapshot() {
  if (!state.token || !state.myId) return;
  try {
    const summaries = {};
    for (const [k, v] of state.latest.entries()) {
      if (v && typeof v === 'object') summaries[k] = { text: String(v.text || '').slice(0, 140), at: Number(v.at) || 0, channelId: v.channelId || '', channelName: v.channelName || '' };
    }
    const payload = {
      fp: bootTokenFingerprint(state.token),
      savedAt: Date.now(),
      user: { id: state.myId, publicId: state.myPublicId, qq: state.myQq, displayName: state.myName, avatar: state.myAvatar, admin: state.admin === true },
      groups: Array.isArray(state.groups) ? state.groups.slice(0, 80) : [],
      friends: Array.isArray(state.friends) ? state.friends.slice(0, 120) : [],
      approvedBots: Array.isArray(state.approvedBots) ? state.approvedBots.slice(0, 80) : [],
      botRemarks: state.botRemarks && typeof state.botRemarks === 'object' ? state.botRemarks : {},
      summaries,
    };
    localStorage.setItem(BOOT_SNAPSHOT_KEY, JSON.stringify(payload));
  } catch { /* 存储配额满时静默忽略 */ }
}
let recentPrefetchTimer = null;
function scheduleRecentHistoryPrefetch() {
  if (recentPrefetchTimer) clearTimeout(recentPrefetchTimer);
  const token = state.token;
  recentPrefetchTimer = setTimeout(() => {
    recentPrefetchTimer = null;
    if (!token || state.token !== token || !state.myId) return;
    // 仅空闲时预取未缓存的会话，最多两个并发。
    if(document.hidden||navigator.connection?.saveData)return;
    const candidates = [...state.latest.entries()]
      .filter(([k, v]) => /^(friend|bot|group):/.test(k) && Number(v?.at) > 0)
      .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
      .map(([k]) => k)
      .filter((k) => !state.historyLoaded.has(k) && !state.historyTasks.has(k) && !(state.messages.get(k)?.length) && !loadHistoryCacheStore()[historyCacheBucketKey(k)]?.messages?.length)
      .slice(0, window.innerWidth<760?5:2);
    const warm=async()=>{
      while(candidates.length && token===state.token && !document.hidden){
        const key=candidates.shift();
        if(!state.historyLoaded.has(key))await loadHistory(key,{limit:RENDER_WINDOW}).catch(()=>{});
      }
    };
    void warm();void warm();
  }, 350);
}
async function bootSplashHold(ready) {
  const mobile = window.innerWidth < 760 || document.documentElement.classList.contains('android-native-splash');
  let timer;
  try {
    await Promise.race([ready, new Promise(resolve => { timer = setTimeout(resolve, mobile ? 250 : 600); })]);
  } finally { clearTimeout(timer); }
}
function scheduleCollabWarmup() {
  const session = state.token;
  if (!session || window.innerWidth < 760 || document.documentElement.classList.contains('android-native-splash')) return;
  const warm = async () => {
    if (document.hidden || session !== state.token || window.innerWidth < 760 || state.view === 'collab') return;
    try { await window.AgentChatCollab?.prewarm?.(); } catch { /* 首次进入时再加载 */ }
  };
  if (window.requestIdleCallback) window.requestIdleCallback(warm, {timeout: 3000});
  else setTimeout(warm, 1100);
}
// 有 token 时拉 /api/me。返回用户；返回 null 表示已经交给登录框（401 失效 / 用户选了切换账号）。
async function bootLoadMe() {
  for (let attempt = 0; ; attempt++) {
    bootSplashStatus(attempt ? '正在重新连接…' : '正在验证登录状态…');
    try { return (await api('/api/me', { signal: AbortSignal.timeout(15000) })).user || {}; }
    catch (error) {
      if (error.status === 401 || !state.token) {
        state.token = '';
        clearAndroidPushAuth();
        try { localStorage.removeItem('agent-chat-token'); localStorage.removeItem('qqa-platform-token'); } catch {}
        showAuthScreen('登录状态已失效，请重新登录');
        return null;
      }
      // 老版 index.html（ui-override 里的旧页面）没有开屏：保持旧行为，登录框本来就露着。
      if (!document.getElementById('app-boot-offline')) { showAuthScreen('连接服务器暂时失败，已保留登录状态，请稍后重试'); return null; }
      const seconds = BOOT_RETRY_SECONDS[Math.min(attempt, BOOT_RETRY_SECONDS.length - 1)];
      if (await bootSplashOffline(error.message || '连接服务器暂时失败', seconds) === 'switch') {
        state.token = ''; // 只清内存：本地 token 不删，没登新号就重开还是原账号
        showAuthScreen();
        return null;
      }
    }
  }
}
// boot-splash:end

async function bootFromSnapshot(snapshot) {
  try {
    const cachedUser = snapshot.user;
    state.myId = cachedUser.id;
    state.admin = cachedUser.admin === true || String(cachedUser.id) === '21240935';
    state.myPublicId = cachedUser.publicId || cachedUser.id;
    state.myQq = cachedUser.qq || '';
    state.myName = cachedUser.displayName || cachedUser.id;
    state.myAvatar = cachedUser.avatar || '';
    state.groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
    state.friends = Array.isArray(snapshot.friends) ? snapshot.friends : [];
    state.onlineFriends = new Set(state.friends.filter((f) => f && f.online).map((f) => f.id));
    state.approvedBots = Array.isArray(snapshot.approvedBots) ? snapshot.approvedBots : [];
    state.botRemarks = snapshot.botRemarks && typeof snapshot.botRemarks === 'object' ? snapshot.botRemarks : {};
    for (const [k, s] of Object.entries(snapshot.summaries || {})) {
      if (s && typeof s === 'object') state.latest.set(k, { ...s, at: Number(s.at) || 0 });
    }
    show('my-name', state.myName);show('my-id', `ID ${state.myPublicId}`);
    try { renderMyAvatar(); } catch {}
    $('auth').classList.add('hidden');$('home').classList.remove('hidden');
    try {
      renderConversations();
    } catch (renderErr) {
      clearBootSnapshot();
      console.warn('[boot] snapshot render failed:', renderErr);
    }
  } finally {
    bootSplashDone();
  }
  try { connect(); } catch {}
  syncAndroidPushAuth();
  try { window.dispatchEvent?.(new Event('agent-chat-login')); } catch {}
  try { window.AgentChatOnboarding?.onLogin?.(); } catch {}
  const bootToken = state.token;
  const social = loadSocial().then(() => null, (error) => error);
  api('/api/me', { signal: AbortSignal.timeout(15000) }).then((meRes) => {
    if (state.token !== bootToken) return;
    const fresh = meRes?.user;
    if (!fresh?.id) return;
    state.myId = fresh.id;
    state.admin = fresh.admin === true || String(fresh.id) === '21240935';
    state.myPublicId = fresh.publicId || fresh.id;
    state.myQq = fresh.qq || '';
    state.myName = fresh.displayName || fresh.id;
    state.myAvatar = fresh.avatar || '';
    show('my-name', state.myName);show('my-id', `ID ${state.myPublicId}`);
    try { renderMyAvatar(); } catch {}
    saveBootSnapshot();
    syncAndroidPushAuth();
  }).catch((error) => {
    if (state.token !== bootToken) return;
    if (error.status === 401) {
      clearBootSnapshot();
      state.token = '';
      clearAndroidPushAuth();
      try { localStorage.removeItem('agent-chat-token'); localStorage.removeItem('qqa-platform-token'); } catch {}
      $('home').classList.add('hidden');
      showAuthScreen('登录状态已失效，请重新登录');
    }
  });
  const error = await social;
  if (error && state.token === bootToken) {
    show('status','已登录，联系人暂时加载失败：'+error.message+'。可以刷新重试。');
    if (state.ws?.readyState === WebSocket.OPEN) syncLight(state.ws);
    else state.wsOpened = true;
  }
  refreshUpdate({silent:true});renderServerDiagnosis();startServerBadgeRefresh();
}

async function init(knownUser = null) {
  // 远程地址连不上时主进程会把页面退回本机并带上 remote-failed=1 ——
  // 这件事必须让人看见，不然他会以为自己连的还是朋友那台服务器。
  try {
    const params = new URLSearchParams(location.search);
    if (params.get('remote-failed') === '1' && window.AgentChatDesktop?.getServer) {
      const info = await window.AgentChatDesktop.getServer();
      const status = $('auth-status');
      if (status) {
        status.textContent = `连不上 ${info?.saved || '你填的服务器'}，已经退回本机。在这里改回正确地址，或者把网络恢复后重开。`;
        status.className = 'muted warn-text';
      }
      $('auth-server')?.setAttribute('open', '');
      const input = $('auth-server-input');
      if (input) input.value = info?.saved || '';
    }
  } catch { /* 拿不到就算了，不影响登录 */ }
  if (!state.token) {
    let expired = false;
    try { expired = sessionStorage.getItem('agent-chat-auth-expired') === '1'; sessionStorage.removeItem('agent-chat-auth-expired'); } catch {}
    showAuthScreen(expired ? '登录状态已失效，请重新登录' : '');
    return;
  }
  try {
    const snapshot = !knownUser ? readBootSnapshot(state.token) : null;
    if (snapshot) return await bootFromSnapshot(snapshot);
    const currentUser = knownUser || await bootLoadMe();
    if (!currentUser) return;
    if (!currentUser.id) { showAuthScreen('服务器返回的账号信息不完整'); return; }
    state.myId = currentUser.id;
    // 2026-11-11：管理员标记（服务端 account.admin 或固定站长 ID 21240935）
    state.admin = currentUser.admin === true || String(currentUser.id) === '21240935';
    state.myPublicId = currentUser.publicId || currentUser.id;
    state.myQq = currentUser.qq || '';
    state.myName = currentUser.displayName || currentUser.id;
    state.myAvatar = currentUser.avatar || '';
    show('my-name', state.myName);show('my-id', `ID ${state.myPublicId}`);
    try { renderMyAvatar(); } catch {}
    $('auth').classList.add('hidden');$('home').classList.remove('hidden');
    bootSplashStatus('正在载入工作台…');
    try { connect(); } catch {}
    syncAndroidPushAuth();
    try { window.dispatchEvent?.(new Event('agent-chat-login')); } catch {}
    try { window.AgentChatOnboarding?.onLogin?.(); } catch {}
    // Contacts and optional UI data are not part of authentication.
    // 联系人就绪即进入，桌面协作室留到空闲时预热。
    const social = loadSocial().then(() => null, (error) => error);
    await bootSplashHold(social);
    bootSplashDone();
    scheduleCollabWarmup();
    const error = await social;
    if (error) {
      show('status','已登录，联系人暂时加载失败：'+error.message+'。可以刷新重试。');
      if (state.ws?.readyState === WebSocket.OPEN) syncLight(state.ws);
      else state.wsOpened = true;
    }
    refreshUpdate({silent:true});renderServerDiagnosis();startServerBadgeRefresh();
  } catch (bootErr) {
    console.error('[boot] init failed:', bootErr);
    bootSplashDone();
    if ($('home')?.classList.contains('hidden')) {
      showAuthScreen(bootErr?.message || '初始化异常，请刷新重试');
    }
  }
}

init();

(() => {
  if (typeof window === 'undefined' || typeof setTimeout !== 'function') return;
  const splashWatchTimer = setTimeout(() => {
    try {
      const el = document.getElementById('app-boot-splash');
      if (!el || el.classList.contains('is-leaving') || window.__agentChatBootDone) return;
      const homeEl = document.getElementById('home');
      if (homeEl && !homeEl.classList.contains('hidden')) {
        bootSplashDone();
      }
    } catch {}
  }, 10000);
  const splashOfflineGuard = setTimeout(() => {
    try {
      const el = document.getElementById('app-boot-splash');
      if (!el || el.classList.contains('is-leaving') || el.classList.contains('is-offline') || window.__agentChatBootDone) return;
      const box = document.getElementById('app-boot-offline');
      const detail = document.getElementById('app-boot-detail');
      const retry = document.getElementById('app-boot-retry');
      const sw = document.getElementById('app-boot-switch');
      el.classList.add('is-offline');
      if (box) box.hidden = false;
      bootSplashStatus('启动等待时间较长，请重试或切换账号');
      if (detail) detail.textContent = '界面初始化未按预期完成，已保留登录状态，可点击重新连接或切换其他账号。';
      if (retry && !retry.onclick) retry.onclick = () => location.reload();
      if (sw && !sw.onclick) sw.onclick = () => showAuthScreen();
    } catch {}
  }, 16000);
  window.addEventListener?.('agentchat:boot-done', () => {
    try { clearTimeout(splashWatchTimer); clearTimeout(splashOfflineGuard); } catch {}
  }, { once: true });
})();


// ── 改 Bot 人设（平台侧编辑 + 插件同步回本地）────────────────────
async function openBotPersona(agent) {
  state.personaAgentId = agent.id;
  $('bot-persona-title').textContent = '修改 ' + (agent.name || 'Bot') + ' 的人设';
  $('bot-persona-text').value = '';
  $('bot-persona-status').textContent = '正在读取…';
  openDialog('bot-persona-dialog');
  try {
    const data = await api('/api/memory/' + encodeURIComponent(agent.id));
    $('bot-persona-text').value = data.persona || '';
    $('bot-persona-status').textContent = data.persona ? '' : '还没有人设，写一段就会同步过去。';
  } catch (error) {
    $('bot-persona-status').textContent = error.message;
  }
}
async function saveBotPersona() {
  const agentId = state.personaAgentId;
  if (!agentId) return;
  const button = $('bot-persona-save');
  button.disabled = true;
  $('bot-persona-status').textContent = '保存中…';
  try {
    await api('/api/memory/' + encodeURIComponent(agentId), {
      method: 'POST',
      body: JSON.stringify({ persona: $('bot-persona-text').value, applyToBot: true })
    });
    $('bot-persona-status').textContent = '已保存。Bot 连上后会按新的人设说话。';
    setTimeout(() => { if ($('bot-persona-dialog').open) $('bot-persona-dialog').close(); }, 900);
  } catch (error) {
    $('bot-persona-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
const botPersonaSave = $('bot-persona-save');
if (botPersonaSave) botPersonaSave.onclick = saveBotPersona;
const botPersonaCancel = $('bot-persona-cancel');
if (botPersonaCancel) botPersonaCancel.onclick = () => $('bot-persona-dialog').close();


// ── 好友 / 群备注 ─────────────────────────────────────
// 单会话免打扰：右键会话开关，纯本地设置。
function toggleChatMute(message) {
  const key = conversationKey(message);
  if (state.mutedChats.has(key)) state.mutedChats.delete(key);
  else state.mutedChats.add(key);
  saveMutedChats();
  renderConversations();
  show('status', state.mutedChats.has(key) ? '这个会话已免打扰' : '已恢复提醒');
}

function openRemarkDialog(kind, id) {
  // 2026-11-12 反馈修复：原来只支持好友和群，别人的 Bot 改不了备注。
  // 现在 kind 支持 friend / group / bot / apiBot 四种。
  const isFriend = kind === 'friend';
  const isGroup = kind === 'group';
  let target = null;
  if (isFriend) target = state.friends.find((x) => x.id === id);
  else if (isGroup) target = state.groups.find((x) => x.id === id);
  else if (kind === 'bot') target = state.agents.find((x) => x.id === id) || { id, name: id };
  else if (kind === 'apiBot') {
    const list = window.getApiBotContacts?.() || [];
    target = list.find((x) => x.id === id) || { id, name: id };
  }
  if (!target) return;
  state.remarkTarget = { kind, id };
  const shownName = target.remark || target.displayName || target.name || id;
  if (isGroup) {
    $('remark-title').textContent = '群备注';
    $('remark-hint').textContent = `给「${target.name || id}」起个你习惯的叫法。只你自己看得到。`;
  } else if (isFriend) {
    $('remark-title').textContent = '好友备注';
    $('remark-hint').textContent = `给「${target.displayName || id}」起个你习惯的叫法。只你自己看得到，对方不会知道。`;
  } else {
    $('remark-title').textContent = 'Bot 备注';
    $('remark-hint').textContent = `给「${target.name || id}」起个你习惯的叫法。只你自己看得到，Bot 本身不会知道。`;
  }
  $('remark-input').value = target.remark || '';
  $('remark-input').placeholder = shownName;
  $('remark-status').textContent = '';
  openDialog('remark-dialog');
  setTimeout(() => $('remark-input').focus(), 100);
}

async function saveRemark() {
  const target = state.remarkTarget;
  if (!target) return;
  const button = $('remark-save');
  button.disabled = true;
  $('remark-status').textContent = '保存中…';
  try {
    const result = await api('/api/remark', {
      method: 'POST',
      body: JSON.stringify({ kind: target.kind, id: target.id, remark: $('remark-input').value })
    });
    // 2026-11-12：四种 kind 都要能写回内存
    let list = null;
    if (target.kind === 'friend') list = state.friends;
    else if (target.kind === 'group') list = state.groups;
    else if (target.kind === 'bot') list = state.agents;
    const item = list?.find((x) => x.id === target.id);
    if (item) item.remark = result.remark || '';
    $('remark-dialog').close();
    renderConversations();
    if (state.target.kind === target.kind && state.target.id === target.id) {
      const fallback = item?.displayName || item?.name || target.id;
      show('conversation-title', result.remark || fallback);
    }
    show('status', result.remark ? '备注已保存' : '备注已清除');
  } catch (error) {
    $('remark-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

const remarkSaveBtn = $('remark-save');
if (remarkSaveBtn) remarkSaveBtn.onclick = saveRemark;
const remarkClearBtn = $('remark-clear');
if (remarkClearBtn) remarkClearBtn.onclick = () => { $('remark-input').value = ''; saveRemark(); };
const remarkCancelBtn = $('remark-cancel');
if (remarkCancelBtn) remarkCancelBtn.onclick = () => $('remark-dialog').close();
const remarkInput = $('remark-input');
if (remarkInput) remarkInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); saveRemark(); } };


// ── 表情包悬停放大预览 ────────────────────────────────
let emojiPreviewEl = null;
function ensureEmojiPreview() {
  if (emojiPreviewEl && document.body.contains(emojiPreviewEl)) return emojiPreviewEl;
  emojiPreviewEl = document.createElement('div');
  emojiPreviewEl.className = 'emoji-preview';
  emojiPreviewEl.innerHTML = '<img alt="">';
  document.body.append(emojiPreviewEl);
  return emojiPreviewEl;
}
function bindStickerHover(tile, src) {
  // 触屏设备没有 hover，跳过
  if (matchMedia('(pointer:coarse)').matches) return;
  tile.addEventListener('mouseenter', () => {
    const box = ensureEmojiPreview();
    box.querySelector('img').src = src;
    box.classList.add('show');
    positionEmojiPreview(tile, box);
  });
  tile.addEventListener('mousemove', () => {
    if (emojiPreviewEl?.classList.contains('show')) positionEmojiPreview(tile, emojiPreviewEl);
  });
  tile.addEventListener('mouseleave', () => {
    if (emojiPreviewEl) emojiPreviewEl.classList.remove('show');
  });
}
function positionEmojiPreview(tile, box) {
  const r = tile.getBoundingClientRect();
  const bw = 140, bh = 140;
  // 优先放在上方，空间不够就放下方
  let top = r.top - bh - 10;
  if (top < 8) top = Math.min(window.innerHeight - bh - 8, r.bottom + 10);
  let left = r.left + r.width / 2 - bw / 2;
  left = Math.max(8, Math.min(window.innerWidth - bw - 8, left));
  box.style.top = top + 'px';
  box.style.left = left + 'px';
}


// ── 未读角标：页面标题 + 图标变橙，像 QQ 一样一眼能看到 ──────────
let unreadTotal = 0;
const ORIGINAL_TITLE = document.title;

const BRAND_FAVICON = '/icons/icon-32.png?v=k2-20261207';
const brandFaviconImage = new Image();
brandFaviconImage.onload = () => markUnreadBadge(unreadTotal);
brandFaviconImage.src = '/icons/icon-192.png?v=k2-20261207';
function makeFavicon(color, text) {
  if (!text || !brandFaviconImage.naturalWidth) return BRAND_FAVICON;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return BRAND_FAVICON;
  ctx.drawImage(brandFaviconImage, 0, 0, 64, 64);
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(46, 18, 18, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.font = 'bold 22px sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, 46, 19);
  return canvas.toDataURL('image/png');
}

// 标题闪烁（2026-11-05 重写）
// 群友反馈：桌面客户端的窗口标题一直在「新消息！」和「(N) Agent Chat」之间来回切，
// 看着像卡住了。原因是这段 setInterval 每 1.2 秒无条件改一次标题，
// 而且窗口已经在前台、用户正在看的时候也照闪不误。
// 现在：只有窗口不在前台时才闪；切回前台立刻停止，只保留「(N) Agent Chat」。
let titleBlinkTimer = null;
let titleBlinkOn = false;

function stopTitleBlink() {
  if (titleBlinkTimer) { clearInterval(titleBlinkTimer); titleBlinkTimer = null; }
  titleBlinkOn = false;
}

function paintTitle() {
  if (unreadTotal > 0) {
    document.title = '(' + (unreadTotal > 99 ? '99+' : unreadTotal) + ') ' + ORIGINAL_TITLE;
  } else {
    document.title = ORIGINAL_TITLE;
  }
}

function startTitleBlink() {
  // 只在后台标签/窗口失焦时闪，前台不闪
  if (document.hasFocus() && document.visibilityState === 'visible') { stopTitleBlink(); paintTitle(); return; }
  if (titleBlinkTimer) return;
  titleBlinkTimer = setInterval(() => {
    if (unreadTotal <= 0 || (document.hasFocus() && document.visibilityState === 'visible')) {
      stopTitleBlink();
      paintTitle();
      return;
    }
    titleBlinkOn = !titleBlinkOn;
    document.title = titleBlinkOn ? '新消息！' : '(' + (unreadTotal > 99 ? '99+' : unreadTotal) + ') ' + ORIGINAL_TITLE;
  }, 1200);
}

function markUnreadBadge(count) {
  unreadTotal = Math.max(0, count | 0);
  // 2026-11-14（反馈 #2，追芒）：桌面客户端同步任务栏图标
  //   网页版本来就有 favicon 变橙 + 标题闪烁，但桌面端任务栏图标不会动。
  //   这里调 Electron 的 flashFrame / setOverlayIcon。
  try {
    if (window.AgentChatDesktop?.attention) {
      // 只有窗口不在前台时才闪
      if (unreadTotal === 0) window.AgentChatDesktop.attention(false);
    }
    if (window.AgentChatDesktop?.setBadge) window.AgentChatDesktop.setBadge(unreadTotal);
  } catch { /* 忽略 */ }
  const link = $('favicon');
  paintTitle();
  if (unreadTotal > 0) {
    if (link) link.href = makeFavicon('#ff8a1f', unreadTotal > 99 ? '99' : String(unreadTotal));
    startTitleBlink();
  } else {
    if (link) link.href = makeFavicon('#3373df', '');
    stopTitleBlink();
  }
}

// 切回前台 / 窗口获得焦点：立刻停止闪烁
window.addEventListener('focus', () => { stopTitleBlink(); paintTitle(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { stopTitleBlink(); paintTitle(); }
  else if (unreadTotal > 0) startTitleBlink();
});

function refreshUnreadBadge() {
  let total = 0;
  let groupTotal = 0;
  let directTotal = 0;
  let friendUnread = 0;
  // 2026-11-06 修复「群角标数字翻倍」：
  // 旧代码先遍历 state.unread 把所有 group:* 键累加进 groupTotal，
  // 随后又用 groupUnread(group) 把同一批键再算一遍，两个频道的 37 条就显示成 74。
  // 现在只在一处统计：群消息只走 groupUnread，state.unread 循环只处理非群会话。
  for (const [key, n] of state.unread.entries()) {
    const count = Number(n) || 0;
    if (!count) continue;
    if (String(key).startsWith('group:')) continue;
    total += count;
    directTotal += count;
    // 好友标签角标：只算真人好友的未读（Bot 归"消息"）
    if (String(key).startsWith('friend:')) friendUnread += count;
  }
  for (const group of state.groups || []) {
    const n = Number(groupUnread(group)) || 0;
    if (!n) continue;
    total += n;
    groupTotal += n;
  }

  // 三个标签各自的角标
  const setBadge = (id, value) => {
    const el = $(id);
    if (!el) return;
    if (value > 0) {
      el.textContent = value > 99 ? '99+' : String(value);
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
    }
  };
  setBadge('recent-badge', directTotal);
  setBadge('groups-badge', groupTotal);
  // 好友标签 = 好友未读消息 + 待处理的好友申请
  setBadge('friend-badge', friendUnread + (state.friendRequests?.length || 0));
  markUnreadBadge(total);
  // renderFriendBadge 是另一个老函数，会把上面的值算错，这里统一用刷新后的
  if (typeof syncFriendBadgeFromUnread === 'function') syncFriendBadgeFromUnread();
}


// ── 被 @ 的特别提醒 ────────────────────────────────────
// 和普通新消息分开：@ 你的时候要一眼看到是谁在叫你。
// ── 引用 / @ 我的提示（右上角独立角标）──────────────────
// 不受"顶部横幅"开关影响：这是"有人点你名"，比普通新消息重要。
// 角标点击绑定
document.addEventListener('DOMContentLoaded', () => {
  $('mention-badge')?.addEventListener('click', focusFirstMention);
});


// ── 2026-11-17：窗口化渲染 ──────────────────────────────────
// 一次只渲染 100 条，上滑/下滑动态扩展窗口。DOM 数量恒定，翻多久都不卡。
const RENDER_WINDOW = 40;    // 初始渲染条数
const WINDOW_STEP = 40;      // 每次扩展条数
// key -> 当前已渲染的起始索引（messages 数组下标）
const renderStartMap = new Map();
function windowStart(key, total) {
  const saved = renderStartMap.get(key);
  if (typeof saved === "number" && saved >= 0 && saved <= total) return saved;
  return Math.max(0, total - RENDER_WINDOW);
}

// ── 2026-11-17：滚动流畅度辅助 ────────────────────────────────
// 程序化恢复滚动位置后，短时间内避免触发自动翻页。
let scrollGuardUntil = 0;
function guardScroll(ms = 200) { scrollGuardUntil = Date.now() + ms; }

// ── 2026-11-17：消息点赞 ──────────────────────────────────────
function renderReactionBar(message) {
  const mid = String(message?.id || '');
  if (!mid) return null;
  const data = reactionCache.get(mid) || {};
  // 2026-11-17：默认不渲染任何东西，只有已经有人点过表情时才显示。
  const active = Object.entries(data).filter(([, v]) => v && v.count > 0);
  if (!active.length) return null;

  const bar = document.createElement('div');
  bar.className = 'reaction-bar';
  bar.dataset.messageId = mid;
  for (const [emoji, info] of active) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'reaction-chip' + (info.mine ? ' mine' : '');
    chip.dataset.emoji = emoji;
    chip.innerHTML = `<span class="reaction-emoji">${emoji}</span><span class="reaction-count">${info.count}</span>`;
    chip.title = info.mine ? '取消' : '点个赞';
    chip.onclick = (event) => { event.stopPropagation(); toggleReaction(mid, emoji); };
    bar.append(chip);
  }
  // 已经有表情时，给一个小「+」方便追加（这是用户要求的"快捷加表情"）
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'reaction-add';
  add.textContent = '+';
  add.title = '再加一个表情';
  add.onclick = (event) => { event.stopPropagation(); openReactionPicker(bar, mid, add); };
  bar.append(add);
  return bar;
}

// 2026-11-17：右键菜单里点「加表情」时，按菜单点击位置弹出选择器
function openReactionPickerAt(message, event) {
  const mid = String(message?.id || '');
  if (!mid) return;
  document.querySelectorAll('.reaction-picker').forEach((n) => n.remove());
  const picker = document.createElement('div');
  picker.className = 'reaction-picker';
  const data = reactionCache.get(mid) || {};
  for (const emoji of REACTION_EMOJIS) {
    const info = data[emoji];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = emoji;
    if (info && info.mine) btn.classList.add('mine');
    btn.title = info && info.mine ? '取消' : '点个赞';
    btn.onclick = (clickEvent) => {
      clickEvent.stopPropagation();
      picker.remove();
      toggleReaction(mid, emoji);
    };
    picker.append(btn);
  }
  document.body.append(picker);
  const x = Number(event?.clientX) || (innerWidth / 2);
  const y = Number(event?.clientY) || (innerHeight / 2);
  picker.style.left = Math.max(8, Math.min(x, innerWidth - picker.offsetWidth - 8)) + 'px';
  picker.style.top = Math.max(8, Math.min(y, innerHeight - picker.offsetHeight - 8)) + 'px';
  setTimeout(() => {
    const close = (e) => {
      if (!picker.contains(e.target)) {
        picker.remove();
        document.removeEventListener('mousedown', close, true);
        document.removeEventListener('touchstart', close, true);
      }
    };
    document.addEventListener('mousedown', close, true);
    // 2026-11-20：手机上加 touchstart，点外部立刻关（不等 mousedown 模拟，避免"不灵敏"）
    document.addEventListener('touchstart', close, { capture: true, passive: true });
  }, 0);
}

function openReactionPicker(bar, messageId, anchor) {
  document.querySelectorAll('.reaction-picker').forEach((n) => n.remove());
  const picker = document.createElement('div');
  picker.className = 'reaction-picker';
  for (const emoji of REACTION_EMOJIS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = emoji;
    btn.onclick = (event) => {
      event.stopPropagation();
      picker.remove();
      toggleReaction(messageId, emoji);
    };
    picker.append(btn);
  }
  document.body.append(picker);
  const rect = anchor.getBoundingClientRect();
  picker.style.left = Math.min(rect.left, innerWidth - picker.offsetWidth - 8) + 'px';
  picker.style.top = Math.max(8, rect.top - picker.offsetHeight - 6) + 'px';
  setTimeout(() => {
    const close = (e) => {
      if (!picker.contains(e.target) && e.target !== anchor) {
        picker.remove();
        document.removeEventListener('mousedown', close, true);
        document.removeEventListener('touchstart', close, true);
      }
    };
    document.addEventListener('mousedown', close, true);
    document.addEventListener('touchstart', close, { capture: true, passive: true });
  }, 0);
}

async function toggleReaction(messageId, emoji) {
  const chatKey = targetKey();
  try {
    const d = await api('/api/reactions/toggle', {
      method: 'POST',
      body: JSON.stringify({ messageId, emoji, chatKey }),
    });
    if (d && d.ok) {
      reactionCache.set(messageId, d.reactions || {});
      refreshReactionBars(messageId);
    }
  } catch (e) { show('status', e.message || '点赞失败'); }
}

/** 只重绘某条消息的反应条，不整页重绘 */
function refreshReactionBars(messageId) {
  const mid = String(messageId);
  const msg = state.messages.get(targetKey())?.find((m) => String(m.id) === mid);
  if (!msg) return;
  const fresh = renderReactionBar(msg);
  const existing = document.querySelectorAll(`.reaction-bar[data-message-id="${CSS.escape(mid)}"]`);

  if (existing.length) {
    existing.forEach((old) => {
      if (fresh) old.replaceWith(fresh.cloneNode(true));
      else old.remove();
    });
  } else if (fresh) {
    // 2026-11-17：原本没有反应条（别人第一次点赞），要新建出来
    const row = document.querySelector(`.message[data-id="${CSS.escape(mid)}"]`);
    const body = row?.querySelector('.message-body');
    if (body) body.append(fresh);
  }
  // cloneNode 会丢事件，重新绑一遍
  document.querySelectorAll(`.reaction-bar[data-message-id="${CSS.escape(mid)}"]`).forEach((bar) => {
    bar.querySelectorAll('.reaction-chip').forEach((chip) => {
      chip.onclick = (event) => { event.stopPropagation(); toggleReaction(mid, chip.dataset.emoji); };
    });
    const add = bar.querySelector('.reaction-add');
    if (add) add.onclick = (event) => { event.stopPropagation(); openReactionPicker(bar, mid, add); };
  });
}

/** 拉取一批消息的反应（历史消息渲染后用） */
async function loadReactions(ids) {
  const list = (ids || []).map(String).filter(Boolean).slice(0, 200);
  if (!list.length) return;
  try {
    // 先全部标记为已查（即使某个 id 没有任何反应，也算查过了）
    for (const id of list) reactionChecked.add(String(id));
    trimReactionCaches();
    const d = await api('/api/reactions?ids=' + encodeURIComponent(list.join(',')));
    if (d && d.ok && d.items) {
      for (const [mid, val] of Object.entries(d.items)) reactionCache.set(mid, val || {});
      for (const mid of [...reactionCache.keys()]) {
        if (list.includes(mid)) refreshReactionBars(mid);
      }
    }
  } catch { /* 忽略 */ }
}

// ── 被 @ 提醒（2026-11-15 改成持久化）──────────────────────
// 需求：被 @ 的人会一直有提示，哪怕再上线也能看到离线期间有人喊了自己。
//      除非主动点这个提示跳转到那条消息，不然不会消除。
//
// 实现：
//   · 服务端把「@ 了谁」存进 platform-mentions.json
//   · 登录建连时推 mention-batch
//   · 前端渲染成卡片，不自动消失
//   · 点击 → 跳转 + 调 /api/mentions/read 标记已读 → 卡片才移除
// 2026-11-17：消息点赞
// 2026-11-19：与后端 REACTION_SET 保持一致（20 个）
const REACTION_EMOJIS = ['👍', '❤️', '🌹', '😂', '😮', '😭', '😍', '🥰', '😊', '🤔', '😅', '😡', '🥺', '😴', '🤣', '😇', '🎉', '💔', '🔥', '💯'];
const reactionCache = new Map();   // messageId -> { emoji: { count, mine } }
// 2026-11-20：记录「已经查过点赞状态」的消息 id（含没有反应的），
//   避免每次重绘都重复请求同一批消息。
const reactionChecked = new Set();
// 2026-11-20：这两个容器原来只增不减，长时间挂机刷消息会一直涨内存。
const REACTION_CACHE_LIMIT = 4000;
function trimReactionCaches() {
  if (reactionCache.size > REACTION_CACHE_LIMIT) {
    const drop = reactionCache.size - Math.floor(REACTION_CACHE_LIMIT * 0.7);
    let i = 0;
    for (const k of reactionCache.keys()) { if (i++ >= drop) break; reactionCache.delete(k); }
  }
  if (reactionChecked.size > REACTION_CACHE_LIMIT * 2) {
    const keep = [...reactionChecked].slice(-REACTION_CACHE_LIMIT);
    reactionChecked.clear();
    for (const k of keep) reactionChecked.add(k);
  }
}
const mentionCards = new Map();   // mentionId -> DOM 元素
// 2026-11-17：容器级事件委托。卡片自身的 onclick 可能因为节点被替换/重建而丢失，
//   委托到 .attention-stack 上就永远不会失效。
document.addEventListener('click', (event) => {
  const node = event.target?.closest?.('.attention-item.is-persistent');
  if (!node) return;
  const id = String(node.dataset.mentionId || '');
  if (!id) return;
  const tracked = mentionCards.get(id);
  // 已经被卡片自身 handler 处理过的不重复触发
  if (node.__mentionHandled) { node.__mentionHandled = false; return; }
  if (!tracked) {
    // 孤立节点：直接移除，避免继续挡视线
    node.remove();
    return;
  }
}, true);
let mentionReloadTimer = null;    // 收到实时 @ 后延迟重拉的定时器

function renderMentionCard(item) {
  const stack = $('attention-stack');
  if (!stack || !item || !item.id) return;
  if (mentionCards.has(item.id)) return;   // 已经渲染过

  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'attention-item is-mention is-persistent';
  card.dataset.mentionId = item.id;
  card.dataset.senderId = String(item.senderId || '');
  const where = item.groupName ? ` · ${item.groupName}` : '';
  const kindLabel = item.kind === 'all' ? '@全体成员' : '提到了你';
  card.innerHTML = '<span class="attention-icon">@</span>'
    + `<span class="attention-copy"><b>${esc(item.senderName || '有人')}</b>`
    + `<small>${esc(kindLabel)}${esc(where)}</small></span>`;
  if (item.text) {
    const preview = document.createElement('small');
    preview.className = 'attention-preview';
    preview.textContent = String(item.text).slice(0, 40) + (String(item.text).length > 40 ? '…' : '');
    card.querySelector('.attention-copy').append(preview);
  }

  // ── 统一处理：标记已读并移除卡片 ──
  const dismiss = async (ids) => {
    try {
      const r = await api('/api/mentions/read', { method: 'POST', body: JSON.stringify({ ids }) });
      // 2026-11-16：服务端明确说「提醒不存在」时，说明这条早就该消失了，
      //   别把它当成成功，也不要继续留着卡片。
      if (r && r.ok === false) {
        // 服务端不认识这个 id —— 直接删本地卡片即可
      }
    } catch { return false; }   // 网络失败：卡片留着，下次再来
    // 2026-11-16 修复「忽略后不消失」：
    //   原来靠 mentionCards.get(id) 找 DOM，一旦 Map 和 DOM 不同步就删不掉。
    //   现在三种方式一起上：闭包里的 card、Map、DOM 兜底查询。
    for (const id of ids) {
      const el = mentionCards.get(id);
      if (el) el.remove();
      mentionCards.delete(id);
    }
    // 兜底：按 dataset 直接查 DOM（防止 Map 不同步残留）
    try {
      for (const id of ids) {
        const node = document.querySelector(`.attention-item.is-persistent[data-mention-id="${CSS.escape(String(id))}"]`);
        if (node) node.remove();
      }
      // 最后再兜底一次：如果传入的 ids 里包含当前卡片，直接移除 card
      if (ids.includes(item.id) && card.isConnected) card.remove();
    } catch { /* 忽略 */ }
    refreshMentionBadge();
    return true;
  };

  // ── 点击：跳过去才消除 ──
  card.onclick = async () => {
    card.__mentionHandled = true;
    card.disabled = true;
    try {
      if (item.groupId) {
        select('group', item.groupId, '', item.channelId || '');
        try { drawConversation({ forceBottom: false }); } catch { /* 忽略 */ }
      }
      const ok = await jumpToMessage(item.messageId);
      if (!ok) {
        show('status', '这条 @ 在更早的记录里，往上翻一下就能看到（提示会保留）');
        return;
      }
    } catch (error) { show('status', error.message); return; }
    finally { card.disabled = false; }
    await dismiss([item.id]);
  };

  // ── 2026-11-15：右键 / 长按 → 忽略 ──
  const buildMentionMenu = () => [
    { label: '跳到这条消息', onClick: () => card.click() },
    { separator: true },
    { label: '忽略这条', onClick: async () => {
      const ok = await dismiss([item.id]);
      if (ok) show('status', '已忽略这条提醒');
    } },
    { label: '忽略这个人所有 @', danger: true, onClick: async () => {
      // 把这个人在当前列表里的所有 @ 一起忽略
      const ids = [...mentionCards.entries()]
        .filter(([, el]) => el && el.dataset && el.dataset.senderId === String(item.senderId || ''))
        .map(([id]) => id);
      if (!ids.includes(item.id)) ids.push(item.id);
      const ok = await dismiss(ids);
      if (ok) show('status', '已忽略 ' + ids.length + ' 条提醒');
    } },
  ];

  card.addEventListener('contextmenu', (event) => {
    showContextMenu(event, buildMentionMenu());
  });
  // 兜底：部分环境里 button 上的 contextmenu 不触发，用 mousedown 右键判断补一层
  card.addEventListener('mousedown', (event) => {
    if (event.button !== 2) return;
    event.preventDefault();
    showContextMenu(event, buildMentionMenu());
  });

  // 手机长按（和右键同一份菜单）
  let holdTimer = null;
  card.addEventListener('touchstart', (event) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    holdTimer = setTimeout(() => {
      holdTimer = null;
      try { if (window.AgentChatBridge?.vibrate) window.AgentChatBridge.vibrate(20); else navigator.vibrate?.(20); } catch { /* 忽略 */ }
      showContextMenu(
        { clientX: touch.clientX, clientY: touch.clientY, preventDefault() {}, stopPropagation() {} },
        buildMentionMenu()
      );
    }, 550);
  }, { passive: true });
  for (const name of ['touchend', 'touchmove', 'touchcancel']) {
    card.addEventListener(name, () => { if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } }, { passive: true });
  }

  stack.append(card);
  mentionCards.set(item.id, card);
  refreshMentionBadge();
}

function refreshMentionBadge() {
  const el = $('mention-badge');
  if (!el) return;
  const n = document.querySelectorAll('.attention-item.is-persistent').length;
  if (n > 0) { el.textContent = n > 99 ? '99+' : String(n); el.classList.remove('hidden'); }
  else el.classList.add('hidden');
}

async function loadMentions() {
  try {
    const d = await api('/api/mentions');
    const items = Array.isArray(d?.items) ? d.items : [];
    items.sort((a, b) => Number(a.at) - Number(b.at));

    // 2026-11-17：先清孤立节点 —— 旧版本残留的卡片不在 mentionCards 里，
    //   既删不掉又会挡住新卡片，表现为「虚影 + 点不动」。
    const keep = new Set(items.map((it) => String(it.id)));
    const stack = $('attention-stack');
    if (stack) {
      stack.querySelectorAll('.attention-item').forEach((node) => {
        const id = String(node.dataset.mentionId || '');
        if (!id || !keep.has(id)) {
          node.remove();
          if (id) mentionCards.delete(id);
        }
      });
    }
    // 映射里指向已不在 DOM 的也清掉
    for (const [id, el] of [...mentionCards.entries()]) {
      if (!el || !el.isConnected || !keep.has(id)) mentionCards.delete(id);
    }

    for (const it of items) renderMentionCard(it);
    refreshMentionBadge();
  } catch { /* 未登录或网络问题，忽略 */ }
}

// 角标点击：滚到第一张未读 @ 卡片并闪一下
function focusFirstMention() {
  const card = document.querySelector('.attention-item.is-persistent');
  if (!card) { $('mention-badge')?.classList.add('hidden'); return; }
  card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  card.style.transition = 'transform .15s ease';
  card.style.transform = 'scale(1.04)';
  setTimeout(() => { card.style.transform = ''; }, 180);
}

// 兼容旧调用：收到新消息时本地也能立刻弹（服务端已经存了，这里只负责显示）
function notifyMentioned(message) {
  if (!state.myId || isMine(message)) return;
  if (state.notifyPrefs.dnd) return;
  if (!message.id) return;
  const mentioned = (message.mentions || []).map(String).includes(String(state.myId));
  const all = (message.mentions || []).map(String).includes('@all');
  const original = (state.messages.get(conversationKey(message)) || [])
    .find((m) => String(m.id) === String(message.quote?.id));
  const quoted = !!message.quote?.id && ((!!original && isMine(original)) || String(message.quote.senderId || '') === String(state.myId));
  if (!mentioned && !quoted && !all) return;
  // 2026-11-16 修复「每次登录都重复弹已消除的 @」：
  //   原来这里用本地拼的 id（local_xxx）造卡片，用户点掉时把 local_xxx 发给服务端，
  //   服务端找不到这个 id，真正的 mn_xxx 没被标记，下次登录又推回来。
  //   现在不在本地造卡片，等 600ms 后从服务端拉 —— 那时 deliver() 已经写完记录，
  //   拿到的就是真实的 mn_xxx，点掉就是真的点掉了。
  clearTimeout(mentionReloadTimer);
  mentionReloadTimer = setTimeout(() => {
    try { loadMentions(); } catch { /* 忽略 */ }
  }, 600);
}
// 2026-11-16 删除「点空白处把提示收掉」：
//   那个逻辑会让用户随手点一下就把所有 @ 提醒清空，但服务端没标记已读，
//   下次登录又全部推回来 —— 正是「每次登录都重复显示」的另一半原因。
//   现在提醒只能通过「点卡片跳过去」或「右键忽略」消除。

// ── 全部群友：人多时不再把侧栏撑到底 ─────────────────────────
let allMembersState = { group: null, keyword: '', page: 0 };
const ALL_MEMBERS_PAGE_SIZE = 30;

function openAllMembers(group) {
  allMembersState = { group, keyword: '', page: 0 };
  $('all-members-search').value = '';
  $('all-members-dialog').showModal();
  renderAllMembers();
  setTimeout(() => $('all-members-search').focus(), 80);
}

function renderAllMembers() {
  const group = allMembersState.group;
  if (!group) return;
  const keyword = allMembersState.keyword.trim().toLowerCase();
  const members = [
    ...(group.members || []).map((item) => ({ ...item, bot: false })),
    ...(group.agents || []).map((item) => ({ ...item, displayName: item.name, bot: true }))
  ].filter((item) => !keyword
    || String(item.displayName || '').toLowerCase().includes(keyword)
    || String(item.publicId || '').toLowerCase().includes(keyword));

  const pages = Math.max(1, Math.ceil(members.length / ALL_MEMBERS_PAGE_SIZE));
  allMembersState.page = Math.max(0, Math.min(allMembersState.page, pages - 1));
  const start = allMembersState.page * ALL_MEMBERS_PAGE_SIZE;
  const shown = members.slice(start, start + ALL_MEMBERS_PAGE_SIZE);
  $('all-members-count').textContent = `共 ${members.length} 位 · 第 ${allMembersState.page + 1} / ${pages} 页`;

  const list = $('all-members-list');
  list.replaceChildren();
  for (const member of shown) {
    const row = document.createElement('div');
    row.className = 'member all-member-row';
    const role = member.bot
      ? (member.ownerId === group.ownerId ? '群主的 Bot' : `${member.ownerName || '成员'} 的 Bot`)
      : (member.id === group.ownerId ? '群主' : (group.admins || []).includes(member.id) ? '管理员' : '成员');
    const online = member.bot ? member.online === true : member.online === true || state.onlineFriends.has(member.id);
    // 头像固定尺寸，避免 flex 横向拉长
    row.innerHTML = `<span class="all-member-avatar">${avatarMarkup(member.displayName, member.avatar || '', online ? 'presence-online' : '')}</span>`
      + `<span class="all-member-copy"><b>${member.bot ? botBadge() : ''}${esc(member.displayName)}</b>`
      + `<small>${esc(role)}${member.publicId ? ' · ID ' + esc(member.publicId) : ''}</small></span>`;
    const avatarEl = row.querySelector('.all-member-avatar .avatar, .all-member-avatar .avatar-wrap');
    // 头像都能点开资料卡，Bot 也一样
    if (avatarEl) avatarEl.onclick = () => { $('all-members-dialog').close(); openMemberCard(member.id); };
    if (member.bot) {
      const isAdmin = group.ownerId === state.myId || (group.admins || []).includes(state.myId);
      const actions = document.createElement('div');
      actions.className = 'member-dialog-actions';
      // Bot 也能被 @
      const at = document.createElement('button');
      at.type = 'button';
      at.textContent = '＠';
      at.onclick = () => { $('all-members-dialog').close(); mentionMember(member.id, member.displayName); };
      actions.append(at);
      if (isAdmin || member.ownerId === state.myId) {
        const mute = document.createElement('button');
        mute.type = 'button';
        mute.textContent = member.muted ? '解禁' : '禁言';
        mute.onclick = async () => {
          if (member.muted) await groupAction(group.id, 'unmute', member.id);
          else {
            const seconds = await pickMuteDuration(member.displayName);
            if (seconds) await groupAction(group.id, 'mute', member.id, seconds);
          }
          await loadSocial();
          renderAllMembers();
        };
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'danger-text';
        remove.textContent = '移出';
        remove.onclick = async () => {
          const yes = await confirmAction({ title: '移出 Bot', message: `把「${member.displayName}」移出这个群？`, okText: '移出' });
          if (!yes) return;
          await groupAction(group.id, 'remove', member.id);
          await loadSocial();
          renderAllMembers();
        };
        actions.append(mute, remove);
      }
      row.append(actions);
    } else if (group.ownerId === state.myId && member.id !== group.ownerId) {
      const adminButton=document.createElement('button');adminButton.type='button';
      const adminNow=(group.admins||[]).includes(member.id);adminButton.textContent=adminNow?'取消管理员':'设为管理员';
      adminButton.onclick=async()=>{await changeGroupAdmin(group.id,member.id,!adminNow);allMembersState.group=state.groups.find(g=>g.id===group.id)||group;renderAllMembers();};row.append(adminButton);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger-text';
      remove.textContent = '移出';
      remove.onclick = async () => {
        const yes = await confirmAction({ title: '移出群友', message: `把「${member.displayName}」移出这个群？`, okText: '移出' });
        if (!yes) return;
        await groupAction(group.id, 'remove', member.id);
        await loadSocial();
        renderAllMembers();
      };
      row.append(remove);
    }
    list.append(row);
  }
  if (!shown.length) list.innerHTML = '<p class="muted list-empty">没有找到这个人。</p>';
  $('all-members-prev').classList.toggle('hidden', allMembersState.page <= 0);
  $('all-members-next').classList.toggle('hidden', allMembersState.page >= pages - 1);
}

$('all-members-search').oninput = (event) => {
  allMembersState.keyword = event.target.value;
  allMembersState.page = 0;
  renderAllMembers();
};
$('all-members-prev').onclick = () => { allMembersState.page--; renderAllMembers(); };
$('all-members-next').onclick = () => { allMembersState.page++; renderAllMembers(); };


// ── 群里 @ 某个人 ────────────────────────────────────
function mentionMember(memberId, displayName) {
  const input = $('text');
  if (!input) return;
  if (state.target.kind !== 'group') { show('status', '只有在群聊里才能 @ 人'); return; }
  if (memberId && !state.mentions.includes(memberId)) {
    state.mentions = [...state.mentions, memberId];
  }
  if (typeof renderMentions === 'function') renderMentions();
  const prefix = '@' + (displayName || '群友') + ' ';
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + prefix + input.value.slice(end);
  const caret = start + prefix.length;
  input.setSelectionRange(caret, caret);
  input.focus();
}


let bottomUnread = 0;
function updateBottomButton() {
  const chat = $('chat'), button = $('jump-bottom');
  const distance = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
  if (distance < 80) bottomUnread = 0;
  button.classList.toggle('hidden', distance <= 300 || ['market', 'memory', 'apibots', 'space', 'plugins'].includes(state.view));
  button.textContent = bottomUnread ? `↓ ${bottomUnread} 条新消息` : '↓ 最新消息';
}
$('chat').addEventListener('scroll', () => {
  const box = $('chat');
  if (!box.clientHeight || state.target.kind === 'apiBot') return;
  const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
  state.userNearBottom = conversationAtBottom(box);
  updateBottomButton();
  // 重绘恢复位置时只暂缓自动翻页，用户仍可立刻上翻或回到底部。
  if (Date.now() < scrollGuardUntil) return;

  // 2026-11-17：滑到顶部附近 → 往前扩一个窗口；滑到底部附近 → 往后扩。
  //   节流 120ms，避免快速滑动时连续重绘。
  const now = Date.now();
  if (now - (lastWindowExpand || 0) > 120) {
    const key = targetKey();
    if (key) {
      const msgs = state.messages.get(key) || [];
      const cur = windowStart(key, msgs.length);
      if (box.scrollTop < 400 && cur > 0) {
        lastWindowExpand = now;
        expandWindow(key, -WINDOW_STEP);
      } else if (distance < 400 && renderedConversation?.start > 0) {
        // 用户滚回底部但窗口起点不在 0 → 说明是窗口起点前移过，不用处理
      }
    }
  }
}, { passive: true });
window.ChatViewport.followMediaLayout($('chat'), () =>
  state.target.kind !== 'apiBot' && state.userNearBottom !== false && isConversationCurrentlyVisible(targetKey()));
let lastWindowExpand = 0;
$('jump-bottom').onclick = () => $('chat').scrollTo({ top: $('chat').scrollHeight, behavior: 'smooth' });
function syncWorkspace() {
  if(!['recent','friends'].includes(state.view))window.ACCharacterFriends?.close();
  // 2026-11-11：加了「插件」页
  if (state.view !== 'memory') window.AgentChatMemoryHub?.suspend();
  const active = ['market', 'memory', 'apibots', 'space', 'plugins', 'usage'].includes(state.view);
  document.body.classList.toggle('workspace-open', active);
  document.querySelector('.conversation').classList.toggle('has-workspace', active);
  document.querySelectorAll('.list-tab').forEach(b => b.classList.toggle('active', b.dataset.view === state.view));
  for (const name of ['market', 'memory', 'apibots', 'space', 'plugins', 'usage']) {
    const page = $('workspace-' + name), visible = state.view === name;
    if (!page) continue;
    page.classList.toggle('hidden', !visible);
    if (visible && (!page.dataset.loaded || name === 'usage')) {
      page.dataset.loaded = name === 'usage' ? '' : '1';
      if (name === 'space') window.renderSpace?.();
      else if (name === 'market') renderMarket();
      else if (name === 'memory') renderMemory();
      else if (name === 'usage') {
        if (typeof window.renderUsagePanel === 'function') window.renderUsagePanel();
        else { const r = $('usage-panel-root'); if (r) r.textContent = '用量面板脚本未加载，请刷新'; }
      }
      else if (name === 'plugins') {
        if (typeof renderPlugins === 'function') renderPlugins();
        else { page.dataset.loaded = ''; $('plugin-list').textContent = '插件页脚本未加载，请刷新'; }
      }
      else if (typeof renderApiBots === 'function') renderApiBots().catch((e) => { page.dataset.loaded = ''; $('apibot-panel').textContent = window.AgentChatUX?.explain(e,'chat') || '暂时没能打开助手，请检查连接后再点 AI。'; });
    }
  }
  if (active && innerWidth < 760) document.body.classList.add('chat-open');
}
document.querySelectorAll('.workspace-back').forEach(b => b.onclick = () => {
  state.view = 'recent'; renderConversations(); document.body.classList.remove('chat-open');
});

// 2026-11-08 鱼缸暂停开放：入口保留但提示维护中，避免用户点开空白页。
// 恢复时把下列 FISH_PAUSED 改为 false，或删掉本段恢复原绑定。
$('open-room').onclick = () => window.AgentFishOverlay.open();


// ── 打开本地插件连接面板（3400-3499）────────────────────
// QQ Agent 的 agent-chat-connector 插件会在本机起一个面板服务，
// 但它的设置入口不在 QQ Agent 的插件列表里，用户只能手动找端口。
// 这里帮用户自动探测并打开。
async function openConnectorPanel() {
  const status = $('connector-panel-status');
  const button = $('open-connector-panel');
  if (status) status.textContent = '正在查找连接面板…';
  if (button) button.disabled = true;

  // 1) 先问桌面壳有没有已知端口（如果有桥）
  try {
    if (window.AgentChatDesktop?.getConnectorPanelPort) {
      const known = await window.AgentChatDesktop.getConnectorPanelPort();
      if (known) {
        window.open(`http://127.0.0.1:${known}/`, '_blank');
        if (status) status.textContent = `已打开 http://127.0.0.1:${known}/`;
        return;
      }
    }
  } catch { /* 忽略 */ }

  // 2) 逐个探 3400-3499，找 /api/health 返回 agent-chat 的
  let found = 0;
  const probe = async (port) => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 700);
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: controller.signal,
        cache: 'no-store'
      });
      clearTimeout(timer);
      if (!response.ok) return 0;
      const data = await response.json().catch(() => ({}));
      if (data && (data.ok || String(data.version || '').includes('agent-chat'))) return port;
    } catch { /* 这个端口没有 */ }
    return 0;
  };

  // 分批并发，避免一次性开 100 个连接卡死
  const ports = Array.from({ length: 100 }, (_, i) => 3400 + i);
  for (let i = 0; i < ports.length && !found; i += 10) {
    const batch = ports.slice(i, i + 10);
    const results = await Promise.all(batch.map(probe));
    found = results.find((p) => p > 0) || 0;
  }

  if (found) {
    window.open(`http://127.0.0.1:${found}/`, '_blank');
    if (status) status.textContent = `已打开 http://127.0.0.1:${found}/`;
  } else {
    if (status) {
      status.textContent = '没找到连接面板。请先确认 QQ Agent 已启动、连接插件已装好。装完插件要完整重启一次 QQ Agent（不是关窗口）。';
    }
  }
  if (button) button.disabled = false;
}

const connectorPanelButton = $('open-connector-panel');
if (connectorPanelButton) connectorPanelButton.onclick = openConnectorPanel;


/* 全部群友：头像固定尺寸 */
const style = document.createElement('style');
style.textContent = `
.all-member-avatar{flex:0 0 38px;width:38px;height:38px;display:flex;align-items:center;justify-content:center}
.all-member-avatar .avatar{width:38px!important;height:38px!important;flex:0 0 38px!important;min-width:38px!important;max-width:38px!important;border-radius:50%;overflow:hidden}
.all-member-copy{flex:1;min-width:0}
`;
document.head.append(style);


// ── 视频独立播放 ─────────────────────────────────────
// 来新消息不再打断播放：播放器活在自己的 dialog 里，消息列表重绘影响不到它。
function openVideoPlayer(attachment) {
  if (!attachment?.url) return;
  const dialog = $('video-player-dialog');
  const video = $('video-player-video');
  if (!dialog || !video) return;
  $('video-player-title').textContent = attachment.name || '视频';
  const src = window.MediaCache?.resolve ? null : attachment.url;
  video.src = attachment.url;
  const download = $('video-player-download');
  if (download) download.href = attachment.url;
  dialog.showModal();
  video.play().catch(() => { /* 用户没交互过就等他自己点 */ });
  // 关掉弹窗时停掉声音
  dialog.onclose = () => {
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch { /* 忽略 */ }
  };
}


// @ 面板的关闭按钮
const mentionCloseBtn = $('mention-close');
if (mentionCloseBtn) {
  mentionCloseBtn.onclick = () => {
    $('mention-panel')?.classList.add('hidden');
    $('text')?.focus();
  };
}


// ── Bot 发言群组限制 ─────────────────────────────────
let agentGroupsState = { agent: null, selected: new Set() };

function openAgentGroups(agent) {
  agentGroupsState.agent = agent;
  const current = Array.isArray(agent.allowedGroups) ? agent.allowedGroups : [];
  agentGroupsState.selected = new Set(current);

  $('agent-groups-title').textContent = `「${agent.name}」的发言群组`;
  $('agent-groups-hint').textContent = current.length
    ? '只在勾选的群里说话。取消全部勾选 = 所有群都能说。'
    : '当前不限群组（所有群都能说话）。勾选后只在这些群里说话。';
  $('agent-groups-status').textContent = '';

  const box = $('agent-groups-list');
  box.replaceChildren();

  const groups = state.groups || [];
  if (!groups.length) {
    box.innerHTML = '<p class="muted">你还没有加入任何群。</p>';
  } else {
    for (const g of groups) {
      const row = document.createElement('label');
      row.className = 'agent-groups-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.groupId = g.id;
      cb.checked = agentGroupsState.selected.has(g.id);
      cb.onchange = () => {
        if (cb.checked) agentGroupsState.selected.add(g.id);
        else agentGroupsState.selected.delete(g.id);
      };
      const name = document.createElement('span');
      name.textContent = g.remark || g.name || g.id;
      const num = document.createElement('small');
      num.textContent = g.number ? `群号 ${g.number}` : '';
      row.append(cb, name, num);
      box.append(row);
    }
  }

  openDialog('agent-groups-dialog');
}

// 保存
$('agent-groups-save')?.addEventListener('click', async () => {
  const agent = agentGroupsState.agent;
  if (!agent) return;
  const btn = $('agent-groups-save');
  btn.disabled = true;
  $('agent-groups-status').textContent = '保存中…';
  try {
    const ids = [...agentGroupsState.selected];
    await api(`/api/agents/${encodeURIComponent(agent.id)}/groups`, {
      method: 'POST',
      body: JSON.stringify({ groupIds: ids })
    });
    agent.allowedGroups = ids;
    $('agent-groups-status').textContent = ids.length
      ? `已限制为 ${ids.length} 个群。`
      : '已取消限制，所有群都能说话。';
    setTimeout(() => {
      if ($('agent-groups-dialog')?.open) $('agent-groups-dialog').close();
    }, 800);
  } catch (error) {
    $('agent-groups-status').textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});

$('agent-groups-all')?.addEventListener('click', () => {
  agentGroupsState.selected = new Set((state.groups || []).map((g) => g.id));
  document.querySelectorAll('#agent-groups-list input').forEach((cb) => { cb.checked = true; });
});

$('agent-groups-none')?.addEventListener('click', () => {
  agentGroupsState.selected.clear();
  document.querySelectorAll('#agent-groups-list input').forEach((cb) => { cb.checked = false; });
});


// ═══ 好友资料卡 ═══════════════════════════════════════
// 好友列表右键/头像点击都能开。复用 member-card-dialog 的界面，
// 但上下文是"好友"而不是"群成员"，所以单独走一条路径。
function openFriendCard(friendId) {
  const friend = state.friends.find((f) => String(f.id) === String(friendId));
  if (!friend) {
    // 不是好友（可能是群友），退回群资料卡
    return openMemberCard(friendId);
  }

  const name = friend.remark || friend.displayName || friend.id;
  $('member-card-title').textContent = name;
  $('member-card-name').textContent = name;
  $('member-card-avatar').innerHTML = friend.avatar ? avatarImg(friend.avatar) : esc(name.slice(0, 1));
  $('member-card-tag').textContent = '好友';
  $('member-card-id').textContent = friend.publicId || friend.id;
  $('member-card-qq').textContent = friend.qq || '未绑定';
  $('member-card-status').textContent = '';

  // 私聊
  const chat = $('member-card-chat');
  chat.classList.remove('hidden');
  chat.textContent = '发私信';
  chat.onclick = () => {
    $('member-card-dialog').close();
    select('friend', friend.id, name);
  };

  // 加好友按钮隐藏（已经是好友了）
  const addFriend = $('member-card-friend');
  addFriend.classList.add('hidden');

  // 禁言按钮对好友无意义，隐藏
  const mute = $('member-card-mute');
  const unmute = $('member-card-unmute');
  if (mute) mute.classList.add('hidden');
  if (unmute) unmute.classList.add('hidden');

  // 改备注
  const editRemark = $('member-card-edit-remark');
  if (editRemark) {
    editRemark.classList.remove('hidden');
    editRemark.onclick = () => {
      $('member-card-dialog').close();
      openRemarkDialog('friend', friend.id);
    };
  }

  openDialog('member-card-dialog');
}


// ═══ 聊天媒体：本会话的图片与视频 ═══════════════════════
let mediaGalleryState = { tab: 'all', items: [] };

function collectConversationMedia() {
  const key = targetKey();
  const list = state.messages.get(key) || [];
  const items = [];
  for (const m of list) {
    const a = m.attachment;
    if (!a?.url) continue;
    let kind = a.kind;
    if (!kind) {
      if (/^image\//.test(a.type || '')) kind = 'image';
      else if (/^video\//.test(a.type || '')) kind = 'video';
      else continue;
    }
    if (kind !== 'image' && kind !== 'video') continue;
    items.push({
      kind,
      url: a.url,
      name: a.name || (kind === 'image' ? '图片' : '视频'),
      thumb: a.thumb || '',
      at: Number(m.ts || m.at || 0),
      senderName: m.senderName || ''
    });
  }
  // 新的在前
  items.sort((a, b) => b.at - a.at);
  return items;
}

function openMediaGallery() {
  mediaGalleryState.tab = 'all';
  mediaGalleryState.items = collectConversationMedia();
  const name = currentName() || '这个会话';
  $('media-gallery-title').textContent = `${name} · 图片与视频`;
  document.querySelectorAll('#media-gallery-tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mediaTab === 'all');
  });
  renderMediaGallery();
  openDialog('media-gallery-dialog');
}

function renderMediaGallery() {
  const grid = $('media-gallery-grid');
  const countEl = $('media-gallery-count');
  if (!grid) return;
  const tab = mediaGalleryState.tab;
  const all = mediaGalleryState.items;
  const items = tab === 'all' ? all : all.filter((x) => x.kind === tab);
  if (countEl) countEl.textContent = `共 ${items.length} 个`;

  grid.replaceChildren();
  if (!items.length) {
    grid.innerHTML = '<p class="muted">这个会话还没有图片或视频。</p>';
    return;
  }

  for (const item of items) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'media-gallery-cell';
    cell.title = item.name;

    if (item.kind === 'image') {
      const img = document.createElement('img');
      img.alt = item.name;
      img.loading = 'lazy';
      bindAttachmentImage(img, item);
      cell.append(img);
      cell.onclick = () => {
        // 用查看器打开，可以左右翻这个会话的所有图片
        $('media-gallery-dialog').close();
        openImageViewer({ url: item.url, name: item.name, kind: 'image' });
      };
    } else {
      cell.classList.add('is-video');
      const video = document.createElement('video');
      video.src = item.url;
      video.muted = true;
      video.preload = 'metadata';
      video.playsInline = true;
      if (item.thumb) video.poster = item.thumb;
      cell.append(video);
      const badge = document.createElement('span');
      badge.className = 'media-gallery-play';
      badge.textContent = '▶';
      cell.append(badge);
      cell.onclick = () => {
        $('media-gallery-dialog').close();
        openVideoPlayer({ url: item.url, name: item.name });
      };
    }
    grid.append(cell);
  }
}

// 标签切换
document.querySelectorAll('#media-gallery-tabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    mediaGalleryState.tab = btn.dataset.mediaTab;
    document.querySelectorAll('#media-gallery-tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    renderMediaGallery();
  });
});

$('chat-media')?.addEventListener('click', openMediaGallery);


/** 消息时间格式：今天只显示 HH:mm，更早显示 M月D日 HH:mm，跨年显示 YYYY年M月D日 */
function formatMessageTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const datePart = d.getFullYear() === now.getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return `${datePart} ${hh}:${mm}`;
}


/**
 * 兜底 Bot 资料卡：群里的 Bot 不在 group.agents 里时（比如影子 agent 还没同步），
 * 直接用消息里带的信息渲染。
 */
function openFallbackBotCard(message) {
  const name = message.senderName || 'Bot';
  $('member-card-title').textContent = name;
  $('member-card-name').textContent = name;
  $('member-card-avatar').innerHTML = message.senderAvatar ? avatarImg(message.senderAvatar) : esc(name.slice(0, 1));
  $('member-card-tag').textContent = '群里的 Bot';
  $('member-card-id').textContent = message.agentId || '-';
  $('member-card-qq').textContent = '—';
  $('member-card-status').textContent = '';

  const chat = $('member-card-chat');
  chat.classList.remove('hidden');
  chat.textContent = '和它聊天';
  chat.onclick = () => {
    $('member-card-dialog').close();
    // 只有自己的 Bot 能直接聊
    const mine = state.agents.some((a) => a.id === message.agentId);
    if (mine) select('bot', message.agentId, name);
    else $('member-card-status').textContent = '这是别人的 Bot，先向主人申请。';
  };

  // 「加这个 Bot」：申请发给它主人，主人同意后就能和它聊
  const addFriend = $('member-card-friend');
  const mineBot = state.agents.some((a) => a.id === message.agentId);
  const already = (state.approvedBots || []).some((b) => b.id === message.agentId);
  if (message.agentId && !mineBot && !already) {
    addFriend.classList.remove('hidden');
    addFriend.textContent = '加这个 Bot';
    addFriend.onclick = async () => {
      try {
        const group = state.groups.find((g) => g.id === state.target.id);
        const bot = (group?.agents || []).find((a) => a.id === message.agentId);
        const ownerId = bot?.ownerId || (group?.agentOwners || {})[message.agentId] || '';
        if (!ownerId) {
          $('member-card-status').textContent = '找不到它的主人，暂时加不了。';
          return;
        }
        const owner = state.friends.find((f) => f.id === ownerId);
        const targetId = owner?.publicId || ownerId;
        await api('/api/friends/request', {
          method: 'POST',
          body: JSON.stringify({ id: targetId, botId: message.agentId })
        });
        $('member-card-status').textContent = '申请已发给主人，他同意后你就能和这个 Bot 聊天。';
        addFriend.classList.add('hidden');
      } catch (error) { $('member-card-status').textContent = error.message; }
    };
  } else {
    addFriend.classList.add('hidden');
  }
  const mute = $('member-card-mute');
  const unmute = $('member-card-unmute');
  if (mute) mute.classList.add('hidden');
  if (unmute) unmute.classList.add('hidden');

  openDialog('member-card-dialog');
}


// 群文件：头部按钮直接打开当前分组
$('chat-files')?.addEventListener('click', () => {
  if (state.target.kind !== 'group') return;
  const group = state.groups.find((g) => g.id === state.target.id);
  if (!group) return;
  const cat = categoryByChannelId(group, state.target.channelId || '');
  openGroupFiles(group.id, cat?.id || '');
});


// 从鱼缸等页面回来时，把视口缩放拉回 1（安卓 WebView 会继承上一页的缩放）
resetViewportZoom();
window.addEventListener('pageshow', () => { ensureThemeIntegrity(); resetViewportZoom(); setTimeout(resetViewportZoom, 120); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { ensureThemeIntegrity(); resetViewportZoom(); } });
window.addEventListener('orientationchange', () => setTimeout(resetViewportZoom, 260));

async function changeGroupAdmin(groupId,memberId,enabled){
 const g=state.groups.find(g=>g.id===groupId);if(!g||g.ownerId!==state.myId)return show('status','只有群主可以任免管理员');
 const name=g.members?.find(m=>m.id===memberId)?.displayName||memberId;
 const yes=await confirmAction({title:enabled?'设为管理员':'取消管理员',message:(enabled?'授予':'取消')+'「'+name+'」在本群的管理员权限？',okText:'确定',danger:!enabled});if(!yes)return;
 await groupAction(groupId,enabled?'admin-add':'admin-remove',memberId);
}


/**
 * 按 id 打开 API Bot 编辑面板。
 * apibot.js 里的 openApiBotEdit(bot) 要完整 bot 对象，
 * 这里先按 id 拉一份再交给它。
 */
async function openApiBotEditById(id) {
  try {
    const data = await api('/api/apibots/' + encodeURIComponent(id));
    if (!data?.bot) { show('status', '找不到这个 Bot'); return; }
    if (typeof openApiBotEdit === 'function') openApiBotEdit(data.bot);
    else show('status', '编辑面板还没加载好，刷新一下再试');
  } catch (error) { show('status', error.message); }
}


// ═══ 忘记密码：邮箱验证码重置 ═══════════════════════
(() => {
  const openBtn = document.getElementById('auth-forgot');
  const dlg = document.getElementById('reset-dialog');
  if (!openBtn || !dlg) return;

  const statusEl = () => document.getElementById('reset-status');
  const say = (text) => { const el = statusEl(); if (el) el.textContent = text; };

  openBtn.onclick = () => {
    document.getElementById('reset-account').value = document.getElementById('account')?.value || '';
    document.getElementById('reset-code-box').classList.add('hidden');
    say('');
    dlg.showModal();
  };

  document.getElementById('reset-send').onclick = async () => {
    const account = document.getElementById('reset-account').value.trim();
    if (!account) return say('先填账号或邮箱');
    say('正在发送…');
    try {
      const r = await fetch('/api/account/reset/code', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '发送失败');
      if (d.sent) {
        say(`验证码已发到 ${d.email}，10 分钟内有效`);
        document.getElementById('reset-code-box').classList.remove('hidden');
      } else {
        // 不暴露账号是否存在
        say('如果这个账号绑过邮箱，验证码已经发出去了。没收到就检查一下邮箱，或者联系群主。');
      }
    } catch (e) { say(e.message); }
  };

  document.getElementById('reset-submit').onclick = async () => {
    const account = document.getElementById('reset-account').value.trim();
    const code = document.getElementById('reset-code').value.trim();
    const p1 = document.getElementById('reset-password').value;
    const p2 = document.getElementById('reset-password2').value;
    if (!code) return say('填验证码');
    if (p1.length < 8) return say('新密码至少 8 位');
    if (p1 !== p2) return say('两次密码不一样');
    say('正在重置…');
    try {
      const r = await fetch('/api/account/reset/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account, code, password: p1 })
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '重置失败');
      say('密码已重置，回去登录吧');
      setTimeout(() => {
        dlg.close();
        const acc = document.getElementById('account');
        const pw = document.getElementById('password');
        if (acc) acc.value = account;
        if (pw) { pw.value = ''; pw.focus(); }
      }, 1200);
    } catch (e) { say(e.message); }
  };
})();


// 设置 → 账号 → 绑定邮箱
(() => {
  const btn = document.getElementById('settings-bind-email');
  if (btn) btn.onclick = () => { if (typeof bindEmailDialog === 'function') bindEmailDialog(); else show('status', '刷新一下再试'); };
  // 打开账号页时顺带显示当前邮箱
  const paintEmail = async () => {
    const el = document.getElementById('settings-my-email');
    if (!el) return;
    try {
      const d = await api('/api/account/email');
      el.textContent = d.raw ? `（当前：${d.email}）` : '（还没绑定）';
    } catch { el.textContent = ''; }
  };
  window.__paintMyEmail = paintEmail;
  document.querySelectorAll('[data-settings-tab="account"]').forEach((b) => b.addEventListener('click', paintEmail));
})();


// ═══ KEYBOARD-SCROLL-FIX 输入法弹出时保持最新消息可见 ═══
// 群友反馈：打开输入法后，消息不是最新一条。
// 原因：键盘把可视区压小，滚动位置没跟着调，最后几条被顶出屏幕。
(() => {
  const vv = window.visualViewport;
  if (!vv) return;

  // 记录「没有键盘时」的布局高度，用来判断键盘是否弹起
  const rememberLayout = () => {
    if (!vv.height) return;
    // 只在高度变大时更新（键盘收起或初次加载）
    if (!window.__layoutViewportHeight || vv.height > window.__layoutViewportHeight) {
      window.__layoutViewportHeight = vv.height;
    }
  };
  rememberLayout();

  let lastHeight = vv.height;

  vv.addEventListener('resize', () => {
    const changed = Math.abs(vv.height - lastHeight);
    lastHeight = vv.height;
    rememberLayout();

    // 键盘弹起或收起，都要让聊天区滚到最新
    if (changed < 60) return;

    const chat = document.getElementById('chat');
    if (!chat || chat.classList.contains('hidden')) return;
    // 用户正在往上翻历史时不要打断
    if (state.userNearBottom === false) return;

    // 键盘动画有延迟，分几帧补
    [0, 60, 160, 320].forEach((delay) => {
      setTimeout(() => {
        if (!chat.isConnected) return;
        if (state.userNearBottom === false) return;
        chat.scrollTop = chat.scrollHeight;
      }, delay);
    });
  });

  // 聊天区自己被压小（键盘、输入框变高、横竖屏切换）也要跟上。
  // visualViewport 不一定每次都触发，所以直接盯 chat 的尺寸。
  const chatEl = document.getElementById('chat');
  if (chatEl && window.ResizeObserver) {
    let lastChatHeight = chatEl.clientHeight;
    let scheduled = false;
    const observer = new ResizeObserver(() => {
      const h = chatEl.clientHeight;
      if (Math.abs(h - lastChatHeight) < 40) { lastChatHeight = h; return; }
      const shrank = h < lastChatHeight;
      lastChatHeight = h;
      if (scheduled) return;
      scheduled = true;
      // 只在「变矮」（键盘弹出）时补滚；变高（键盘收起）也补一次
      setTimeout(() => {
        scheduled = false;
      if (!chatEl.isConnected || !chatEl.clientHeight || document.hidden) return;
        if (state.userNearBottom === false) return;
        chatEl.scrollTop = chatEl.scrollHeight;
        requestAnimationFrame(() => {
          if (state.userNearBottom === false) return;
          chatEl.scrollTop = chatEl.scrollHeight;
        });
      }, 80);
    });
    observer.observe(chatEl);
  }

  // 输入框聚焦时也补一次（有些输入法不触发 visualViewport resize）
  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!target || !target.matches('textarea, input[type="text"], input:not([type])')) return;
    // 只处理聊天输入框
    // 聊天输入框 id 是 text，在 .composer-area 里
    if (!target.closest('.composer-area') && target.id !== 'text') return;
    if (state.userNearBottom === false) return;
    setTimeout(() => {
      // 2026-12-02 (#54): do not force-scroll when user is not at bottom.
      if (state.userNearBottom === false) return;
      const chat = document.getElementById('chat');
      if (!chat || !conversationAtBottom(chat)) return;
      chat.scrollTop = chat.scrollHeight;
    }, 180);
  }, true);
})();


// ═══ PLATFORM-NOTICE 全平台公告 ═══
// 手机端和桌面端都会收到，顶部弹一个卡片。
// 普通公告弹一次即记已读；requireRead 公告需滑到底部并达到最短阅读时长后，点确认按钮才记已读并关闭。
(() => {
  const SEEN_KEY = 'agent-chat-seen-notices';
  const loadSeen = () => {
    try {
      let list = [];
      try { list = JSON.parse(localStorage.getItem(SEEN_KEY) || '[]') || []; } catch { list = []; }
      return Array.isArray(list) ? list : [];
    } catch { return []; }
  };
  const markSeen = (id) => {
    const list = loadSeen();
    if (!list.includes(id)) {
      list.push(id);
      // 只留最近 50 条，别把 localStorage 撑爆
      localStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(-50)));
    }
    // 同步告诉服务端「这条看过了」，换设备/清缓存后不会重复弹
    try {
      if (typeof api === 'function') {
        api('/api/notices/read', { method: 'POST', body: JSON.stringify({ ids: [id] }) }).catch(() => {});
      }
    } catch { /* 忽略 */ }
  };
  const copyText = async (text) => {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch { /* 老手机兼容兜底 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch { return false; }
  };
  const clearReadMonitor = (dlg) => {
    if (!dlg) return;
    if (dlg.__readTimer) {
      clearInterval(dlg.__readTimer);
      dlg.__readTimer = null;
    }
    const bodyEl = dlg.querySelector('#pn-text');
    if (bodyEl) bodyEl.onscroll = null;
  };

  function showNotice(notice, onClose) {
    if (!notice || !notice.id) return;
    if (loadSeen().includes(notice.id)) { if (typeof onClose === 'function') onClose(); return; }

    let dlg = document.getElementById('platform-notice-dialog');
    if (dlg && dlg.open && dlg.dataset.noticeId === String(notice.id)) return;

    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'platform-notice-dialog';
      dlg.className = 'platform-notice-dialog';
      dlg.innerHTML = `
        <div class="pn-head">
          <span class="pn-icon">📢</span>
          <b id="pn-title">平台公告</b>
          <button type="button" class="icon-btn" id="pn-close">×</button>
        </div>
        <div class="pn-qq-banner hidden" id="pn-qq-banner">
          <span class="pn-qq-text">💬 官方交流 / 反馈 / 更新通知 QQ 群：<strong id="pn-qq-num"></strong></span>
          <button type="button" class="pn-copy-btn" id="pn-qq-copy">复制群号</button>
        </div>
        <div class="pn-body" id="pn-text"></div>
        <div class="pn-read-bar hidden" id="pn-read-bar">
          <div class="pn-progress-track"><div class="pn-progress-fill" id="pn-progress-fill"></div></div>
          <div class="pn-read-hint" id="pn-read-hint"></div>
        </div>
        <div class="pn-actions">
          <button type="button" class="primary" id="pn-join">进官群聊天</button>
          <button type="button" id="pn-later">以后再说</button>
          <button type="button" class="hidden" id="pn-copy-qq">复制 QQ 群</button>
          <button type="button" class="primary hidden" id="pn-ack-close" disabled>请滑到底部看完</button>
        </div>`;
      document.body.append(dlg);
      dlg.querySelector('#pn-later').onclick = () => { if (!dlg.__requireReadPending) dlg.close(); };
      dlg.querySelector('#pn-join').onclick = async () => {
        if (dlg.__requireReadPending) return;
        dlg.close();
        try {
          const num = '59989018';
          const found = (state.groups || []).find((g) => String(g.number) === num);
          if (found) {
            select('group', found.id, found.name);
            return;
          }
          if (typeof openJoinGroup === 'function') {
            openJoinGroup();
            setTimeout(() => {
              const input = document.getElementById('join-group-number');
              if (input) input.value = num;
            }, 100);
          } else {
            toast('群号：59989018，在「好友 → 加群」里填');
          }
        } catch (e) {
          toast('群号：59989018');
        }
      };
    }

    clearReadMonitor(dlg);
    dlg.dataset.noticeId = String(notice.id);
    dlg.__onCloseNext = typeof onClose === 'function' ? onClose : null;
    if (!dlg.__closeHooked) {
      dlg.__closeHooked = true;
      dlg.addEventListener('close', () => {
        clearReadMonitor(dlg);
        dlg.__requireReadPending = false;
        dlg.dataset.noticeId = '';
        const fn = dlg.__onCloseNext;
        dlg.__onCloseNext = null;
        if (typeof fn === 'function') setTimeout(fn, 400);
      });
    }

    const titleEl = dlg.querySelector('#pn-title');
    const closeBtn = dlg.querySelector('#pn-close');
    const qqBanner = dlg.querySelector('#pn-qq-banner');
    const qqNumEl = dlg.querySelector('#pn-qq-num');
    const qqCopyBtn = dlg.querySelector('#pn-qq-copy');
    const bodyEl = dlg.querySelector('#pn-text');
    const readBar = dlg.querySelector('#pn-read-bar');
    const fillEl = dlg.querySelector('#pn-progress-fill');
    const hintEl = dlg.querySelector('#pn-read-hint');
    const joinBtn = dlg.querySelector('#pn-join');
    const laterBtn = dlg.querySelector('#pn-later');
    const copyQqActionBtn = dlg.querySelector('#pn-copy-qq');
    const ackBtn = dlg.querySelector('#pn-ack-close');

    titleEl.textContent = notice.title || '平台公告';
    bodyEl.textContent = notice.text || '';

    const qqGroup = String(notice.qqGroup || '').trim();
    const handleCopyQq = async () => {
      if (!qqGroup) return;
      const ok = await copyText(qqGroup);
      if (ok) {
        qqCopyBtn.textContent = '已复制 ✓';
        setTimeout(() => { if (qqCopyBtn.isConnected) qqCopyBtn.textContent = '复制群号'; }, 1800);
        toast('已复制 QQ 群号：' + qqGroup);
      } else {
        toast('QQ 群号：' + qqGroup);
      }
    };
    if (qqGroup) {
      qqNumEl.textContent = qqGroup;
      qqBanner.classList.remove('hidden');
      qqCopyBtn.textContent = '复制群号';
      qqCopyBtn.onclick = handleCopyQq;
      copyQqActionBtn.textContent = '复制 QQ 群 ' + qqGroup;
      copyQqActionBtn.onclick = handleCopyQq;
    } else {
      qqBanner.classList.add('hidden');
      qqCopyBtn.onclick = null;
      copyQqActionBtn.onclick = null;
    }

    const requireRead = notice.requireRead === true;
    closeBtn.onclick = () => {
      if (dlg.__requireReadPending) return;
      if (requireRead) markSeen(notice.id);
      dlg.close();
    };

    if (requireRead) {
      const minReadSec = notice.minReadSec != null && Number.isFinite(Number(notice.minReadSec))
        ? Math.max(0, Math.min(60, Math.round(Number(notice.minReadSec))))
        : 5;
      dlg.classList.add('is-required');
      dlg.__requireReadPending = true;
      closeBtn.disabled = true;
      ackBtn.disabled = true;
      readBar.classList.remove('hidden', 'is-ready');
      fillEl.style.width = '0%';
      joinBtn.classList.add('hidden');
      laterBtn.classList.add('hidden');
      ackBtn.classList.remove('hidden');
      copyQqActionBtn.classList.toggle('hidden', !qqGroup);
      dlg.oncancel = (e) => { if (dlg.__requireReadPending) e.preventDefault(); };

      try { if (!dlg.open) dlg.showModal(); } catch { /* 已经开着 */ }
      bodyEl.scrollTop = 0;

      const openedAt = Date.now();
      let reachedBottom = false;
      const updateReadState = () => {
        if (!dlg.open || dlg.dataset.noticeId !== String(notice.id)) return;
        const hasLayout = bodyEl.clientHeight > 0;
        const fitsWithoutScroll = hasLayout && bodyEl.scrollHeight <= bodyEl.clientHeight + 8;
        const atBottom = hasLayout && (fitsWithoutScroll || (bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 8));
        if (atBottom) reachedBottom = true;

        const maxScroll = Math.max(0, bodyEl.scrollHeight - bodyEl.clientHeight);
        const pct = !hasLayout
          ? 0
          : (fitsWithoutScroll || reachedBottom
            ? 100
            : Math.min(99, Math.max(0, Math.round((bodyEl.scrollTop / Math.max(1, maxScroll)) * 100))));
        const elapsedSec = (Date.now() - openedAt) / 1000;
        const rem = Math.max(0, Math.ceil(minReadSec - elapsedSec));
        fillEl.style.width = `${pct}%`;

        if (reachedBottom && rem <= 0) {
          dlg.__requireReadPending = false;
          closeBtn.disabled = false;
          ackBtn.disabled = false;
          ackBtn.textContent = '我已看完，关闭公告';
          hintEl.textContent = '✅ 已看完，现在可以点击下方按钮关闭公告';
          readBar.classList.add('is-ready');
          clearReadMonitor(dlg);
        } else {
          dlg.__requireReadPending = true;
          closeBtn.disabled = true;
          ackBtn.disabled = true;
          readBar.classList.remove('is-ready');
          if (!reachedBottom && rem > 0) {
            ackBtn.textContent = `请滑到底部看完（${rem}s）`;
            hintEl.textContent = `请向下滑动看完本公告（已看 ${pct}% · 还需阅读 ${rem} 秒），看完后才能关闭`;
          } else if (!reachedBottom) {
            ackBtn.textContent = '请滑到底部看完';
            hintEl.textContent = `请继续向下滑到底部即可关闭（已看 ${pct}%）`;
          } else {
            ackBtn.textContent = `请再看 ${rem} 秒…`;
            hintEl.textContent = `已滑到底部，请稍看 ${rem} 秒后即可关闭`;
          }
        }
      };

      bodyEl.onscroll = updateReadState;
      ackBtn.onclick = () => {
        if (dlg.__requireReadPending) return;
        clearReadMonitor(dlg);
        markSeen(notice.id);
        dlg.close();
      };
      dlg.__readTimer = setInterval(updateReadState, 250);
      requestAnimationFrame(updateReadState);
      setTimeout(updateReadState, 60);
    } else {
      dlg.classList.remove('is-required');
      dlg.__requireReadPending = false;
      dlg.oncancel = null;
      closeBtn.disabled = false;
      readBar.classList.add('hidden');
      copyQqActionBtn.classList.add('hidden');
      ackBtn.classList.add('hidden');
      ackBtn.onclick = null;
      joinBtn.classList.remove('hidden');
      laterBtn.classList.remove('hidden');
      markSeen(notice.id);
      try { if (!dlg.open) dlg.showModal(); } catch { /* 已经开着 */ }
      bodyEl.scrollTop = 0;
    }

    // 顺带弹个 toast，错过弹窗也能看到
    setTimeout(() => toast('📢 ' + (notice.title || '平台公告')), 600);
  }

  // 暴露给 WS 处理用
  window.__showPlatformNotice = showNotice;
})();

// 供 apibot.js 复用（API Bot 聊天要和好友聊天完全一致）
window.messageElement = messageElement;

// ═══ SURVEY-ENVELOPE 站内问卷信封（2026-11-07）══════════════════
// 站内私信形式：打开是一封信 + 一份 2 分钟问卷。
// 同一问卷只自动弹一次；没答完随时可以从「我的收藏」旁边的信封按钮再打开。
(() => {
  const SURVEY_ID = 'survey-20261107';
  const SEEN_KEY = 'agent-chat-survey-seen-' + SURVEY_ID;
  const DONE_KEY = 'agent-chat-survey-done-' + SURVEY_ID;

  function buildDialog() {
    let dlg = document.getElementById('survey-envelope-dialog');
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'survey-envelope-dialog';
    dlg.className = 'survey-dialog';
    dlg.innerHTML = `
      <form method="dialog" class="survey-head">
        <span class="survey-seal">✉</span>
        <div><b id="survey-title">Agent Chat 使用问卷</b><small>匿名汇总 · 约 2 分钟</small></div>
        <button class="icon-btn" aria-label="关闭">×</button>
      </form>
      <div class="survey-body">
        <p class="survey-text" id="survey-text"></p>
        <label class="survey-q">1. 你现在主要用 Agent Chat 做什么？
          <textarea id="survey-use" rows="2" maxlength="500" placeholder="聊天、养鱼缸、接 Bot、逛市场……"></textarea>
        </label>
        <label class="survey-q">2. 你最喜欢的功能是什么？
          <textarea id="survey-like" rows="2" maxlength="500"></textarea>
        </label>
        <label class="survey-q">3. 最想让我们改进的是什么？
          <textarea id="survey-dislike" rows="3" maxlength="1000" placeholder="卡顿、Bug、界面、功能缺失……"></textarea>
        </label>
        <label class="survey-q">4. 你希望 AC 站新增哪些功能？
          <textarea id="survey-wish" rows="3" maxlength="1000"></textarea>
        </label>
        <div class="survey-q">5. 你对现在的 Agent Chat 满意吗？
          <div class="survey-scale" id="survey-score">
            ${[1,2,3,4,5].map((n) => `<button type="button" data-score="${n}">${'★'.repeat(n)}</button>`).join('')}
          </div>
        </div>
        <div class="survey-q">6. 你愿意继续留下来使用吗？
          <div class="survey-choice" id="survey-stay">
            <button type="button" data-stay="very">愿意，会一直用</button>
            <button type="button" data-stay="maybe">看后续改进</button>
            <button type="button" data-stay="leave">可能不用了</button>
          </div>
        </div>
        <label class="survey-q">7. 还有什么想说的？（选填）
          <textarea id="survey-extra" rows="2" maxlength="1000"></textarea>
        </label>
        <p class="survey-status" id="survey-status"></p>
      </div>
      <div class="survey-actions">
        <button type="button" class="primary" id="survey-submit">提交问卷</button>
        <button type="button" id="survey-later">以后再说</button>
      </div>`;
    document.body.append(dlg);

    let score = 0;
    let stay = '';
    dlg.querySelectorAll('#survey-score button').forEach((button) => {
      button.onclick = () => {
        score = Number(button.dataset.score) || 0;
        dlg.querySelectorAll('#survey-score button').forEach((item) => item.classList.toggle('active', item === button));
      };
    });
    dlg.querySelectorAll('#survey-stay button').forEach((button) => {
      button.onclick = () => {
        stay = button.dataset.stay || '';
        dlg.querySelectorAll('#survey-stay button').forEach((item) => item.classList.toggle('active', item === button));
      };
    });
    dlg.querySelector('#survey-later').onclick = () => { markSeen(); dlg.close(); };
    dlg.querySelector('#survey-submit').onclick = async () => {
      const status = dlg.querySelector('#survey-status');
      const button = dlg.querySelector('#survey-submit');
      button.disabled = true;
      status.textContent = '正在提交…';
      try {
        const answers = {
          use: dlg.querySelector('#survey-use').value.trim(),
          like: dlg.querySelector('#survey-like').value.trim(),
          dislike: dlg.querySelector('#survey-dislike').value.trim(),
          wish: dlg.querySelector('#survey-wish').value.trim(),
          score,
          stay,
          extra: dlg.querySelector('#survey-extra').value.trim()
        };
        const result = await api('/api/survey', { method: 'POST', body: JSON.stringify({ answers }) });
        status.textContent = result.message || '收到啦，谢谢你的反馈。';
        try { localStorage.setItem(DONE_KEY, '1'); } catch { /* 忽略 */ }
        markSeen();
        setTimeout(() => dlg.close(), 1200);
      } catch (error) {
        status.textContent = error.message || '提交失败，稍后再试';
      } finally { button.disabled = false; }
    };
    return dlg;
  }

  function markSeen() {
    try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* 忽略 */ }
  }
  function hasSeen() {
    try { return localStorage.getItem(SEEN_KEY) === '1'; } catch { return false; }
  }

  function openSurvey(force = false) {
    if (!force && hasSeen()) return;
    const dlg = buildDialog();
    if (!dlg.open) dlg.showModal();
    markSeen();
  }

  window.__showSurveyEnvelope = (message) => {
    try { localStorage.removeItem(SEEN_KEY); } catch { /* 忽略 */ }
    openSurvey(true);
  };

  // 侧栏信封按钮：随时可以补答
  function addEntryButton() {
    if (document.getElementById('survey-entry')) return;
    // 2026-11-13：tab 栏改成两排后，这个按钮不能直接 append 到 .list-tabs
    //（那样会单独占一行，把下面的按钮挤乱）。改成放到第二排末尾。
    const anchor = document.querySelector('.list-tabs-more') || document.querySelector('.list-tabs');
    if (!anchor) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'list-tab';
    button.id = 'survey-entry';
    button.textContent = '问卷';
    button.title = '填写 Agent Chat 使用问卷';
    button.onclick = () => openSurvey(true);
    anchor.append(button);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addEntryButton);
  else addEntryButton();
})();
﻿
// AVATAR-FALLBACK（2026-11-22）：头像图彻底加载失败（文件丢失/被清理）时回退名字首字，避免空白。
document.addEventListener('error', function (e) {
  var img = e.target;
  if (!img || img.tagName !== 'IMG') return;
  var span = img.closest ? img.closest('.avatar') : null;
  if (!span) return;
  span.textContent = span.getAttribute('data-name') || '?';
}, true);
