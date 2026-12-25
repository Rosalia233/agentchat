// 官网脚本：只做三件事 —— 读最新版本、填下载按钮、渲染更新日志。
const $ = (id) => document.getElementById(id);

function bytes(value) {
  const size = Number(value) || 0;
  if (!size) return '';
  if (size > 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function dateText(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
  } catch { return ''; }
}

async function loadRelease() {
  let data = null;
  try {
    const response = await fetch('/api/release', { cache: 'no-store' });
    if (response.ok) data = await response.json();
  } catch { /* 离线打开也要能看页面 */ }
  return data;
}

function installerVersionOf(fileName) {
  const m = /Agent-Chat-(\d+(?:\.\d+){1,3})/i.exec(String(fileName || ''));
  return m ? m[1] : '';
}

function applyRelease(data) {
  const win = data?.channels?.win;
  const winPortable = data?.channels?.winPortable;
  const apk = data?.channels?.android;
  const version = data?.version || '';
  const patch = win?.patch;
  const delta = patch?.deflate || patch || null;

  if (win) {
    const baseVer = installerVersionOf(win.file);
    const isLegacyBaseShell = Boolean(win.installerUnchanged || (baseVer && version && baseVer !== version));
    const portBaseVer = installerVersionOf(winPortable?.file) || baseVer;

    const heroWin = $('hero-win');
    if (heroWin) {
      heroWin.href = win.url;
      heroWin.removeAttribute('download');
      const heroTitle = heroWin.querySelector('b');
      if (heroTitle) {
        heroTitle.textContent = isLegacyBaseShell ? '首次安装 Windows 版' : '下载 Windows 安装包';
      }
    }
    const meta = $('hero-win-meta');
    if (meta) {
      meta.textContent = isLegacyBaseShell
        ? `首次安装基础包 v${baseVer} · ${bytes(win.size)} · 装好后自动秒升 v${version}`
        : `v${version} · ${bytes(win.size)} · 全量直装 · 后续应用内秒升`;
    }

    const full = $('dl-win-full');
    if (full) {
      full.href = win.url;
      full.textContent = isLegacyBaseShell
        ? `多线程加速下载基础安装包 v${baseVer}（${bytes(win.size)} · 仅首次安装）`
        : `多线程加速下载 Windows 安装包（${bytes(win.size)}）`;
    }

    const dlWin = $('dl-win');
    if (dlWin) {
      dlWin.href = winPortable?.url || win.url;
      dlWin.removeAttribute('download');
      if (isLegacyBaseShell) {
        dlWin.textContent = winPortable
          ? `下载绿色便携基础包 v${portBaseVer}（${bytes(winPortable.size)} · 仅首次）`
          : '普通直链下载基础安装包';
      } else {
        dlWin.textContent = winPortable ? `下载绿色便携版（${bytes(winPortable.size)}）` : '普通直链下载安装包';
      }
    }

    const ver = $('dl-win-ver');
    if (ver) {
      ver.textContent = isLegacyBaseShell
        ? `最新程序 v${version}（已装用户请直接在客户端内「设置 → 检查更新」差量秒升；新装先装 v${baseVer} 基础壳后自动升 v${version}）`
        : `v${version} · 标准安装包 ${bytes(win.size)} · 装好后自动应用内差量更新`;
    }
    const fullVer = $('dl-win-full-ver');
    if (fullVer) {
      fullVer.textContent = isLegacyBaseShell
        ? `基础壳 v${baseVer}（${bytes(win.size)}），应用内增量包仅 ${delta ? bytes(delta.size) : '约 1.5 MB'}；个人服务器用户如查不到更新，可先临时切官服更新再切回`
        : `增量补丁约 ${delta ? bytes(delta.size) : '几百 KB'}（支持应用内一键更新或 npx 终端更新）`;
    }

    if (delta) {
      const heroDelta = $('hero-delta-size');
      if (heroDelta) heroDelta.textContent = ` ${bytes(delta.size)}`;
      const file = $('patch-file');
      if (file) { file.href = delta.url; file.textContent = `增量包（${bytes(delta.size)}）`; }
    }

    const normal = $('dl-win-normal');
    if (normal) normal.href = win.url;
    const portHref = winPortable?.url || win.url;
    const portSize = winPortable?.size || win.size;
    const heroFirst = $('hero-first');
    if (heroFirst) {
      heroFirst.innerHTML = '';
      if (isLegacyBaseShell) {
        heroFirst.append(`⚠️ 已安装旧版请勿重下基础包（会退回 v${baseVer}），请在客户端内点「检查更新」自动秒升 v${version} · `);
      } else {
        heroFirst.append(`v${version} 全量直装（已瘦身，无需二次升级） · `);
      }
      const aFull = document.createElement('a');
      aFull.id = 'hero-full';
      aFull.href = portHref;
      aFull.textContent = isLegacyBaseShell ? '绿色便携基础包' : '绿色便携版';
      aFull.addEventListener('click', function () { setTimeout(openWinInstallGuide, 350); });
      const spanSize = document.createElement('span');
      spanSize.id = 'hero-full-size';
      spanSize.textContent = portSize ? `（${bytes(portSize)}）` : '';
      aFull.appendChild(spanSize);
      heroFirst.append(aFull, ' · ');
      const aStart = document.createElement('a');
      aStart.href = '/start';
      aStart.textContent = '上手指南 →';
      const tipBtn = document.createElement('button');
      tipBtn.type = 'button';
      tipBtn.className = 'text-button';
      tipBtn.id = 'hero-smartscreen-tip';
      tipBtn.textContent = 'Edge 提示不安全？';
      tipBtn.onclick = openWinInstallGuide;
      heroFirst.append(aStart, ' · ', tipBtn);
    }
  }
  if (apk) {
    for (const id of ['hero-apk', 'dl-apk']) {
      const el = $(id);
      if (el) el.href = apk.url;
    }
    // 安卓包不一定和桌面包同版，版本号要用渠道自己的。
    const apkVersion = apk.version || version;
    const meta = $('hero-apk-meta');
    if (meta) meta.textContent = `v${apkVersion} · ${bytes(apk.size)} · 直装`;
    const ver = $('dl-apk-ver');
    if (ver) ver.textContent = `v${apkVersion} · ${bytes(apk.size)} · 直接安装`;
  }

  // 增量包说明框：脚本 + deflate 包地址都由数据决定，别再写死版本号。
  const patchBox = $('patch-box');
  if (patchBox && delta) {
    const script = $('patch-script');
    if (script) script.href = '/downloads/AgentChat-Patch.cmd';
    if (delta.url === undefined) patchBox.hidden = true;
  } else if (patchBox) {
    patchBox.hidden = true;
  }

  // 网盘分流：清单里有链接才显示。没有就别留一块空壳占地方。
  renderMirrors(data?.mirrors);

  const note = $('hero-latest');  if (note) {
    if (version) {
      const when = dateText(data.publishedAt);
      note.textContent = `最新版本 v${version}${when ? ` · ${when} 发布` : ''} · Windows / macOS / Android`;
    } else {
      note.textContent = '暂时未能读取版本信息，请稍后重试或查看上手教程。';
    }
  }

  const chip = $('changelog-ver');
  if (chip) chip.textContent = version ? `v${version}` : '未发布';
  const body = $('changelog-body');
  if (body) {
    const notes = String(data?.notes || '').trim();
    if (notes) body.textContent = notes;
    else if (version) body.innerHTML = '<p class="muted">这一版没有写更新说明。</p>';
    else body.innerHTML = '<p class="muted">还没有发布过版本。第一个安装包打出来后，这里会显示更新说明。</p>';
  }

  // 元数据暂不可用时保留官网的最新下载地址。
  if (!win) {
    for (const id of ['hero-win', 'dl-win']) {
      const el = $(id);
      if (el) el.href = '/downloads/Agent-Chat-latest.exe';
    }
  }
  if (!apk) {
    for (const id of ['hero-apk', 'dl-apk']) {
      const el = $(id);
      if (el) el.href = '/downloads/Agent-Chat-Android-latest.apk';
    }
  }
}

// 网盘分流：链接不写死在页面里，跟着版本清单走 —— 换成别的网盘、换个分享码都不用重新打包。
function renderMirrors(list) {
  const box = $('mirror-box');
  const holder = $('mirror-links');
  if (!box || !holder) return;
  const items = Array.isArray(list) ? list.filter((item) => item && /^https?:\/\//i.test(String(item.url || ''))) : [];
  if (!items.length) { box.classList.add('hidden'); holder.textContent = ''; return; }
  holder.textContent = '';
  for (const item of items) {
    const link = document.createElement('a');
    link.className = 'mirror-link';
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    // 网盘链接一律新窗口打开：分享页有自己的登录/转存流程，别把官网顶掉。
    const name = document.createElement('span');
    name.textContent = item.name || '网盘下载';
    link.append(name);
    if (item.note) {
      const note = document.createElement('small');
      note.textContent = item.note;
      link.append(note);
    }
    holder.append(link);
  }
  const title = $('mirror-title');
  if (title) title.textContent = items.length > 1 ? '官网下载慢？换个网盘' : '官网下载慢？走网盘';
  box.classList.remove('hidden');
}

// 顶部导航滚动时才加分隔线，第一屏保持干净。
function watchNav() {
  const nav = $('nav');
  if (!nav) return;
  const onScroll = () => nav.classList.toggle('scrolled', window.scrollY > 12);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

// 截图画廊：点开看大图。
function watchShots() {
  for (const img of document.querySelectorAll('.shot img')) {
    img.style.cursor = 'zoom-in';
    img.addEventListener('click', () => {
      const layer = document.createElement('div');
      layer.style.cssText = 'position:fixed;inset:0;z-index:999;background:rgba(3,5,8,.92);display:grid;place-items:center;padding:24px;cursor:zoom-out;backdrop-filter:blur(6px)';
      const big = document.createElement('img');
      big.src = img.src;
      big.style.cssText = 'max-width:100%;max-height:100%;border-radius:12px;box-shadow:0 30px 90px rgba(0,0,0,.8)';
      layer.appendChild(big);
      layer.addEventListener('click', () => layer.remove());
      document.body.appendChild(layer);
    });
  }
}

watchNav();
watchShots();
loadRelease().then(applyRelease);
loadPlugins();
// 多线程加速只绑完整安装包：增量脚本只有十几 KB，普通下载就够了，
// 而且那个 .cmd 只有十几 KB、没开 Range，走加速会直接报「不支持分段下载」。
fastDownload.bind('dl-win-full', 'dl-win-progress', 'dl-win-cancel', 'dl-win-pause');

// 插件区：优先读取公开插件市场 (/api/public/market/plugins?sort=hot)，兼顾官方连接器 (/api/plugins)，
// 在首页展示热门精选卡片，并引导进入 /plugins 与 /dev。
function plugIcon(key) {
  return ({ qqa: 'Q', dsh: 'D' })[key] || String(key || '?').slice(0, 1).toUpperCase();
}
function plugTag(item) {
  return ({ qqa: 'QQ Agent 0.4', dsh: 'DeepSeek Harness' })[item.platform] || (item.installable ? '可一键安装' : '社区插件');
}
function appendHomePluginCard(grid, cardData) {
  const card = document.createElement('div');
  card.className = 'plug-card';
  const top = document.createElement('div');
  top.className = 'plug-top';
  const icon = document.createElement('span');
  icon.className = `plug-ico ${cardData.platform || 'other'}`;
  icon.textContent = cardData.iconText;
  const head = document.createElement('div');
  head.style.flex = '1';
  head.style.minWidth = '0';
  const h3 = document.createElement('h3');
  h3.textContent = cardData.title;
  const sub = document.createElement('p');
  sub.textContent = cardData.subtitle || '';
  head.append(h3, sub);
  top.append(icon, head);
  if (cardData.badgeText) {
    const badge = document.createElement('span');
    badge.className = `plug-badge ${cardData.badgeTone || ''}`.trim();
    badge.textContent = cardData.badgeText;
    top.append(badge);
  }

  const meta = document.createElement('p');
  meta.className = 'plug-meta';
  meta.textContent = cardData.metaParts.filter(Boolean).join(' · ');

  const btn = document.createElement('a');
  btn.className = 'btn primary full';
  btn.href = cardData.url;
  btn.setAttribute('download', cardData.file || '');
  btn.textContent = cardData.size ? `下载（${bytes(cardData.size)}）` : '下载插件包 (.zip)';

  card.append(top, meta);
  if (cardData.notes) {
    const note = document.createElement('p');
    note.className = 'plug-note';
    note.textContent = cardData.notes;
    card.append(note);
  }
  card.append(btn);
  grid.append(card);
}

async function loadPlugins() {
  const grid = $('plug-grid');
  if (!grid) return;
  let marketItems = [];
  let officialItems = [];
  try {
    const response = await fetch('/api/public/market/plugins?sort=hot', { cache: 'no-store' });
    if (response.ok) {
      const data = await response.json();
      marketItems = Array.isArray(data.items) ? data.items : [];
      officialItems = Array.isArray(data.officialConnectors) ? data.officialConnectors : [];
    }
  } catch { /* fallback below */ }

  if (!marketItems.length && !officialItems.length) {
    try {
      const response = await fetch('/api/plugins', { cache: 'no-store' });
      if (response.ok) officialItems = (await response.json()).items || [];
    } catch { /* ignore */ }
  }

  const cards = [];
  const seenOfficial = new Set();
  for (const item of officialItems) {
    const dedupe = `${item.platform || item.key}:${item.title}`;
    if (seenOfficial.has(dedupe)) continue;
    seenOfficial.add(dedupe);
    if (cards.length >= 2) break;
    cards.push({
      platform: item.platform,
      iconText: plugIcon(item.key),
      title: item.title,
      subtitle: item.subtitle || '',
      badgeText: '官方连接器',
      badgeTone: 'sky',
      metaParts: [plugTag(item), item.version ? `v${item.version}` : '', bytes(item.size)],
      notes: item.notes || '',
      url: item.url,
      file: item.name || '',
      size: item.size,
    });
  }
  for (const it of marketItems) {
    if (cards.length >= 6) break;
    cards.push({
      platform: 'market',
      iconText: String(it.title || it.key || 'P').slice(0, 1).toUpperCase(),
      title: it.title || it.key,
      subtitle: it.author ? `作者：${it.author}` : '社区插件',
      badgeText: it.installable ? '可一键安装' : '外部工具包',
      badgeTone: it.installable ? 'ok' : '',
      metaParts: [
        it.downloadCount ? `${it.downloadCount} 次下载` : '',
        it.ratingCount ? `★ ${it.rating}` : '',
        bytes(it.size),
      ],
      notes: it.note || '',
      url: it.downloadUrl,
      file: it.file || `${it.key}.zip`,
      size: it.size,
    });
  }

  if (!cards.length) {
    grid.innerHTML = '<p class="muted plug-loading">插件还在这台电脑上打包，稍后再来，或点击上方进入插件市场。</p>';
    return;
  }
  grid.textContent = '';
  for (const c of cards) appendHomePluginCard(grid, c);
}

// 赞赏码：贴边小按钮点开，Esc / 点背景都能关。
const rewardOpen = $('reward-open');
const rewardDialog = $('reward-dialog');
if (rewardOpen && rewardDialog) {
  rewardOpen.addEventListener('click', () => rewardDialog.showModal());
  rewardDialog.addEventListener('click', (event) => {
    if (event.target === rewardDialog) rewardDialog.close();
  });
}

// 官网游客也能反馈，不必为了报告下载问题先注册。
const feedbackOpen = $('feedback-open');
const feedbackDialog = $('feedback-dialog');
feedbackOpen?.addEventListener('click', () => { $('feedback-status').textContent = ''; feedbackDialog.showModal(); });
feedbackDialog?.addEventListener('click', (event) => { if (event.target === feedbackDialog) feedbackDialog.close(); });
$('feedback-send')?.addEventListener('click', async () => {
  const text = $('feedback-text').value.trim();
  if (text.length < 2) { $('feedback-status').textContent = '多写一点吧，至少两个字'; return; }
  const button = $('feedback-send'); button.disabled = true;
  $('feedback-status').textContent = '正在送达…';
  try {
    const response = await fetch('/api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: $('feedback-kind').value, text, contact: $('feedback-contact').value.trim(), page: location.pathname, platform: navigator.platform || '', client: navigator.userAgent }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `发送失败（${response.status}）`);
    $('feedback-text').value = '';
    $('feedback-status').textContent = data.message || '收到啦，谢谢你的反馈。';
  } catch (error) { $('feedback-status').textContent = error.message; }
  finally { button.disabled = false; }
});
(function () {
  var button = document.getElementById('community-group');
  if (!button) return;
  button.onclick = function () {
    var text = '59989018';
    var done = function () { button.textContent = '已复制 59989018'; setTimeout(function () { button.textContent = '复制官群群号 59989018'; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done).catch(function () { window.prompt('复制官群群号', text); });
    else window.prompt('复制官群群号', text);
  };
})();

(function(){var b=document.getElementById('reward-open-2');var d=document.getElementById('reward-dialog');if(b&&d)b.onclick=function(){if(typeof d.showModal==='function')d.showModal();else d.setAttribute('open','');};})();

function openWinInstallGuide() {
  var dialog = document.getElementById('win-install-guide-dialog');
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
}

(function () {
  var dialog = document.getElementById('win-install-guide-dialog');
  if (dialog) {
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog && typeof dialog.close === 'function') dialog.close();
    });
  }
  var tipOpen = document.getElementById('win-smartscreen-open');
  if (tipOpen) tipOpen.addEventListener('click', openWinInstallGuide);
  ['hero-win', 'hero-full', 'dl-win-full', 'dl-win', 'dl-win-normal'].forEach(function (id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('click', function () {
      if (el.getAttribute('href') && /#/.test(el.getAttribute('href'))) return;
      setTimeout(openWinInstallGuide, 350);
    });
  });
})();

function bindCommandCopy(cmd, copyBtnId, boxId, copiedText, promptTitle) {
  var copyBtn = document.getElementById(copyBtnId);
  var cmdBox = document.getElementById(boxId);
  if (!copyBtn && !cmdBox) return;
  var defaultLabel = copyBtn ? copyBtn.textContent : '一键复制命令';
  var resetTimer = null;
  function markCopied() {
    if (!copyBtn) return;
    copyBtn.textContent = copiedText;
    clearTimeout(resetTimer);
    resetTimer = setTimeout(function () { copyBtn.textContent = defaultLabel; }, 2200);
  }
  function fallbackCopy() {
    try {
      var ta = document.createElement('textarea');
      ta.value = cmd;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) { markCopied(); return; }
    } catch {}
    window.prompt(promptTitle, cmd);
  }
  function copyCmd() {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(markCopied).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  }
  if (copyBtn) copyBtn.onclick = copyCmd;
  if (cmdBox) cmdBox.onclick = copyCmd;
}

bindCommandCopy(
  'curl -fsSL https://agent-chat.top/downloads/agentchat-mac-bridge.sh | bash',
  'dl-mac-copy',
  'dl-mac-cmd',
  '✓ 已复制！打开终端粘贴回车',
  '复制 macOS 一键启动命令'
);
bindCommandCopy(
  'npx -y agentchat-cli update',
  'dl-win-npx-copy',
  'dl-win-npx-cmd',
  '✓ 已复制！在终端粘贴回车即可更新',
  '复制终端更新命令'
);
bindCommandCopy(
  'irm https://agent-chat.top/install.ps1 | iex',
  'dl-win-ps-copy',
  'dl-win-ps-cmd',
  '✓ 已复制！按 Win+X 打开终端粘贴回车',
  '复制 Windows 一键安装命令'
);
bindCommandCopy(
  'irm https://agent-chat.top/install.ps1 | iex',
  'guide-win-ps-copy',
  'guide-win-ps-cmd',
  '✓ 已复制！按 Win+X 打开终端粘贴回车',
  '复制 Windows 一键安装命令'
);
