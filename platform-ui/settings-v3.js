/* settings-v3.js —— #8（2026-12-07）「设置」独立大界面 + #9 魔改编辑器 / 安全开关
 * 1) 原 <dialog id="settings-panel"> 不再是小模态框：挪进 ui-airy 壳层的 #workspace-settings，非模态打开，
 *    左栏分组导航 + 右栏分区卡片。原有页（外观 / 聊天 / 连接 / 账号）的 DOM 与 app.js 事件原样保留。
 * 2) 新增五页：AI 引擎与本机模式、隐私与陌生人防护、群聊与协作权限、自由魔改与实验开关、存储清理与诊断导出。
 *    每个开关都有真实落点：服务端（/api/safety/prefs、/api/safety/freeze、/api/mods）或本机偏好 AgentChatPrefs。
 * 外来文本一律 textContent；魔改配置先过服务端严格校验（src/platform-mods.js）再生效。
 */
(function () {
  'use strict';
  // ---------- 本机偏好（真实被各模块读取） ----------
  const PREF_KEY = 'agent-chat-v3-prefs';
  const PREF_DEFAULTS = {
    groupPillCollapse: true,   // ui-airy：群聊里选群栏折叠成左上角胶囊
    moodAutoRefresh: true,     // mood-panel：心情 HUD 每 15 秒刷新
    memoryAutoDetail: true,    // memory-hub：点星自动展开详情抽屉
    reduceMotion: false,       // 全局：减少动效（html.airy-reduce-motion）
    compactDensity: false,     // 全局：紧凑行距（html.airy-compact-density）
    collabGuideLarge: true,    // collab-studio：说明书大字号
  };
  const readPrefs = () => { try { return { ...PREF_DEFAULTS, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') }; } catch { return { ...PREF_DEFAULTS }; } };
  const Prefs = {
    get(key) { return readPrefs()[key]; },
    set(key, value) {
      const next = { ...readPrefs(), [key]: value };
      try { localStorage.setItem(PREF_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      applyGlobalPrefs();
      window.dispatchEvent(new CustomEvent('agentchat-prefs-changed', { detail: { key, value } }));
    },
    all: readPrefs,
  };
  window.AgentChatPrefs = Prefs;
  function applyGlobalPrefs() {
    const p = readPrefs();
    document.documentElement.classList.toggle('airy-reduce-motion', Boolean(p.reduceMotion));
    document.documentElement.classList.toggle('airy-compact-density', Boolean(p.compactDensity));
  }
  applyGlobalPrefs();

  // ---------- 小工具 ----------
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const token = () => localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
  async function call(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}`, ...(opts.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  const appState = () => (typeof state !== 'undefined' ? state : null);
  function group(title, desc) {
    const g = el('div', 'setting-group v3-set-group');
    g.append(el('h4', '', title));
    if (desc) g.append(el('p', 'muted', desc));
    return g;
  }
  function switchRow(title, small, checked, onChange, { disabled = false } = {}) {
    const row = el('label', 'notify-row v3-switch-row');
    const copy = el('span');
    copy.append(el('b', '', title), el('small', '', small));
    const box = el('input');
    box.type = 'checkbox';
    box.checked = Boolean(checked);
    box.disabled = disabled;
    box.onchange = () => onChange?.(box.checked, box);
    row.append(copy, box);
    return row;
  }
  function selectRow(title, small, options, value, onChange) {
    const row = el('label', 'notify-row v3-select-row');
    const copy = el('span');
    copy.append(el('b', '', title), el('small', '', small));
    const sel = el('select', 'v3-select');
    for (const [v, label] of options) sel.append(new Option(label, v));
    sel.value = value;
    sel.onchange = () => onChange?.(sel.value, sel);
    row.append(copy, sel);
    return row;
  }
  const hint = (text = '') => { const p = el('p', 'hint v3-hint', text); p.setAttribute('role', 'status'); return p; };

  // ---------- 新页面 ----------
  function pageEngine(page) {
    const g1 = group('本机模式', '人设、记忆、对话都在你自己的电脑上（本机 3322 服务），不经过官网服务器。');
    const status = el('p', 'v3-kv');
    let binding = null;
    try { binding = JSON.parse(localStorage.getItem('agent-chat-local-bots-v1') || 'null'); } catch { binding = null; }
    status.textContent = binding?.token ? (binding.enabled !== false ? '当前：本机 Bot（已配对）' : '当前：官网 Bot（已配对，可随时切回本机）') : '当前：官网 Bot（这台设备还没配对本机 Bot）';
    const open = el('button', 'v3-btn', '打开 AI 接入管理器');
    open.type = 'button';
    open.onclick = () => { document.querySelector('#app-rail .v6-rail-btn[data-key="apibots"]')?.click() || document.querySelector('.list-tab[data-view="apibots"]')?.click(); setTimeout(() => document.getElementById('apibot-connect-toggle')?.click(), 500); };
    g1.append(status, open);
    const g2 = group('工作区行为');
    g2.append(
      switchRow('心情 HUD 自动刷新', '打开「心情」时每 15 秒读一次本机心情（只读）', Prefs.get('moodAutoRefresh'), (v) => Prefs.set('moodAutoRefresh', v)),
      switchRow('记忆星图点星自动展开详情', '选中一颗星时右侧详情抽屉自动打开', Prefs.get('memoryAutoDetail'), (v) => Prefs.set('memoryAutoDetail', v)),
    );
    const g3 = group('用量统计口径', '用量页默认只算「我的工作流」：你自己的工作室、由你发起的调用。好友在你工作室里跑的、你在好友工作室里用的，单独在「好友工作室」里看。');
    const go = el('button', 'v3-btn', '打开用量');
    go.type = 'button';
    go.onclick = () => document.querySelector('#app-rail .v6-rail-btn[data-key="usage"]')?.click();
    g3.append(go);
    page.append(g1, g2, g3);
  }
  async function pagePrivacy(page) {
    const g1 = group('陌生人防护', '这些规则在服务端执行，改了立刻对你的账号和你的 Bot 生效。');
    const note = hint();
    let prefs = null;
    try { prefs = (await call('/api/safety/prefs')).prefs; } catch (e) { note.textContent = `读取失败：${e.message}`; }
    const save = async (patch) => {
      try { prefs = (await call('/api/safety/prefs', { method: 'PUT', body: JSON.stringify({ ...prefs, ...patch }) })).prefs; note.textContent = '已保存'; }
      catch (e) { note.textContent = `保存失败：${e.message}`; }
    };
    if (prefs) {
      g1.append(
        switchRow('陌生人私聊', '平台规则：只有互相加了好友才能私聊（不可放开）', true, null, { disabled: true }),
        switchRow('被拉进群需要我确认', '别人把你拉进群时先提醒你，确认后才进', prefs.groupInviteConfirm, (v) => save({ groupInviteConfirm: v })),
        selectRow('我的 Bot 在有陌生人的群里', '群里有不是你好友的人时，Bot 怎么说话', [['mention', '只有被 @ 才回（推荐）'], ['silent', '完全不说话'], ['normal', '照常']], prefs.botsInStrangerGroups, (v) => save({ botsInStrangerGroups: v })),
        selectRow('进入别人魔改过的空间', '别人自定义了群外观时，你默认怎么看', [['safe', '安全预览：只套颜色，可一键切回'], ['standard', '标准视图：不套任何自定义'], ['full', '完整外观：颜色 + 布局 + 挂件']], prefs.othersModsView, (v) => { save({ othersModsView: v }); window.AgentChatMods?.refresh?.(); }),
        switchRow('Bot 不能 @全体成员', '任何 Bot（包括你自己的）在群里 @全体 都会被去掉（不可关闭）', true, null, { disabled: true }),
      );
    }
    g1.append(note);
    const g2 = group('举报与拉黑', '遇到骚扰、刷屏、套取隐私的人或 Bot：在聊天里右键对方可以屏蔽；也可以在这里直接举报，管理员会看到。');
    const form = el('div', 'v3-inline-form');
    const target = el('input', 'v3-input');
    target.placeholder = '对方的数字 ID / Bot ID';
    const reason = el('input', 'v3-input');
    reason.placeholder = '发生了什么（选填）';
    const send = el('button', 'v3-btn', '提交举报');
    send.type = 'button';
    const rn = hint();
    send.onclick = async () => {
      if (!target.value.trim()) { rn.textContent = '先填对方的 ID'; return; }
      try { await call('/api/safety/report', { method: 'POST', body: JSON.stringify({ kind: 'user-or-bot', targetId: target.value.trim(), reason: reason.value.trim(), groupId: appState()?.target?.kind === 'group' ? appState().target.id : '' }) }); rn.textContent = '已提交，谢谢你'; target.value = reason.value = ''; }
      catch (e) { rn.textContent = `提交失败：${e.message}`; }
    };
    form.append(target, reason, send);
    g2.append(form, rn);
    page.append(g1, g2);
  }
  async function pagePerms(page) {
    const s = appState();
    const me = s?.myId || '';
    const mine = (s?.groups || []).filter((g) => g.isOwner || g.isAdmin || g.ownerId === me);
    const g1 = group('我管理的群', '群主和管理员可以冻结群里的 Bot（冻结后它在本群静默），也能看本群的安全拦截记录。官方群由平台管理。');
    if (!mine.length) g1.append(el('p', 'muted', '你还没有当群主或管理员的群。'));
    for (const grp of mine.slice(0, 20)) {
      const box = el('div', 'v3-perm-group');
      const head = el('div', 'v3-perm-head');
      head.append(el('b', '', grp.name || grp.id), el('small', '', grp.isOwner || grp.ownerId === me ? '群主' : '管理员'));
      box.append(head);
      const bots = (grp.agents || []).map((b) => (typeof b === 'string' ? { id: b } : b)).filter((b) => b && b.id);
      if (!bots.length) box.append(el('p', 'muted', '群里没有 Bot'));
      for (const b of bots.slice(0, 12)) {
        const row = el('div', 'v3-perm-row');
        row.append(el('span', '', b.name || b.id));
        const frz = el('button', 'v3-btn', '冻结');
        frz.type = 'button';
        const unf = el('button', 'v3-btn', '解冻');
        unf.type = 'button';
        const msg = el('small', 'muted');
        const act = async (method) => { try { await call('/api/safety/freeze', { method, body: JSON.stringify({ groupId: grp.id, botId: b.id }) }); msg.textContent = method === 'POST' ? '已冻结' : '已解冻'; } catch (e) { msg.textContent = e.message; } };
        frz.onclick = () => act('POST');
        unf.onclick = () => act('DELETE');
        row.append(frz, unf, msg);
        box.append(row);
      }
      g1.append(box);
    }
    const g2 = group('安全拦截记录', '只记原因、长度和时间，不保存消息原文。');
    const list = el('ol', 'v3-audit');
    const load = el('button', 'v3-btn', '读取最近 50 条');
    load.type = 'button';
    load.onclick = async () => {
      list.textContent = '';
      try {
        const d = await call('/api/safety/audit?limit=50');
        if (!d.events.length) list.append(el('li', 'muted', '暂无拦截'));
        const R = { rate: '真人刷屏限流', 'rate-bot': 'Bot 发言过快', 'rate-room': '群内 Bot 总量限流', abuse: '人身攻击', 'privacy-probe': '套取隐私', repeat: '重复刷屏', frozen: '已冻结 Bot', 'bot-at-all-stripped': '去掉 Bot 的 @全体', 'secret-redacted': '密钥打码' };
        for (const ev of d.events) list.append(el('li', '', `${new Date(ev.at).toLocaleString('zh-CN')} · ${R[ev.reason] || ev.reason || ev.kind} · ${ev.kind === 'bot' ? `Bot ${ev.botId}` : ev.userId || ''}`));
      } catch (e) { list.append(el('li', 'muted', e.message)); }
    };
    g2.append(load, list);
    const g3 = group('协作室权限', '好友副指挥在你工作室里跑的工作流，用量单独记在「好友工作室」；副指挥的执行权限在协作室「成员与权限」里逐个设置。');
    page.append(g1, g2, g3);
  }
  async function pageMods(page) {
    const g1 = group('自由魔改', '只能改你自己建的群、自己的 Bot 和鱼 Bot。魔改是声明式配置：白名单颜色变量、布局、受控挂件、人设与互动模式；不支持任何脚本或 HTML。');
    const pick = el('select', 'v3-select v3-mod-pick');
    pick.append(new Option('选一个你自己的空间…', ''));
    const s = appState();
    for (const g of (s?.groups || []).filter((x) => x.isOwner || x.ownerId === s?.myId)) pick.append(new Option(`群 · ${g.name || g.id}`, `group:${g.id}`));
    try {
      const d = await call('/api/apibots');
      for (const b of d.bots || []) { pick.append(new Option(`AI Bot · ${b.name}`, `apibot:${b.id}`)); pick.append(new Option(`鱼 Bot · ${b.name}`, `fishbot:${b.id}`)); }
    } catch { /* 没有 Bot */ }
    const form = el('div', 'v3-mod-form');
    form.hidden = true;
    const note = hint();
    g1.append(pick, form, note);
    const colorKeys = [['--mod-accent', '强调色'], ['--mod-bg', '背景'], ['--mod-surface', '卡片'], ['--mod-ink', '文字'], ['--mod-bubble-in', '对方气泡'], ['--mod-bubble-out', '我的气泡']];
    let current = null;
    pick.onchange = async () => {
      form.textContent = '';
      note.textContent = '';
      form.hidden = !pick.value;
      if (!pick.value) return;
      const [kind, id] = pick.value.split(':');
      let cfg = {};
      try { cfg = (await call(`/api/mods/${kind}/${encodeURIComponent(id)}`)).config || {}; } catch (e) { note.textContent = e.message; return; }
      current = { kind, id };
      const vars = cfg.theme?.vars || {};
      const colors = el('div', 'v3-mod-colors');
      for (const [k, label] of colorKeys) {
        const w = el('label', 'v3-mod-color');
        const on = el('input');
        on.type = 'checkbox';
        on.checked = Boolean(vars[k]);
        on.dataset.var = k;
        const c = el('input');
        c.type = 'color';
        c.value = /^#[0-9a-f]{6}$/i.test(vars[k] || '') ? vars[k] : '#3373df';
        c.dataset.var = k;
        c.oninput = () => { on.checked = true; };
        w.append(on, c, el('span', '', label));
        colors.append(w);
      }
      const radius = el('input', 'v3-range');
      radius.type = 'range'; radius.min = '0'; radius.max = '28'; radius.value = String(parseInt(vars['--mod-radius'] || '14', 10));
      const scale = el('input', 'v3-range');
      scale.type = 'range'; scale.min = '0.85'; scale.max = '1.25'; scale.step = '0.05'; scale.value = String(vars['--mod-font-scale'] || '1');
      const layout = el('select', 'v3-select');
      for (const [v, l] of [['standard', '标准'], ['compact', '紧凑'], ['cozy', '宽松']]) layout.append(new Option(l, v));
      layout.value = cfg.layout || 'standard';
      const pattern = el('select', 'v3-select');
      for (const [v, l] of [['none', '无图案'], ['dots', '圆点'], ['grid', '网格'], ['waves', '波纹']]) pattern.append(new Option(l, v));
      pattern.value = cfg.theme?.pattern || 'none';
      const notice = el('input', 'v3-input');
      notice.maxLength = 200;
      notice.placeholder = '公告挂件（纯文字，选填）';
      notice.value = (cfg.widgets || []).find((w) => w.type === 'notice')?.text || '';
      const links = el('textarea', 'v3-textarea');
      links.rows = 3;
      links.placeholder = '链接挂件，每行「名字 https://地址」，最多 5 个';
      links.value = ((cfg.widgets || []).find((w) => w.type === 'links')?.items || []).map((x) => `${x.label} ${x.url}`).join('\n');
      const clock = el('label', 'v3-check');
      const clockBox = el('input'); clockBox.type = 'checkbox'; clockBox.checked = (cfg.widgets || []).some((w) => w.type === 'clock');
      clock.append(clockBox, document.createTextNode(' 时钟挂件'));
      const persona = el('textarea', 'v3-textarea');
      persona.rows = 4;
      persona.maxLength = 2000;
      persona.placeholder = kind === 'group' ? '群氛围说明（会显示给群里的 Bot 参考，选填）' : 'Bot 人设提示词（不能引用本机文件 / 密钥，不能 @全体 或套取隐私）';
      persona.value = cfg.persona?.prompt || '';
      const mode = el('select', 'v3-select');
      for (const [v, l] of [['normal', '正常'], ['quiet', '安静'], ['playful', '活泼'], ['formal', '正式']]) mode.append(new Option(l, v));
      mode.value = cfg.persona?.mode || 'normal';
      const mention = el('label', 'v3-check');
      const mentionBox = el('input'); mentionBox.type = 'checkbox'; mentionBox.checked = cfg.interaction?.replyOnlyWhenMentioned !== false;
      mention.append(mentionBox, document.createTextNode(' 群里只在被 @ 时回复'));
      const rate = el('input', 'v3-input v3-num');
      rate.type = 'number'; rate.min = '1'; rate.max = '12'; rate.value = String(cfg.interaction?.maxRepliesPerMinute || 6);
      const field = (label, node) => { const f = el('label', 'v3-field'); f.append(el('span', '', label), node); return f; };
      const actions = el('div', 'v3-mod-actions');
      const saveBtn = el('button', 'v3-btn is-primary', '保存魔改');
      saveBtn.type = 'button';
      const apply = el('button', 'v3-btn', '把人设与互动模式应用到 Bot');
      apply.type = 'button';
      apply.hidden = kind === 'group';
      const reset = el('button', 'v3-btn is-danger', '恢复标准外观');
      reset.type = 'button';
      actions.append(saveBtn, apply, reset);
      form.append(el('h5', 'v3-sub', '外观'), colors, field('圆角', radius), field('字号', scale), field('布局', layout), field('背景图案', pattern),
        el('h5', 'v3-sub', '挂件'), notice, links, clock,
        el('h5', 'v3-sub', '人设与互动'), persona, field('交互模式', mode), mention, field('每分钟最多回复', rate), actions);
      const collect = () => {
        const v = {};
        for (const box of colors.querySelectorAll('input[type=checkbox]')) if (box.checked) v[box.dataset.var] = colors.querySelector(`input[type=color][data-var="${box.dataset.var}"]`).value;
        v['--mod-radius'] = `${radius.value}px`;
        v['--mod-font-scale'] = Number(scale.value);
        const widgets = [];
        if (notice.value.trim()) widgets.push({ type: 'notice', text: notice.value.trim() });
        const items = links.value.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5).map((l) => { const i = l.lastIndexOf(' '); return { label: (i > 0 ? l.slice(0, i) : l).slice(0, 20), url: i > 0 ? l.slice(i + 1) : '' }; });
        if (items.length) widgets.push({ type: 'links', items });
        if (clockBox.checked) widgets.push({ type: 'clock' });
        return { version: 1, theme: { vars: v, pattern: pattern.value }, layout: layout.value, widgets, persona: { prompt: persona.value.trim(), mode: mode.value }, interaction: { replyOnlyWhenMentioned: mentionBox.checked, maxRepliesPerMinute: Number(rate.value) || 6 } };
      };
      saveBtn.onclick = async () => {
        try { await call(`/api/mods/${current.kind}/${encodeURIComponent(current.id)}`, { method: 'PUT', body: JSON.stringify(collect()) }); note.textContent = '已保存，服务端校验通过。'; window.AgentChatMods?.refresh?.(true); }
        catch (e) { note.textContent = `没保存：${e.message}`; }
      };
      reset.onclick = async () => {
        try { await call(`/api/mods/${current.kind}/${encodeURIComponent(current.id)}`, { method: 'DELETE' }); note.textContent = '已恢复标准外观'; pick.onchange(); window.AgentChatMods?.refresh?.(true); }
        catch (e) { note.textContent = e.message; }
      };
      apply.onclick = async () => {
        try {
          // 先过服务端魔改校验（拦密钥 / 外发 / @全体 / 骚扰），通过后才写进 Bot 已有的人设与群回复设置
          const cfg2 = collect();
          await call(`/api/mods/${current.kind}/${encodeURIComponent(current.id)}`, { method: 'PUT', body: JSON.stringify(cfg2) });
          const bot = (await call(`/api/apibots/${encodeURIComponent(current.id)}`)).bot || {};
          const patch = { groupResponse: { ...(bot.groupResponse || {}), mode: cfg2.persona.mode === 'quiet' ? 'silent' : cfg2.interaction.replyOnlyWhenMentioned ? 'addressed' : 'active' } };
          if (cfg2.persona.prompt) patch.systemPrompt = cfg2.persona.prompt;
          await call(`/api/apibots/${encodeURIComponent(current.id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
          note.textContent = '已应用到 Bot：人设与群回复模式已更新。';
        } catch (e) { note.textContent = `没应用：${e.message}`; }
      };
    };
    const g2 = group('实验开关', '只影响这台设备上的显示。');
    g2.append(
      switchRow('群聊里折叠频道栏', '进群后群频道栏收成顶栏胶囊，点开是抽屉；左侧会话列表保持常驻', Prefs.get('groupPillCollapse'), (v) => { Prefs.set('groupPillCollapse', v); window.AiryShell?.sync?.(); }),
      switchRow('减少动效', '关掉抽屉滑入、星图入场等动画', Prefs.get('reduceMotion'), (v) => Prefs.set('reduceMotion', v)),
      switchRow('紧凑行距', '消息列表与卡片间距更紧凑', Prefs.get('compactDensity'), (v) => Prefs.set('compactDensity', v)),
      switchRow('协作说明书大字号', '说明书正文 15px、行距 1.7', Prefs.get('collabGuideLarge'), (v) => Prefs.set('collabGuideLarge', v)),
    );
    page.append(g1, g2);
  }
  async function pageStorage(page) {
    const g1 = group('缓存清理', '只清这台设备上的缓存，聊天记录和账号都在服务器上，不受影响。');
    const stats = el('p', 'v3-kv', '正在统计…');
    const note = hint();
    try { const st = await window.MediaCache?.stats?.(); stats.textContent = st ? `图片缓存：${st.count} 个 · ${(st.bytes / 1048576).toFixed(1)} MB` : '图片缓存：不可用'; } catch { stats.textContent = '图片缓存：读取失败'; }
    const clearMedia = el('button', 'v3-btn', '清空图片缓存');
    clearMedia.type = 'button';
    clearMedia.onclick = async () => { await window.MediaCache?.clear?.(); stats.textContent = '图片缓存：已清空'; note.textContent = '已清空图片缓存'; };
    const clearUi = el('button', 'v3-btn', '重置界面偏好');
    clearUi.type = 'button';
    clearUi.onclick = () => {
      // 只清界面状态类键；登录令牌、本机配对、主题不动
      const KEEP = /^(agent-chat-token|qqa-platform-token|agent-chat-local-bots|agent-chat-theme|agent-chat-onboarding)/;
      let n = 0;
      for (const k of Object.keys(localStorage)) if (/^(agentchat\.|agent-chat-v3-prefs|agent-fish-|airy-|agent-chat-pinned)/.test(k) && !KEEP.test(k)) { localStorage.removeItem(k); n += 1; }
      note.textContent = `已重置 ${n} 项界面偏好，刷新后生效`;
    };
    g1.append(stats, clearMedia, clearUi, note);
    const g2 = group('诊断导出', '导出一份不含令牌、密码、聊天内容的诊断文件，反馈问题时附上即可。');
    const exp = el('button', 'v3-btn is-primary', '导出诊断包');
    exp.type = 'button';
    exp.onclick = async () => {
      const s = appState();
      const diag = {
        exportedAt: new Date().toISOString(),
        app: { version: document.getElementById('update-current-version')?.textContent || '', desktop: Boolean(window.AgentChatDesktop?.isDesktop) },
        env: { ua: navigator.userAgent, lang: navigator.language, screen: [screen.width, screen.height, devicePixelRatio], viewport: [innerWidth, innerHeight], origin: location.origin },
        ui: { theme: document.documentElement.dataset.theme || '', pixel: document.documentElement.dataset.airyPixel || '', classes: [...document.documentElement.classList].filter((c) => c.startsWith('airy-')), view: s?.view || '', target: s?.target?.kind || '', prefs: Prefs.all() },
        counts: { friends: s?.friends?.length || 0, groups: s?.groups?.length || 0, bots: s?.agents?.length || 0 },
        localBots: (() => { try { const b = JSON.parse(localStorage.getItem('agent-chat-local-bots-v1') || 'null'); return b ? { paired: true, enabled: b.enabled !== false, remote: Boolean(b.remoteBase) } : { paired: false }; } catch { return { paired: false }; } })(),
        errors: (window.__agentChatRecentErrors || []).slice(-30),
      };
      try { diag.safety = (await call('/api/safety/prefs')).prefs; } catch { /* ignore */ }
      const blob = new Blob([JSON.stringify(diag, null, 2)], { type: 'application/json' });
      const a = el('a');
      a.href = URL.createObjectURL(blob);
      a.download = `agentchat-诊断-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    g2.append(exp);
    page.append(g1, g2);
  }
  // 诊断包用：记下最近的页面错误（不含堆栈里的令牌，只留前 200 字）
  window.__agentChatRecentErrors = window.__agentChatRecentErrors || [];
  window.addEventListener('error', (e) => { window.__agentChatRecentErrors.push({ at: Date.now(), msg: String(e.message || '').slice(0, 200) }); if (window.__agentChatRecentErrors.length > 50) window.__agentChatRecentErrors.shift(); });

  // ---------- 改造设置弹窗 ----------
  const NEW_PAGES = [
    ['engine', 'AI 引擎与本机模式', pageEngine],
    ['privacy', '隐私与陌生人防护', pagePrivacy],
    ['perms', '群聊与协作权限', pagePerms],
    ['mods', '自由魔改与实验开关', pageMods],
    ['storage', '存储清理与诊断导出', pageStorage],
  ];
  const RENAME = { look: '外观与主题', chat: '消息与通知', connect: '连接与公网访问', account: '账号与更新' };
  const ORDER = ['look', 'chat', 'engine', 'privacy', 'perms', 'mods', 'storage', 'connect', 'account'];
  function upgradeSettings() {
    const dlg = document.getElementById('settings-panel');
    const tabs = document.getElementById('settings-tabs');
    const body = dlg?.querySelector('.settings-body');
    if (!dlg || !tabs || !body || dlg.dataset.v3) return Boolean(dlg?.dataset.v3);
    dlg.dataset.v3 = '1';
    dlg.classList.add('v3-settings');
    // index.html 里外观页两个分组都叫「主题」，第二个其实是强调色
    const accentHead = document.getElementById('accent-swatches')?.closest('.setting-group')?.querySelector('h4');
    if (accentHead) accentHead.textContent = '强调色';
    const head = dlg.querySelector('.dialog-head h2');
    if (head) head.textContent = '设置';
    for (const b of tabs.querySelectorAll('button[data-settings-tab]')) if (RENAME[b.dataset.settingsTab]) b.textContent = RENAME[b.dataset.settingsTab];
    const rendered = new Set();
    for (const [key, label, render] of NEW_PAGES) {
      const b = el('button', '', label);
      b.type = 'button';
      b.dataset.settingsTab = key;
      const page = el('section', 'settings-page');
      page.dataset.settingsPage = key;
      body.append(page);
      b.addEventListener('click', () => {
        tabs.querySelectorAll('button[data-settings-tab]').forEach((x) => x.classList.toggle('active', x === b));
        body.querySelectorAll('[data-settings-page]').forEach((p) => p.classList.toggle('active', p === page));
        body.scrollTop = 0;
        if (!rendered.has(key)) { rendered.add(key); Promise.resolve(render(page)).catch((e) => page.append(el('p', 'muted', `加载失败：${e.message}`))); }
      });
      tabs.append(b);
    }
    for (const key of ORDER) { const b = tabs.querySelector(`button[data-settings-tab="${key}"]`); if (b) tabs.append(b); }
    // 大界面：非模态打开，挂进 #workspace-settings；关闭（× 或 Esc）时收起工作区
    const shell = window.AiryShell;
    if (!shell) return true;
    shell.register('settings', {
      label: '设置',
      mount(sec) { sec.classList.add('settings-ws'); sec.append(dlg); },
      hide() { if (dlg.open) dlg.close(); },
    });
    dlg.showModal = function showAsWorkspace() {
      shell.open('settings');
      if (!this.open) this.show();
    };
    dlg.addEventListener('close', () => { if (shell.current() === 'settings') shell.close(); });
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); dlg.close(); });
    return true;
  }
  const tryUpgrade = () => { if (!upgradeSettings()) setTimeout(tryUpgrade, 300); };
  if (window.AiryShell) tryUpgrade();
  else window.addEventListener('airy-shell-ready', tryUpgrade, { once: true });
  if (document.readyState !== 'loading') setTimeout(() => { if (!document.getElementById('settings-panel')?.dataset.v3) tryUpgrade(); }, 1500);
})();
