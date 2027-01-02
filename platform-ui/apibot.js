// 通用 API Bot 面板：创建、聊天、状态、会话、记忆、人脑网络、技能
// 依赖 app.js 的 api()、$()、esc()、openDialog()

// 暴露到 window：app.js 里的「建群选 Bot」「群邀请」都要读这份列表。
// 以前只在模块作用域，app.js 用 window.apiBotState 永远是 undefined。
const apiBotState = {
  bots: [],
  profiles: [],
  currentId: '',
  current: null,
  sessionId: '',
  sessionByBot: new Map(),
  sessionSnapshotByBot: new Map(),
  manualSessionKey: '',
  sessionRevision: new Map(),
  pagingByBot: new Map(),   // PERF：每个 bot 当前会话的翻页游标
  tab: 'status',
  editing: null,
  activeRuns: new Map(),
  get sending() { return this.activeRuns.size > 0; },
  get activeRun() { return this.activeRuns.get(this.currentId) || this.activeRuns.values().next().value || null; },
};
// 挂到 window，供 app.js 使用
window.apiBotState = apiBotState;

// The shared error handler retries the original first. These containers have their own CSS.
document.addEventListener('error', event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  const box = image.parentElement;
  if (!box?.matches('.apibot-item-avatar, .apibot-avatar, .bot-friend-avatar')) return;
  setTimeout(() => {
    if (image.parentElement === box && image.style.display === 'none') box.textContent = image.dataset.name || '?';
  }, 0);
}, true);

const APIBOT_LAST_SESSION_KEY = 'agent-chat-apibot-last-session-v1';
const isApiBotGroupTitle = (t) => /^群聊[：:]/.test(String(t || '').trim());
const isApiBotTestSession = (s) => Boolean(s?.test) || String(s?.title || '').startsWith('【测试】');
function apiBotLastSessionBucket(botId) {
  const uid = (typeof state !== 'undefined' && state?.myId) || window.state?.myId || '';
  const src = window.AgentChatLocalBots?.enabled?.() ? 'local' : 'cloud';
  return uid && botId ? `${uid}:${src}:${botId}` : '';
}
function readSavedApiBotSessionId(botId) {
  const bucket = apiBotLastSessionBucket(botId);
  if (!bucket) return '';
  try {
    const raw = JSON.parse(localStorage.getItem(APIBOT_LAST_SESSION_KEY) || '{}');
    return typeof raw?.[bucket] === 'string' ? raw[bucket] : '';
  } catch { return ''; }
}
function saveApiBotSessionId(botId, sessionId) {
  const bucket = apiBotLastSessionBucket(botId);
  const sid = String(sessionId || '').trim();
  if (!bucket || !sid) return;
  try {
    const raw = JSON.parse(localStorage.getItem(APIBOT_LAST_SESSION_KEY) || '{}');
    const store = raw && typeof raw === 'object' ? raw : {};
    store[bucket] = sid;
    const entries = Object.entries(store).slice(-64);
    localStorage.setItem(APIBOT_LAST_SESSION_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}
function pickDefaultPrivateSession(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  return list.find((s) => !isApiBotTestSession(s) && !isApiBotGroupTitle(s?.title) && (Number(s?.messages) || 0) > 0)
    || list.find((s) => !isApiBotTestSession(s) && !isApiBotGroupTitle(s?.title))
    || list.find((s) => !isApiBotTestSession(s) && (Number(s?.messages) || 0) > 0)
    || list[0]
    || null;
}
function syncApiBotSessionCache(bot, session) {
  if (!bot?.id || !session?.id) return;
  const msgs = Array.isArray(session.messages) ? session.messages.map((m) => ({ ...m })) : [];
  const snap = {
    id: session.id,
    title: session.title || '',
    updatedAt: Number(session.updatedAt) || Date.now(),
    paging: session.paging || { start: 0, total: msgs.length, hasMore: false },
    messages: msgs.slice(-60),
  };
  apiBotState.sessionSnapshotByBot.set(bot.id, snap);
  if (!isApiBotGroupTitle(snap.title)) saveApiBotSessionId(bot.id, snap.id);
  if (typeof window._saveApiBotBootCache === 'function') {
    window._saveApiBotBootCache(bot.id, {
      bot: apiBotState.current || bot,
      ...(Array.isArray(apiBotState._prefetchedSessions) ? { sessions: apiBotState._prefetchedSessions } : {}),
      session: snap,
    });
  }
}
function appendApiBotSnapshotMessages(bot, sessionId, newMsgs) {
  if (!bot?.id || !sessionId || !Array.isArray(newMsgs) || !newMsgs.length) return;
  const existing = apiBotState.sessionSnapshotByBot.get(bot.id);
  const baseMsgs = (existing && existing.id === sessionId && Array.isArray(existing.messages)) ? existing.messages : [];
  const nextMsgs = [...baseMsgs, ...newMsgs].slice(-60);
  const prevTotal = Number(existing?.id === sessionId ? existing?.paging?.total : 0) || baseMsgs.length;
  const total = Math.max(nextMsgs.length, prevTotal + newMsgs.length);
  const start = Math.max(0, total - nextMsgs.length);
  const prevPaging = apiBotState.pagingByBot.get(bot.id);
  const hasMore = (existing?.id === sessionId && existing?.paging?.hasMore) || (prevPaging?.sessionId === sessionId && prevPaging?.hasMore) || start > 0;
  syncApiBotSessionCache(bot, {
    id: sessionId,
    title: (existing?.id === sessionId && existing?.title) || String(newMsgs[0]?.content || '').slice(0, 30) || '新会话',
    updatedAt: Date.now(),
    paging: { start, total, hasMore },
    messages: nextMsgs,
  });
}

function updateApiBotRunStopButton() {
  let button = document.getElementById('apibot-active-run-stop');
  if (!button) {
    button = document.createElement('button');
    button.id = 'apibot-active-run-stop';
    button.type = 'button';
    button.textContent = '停止当前 Bot 回复';
    button.hidden = true;
    button.style.cssText = 'padding:9px 14px;border:0;border-radius:8px;background:#b42318;color:#fff;font:inherit;box-shadow:0 2px 10px #0003';
    button.onclick = () => { const run=apiBotState.activeRun;if(run){run.stoppedByUser=true;run.controller.abort();} };
    document.body.append(button);
  }
  const run=apiBotState.activeRun;
  button.hidden = !run;
  if (run) {
    button.title = '正在回复：' + (run.botName || 'Bot');
    button.textContent = '停止「' + (run.botName || 'Bot') + '」回复';
    button.onclick = () => { run.stoppedByUser=true; run.controller.abort(); };
  }
}

async function loadApiBots() {
  try {
    const [data, cliBots] = await Promise.all([
      api('/api/apibots'),
      window.AgentChatCliBots?.list?.().catch(() => []) || Promise.resolve([]),
    ]);
    apiBotState.bots = Array.isArray(data.bots) ? data.bots : [];
    apiBotState.cliBots = Array.isArray(cliBots) ? cliBots : [];
  } catch (error) {
    if ($('apibot-list')) $('apibot-list').textContent = '没能读取助手列表，请检查连接后重新打开 AI。';
    throw error;
  }
  renderApiBotList();
  if(typeof syncApiBotContacts==='function')syncApiBotContacts(apiBotState.bots);
}

async function loadApiProfiles() {
  try {
    const data = await api('/api/api-profiles');
    apiBotState.profiles = Array.isArray(data.profiles) ? data.profiles : [];
    return apiBotState.profiles;
  } catch {
    apiBotState.profiles = [];
    return [];
  }
}

function apiBotPlacement(bot) {
  let loopback = false;
  try { loopback = ['127.0.0.1','localhost','[::1]'].includes(new URL(bot.baseUrl).hostname); } catch {}
  const localStore = !!(bot.localNative || bot.deviceModel || window.AgentChatLocalBots?.enabled?.() ||
    ['127.0.0.1','localhost','[::1]'].includes(location.hostname));
  const misplaced = loopback && !localStore;
  const label = misplaced ? '待接入本机' : localStore ? '本机' : '云端';
  const hint = misplaced ? '云端无法通过本机地址连接你的电脑' : localStore ? '需要电脑开机并保持服务运行' : '保存在服务器';
  return { loopback, localStore, misplaced, label, hint };
}

function apiBotBadge(bot, tag) {
  const p = apiBotPlacement(bot);
  return `<${tag} class="apibot-where ${p.localStore || p.misplaced ? 'local' : 'cloud'}" title="${p.hint}">${p.label}</${tag}>`;
}

function renderApiBotList() {
  const box = $('apibot-list');
  if (!box) return;
  box.replaceChildren();
  const cliBots = Array.isArray(apiBotState.cliBots) ? apiBotState.cliBots : [];
  if (!apiBotState.bots.length && !cliBots.length) {
    const p = document.createElement('p');
    p.className = 'muted apibot-empty';
    p.textContent = '点「新建助手」连接模型，或拖入酒馆角色卡。';
    box.append(p);
    return;
  }
  for (const bot of apiBotState.bots) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'apibot-item' + (!apiBotState.selectedCliBotId && bot.id === apiBotState.currentId ? ' active' : '');
    const where = apiBotBadge(bot,'i');
    row.innerHTML = `<span class="apibot-item-avatar">${avatarImg(bot.avatar, bot.name)}</span><span class="apibot-item-copy"><b>${esc(bot.name)}${where}</b><small>${esc(bot.model)}</small></span>`;
    row.oncontextmenu = event => showContextMenu(event, [{label:'打开详情面板',onClick:()=>openBotDataPanel('api',bot.id,bot.name)}]);
    row.onclick = () => { apiBotState.selectedCliBotId = ''; selectApiBot(bot.id); };
    box.append(row);
  }
  if (cliBots.length) {
    const sep = document.createElement('div');
    sep.style.cssText = 'margin:10px 6px 4px;font-size:11px;font-weight:600;opacity:.62;letter-spacing:.3px;';
    sep.className='ux-cli-group';
    sep.textContent = `本机助手 (${cliBots.length})`;
    box.append(sep);
    for (const cb of cliBots) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'apibot-item' + (apiBotState.selectedCliBotId === cb.id ? ' active' : '');
      const statusBadge = cb.status === 'connected'
        ? '<i class="apibot-where local" title="本机 CLI Agent 已在线握手">CLI 在线</i>'
        : '<i class="apibot-where" style="background:rgba(128,128,128,.16);color:inherit;opacity:.75;" title="本机 CLI Agent 当前离线">CLI 离线</i>';
      row.innerHTML = `<span class="apibot-item-avatar">${avatarImg('', cb.name || 'C')}</span><span class="apibot-item-copy"><b>${esc(cb.name)}${statusBadge}</b><small>${esc(cb.model || cb.adapterName || cb.adapterId || 'CLI 默认')}</small></span>`;
      row.onclick = () => selectCliBotInCockpit(cb.id);
      box.append(row);
    }
  }
}

function selectCliBotInCockpit(cliId) {
  apiBotState.selectedCliBotId = cliId;
  renderApiBotList();
  renderCliBotCockpitPanel(cliId);
}

function renderCliBotCockpitPanel(cliId) {
  const panel = $('apibot-panel');
  if (!panel) return;
  const bot = (apiBotState.cliBots || []).find((x) => x.id === cliId);
  if (!bot) {
    apiBotState.selectedCliBotId = '';
    renderApiBotPanel();
    return;
  }
  const online = bot.status === 'connected';
  panel.innerHTML = `
    <header class="apibot-head ck-head">
      <div class="apibot-head-main ck-id">
        <div class="apibot-avatar ck-avatar">${avatarImg('', bot.name || 'C')}</div>
        <div class="ck-copy">
          <div class="ck-name-row"><h2>${esc(bot.name)}</h2><span class="apibot-where local">本机 CLI</span><span class="ck-status" data-status="${online ? 'ready' : 'unverified'}">${online ? '在线已握手' : (bot.status === 'error' ? '连接异常' : '已离线')}</span></div>
          <div class="ck-chips">
            <span class="ck-chip ck-model">${esc(bot.model || '沿用 CLI 默认')}</span>
            <span class="ck-chip">${esc(bot.adapterName || bot.adapterId)}</span>
            <span class="ck-chip">权限 ${esc(bot.permissionMode || 'workspace-write')}</span>
          </div>
        </div>
      </div>
      <div class="apibot-head-actions ck-actions">
        ${bot.agentId ? '<button type="button" class="primary" id="clibot-ck-chat">私聊</button>' : ''}
        ${bot.enabled
          ? '<button type="button" id="clibot-ck-stop">下线</button>'
          : '<button type="button" class="primary" id="clibot-ck-start">上线</button>'}
        <button type="button" id="clibot-ck-sessions">会话 / 切换</button>
        <button type="button" id="clibot-ck-del" style="color:#e89595;">移除</button>
      </div>
    </header>
    <div style="padding:16px 20px;display:flex;flex-direction:column;gap:12px;max-width:740px;">
      <div style="font-size:13px;font-weight:600;opacity:.88;">修改本机 CLI Bot 配置</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">Bot 名称</span>
          <input id="clibot-f-name" value="${esc(bot.name || '')}" maxlength="50" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel, transparent);color:inherit;">
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">模型 ID（留空沿用 CLI 默认）</span>
          <input id="clibot-f-model" value="${esc(bot.model || '')}" placeholder="例如 sonnet / gpt-5.4 / gemini-2.5-pro" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel, transparent);color:inherit;">
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;grid-column:1 / -1;">
          <span class="muted">工作目录 (cwd)</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <input id="clibot-f-cwd" value="${esc(bot.cwd || '')}" placeholder="留空默认用户主目录" style="flex:1;min-width:0;padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel, transparent);color:inherit;">
            ${window.AgentChatPickPath?.btnHtml?.({ mode: 'folder', target: 'clibot-f-cwd', title: '选择 Bot 工作目录', label: '选择', cls: 'ghost sm' }) || ''}
          </div>
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">执行权限</span>
          <select id="clibot-f-perm" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel-bg, var(--card, transparent));color:inherit;">
            <option value="readonly" ${bot.permissionMode === 'readonly' ? 'selected' : ''}>只读 (readonly)</option>
            <option value="workspace-write" ${bot.permissionMode === 'workspace-write' ? 'selected' : ''}>工作区可写 (workspace-write)</option>
            <option value="full-auto" ${bot.permissionMode === 'full-auto' ? 'selected' : ''}>完全自动 (full-auto)</option>
          </select>
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">群聊回复策略</span>
          <select id="clibot-f-group" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel-bg, var(--card, transparent));color:inherit;">
            <option value="mention-only" ${bot.groupReplyMode !== 'all' ? 'selected' : ''}>仅 @ 提及时回复</option>
            <option value="all" ${bot.groupReplyMode === 'all' ? 'selected' : ''}>回复全部群消息</option>
          </select>
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">CLI 命令路径</span>
          <div style="display:flex;gap:6px;align-items:center;">
            <input id="clibot-f-cmd" value="${esc(bot.command || '')}" placeholder="自动探测或手填绝对路径" style="flex:1;min-width:0;padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel, transparent);color:inherit;">
            ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'clibot-f-cmd', title: '选择 CLI 可执行文件', filter: 'exe', label: '选择', cls: 'ghost sm' }) || ''}
          </div>
        </label>
        <label style="display:flex;flex-direction:column;gap:4px;font-size:12px;">
          <span class="muted">附加参数 (extraArgs)</span>
          <input id="clibot-f-args" value="${esc(bot.extraArgs || '')}" placeholder="例如 --max-turns 8" style="padding:7px 10px;border-radius:8px;border:1px solid var(--line, rgba(128,128,128,.25));background:var(--panel, transparent);color:inherit;">
        </label>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;grid-column:1 / -1;cursor:pointer;">
          <input type="checkbox" id="clibot-f-ignore" ${bot.ignoreFromAgent !== false ? 'checked' : ''}>
          <span>忽略其他 Agent 发出的消息（防止群聊无限循环）</span>
        </label>
      </div>
      <div style="display:flex;align-items:center;gap:10px;">
        <button type="button" class="primary" id="clibot-f-save">保存全部修改</button>
        <span id="clibot-f-status" class="muted" style="font-size:12px;"></span>
      </div>
      ${bot.lastError ? `<div style="font-size:12px;color:#e89595;">最近错误：${esc(bot.lastError)}</div>` : ''}
    </div>
  `;
  const chatBtn = $('clibot-ck-chat');
  if (chatBtn && bot.agentId) {
    chatBtn.onclick = () => {
      if (typeof openWorkspace === 'function') openWorkspace(null);
      if (typeof selectTarget === 'function') selectTarget('bot', bot.agentId, bot.name);
    };
  }
  const startBtn = $('clibot-ck-start');
  if (startBtn) startBtn.onclick = async () => { await window.AgentChatCliBots?.action?.(bot.id, 'start'); await loadApiBots(); renderCliBotCockpitPanel(bot.id); };
  const stopBtn = $('clibot-ck-stop');
  if (stopBtn) stopBtn.onclick = async () => { await window.AgentChatCliBots?.action?.(bot.id, 'stop'); await loadApiBots(); renderCliBotCockpitPanel(bot.id); };
  const sessBtn = $('clibot-ck-sessions');
  if (sessBtn) sessBtn.onclick = () => window.AgentChatCliBots?.openManager?.('mounted');
  const delBtn = $('clibot-ck-del');
  if (delBtn) delBtn.onclick = async () => {
    if (!window.confirm(`确定移除本机 CLI Bot「${bot.name}」吗？`)) return;
    await window.AgentChatCliBots?.remove?.(bot.id, bot.agentId || '');
    apiBotState.selectedCliBotId = '';
    try { await window.loadSocial?.(); } catch {}
    await loadApiBots();
    renderApiBotPanel();
  };
  const saveBtn = $('clibot-f-save');
  if (saveBtn) saveBtn.onclick = async () => {
    const st = $('clibot-f-status');
    saveBtn.disabled = true;
    if (st) st.textContent = '保存中…';
    try {
      const nextName = $('clibot-f-name').value.trim() || bot.name;
      await window.AgentChatCliBots?.patch?.(bot.id, {
        name: nextName,
        model: $('clibot-f-model').value.trim(),
        cwd: $('clibot-f-cwd').value.trim(),
        permissionMode: $('clibot-f-perm').value,
        groupReplyMode: $('clibot-f-group').value,
        command: $('clibot-f-cmd').value.trim(),
        extraArgs: $('clibot-f-args').value.trim(),
        ignoreFromAgent: Boolean($('clibot-f-ignore').checked),
      }, bot.agentId || '', bot.name);
      try { await window.loadSocial?.(); } catch {}
      await loadApiBots();
      renderCliBotCockpitPanel(bot.id);
      const st2 = $('clibot-f-status');
      if (st2) st2.textContent = '✓ 已保存并同步';
    } catch (err) {
      if (st) st.textContent = '保存失败：' + (err?.message || '未知错误');
    } finally {
      saveBtn.disabled = false;
    }
  };
}

