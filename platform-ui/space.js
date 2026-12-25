/* space.js —— 「空间」社区（#6，2026-12-07 重做成小黑盒式信息流）
 * 仓库原 space.js 比线上 space.min.js 旧（min 已有点赞 / 评论 / 公开可见）；本次以 min 的接口契约为准整体重写：
 *   频道筛选、广场 / 好友 / 我的 / 收藏、最新 / 最热；图文卡片；一键嵌入 Bot / 工作室卡片；
 *   点赞、收藏、楼中楼评论、举报；可见性（全站 / 好友 / 指定好友 / 仅自己）。
 * 服务端：src/platform-space.js（分页游标、可见性、限频、内容过滤、举报自动隐藏）。外来文本一律 textContent。
 * 依赖 app.js 的 api() / $() / confirmAction()。
 */
(() => {
  const CHANNELS = [['', '全部'], ['general', '综合'], ['bots', '晒 Bot 人设'], ['workflows', '协作流模板'], ['fish', '鱼缸日常'], ['feedback', '吐槽反馈']];
  const CH_NAME = Object.fromEntries(CHANNELS.filter(([k]) => k));
  const VIS = { public: '全站可见', friends: '所有好友', selected: '指定好友', self: '仅自己' };
  const st = { revision: 0, cursor: null, scope: 'all', channel: '', sort: 'new', authorId: '', authors: [], spaces: [], urls: [] };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const btn = (cls, text, onclick) => { const b = el('button', cls, text); b.type = 'button'; if (onclick) b.onclick = onclick; return b; };
  const auth = () => ({ authorization: 'Bearer ' + (localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '') });
  const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 60 ? '刚刚' : s < 3600 ? `${Math.floor(s / 60)} 分钟前` : s < 86400 ? `${Math.floor(s / 3600)} 小时前` : new Date(t).toLocaleDateString('zh-CN'); };
  // 空间图片按视口可见懒加载 + IndexedDB/LRU 复用 + 最多 3 并发拉取，避免一次打开拉爆几十张大图
  const fallbackCache = new Map();
  const MAX_FALLBACK_CACHE = 60;
  let activeFetches = 0;
  const fetchWaiters = [];
  let imageObserver = null;
  function acquireSlot() {
    if (activeFetches < 3) { activeFetches += 1; return Promise.resolve(); }
    return new Promise((resolve) => fetchWaiters.push(() => { activeFetches += 1; resolve(); }));
  }
  function releaseSlot() {
    activeFetches = Math.max(0, activeFetches - 1);
    const next = fetchWaiters.shift();
    if (next) next();
  }
  async function loadSpaceImage(url, slot, run) {
    if (run !== st.revision || !slot.isConnected) return;
    slot.dataset.spLoading = '1';
    let objectUrl = '';
    try {
      if (fallbackCache.has(url)) {
        objectUrl = fallbackCache.get(url);
        fallbackCache.delete(url);
        fallbackCache.set(url, objectUrl);
      } else {
        await acquireSlot();
        try {
          if (run !== st.revision || !slot.isConnected) return;
          if (window.MediaCache?.resolve) {
            const resolved = await window.MediaCache.resolve(url);
            if (resolved && /^(?:blob:|data:)/.test(resolved)) objectUrl = resolved;
          }
          if (!objectUrl) {
            if (run !== st.revision || !slot.isConnected) return;
            const resp = await fetch(url, { headers: auth(), cache: 'force-cache' });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const blob = await resp.blob();
            objectUrl = URL.createObjectURL(blob);
            if (fallbackCache.size >= MAX_FALLBACK_CACHE) {
              const oldestKey = fallbackCache.keys().next().value;
              const oldestUrl = fallbackCache.get(oldestKey);
              fallbackCache.delete(oldestKey);
              if (oldestUrl) URL.revokeObjectURL(oldestUrl);
            }
            fallbackCache.set(url, objectUrl);
          }
        } finally { releaseSlot(); }
      }
      if (run !== st.revision || !slot.isConnected || !objectUrl) return;
      const img = el('img');
      img.decoding = 'async';
      img.loading = 'lazy';
      img.alt = '动态图片';
      img.src = objectUrl;
      slot.replaceWith(img);
    } catch {
      if (slot.isConnected) { slot.dataset.spLoading = ''; slot.textContent = '图片不可见'; }
    }
  }
  function ensureImageObserver() {
    if (imageObserver || typeof IntersectionObserver !== 'function') return imageObserver;
    imageObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const slot = entry.target;
        imageObserver.unobserve(slot);
        const url = slot.dataset.spUrl;
        const run = Number(slot.dataset.spRun);
        if (url) loadSpaceImage(url, slot, run);
      }
    }, { rootMargin: '280px 0px' });
    return imageObserver;
  }
  function observeSpaceImage(url, slot, run) {
    slot.dataset.spUrl = url;
    slot.dataset.spRun = String(run);
    const obs = ensureImageObserver();
    if (obs) obs.observe(slot);
    else loadSpaceImage(url, slot, run);
  }
  function cleanup() {
    for (const u of st.urls) URL.revokeObjectURL(u);
    st.urls = [];
    if (imageObserver) imageObserver.disconnect();
    fetchWaiters.length = 0;
  }
  const statusEl = () => $('space-body')?.querySelector('.sp-status');
  const say = (t) => { const s = statusEl(); if (s) s.textContent = t || ''; };

  function avatar(name, src) {
    const a = el('span', 'sp-av');
    if (src && /^(?:\/(?!\/)|https:\/\/|data:image\/)/.test(src)) { const img = el('img'); img.src = src; img.alt = ''; a.append(img); } else a.textContent = String(name || '?').slice(0, 1);
    return a;
  }
  async function load(reset = false) {
    const body = $('space-body');
    if (!body) return;
    const run = ++st.revision;
    const list = body.querySelector('.sp-feed');
    if (reset) { st.cursor = null; cleanup(); list.replaceChildren(); }
    const more = body.querySelector('.sp-more');
    more.disabled = true;
    say('正在读取…');
    try {
      const q = new URLSearchParams({ scope: st.scope, limit: '20', sort: st.sort });
      if (st.channel) q.set('channel', st.channel);
      if (st.cursor) q.set('cursor', st.cursor);
      const route = st.authorId ? `/api/space/users/${encodeURIComponent(st.authorId)}/posts` : '/api/space/feed';
      const data = await api(`${route}?${q}`);
      if (run !== st.revision) return;
      st.cursor = data.nextCursor;
      for (const p of data.posts) list.append(card(p, run));
      say(list.children.length ? '' : '这里还没有你能看到的动态，发第一条吧');
      more.hidden = !st.cursor;
    } catch (e) { if (run === st.revision) say(e.message); }
    finally { if (run === st.revision) more.disabled = false; }
  }
  function card(post, run) {
    const c = el('article', 'sp-card');
    const head = el('header', 'sp-card-head');
    const who = btn('sp-author', '', () => { st.authorId = post.authorId; $('space-body').querySelector('.sp-title').textContent = `${post.authorName} 的空间`; load(true); });
    who.append(avatar(post.authorName, post.authorAvatar), el('b', '', post.authorName), post.authorType === 'bot' ? el('i', 'sp-bot-tag', 'Bot') : '');
    const meta = el('span', 'sp-meta', `${ago(post.createdAt)} · ${VIS[post.visibility.type] || ''}`);
    const ch = el('span', 'sp-ch', CH_NAME[post.channel] || '综合');
    head.append(who, ch, meta);
    c.append(head);
    if (post.hidden) c.append(el('p', 'sp-hidden', '这条动态被多人举报，暂时只有你自己看得到，等待处理。'));
    if (post.text) c.append(el('p', 'sp-text', post.text));
    if (post.media?.length) {
      const grid = el('div', `sp-images n${Math.min(post.media.length, 4)}`);
      for (const m of post.media) {
        const slot = el('span', 'sp-img-slot');
        grid.append(slot);
        observeSpaceImage(m.url, slot, run);
      }
      c.append(grid);
    }
    if (post.embed) {
      const e = el('div', `sp-embed sp-embed-${post.embed.kind}`);
      e.append(el('span', 'sp-embed-k', post.embed.kind === 'bot' ? 'Bot 卡片' : '工作室卡片'), el('b', '', post.embed.name), el('small', '', post.embed.summary || ''));
      if (post.embed.kind === 'bot') e.append(btn('sp-embed-go', '看看它', () => window.openBotDataPanel ? openBotDataPanel('api', post.embed.id, post.embed.name) : null));
      c.append(e);
    }
    const bar = el('footer', 'sp-actions');
    const like = btn(`sp-act${post.liked ? ' is-on' : ''}`, '');
    const paintLike = () => { like.textContent = `${post.liked ? '♥' : '♡'} ${post.likeCount || ''}`.trim(); like.classList.toggle('is-on', post.liked); like.title = post.likers?.length ? `${post.likers.map((x) => x.name).join('、')} 赞了` : '点赞'; };
    paintLike();
    like.onclick = async () => { like.disabled = true; try { const r = await api(`/api/space/posts/${encodeURIComponent(post.id)}/like`, { method: 'POST' }); post.liked = r.liked; post.likeCount = r.likeCount; paintLike(); } catch (e) { say(e.message); } finally { like.disabled = false; } };
    const fav = btn(`sp-act${post.favorited ? ' is-on' : ''}`, '');
    const paintFav = () => { fav.textContent = `${post.favorited ? '★' : '☆'} ${post.favoriteCount || ''}`.trim(); fav.classList.toggle('is-on', post.favorited); fav.title = post.favorited ? '取消收藏' : '收藏'; };
    paintFav();
    fav.onclick = async () => { fav.disabled = true; try { const r = await api(`/api/space/posts/${encodeURIComponent(post.id)}/favorite`, { method: 'POST' }); post.favorited = r.favorited; post.favoriteCount = r.favoriteCount; paintFav(); } catch (e) { say(e.message); } finally { fav.disabled = false; } };
    const cm = btn('sp-act', `💬 ${post.commentCount || ''}`.trim());
    cm.setAttribute('aria-expanded', 'false');
    const more = btn('sp-act sp-more-btn', '⋯');
    more.title = '更多';
    bar.append(like, fav, cm, el('span', 'sp-sp'), more);
    c.append(bar);
    const thread = el('section', 'sp-thread');
    thread.hidden = true;
    c.append(thread);
    cm.onclick = async () => { const open = thread.hidden; thread.hidden = !open; cm.setAttribute('aria-expanded', String(open)); if (open) await paintThread(post, thread, cm); };
    more.onclick = () => {
      const old = c.querySelector('.sp-menu');
      if (old) { old.remove(); return; }
      const menu = el('div', 'sp-menu');
      if (post.canManage) {
        menu.append(btn('', '修改可见范围', () => { menu.remove(); editVisibility(post, c); }));
        menu.append(btn('is-danger', '删除', async () => {
          menu.remove();
          if (!(await confirmAction({ title: '删除动态', message: '删除后大家都看不到这条动态了。', okText: '删除' }))) return;
          try { await api(`/api/space/posts/${encodeURIComponent(post.id)}`, { method: 'DELETE' }); c.remove(); } catch (e) { say(e.message); }
        }));
      } else {
        menu.append(btn('', '举报这条动态', async () => {
          menu.remove();
          try { const r = await api(`/api/space/posts/${encodeURIComponent(post.id)}/report`, { method: 'POST', body: JSON.stringify({ reason: '空间举报' }) }); say(r.hidden ? '已举报，这条动态已被隐藏等待处理' : '已举报，谢谢你'); } catch (e) { say(e.message); }
        }));
      }
      bar.after(menu);
    };
    return c;
  }
  async function paintThread(post, box, counter) {
    box.textContent = '';
    let replyTo = null;
    const list = el('div', 'sp-comments');
    const form = el('form', 'sp-comment-form');
    const input = el('input');
    input.name = 'text'; input.maxLength = 500; input.placeholder = '写评论…'; input.autocomplete = 'off';
    const send = el('button', '', '发送'); send.type = 'submit';
    const replying = el('span', 'sp-replying');
    form.append(replying, input, send);
    box.append(list, form);
    const draw = async () => {
      list.textContent = '';
      let rows = [];
      try { rows = (await api(`/api/space/posts/${encodeURIComponent(post.id)}/comments`)).comments || []; } catch (e) { list.append(el('p', 'sp-empty', e.message)); return; }
      if (!rows.length) list.append(el('p', 'sp-empty', '还没有评论'));
      const tops = rows.filter((r) => !r.parentId);
      for (const t of tops) {
        const floor = el('div', 'sp-floor');
        floor.append(commentRow(t, false));
        const subs = rows.filter((r) => r.parentId === t.id);
        if (subs.length) { const sub = el('div', 'sp-subs'); for (const s of subs) sub.append(commentRow(s, true)); floor.append(sub); }
        list.append(floor);
      }
      post.commentCount = rows.length;
      counter.textContent = `💬 ${rows.length || ''}`.trim();
    };
    const commentRow = (c, nested) => {
      const row = el('div', `sp-comment${nested ? ' is-sub' : ''}`);
      const who = el('b', '', c.authorName + (c.authorType === 'bot' ? ' · Bot' : ''));
      row.append(who);
      if (nested && c.replyTo) row.append(el('span', 'sp-reply-to', ` 回复 ${c.replyTo}`));
      row.append(el('span', 'sp-c-text', `：${c.text}`), el('small', '', ago(c.createdAt)));
      row.append(btn('sp-c-btn', '回复', () => { replyTo = c; replying.textContent = `回复 ${c.authorName}`; input.focus(); }));
      if (c.canManage) row.append(btn('sp-c-btn', '删除', async () => { try { await api(`/api/space/posts/${encodeURIComponent(post.id)}/comments/${encodeURIComponent(c.id)}`, { method: 'DELETE' }); await draw(); } catch (e) { say(e.message); } }));
      return row;
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      try { await api(`/api/space/posts/${encodeURIComponent(post.id)}/comments`, { method: 'POST', body: JSON.stringify({ text, parentId: replyTo?.id || '' }) }); input.value = ''; replyTo = null; replying.textContent = ''; await draw(); }
      catch (err) { say(err.message); } finally { send.disabled = false; }
    };
    await draw();
  }
  function friendBox(form, author, selected = []) {
    const box = form.querySelector('.sp-friends');
    box.replaceChildren();
    for (const f of author?.friends || []) {
      const l = el('label');
      const i = el('input'); i.type = 'checkbox'; i.name = 'selected'; i.value = f.id; i.checked = selected.includes(f.id);
      l.append(i, document.createTextNode(f.name));
      box.append(l);
    }
    if (!box.children.length) box.textContent = '暂无已接受的好友';
    box.hidden = form.elements.visibility.value !== 'selected';
  }
  const visibilityOf = (form) => ({ type: form.elements.visibility.value, userIds: [...form.querySelectorAll('[name=selected]:checked')].map((x) => x.value), exceptUserIds: [] });
  function editVisibility(post, c) {
    c.querySelector('.sp-edit')?.remove();
    const f = el('form', 'sp-edit');
    const sel = el('select'); sel.name = 'visibility';
    for (const [k, v] of Object.entries(VIS)) sel.append(new Option(v, k));
    sel.value = post.visibility.type;
    const box = el('div', 'sp-friends');
    const save = el('button', 'v3-btn is-primary', '保存'); save.type = 'submit';
    const cancel = btn('v3-btn', '取消', () => f.remove());
    const note = el('p', 'sp-empty'); note.setAttribute('role', 'status');
    f.append(sel, box, save, cancel, note);
    friendBox(f, st.authors.find((a) => a.id === post.authorId), post.visibility.userIds || []);
    sel.onchange = () => { box.hidden = sel.value !== 'selected'; };
    f.onsubmit = async (e) => { e.preventDefault(); try { await api(`/api/space/posts/${post.id}/visibility`, { method: 'PATCH', body: JSON.stringify({ visibility: { ...visibilityOf(f), exceptUserIds: post.visibility.exceptUserIds || [] } }) }); await load(true); } catch (err) { note.textContent = err.message; } };
    c.querySelector('.sp-actions').after(f);
  }
  async function shrink(file, maxEdge = 1600, quality = 0.82) {
    const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(Error('图片读取失败')); r.readAsDataURL(file); });
    if (file.size < 350 * 1024) return { data: dataUrl };
    try {
      const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(Error('图片解析失败')); im.src = dataUrl; });
      const k = Math.min(1, maxEdge / Math.max(img.width, img.height));
      const cv = el('canvas'); cv.width = Math.max(1, Math.round(img.width * k)); cv.height = Math.max(1, Math.round(img.height * k));
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      const webp = cv.toDataURL('image/webp', quality);
      const jpeg = cv.toDataURL('image/jpeg', quality);
      const best = /^data:image\/webp/.test(webp) && webp.length < jpeg.length ? webp : jpeg;
      return { data: best.length < dataUrl.length ? best : dataUrl };
    } catch { return { data: dataUrl }; }
  }
  function composer() {
    const f = el('form', 'sp-compose');
    f.innerHTML = '<textarea name="text" maxlength="2000" rows="3" placeholder="分享点什么：Bot 人设、协作流心得、鱼缸日常、吐槽反馈…"></textarea><div class="sp-compose-row"><select name="author" aria-label="以谁的身份发布"></select><select name="channel" aria-label="频道"></select><select name="visibility" aria-label="可见范围"></select><select name="embed" aria-label="嵌入卡片"><option value="">不嵌入卡片</option><option value="studio">嵌入工作室卡片…</option></select><label class="sp-pick">图片<input type="file" name="images" accept="image/png,image/jpeg,image/webp" multiple hidden></label><span class="sp-sp"></span><button type="submit" class="v3-btn is-primary">发布</button></div><div class="sp-studio" hidden><input name="studioName" maxlength="40" placeholder="工作室名"><input name="studioSummary" maxlength="120" placeholder="一句话介绍（选填）"></div><div class="sp-friends" hidden></div><p class="sp-empty" role="status"></p>';
    for (const [k, v] of CHANNELS.filter(([k2]) => k2)) f.elements.channel.append(new Option(v, k));
    for (const [k, v] of Object.entries(VIS)) f.elements.visibility.append(new Option(v, k));
    f.elements.visibility.value = 'public';
    for (const a of st.authors) f.elements.author.append(new Option(a.name + (a.type === 'bot' ? ' · Bot' : ''), a.id));
    for (const a of st.authors.filter((x) => x.type === 'bot')) f.elements.embed.append(new Option(`嵌入 Bot 卡片：${a.name}`, `bot:${a.id}`));
    const upd = () => friendBox(f, st.authors.find((a) => a.id === f.elements.author.value));
    f.elements.author.onchange = upd;
    f.elements.visibility.onchange = () => { f.querySelector('.sp-friends').hidden = f.elements.visibility.value !== 'selected'; };
    f.elements.embed.onchange = () => { f.querySelector('.sp-studio').hidden = f.elements.embed.value !== 'studio'; };
    f.elements.images.onchange = () => { f.querySelector('.sp-pick').firstChild.textContent = f.elements.images.files.length ? `图片 ${f.elements.images.files.length}` : '图片'; };
    upd();
    f.onsubmit = async (e) => {
      e.preventDefault();
      const b = f.querySelector('[type=submit]'), note = f.querySelector('[role=status]');
      b.disabled = true;
      try {
        const files = [...f.elements.images.files];
        if (files.length > 4) throw Error('最多 4 张图片');
        const media = await Promise.all(files.map((x) => shrink(x)));
        const ev = f.elements.embed.value;
        const embed = ev === 'studio' ? { kind: 'studio', name: f.elements.studioName.value, summary: f.elements.studioSummary.value } : ev.startsWith('bot:') ? { kind: 'bot', id: ev.slice(4) } : null;
        await api('/api/space/posts', { method: 'POST', body: JSON.stringify({ authorId: f.elements.author.value, text: f.elements.text.value, media, channel: f.elements.channel.value, visibility: visibilityOf(f), embed }) });
        f.elements.text.value = ''; f.elements.images.value = ''; f.elements.embed.value = ''; f.querySelector('.sp-studio').hidden = true; note.textContent = '已发布';
        await load(true);
      } catch (err) { note.textContent = err.message; } finally { b.disabled = false; }
    };
    return f;
  }
  window.renderSpace = async () => {
    st.revision += 1; cleanup(); st.cursor = null; st.authorId = '';
    const body = $('space-body');
    body.replaceChildren(el('p', 'sp-empty', '正在读取空间…'));
    try { const d = await api('/api/space/actors'); st.authors = d.authors || []; st.spaces = d.spaces || []; }
    catch (e) { body.textContent = e.message; $('workspace-space').dataset.loaded = ''; return; }
    body.replaceChildren();
    const page = $('workspace-space');
    page.classList.add('sp-ws');
    const h2 = page.querySelector('.workspace-head h2'); if (h2) h2.textContent = '空间 · 社区广场';
    const top = el('div', 'sp-top');
    const title = el('h3', 'sp-title', '社区广场');
    const chans = el('div', 'sp-chans'); chans.setAttribute('role', 'tablist');
    for (const [k, v] of CHANNELS) {
      const c = btn('sp-chan', v, () => { st.channel = k; st.authorId = ''; title.textContent = '社区广场'; chans.querySelectorAll('.sp-chan').forEach((x) => x.setAttribute('aria-selected', String(x === c))); load(true); });
      c.setAttribute('role', 'tab'); c.setAttribute('aria-selected', String(k === st.channel));
      chans.append(c);
    }
    const scope = el('select', 'sp-select'); scope.setAttribute('aria-label', '范围');
    for (const [k, v] of [['all', '广场（公开 + 好友）'], ['public', '只看公开'], ['friends', '只看好友'], ['mine', '我的'], ['favorites', '我的收藏'], ['bots', 'Bot 发的']]) scope.append(new Option(v, k));
    scope.value = st.scope;
    scope.onchange = () => { st.scope = scope.value; st.authorId = ''; title.textContent = '社区广场'; load(true); };
    const sort = el('select', 'sp-select'); sort.setAttribute('aria-label', '排序');
    sort.append(new Option('最新', 'new'), new Option('最热', 'hot'));
    sort.value = st.sort;
    sort.onchange = () => { st.sort = sort.value; load(true); };
    const person = el('select', 'sp-select'); person.setAttribute('aria-label', '查看个人空间');
    person.append(new Option('查看个人空间', ''));
    for (const p of st.spaces) person.append(new Option(p.name + (p.type === 'bot' ? ' · Bot' : ''), p.id));
    person.onchange = () => { st.authorId = person.value; title.textContent = person.value ? `${st.spaces.find((p) => p.id === person.value).name} 的空间` : '社区广场'; load(true); };
    const refresh = btn('v3-btn', '刷新', () => load(true));
    const tools = el('div', 'sp-tools');
    tools.append(scope, sort, person, refresh);
    top.append(title, chans, tools);
    const feed = el('div', 'sp-feed');
    const more = btn('v3-btn sp-more', '加载更多', () => load());
    more.hidden = true;
    const status = el('p', 'sp-status'); status.setAttribute('role', 'status');
    const main = el('div', 'sp-main');
    main.append(composer(), status, feed, more);
    body.append(top, main);
    await load(true);
  };
  window.addEventListener('agentchat-bot-source-changed', () => { st.revision += 1; cleanup(); st.authors = []; $('space-body')?.replaceChildren(); const p = $('workspace-space'); if (p) p.dataset.loaded = ''; });
  window.addEventListener('pagehide', cleanup);
})();
