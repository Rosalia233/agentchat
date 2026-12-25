/* Wide memory workspace. Uses the current Bot's existing authorized API. */
if (typeof api !== 'function') window.api = async (route, options = {}) => {
  const token = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
  const response = await fetch(route, { ...options, headers:{'Content-Type':'application/json',Authorization:'Bearer '+token,...options.headers} });
  const data = await response.json(); if (!response.ok) throw Error(data.error || '读取失败'); return data;
};
if (typeof esc !== 'function') window.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
if (typeof confirmAction !== 'function') window.confirmAction = async options => window.confirm(options.message);
// 12-06 实验台版：线条图标走 icons.js（ui-airy.js 异步加载）；没加载到就只显示文字。
const mwIcon = (name, size = 16) => window.AgentChatIcons?.has?.(name) ? window.AgentChatIcons.svg(name, { size }) : '';
renderApiBotMemory = async function renderMemoryWorkspace(body, bot) {
  document.querySelector('#memory-workspace')?.dispatchEvent(new Event('close'));
  document.querySelector('#memory-workspace')?.remove();
  if (!document.querySelector('link[data-memory-workspace]')) {
    const style = document.createElement('link');
    style.rel = 'stylesheet'; style.href = '/memory-workspace.css?v=20261207b';
    style.dataset.memoryWorkspace = 'true'; document.head.append(style);
  }
  const dialog = document.createElement('dialog');
  dialog.id = 'memory-workspace';
  dialog.setAttribute('aria-labelledby', 'mw-title');
  const engine = bot.memoryEngine || {};
  const anchorCfg = bot.sessionAnchor || {};
  const hippoCfg = bot.hippocampus || {};
  dialog.innerHTML = `
    <header class="mw-header">
      <i class="mw-elem" aria-hidden="true"><em id="mw-elem-n">0</em><b>${esc(Array.from(String(bot.name || '记'))[0])}</b></i>
      <div class="mw-heading"><h2 id="mw-title">记忆星网</h2><span class="mw-eyebrow">${esc(bot.name)}</span></div>
      <div class="mw-header-actions"><span class="mw-state" data-on="${engine.enhanced ? 'true' : 'false'}">${engine.enhanced ? '增强版已启用' : '增强版未启用'}</span><button type="button" class="mw-close" aria-label="关闭记忆星网" title="关闭">${mwIcon('x', 18) || '×'}</button></div>
    </header>
    <div class="mw-layout">
      <aside class="mw-sidebar">
        <label class="mw-label" for="mw-zone">分区<span class="mw-info" title="私聊记忆属于当前 Bot；群聊分区遵循本群的访问权限。">${mwIcon('info', 13)}</span></label>
        <select id="mw-zone" title="私聊记忆属于当前 Bot；群聊分区遵循本群的访问权限。"><option value="">${esc(bot.name)} · 私聊</option></select>
        <details class="mw-settings" open><summary>${mwIcon('settings', 14)}<span>设置</span></summary>
          <label class="mw-option"><span><b>增强版</b><small>改善旧事回忆与历史更正</small></span><input id="mw-enhanced" type="checkbox" ${engine.enhanced ? 'checked' : ''}></label>
          <label class="mw-option"><span><b>基础检索</b><small>回答时查找相关记忆</small></span><input id="mw-basic" type="checkbox" ${engine.layered !== false ? 'checked' : ''}></label>
          <label class="mw-option"><span><b>自动记录</b><small>保存私聊中值得记住的信息</small></span><input id="mw-auto" type="checkbox" ${engine.autoCapture ? 'checked' : ''}></label>
          <label class="mw-option"><span><b>会话锚点</b><small>保持长对话场景、事实与约定一致</small></span><input id="mw-anchor" type="checkbox" ${anchorCfg.enabled !== false ? 'checked' : ''}></label>
          <label class="mw-option"><span><b>长期近况</b><small>后台提炼近况与偏好，仅在相关话题参考</small></span><input id="mw-hippo" type="checkbox" ${hippoCfg.enabled !== false ? 'checked' : ''}></label>
          <label class="mw-option"><span><b>跨助手共享</b><small>同账号其他助手可参考无隐私共享动态</small></span><input id="mw-hippo-share" type="checkbox" ${hippoCfg.shareNotes !== false ? 'checked' : ''}></label>
          <button type="button" id="mw-save">保存设置</button>
        </details>
        <button type="button" id="mw-export" class="mw-export" title="导出私聊记忆（JSON）">${mwIcon('download', 14)}<span>导出私聊记忆</span></button>
      </aside>
      <main class="mw-main">
        <div class="mw-toolbar"><nav class="mw-views" aria-label="记忆视图"><button type="button" data-mw-view="list" aria-pressed="true" title="记忆列表">${mwIcon('clipboard-list', 15)}<span>列表</span></button><button type="button" data-mw-view="network" aria-pressed="false" title="把记忆按主题画成星图">${mwIcon('atom', 15)}<span>星网</span></button><button type="button" data-mw-view="context" aria-pressed="false" title="近期近况与会话锚点">${mwIcon('clock', 15)}<span>近况与锚点</span></button><button type="button" data-mw-view="trace" aria-pressed="false" title="上一轮回答时，Bot 实际翻了哪几条记忆（排查用）" hidden>${mwIcon('target', 15)}<span>召回明细</span></button></nav>
        <div class="mw-search">${mwIcon('search', 15) || '<span aria-hidden="true">⌕</span>'}<input id="mw-search" type="search" placeholder="搜索内容或标签" aria-label="搜索记忆"></div><button type="button" class="mw-primary" id="mw-new">${mwIcon('plus', 15)}<span>新记忆</span></button></div>
        <div id="mw-list-view">
        <form id="mw-editor" class="mw-editor" hidden>
          <label for="mw-text">记下值得以后记住的事</label><textarea id="mw-text" rows="4" maxlength="128000" required placeholder="例如，下次取件改到竹雨亭。"></textarea>
          <div class="mw-editor-bottom"><input id="mw-tags" maxlength="160" placeholder="标签，用逗号分隔" aria-label="记忆标签"><button type="button" id="mw-cancel">取消</button><button type="submit" class="mw-primary">保存记忆</button></div>
        </form>
        <div class="mw-list-heading"><span id="mw-count">正在读取记忆</span><span id="mw-status" role="status" aria-live="polite"></span></div>
        <div id="mw-list" class="mw-list"></div></div><div id="mw-network-view" hidden></div><div id="mw-context-view" hidden></div>
      </main>
    </div>`;
  document.body.append(dialog);
  if (matchMedia('(max-width: 700px)').matches) dialog.querySelector('.mw-settings').open = false;
  body.innerHTML = '<button type="button" class="primary">展开记忆星网</button>';
  body.firstElementChild.onclick = () => dialog.showModal();
  const $m = selector => dialog.querySelector(selector);
  const base = '/api/apibots/' + encodeURIComponent(bot.id);
  let entries = [], generation = 0, viewTicket = 0, contextTicket = 0, editing = null, limit = 50, searchTimer, disposeNetwork;
  const status = text => { if (dialog.isConnected) $m('#mw-status').textContent = text; };
  const zone = () => $m('#mw-zone').value;
  const live = () => dialog.isConnected && dialog.open;
  const syncHippoShareState = () => {
    $m('#mw-hippo-share').disabled = !$m('#mw-hippo').checked;
  };
  syncHippoShareState();
  $m('#mw-hippo').onchange = syncHippoShareState;
  const close = () => {
    dialog.classList.remove('mw-visible');
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) dialog.close();
    else setTimeout(() => { if (dialog.isConnected && dialog.open) dialog.close(); }, 160);
  };
  dialog.querySelector('.mw-close').onclick = close;
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('close', () => {
    generation++; viewTicket++; contextTicket++; clearTimeout(searchTimer);
    disposeNetwork?.(); disposeNetwork = null;
    $m('#mw-network-view').replaceChildren();
    $m('#mw-context-view').replaceChildren();
  });
  const formatTimeLabel = ts => {
    const num = Number(ts) || 0;
    if (!num) return '';
    const d = new Date(num);
    if (!Number.isFinite(d.getTime())) return '';
    const diffMs = Date.now() - num;
    if (diffMs >= 0 && diffMs < 60000) return '刚刚';
    if (diffMs >= 60000 && diffMs < 3600000) return `${Math.floor(diffMs / 60000)} 分钟前`;
    return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour12: false, hour: '2-digit', minute: '2-digit' });
  };
  const makeEl = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const loadContextView = async () => {
    const ticket = ++contextTicket;
    const target = $m('#mw-context-view');
    target.replaceChildren(makeEl('div', 'mw-ctx-empty', '正在读取近期近况与会话锚点…'));
    const [hippoOutcome, anchorOutcome] = await Promise.allSettled([
      api(base + '/hippocampus'),
      api(base + '/session-anchor'),
    ]);
    if (!live() || ticket !== contextTicket || target.hidden) return;
    target.replaceChildren();
    const grid = makeEl('div', 'mw-context-grid');

    const hPanel = makeEl('section', 'mw-ctx-panel');
    const hHead = makeEl('div', 'mw-ctx-head');
    hHead.append(makeEl('h3', '', '长期近况（海马体）'));
    const hBtn = makeEl('button', '', '立即提炼');
    hBtn.type = 'button';
    hPanel.append(hHead);
    if (hippoOutcome.status === 'rejected') {
      hBtn.disabled = true;
      hHead.append(hBtn);
      hPanel.append(makeEl('p', 'mw-ctx-empty', '当前服务端暂未启用或读取失败：' + (hippoOutcome.reason?.message || '未知错误')));
    } else {
      const hData = hippoOutcome.value || {};
      hHead.append(hBtn);
      const hMeta = [
        $m('#mw-hippo').checked ? '已开启' : '已暂停自动更新',
        hData.lastConsolidatedAt ? `上次提炼：${formatTimeLabel(hData.lastConsolidatedAt)}` : '尚未提炼',
      ].join(' · ');
      hPanel.append(makeEl('p', 'mw-ctx-meta', hMeta));
      const sharedList = Array.isArray(hData.sharedNotes) ? hData.sharedNotes : (Array.isArray(hData.familyNotes) ? hData.familyNotes : []);
      const sections = [
        ['近期动态', Array.isArray(hData.recentLife) ? hData.recentLife : [], false],
        ['待跟进', Array.isArray(hData.openLoops) ? hData.openLoops : [], false],
        ['长期偏好', Array.isArray(hData.preferences) ? hData.preferences : [], false],
        ['跨助手共享动态', sharedList, true],
      ];
      let hasAny = false;
      for (const [label, list, isShared] of sections) {
        if (!list.length) continue;
        hasAny = true;
        const group = makeEl('div', 'mw-ctx-group');
        group.append(makeEl('h4', '', label));
        const chips = makeEl('div', 'mw-ctx-chips');
        for (const item of list) {
          const text = String(item?.text || '').trim();
          if (!text) continue;
          const prefix = isShared && item?.from && item.from !== bot.name ? `${item.from} · ` : '';
          const timeText = item?.at ? ` (${formatTimeLabel(item.at)})` : '';
          chips.append(makeEl('span', 'mw-ctx-chip', `${prefix}${text}${timeText}`));
        }
        group.append(chips);
        hPanel.append(group);
      }
      if (!hasAny) {
        hPanel.append(makeEl('p', 'mw-ctx-empty', '暂无提取出的近期事实或偏好（纯寒暄与私密内容不会入库）。'));
      }
      hBtn.onclick = async () => {
        hBtn.disabled = true;
        status('正在提炼近期记忆…');
        try {
          const out = await api(base + '/hippocampus/consolidate', { method: 'POST', body: '{}' });
          if (!live() || ticket !== contextTicket) return;
          status(out?.result?.skipped ? '近期可提炼的新对话不足' : '近期记忆已提炼');
          await loadContextView();
        } catch (err) {
          status(err.message);
          hBtn.disabled = false;
        }
      };
    }

    const aPanel = makeEl('section', 'mw-ctx-panel');
    const aHead = makeEl('div', 'mw-ctx-head');
    aHead.append(makeEl('h3', '', '会话锚点'));
    const aBtn = makeEl('button', '', '刷新当前锚点');
    aBtn.type = 'button';
    aPanel.append(aHead);
    if (anchorOutcome.status === 'rejected') {
      aBtn.disabled = true;
      aHead.append(aBtn);
      aPanel.append(makeEl('p', 'mw-ctx-empty', '当前服务端暂未启用或读取失败：' + (anchorOutcome.reason?.message || '未知错误')));
    } else {
      const aData = anchorOutcome.value || {};
      aHead.append(aBtn);
      aPanel.append(makeEl('p', 'mw-ctx-meta', ($m('#mw-anchor').checked ? '已开启' : '已暂停') + ' · 间隔超过 3 小时自动休眠，不串入新场景'));
      const sessionsMap = aData.sessions && typeof aData.sessions === 'object' ? aData.sessions : {};
      const anchorList = Object.values(sessionsMap)
        .filter(item => item && typeof item === 'object')
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
      if (!anchorList.length) {
        aPanel.append(makeEl('p', 'mw-ctx-empty', '暂无会话锚点（连续对话几轮后会在后台自动提取，或点击右上角“刷新当前锚点”立即生成）。'));
      } else {
        const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
        for (const anchor of anchorList.slice(0, 6)) {
          const card = makeEl('article', 'mw-ctx-anchor');
          const top = makeEl('div', 'mw-ctx-head');
          const titleText = anchor.scene || anchor.topic || `会话 ${String(anchor.sessionId || '').slice(0, 10)}`;
          top.append(makeEl('strong', '', titleText));
          const active = Number(anchor.lastMessageAt) > 0 && (Date.now() - Number(anchor.lastMessageAt)) < THREE_HOURS_MS;
          const badge = makeEl('span', `mw-ctx-badge ${active ? 'active' : 'idle'}`, active ? '生效中' : '已休眠（超 3 小时）');
          top.append(badge);
          card.append(top);
          const rows = [
            ['场景', anchor.scene],
            ['主线', anchor.topic],
            ['已确认', Array.isArray(anchor.facts) && anchor.facts.length ? anchor.facts.join('、') : ''],
            ['约定', Array.isArray(anchor.constraints) && anchor.constraints.length ? anchor.constraints.join('、') : ''],
            ['待续', Array.isArray(anchor.openItems) && anchor.openItems.length ? anchor.openItems.join('、') : ''],
          ];
          for (const [key, val] of rows) {
            if (!val) continue;
            card.append(makeEl('div', 'mw-ctx-row', `${key}：${val}`));
          }
          if (anchor.updatedAt) {
            card.append(makeEl('div', 'mw-ctx-meta', `更新于 ${formatTimeLabel(anchor.updatedAt)} · 会话 ${String(anchor.sessionId || '').slice(0, 12)}`));
          }
          aPanel.append(card);
        }
      }
      aBtn.onclick = async () => {
        aBtn.disabled = true;
        status('正在刷新会话锚点…');
        try {
          const out = await api(base + '/session-anchor/refresh', { method: 'POST', body: '{}' });
          if (!live() || ticket !== contextTicket) return;
          status(out?.result?.skipped ? '当前私聊有效消息不足，暂未生成锚点' : '会话锚点已刷新');
          await loadContextView();
        } catch (err) {
          status(err.message);
          aBtn.disabled = false;
        }
      };
    }

    grid.append(hPanel, aPanel);
    target.append(grid);
  };
  for (const button of dialog.querySelectorAll('[data-mw-view]')) button.onclick = async () => {
    const view = button.dataset.mwView;
    const isList = view === 'list';
    const isContext = view === 'context';
    const isNetOrTrace = view === 'network' || view === 'trace';
    $m('#mw-list-view').hidden = !isList;
    dialog.querySelector('.mw-search').hidden = !isList;
    $m('#mw-new').hidden = !isList || Boolean(zone());
    $m('#mw-network-view').hidden = !isNetOrTrace;
    $m('#mw-context-view').hidden = !isContext;
    dialog.querySelectorAll('[data-mw-view]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    contextTicket++;
    disposeNetwork?.(); disposeNetwork = null;
    if (!isContext) $m('#mw-context-view').replaceChildren();
    const target = $m('#mw-network-view');
    target.replaceChildren();
    if (isNetOrTrace) {
      // 12-07：「星网」永远画星图（私聊记忆 + 技能）；分层召回的调试面板挪到「召回明细」，免得开了增强版就满屏英文字段。
      const ticket = ++viewTicket;
      const stale = () => !live() || target.hidden || ticket !== viewTicket;
      const keep = cleanup => { if (stale()) cleanup?.(); else disposeNetwork = cleanup; };
      if (zone()) target.textContent = '星网只画这个 Bot 自己的私聊记忆。群聊分区请在「列表」里看。';
      else if (view === 'trace') {
        try {
          const initial = await api(base + '/memory-view?offset=0&limit=50');
          if (stale()) return;
          if (initial?.enabled !== true || typeof mountLayeredMemoryView !== 'function') { target.textContent = '这个 Bot 没开分层记忆，没有召回明细。'; return; }
          const note = document.createElement('p'); note.className = 'mw-trace-note';
          note.textContent = '排查用：上一轮回答时，Bot 实际翻了哪几条记忆、各占多少字。平常不用看；星图请切回「星网」。';
          const holder = document.createElement('div'); target.replaceChildren(note, holder);
          keep(mountLayeredMemoryView(holder, bot, initial));
        } catch (error) { if (!stale()) target.textContent = '读取失败，' + error.message; }
      } else if (typeof buildApiBotBrainModel === 'function' && typeof createApiBotBrainView === 'function') {
        target.textContent = '正在读取记忆…';
        try {
          const [memory, skills, directory] = await Promise.all([api(base + '/memory'), api(base + '/skills').catch(() => ({ skills: [] })), readAgentChatDirectory()]);
          if (stale()) return;
          keep(createApiBotBrainView(target, buildApiBotBrainModel(memory.entries || [], skills.skills || [], directory)));
        } catch (error) { if (!stale()) target.textContent = '读取失败，' + error.message; }
      } else target.textContent = '星网暂时无法加载，请刷新页面重试。';
    } else {
      viewTicket++;
      if (isContext) await loadContextView();
    }
  };
  // 只有开了分层记忆的 Bot 才露出「召回明细」。
  api(base + '/memory-view?offset=0&limit=1').then(data => { if (dialog.isConnected && data?.enabled === true) $m('[data-mw-view="trace"]').hidden = false; }).catch(() => {});
  const open = () => { dialog.showModal(); requestAnimationFrame(() => requestAnimationFrame(() => dialog.classList.add('mw-visible'))); };
  body.firstElementChild.onclick = open;
  const dateLabel = value => {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN') : '';
  };
  const render = () => {
    const query = $m('#mw-search').value.trim().toLocaleLowerCase();
    const visible = entries.filter(entry => [entry.text, entry.summary, ...(entry.tags || [])].filter(Boolean).join(' ').toLocaleLowerCase().includes(query));
    const list = $m('#mw-list'); list.replaceChildren();
    $m('#mw-count').textContent = query ? `${visible.length} / ${entries.length}` : `${entries.length} 条`;
    $m('#mw-elem-n').textContent = String(entries.length);
    if (!visible.length) {
      const empty = document.createElement('div'); empty.className = 'mw-empty';
      const title = document.createElement('h3'); title.textContent = query ? '没有匹配的记忆' : '这里还没有记忆';
      const text = document.createElement('p'); text.textContent = query ? '换一个关键词试试。' : zone() ? '本群可访问的记忆会显示在这里。' : '把重要的约定、偏好或更正记下来。';
      empty.append(title, text); list.append(empty); return;
    }
    const fragment = document.createDocumentFragment();
    for (const entry of visible.slice(0, limit)) {
      const row = document.createElement('article'); row.className = 'mw-card';
      const no = document.createElement('span'); no.className = 'mw-no'; no.textContent = String(entries.indexOf(entry) + 1).padStart(3, '0'); row.append(no);
      const copy = document.createElement('p'); copy.className = 'mw-copy'; copy.textContent = zone() ? entry.summary : entry.text;
      const meta = document.createElement('div'); meta.className = 'mw-meta';
      const source = zone() ? '群聊记录' : entry.source === 'auto' ? '自动记录' : entry.source === 'manual' || !entry.source ? '手动记录' : '导入记录';
      const src = document.createElement('span'); src.className = 'mw-src'; src.title = source;
      src.innerHTML = mwIcon(zone() ? 'users' : entry.source === 'auto' ? 'zap' : entry.source === 'manual' || !entry.source ? 'edit' : 'download', 13);
      src.append(source);
      const date = document.createElement('time'); date.textContent = dateLabel(entry.createdAt || entry.created_at);
      const info = document.createElement('span'); info.className = 'mw-tags';
      for (const tag of entry.tags || []) { const chip = document.createElement('i'); chip.textContent = '#' + tag; info.append(chip); }
      meta.append(src, date, info);
      if (!zone()) {
        const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'mw-act'; edit.title = '编辑'; edit.setAttribute('aria-label', '编辑'); edit.innerHTML = mwIcon('edit', 14) || '编辑';
        edit.onclick = () => { editing = entry.id; $m('#mw-editor').hidden = false; $m('#mw-text').value = entry.text; $m('#mw-tags').value = (entry.tags || []).join('，'); $m('#mw-text').focus(); };
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'mw-act mw-delete'; remove.title = '删除'; remove.setAttribute('aria-label', '删除'); remove.innerHTML = mwIcon('trash', 14) || '删除';
        remove.onclick = async () => {
          const yes = await confirmAction({ title:'删除记忆', message:'确定删除这条记忆吗？', okText:'删除' });
          if (!yes || !live()) return;
          remove.disabled = true;
          try { await api(base + '/memory/' + encodeURIComponent(entry.id), { method:'DELETE' }); await load(); status('已删除记忆'); }
          catch (error) { status(error.message); remove.disabled = false; }
        };
        meta.append(edit, remove);
      }
      row.append(copy, meta); fragment.append(row);
    }
    list.append(fragment);
    if (visible.length > limit) {
      const more = document.createElement('button'); more.type = 'button';
      more.textContent = `再显示 ${Math.min(50, visible.length - limit)} 条`;
      more.onclick = () => { limit += 50; render(); }; list.append(more);
    }
  };
  const load = async () => {
    const ticket = ++generation, selected = zone();
    $m('#mw-new').hidden = Boolean(selected) || $m('#mw-list-view').hidden; $m('#mw-editor').hidden = true;
    status('正在读取…');
    try {
      const data = await api(selected ? '/api/groups/' + encodeURIComponent(selected) + '/memory' : base + '/memory');
      if (!live() || ticket !== generation) return;
      entries = selected ? data.cards || [] : data.entries || []; limit = 50;
      render(); status('');
    } catch (error) { if (live() && ticket === generation) status('读取失败，' + error.message); }
  };
  $m('#mw-zone').onchange = load;
  $m('#mw-search').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { limit = 50; if (live()) render(); }, 120);
  };
  $m('#mw-new').onclick = () => { editing = null; $m('#mw-editor').reset(); $m('#mw-editor').hidden = false; $m('#mw-text').focus(); };
  $m('#mw-cancel').onclick = () => { editing = null; $m('#mw-editor').hidden = true; };
  $m('#mw-editor').onsubmit = async event => {
    event.preventDefault();
    const text = $m('#mw-text').value.trim(); if (!text) return;
    const button = event.submitter; button.disabled = true;
    try {
      await api(base + '/memory' + (editing ? '/' + encodeURIComponent(editing) : ''), { method:editing ? 'PATCH' : 'POST', body:JSON.stringify({ text, tags:$m('#mw-tags').value }) });
      if (!live()) return;
      editing = null; await load(); status('记忆已保存');
    } catch (error) { status(error.message); } finally { button.disabled = false; }
  };
  $m('#mw-save').onclick = async () => {
    const button = $m('#mw-save'); button.disabled = true;
    try {
      const data = await api(base, { method:'PATCH', body:JSON.stringify({
        memoryEngine:{
          enhanced:$m('#mw-enhanced').checked, layered:$m('#mw-basic').checked, autoCapture:$m('#mw-auto').checked
        },
        sessionAnchor:{ enabled:$m('#mw-anchor').checked },
        hippocampus:{ enabled:$m('#mw-hippo').checked, shareNotes:$m('#mw-hippo-share').checked }
      }) });
      Object.assign(bot, data.bot || {});
      $m('#mw-anchor').checked = bot.sessionAnchor?.enabled !== false;
      $m('#mw-hippo').checked = bot.hippocampus?.enabled !== false;
      $m('#mw-hippo-share').checked = bot.hippocampus?.shareNotes !== false;
      syncHippoShareState();
      dialog.querySelector('.mw-state').textContent = bot.memoryEngine?.enhanced ? '增强版已启用' : '增强版未启用';
      dialog.querySelector('.mw-state').dataset.on = String(bot.memoryEngine?.enhanced === true);
      status('设置已保存');
      if (!$m('#mw-context-view').hidden) await loadContextView();
    } catch (error) { status(error.message); } finally { button.disabled = false; }
  };
  $m('#mw-export').onclick = async () => {
    try {
      const data = await api(base + '/memory');
      const url = URL.createObjectURL(new Blob([JSON.stringify({botId:bot.id,name:bot.name,entries:data.entries||[]},null,2)],{type:'application/json'}));
      const link = document.createElement('a'); link.href = url; link.download = '记忆-' + bot.id + '.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000); status('已导出私聊记忆');
    } catch (error) { status(error.message); }
  };
  open();
  await load();
  api('/api/social').then(data => {
    if (!dialog.isConnected) return;
    for (const group of data.groups || []) {
      const option = document.createElement('option'); option.value = group.id; option.textContent = '群聊 · ' + group.name; $m('#mw-zone').append(option);
    }
  }).catch(() => status('群聊分区暂时无法读取'));
};
window.openMemoryWorkspace = (body, bot) => renderApiBotMemory(body, bot);
renderApiBotBrain = (body, bot) => renderApiBotMemory(body, bot);
const memoryTabObserver = new MutationObserver(() => {
  const memory = document.querySelector('[data-apibot-tab="memory"]');
  if (memory && memory.textContent !== '记忆星网') memory.textContent = '记忆星网';
  const old = document.querySelector('[data-apibot-tab="brain"]');
  if (old) old.hidden = true;
});
memoryTabObserver.observe(document.body, { childList:true, subtree:true });