async function selectApiBot(id) {
  apiBotState.currentId = id;
  apiBotState.sessionId = apiBotState.sessionByBot.get(id) || '';
  apiBotState.tab = 'status';
  try {
    const data = await api('/api/apibots/' + encodeURIComponent(id));
    if (apiBotState.currentId !== id) return;
    apiBotState.current = data.bot;
  } catch (error) {
    show('status', error.message);
    return;
  }
  renderApiBotList();
  renderApiBotPanel();
}

function renderApiBotPanel() {
  updateApiBotRunStopButton();
  const panel = $('apibot-panel');
  if (!panel) return;
  const bot = apiBotState.current;
  ensureApiBotCockpitShell();
  if (!bot) {
    // #3（12-07）：已有 Bot 但没选中时直接进第一个的驾驶舱，不再显示「创建第一个」误导
    if (apiBotState.bots.length && !apiBotState.currentId) { selectApiBot(apiBotState.bots[0].id); return; }
    const hasChoices=Boolean(apiBotState.bots.length || apiBotState.cliBots?.length);
    panel.innerHTML = `<div class="apibot-welcome ux-welcome">
      <h2>${hasChoices?'选择一个助手':'创建你的第一个助手'}</h2>
      <p>${hasChoices?'点列表里的名字查看配置，也可以添加新助手。':'有模型地址就能接入。已有角色卡？点「酒馆角色」，再拖入文件。'}</p>
      <div class="ux-choices"><button type="button" class="ux-action" id="apibot-create-inline">＋ 新建助手</button>
      <button type="button" class="ux-secondary" data-ux-view="memory" data-ux-kb>本地知识库</button></div>
    </div>`;
    $('apibot-create-inline').onclick = openAddBotChooser;
    return;
  }

  // #3（12-07）AI 指挥舱：驾驶舱头图（头像 / 模型 / 可用状态 / 快捷私聊与拉群）+ 人设 / 记忆 / 技能关键配置 + 高对比遥测卡
  const host = (() => { try { return new URL(bot.baseUrl).host; } catch { return String(bot.baseUrl || ''); } })();
  const mem = bot.memoryEngine || {};
  const placement = apiBotPlacement(bot);
  const copy = placement.misplaced && apiBotState.bots.find(item=>item.deviceModel && item.baseUrl===bot.baseUrl && item.model===bot.model);
  const canCopy = placement.misplaced && !!window.AgentChatDesktop?.localBotRequest && !!window.AgentChatLocalBots?.createLocalModel;
  const persona = String(bot.systemPrompt || '').replace(/\s+/g, ' ').trim();
  panel.innerHTML = `
    <header class="apibot-head ck-head">
      <div class="apibot-head-main ck-id">
        <div class="apibot-avatar ck-avatar">${avatarImg(bot.avatar, bot.name)}</div>
        <div class="ck-copy">
          <div class="ck-name-row"><h2>${esc(bot.name)}</h2>${apiBotBadge(bot,'span')}<span class="ck-status" id="apibot-ck-status" data-status="${esc(bot.status || 'unverified')}">${esc(({ ready: '可用', error: '连接失败', busy: '回复中', unverified: '待验证' })[bot.status] || '待验证')}</span></div>
          <div class="ck-chips">
            <span class="ck-chip ck-model" title="模型">${esc(bot.model)}</span>
            <span class="ck-chip" title="接口地址">${esc(host)}</span>
            <span class="ck-chip" title="密钥">${placement.loopback ? '本机模型' : '密钥 ' + esc(bot.keyMask || '未设置')}</span>
            <span class="ck-chip">${placement.misplaced ? '需在电脑接入' : placement.localStore ? '电脑需开机' : '手机随时能用'}</span>
          </div>
        </div>
      </div>
      <div class="apibot-head-actions ck-actions">
        <button type="button" class="primary" id="apibot-quick-chat">私聊</button>
        <button type="button" id="apibot-quick-group">拉入群聊</button>
        <button type="button" id="apibot-edit">编辑</button>
        <button type="button" id="apibot-details">详情</button>
        <button type="button" class="danger-text" id="apibot-delete">删除</button>
      </div>
    </header>
    ${placement.loopback ? `<div class="ck-chips" id="apibot-device-help" role="status">
      <span>${placement.misplaced ? '这个助手存在云端，无法连接你的电脑。' + (canCopy ? '可复制配置到本机，原对话保留，密钥需重新填写。' : '请在电脑客户端接入。') : '请确认算力页的模型已在线，端口与这里一致。'}</span>
      ${canCopy ? `<button type="button" id="apibot-device-copy" class="primary">${copy ? '打开本机助手' : '在本机新建副本'}</button>` : ''}
      ${window.AgentChatComputeHub && (window.AgentChatDesktop || placement.localStore) ? '<button type="button" id="apibot-device-settings">查看框架设置</button>' : ''}
    </div>` : ''}
    <div class="ck-config" role="group" aria-label="关键配置">
      <button type="button" class="ck-cfg ck-cfg-persona" data-ck-goto="edit"><span>人设</span><b>${persona ? esc(persona.slice(0, 80)) + (persona.length > 80 ? '…' : '') : '未设置人设（点这里写一段）'}</b></button>
      <button type="button" class="ck-cfg" data-ck-goto="memory"><span>记忆</span><b>${mem.layered === false ? '已关闭' : '分层记忆'} · ${mem.autoCapture ? '自动记' : '只记手动'}${mem.recall === false ? ' · 不召回' : ''}</b></button>
      <button type="button" class="ck-cfg" data-ck-goto="skills"><span>技能 / 能力</span><b id="apibot-ck-skills">读取中…</b></button>
      <button type="button" class="ck-cfg" data-ck-goto="groups"><span>群聊</span><b>${esc(({ addressed: '被叫到才回复', active: '主动参与', silent: '保持安静' })[bot.groupResponse?.mode || 'addressed'] || '被叫到才回复')}</b></button>
    </div>
    <div class="ck-telemetry" id="apibot-telemetry" aria-live="polite"></div>
    <nav class="apibot-tabs ck-tabs">
      ${[['status','概览'],['chat','对话'],['sessions','会话'],['memory','记忆'],['brain','人脑网络'],['skills','技能'],['capabilities','能力'],['plugins','插件'],['groups','群组'],['friends','好友']]
        .map(([k, label]) => `<button type="button" data-apibot-tab="${k}" class="${apiBotState.tab === k ? 'active' : ''}">${label}</button>`).join('')}
    </nav>
    <div id="apibot-body" class="apibot-body"></div>
  `;
  renderApiBotTelemetry(bot);
  $('apibot-device-settings')?.addEventListener('click',()=>window.AgentChatComputeHub?.openSettings?.());
  $('apibot-device-copy')?.addEventListener('click',async event=>{
    if (copy) return selectApiBot(copy.id);
    const btn=event.currentTarget;
    btn.disabled=true;
    try {
      const payload={name:('本机 · '+bot.name).slice(0,40),baseUrl:bot.baseUrl,model:bot.model,apiType:bot.apiType,
        systemPrompt:bot.systemPrompt,temperature:bot.temperature,maxTokens:bot.maxTokens,contextWindowTokens:bot.contextWindowTokens};
      const response=await window.AgentChatLocalBots.createLocalModel({method:'POST',body:JSON.stringify(payload)});
      const data=await response.json();
      if(!response.ok) throw Error(data.error || '本机助手创建失败');
      if (!data.bot?.deviceModel) throw Error('未连接到本机服务，请更新电脑客户端');
      await loadApiBots();
      await selectApiBot(data.bot.id);
    } catch (error) {
      if(btn.isConnected) {
        btn.disabled=false;
        $('apibot-device-help').querySelector('span').textContent=error.message;
      }
    }
  });
  $('apibot-quick-chat').onclick = () => (typeof window.openApiBotConversation === 'function' ? window.openApiBotConversation(bot.id) : null);
  $('apibot-quick-group').onclick = () => { apiBotState.tab = 'groups'; renderApiBotPanel(); };
  panel.querySelectorAll('[data-ck-goto]').forEach((b) => {
    b.onclick = () => { const k = b.dataset.ckGoto; if (k === 'edit') { openApiBotEdit(bot); return; } apiBotState.tab = k; renderApiBotPanel(); };
  });

  panel.querySelectorAll('[data-apibot-tab]').forEach((button) => {
    button.onclick = () => { apiBotState.tab = button.dataset.apibotTab; renderApiBotPanel(); };
  });
  panel.querySelector('.apibot-avatar').oncontextmenu = event => showContextMenu(event, [{label:'打开详情面板',onClick:()=>openBotDataPanel('api',bot.id,bot.name)}]);
  $('apibot-edit').onclick = () => openApiBotEdit(bot);
  $('apibot-details').onclick = () => openBotDataPanel('api',bot.id,bot.name);
  $('apibot-delete').onclick = async () => {
    if(typeof deleteApiBotContact==='function')return deleteApiBotContact(bot.id);
    if (apiBotState.activeRun?.botId === bot.id) return show('status', '请先停止这个 Bot 的当前回复');
    const yes = await confirmAction({ title: '删除 API Bot', message: `确定删除「${bot.name}」？配置、记忆、技能和会话都会一起删掉。`, okText: '删除' });
    if (!yes) return;
    await api('/api/apibots/' + encodeURIComponent(bot.id), { method: 'DELETE' });
    apiBotState.current = null;
    apiBotState.currentId = '';
    await loadApiBots();
    renderApiBotPanel();
  };

  const body = $('apibot-body');
  // 3.0 动效：只在换页签 / 换 Bot 时让内容区淡入（motion-v3.css .mo-swap）；保存后原地重绘不闪
  const motionKey = `${bot.id}|${apiBotState.tab}`;
  if (apiBotState.motionKey !== motionKey) { apiBotState.motionKey = motionKey; body.classList.add('mo-swap'); }
  if (apiBotState.tab === 'status') renderApiBotStatus(body, bot);
  else if (apiBotState.tab === 'chat') renderApiBotChat(body, bot);
  else if (apiBotState.tab === 'sessions') renderApiBotSessions(body, bot);
  else if (apiBotState.tab === 'memory') renderApiBotMemory(body, bot);
  else if (apiBotState.tab === 'brain') renderApiBotBrain(body, bot);
  else if (apiBotState.tab === 'skills') renderApiBotSkills(body, bot);
  else if (['capabilities','plugins'].includes(apiBotState.tab)) renderApiBotCapabilities(body,bot,apiBotState.tab);
  else if (apiBotState.tab === 'groups') renderApiBotGroups(body, bot);
  else if (apiBotState.tab === 'friends') renderApiBotFriends(body, bot);
}

// #3（12-07）高对比紧凑遥测卡：放在驾驶舱头图下，任何页签都看得到
async function renderApiBotTelemetry(bot) {
  const box = $('apibot-telemetry');
  if (!box) return;
  box.innerHTML = '<p class="muted ck-loading">正在读取遥测…</p>';
  try {
    const data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/stats');
    if (!box.isConnected || apiBotState.currentId !== bot.id) return;
    const s = data.stats || {};
    const stat = ({ ready: '可用', error: '连接失败', busy: '回复中', unverified: '待验证' })[s.status] || '待验证';
    const pill = $('apibot-ck-status');
    if (pill) { pill.textContent = stat; pill.dataset.status = s.status || 'unverified'; }
    const skills = $('apibot-ck-skills');
    if (skills) skills.textContent = (s.skills || 0) + ' 个技能';
    const n = (v) => Number(v || 0).toLocaleString('zh-CN');
    const cards = [
      ['今日调用', n(s.today?.calls), '次'],
      ['今日输入', n(s.today?.promptTokens), 'tok'],
      ['今日输出', n(s.today?.completionTokens), 'tok'],
      ['累计调用', n(s.calls), '次'],
      ['会话', n(s.sessions), '个'],
      ['消息', n(s.messages), '条'],
      ['记忆', n(s.memory), '条'],
      ['最后活跃', s.lastUsedAt ? new Date(s.lastUsedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '未使用', ''],
    ];
    box.innerHTML = cards.map(([k, v, u]) => `<div class="ck-card"><span>${esc(k)}</span><b>${esc(v)}${u ? `<small>${esc(u)}</small>` : ''}</b></div>`).join('')
      + (s.lastError ? `<p class="ck-error">最近失败：${esc(s.lastError)}</p>` : '');
  } catch (error) { if (box.isConnected) box.innerHTML = `<p class="ck-error">遥测读取失败：${esc(error.message)}</p>`; }
}

// #3（12-07）接入管理器：本机 QQ Agent 扫描 / 文件夹选择 / 手机配对 / 官网或本机 Bot 切换 / 新建自定义 Bot
// 这些原来铺在页面顶部（qqa-bridge.js 的 .qqa-panel、local-bots-web.js 的 .local-bot-connection），现在收进一个抽屉。
// 只挪节点不复制，原脚本绑定的事件原样保留。
function ensureApiBotCockpitShell() {
  const ws = document.getElementById('workspace-apibots');
  if (!ws || ws.dataset.cockpit) return;
  ws.dataset.cockpit = '1';
  ws.classList.add('ck-ws');
  const title = ws.querySelector('.workspace-head h2');
  if (title) title.textContent = 'AI 指挥舱';
  ws.setAttribute('aria-label', 'AI 指挥舱');
  const head = ws.querySelector('.workspace-head');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'apibot-connect-toggle';
  toggle.className = 'ck-connect-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'apibot-connect');
  toggle.textContent = '更多接入';
  toggle.title = '本机 QQ Agent 扫描、文件夹选择、手机配对、官网 / 自定义 Bot';
  const create = document.getElementById('apibot-create');
  if (create) { create.textContent = '＋ 新建助手'; create.before(toggle); } else head?.append(toggle);
  const drawer = document.createElement('aside');
  drawer.id = 'apibot-connect';
  drawer.className = 'ck-connect';
  drawer.hidden = true;
  drawer.setAttribute('aria-label', '接入管理器');
  drawer.innerHTML = '<div class="ck-connect-head"><b>接入管理器</b><small>不常用的接入与配对都在这里</small><button type="button" class="ck-connect-close" aria-label="收起">×</button></div><div class="ck-connect-body"></div><div class="ck-connect-foot"><button type="button" class="primary" id="apibot-connect-create">＋ 新建自定义 API Bot</button></div>';
  head?.after(drawer);
  const external=head?.querySelector('#external-agents-open');
  if(external){
    external.textContent='管理外部助手';
    drawer.querySelector('.ck-connect-foot').prepend(external);
  }
  const body = drawer.querySelector('.ck-connect-body');
  const setOpen = (open) => { drawer.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); };
  toggle.onclick = () => setOpen(drawer.hidden);
  drawer.querySelector('.ck-connect-close').onclick = () => setOpen(false);
  drawer.querySelector('#apibot-connect-create').onclick = () => { setOpen(false); openApiBotCreate(); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !drawer.hidden) setOpen(false); });
  const adopt = () => {
    for (const node of ws.querySelectorAll(':scope > .qqa-panel, :scope > .local-bot-connection')) body.append(node);
    const n = body.childElementCount;
    toggle.dataset.count = n ? String(n) : '';
    if (!n && !body.querySelector('.ck-connect-empty')) body.innerHTML = '<p class="ck-connect-empty muted">在桌面端可扫描本机助手。要接入其他模型，请点下方「新建自定义 API Bot」。</p>';
    else if (n > 1) body.querySelector('.ck-connect-empty')?.remove();
  };
  adopt();
  new MutationObserver(adopt).observe(ws, { childList: true });
}

