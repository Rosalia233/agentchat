// Agent Chat 插件页渲染
// 2026-11-11：改成多用户隔离 —— 每个账号只看到自己装的插件。
// 2026-12-02：优先走桌面端本机插件运行时；云端网页端仅展示说明与下载，不远端执行任意 JS；新增创作者模板下载。

function hasDesktopPluginRuntime() {
  return Boolean(window.AgentChatDesktop && typeof window.AgentChatDesktop.pluginRuntime === 'function');
}

async function pluginRuntimeApi(action, payload = {}) {
  if (hasDesktopPluginRuntime()) {
    const res = await window.AgentChatDesktop.pluginRuntime(action, payload);
    if (res && res.ok === false) throw new Error(res.error || '本机插件操作失败');
    return res || {};
  }
  if (action === 'list') return api('/api/plugin-runtime/list');
  if (action === 'installFromUrl') {
    return api('/api/plugin-runtime/install', {
      method: 'POST',
      body: JSON.stringify({ marketKey: payload.key }),
    });
  }
  if (action === 'installFromZipBase64') {
    return api('/api/plugin-runtime/install', {
      method: 'POST',
      body: JSON.stringify({ zip: payload.zip }),
    });
  }
  if (action === 'getPanel') {
    return api('/api/plugin-runtime/panel', {
      method: 'POST',
      body: JSON.stringify({ id: payload.id }),
    });
  }
  if (action === 'callRoute') {
    return api('/api/plugin-runtime/invoke', {
      method: 'POST',
      body: JSON.stringify({
        id: payload.id,
        method: payload.method,
        subPath: payload.subPath,
        body: payload.body ?? null,
      }),
    });
  }
  return api(`/api/plugin-runtime/${action}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

function pluginBaseOriginPrefix() {
  try {
    if (typeof location !== 'undefined' && /^https?:/i.test(location.protocol || '')) return '';
  } catch { /* ignore */ }
  return 'https://agent-chat.top';
}

function downloadPluginStarterTemplate() {
  const link = document.createElement('a');
  link.href = `${pluginBaseOriginPrefix()}/downloads/agentchat-plugin-starter.zip`;
  link.download = 'agentchat-plugin-starter.zip';
  document.body.append(link);
  link.click();
  link.remove();
  window.showMarketDownloadToast?.({
    title: '正在下载插件开发模板',
    detail: 'agentchat-plugin-starter.zip（含 plugin.json + index.js + panel.html + README.md）',
    duration: 4500,
  });
}

function ensurePluginCreatorButton() {
  const doc = document.querySelector('#workspace-plugins .plugin-dev-doc');
  if (!doc || document.getElementById('plugin-download-template')) return;
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;margin:8px 0 4px;flex-wrap:wrap';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'plugin-download-template';
  btn.className = 'primary';
  btn.textContent = '⬇ 下载插件开发模板 (.zip)';
  btn.onclick = downloadPluginStarterTemplate;
  const devLink = document.createElement('a');
  devLink.href = `${pluginBaseOriginPrefix()}/dev`;
  devLink.target = '_blank';
  devLink.rel = 'noopener noreferrer';
  devLink.textContent = '开发者文档 ↗';
  devLink.style.cssText = 'font-size:12.5px;padding:4px 10px;border-radius:6px;border:1px solid var(--line,rgba(128,128,128,.3));color:inherit;text-decoration:none';
  const tip = document.createElement('small');
  tip.className = 'muted';
  tip.textContent = '含 panel.html 面板示例；改完点右上角「从文件安装」即可本机调试。';
  bar.append(btn, devLink, tip);
  doc.parentElement.insertBefore(bar, doc);
}

let _acPluginPanelCleanup = null;

function buildPluginPanelSrcdoc(bundle, nonce) {
  const cs = getComputedStyle(document.documentElement);
  const pick = (names, fallback) => {
    for (const n of names) {
      const v = cs.getPropertyValue(n).trim();
      if (v) return v;
    }
    return fallback;
  };
  const isDark = document.documentElement.dataset.theme === 'dark' || document.body.classList.contains('dark');
  const varsCss = [
    `<style id="ac-plugin-theme-vars">`,
    `:root{`,
    `--ac-bg:${pick(['--bg', '--airy-app-bg', '--ink-0'], isDark ? '#161616' : '#f8f8f8')};`,
    `--ac-panel:${pick(['--panel', '--airy-surface-solid', '--ink-1'], isDark ? '#1c1c1c' : '#ffffff')};`,
    `--ac-card:${pick(['--card', '--panel-2', '--airy-surface-subtle', '--ink-2'], isDark ? '#232323' : '#f2f2f2')};`,
    `--ac-fg:${pick(['--text', '--airy-ink', '--ink-t1'], isDark ? '#ededed' : '#161616')};`,
    `--ac-fg2:${pick(['--muted-text', '--airy-ink-secondary', '--ink-t3'], isDark ? '#a8a8a8' : '#555555')};`,
    `--ac-border:${pick(['--line', '--airy-hairline-strong', '--ink-line'], isDark ? '#333333' : '#dcdcdc')};`,
    `--ac-accent:${pick(['--accent'], '#3b82f6')};`,
    `}`,
    `</style>`,
  ].join('');

  const bootstrapData = JSON.stringify({
    id: String(bundle.id || ''),
    nonce: String(nonce || ''),
    manifest: bundle.manifest || {},
    routes: Array.isArray(bundle.routes) ? bundle.routes : [],
  }).replace(/<\/script/gi, '<\\/script');

  const bridgeJs = `<script>(function(){
    var boot=${bootstrapData};
    var pending=new Map(),seq=0,origFetch=window.fetch?window.fetch.bind(window):null;
    window.addEventListener('message',function(ev){
      var d=ev&&ev.data;
      if(!d||d.token!==boot.nonce||d.type!=='ac-plugin-rpc-res')return;
      var item=pending.get(d.reqId);if(!item)return;pending.delete(d.reqId);
      if(d.error)item.reject(new Error(d.error));else item.resolve(d.result||{});
    });
    function rpc(method,subPath,body){
      return new Promise(function(resolve,reject){
        var reqId=++seq;
        pending.set(reqId,{resolve:resolve,reject:reject});
        window.parent.postMessage({type:'ac-plugin-rpc',token:boot.nonce,reqId:reqId,method:String(method||'GET').toUpperCase(),subPath:String(subPath||'/'),body:body===undefined?null:body},'*');
        setTimeout(function(){if(pending.has(reqId)){pending.delete(reqId);reject(new Error('插件请求超时'));}},15000);
      });
    }
    window.AgentChatPlugin=Object.freeze({
      id:boot.id,
      manifest:boot.manifest,
      routes:boot.routes,
      request:function(m,p,b){return rpc(m,p,b);},
      notify:function(t){window.parent.postMessage({type:'ac-plugin-notify',token:boot.nonce,text:String(t||'')},'*');}
    });
    if(origFetch){
      window.fetch=async function(input,init){
        var rawUrl=typeof input==='string'?input:(input&&input.url?input.url:'');
        var u;try{u=new URL(rawUrl,'http://ac.invalid');}catch{return origFetch.apply(window,arguments);}
        var prefix='/api/plugin/'+encodeURIComponent(boot.id);
        var rawPrefix='/api/plugin/'+boot.id;
        var matched=u.origin==='http://ac.invalid'&&(u.pathname===prefix||u.pathname.indexOf(prefix+'/')===0?prefix:(u.pathname===rawPrefix||u.pathname.indexOf(rawPrefix+'/')===0?rawPrefix:''));
        if(!matched)return origFetch.apply(window,arguments);
        var sub=(u.pathname.slice(matched.length)||'/')+(u.search||'');
        var method=(init&&init.method)||(input&&typeof input==='object'&&input.method)||'GET';
        var bodyVal=init&&init.body!==undefined?init.body:null;
        if(typeof bodyVal==='string'){try{bodyVal=JSON.parse(bodyVal);}catch{}}
        var res=await rpc(method,sub,bodyVal);
        var st=Number(res&&res.status)||200;
        var txt=res&&res.body!==undefined?String(res.body):JSON.stringify(res&&res.json!==undefined?res.json:res||{});
        return new Response((st===204||st===304)?null:txt,{status:st,headers:(res&&res.headers)||{}});
      };
    }
  })();<\/script>`;

  const rawHtml = String(bundle.html || '');
  const injectBlock = varsCss + '\n' + bridgeJs;
  if (/<\/head>/i.test(rawHtml)) {
    return rawHtml.replace(/<\/head>/i, () => injectBlock + '\n</head>');
  }
  return injectBlock + '\n' + rawHtml;
}

async function openPluginPanel(item) {
  let bundle;
  try {
    show('plugin-status', `正在打开「${item.name || item.id}」面板…`);
    bundle = await pluginRuntimeApi('getPanel', { id: item.id });
    if (!bundle || bundle.ok === false) throw new Error(bundle?.error || '读取面板失败');
    show('plugin-status', '');
  } catch (e) {
    show('plugin-status', '打开面板失败：' + (e.message || e));
    return;
  }

  let dlg = document.getElementById('plugin-panel-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'plugin-panel-dialog';
    dlg.style.cssText = 'border:1px solid var(--line,rgba(128,128,128,.28));border-radius:12px;padding:0;background:var(--panel,var(--airy-surface-solid,#1c1c1c));color:var(--text,var(--airy-ink,#ededed));max-width:94vw;max-height:88vh;box-shadow:0 24px 72px rgba(0,0,0,.5);overflow:hidden';
    document.body.append(dlg);
  }
  if (_acPluginPanelCleanup) {
    _acPluginPanelCleanup();
    _acPluginPanelCleanup = null;
  }

  const w = Math.max(360, Math.min(window.innerWidth - 32, Number(bundle.width) || 740));
  const h = Math.max(260, Math.min(window.innerHeight - 110, Number(bundle.height) || 520));
  dlg.style.width = w + 'px';
  dlg.replaceChildren();

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line,rgba(128,128,128,.22));font-size:14px';
  const titleWrap = document.createElement('div');
  titleWrap.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0';
  const titleEl = document.createElement('b');
  titleEl.textContent = bundle.title || item.name || item.id;
  const verEl = document.createElement('small');
  verEl.className = 'muted';
  verEl.textContent = `v${item.version || bundle.manifest?.version || '?'} · 沙箱面板`;
  titleWrap.append(titleEl, verEl);

  const btnGroup = document.createElement('div');
  btnGroup.style.cssText = 'display:flex;gap:6px;align-items:center';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.textContent = '刷新';
  refreshBtn.onclick = () => openPluginPanel(item);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '× 关闭';
  closeBtn.onclick = () => dlg.close();
  btnGroup.append(refreshBtn, closeBtn);
  head.append(titleWrap, btnGroup);

  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
  iframe.style.cssText = `display:block;width:100%;height:${h}px;border:0;background:var(--bg,#161616)`;

  const randBytes = new Uint8Array(12);
  (window.crypto?.getRandomValues ? window.crypto.getRandomValues(randBytes) : randBytes.forEach((_, i) => { randBytes[i] = Math.floor(Math.random() * 256); }));
  const nonce = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');

  const onMessage = async (event) => {
    if (event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (!data || data.token !== nonce) return;
    if (data.type === 'ac-plugin-notify') {
      show('plugin-status', `[${item.name || item.id}] ${String(data.text || '').slice(0, 200)}`);
      return;
    }
    if (data.type === 'ac-plugin-rpc') {
      try {
        const result = await pluginRuntimeApi('callRoute', {
          id: item.id,
          method: data.method,
          subPath: data.subPath,
          body: data.body ?? null,
        });
        event.source?.postMessage({ type: 'ac-plugin-rpc-res', token: nonce, reqId: data.reqId, result }, '*');
      } catch (err) {
        event.source?.postMessage({ type: 'ac-plugin-rpc-res', token: nonce, reqId: data.reqId, error: err.message || String(err) }, '*');
      }
    }
  };
  window.addEventListener('message', onMessage);
  const cleanup = () => {
    window.removeEventListener('message', onMessage);
    dlg.onclose = null;
  };
  _acPluginPanelCleanup = cleanup;
  dlg.onclose = () => {
    cleanup();
    if (_acPluginPanelCleanup === cleanup) _acPluginPanelCleanup = null;
  };
  dlg.onclick = (ev) => {
    if (ev.target === dlg) dlg.close();
  };

  iframe.srcdoc = buildPluginPanelSrcdoc(bundle, nonce);
  dlg.append(head, iframe);
  if (typeof dlg.showModal === 'function') {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute('open', '');
  }
}

async function renderPlugins() {
  ensurePluginCreatorButton();
  await renderPluginInstalled();
  await renderPluginMarket();
}

async function renderPluginInstalled() {
  const box = $('plugin-list');
  if (!box) return;
  box.innerHTML = '<p class="muted">正在读取…</p>';
  let items = [];
  let systemItems = [];
  let localOnly = false;
  let notice = '';
  let error = '';
  try {
    const data = await pluginRuntimeApi('list');
    items = Array.isArray(data.items) ? data.items : [];
    systemItems = Array.isArray(data.systemItems) ? data.systemItems : [];
    localOnly = Boolean(data.localOnly && !hasDesktopPluginRuntime());
    notice = String(data.message || '');
    window.__acPluginsLocalOnly = localOnly;
  } catch (e) {
    error = e.message;
  }
  if (!box.isConnected) return;
  if (error) {
    box.innerHTML = `<p class="muted">读取失败：${esc(error)}</p>`;
    return;
  }
  if (localOnly && !items.length && !systemItems.length) {
    box.innerHTML = `<p class="muted">${esc(notice || '当前正在访问云端网页端：为保障服务器安全，云端不直接执行用户插件代码。请点击下方插件的「下载」获取压缩包，或使用桌面客户端在本机一键安装运行。')}</p>`;
    return;
  }
  if (!items.length && !systemItems.length) {
    box.innerHTML = '<p class="muted">你还没有安装插件。可以从下面的市场列表安装，或者点右上角「从文件安装」。</p>';
    return;
  }
  box.replaceChildren();
  if (items.length) {
    const mineTitle = document.createElement('p');
    mineTitle.className = 'plugin-section-title';
    mineTitle.textContent = '我的插件';
    box.append(mineTitle);
  }
  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'plugin-card';

    const head = document.createElement('div');
    head.className = 'plugin-card-head';
    // PLUGIN-ICON（2026-11-23）：插件自带 icon.svg，服务端已转成 data URI 返回。
    //   原来卡片只有文字名字条，用户反馈"识别不了图片"。
    if (it.icon) {
      const ico = document.createElement('img');
      ico.className = 'plugin-card-icon';
      ico.src = it.icon;
      ico.alt = '';
      ico.loading = 'lazy';
      head.append(ico);
    }
    const name = document.createElement('b');
    name.textContent = it.name || it.id;
    const ver = document.createElement('small');
    ver.textContent = 'v' + (it.version || '?');
    head.append(name, ver);
    if (it.error) {
      const badge = document.createElement('span');
      badge.className = 'plugin-badge error';
      badge.textContent = '加载失败';
      head.append(badge);
    } else if (it.compat === 'qqa') {
      // 2026-11-13：QQA 兼容模式徽章（服务端已返回，前端原来没渲染）
      const badge = document.createElement('span');
      badge.className = 'plugin-badge qqa';
      badge.textContent = 'QQA 兼容';
      badge.title = it.compatNote || '这个插件是按 QQA 格式写的，在 Agent Chat 里只能部分运行。';
      head.append(badge);
      if (it.enabled) {
        const on = document.createElement('span');
        on.className = 'plugin-badge on';
        on.textContent = '已启用';
        head.append(on);
      }
    } else if (it.enabled) {
      const badge = document.createElement('span');
      badge.className = 'plugin-badge on';
      badge.textContent = '已启用';
      head.append(badge);
    } else {
      const badge = document.createElement('span');
      badge.className = 'plugin-badge off';
      badge.textContent = '已停用';
      head.append(badge);
    }
    card.append(head);

    if (it.description) {
      const desc = document.createElement('p');
      desc.className = 'plugin-desc';
      desc.textContent = it.description;
      card.append(desc);
    }
    if (it.author) {
      const author = document.createElement('small');
      author.className = 'muted';
      author.textContent = '作者：' + it.author;
      card.append(author);
    }
    if (it.error) {
      const err = document.createElement('p');
      err.className = 'plugin-error';
      err.textContent = it.error;
      card.append(err);
    }
    // 2026-11-13：QQA 兼容说明（哪些能力用不了）
    if (it.compat === 'qqa' && it.compatNote) {
      const note = document.createElement('p');
      note.className = 'plugin-compat-note';
      note.textContent = it.compatNote;
      card.append(note);
    }
    if (it.routes && it.routes.length) {
      const routes = document.createElement('small');
      routes.className = 'muted';
      routes.textContent = '接口：' + it.routes.join('、');
      card.append(routes);
    }

    const actions = document.createElement('div');
    actions.className = 'plugin-actions';

    if (it.hasPanel && it.enabled && !it.error) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'primary';
      openBtn.textContent = '打开面板';
      openBtn.onclick = () => openPluginPanel(it);
      actions.append(openBtn);
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = it.enabled ? '停用' : '启用';
    toggle.onclick = async () => {
      try {
        await pluginRuntimeApi('enable', { id: it.id, enabled: !it.enabled });
        show('plugin-status', (it.enabled ? '已停用 ' : '已启用 ') + (it.name || it.id));
        renderPluginInstalled();
      } catch (e) { show('plugin-status', e.message); }
    };
    actions.append(toggle);

    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = '重载';
    reload.onclick = async () => {
      try {
        await pluginRuntimeApi('reload', { id: it.id });
        show('plugin-status', '已重载 ' + (it.name || it.id));
        renderPluginInstalled();
      } catch (e) { show('plugin-status', e.message); }
    };
    actions.append(reload);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'danger-text';
    del.textContent = '卸载';
    del.onclick = async () => {
      const yes = await confirmAction({
        title: '卸载插件',
        message: `确定卸载「${it.name || it.id}」？插件文件会被删除。`,
        okText: '卸载',
      });
      if (!yes) return;
      try {
        await pluginRuntimeApi('uninstall', { id: it.id });
        show('plugin-status', '已卸载 ' + (it.name || it.id));
        renderPluginInstalled();
      } catch (e) { show('plugin-status', e.message); }
    };
    actions.append(del);

    card.append(actions);
    box.append(card);
  }

  // ── 系统插件（只有管理员能看到，只读展示）──────────────────────
  if (systemItems.length) {
    const sysTitle = document.createElement('p');
    sysTitle.className = 'plugin-section-title';
    sysTitle.style.marginTop = '24px';
    sysTitle.textContent = '系统插件（服务器 / Bot 用，只有管理员可见）';
    box.append(sysTitle);

    for (const it of systemItems) {
      const card = document.createElement('div');
      card.className = 'plugin-card plugin-card-system';

      const head = document.createElement('div');
      head.className = 'plugin-card-head';
      const name = document.createElement('b');
      name.textContent = it.name || it.id;
      const ver = document.createElement('small');
      ver.textContent = 'v' + (it.version || '?');
      head.append(name, ver);

      const badge = document.createElement('span');
      if (it.error) {
        badge.className = 'plugin-badge error';
        badge.textContent = '加载失败';
      } else if (it.enabled) {
        badge.className = 'plugin-badge on';
        badge.textContent = '已启用';
      } else {
        badge.className = 'plugin-badge off';
        badge.textContent = '已停用';
      }
      head.append(badge);
      card.append(head);

      if (it.description) {
        const desc = document.createElement('p');
        desc.className = 'plugin-desc';
        desc.textContent = it.description;
        card.append(desc);
      }
      if (it.error) {
        const err = document.createElement('p');
        err.className = 'plugin-error';
        err.textContent = it.error;
        card.append(err);
      }
      box.append(card);
    }
  }
}

async function renderPluginMarket() {
  const box = $('plugin-market-list');
  if (!box) return;
  box.innerHTML = '<p class="muted">正在读取…</p>';
  let items = [];
  try {
    const data = await api('/api/market/plugins?sort=hot');
    items = Array.isArray(data.items) ? data.items : [];
  } catch (e) {
    if (box.isConnected) box.innerHTML = `<p class="muted">读取失败：${esc(e.message)}</p>`;
    return;
  }
  if (!box.isConnected) return;
  if (!items.length) {
    box.innerHTML = '<p class="muted">市场里还没有插件。</p>';
    return;
  }
  box.replaceChildren();
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'plugin-market-row';
    const info = document.createElement('div');
    info.className = 'plugin-market-info';
    const title = document.createElement('b');
    title.textContent = it.title || it.key;
    const meta = document.createElement('small');
    meta.className = 'muted';
    const bits = [];
    if (it.version) bits.push('v' + it.version);
    if (it.author) bits.push(it.author);
    if (it.size) bits.push(Math.round(it.size / 1024) + ' KB');
    meta.textContent = bits.join(' · ');
    info.append(title, meta);
    if (it.subtitle || it.note) {
      const desc = document.createElement('p');
      desc.className = 'plugin-desc';
      desc.textContent = it.subtitle || it.note;
      info.append(desc);
    }
    row.append(info);

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载';
    dlBtn.onclick = () => {
      if (window.downloadMarketItem) {
        window.downloadMarketItem(it, 'plugins');
      } else {
        const link = document.createElement('a');
        link.href = `/api/market/plugins/${encodeURIComponent(it.key)}/download?token=${encodeURIComponent(state.token || '')}`;
        link.download = it.file || `${it.key}.zip`;
        document.body.append(link);
        link.click();
        link.remove();
      }
    };
    row.append(dlBtn);

    const canLocalInstall = hasDesktopPluginRuntime() || !window.__acPluginsLocalOnly;
    if (it.installable === true) {
      if (canLocalInstall) {
        const install = document.createElement('button');
        install.type = 'button';
        install.className = 'primary';
        install.textContent = '安装到本机';
        install.onclick = async () => {
          install.disabled = true;
          install.textContent = '安装中…';
          try {
            const dlUrl = `/api/market/plugins/${encodeURIComponent(it.key)}/download?token=${encodeURIComponent(state.token || '')}`;
            const result = await pluginRuntimeApi('installFromUrl', { url: dlUrl, key: it.key });
            show('plugin-market-status', `已安装 ${result.name || it.title} v${result.version || ''}`);
            renderPluginInstalled();
          } catch (e) {
            show('plugin-market-status', '安装失败：' + e.message);
          } finally {
            install.disabled = false;
            install.textContent = '安装到本机';
          }
        };
        row.append(install);
      } else {
        const hint = document.createElement('small');
        hint.className = 'muted';
        hint.textContent = '桌面端可一键安装';
        row.append(hint);
      }
    } else if (it.installable === false) {
      const extTag = document.createElement('span');
      extTag.className = 'market-tag';
      extTag.textContent = '外部工具包';
      extTag.title = '此类工具包不包含内嵌运行时入口，请点击「下载」后按压缩包内说明使用。';
      row.append(extTag);
    }
    if (!it.builtin && it.ownerId && String(it.ownerId) === String(state.myId || state.user?.id || '')) {
      const update = document.createElement('button');
      update.type = 'button';
      update.textContent = '更新我的插件';
      update.onclick = () => {
        myWorksState.tab = 'plugins';
        openReplaceWork(it);
      };
      row.append(update);
    }
    box.append(row);
  }
}

// 从本地文件安装
document.addEventListener('DOMContentLoaded', () => {
  const btn = $('plugin-install-file');
  const input = $('plugin-file-input');
  const refresh = $('plugin-refresh');
  if (btn && input) {
    btn.onclick = () => input.click();
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        show('plugin-status', '正在安装 ' + file.name + '…');
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        const result = await pluginRuntimeApi('installFromZipBase64', { zip: btoa(bin) });
        show('plugin-status', `已安装 ${result.name || result.id} v${result.version || ''}`);
        renderPluginInstalled();
      } catch (e) {
        show('plugin-status', '安装失败：' + e.message);
      } finally {
        input.value = '';
      }
    };
  }
  if (refresh) {
    refresh.onclick = () => {
      renderPluginInstalled();
      renderPluginMarket();
    };
  }
});
