/* 导航栏「记忆」页（12-07 · Claude）
 * 原来这一页只列「本地连接的 Bot」的记忆镜像，AI Bot 不在里面，也进不了星网。
 * 现在：左边选 Bot（AI Bot + 本地 Bot），右边直接是这个 Bot 的记忆星网。
 *   - AI Bot：读 /api/apibots/:id/memory + /skills（和记忆工作台、详情面板同一套接口）；「管理记忆」打开原来的记忆工作台弹窗。
 *   - 本地 Bot：读 /api/memory/:agentId（平台镜像）；「管理记忆」切到原来的编辑界面（旧 DOM 原样保留，事件不变）。
 * 做法：覆盖 market.min.js 里的全局 renderMemory（app.js 切到 memory 页时调用它）。
 * shortcut: 覆盖全局函数而不是改 market.js——页面加载的是 market.min.js，本机重建不了；能重建 min 后并回 market.js。
 */
(function () {
  'use strict';
  if (typeof window.renderMemory !== 'function') return;
  const page = document.getElementById('workspace-memory');
  const legacy = page?.querySelector('.workspace-body');
  if (!page || !legacy) return;
  if (!document.querySelector('link[data-memory-hub]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = '/memory-hub.css?v=v3s-20261207'; link.dataset.memoryHub = 'true';
    document.head.append(link);
  }
  const ico = (name, size = 16) => window.AgentChatIcons?.has?.(name) ? window.AgentChatIcons.svg(name, { size }) : '';
  const STORE = 'agentchat.memoryHub.selected';
  const legacyRender = window.renderMemory;
  const text = (tag, content, className) => { const el = document.createElement(tag); el.textContent = content; if (className) el.className = className; return el; };
  const initial = name => Array.from(String(name || '?'))[0] || '?';

  page.setAttribute('aria-label', '记忆');
  const title = page.querySelector('.workspace-head h2'); if (title) title.textContent = '记忆';
  const hub = document.createElement('div');
  // #4（12-07）：mh-full = 星图铺满整页；Bot 列表、主题胶囊、条目详情都改成可收起的浮层抽屉
  hub.className = 'mh mh-full';
  const SIDE_KEY = 'agentchat.memoryHub.side';
  hub.innerHTML = `
    <aside class="mh-side" aria-label="选择 Bot">
      <p class="mh-side-lead">选一个 Bot，看它记住了什么</p>
      <div class="mh-bots"></div>
    </aside>
    <section class="mh-main">
      <header class="mh-head">
        <span class="mh-avatar" aria-hidden="true"></span>
        <div class="mh-who"><h3 class="mh-name">记忆</h3><p class="mh-sub"></p></div>
        <div class="mh-actions">
          <button type="button" class="mh-btn" data-mh="bots" data-icon="users" aria-expanded="false" title="切换 Bot"><span>切换 Bot</span></button>
          <button type="button" class="mh-btn" data-mh="characters" data-open-characters data-icon="users" aria-label="酒馆角色" title="酒馆角色 · 本机 Bot"><span>酒馆角色</span></button>
          <button type="button" class="mh-btn" data-mh="kb" data-icon="book" aria-pressed="false" title="管理本机离线私密知识库 (RAG)"><span>本地知识库</span></button>
          <button type="button" class="mh-btn mh-primary" data-mh="manage" data-icon="edit"><span>管理记忆</span></button>
          <details class="ux-memory-more"><summary class="mh-btn">更多</summary><div>
          <button type="button" class="mh-btn" data-mh="external" data-icon="upload" title="把 DeepSeek Harness / Claude Code / Codex 等外部会话导入成记忆"><span>接入外部 Agent</span></button>
          <button type="button" class="mh-btn" data-mh="refresh" data-icon="refresh" title="重新读取"><span>刷新</span></button>
          </div></details>
        </div>
      </header>
      <div class="mh-stage" aria-live="polite"></div>
      <div class="mh-kb" hidden></div>
      <div class="mh-legacy" hidden></div>
    </section>`;
  legacy.before(hub);
  hub.querySelector('.mh-legacy').append(legacy);
  legacy.classList.add('mh-legacy-body');
  const $ = selector => hub.querySelector(selector);
  const more=$('.ux-memory-more');
  hub.addEventListener('click',e=>{if(!e.target.closest('.ux-memory-more summary'))more.open=false;});
  more.addEventListener('keydown',e=>{if(e.key==='Escape'){more.open=false;more.querySelector('summary').focus();}});
  const guide=document.createElement('button');
  guide.type='button'; guide.className='ux-guide';guide.dataset.uxGuide='chat';
  guide.setAttribute('aria-label','新手指南');guide.innerHTML='<b aria-hidden="true">?</b><span>新手指南</span>';
  page.querySelector('.workspace-head')?.append(guide);

  let bots = [], selectedKey = localStorage.getItem(STORE) || '', generation = 0, dispose = null, managing = false, kbOpen = false, disposeKb = null;
  const counts = new Map();
  const current = () => bots.find(b => b.key === selectedKey);

  function renderBots() {
    const box = $('.mh-bots'); box.replaceChildren();
    const sections = [['api', 'AI Bot'], ['local', '本地连接的 Bot']];
    for (const [kind, label] of sections) {
      const list = bots.filter(b => b.kind === kind);
      if (!list.length) continue;
      box.append(text('h4', label, 'mh-group'));
      for (const bot of list) {
        const button = document.createElement('button'); button.type = 'button';
        button.className = 'mh-bot' + (bot.key === selectedKey ? ' active' : '');
        button.setAttribute('aria-pressed', String(bot.key === selectedKey));
        const avatar = text('span', '', 'mh-avatar sm');
        if (bot.avatar) { const img = document.createElement('img'); img.src = bot.avatar; img.alt = ''; avatar.append(img); } else avatar.textContent = initial(bot.name);
        const copy = text('span', '', 'mh-bot-copy');
        copy.append(text('b', bot.name), text('small', counts.has(bot.key) ? `${counts.get(bot.key)} 条记忆` : kind === 'api' ? (bot.model || 'AI Bot') : '本地 Bot'));
        button.append(avatar, copy);
        button.onclick = () => select(bot.key);
        box.append(button);
      }
    }
    if (!bots.length) {
      const empty = text('div', '', 'mh-side-empty');
      empty.append(text('p', '还没有 Bot。'), text('small', '点「酒馆角色」导入角色，或去 AI 新建助手。'));
      box.append(empty);
    }
  }

  function renderHead(bot, count) {
    const avatar = $('.mh-head .mh-avatar'); avatar.replaceChildren();
    if (bot?.avatar) { const img = document.createElement('img'); img.src = bot.avatar; img.alt = ''; avatar.append(img); } else avatar.textContent = bot ? initial(bot.name) : '';
    avatar.hidden = !bot;
    $('.mh-name').textContent = bot ? bot.name : '记忆';
    const sub = [];
    if (bot) sub.push(bot.kind === 'api' ? 'AI Bot' : '本地 Bot');
    if (bot && count != null) sub.push(`${count} 条记忆`);
    if (bot?.kind === 'api') sub.push(bot.memoryEngine?.autoCapture ? '会自动记下私聊里值得记住的事' : '只记你手动添加的');
    if (bot?.kind === 'local') sub.push('平台上的镜像，真正的记忆在它自己的电脑上');
    $('.mh-sub').textContent = sub.join(' · ');
    $('.mh-actions').hidden = false;
    for (const key of ['refresh', 'manage']) { const b = $(`[data-mh="${key}"]`); if (b) b.hidden = !bot; }
    // icons.js 由 ui-airy.js 异步加载，本脚本执行时多半还没到，所以图标在每次渲染头部时补。
    for (const button of hub.querySelectorAll('[data-icon]')) if (!button.querySelector('svg')) button.insertAdjacentHTML('afterbegin', ico(button.dataset.icon, 15));
    const manage = $('[data-mh="manage"]');
    manage.querySelector('span').textContent = managing ? '回到星网' : '管理记忆';
    manage.title = bot?.kind === 'api' ? '增删改记忆、记忆设置、导出' : '手动记一条、置顶、编辑、删除、人设摘要';
  }

  let detailObserver = null, suspended = true;
  function disposeStage() {
    detailObserver?.disconnect();
    detailObserver = null;
    dispose?.();
    dispose = null;
  }
  function suspend() {
    if (suspended) return;
    suspended = true;
    ++generation;
    disposeStage();
    disposeKb?.();
    disposeKb=null;
    $('.ux-memory-more').open=false;
    delete page.dataset.loaded;
  }
  window.AgentChatMemoryHub = { suspend };
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', e => {
    if (e.persisted && !page.classList.contains('hidden')) window.renderMemory();
  });

  function stageMessage(message, detail) {
    disposeStage();
    const box = text('div', '', 'mh-message');
    box.append(text('p', message)); if (detail) box.append(text('small', detail));
    $('.mh-stage').replaceChildren(box);
  }

  async function mountStage() {
    if (suspended || managing) return;
    const bot = current(), ticket = ++generation;
    disposeStage();
    renderBots(); renderHead(bot, counts.get(selectedKey));
    if(kbOpen)return;
    if (!bot) { stageMessage(bots.length ? '点「切换 Bot」选择助手。' : '点「本地知识库」导入资料，或去 AI 创建助手。'); return; }
    stageMessage('正在读取记忆…');
    try {
      let entries, skills = [];
      if (bot.kind === 'api') {
        const base = '/api/apibots/' + encodeURIComponent(bot.id);
        const [memory, skillData] = await Promise.all([api(base + '/memory'), api(base + '/skills').catch(() => ({ skills: [] }))]);
        entries = memory.entries || []; skills = skillData.skills || [];
      } else {
        const data = await api('/api/memory/' + encodeURIComponent(bot.id));
        entries = (data.entries || []).map(e => ({ ...e, createdAt: e.createdAt || e.at }));
      }
      const directory = typeof readAgentChatDirectory === 'function' ? await readAgentChatDirectory() : undefined;
      if (ticket !== generation || !hub.isConnected) return;
      counts.set(bot.key, entries.length); renderBots(); renderHead(bot, entries.length);
      if (typeof buildApiBotBrainModel !== 'function' || typeof createApiBotBrainView !== 'function') { stageMessage('星网脚本没加载上，请刷新页面再试。'); return; }
      const holder = document.createElement('div'); $('.mh-stage').replaceChildren(holder);
      dispose = createApiBotBrainView(holder, buildApiBotBrainModel(entries, skills, directory));
      decorateStarNet(holder);
    } catch (error) {
      if (ticket === generation) stageMessage('没能读取记忆', window.AgentChatUX?.explain(error,'memory') || '打开「更多」再点「刷新」。');
    }
  }

  function setKbOpen(on) {
    kbOpen = Boolean(on);
    const kbEl = $('.mh-kb');
    const btn = $('[data-mh="kb"]');
    if (btn) {
      btn.setAttribute('aria-pressed', String(kbOpen));
      btn.classList.toggle('mh-primary', kbOpen);
      const sp = btn.querySelector('span');
      if (sp) sp.textContent = kbOpen ? '回到星网' : '本地知识库';
    }
    if (kbOpen) {
      ++generation;
      managing = false;
      $('.mh-legacy').hidden = true;
      $('.mh-stage').hidden = true;
      kbEl.hidden = false;
      disposeStage();
      disposeKb?.();
      if (typeof window.AgentChatLocalKB?.mount === 'function') {
        disposeKb = window.AgentChatLocalKB.mount(kbEl);
      } else {
        kbEl.innerHTML = '<div style="padding:20px;color:var(--muted-text,#999);">本地知识库脚本未加载，请刷新页面。</div>';
      }
    } else {
      disposeKb?.();
      disposeKb = null;
      kbEl.hidden = true;
      $('.mh-stage').hidden = managing;
      if (!managing) mountStage();
    }
  }

  function setManaging(on) {
    if (on && kbOpen) setKbOpen(false);
    const bot = current(), was = managing;
    managing = Boolean(on && bot?.kind === 'local');
    $('.mh-stage').hidden = managing || kbOpen; $('.mh-legacy').hidden = !managing;
    hub.classList.toggle('is-managing', managing);
    renderHead(bot, counts.get(selectedKey));
    if (managing) { ++generation; disposeStage(); }
    if (managing && typeof selectMemoryBot === 'function') selectMemoryBot(bot.id);
    else if (was && !managing && !kbOpen) mountStage(); // 从编辑界面回来，重读一次，改动立刻反映到星网
  }

  function setSide(open) {
    hub.classList.toggle('is-side-open', Boolean(open));
    $('[data-mh="bots"]')?.setAttribute('aria-expanded', String(Boolean(open)));
    try { localStorage.setItem(SIDE_KEY, open ? '1' : '0'); } catch { /* ignore */ }
  }
  setSide(localStorage.getItem(SIDE_KEY) === '1');
  $('[data-mh="bots"]').onclick = () => setSide(!hub.classList.contains('is-side-open'));
  $('[data-mh="kb"]').onclick = e => {
    setKbOpen(!kbOpen);
    if(!e.currentTarget.hasAttribute('data-guide-jump'))window.AgentChatUX?.write('memory.view',kbOpen?'kb':'star');
  };
  $('[data-mh="external"]').onclick = () => {
    const bot = current();
    if (typeof window.openExternalMemoryWizard === 'function') window.openExternalMemoryWizard({ botId: bot?.kind === 'api' ? bot.id : '' });
  };
  window.addEventListener('external-memory-imported', (e) => {
    const bot = current();
    if (bot?.kind === 'api' && (!e.detail?.botId || e.detail.botId === bot.id) && hub.isConnected) mountStage();
  });
  // 星图浮层：主题胶囊（底部）与条目/详情（右侧）都能收起，不挡拖动旋转与缩放
  function decorateStarNet(holder) {
    const sn = holder.querySelector('.sn');
    const viewport = sn?.querySelector('.sn-viewport');
    if (!sn || !viewport || sn.dataset.decorated) return;
    sn.dataset.decorated = '1';
    sn.classList.add('sn-floating');
    const bar = document.createElement('div');
    bar.className = 'sn-float-bar';
    const mk = (key, label, pressed) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sn-float-btn'; b.dataset.float = key; b.textContent = label;
      b.setAttribute('aria-pressed', String(pressed));
      return b;
    };
    const zonesBtn = mk('zones', '主题筛选', localStorage.getItem('agentchat.memoryHub.zones') !== '0');
    const railBtn = mk('rail', '条目与详情', localStorage.getItem('agentchat.memoryHub.rail') === '1');
    bar.append(zonesBtn, railBtn);
    viewport.append(bar);
    const apply = () => {
      sn.classList.toggle('show-zones', zonesBtn.getAttribute('aria-pressed') === 'true');
      sn.classList.toggle('show-rail', railBtn.getAttribute('aria-pressed') === 'true');
    };
    for (const b of [zonesBtn, railBtn]) b.onclick = () => {
      const on = b.getAttribute('aria-pressed') !== 'true';
      b.setAttribute('aria-pressed', String(on));
      try { localStorage.setItem('agentchat.memoryHub.' + b.dataset.float, on ? '1' : '0'); } catch { /* ignore */ }
      apply();
    };
    // 点中一颗星 → 自动展开右侧详情抽屉
    const detail = sn.querySelector('.sn-detail');
    if (detail) detailObserver = new MutationObserver(() => {
      if (window.AgentChatPrefs?.get?.('memoryAutoDetail') === false) return;
      if (detail.childElementCount && railBtn.getAttribute('aria-pressed') !== 'true') { railBtn.setAttribute('aria-pressed', 'true'); apply(); }
    });
    detailObserver?.observe(detail, { childList: true });
    apply();
  }

  function select(key) {
    setSide(false); // 选完就收起，星图保持铺满
    if (key === selectedKey && !managing) return;
    selectedKey = key; localStorage.setItem(STORE, key);
    if (managing) setManaging(false); else mountStage();
  }

  $('[data-mh="refresh"]').onclick = () => (managing ? setManaging(false) : load());
  $('[data-mh="manage"]').onclick = () => {
    const bot = current(); if (!bot) return;
    if (bot.kind === 'local') { setManaging(!managing); return; }
    if (typeof renderApiBotMemory !== 'function') { stageMessage('记忆工作台没加载上，请刷新页面再试。'); return; }
    Promise.resolve(renderApiBotMemory(document.createElement('div'), bot)).then(() => {
      const dialog = document.getElementById('memory-workspace');
      dialog?.addEventListener('close', () => { if (current() === bot) mountStage(); }, { once: true });
    });
  };

  async function load() {
    const ticket = ++generation;
    stageMessage('正在读取 Bot 列表…');
    const [apiData, memoryData, agentData] = await Promise.all([
      api('/api/apibots').catch(() => ({ bots: [] })),
      api('/api/memory').catch(() => ({ bots: [] })),
      api('/api/agents').catch(() => ({ agents: [] })),
    ]);
    if (ticket !== generation) return;
    const list = [];
    for (const bot of Array.isArray(apiData.bots) ? apiData.bots : []) list.push({ ...bot, key: 'api:' + bot.id, kind: 'api' });
    // 每个 AI Bot 在服务端都挂了一个同 id 的影子 agent（为了能进群），/api/agents 会把它列出来；排掉，免得 AI Bot 在「本地」组里再出现一次、显示 0 条。
    const apiIds = new Set(list.map(b => b.id));
    const locals = new Map((Array.isArray(memoryData.bots) ? memoryData.bots : []).filter(b => !apiIds.has(b.agentId)).map(b => [b.agentId, b]));
    for (const agent of Array.isArray(agentData.agents) ? agentData.agents : []) if (!apiIds.has(agent.id) && !locals.has(agent.id)) locals.set(agent.id, { agentId: agent.id, name: agent.name || agent.id, count: 0 });
    for (const bot of locals.values()) { list.push({ id: bot.agentId, name: bot.name || bot.agentId, key: 'local:' + bot.agentId, kind: 'local' }); counts.set('local:' + bot.agentId, bot.count || 0); }
    const order = { api: 0, local: 1 };
    bots = list.sort((a, b) => order[a.kind] - order[b.kind] || String(a.name).localeCompare(String(b.name), 'zh-CN'));
    if (!current()) selectedKey = bots[0]?.key || '';
    await mountStage();
    const countGeneration = generation;
    // 其余 AI Bot 的条数在后台慢慢补，不挡首屏。
    for (const bot of bots.filter(b => b.kind === 'api' && !counts.has(b.key)).slice(0, 20)) {
      if (suspended || generation !== countGeneration) break;
      try { const data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/memory'); counts.set(bot.key, (data.entries || []).length); if (hub.isConnected && generation === countGeneration && !suspended) renderBots(); }
      catch { /* 条数只是提示，读不到就不显示 */ }
    }
  }

  window.renderMemory = function renderMemoryHub() {
    const returning=suspended;
    suspended = false;
    if(returning && (kbOpen || window.AgentChatUX?.read('memory.view')==='kb'))setKbOpen(true);
    setManaging(false);
    load().catch(error => stageMessage('没能读取记忆', window.AgentChatUX?.explain(error,'memory') || '打开「更多」再点「刷新」。'));
    // 旧界面的数据（本地 Bot 列表、编辑区）照旧准备好，切到「管理记忆」时直接能用。
    try { legacyRender(); } catch { /* 旧界面出错不影响星网 */ }
  };
})();