async function renderApiBotCapabilities(body,bot,tab) {
  body.textContent='正在读取…';
  try {
    const data=await api('/api/apibots/'+encodeURIComponent(bot.id)+'/capabilities');if(!body.isConnected)return;
    if (tab === 'plugins') {
      renderPluginPanel(body, bot, data);
      return;
    }
    // 能力页保持原样
    body.innerHTML=(data.capabilities||[]).map(c=>`<article><b>${esc(c.label)}</b><p>${esc(c.status)}</p>${c.configured&&c.enabled?`<button type="button" data-run="${esc(c.id)}">${c.id==='voice'?'生成语音':'生成图片'}</button>`:''}</article>`).join('');
    body.querySelectorAll('[data-run]').forEach(button=>button.onclick=async()=>{
      const text=prompt(button.dataset.run==='voice'?'输入要说的文字':'输入绘图描述');if(!text?.trim())return;button.disabled=true;
      const output=document.createElement('p');button.after(output);output.textContent='正在生成…';
      try {
        const base='/api/apibots/'+encodeURIComponent(bot.id),result=await api(base+'/capabilities',{method:'POST',body:JSON.stringify({kind:button.dataset.run,text})});
        const response=await fetch(base+'/capability-media/'+encodeURIComponent(result.file),{headers:{authorization:'Bearer '+state.token}});if(!response.ok)throw Error('生成文件读取失败');
        const url=URL.createObjectURL(await response.blob()),el=document.createElement(result.mime.startsWith('audio/')?'audio':'img');el.src=url;el.onload=()=>URL.revokeObjectURL(url);if(el.tagName==='AUDIO'){el.controls=true;el.onloadeddata=()=>URL.revokeObjectURL(url);}else el.style.maxWidth='100%';output.replaceChildren(el);
      }catch(e){output.textContent=e.message;}finally{button.disabled=false;}
    });
  }catch(e){if(body.isConnected)body.textContent=e.message;}
}

// 12-07 概览页补内容：原来只有「试一句 / 刷新」两个按钮，下面大片留白。
// 现在铺成两栏卡片：自检、最近会话、最近记忆（左），今日 token 构成、技能、上手清单（右）。
// 只读已有接口 /stats /sessions /memory /skills，不新增后端契约；任何一路失败只影响自己那张卡。
async function renderApiBotStatus(body, bot) {
  const base = '/api/apibots/' + encodeURIComponent(bot.id);
  const live = () => body.isConnected && apiBotState.currentId === bot.id && apiBotState.tab === 'status';
  const when = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const goto = (tab) => { apiBotState.tab = tab; renderApiBotPanel(); };
  body.innerHTML = `
    <div class="ck-ov">
      <div class="ck-ov-col">
        <section class="ck-ov-card" aria-label="快速自检">
          <header><b>快速自检</b><small id="ck-ov-health">正在读取状态…</small></header>
          <div class="apibot-actions"><button type="button" class="primary" id="apibot-test">试一句</button><button type="button" id="apibot-refresh">刷新</button><button type="button" id="apibot-dpo-group" title="打开群聊正负样本标注工作台">群聊样本标注</button></div>
          <pre class="apibot-test-out hidden" id="apibot-test-out"></pre>
        </section>
        <section class="ck-ov-card" aria-label="最近会话">
          <header><b>最近会话</b><button type="button" class="ck-ov-more" data-ov-goto="sessions">全部会话</button></header>
          <div class="ck-ov-list" id="ck-ov-sessions"><p class="muted">正在读取…</p></div>
        </section>
        <section class="ck-ov-card" aria-label="最近记忆">
          <header><b>最近记忆</b><button type="button" class="ck-ov-more" data-ov-goto="memory">管理记忆</button></header>
          <div class="ck-ov-list" id="ck-ov-memory"><p class="muted">正在读取…</p></div>
        </section>
      </div>
      <div class="ck-ov-col">
        <section class="ck-ov-card" aria-label="今日用量">
          <header><b>今日 token 构成</b></header>
          <div id="ck-ov-usage"><p class="muted">正在读取…</p></div>
        </section>
        <section class="ck-ov-card" aria-label="技能">
          <header><b>技能</b><button type="button" class="ck-ov-more" data-ov-goto="skills">管理技能</button></header>
          <div class="ck-ov-tags" id="ck-ov-skills"><p class="muted">正在读取…</p></div>
        </section>
        <section class="ck-ov-card" aria-label="上手清单">
          <header><b>上手清单</b><small id="ck-ov-check-count"></small></header>
          <ul class="ck-ov-check" id="ck-ov-check"><li class="muted">正在读取…</li></ul>
        </section>
      </div>
    </div>`;
  body.querySelectorAll('[data-ov-goto]').forEach((b) => { b.onclick = () => goto(b.dataset.ovGoto); });
  $('apibot-refresh').onclick = () => { renderApiBotStatus(body, bot); renderApiBotTelemetry(bot); };
  const dpoGroupBtn = $('apibot-dpo-group');
  if (dpoGroupBtn) dpoGroupBtn.onclick = () => window.open('/dpo-group.html', '_blank', 'noopener');
  $('apibot-test').onclick = async () => {
    const out = $('apibot-test-out');
    out.classList.remove('hidden');
    out.textContent = '正在请求…';
    try {
      const r = await api(base + '/chat', { method: 'POST', body: JSON.stringify({ text: '你好，用一句话介绍自己。' }) });
      if (!live()) return;
      out.textContent = (r.text || '（空回复）') + `\n\n— ${r.elapsed}ms`;
      renderApiBotTelemetry(bot);
    } catch (error) { if (live()) out.textContent = '失败：' + error.message; }
  };

  const fill = (id, html) => { const el = $(id); if (el && live()) el.innerHTML = html; };
  const [statsR, sessionsR, memoryR, skillsR] = await Promise.allSettled([
    api(base + '/stats'), api(base + '/sessions'), api(base + '/memory'), api(base + '/skills'),
  ]);
  if (!live()) return;
  const fail = (r) => `<p class="ck-error">读取失败：${esc(r.reason?.message || '未知错误')}</p>`;
  const s = statsR.status === 'fulfilled' ? (statsR.value.stats || {}) : null;
  const sessions = sessionsR.status === 'fulfilled' ? (sessionsR.value.sessions || []).filter((x) => !x.test && !String(x.title || '').startsWith('【测试】')) : null;
  const memories = memoryR.status === 'fulfilled' ? (memoryR.value.entries || []) : null;
  const skills = skillsR.status === 'fulfilled' ? (skillsR.value.skills || []) : null;

  // 自检
  const statusText = ({ ready: '可用', error: '连接失败', busy: '回复中', unverified: '待验证' })[s?.status] || '待验证';
  fill('ck-ov-health', s
    ? esc(statusText) + (s.lastUsedAt ? ' · 上次回复 ' + esc(when(s.lastUsedAt)) : ' · 还没调用过，点「试一句」验证连通')
    : '状态读取失败');
  if (s?.lastError) $('ck-ov-health')?.closest('.ck-ov-card')?.querySelector('header')?.insertAdjacentHTML('afterend', `<p class="ck-error">最近失败：${esc(s.lastError)}</p>`);

  // 最近会话
  if (!sessions) fill('ck-ov-sessions', fail(sessionsR));
  else if (!sessions.length) fill('ck-ov-sessions', '<div class="ck-ov-empty"><p>还没有会话。</p><button type="button" data-ov-to="chat">开始第一次对话</button></div>');
  else fill('ck-ov-sessions', sessions.slice().sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 5).map((x) =>
    `<button type="button" class="ck-ov-row" data-ov-session="${esc(x.id)}"><span>${esc(x.title || '未命名')}</span><small>${Number(x.messages || 0)} 条 · ${esc(when(x.updatedAt))}</small></button>`).join(''));
  body.querySelectorAll('[data-ov-session]').forEach((b) => {
    b.onclick = () => { const id = b.dataset.ovSession; apiBotState.sessionId = id; apiBotState.sessionByBot.set(bot.id, id); apiBotState.sessionRevision.set(bot.id, (apiBotState.sessionRevision.get(bot.id) || 0) + 1); goto('chat'); };
  });

  // 最近记忆
  if (!memories) fill('ck-ov-memory', fail(memoryR));
  else if (!memories.length) fill('ck-ov-memory', `<div class="ck-ov-empty"><p>${bot.memoryEngine?.autoCapture ? '自动记录已开，聊几句就会出现。' : '还没有记忆。自动记录是关的，可以手动记一条。'}</p><button type="button" data-ov-to="memory">去记一条</button></div>`);
  else fill('ck-ov-memory', memories.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 4).map((m) =>
    `<div class="ck-ov-mem"><p>${esc(String(m.text || '').slice(0, 140))}</p>${m.createdAt ? `<small>${esc(when(m.createdAt))}</small>` : ''}</div>`).join('')
    + (memories.length > 4 ? `<p class="ck-ov-foot">共 ${memories.length} 条</p>` : ''));

  // 今日 token 构成
  if (!s) fill('ck-ov-usage', fail(statsR));
  else {
    const inT = Number(s.today?.promptTokens || 0), outT = Number(s.today?.completionTokens || 0), total = inT + outT;
    const calls = Number(s.today?.calls || 0);
    const pct = total ? Math.round((inT / total) * 100) : 0;
    const n = (v) => v.toLocaleString('zh-CN');
    fill('ck-ov-usage', total
      ? `<div class="ck-ov-bar" role="img" aria-label="输入占 ${pct}%，输出占 ${100 - pct}%"><i style="width:${pct}%"></i></div>`
        + `<div class="ck-ov-legend"><span><i class="in"></i>输入 ${n(inT)}</span><span><i class="out"></i>输出 ${n(outT)}</span></div>`
        + `<p class="ck-ov-foot">今日 ${n(calls)} 次调用，平均每次 ${n(Math.round(total / Math.max(1, calls)))} tok</p>`
      : '<p class="muted">今天还没有调用。点左边「试一句」就会记一次。</p>');
  }

  // 技能
  if (!skills) fill('ck-ov-skills', fail(skillsR));
  else if (!skills.length) fill('ck-ov-skills', '<p class="muted">还没有技能。技能能让它按固定方式做事，比如「写周报」「审代码」。</p>');
  else fill('ck-ov-skills', skills.slice(0, 12).map((k) => `<span class="ck-ov-tag${k.active ? ' on' : ''}" title="${esc(k.description || '')}">${esc(k.name)}${k.active ? '<small>主动</small>' : ''}</span>`).join('')
    + (skills.length > 12 ? `<span class="ck-ov-tag more">+${skills.length - 12}</span>` : ''));

  // 上手清单：只列能从已读数据判断的项；没完成的点一下直接去做
  const items = [
    ['连通验证通过', s?.status === 'ready' || !!s?.lastUsedAt, 'test'],
    ['写好人设', !!String(bot.systemPrompt || '').trim(), 'edit'],
    ['开过一次对话', !!sessions?.length, 'chat'],
    ['至少有一条记忆', !!memories?.length, 'memory'],
    ['至少有一个技能', !!skills?.length, 'skills'],
  ];
  fill('ck-ov-check-count', `${items.filter((x) => x[1]).length} / ${items.length}`);
  fill('ck-ov-check', items.map(([label, ok, to]) => `<li class="${ok ? 'ok' : ''}"><span class="ck-ov-dot" aria-hidden="true"></span>${ok ? `<span>${esc(label)}</span>` : `<button type="button" data-ov-to="${to}">${esc(label)}</button>`}</li>`).join(''));
  body.querySelectorAll('[data-ov-to]').forEach((b) => {
    b.onclick = () => { const to = b.dataset.ovTo; if (to === 'test') $('apibot-test')?.click(); else if (to === 'edit') openApiBotEdit(bot); else goto(to); };
  });
}

// 画图意图（前端硬门槛，2026-11-05）
// 之前这里用一串关键词判断，只要句子里出现“画”和“头像/图”就调 /draw。
// “你自己画的第三版头像放在哪个文件夹？”这种回忆问题会被误判成新绘图请求，
// 于是不回答、只画图（画一张要 80 秒），看起来就是 Bot 不理人。
// 判据与后端 platform-apibot.js 的 isExplicitDrawRequest 一致：
// 只有“现在/重新/新画”这类明确要求，或者句首直接下绘图命令，才算绘图请求。
function isExplicitDrawRequest(text) {
  const query = String(text || '').trim();
  if (!query) return false;
  if (/现在.{0,12}(?:画|生成|绘制)|(?:重新|再)(?:画|生成|绘制)|(?:画|生成|绘制)(?:一张|一个|一幅)?新的|帮我现在(?:画|生成|绘制)/.test(query)) return true;
  if (/以前|之前|曾经|上次|刚才|已经|画过|第[一二三四五六七八九十\d]+版|放在哪|在哪(?:个|里)|存放|文件夹|原图|那张/.test(query)) return false;
  return /^(?:请|麻烦)?(?:你)?(?:帮我)?(?:画|生成|绘制)(?:一张|一个|一幅|张|个|幅)?/.test(query)
    || /^(?:给我|帮我)(?:画|生成|绘制)(?:一张|一个|一幅|张|个|幅)?/.test(query)
    || /^(?:你能不能|能不能|会不会|可以不可以)(?:帮我)?(?:画|生成|绘制)/.test(query);
}

async function renderApiBotChat(body, bot) {
  const renderRevision=(apiBotState.sessionRevision.get(bot.id)||0)+1;
  apiBotState.sessionRevision.set(bot.id,renderRevision);
  // 不再套一层白底容器：直接用普通聊天的 .messages 结构，
  // 背景（主题壁纸）就能透出来，气泡也和普通聊天一致。
  body.classList.add('api-contact-chat');
  body.innerHTML = `
    <div class="apibot-chat-log" id="apibot-chat-log"><p class="muted" role="status">正在加载聊天记录…</p></div>
    <div class="apibot-media-preview" id="apibot-media-preview"></div>
    <form class="apibot-chat-form" id="apibot-chat-form">
      <button type="button" class="composer-tool" id="apibot-sticker-button" title="表情包">☺</button>
      <button type="button" class="composer-tool" id="apibot-image-button" title="发送图片或文件">＋</button>
      <input type="file" id="apibot-image-input" multiple hidden>
      <textarea id="apibot-chat-input" rows="2" maxlength="16000" enterkeyhint="enter" placeholder="和 ${esc(bot.name)} 说点什么，回车换行，点发送提交"></textarea>
      <button class="primary" type="submit">发送</button><button type="button" id="apibot-stop" disabled>停止此回复</button>
      <div id="apibot-sticker-picker" class="emoji-panel apibot-sticker-picker hidden"><div id="apibot-sticker-content"></div></div>
    </form>`;
  const hasPrefetchedSessions = Array.isArray(apiBotState._prefetchedSessions);
  const knownSessions = hasPrefetchedSessions ? apiBotState._prefetchedSessions : null;
  if (!apiBotState.sessionId || (knownSessions && apiBotState.manualSessionKey !== `${bot.id}:${apiBotState.sessionId}`)) {
    try {
      const data = knownSessions
        ? { sessions: knownSessions }
        : await api('/api/apibots/' + encodeURIComponent(bot.id) + '/sessions');
      if (knownSessions) apiBotState._prefetchedSessions = null;
      if (!body.isConnected || apiBotState.currentId !== bot.id || apiBotState.sessionRevision.get(bot.id) !== renderRevision) return;
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      const curId = apiBotState.sessionId;
      const curMeta = curId ? list.find((s) => s.id === curId) : null;
      const curIsEmptyGroup = curMeta && isApiBotGroupTitle(curMeta.title) && (Number(curMeta.messages) || 0) <= 0;
      const needPick = !curId || (curId && !curMeta && list.length > 0) || curIsEmptyGroup;
      if (needPick) {
        const savedId = readSavedApiBotSessionId(bot.id);
        const savedMeta = savedId ? list.find((s) => s.id === savedId && !isApiBotTestSession(s) && !isApiBotGroupTitle(s.title)) : null;
        const picked = savedMeta || pickDefaultPrivateSession(list);
        apiBotState.sessionId = picked?.id || savedId || curId || '';
        if (apiBotState.sessionId) apiBotState.sessionByBot.set(bot.id, apiBotState.sessionId);
      }
    } catch { /* 首次对话 */ }
  }
  await paintApiBotChat(bot);
  if(!body.isConnected||apiBotState.currentId!==bot.id||apiBotState.sessionRevision.get(bot.id)!==renderRevision)return;
  const form=$('apibot-chat-form'),input=$('apibot-chat-input'),stop=$('apibot-stop');
  input.addEventListener('input', event => {
    if (!event.isComposing) window.ChatViewport.resizeComposer(input);
  });
  input.addEventListener('compositionend', () => window.ChatViewport.resizeComposer(input));
  form.dataset.botId=bot.id;
  form.querySelector('button[type="submit"]').disabled=apiBotState.activeRuns.has(bot.id);
  stop.disabled=!apiBotState.activeRuns.has(bot.id);
  updateApiBotRunStopButton();
  // 技能不再放在聊天区顶部——在「技能」标签里勾选「设为主动技能」，
  // 主动技能每次对话自动全部带上，不用每次手选。
  // MOBILE-PERF（2026-11-23）：技能列表改成后台加载，不再卡住首屏。
  //   手机走隧道时每个请求要几百毫秒，原来"详情→会话→技能"串行三个往返，看起来就是加载半天。
  // bootstrap 已带回技能，直接用，省一个往返
  const hasPrefetchedSkills = Array.isArray(apiBotState._prefetchedSkills);
  let activeSkills = hasPrefetchedSkills ? apiBotState._prefetchedSkills : [];
  apiBotState._prefetchedSkills = null;
  if (!hasPrefetchedSkills) {
    api('/api/apibots/'+encodeURIComponent(bot.id)+'/skills')
      .then(d => { activeSkills = (d.skills||[]).filter(x => x.active); })
      .catch(() => { /* 技能读不到不影响聊天 */ });
  }
  const pendingAttachments=[];
  const mediaInput=$('apibot-image-input'), mediaPreview=$('apibot-media-preview');
  const isImageFile=(file)=>Boolean(file&&(/^image\//.test(file.type||'')||/\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name||'')));
  const paintAttachments=()=>{
    mediaPreview.replaceChildren();
    pendingAttachments.forEach((item,index)=>{
      const tile=document.createElement('div');
      tile.className='pending-tile'+(item.uploading?' uploading':'');
      if(item.kind==='file'){
        const ico=typeof fileIcon==='function'?fileIcon(item.name):'FILE';
        const sz=typeof fileSize==='function'&&item.size?fileSize(item.size):'';
        tile.innerHTML=`<div class="pending-file"><b>${esc(ico)}</b><span>${esc(item.name||'文件')}</span><small>${esc(sz)}</small></div>`;
      }else{
        tile.innerHTML=`<img src="${esc(item.url)}" alt=""${item.uploading?' style="opacity:.55"':''}>`;
      }
      if(item.uploading){
        const spin=document.createElement('span');
        spin.className='pending-spinner';
        spin.textContent=item.progress||'上传中';
        tile.append(spin);
      }
      const remove=document.createElement('button');
      remove.type='button';
      remove.textContent='×';
      remove.title=item.uploading?'取消上传':'移除';
      remove.onclick=()=>{
        const curIdx=pendingAttachments.indexOf(item);
        if(curIdx>=0)pendingAttachments.splice(curIdx,1);
        if(item.uploading){item.cancelled=true;try{item.abort?.();}catch{}}
        if(item.localUrl){try{URL.revokeObjectURL(item.localUrl);}catch{}}
        paintAttachments();
      };
      tile.append(remove);
      mediaPreview.append(tile);
    });
    mediaPreview.classList.toggle('hidden',pendingAttachments.length===0);
  };
  const enqueueAttachment=async file=>{
    if(!file)return;
    const isImg=isImageFile(file);
    const maxBytes=isImg?30*1024*1024:50*1024*1024;
    if(file.size>maxBytes)throw Error(isImg?'图片不能超过 30MB':'单个文件不能超过 50MB');
    if(pendingAttachments.length>=9)throw Error('一条消息最多附带 9 个附件');
    const localUrl=isImg?URL.createObjectURL(file):'';
    const placeholder={kind:isImg?'image':'file',url:localUrl,name:file.name||'',size:file.size||0,uploading:true,progress:'上传中',localUrl};
    pendingAttachments.push(placeholder);
    paintAttachments();
    try{
      const toUpload=isImg?await compressImage(file):file;
      if(placeholder.cancelled)return;
      const uploaded=await uploadFile(toUpload,{onAbort:fn=>{placeholder.abort=fn;}});
      if(placeholder.cancelled)return;
      if(!uploaded?.url)throw Error('服务器没有返回附件地址');
      const idx=pendingAttachments.indexOf(placeholder);
      if(idx>=0){
        const finalKind=(uploaded.kind==='image'||isImg)?'image':'file';
        pendingAttachments[idx]=finalKind==='file'
          ? {kind:'file',url:uploaded.url,name:uploaded.name||file.name||'文件',size:uploaded.size||file.size||0}
          : {kind:'image',url:uploaded.url,name:uploaded.name||file.name||''};
      }
    }catch(error){
      const idx=pendingAttachments.indexOf(placeholder);
      if(idx>=0)pendingAttachments.splice(idx,1);
      if(!placeholder.cancelled&&!error?.cancelled)throw error;
    }finally{
      if(localUrl){try{URL.revokeObjectURL(localUrl);}catch{}}
      paintAttachments();
    }
  };
  const handleFilesBatch=async files=>{
    for(const file of files){
      try{await enqueueAttachment(file);}
      catch(error){show('status','附件上传失败：'+error.message);}
    }
  };
  window.__apiBotHandleDropFiles=files=>{
    if(!form.isConnected)return;
    handleFilesBatch(Array.isArray(files)?files:[...files]);
  };
  $('apibot-image-button').onclick=()=>mediaInput.click();
  mediaInput.onchange=async()=>{const files=[...mediaInput.files];mediaInput.value='';await handleFilesBatch(files);};
  let stickerTab = '';
  function renderApiBotStickers() {
    const content = $('apibot-sticker-content');
    content.replaceChildren(); content.scrollTop = 0;
    document.querySelector('.emoji-preview')?.classList.remove('show');
    const tabs = document.createElement('div'); tabs.className = 'emoji-tabs';
    for (const [key, label] of [['mine', '我的收藏'], ['builtin', '预设表情']]) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
      button.classList.toggle('active', stickerTab === key);
      button.onclick = () => { stickerTab = key; renderApiBotStickers(); };
      tabs.append(button);
    }
    content.append(tabs);
    const grid = document.createElement('div'); grid.className = 'emoji-grid-inner'; content.append(grid);
    if (!stickerTab) {
      const hint = document.createElement('p'); hint.className = 'muted emoji-hint';
      hint.textContent = '请选择预设表情或我的收藏'; grid.append(hint); return;
    }
    const stickers = stickerTab === 'builtin' ? (state.builtinStickers || []) : (state.stickers || []);
    if (!stickers.length) {
      const hint = document.createElement('p'); hint.className = 'muted emoji-hint';
      hint.textContent = stickerTab === 'builtin' ? '预设表情正在读取，请稍后重试' : '还没有收藏，可以长按或右键聊天图片收藏'; grid.append(hint);
    }
    for (const sticker of stickers) {
      const tile = document.createElement('button'); tile.type = 'button'; tile.className = 'emoji-tile'; tile.title = sticker.name || '';
      tile.innerHTML = `<img src="${esc(sticker.url)}" alt="表情" loading="lazy" decoding="async">`;
      tile.onclick = () => {
        if (pendingAttachments.length >= 9) return show('status', '一条消息最多发送 9 张图片');
        pendingAttachments.push({ kind: 'image', url: sticker.url }); paintAttachments(); $('apibot-sticker-picker').classList.add('hidden');
      };
      grid.append(tile);
    }
  }
  $('apibot-sticker-button').onclick = () => {
    const picker = $('apibot-sticker-picker'); picker.classList.toggle('hidden');
    if (picker.classList.contains('hidden')) return;
    stickerTab = ''; renderApiBotStickers();
  };
  form.addEventListener('paste',async event=>{const items=[...(event.clipboardData?.items||[])].filter(x=>x.kind==='file').map(x=>x.getAsFile?.()).filter(Boolean);if(!items.length)return;event.preventDefault();event.stopPropagation();await handleFilesBatch(items);});
  stop.onclick=()=>{const run=apiBotState.activeRuns.get(bot.id);if(run){run.stoppedByUser=true;run.controller.abort();}};
  form.onsubmit=async event=>{
    event.preventDefault();const text=input.value.trim();if(apiBotState.activeRuns.has(bot.id))return;if(pendingAttachments.some(item=>item.uploading)){show('status','附件正在上传，上传完成后即可发送');return;}const attachments=pendingAttachments.splice(0);if(!text&&!attachments.length)return;
    const userSentAt=Date.now();let effectiveUserAt=userSentAt;let replyAt=0;
    input.value='';window.ChatViewport.resizeComposer(input);paintAttachments();const controller=new AbortController(),run={botId:bot.id,botName:bot.name,sessionId:apiBotState.sessionId,sessionRevision:apiBotState.sessionRevision.get(bot.id)||0,controller,reply:null,log:$('apibot-chat-log')};apiBotState.activeRuns.set(bot.id,run);updateApiBotRunStopButton();form.querySelector('button[type="submit"]').disabled=true;stop.disabled=false;
    run.userRow=appendApiChatBubble('user',text,attachments,userSentAt)?.closest('.message');run.reply=appendApiChatBubble('assistant','',[],0);const reply=run.reply;let completed=false;

    // ── 画图请求：确定性触发（2026-11-05）───────────────────
    // 模型调用工具的行为不稳定（有时调、有时只写文字、有时连标签都没有）。
    // 所以画图改成前端判断：命中关键词就直接调画图接口，不靠模型决定。
    const drawIntent = isExplicitDrawRequest(text);
    if (drawIntent && bot.commandMode === true) {
      try {
        const base='/api/apibots/'+encodeURIComponent(bot.id);
        // 先从这句话里提取描述，没有就用原文
        const drawResp = await fetch(base+'/draw', {
          method: 'POST',
          headers: { ...auth(), 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: text }),
        });
        if (drawResp.ok) {
          const drawn = await drawResp.json();
          // 把图追加到气泡里
          if (drawn.file) {
            const row = reply.closest('.message');
            const body = row?.querySelector('.message-body');
            if (body) {
              const img = document.createElement('img');
              img.alt = '画好的图';
              img.style.cssText = 'max-width:100%;border-radius:10px;margin-top:8px;cursor:zoom-in;display:block';
              body.append(img);
              const mediaUrl = base + '/capability-media/' + encodeURIComponent(drawn.file);
              fetch(mediaUrl, { headers: auth() })
                .then(r => r.ok ? r.blob() : Promise.reject(new Error('HTTP ' + r.status)))
                .then(blob => { img.src = URL.createObjectURL(blob); img.onclick = () => window.open(img.src, '_blank'); })
                .catch(() => { img.style.display = 'none'; });
            }
          }
        }
      } catch (e) { console.warn('[draw] 前端触发失败:', e.message); }
    }

    try {
      // FIX（2026-11-22）：身份上下文只是锦上添花，读不到也不能挡住发消息。
      //   原来这里直接 await，readAgentChatDirectory 一失败就抛错 → 请求根本没发出，
      //   但界面上用户气泡已经乐观渲染了，看起来"发出去了"，切回会话就消失。
      let context = '';
      try { context = await agentChatIdentityContext(bot); }
      catch (error) { console.warn('[apibot] 身份上下文读取失败（不影响发送）:', error?.message || error); }
      const response=await fetch('/api/apibots/'+encodeURIComponent(bot.id)+'/chat',{method:'POST',headers:{...auth(),'content-type':'application/json'},body:JSON.stringify({text,sessionId:run.sessionId,attachments,activeSkills:activeSkills.map(x=>x.id),context,stream:true}),signal:controller.signal});
      if(!response.ok)throw new Error((await response.json()).error||'请求失败');
      const decoder=new TextDecoder();let pending='';let doneBubbles=null;let fullReplyText='';let fullInnerThought='';let savedUserToCache=false;
      for await(const chunk of response.body){pending+=decoder.decode(chunk,{stream:true});let end;while((end=pending.indexOf('\n\n'))>=0){const block=pending.slice(0,end);pending=pending.slice(end+2);const line=block.split('\n').find(l=>l.startsWith('data:'));if(!line)continue;const data=JSON.parse(line.slice(5));if(data.type==='session'){const previousSession=run.sessionId;run.sessionId=data.sessionId;if((apiBotState.sessionByBot.get(bot.id)||'')===previousSession)apiBotState.sessionByBot.set(bot.id,data.sessionId);if(apiBotState.currentId===bot.id&&apiBotState.sessionId===previousSession)apiBotState.sessionId=data.sessionId;saveApiBotSessionId(bot.id,data.sessionId);if(!savedUserToCache){savedUserToCache=true;appendApiBotSnapshotMessages(bot,data.sessionId,[{role:'user',content:text,attachments,at:effectiveUserAt}]);}}if(data.type==='thought'){const nb=run.log.scrollHeight-run.log.scrollTop-run.log.clientHeight<120;fullInnerThought=typeof data.text==='string'?data.text:fullInnerThought;setApiBubbleInnerThought(run.reply,fullInnerThought);if(nb)run.log.scrollTop=run.log.scrollHeight;}if(data.type==='delta'){const nb=run.log.scrollHeight-run.log.scrollTop-run.log.clientHeight<120;run.reply.textContent+=data.text;if(nb)run.log.scrollTop=run.log.scrollHeight;}if(data.type==='error')throw Object.assign(new Error(data.error),{apiFailure:true});if(data.type==='done'){completed=true;replyAt=Number(data.at)||Date.now();const serverUserAt=Number(data.userAt);if(Number.isFinite(serverUserAt)&&serverUserAt>0)effectiveUserAt=serverUserAt;fullReplyText=typeof data.text==='string'?data.text:run.reply.textContent;if(typeof data.innerThought==='string'){fullInnerThought=data.innerThought;setApiBubbleInnerThought(run.reply,data.innerThought);}if(Array.isArray(data.bubbles)&&data.bubbles.length>1){renderApiBubbleText(run.reply,data.bubbles[0].text);doneBubbles=data.bubbles.slice(1);}else if(typeof data.text==='string'){renderApiBubbleText(run.reply,data.text);}
          // 画图产物（2026-11-05）：done 事件里带 images 时，把图插进气泡
          if(Array.isArray(data.images)&&data.images.length){
            const bubble=reply;
            const row=bubble.closest('.message');
            const body=row?.querySelector('.message-body');
            if(body){
              for(const file of data.images){
                const img=document.createElement('img');
                img.alt='画好的图';
                img.loading='lazy';
                img.style.cssText='max-width:100%;border-radius:10px;margin-top:8px;cursor:zoom-in;display:block';
                body.append(img);
                // 用 fetch 带 authorization 取图，再转成 blob URL
                // （img.src 直接写接口地址不会带认证头，会 401）
                const mediaUrl='/api/apibots/'+encodeURIComponent(bot.id)+'/capability-media/'+encodeURIComponent(file);
                fetch(mediaUrl,{headers:auth()})
                  .then(r=>r.ok?r.blob():Promise.reject(new Error('HTTP '+r.status)))
                  .then(blob=>{ img.src=URL.createObjectURL(blob); img.onclick=()=>window.open(img.src,'_blank'); })
                  .catch(()=>{ img.style.display='none'; });
              }
            }
          }
        }}}
      if(!completed)throw new Error('连接中断，回复未完成');
      const recordedText=fullReplyText||run.reply.textContent;
      const finalReplyAt=replyAt||Date.now();
      if(run.reply&&!run.reply.querySelector('.message-time')){
        const time=document.createElement('time');
        time.className='message-time';
        time.dateTime=new Date(finalReplyAt).toISOString();
        time.textContent=typeof formatMessageTime==='function'?formatMessageTime(finalReplyAt):new Date(finalReplyAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
        run.reply.append(time);
      }
      let finalBubble=run.reply;
      if(Array.isArray(doneBubbles)&&doneBubbles.length){
        for(const b of doneBubbles){
          await new Promise(r=>setTimeout(r,Math.min(1800,Math.max(450,Number(b.delayMs)||800))));
          if(apiBotState.currentId===bot.id&&apiBotState.sessionId===run.sessionId&&run.log?.isConnected){
            const nb=run.log.scrollHeight-run.log.scrollTop-run.log.clientHeight<120;
            finalBubble=appendApiChatBubble('assistant',b.text,[],finalReplyAt)||finalBubble;
            if(nb)run.log.scrollTop=run.log.scrollHeight;
          }
        }
      }
      if(run.sessionId){
        const toSave=savedUserToCache
          ? [{role:'assistant',content:recordedText,...(fullInnerThought?{innerThought:fullInnerThought}:{}),at:finalReplyAt}]
          : [{role:'user',content:text,attachments,at:effectiveUserAt},{role:'assistant',content:recordedText,...(fullInnerThought?{innerThought:fullInnerThought}:{}),at:finalReplyAt}];
        appendApiBotSnapshotMessages(bot,run.sessionId,toSave);
      }
      window.noteApiBotConversation?.(bot,text,recordedText);
      const actionHost=(finalBubble||run.reply).parentElement;
      const save=document.createElement('button');save.type='button';save.textContent='沉淀为技能';save.onclick=async()=>{
        const name=await askText({title:'沉淀技能',label:'技能名称',maxlength:60});if(!name)return;
        const prompt=await askText({title:'编辑技能',label:'可复用的提示词',value:recordedText,maxlength:4000});if(!prompt)return;
        await api('/api/apibots/'+encodeURIComponent(bot.id)+'/skills',{method:'POST',body:JSON.stringify({name,prompt,description:'从会话手动沉淀'})});show('status','技能已保存');
      };actionHost.append(save);
      attachDpoFeedbackButtons(actionHost,bot,{sessionId:run.sessionId,userText:text,assistantText:recordedText});
    }catch(error){
      if(error.name==='AbortError'){
        if(run.stoppedByUser&&run.reply?.isConnected)appendApiChatBubble('error','已停止，回复未完成');
      } else {
        // 已关闭离线自动暂存与补发：失败时清理空占位气泡并明确提示用户稍后手动重发
        if (!String(run.reply?.textContent || '').trim()) {
          run.reply?.closest('.message')?.remove();
        }
        if (run.log.isConnected) {
          const msg = error.apiFailure
            ? error.message
            : `连接电脑失败：${error.message || '网络中断'}（已关闭离线自动重发，请稍后手动重发）`;
          appendApiChatBubble('error', msg);
        }
      }
    }
    finally{
      apiBotState.activeRuns.delete(bot.id);updateApiBotRunStopButton();
      const visibleForm=$('apibot-chat-form');
      if(visibleForm?.dataset.botId===bot.id){visibleForm.querySelector('button[type="submit"]').disabled=false;visibleForm.querySelector('#apibot-stop').disabled=true;}
      if(input.isConnected)input.focus();
    }
  };
  // 2026-12-02（#50b）：移动端 Enter 换行、点发送提交；桌面端 Enter 发送。
  input.enterKeyHint = isMobileInputMode() ? 'enter' : 'send';
  input.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || event.shiftKey || isMobileInputMode()) return;
    event.preventDefault();
    form.requestSubmit();
  };
}

async function paintApiBotChat(bot) {
  const log = $('apibot-chat-log');
  if (!log) return;
  let sessionId = apiBotState.sessionId;
  const revision = apiBotState.sessionRevision.get(bot.id);
  const pre = apiBotState._prefetchedSession;
  if (pre && pre.id && pre.id !== sessionId && apiBotState.manualSessionKey !== `${bot.id}:${sessionId}`) {
    const curSnap = apiBotState.sessionSnapshotByBot.get(bot.id);
    const prefList = Array.isArray(apiBotState._prefetchedSessions) ? apiBotState._prefetchedSessions : null;
    const curMeta = prefList ? prefList.find((s) => s.id === sessionId) : null;
    const missingFromPref = Boolean(prefList && prefList.length && !curMeta);
    const curIsGroup = (curSnap?.id === sessionId && isApiBotGroupTitle(curSnap.title))
      || (curMeta && isApiBotGroupTitle(curMeta.title));
    const savedPrivate = readSavedApiBotSessionId(bot.id);
    if (!sessionId || missingFromPref || curIsGroup || (!savedPrivate && !isApiBotGroupTitle(pre.title) && (pre.messages?.length || 0) > 0)) {
      sessionId = pre.id;
      apiBotState.sessionId = pre.id;
      apiBotState.sessionByBot.set(bot.id, pre.id);
    }
  }
  const restoreRun=()=>{
    const run=apiBotState.activeRuns.get(bot.id);
    if(!run||run.sessionId!==sessionId)return;
    if(run.userRow)log.append(run.userRow);
    if(run.reply?.closest('.message'))log.append(run.reply.closest('.message'));
    run.log=log;log.scrollTop=log.scrollHeight;
  };
  if (!sessionId) {
    log.innerHTML = '<p class="muted">还没有对话，发一句试试。</p>';
    restoreRun();return;
  }
  try {
    // PERF-2026-11-23：bootstrap 已带回首屏内容，直接用；没有才请求。
    let data = null;
    if (pre && pre.id && pre.id === sessionId) {
      data = { session: pre };
      apiBotState._prefetchedSession = null;
      syncApiBotSessionCache(bot, pre);
    }
    if (!data) {
      data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/sessions/' + encodeURIComponent(sessionId) + '?limit=30');
      if (data?.session) syncApiBotSessionCache(bot, data.session);
    }
    if (!log.isConnected || apiBotState.currentId !== bot.id || apiBotState.sessionId!==sessionId || apiBotState.sessionRevision.get(bot.id)!==revision) return;
    const session = data.session;
    if (!session) { log.innerHTML = '<p class="muted">会话不存在。</p>'; return; }
    log.replaceChildren();
    const paging = session.paging || { start: 0, total: (session.messages||[]).length, hasMore: false };
    apiBotState.pagingByBot.set(bot.id, { sessionId, start: paging.start, total: paging.total, hasMore: paging.hasMore });
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'apibot-load-older';
    more.textContent = paging.hasMore ? ('加载更早的消息（还有 ' + paging.start + ' 条）') : '没有更早的消息了';
    more.disabled = !paging.hasMore;
    more.onclick = () => loadOlderApiMessages(bot, more);
    log.append(more);
    const msgs = session.messages || [];
    const rateIndices = new Set(
      msgs.map((m, i) => (m && m.role === 'assistant' && !m.failed && m.content ? i : -1))
        .filter((i) => i >= 0)
        .slice(-6)
    );
    let lastUserText = '';
    for (let i = 0; i < msgs.length; i += 1) {
      const m = msgs[i];
      if (m.role === 'user' && typeof m.content === 'string' && m.content.trim()) lastUserText = m.content;
      const bubble = appendApiChatBubble(m.role, m.content, m.attachments || [], Number(m.at || m.ts || 0), m.innerThought || '');
      if(bubble&&Array.isArray(m.images)&&m.images.length)loadApiHistoryImages(bubble,bot,m.images);
      if (m.failed && bubble) { const row = bubble.closest('.message'); if (row) row.classList.add('apibot-msg-failed'); bubble.title = '发送未完成'; }
      if (rateIndices.has(i) && bubble?.parentElement && lastUserText) {
        const hist = msgs.slice(Math.max(0, i - 6), i).filter(x => x && !x.failed && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string');
        attachDpoFeedbackButtons(bubble.parentElement, bot, { sessionId, userText: lastUserText, assistantText: m.content, history: hist });
      }
    }
    log.scrollTop = log.scrollHeight;
    restoreRun();
  } catch (error) { if(log.isConnected&&apiBotState.sessionId===sessionId){log.textContent = error.message;restoreRun();} }
}

// 向上加载更早的消息（保持视口不跳）
async function loadOlderApiMessages(bot, btn) {
  const log = $('apibot-chat-log');
  const st = apiBotState.pagingByBot.get(bot.id);
  if (!log || !st || !st.hasMore || !st.sessionId) return;
  const oldText = btn.textContent; btn.disabled = true; btn.textContent = '正在加载…';
  const oldHeight = log.scrollHeight, oldTop = log.scrollTop;
  try {
    const data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/sessions/' + encodeURIComponent(st.sessionId) + '?limit=30&before=' + st.start);
    if (apiBotState.currentId !== bot.id || apiBotState.sessionId !== st.sessionId) return;
    const sess = data.session; if (!sess) return;
    const paging = sess.paging || {};
    for (const m of sess.messages || []) {
      const bubble = appendApiChatBubble(m.role, m.content, m.attachments || [], Number(m.at || m.ts || 0), m.innerThought || '');
      const el = bubble?.closest('.message');
      if (el && el.parentNode === log) { log.insertBefore(el, btn.nextSibling); }
      if(bubble&&Array.isArray(m.images)&&m.images.length)loadApiHistoryImages(bubble,bot,m.images);
      if (m.failed && el) el.classList.add('apibot-msg-failed');
    }
    apiBotState.pagingByBot.set(bot.id, { sessionId: st.sessionId, start: paging.start, total: paging.total, hasMore: paging.hasMore });
    btn.textContent = paging.hasMore ? ('加载更早的消息（还有 ' + paging.start + ' 条）') : '没有更早的消息了';
    btn.disabled = !paging.hasMore;
    log.scrollTop = log.scrollHeight - oldHeight + oldTop;
  } catch (e) { btn.textContent = oldText || '加载更早的消息'; btn.disabled = false; show('status', e.message); }
}

function renderApiBubbleText(el, raw) {
  if (!el) return;
  if (typeof window.renderParenAsideText === 'function') {
    window.renderParenAsideText(el, raw);
    return;
  }
  el.textContent = String(raw || '');
}

function formatApiInnerThought(raw) {
  if (typeof window.formatInnerThoughtDisplay === 'function') {
    return window.formatInnerThoughtDisplay(raw);
  }
  let clean = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  while ((clean.startsWith('（') && clean.endsWith('）') && !clean.slice(1, -1).includes('）'))
    || (clean.startsWith('(') && clean.endsWith(')') && !clean.slice(1, -1).includes(')'))) {
    clean = clean.slice(1, -1).trim();
  }
  return clean ? '（' + clean + '）' : '';
}

function setApiBubbleInnerThought(bubble, rawThought) {
  const body = bubble?.parentElement;
  if (!body) return;
  const formatted = formatApiInnerThought(rawThought);
  let aside = body.querySelector('.inner-thought-aside');
  if (!formatted) {
    if (aside) aside.remove();
    return;
  }
  if (!aside) {
    aside = document.createElement('div');
    aside.className = 'inner-thought-aside';
    const plus = body.querySelector('.message-plusone');
    const anchor = plus || bubble;
    anchor.insertAdjacentElement('afterend', aside);
  }
  aside.textContent = formatted;
}

function appendApiChatBubble(role, text, attachments = [], at = undefined, innerThought = '') {
  const log = $('apibot-chat-log');
  if (!log) return;
  const bot = apiBotState.current || {};

  // 错误消息单独处理，不走正常气泡
  if (role === 'error') {
    const row = document.createElement('div');
    row.className = 'message theirs apibot-msg apibot-msg-error';
    row.innerHTML = '<div class="message-body"><div class="bubble"></div></div>';
    const bubble = row.querySelector('.bubble');
    bubble.textContent = text;
    log.append(row);
    log.scrollTop = log.scrollHeight;
    return bubble;
  }

  // ── 和好友聊天完全一致（2026-11-04）────────────────────────
  // 群友要求：导入的 Bot 聊天界面要和好友一模一样 —— 头像、@、复制、引用、时间全都要。
  // 做法：直接复用 app.js 的 messageElement()，它已经处理好所有这些。
  const mine = role === 'user';
  const parsedAt = at === undefined ? Date.now() : Number(at);
  const msgAt = (Number.isFinite(parsedAt) && parsedAt > 0) ? parsedAt : 0;
  const displayText = mine
    ? String(text || '').replace(/(?:\r?\n){0,2}【用户发来的文件内容】[\s\S]*$/, '').trim()
    : String(text || '');
  const message = {
    id: 'live_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    text: displayText,
    innerThought: (!mine && innerThought) ? String(innerThought) : '',
    fromMe: mine,
    senderName: mine ? (window.state?.myName || '我') : (bot.name || 'Bot'),
    senderAvatar: mine ? (window.state?.myAvatar || '') : (bot.avatar || ''),
    // 让 messageElement 能认成 Bot 消息（右键「打开详情面板」才有）
    agentId: mine ? '' : (bot.id || ''),
    attachments: attachments.length ? attachments : undefined,
    attachment: attachments[0] || undefined,
    at: msgAt,
  };

  let element;
  if (typeof window.messageElement === 'function') {
    // messageElement 会读 state.target 判断"这是不是 Bot 会话"。
    // API Bot 聊天时临时指过去，渲染完再换回来 —— 这样右键菜单、引用、
    // 头像点击这些行为和好友聊天完全一致。
    const prevTarget = window.state?.target;
    try {
      if (window.state) window.state.target = { kind: 'bot', id: bot.id, name: bot.name, channelId: '' };
      element = window.messageElement(message);
    } finally {
      if (window.state) window.state.target = prevTarget;
    }
  }
  if (!element) {
    // 兜底：messageElement 还没加载好，先给个最简单的
    element = document.createElement('div');
    element.className = 'message ' + (mine ? 'mine' : 'theirs');
    element.innerHTML = '<div class="message-body"><div class="bubble"></div></div>';
    renderApiBubbleText(element.querySelector('.bubble'), message.text);
    if (!mine && message.innerThought) setApiBubbleInnerThought(element.querySelector('.bubble'), message.innerThought);
  }
  element.classList.add('apibot-msg');
  log.append(element);
  log.scrollTop = log.scrollHeight;
  return element.querySelector('.bubble');
}

async function renderApiBotSessions(body, bot) {
  body.innerHTML = `
    <div class="apibot-actions"><button type="button" class="primary" id="apibot-new-session">＋ 新会话</button><button type="button" id="apibot-refresh-sessions">刷新</button></div>
    <div id="apibot-session-list" class="apibot-session-list"><p class="muted">正在读取…</p></div>
  `;
  const paint = async () => {
    try {
      const data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/sessions');
      const list = $('apibot-session-list');
      list.replaceChildren();
      if (!(data.sessions || []).length) { list.innerHTML = '<p class="muted">还没有会话。</p>'; return; }
      for (const session of data.sessions) {
        const row = document.createElement('div');
        row.className = 'apibot-session-row';
        row.innerHTML = `<div><b>${esc(session.title || '未命名')}</b><small>${session.messages} 条消息 · ${new Date(session.updatedAt).toLocaleString()}</small></div>`;
        const open = document.createElement('button');
        open.type = 'button'; open.textContent = '打开';
        open.onclick = () => { apiBotState.manualSessionKey = `${bot.id}:${session.id}`; saveApiBotSessionId(bot.id, session.id); apiBotState.sessionId = session.id;apiBotState.sessionByBot.set(bot.id,session.id);apiBotState.sessionRevision.set(bot.id,(apiBotState.sessionRevision.get(bot.id)||0)+1);apiBotState.tab = 'chat'; renderApiBotPanel(); };
        const del = document.createElement('button');
        del.type = 'button'; del.className = 'danger-text'; del.textContent = '删除';
        del.onclick = async () => { await api('/api/apibots/' + encodeURIComponent(bot.id) + '/sessions/' + encodeURIComponent(session.id), { method: 'DELETE' }); paint(); };
        row.append(open, del);
        list.append(row);
      }
    } catch (error) { $('apibot-session-list').textContent = error.message; }
  };
  $('apibot-new-session').onclick = async () => {
    await createApiBotSession(bot.id);
    if (apiBotState.currentId !== bot.id) return;
    apiBotState.tab = 'chat';
    renderApiBotPanel();
  };
  $('apibot-refresh-sessions').onclick = paint;
  paint();
}

async function createApiBotSession(botId) {
  const { session } = await api('/api/apibots/' + encodeURIComponent(botId) + '/sessions', {
    method: 'POST',
    body: JSON.stringify({ title: '新会话' }),
  });
  apiBotState.sessionByBot.set(botId, session.id);
  apiBotState.sessionRevision.set(botId, (apiBotState.sessionRevision.get(botId) || 0) + 1);
  if (apiBotState.currentId === botId) apiBotState.sessionId = session.id;
}

async function renderApiBotMemory(body, bot) {
  body.dataset.memoryBot=bot.id;
  const engine=bot.memoryEngine||{layered:true,autoCapture:false};
  body.innerHTML=`<section class="apibot-memory-settings">
    <label><input type="checkbox" id="memory-enabled" ${engine.layered!==false?'checked':''}> 基础记忆检索</label>
    <label><input type="checkbox" id="memory-enhanced" ${engine.enhanced===true?'checked':''}> 启用记忆星网增强版</label>
    <label><input type="checkbox" id="memory-auto" ${engine.autoCapture?'checked':''}> 自动记录私聊记忆</label>
    <button type="button" id="memory-save">保存设置</button><button type="button" id="memory-export">导出私聊记忆</button><span id="memory-setting-status" role="status"></span>
    <p class="muted">自动记录默认关闭。群聊记忆来自本群聊天记录，同群 Bot 共用，私聊记忆保持独立。</p>
    <label>记忆分区 <select id="memory-zone"><option value="">这个 Bot 的私聊记忆</option></select></label>
  </section><div class="apibot-memory-new" id="memory-editor">
    <textarea id="apibot-memory-text" rows="2" placeholder="记一条值得以后记住的事"></textarea>
    <input id="apibot-memory-tags" placeholder="标签，用逗号分开" maxlength="160">
    <button type="button" class="primary" id="apibot-memory-add">记一条</button>
  </div><div id="apibot-memory-list" class="apibot-memory-list"></div>`;
  let round=0;
  const current=()=>body.isConnected&&body.dataset.memoryBot===bot.id;
  const paint=async()=>{
    const ticket=++round,zone=body.querySelector('#memory-zone').value;
    body.querySelector('#memory-editor').hidden=!!zone;
    try{
      const data=await api(zone?'/api/groups/'+encodeURIComponent(zone)+'/memory':'/api/apibots/'+encodeURIComponent(bot.id)+'/memory');
      if(!current()||ticket!==round)return;
      const list=body.querySelector('#apibot-memory-list');if(!list)return;list.replaceChildren();
      const entries=zone?(data.cards||[]):(data.entries||[]);
      if(!entries.length){const empty=document.createElement('p');empty.textContent='这里还没有记忆。';list.append(empty);return;}
      for(const entry of entries){
        const row=document.createElement('div');row.className='apibot-memory-row';const text=document.createElement('div');text.className='apibot-memory-copy';text.textContent=zone?entry.summary:entry.text;row.append(text);
        if(!zone){
          const edit=document.createElement('button');edit.type='button';edit.textContent='编辑';edit.onclick=async()=>{const value=await askText({title:'编辑记忆',label:'内容',value:entry.text,maxlength:128000});if(value===null||!value.trim())return;await api('/api/apibots/'+encodeURIComponent(bot.id)+'/memory/'+encodeURIComponent(entry.id),{method:'PATCH',body:JSON.stringify({text:value})});paint();};
          const remove=document.createElement('button');remove.type='button';remove.textContent='删除';remove.onclick=async()=>{await api('/api/apibots/'+encodeURIComponent(bot.id)+'/memory/'+encodeURIComponent(entry.id),{method:'DELETE'});paint();};row.append(edit,remove);
        }
        list.append(row);
      }
    }catch(error){if(current()&&ticket===round){const list=body.querySelector('#apibot-memory-list');if(list)list.textContent=error.message;}}
  };
  body.querySelector('#memory-export').onclick=async()=>{
    try{const data=await api('/api/apibots/'+encodeURIComponent(bot.id)+'/memory');const blob=new Blob([JSON.stringify({botId:bot.id,name:bot.name,entries:data.entries||[]},null,2)],{type:'application/json'});const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download='记忆-'+bot.id+'.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);}catch(error){body.querySelector('#memory-setting-status').textContent=error.message;}
  };
  body.querySelector('#memory-save').onclick=async()=>{const note=body.querySelector('#memory-setting-status');try{const data=await api('/api/apibots/'+encodeURIComponent(bot.id),{method:'PATCH',body:JSON.stringify({memoryEngine:{enhanced:body.querySelector('#memory-enhanced').checked,layered:body.querySelector('#memory-enabled').checked,autoCapture:body.querySelector('#memory-auto').checked}})});Object.assign(bot,data.bot||{});note.textContent='已保存';}catch(error){note.textContent=error.message;}};
  body.querySelector('#apibot-memory-add').onclick=async()=>{const text=body.querySelector('#apibot-memory-text').value.trim();if(!text)return;await api('/api/apibots/'+encodeURIComponent(bot.id)+'/memory',{method:'POST',body:JSON.stringify({text,tags:body.querySelector('#apibot-memory-tags').value})});if(current()){body.querySelector('#apibot-memory-text').value='';paint();}};
  body.querySelector('#memory-zone').onchange=paint;
  api('/api/social').then(data=>{if(!current())return;for(const group of data.groups||[]){const option=document.createElement('option');option.value=group.id;option.textContent='群聊 · '+group.name;body.querySelector('#memory-zone').append(option);}}).catch(()=>{});
  paint();
}

async function renderApiBotBrain(body, bot) {
  return mountApiBotBrain(body, bot);
}

async function renderApiBotSkills(body, bot) {
  body.innerHTML = `
    <div class="apibot-skill-new">
      <input id="apibot-skill-name" placeholder="技能名，例如「写代码」" maxlength="60">
      <textarea id="apibot-skill-desc" rows="2" placeholder="这个技能是做什么的"></textarea>
      <textarea id="apibot-skill-prompt" rows="2" placeholder="触发提示词（选填）"></textarea>
      <button type="button" class="primary" id="apibot-skill-add">添加技能</button>
    </div>
    <div id="apibot-skill-list" class="apibot-skill-list"><p class="muted">正在读取…</p></div>
  `;
  const paint = async () => {
    try {
      const data = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/skills');
      const list = $('apibot-skill-list');
      list.replaceChildren();
      if (!(data.skills || []).length) { list.innerHTML = '<p class="muted">还没有技能。</p>'; return; }
      for (const skill of data.skills) {
        const row = document.createElement('div');
        row.className = 'apibot-skill-row';
        row.innerHTML = `<label class="apibot-skill-active"><input type="checkbox" ${skill.active ? 'checked' : ''}><span>主动</span></label><div class="apibot-skill-copy"><b>${esc(skill.name)}</b><small>${esc(skill.description || '无描述')} · 用过 ${skill.uses || 0} 次</small></div>`;
        // 勾了「主动」= 每次对话都自动带上这个技能，不用每次手选
        const box = row.querySelector('input[type=checkbox]');
        box.onchange = async () => {
          try {
            await api('/api/apibots/' + encodeURIComponent(bot.id) + '/skills/' + encodeURIComponent(skill.id), {
              method: 'PATCH',
              body: JSON.stringify({ active: box.checked })
            });
            show('status', box.checked ? `「${skill.name}」已设为主动技能` : `「${skill.name}」已取消主动`);
          } catch (e) { box.checked = !box.checked; show('status', e.message); }
        };
        const del = document.createElement('button');
        del.type = 'button'; del.className = 'danger-text'; del.textContent = '删';
        del.onclick = async () => { await api('/api/apibots/' + encodeURIComponent(bot.id) + '/skills/' + encodeURIComponent(skill.id), { method: 'DELETE' }); paint(); };
        const edit=document.createElement('button');edit.type='button';edit.textContent='编辑';edit.onclick=async()=>{
          const prompt=await askText({title:'编辑技能',label:'提示词',value:skill.prompt||'',maxlength:4000});if(prompt===null)return;
          await api('/api/apibots/'+encodeURIComponent(bot.id)+'/skills/'+encodeURIComponent(skill.id),{method:'PATCH',body:JSON.stringify({prompt})});await paint();
        };
        row.append(edit,del);
        list.append(row);
      }
    } catch (error) { $('apibot-skill-list').textContent = error.message; }
  };
  $('apibot-skill-add').onclick = async () => {
    const name = $('apibot-skill-name').value.trim();
    if (!name) return;
    await api('/api/apibots/' + encodeURIComponent(bot.id) + '/skills', {
      method: 'POST',
      body: JSON.stringify({ name, description: $('apibot-skill-desc').value, prompt: $('apibot-skill-prompt').value })
    });
    $('apibot-skill-name').value = '';
    $('apibot-skill-desc').value = '';
    $('apibot-skill-prompt').value = '';
    paint();
  };
  paint();
}

function apiBotFormHtml(bot, profiles = []) {
  const b = bot || {};
  const usableProfiles = Array.isArray(profiles) ? profiles.filter((p) => !b.id || p.id !== 'bot:' + b.id) : [];
  return `
    <label>名字<input id="apibot-form-name" maxlength="40" value="${esc(b.name || '')}" placeholder="例如：小柚"></label>
    ${usableProfiles.length ? `
      <label class="fixed-url-label">复用已保存 API 渠道
        <div class="row" style="gap:6px;align-items:center">
          <select id="apibot-form-profile" style="flex:1;min-width:0">
            <option value="">手动填写（或选择已保存渠道自动填入）</option>
            ${usableProfiles.map((p) => `<option value="${esc(p.id)}">${esc(p.label || p.baseUrl)} · ${esc(p.lastModel || p.baseUrl)} (${esc(p.keyMask || (p.hasApiKey ? '已保存Key' : '无Key'))})</option>`).join('')}
          </select>
          <button type="button" class="secondary" id="apibot-form-profile-del" title="从常用渠道库删除选中的渠道" style="display:none;flex:0 0 auto;width:auto;padding:6px 10px">删除</button>
        </div>
      </label>
    ` : ''}
    <label class="fixed-url-label">API 类型
      <select id="apibot-form-type">
        <option value="openai"${b.apiType === 'openai' || !b.apiType ? ' selected' : ''}>OpenAI 兼容</option>
        <option value="anthropic"${b.apiType === 'anthropic' ? ' selected' : ''}>Anthropic</option>
        <option value="custom"${b.apiType === 'custom' ? ' selected' : ''}>自定义</option>
      </select>
    </label>
    <label>API 地址<input id="apibot-form-url" value="${esc(b.baseUrl || '')}" placeholder="https://api.openai.com/v1"></label>
    <label>头像<input id="apibot-form-avatar" type="file" accept="image/*"></label>
    <p class="hint">API 地址支持 HTTP/HTTPS、公网、本机和局域网。地址由运行 Bot 的服务访问；127.0.0.1 指该服务所在电脑。API Bot 的会话和记忆保存在平台服务器。自定义 API 请填完整对话端点，使用 OpenAI 消息格式。</p>
    <label>API Key${b.keyMask ? `（当前 ${esc(b.keyMask)}）` : ''}<input id="apibot-form-key" autocomplete="new-password" type="password" placeholder="${b.id ? '留空则不修改' : 'sk-...'}"></label>
    <label>模型
      <div class="row" style="gap:6px;align-items:center">
        <input id="apibot-form-model" list="apibot-form-model-list" value="${esc(b.model || '')}" placeholder="gpt-4o-mini" style="flex:1;min-width:0">
        <button type="button" class="secondary" id="apibot-form-fetch-models" title="从该 API 渠道拉取可用模型" style="flex:0 0 auto;width:auto;padding:6px 10px">↻ 拉取</button>
      </div>
      <select id="apibot-form-model-select" hidden style="margin-top:6px;width:100%"></select>
      <datalist id="apibot-form-model-list"></datalist>
    </label>
    <div class="row"><label>温度<input id="apibot-form-temp" type="number" step="0.1" min="0" max="2" value="${b.temperature ?? 0.8}"></label>
    <label>最大回复 tokens<input id="apibot-form-max" type="number" min="1" max="32000" value="${b.maxTokens ?? 2048}"></label></div>
    <label class="fixed-url-label">模型上下文窗口（tokens）
      <input id="apibot-form-ctx" type="number" min="1024" max="${Number.MAX_SAFE_INTEGER}" step="1" value="${b.contextWindowTokens || 32768}">
    </label>
    <p class="hint">你用的模型/中转站支持多少上下文就填多少（比如中转站标 20 万就填 <b>200000</b>，16 万填 160000）。
      这里填小了会报「上下文预算不足」——人设长、聊天记录多都会占额度。不填按 32768 算。
      另有「最大回复 tokens」是单次回复的字数上限，别和上下文窗口混了。</p>
    <label><input id="apibot-form-memory-enhanced" type="checkbox" ${b.memoryEngine?.enhanced===true?'checked':''}> 启用记忆星网增强版</label>
    <label><input id="apibot-form-web-search" type="checkbox" ${b.webSearch !== false ? 'checked' : ''}> 启用联网搜索（支持模型自主查资料并附来源）</label>
    <label><input id="apibot-form-inner-voice" type="checkbox" ${b.innerVoiceEnabled !== false ? 'checked' : ''}> 启用角色心声（先以角色口吻思考再回复，默认开启）</label>
    <label class="fixed-url-label">系统提示词<textarea id="apibot-form-prompt" rows="4" maxlength="${b.localNative ? 128000 : 20000}" placeholder="她是谁、怎么说话（最多 ${b.localNative ? '128000' : '20000'} 字）">${esc(b.systemPrompt || '')}</textarea></label>
    <p class="hint" id="apibot-form-status"></p>
    <button type="button" class="primary full" id="apibot-form-save">${b.id ? '保存' : '创建'}</button>
  `;
}

async function openApiBotCreate() {
  const profiles = await loadApiProfiles();
  $('apibot-form-title').textContent = '新建 API Bot';
  $('apibot-form-body').innerHTML = apiBotFormHtml(null, profiles);
  openDialog('apibot-form-dialog');
  bindApiBotFormSave(null, profiles);
}

async function openApiBotEdit(bot) {
  const profiles = await loadApiProfiles();
  $('apibot-form-title').textContent = '编辑 API Bot';
  $('apibot-form-body').innerHTML = apiBotFormHtml(bot, profiles);
  openDialog('apibot-form-dialog');
  bindApiBotFormSave(bot, profiles);
}
// 让 app.js 的头像右键菜单也能直接打开编辑（2026-11-22）
window.openApiBotEdit = openApiBotEdit;

function bindApiBotFormSave(bot, profiles = []) {
  let profileList = Array.isArray(profiles) ? profiles.slice() : [];
  let selectedProfileId = '';
  const profileSel = $('apibot-form-profile');
  const profileDelBtn = $('apibot-form-profile-del');
  const keyEl = $('apibot-form-key');
  const defaultKeyPlaceholder = bot?.id ? '留空则不修改' : 'sk-...';

  const updateProfileDelVisibility = () => {
    if (!profileDelBtn) return;
    const p = profileList.find((x) => x.id === selectedProfileId);
    profileDelBtn.style.display = (p && !p.readonly && !String(p.id).startsWith('bot:')) ? '' : 'none';
  };

  if (profileSel) {
    profileSel.onchange = () => {
      const p = profileList.find((x) => x.id === profileSel.value);
      if (!p) {
        selectedProfileId = '';
        if (keyEl) keyEl.placeholder = defaultKeyPlaceholder;
        updateProfileDelVisibility();
        return;
      }
      selectedProfileId = p.id;
      if ($('apibot-form-type')) {
        $('apibot-form-type').value = p.apiType === 'anthropic' ? 'anthropic' : (p.apiType === 'custom' ? 'custom' : 'openai');
      }
      if ($('apibot-form-url')) $('apibot-form-url').value = p.baseUrl || '';
      if (keyEl) {
        keyEl.value = '';
        keyEl.placeholder = `已复用 ${p.keyMask || '已保存密钥'}（留空沿用）`;
      }
      if ($('apibot-form-model') && !$('apibot-form-model').value.trim() && p.lastModel) {
        $('apibot-form-model').value = p.lastModel;
      }
      if ($('apibot-form-status')) {
        $('apibot-form-status').textContent = `已填入渠道：${p.label || p.baseUrl}（密钥安全保存在本机）`;
      }
      updateProfileDelVisibility();
    };
  }

  if (profileDelBtn && profileSel) {
    profileDelBtn.onclick = async () => {
      if (!selectedProfileId) return;
      profileDelBtn.disabled = true;
      try {
        const res = await api('/api/api-profiles/' + encodeURIComponent(selectedProfileId), { method: 'DELETE' });
        profileList = Array.isArray(res.profiles) ? res.profiles : profileList.filter((x) => x.id !== selectedProfileId);
        apiBotState.profiles = profileList;
        const opt = profileSel.querySelector(`option[value="${CSS.escape(selectedProfileId)}"]`);
        if (opt) opt.remove();
        profileSel.value = '';
        selectedProfileId = '';
        if (keyEl) keyEl.placeholder = defaultKeyPlaceholder;
        updateProfileDelVisibility();
        if ($('apibot-form-status')) $('apibot-form-status').textContent = '已从常用渠道库删除';
      } catch (error) {
        if ($('apibot-form-status')) $('apibot-form-status').textContent = '删除失败：' + error.message;
      } finally {
        if (profileDelBtn.isConnected) profileDelBtn.disabled = false;
      }
    };
  }

  if (keyEl) {
    keyEl.addEventListener('input', () => {
      if (keyEl.value.trim()) {
        selectedProfileId = '';
        if (profileSel) profileSel.value = '';
        keyEl.placeholder = defaultKeyPlaceholder;
        updateProfileDelVisibility();
      }
    });
  }

  const fetchBtn = $('apibot-form-fetch-models');
  if (fetchBtn) {
    fetchBtn.onclick = async () => {
      const baseUrl = ($('apibot-form-url')?.value || '').trim();
      if (!baseUrl) {
        if ($('apibot-form-status')) $('apibot-form-status').textContent = '请先填写 API 地址再拉取模型';
        $('apibot-form-url')?.focus();
        return;
      }
      fetchBtn.disabled = true;
      fetchBtn.textContent = '…';
      try {
        const reqBody = {
          baseUrl,
          apiType: $('apibot-form-type')?.value || 'openai',
          apiKey: keyEl?.value.trim() || undefined,
          apiProfileId: selectedProfileId || undefined,
          sourceBotId: (!keyEl?.value.trim() && !selectedProfileId && bot?.id) ? bot.id : undefined,
        };
        const res = await api('/api/api-profiles/models', { method: 'POST', body: JSON.stringify(reqBody) });
        const models = Array.isArray(res.models) ? res.models : [];
        const dl = $('apibot-form-model-list');
        if (dl) dl.innerHTML = models.map((id) => `<option value="${esc(id)}"></option>`).join('');
        const modelSel = $('apibot-form-model-select');
        const modelInput = $('apibot-form-model');
        if (modelInput && !modelInput.value.trim() && models[0]) {
          modelInput.value = models[0];
        }
        if (modelSel) {
          if (models.length) {
            const curVal = modelInput ? modelInput.value.trim() : '';
            modelSel.innerHTML = `<option value="">从已拉取的 ${models.length} 个模型中选择…</option>`
              + models.map((id) => `<option value="${esc(id)}"${id === curVal ? ' selected' : ''}>${esc(id)}</option>`).join('');
            modelSel.hidden = false;
            modelSel.onchange = () => {
              if (modelSel.value && modelInput) modelInput.value = modelSel.value;
            };
          } else {
            modelSel.hidden = true;
            modelSel.innerHTML = '';
          }
        }
        if (Array.isArray(res.profiles)) {
          profileList = res.profiles;
          apiBotState.profiles = res.profiles;
        }
        if ($('apibot-form-status')) {
          $('apibot-form-status').textContent = models.length
            ? `已拉取 ${models.length} 个可用模型`
            : (res.warning ? `未能拉取模型：${res.warning}` : '未返回模型列表，可手动输入');
        }
      } catch (error) {
        if ($('apibot-form-status')) $('apibot-form-status').textContent = '拉取模型失败：' + error.message;
      } finally {
        if (fetchBtn.isConnected) {
          fetchBtn.disabled = false;
          fetchBtn.textContent = '↻ 拉取';
        }
      }
    };
  }

  $('apibot-form-save').onclick = async () => {
    const context = $('apibot-form-ctx');
    if (!context.reportValidity()) return;
    const payload = {
      name: $('apibot-form-name').value.trim(),
      apiType: $('apibot-form-type').value,
      baseUrl: $('apibot-form-url').value.trim(),
      model: $('apibot-form-model').value.trim(),
      temperature: Number($('apibot-form-temp').value),
      maxTokens: Number($('apibot-form-max').value),
      contextWindowTokens: Number(context.value) || 32768,
      systemPrompt: $('apibot-form-prompt').value,
      memoryEngine: { enhanced: $('apibot-form-memory-enhanced').checked },
      webSearch: $('apibot-form-web-search')?.checked !== false,
      innerVoiceEnabled: $('apibot-form-inner-voice')?.checked !== false
    };
    const key = $('apibot-form-key').value.trim();
    if (key) {
      payload.apiKey = key;
    } else if (selectedProfileId) {
      if (selectedProfileId.startsWith('bot:')) payload.sourceBotId = selectedProfileId.slice(4);
      else payload.apiProfileId = selectedProfileId;
    }
    const saveButton=$('apibot-form-save');saveButton.disabled=true;
    $('apibot-form-status').textContent = '保存中…';
    try {
      const file=$('apibot-form-avatar').files[0];
      if(file){ const uploaded=await uploadAvatar(file); if(!uploaded)return;payload.avatar=uploaded.url; }
      let data;
      if (bot) data = await api('/api/apibots/' + encodeURIComponent(bot.id), { method: 'PATCH', body: JSON.stringify(payload) });
      else data = await api('/api/apibots', { method: 'POST', body: JSON.stringify(payload) });
      $('apibot-form-dialog').close();
      await loadApiBots();
      if (!bot) { apiBotState.sessionId = ''; apiBotState.tab = 'status'; }
      apiBotState.current = data.bot;
      apiBotState.currentId = data.bot?.id || apiBotState.currentId;
      renderApiBotList();
      renderApiBotPanel();
    } catch (error) { $('apibot-form-status').textContent = window.AgentChatUX?.explain(error,'chat') || error.message; } finally { if(saveButton.isConnected)saveButton.disabled=false; }
  };
}

// 绑定入口：AI 指挥舱「＋ 新建 Bot」统一打开 3 合 1 选择框（API Bot / 本机 CLI Agent / 外部 Agent）
function openAddBotChooser() {
  if (typeof openDialog === 'function' && document.getElementById('add-bot-dialog')) {
    openDialog('add-bot-dialog');
  } else {
    openApiBotCreate();
  }
}
const apiBotCreateBtn = $('apibot-create');
if (apiBotCreateBtn) apiBotCreateBtn.onclick = openAddBotChooser;

// 兼容 app.js 的调用名
async function renderApiBots() {
  await loadApiBots();
  renderApiBotPanel();
}


// ═══ 绑定邮箱（设置里）═══════════════════════════════
async function bindEmailDialog() {
  let info = { email: '', verified: false };
  try { info = await api('/api/account/email'); } catch { /* 未绑定 */ }

  let dlg = document.getElementById('bind-email-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'bind-email-dialog';
    dlg.innerHTML = `
      <form method="dialog" class="dialog-head"><h2>绑定邮箱</h2><button class="icon-btn">×</button></form>
      <div class="dialog-body">
        <p class="muted">绑定后忘记密码可以用邮箱重置。邮箱只用于找回密码，不会公开。</p>
        <p class="muted" id="bind-email-current"></p>
        <div id="bind-email-qq-box" class="hidden" style="margin-top:10px">
          <button type="button" class="full" id="bind-email-use-qq">用我的 QQ 邮箱（<span id="bind-email-qq-num"></span>@qq.com）</button>
          <p class="muted" style="margin:6px 0 0">绑定的 QQ 号是你的，QQ 邮箱也是你的，验证码会发到这个邮箱。</p>
        </div>
        <label class="fixed-url-label">邮箱<input id="bind-email-input" type="email" placeholder="you@example.com" autocomplete="email"></label>
        <button type="button" class="full" id="bind-email-send">发验证码</button>
        <div id="bind-email-code-box" class="hidden">
          <label class="fixed-url-label">验证码<input id="bind-email-code" inputmode="numeric" maxlength="6" placeholder="6 位数字"></label>
          <button type="button" class="primary full" id="bind-email-submit">确认绑定</button>
        </div>
        <p class="muted" id="bind-email-status" style="margin-top:12px"></p>
      </div>`;
    document.body.append(dlg);
  }

  const say = (t) => { const el = dlg.querySelector('#bind-email-status'); if (el) el.textContent = t; };

  // QQ 号是账号绑定的一部分：有 QQ 就直接给一个「用 QQ 邮箱」的按钮
  try {
    const me = await api('/api/me');
    const qq = String(me?.user?.qq || '').trim();
    const box = dlg.querySelector('#bind-email-qq-box');
    if (qq && /^\d{5,12}$/.test(qq)) {
      box.classList.remove('hidden');
      dlg.querySelector('#bind-email-qq-num').textContent = qq;
      dlg.querySelector('#bind-email-use-qq').onclick = () => {
        dlg.querySelector('#bind-email-input').value = qq + '@qq.com';
        say('已填入 QQ 邮箱，点「发验证码」');
      };
    } else {
      box.classList.add('hidden');
    }
  } catch { /* 拿不到 QQ 就让用户自己填 */ }
  dlg.querySelector('#bind-email-current').textContent = info.raw
    ? `当前绑定：${info.email}${info.verified ? '（已验证）' : ''}`
    : '还没有绑定邮箱';
  dlg.querySelector('#bind-email-input').value = info.raw || '';
  dlg.querySelector('#bind-email-code-box').classList.add('hidden');
  say('');
  dlg.showModal();

  dlg.querySelector('#bind-email-send').onclick = async () => {
    const email = dlg.querySelector('#bind-email-input').value.trim();
    if (!email) return say('先填邮箱');
    say('正在发送…');
    try {
      const d = await api('/api/account/email/code', { method: 'POST', body: JSON.stringify({ email }) });
      say(`验证码已发到 ${d.email}，10 分钟内有效`);
      dlg.querySelector('#bind-email-code-box').classList.remove('hidden');
    } catch (e) { say(e.message); }
  };

  dlg.querySelector('#bind-email-submit').onclick = async () => {
    const email = dlg.querySelector('#bind-email-input').value.trim();
    const code = dlg.querySelector('#bind-email-code').value.trim();
    if (!code) return say('填验证码');
    say('正在绑定…');
    try {
      const d = await api('/api/account/email/bind', { method: 'POST', body: JSON.stringify({ email, code }) });
      say(`绑定成功：${d.email}`);
      setTimeout(() => dlg.close(), 1200);
    } catch (e) { say(e.message); }
  };
}
window.bindEmailDialog = bindEmailDialog;


// ── 离线消息补发已关闭 ──────────────────────────────────
window.__refreshOfflineBadge = () => {
  const el = document.getElementById('offline-badge');
  if (!el) return;
  el.textContent = '';
  el.classList.add('hidden');
};
window.__refreshOfflineBadge();


/**
 * 插件面板（2026-11-04）。
 *
 * 群友要求：导入 QQA 时把插件带过来，能单独开关、名字和功能要看得出来。
 *
 * 三类状态：
 *   · native       — 平台有原生实现，开关能真的控制运行（画图、语音）
 *   · archive-only — 源码已存下来，但平台还没适配；显示为「已存档」
 *   · 未开启        — 用户关掉的
 */
function renderPluginPanel(body, bot, data) {
  const plugins = Array.isArray(data.plugins) ? data.plugins : [];
  const caps = Array.isArray(data.capabilities) ? data.capabilities : [];

  if (!plugins.length) {
    body.innerHTML = '<p class="muted">这个 Bot 还没有导入插件。从 QQ Agent 导入 Bot 时，插件会一起带过来。</p>';
    return;
  }

  const native = plugins.filter((p) => p.adapter === 'native');
  const archived = plugins.filter((p) => p.adapter !== 'native');
  const enabledCount = plugins.filter((p) => p.enabled).length;

  const card = (p) => {
    const isNative = p.adapter === 'native';
    const statusClass = p.enabled ? (isNative ? 'on' : 'archived') : 'off';
    const statusText = p.enabled
      ? (isNative ? '运行中' : '已存档')
      : '已关闭';
    const hint = isNative
      ? '这个插件平台已经适配，开关能直接控制它跑不跑。'
      : '源码已保存到 Bot 目录，但平台还没有它的执行适配器 —— 现在只能看不能跑。';
    return `<article class="plugin-row ${statusClass}">
      <div class="plugin-row-head">
        <b>${esc(p.name || p.id)}</b>
        <span class="plugin-ver">${esc(p.version || '')}</span>
        <span class="plugin-status ${statusClass}">${statusText}</span>
      </div>
      <p class="plugin-desc">${esc((p.description || '').slice(0, 220))}</p>
      <p class="plugin-hint">${esc(hint)}</p>
      <div class="plugin-row-actions">
        <label class="plugin-switch">
          <input type="checkbox" data-plugin-toggle="${esc(p.id)}" ${p.enabled ? 'checked' : ''} ${isNative ? '' : 'disabled'}>
          <span>${isNative ? (p.enabled ? '已开启' : '已关闭') : '待适配'}</span>
        </label>
      </div>
    </article>`;
  };

  body.innerHTML = `
    <div class="plugin-summary">
      <p>共导入 <b>${plugins.length}</b> 个插件，其中 <b>${native.length}</b> 个平台已适配、<b>${archived.length}</b> 个只存档。</p>
      <p class="muted">当前开启 <b>${enabledCount}</b> 个。</p>
    </div>

    ${native.length ? `<h4 class="plugin-section-title">已适配 · 可以开关</h4>${native.map(card).join('')}` : ''}
    ${archived.length ? `<h4 class="plugin-section-title">已存档 · 待适配</h4>${archived.map(card).join('')}` : ''}
  `;

  // 绑定开关
  body.querySelectorAll('[data-plugin-toggle]').forEach((input) => {
    input.onchange = async () => {
      const pluginId = input.dataset.pluginToggle;
      const enabled = input.checked;
      input.disabled = true;
      try {
        await api('/api/apibots/' + encodeURIComponent(bot.id) + '/plugins/' + encodeURIComponent(pluginId), {
          method: 'PATCH',
          body: JSON.stringify({ enabled }),
        });
        // 重新渲染
        renderApiBotCapabilities(body, bot, 'plugins');
      } catch (error) {
        input.checked = !enabled;
        input.disabled = false;
        alert('切换失败：' + error.message);
      }
    };
  });
}


/**
 * 群组设置页（2026-11-04）
 *
 * 群友要求：
 *   · 给 Bot 加群聊白名单，指定能在哪些群说话
 *   · 每个群能单独设说话频率，不设就用统一频率
 *   · 因为 QQA 那边也会限频，这里要能压过它
 */
const BOT_PACE_OPTIONS = [
  { id: 'silent', label: '不说话', hint: '完全不在这个群发言' },
  { id: 'quiet', label: '安静', hint: '很少说话，可能十分钟才一句' },
  { id: 'normal', label: '正常', hint: '跟着群里节奏走' },
  { id: 'active', label: '活跃', hint: '比较爱接话' },
  { id: 'chatty', label: '话痨', hint: '几乎每条都想说' },
];

/**
 * 命令模式开关卡片（2026-11-04）。
 * 放在「群组」页顶部 —— 和"她在哪些群说话"属于同一类"她能在哪做事"的设置。
 */
function commandModeCard(bot) {
  const supported = bot.commandModeSupported !== false;
  const on = bot.commandMode === true && supported;
  if (!supported) {
    return `<div class="command-mode-card disabled">
      <div class="cmc-head"><b>命令模式</b><span class="cmc-badge off">仅本机可用</span></div>
      <p class="cmc-desc">这个 Bot 跑在服务器上，没法操作你的电脑。只有从 QQ Agent 导入的本机 Bot 才能开这个。</p>
    </div>`;
  }
  return `<div class="command-mode-card ${on ? 'on' : ''}">
    <div class="cmc-head">
      <b>命令模式</b>
      <span class="cmc-badge ${on ? 'on' : 'off'}">${on ? '已开启' : '已关闭'}</span>
    </div>
    <p class="cmc-desc">开启后，你可以直接跟她说要做什么，她会真的在你电脑上操作 —— 打开文件、整理目录、查东西、跑程序。</p>
    <p class="cmc-warn">简单的小事她会直接做，做完告诉你一声；删数据、改系统、装软件这类有风险的，她会先问你要不要做。</p>
    <label class="plugin-switch cmc-switch">
      <input type="checkbox" id="command-mode-toggle" ${on ? 'checked' : ''}>
      <span>${on ? '已开启' : '开启命令模式'}</span>
    </label>
  </div>`;
}

async function renderApiBotGroups(body, bot) {
  body.innerHTML = '<p class="muted">正在读取群列表…</p>';

  let groups = [];
  try {
    const data = await api('/api/social');
    groups = data.groups || data.social?.groups || [];
  } catch { groups = []; }

  if (!body.isConnected) return;

  const allowed = new Set(Array.isArray(bot.allowedGroups) ? bot.allowedGroups : []);
  const paces = bot.groupPace && typeof bot.groupPace === 'object' ? { ...bot.groupPace } : {};
  const categoryPaces = bot.categoryPace && typeof bot.categoryPace === 'object' ? { ...bot.categoryPace } : {};
  const defaultPace = String(bot.defaultPace || 'normal');

  // 已加入的群
  const joined = groups.filter((g) => g && g.id);

  if (!joined.length) {
    // Response rules can be configured before joining a group.
  }

  const paceSelect = (id, value, disabled = false) => `
    <select class="pace-select" data-pace-for="${esc(id)}" ${disabled ? 'disabled' : ''}>
      ${BOT_PACE_OPTIONS.map((p) => `<option value="${p.id}" ${value === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}
    </select>`;

  body.innerHTML = `
    ${commandModeCard(bot)}

    <section class="bot-groups-default">
      <label>回复方式 <select id="bot-response-mode">
        <option value="addressed" ${(bot.groupResponse?.mode||'addressed')==='addressed'?'selected':''}>被叫到才回复</option>
        <option value="active" ${bot.groupResponse?.mode==='active'?'selected':''}>主动参与</option>
        <option value="silent" ${bot.groupResponse?.mode==='silent'?'selected':''}>保持安静</option>
      </select></label>
      <label><input type="checkbox" id="bot-response-mention" ${bot.groupResponse?.mention!==false?'checked':''}> 单独 @</label>
      <label><input type="checkbox" id="bot-response-quote" ${bot.groupResponse?.quote!==false?'checked':''}> 引用回复</label>
      <label><input type="checkbox" id="bot-response-name" ${bot.groupResponse?.name!==false?'checked':''}> 叫名字</label>
      <p class="muted">默认被叫到才回复。@全体不触发回复，Bot 之间不会自动互相接话。主动参与时使用下面的频率设置。</p>
    </section>
    <div class="bot-groups-intro">
      <p>选哪些群允许这个 Bot 说话。不选任何群 = 所有群都能说。</p>
      <p class="muted">每个群还能单独设说话频率；不单独设就用下面的统一频率。</p>
    </div>

    <div class="bot-groups-default">
      <label><b>统一说话频率</b></label>
      ${paceSelect('__default__', defaultPace)}
      <p class="muted">没有单独设置的群，都用这一档。</p>
    </div>

    <h4 class="bot-groups-title">群列表（${joined.length} 个）</h4>
    <div class="bot-groups-list">
      ${joined.map((g) => {
        const on = allowed.size === 0 || allowed.has(g.id);
        const pace = paces[g.id] || '';
        const cats = Array.isArray(g.categories) ? g.categories.filter((c) => c && c.id) : [];
        return `<article class="bot-group-row ${on ? '' : 'off'}">
          <label class="bot-group-check">
            <input type="checkbox" data-group-on="${esc(g.id)}" ${on ? 'checked' : ''}>
            <span class="bot-group-name">${esc(g.remark || g.name || g.id)}</span>
          </label>
          <div class="bot-group-pace">
            <span class="muted">频率</span>
            <select class="pace-select" data-group-pace="${esc(g.id)}">
              <option value="" ${pace === '' ? 'selected' : ''}>跟随统一</option>
              ${BOT_PACE_OPTIONS.map((p) => `<option value="${p.id}" ${pace === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}
            </select>
          </div>
          ${cats.length > 1 ? `<div class="bot-category-paces" style="grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px 14px;padding:6px 0 2px 26px">
            <span class="muted" style="flex:0 0 100%;font-size:12px">分区响应度（只对这个群的分区单独生效；不设就跟随本群）</span>
            ${cats.map((c) => {
              const key = g.id + ':' + c.id;
              const value = categoryPaces[key] || '';
              return `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px">
                <span>#${esc(c.name || c.id)}</span>
                <select class="pace-select" data-category-pace="${esc(key)}">
                  <option value="" ${value === '' ? 'selected' : ''}>跟随本群</option>
                  ${BOT_PACE_OPTIONS.map((p) => `<option value="${p.id}" ${value === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}
                </select>
              </label>`;
            }).join('')}
          </div>` : ''}
        </article>`;
      }).join('')}
    </div>

    <div class="bot-groups-actions">
      <button type="button" class="primary" id="bot-groups-save">保存</button>
      <span class="muted" id="bot-groups-status"></span>
    </div>
  `;

  const say = (t) => { const el = body.querySelector('#bot-groups-status'); if (el) el.textContent = t; };

  body.querySelector('#bot-groups-save').onclick = async () => {
    const button = body.querySelector('#bot-groups-save');
    button.disabled = true;
    say('保存中…');
    try {
      // 收集白名单
      const checked = [...body.querySelectorAll('[data-group-on]')].filter((x) => x.checked).map((x) => x.dataset.groupOn);
      // 全选 = 空数组（不限）
      const allowedGroups = !joined.length ? (bot.allowedGroups || []) : checked.length === joined.length ? [] : checked.length ? checked : ['__none__'];

      // 收集每群频率
      const groupPace = {};
      for (const select of body.querySelectorAll('[data-group-pace]')) {
        const gid = select.dataset.groupPace;
        const value = select.value;
        if (gid && value) groupPace[gid] = value;
      }
      // 收集分区响应度（key = groupId:categoryId）
      const categoryPace = {};
      for (const select of body.querySelectorAll('[data-category-pace]')) {
        const key = select.dataset.categoryPace;
        const value = select.value;
        if (key && value) categoryPace[key] = value;
      }
      const nextDefault = body.querySelector('[data-pace-for="__default__"]').value || 'normal';

      const data = await api('/api/apibots/' + encodeURIComponent(bot.id), {
        method: 'PATCH',
        body: JSON.stringify({ allowedGroups, groupPace, categoryPace, defaultPace: nextDefault, groupResponse:{mode:body.querySelector('#bot-response-mode').value,mention:body.querySelector('#bot-response-mention').checked,quote:body.querySelector('#bot-response-quote').checked,name:body.querySelector('#bot-response-name').checked} }),
      });
      Object.assign(bot, data.bot || {});
      say('已保存');
      // 重新渲染，反映最新状态
      setTimeout(() => renderApiBotGroups(body, bot), 400);
    } catch (error) {
      say('保存失败：' + error.message);
    } finally {
      button.disabled = false;
    }
  };

  // 命令模式开关
  const cmdToggle = body.querySelector('#command-mode-toggle');
  if (cmdToggle) {
    cmdToggle.onchange = async () => {
      const enabled = cmdToggle.checked;
      cmdToggle.disabled = true;
      try {
        const data = await api('/api/apibots/' + encodeURIComponent(bot.id), {
          method: 'PATCH',
          body: JSON.stringify({ commandMode: enabled }),
        });
        Object.assign(bot, data.bot || {});
        renderApiBotGroups(body, bot);
      } catch (error) {
        cmdToggle.checked = !enabled;
        cmdToggle.disabled = false;
        alert('切换失败：' + error.message);
      }
    };
  }

  // 勾选状态变化：即时变灰
  body.querySelectorAll('[data-group-on]').forEach((input) => {
    input.onchange = () => {
      const row = input.closest('.bot-group-row');
      if (row) row.classList.toggle('off', !input.checked);
    };
  });
}

async function renderApiBotFriends(body, bot) {
  body.innerHTML = '<p class="muted">正在读取好友列表…</p>';

  let mine = [];
  let loadError = '';
  try {
    const list = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/contacts');
    mine = Array.isArray(list?.contacts) ? list.contacts : [];
  } catch (e) {
    loadError = e?.message || '读取失败';
  }

  if (!body.isConnected) return;

  if (loadError) {
    body.innerHTML = `<section class="bot-friends"><p class="muted">读取好友列表失败：${esc(loadError)}</p></section>`;
    return;
  }

  if (!mine.length) {
    body.innerHTML = `
      <section class="bot-friends">
        <p>还没有人加这个 Bot 为好友。</p>
        <p class="muted">别人在「好友」里搜索这个 Bot 并发送申请，你同意后会出现在这里。</p>
      </section>`;
    return;
  }

  const rows = mine.map((c) => `
    <div class="bot-friend-row" data-contact="${esc(c.id)}">
      <span class="bot-friend-avatar">${avatarImg(c.avatar, c.name || '?')}</span>
      <span class="bot-friend-main">
        <b>${esc(c.name || c.id)}</b>
        <small>${esc(c.publicId || c.id)}${c.at ? ' · ' + new Date(c.at).toLocaleDateString('zh-CN') : ''}</small>
      </span>
      <button type="button" class="danger-text" data-remove-friend="${esc(c.id)}">删除</button>
    </div>`).join('');

  body.innerHTML = `
    <section class="bot-friends">
      <div class="bot-friends-head">
        <b>${mine.length} 个好友</b>
        <span class="muted">删除后对方不能再直接跟这个 Bot 聊天</span>
      </div>
      <div class="bot-friends-list">${rows}</div>
    </section>`;

  body.querySelectorAll('[data-remove-friend]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.removeFriend;
      const yes = await confirmAction({
        title: '删除好友',
        message: '确定删除这个好友吗？对方将无法再直接跟这个 Bot 聊天。',
        okText: '删除',
      });
      if (!yes) return;
      try {
        await api('/api/apibots/' + encodeURIComponent(bot.id) + '/contacts/remove', {
          method: 'POST',
          body: JSON.stringify({ userId: id }),
        });
        renderApiBotFriends(body, bot);
      } catch (e) {
        show('status', '删除失败：' + e.message);
      }
    };
  });
}

function loadApiHistoryImages(bubble, bot, files) {
  const body = bubble?.closest('.message')?.querySelector('.message-body');
  if (!body) return;
  for (const file of files || []) {
    const img = document.createElement('img');
    img.alt = '已保存的图片';
    img.loading = 'lazy';
    img.style.cssText = 'max-width:100%;border-radius:10px;margin-top:8px;cursor:zoom-in;display:block';
    body.append(img);
    const mediaUrl = '/api/apibots/' + encodeURIComponent(bot.id) + '/capability-media/' + encodeURIComponent(file);
    fetch(mediaUrl, { headers: auth() })
      .then(response => response.ok ? response.blob() : Promise.reject(new Error('HTTP ' + response.status)))
      .then(blob => { img.src = URL.createObjectURL(blob); img.onclick = () => window.open(img.src, '_blank'); })
      .catch(error => { console.warn('[apibot-history-image] media load failed:', error.message); img.remove(); });
  }
}

function attachDpoFeedbackButtons(container, bot, { sessionId = '', userText = '', assistantText = '', history = [] } = {}) {
  if (!container || !bot?.id || !String(assistantText || '').trim()) return;
  if (container.querySelector('.apibot-dpo-bar')) return;
  const bar = document.createElement('span');
  bar.className = 'apibot-dpo-bar';
  bar.style.cssText = 'display:inline-flex;gap:4px;margin-left:6px;vertical-align:middle;';
  const btnCss = 'font-size:11px;line-height:1.2;padding:2px 7px;border-radius:10px;border:1px solid rgba(128,128,128,.25);background:transparent;color:inherit;opacity:.68;cursor:pointer;';

  const goodBtn = document.createElement('button');
  goodBtn.type = 'button';
  goodBtn.textContent = '👍 灵';
  goodBtn.title = '标记为优质回复（V3 正样本）';
  goodBtn.style.cssText = btnCss;

  const badBtn = document.createElement('button');
  badBtn.type = 'button';
  badBtn.textContent = '👎 怪';
  badBtn.title = '标记为待改进回复（V3 负样本）';
  badBtn.style.cssText = btnCss;

  const submit = async (rating, reason = '', preferredText = '') => {
    goodBtn.disabled = true;
    badBtn.disabled = true;
    try {
      const res = await api('/api/apibots/' + encodeURIComponent(bot.id) + '/dpo/feedback', {
        method: 'POST',
        body: JSON.stringify({ sessionId, rating, reason, preferredText, userText, assistantText, history }),
      });
      if (rating === 'good') {
        goodBtn.textContent = '👍 已记正样本';
        goodBtn.style.opacity = '1';
        badBtn.style.display = 'none';
        const pairTip = res?.record?.paired ? '（已自动与上一条负样本配对）' : '';
        show?.('status', `已记为 V3 正样本${pairTip}`);
      } else {
        badBtn.textContent = '👎 已记负样本';
        badBtn.style.opacity = '1';
        goodBtn.style.display = 'none';
        const pairTip = res?.record?.paired ? '（已直接形成配对样本）' : '（下次重新满意回复点👍灵可自动配对）';
        show?.('status', `已记为 V3 负样本${pairTip}`);
      }
    } catch (e) {
      goodBtn.disabled = false;
      badBtn.disabled = false;
      show?.('status', '记录反馈失败：' + (e?.message || '未知错误'));
    }
  };

  goodBtn.onclick = () => submit('good');
  badBtn.onclick = async () => {
    const raw = await askText({
      title: '标记待改进回复（V3 DPO 负样本）',
      label: '哪里怪？（可留空，如：太说教 / 没味道 / 降智）',
      placeholder: '直接点确定留空，或写：原因 | 希望这样回',
      maxlength: 200,
    });
    if (raw === null) return;
    let reason = String(raw || '').trim();
    let preferredText = '';
    const pipeIdx = reason.indexOf('|');
    if (pipeIdx >= 0) {
      preferredText = reason.slice(pipeIdx + 1).trim();
      reason = reason.slice(0, pipeIdx).trim();
    }
    await submit('bad', reason, preferredText);
  };

  bar.append(goodBtn, badBtn);
  container.append(bar);
}

// Proactive sister reachout inbox poller (60s interval + Android background polling, idempotent ack).
if (!window.__apiBotProactivePollerInstalled) {
  window.__apiBotProactivePollerInstalled = true;
  const deliveredProactiveIds = (window.__deliveredProactiveIds ||= new Set());
  const renderProactiveItem = (item) => {
    if (!item?.id || deliveredProactiveIds.has(item.id)) return false;
    deliveredProactiveIds.add(item.id);
    if (deliveredProactiveIds.size > 300) {
      const oldest = deliveredProactiveIds.values().next().value;
      if (oldest) deliveredProactiveIds.delete(oldest);
    }
    const sameSession = !item.sessionId || typeof apiBotState === 'undefined' || !apiBotState.sessionId || apiBotState.sessionId === item.sessionId;
    const activeLog = typeof apiBotState !== 'undefined' && apiBotState.currentId === item.botId && sameSession ? $('apibot-chat-log') : null;
    const bridgeVisible = !window.AgentChatBridge || Boolean(window.AgentChatBridge.isVisible?.());
    const foregroundActive = Boolean(activeLog && activeLog.isConnected && document.visibilityState === 'visible' && bridgeVisible);
    if (activeLog && activeLog.isConnected && typeof appendApiChatBubble === 'function') {
      appendApiChatBubble('assistant', item.text, [], Number(item.at || item.createdAt || item.ts) || Date.now());
    }
    if (!foregroundActive) {
      try {
        window.AgentChatNotify?.({
          eventId: `apibot:${item.id}`,
          title: item.botName || '妹妹',
          body: String(item.text || '给你发了一条主动消息').slice(0, 90),
          targetKey: item.botId ? `apibot:${item.botId}` : 'apibot',
          category: 'apibot',
        });
      } catch {}
      if (typeof show === 'function') {
        show('status', `${item.botName || '妹妹'}：${String(item.text || '').slice(0, 36)}`);
        window.playNotifySound?.();
      }
    }
    return true;
  };
  try {
    window.addEventListener('agent-chat-apibot-proactive', (ev) => {
      const item = ev?.detail;
      if (!item?.id) return;
      renderProactiveItem(item);
      if (typeof api === 'function') {
        api('/api/apibots/proactive/ack', { method: 'POST', body: JSON.stringify({ ids: [item.id] }) }).catch(() => {});
      }
    });
  } catch {}
  const pollProactiveInbox = async () => {
    try {
      const canBackgroundPoll = Boolean(window.AgentChatBridge);
      if (document.visibilityState !== 'visible' && !canBackgroundPoll) return;
      const tk = typeof state !== 'undefined'
        ? state.token
        : (localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '');
      if (!tk || typeof api !== 'function') return;
      const res = await api('/api/apibots/proactive/inbox');
      const items = Array.isArray(res?.items) ? res.items : [];
      if (!items.length) return;
      const ackIds = [];
      for (const item of items) {
        if (!item?.id || deliveredProactiveIds.has(item.id)) continue;
        renderProactiveItem(item);
        ackIds.push(item.id);
      }
      if (ackIds.length) {
        await api('/api/apibots/proactive/ack', { method: 'POST', body: JSON.stringify({ ids: ackIds }) });
      }
    } catch { /* silent background poll */ }
  };
  setInterval(pollProactiveInbox, 60000);
  setTimeout(pollProactiveInbox, 4500);
}

// 外部 Agent 独立管理，不把接入凭据放入联系人状态或本地存储。
function openExternalAgents() {
  const owner = state.token;
  const dialog = document.createElement('dialog');
  dialog.id = 'external-agents';
  dialog.setAttribute('aria-labelledby','external-title');
  dialog.innerHTML = `<div class="dialog-head"><h2 id="external-title">外部 Agent</h2>
    <button type="button" class="icon-btn" aria-label="关闭">×</button></div>
    <div class="dialog-body">
      <div><button type="button" class="primary" id="external-add" disabled>＋ 新增</button>
      <button type="button" id="external-refresh">刷新状态</button></div>
      <p class="muted" role="status">正在读取…</p>
      <div id="external-list" class="agent-list"></div>
    </div>`;
  document.body.append(dialog);
  const list = dialog.querySelector('#external-list');
  const status = dialog.querySelector('[role=status]');
  const add = dialog.querySelector('#external-add');
  const refresh = dialog.querySelector('#external-refresh');
  const active = () => dialog.open && owner === state.token;
  let sequence = 0, busy = false;
  function showAddress(address) {
    const once = document.createElement('dialog');
    once.setAttribute('aria-label','连接地址');
    once.innerHTML = `<div class="dialog-body"><strong>连接地址仅显示一次</strong>
      <p>请复制到外部 Agent 的连接设置。关闭后无法再次查看，请勿分享。</p>
      <textarea rows="5" readonly aria-label="连接地址"></textarea>
      <button type="button" class="primary">复制地址</button> <button type="button">完成</button></div>`;
    document.body.append(once);
    const field = once.querySelector('textarea');
    field.value = address;
    const [copy,done] = once.querySelectorAll('button');
    copy.onclick = async () => { copy.textContent = await copyText(field.value) ? '已复制' : '请手动复制'; };
    done.onclick = () => once.close();
    once.onclose = () => { field.value = ''; once.remove(); };
    once.showModal();
  }
  async function change(agent, remove = false) {
    if (busy || !active()) return;
    busy = true;
    ++sequence;
    try {
      let name;
      if (remove) {
        if (!await confirmAction({title:'删除外部 Agent',message:'确定删除「'+agent.name+'」？连接地址将失效，在线连接会断开。',okText:'删除'})) return;
      } else {
        name = await askText({title:agent?'编辑外部 Agent':'新增外部 Agent',label:'名称',value:agent?.name||'',maxlength:40,okText:agent?'保存':'创建'});
        if (name == null) return;
        name = name.trim();
        if (!name) { status.textContent='名称不能为空';return; }
      }
      if (!active()) return;
      const path = '/api/agents'+(agent?'/'+encodeURIComponent(agent.id):'')+'?external=1';
      const result = await api(path,{method:remove?'DELETE':agent?'PATCH':'POST',body:remove?undefined:JSON.stringify({name})});
      if (!active()) return;
      if (!result.ok) throw Error('操作未生效，请刷新后重试');
      if (!agent) showAddress(result.platformWs);
      loadSocial().catch(()=>{});
      await reload();
    } catch (error) { status.textContent=error.message; }
    finally { busy=false; }
  }
  async function reload() {
    const seq = ++sequence;
    try {
      const data = await api('/api/agents?external=1');
      if (!active() || seq!==sequence) return;
      if (data.external !== true) throw Error('服务端尚未支持外部 Agent 分类');
      const opened = new Set([...list.querySelectorAll('details[open]')].map(d=>d.dataset.id));
      list.replaceChildren();
      for (const agent of data.agents) {
        const row=document.createElement('details');
        row.dataset.id=agent.id;
        row.open=opened.has(agent.id);
        row.innerHTML='<summary></summary><p class="muted"></p><button type="button">编辑</button> <button class="danger" type="button">删除</button>';
        row.querySelector('summary').textContent=(agent.name||agent.id)+' · '+(agent.online?'在线':'离线');
        row.querySelector('p').textContent='ID '+agent.id+' · 最近连接 '+(agent.lastSeenAt?new Date(agent.lastSeenAt).toLocaleString():'暂无记录');
        const [edit,del]=row.querySelectorAll('button');
        edit.onclick=()=>change(agent);
        del.onclick=()=>change(agent,true);
        list.append(row);
      }
      add.disabled=false;
      status.textContent=data.agents.length?'共 '+data.agents.length+' 个，展开查看详情':'还没有外部 Agent';
    } catch (error) {
      if (active() && seq===sequence) { list.replaceChildren();add.disabled=true;status.textContent=error.message; }
    }
  }
  dialog.querySelector('.icon-btn').onclick=()=>dialog.close();
  add.onclick=()=>change(null);
  refresh.onclick=()=>{if(!busy)reload();};
  dialog.onclose=()=>dialog.remove();
  dialog.showModal();
  dialog.refreshStatus=()=>{if(active()&&!busy)reload();};
  reload();
}
$('external-agents-open').onclick=openExternalAgents;
