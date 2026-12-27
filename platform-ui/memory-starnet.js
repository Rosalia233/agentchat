/* 记忆星网 · v2（12-07 · Claude）
 * 只换「星网视图」的画法：数据模型仍由 brain-network 的 buildApiBotBrainModel 生成，读取 / 分区 / 搜索规则不变。
 * 做法：覆盖全局 createApiBotBrainView（brain-network.min.js 之后加载）。导航栏「记忆」页、记忆工作台、详情面板三处共用。
 * v2 相对 v1：
 *   - 星团：同主题的记忆用最小生成树连成星座线，外面一层淡光晕；不再画「海胆」式放射线和看不懂的元素方块。
 *   - 星点：带辉光精灵图；越新越亮；置顶记忆多一圈；技能是菱形。
 *   - 动效：拖动有惯性、选中时平滑转过去、静置后缓慢自转（可关；系统开了「减少动态效果」就不转）。
 *   - 文字：去掉方位角 / 俯仰角 / 缩放倍数读数，换成图例和一行人话提示；分区改叫「主题」。
 * shortcut: 覆盖全局函数而不是改 brain-network.js——那份的压缩版在本机无法重建；能重建 min 后应并回原文件。
 */
(function () {
  'use strict';
  if (typeof window.createApiBotBrainView !== 'function') return;
  if (!document.querySelector('link[data-memory-starnet]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet'; link.href = '/memory-starnet.css?v=20261207b'; link.dataset.memoryStarnet = 'true';
    document.head.append(link);
  }
  const ico = (name, size = 16) => window.AgentChatIcons?.has?.(name) ? window.AgentChatIcons.svg(name, { size }) : '';
  const TAG_TONES = [0, 1, 2, 5, 6, 3];
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const timeOf = node => { const t = new Date(node.createdAt || node.created_at || node.at || 0).getTime(); return Number.isFinite(t) && t > 0 ? t : 0; };
  const relative = t => {
    if (!t) return '';
    const days = Math.floor((Date.now() - t) / 86400000);
    if (days < 1) return '今天'; if (days < 2) return '昨天'; if (days < 30) return days + ' 天前';
    if (days < 365) return Math.floor(days / 30) + ' 个月前'; return Math.floor(days / 365) + ' 年前';
  };
  const sourceLabel = node => node.source === 'auto' ? '自动记录' : node.source === 'manual' ? '手动记录' : node.source ? '导入' : '';
  const angleDiff = (a, b) => { let d = (b - a) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return d; };
  const easeOut = t => 1 - Math.pow(1 - t, 3);

  window.createApiBotBrainView = function createStarNetView(body, model) {
    const root = document.createElement('section'); root.className = 'sn';
    root.innerHTML = `
      <div class="sn-bar">
        <label class="sn-search">${ico('search', 15)}<input type="search" aria-label="搜索记忆、标签与技能" placeholder="搜索记忆、标签、技能"></label>
        <div class="sn-seg" role="group" aria-label="内容类型">
          <button type="button" data-kind="all">全部</button>
          <button type="button" data-kind="memory">记忆</button>
          <button type="button" data-kind="skill">技能</button>
        </div>
        <p class="sn-summary"></p>
      </div>
      <div class="sn-body">
        <div class="sn-stage">
          <div class="sn-viewport">
            <canvas tabindex="0" aria-label="记忆星网。每颗星是一条记忆，同一主题连成星团。拖动旋转，滚轮缩放，方向键旋转，加减键缩放，Home 复位，Esc 取消选中。也可以在右侧列表里选。"></canvas>
            <div class="sn-hover" hidden></div>
            <div class="sn-empty" hidden></div>
            <p class="sn-tip">${matchMedia('(pointer: coarse)').matches ? '拖动旋转 · 双指缩放' : '拖动旋转 · 滚轮缩放'} · 点一颗星看原文</p>
            <div class="sn-legend" aria-label="图例">
              <span><i class="lg-dot"></i>一条记忆</span>
              <span><i class="lg-pin"></i>置顶</span>
              <span class="lg-skill-row"><i class="lg-skill"></i>技能</span>
              <span><i class="lg-fade"></i>越亮越新</span>
              <span class="sn-truncated" hidden></span>
            </div>
            <div class="sn-controls">
              <button type="button" data-view="spin" aria-pressed="true" aria-label="自动旋转" title="自动旋转：开">${ico('pause', 14) || 'Ⅱ'}</button>
              <button type="button" data-view="in" aria-label="放大" title="放大">${ico('plus', 15) || '+'}</button>
              <button type="button" data-view="out" aria-label="缩小" title="缩小">${ico('minus', 15) || '−'}</button>
              <button type="button" data-view="reset" aria-label="回到初始视角" title="回到初始视角">${ico('target', 15) || '复位'}</button>
            </div>
          </div>
          <div class="sn-zones" role="group" aria-label="按主题筛选"></div>
        </div>
        <aside class="sn-rail">
          <section class="sn-detail" aria-live="polite"></section>
          <section class="sn-index">
            <div class="sn-index-head"><span>条目</span><b></b></div>
            <div class="sn-list"></div>
            <div class="sn-pager">
              <button type="button" data-page="prev" aria-label="上一页" title="上一页">${ico('chevron-left', 15) || '‹'}</button>
              <span></span>
              <button type="button" data-page="next" aria-label="下一页" title="下一页">${ico('chevron-right', 15) || '›'}</button>
            </div>
          </section>
        </aside>
      </div>`;
    body.replaceChildren(root);
    const q = selector => root.querySelector(selector);
    const canvas = q('canvas'), ctx = canvas.getContext('2d');
    const viewport = q('.sn-viewport'), search = q('input');
    const pageSize = 9, drawLimit = 220;
    let kind = 'all', zone = '', query = '', page = 0, selected = null, hovered = null;
    let matches = model.nodes, shown = [], shownGroups = [], edges = [], hitTargets = [];
    let yaw = 0.35, pitch = -0.2, zoom = 1, width = 640, height = 520, frame = 0, disposed = false, searchTimer;
    let vyaw = 0, vpitch = 0, anim = null, spin = !reducedMotion(), lastInput = 0, lastTime = 0, intro = reducedMotion() ? 1 : 0, introStart = 0;
    const pointers = new Map(); let gesture = null;
    const groupById = new Map(model.groups.map(g => [g.id, g]));
    let tagIndex = 0;
    // 12-07：分区名改成人话。「重要记忆」其实是置顶，和用户自己打的「重要」标签撞名，改叫「置顶」。
    const RENAME = { pinned: '置顶', skills: '技能', other: '其他标签', untagged: '没打标签' };
    model.groups.forEach(group => {
      if (RENAME[group.id]) group.name = RENAME[group.id];
      group.sn = { tone: group.id === 'pinned' ? 4 : group.kind === 'skill' ? 3 : (group.id === 'other' || group.id === 'untagged') ? 7 : TAG_TONES[tagIndex++ % TAG_TONES.length] };
    });
    // 亮度 = 记下时间的名次：最新的最亮。没有时间的给中间值。
    const dated = model.nodes.filter(n => n.kind === 'memory' && timeOf(n)).sort((a, b) => timeOf(a) - timeOf(b));
    const brightness = new Map(model.nodes.map(n => [n, n.kind === 'skill' ? 0.9 : 0.7]));
    dated.forEach((n, i) => brightness.set(n, dated.length > 1 ? 0.45 + 0.55 * i / (dated.length - 1) : 0.9));
    const toneVar = node => `var(--sn-t${groupById.get(node.groupId).sn.tone})`;
    const text = (tag, content, className) => { const el = document.createElement(tag); el.textContent = content; if (className) el.className = className; return el; };
    const memoryCount = model.nodes.filter(n => n.kind === 'memory').length, skillCount = model.nodes.length - memoryCount;
    const topicCount = model.groups.filter(g => g.kind === 'memory').length;
    q('.sn-summary').textContent = [`${memoryCount} 条记忆`, skillCount ? `${skillCount} 个技能` : '', topicCount ? `${topicCount} 个主题` : ''].filter(Boolean).join(' · ');
    if (!skillCount) { q('.sn-seg').hidden = true; q('.lg-skill-row').hidden = true; }

    const now = () => performance.now();
    const moving = () => anim || Math.abs(vyaw) > 1e-4 || Math.abs(vpitch) > 1e-4 || intro < 1 || (spin && !gesture && !hovered && !selected && now() - lastInput > 2500);
    const requestPaint = () => { if (!disposed && !frame && !document.hidden) frame = requestAnimationFrame(paint); };
    const touch = () => { lastInput = now(); };
    const animateTo = (toYaw, toPitch, toZoom = zoom) => {
      vyaw = vpitch = 0;
      if (reducedMotion()) { yaw = toYaw; pitch = toPitch; zoom = toZoom; requestPaint(); return; }
      anim = { t0: now(), dur: 520, yaw, pitch, zoom, dy: angleDiff(yaw, toYaw), dp: toPitch - pitch, dz: toZoom - zoom }; requestPaint();
    };
    const focusPosition = p => animateTo(-Math.atan2(p.x, p.z), Math.max(-1.2, Math.min(1.2, Math.atan2(p.y, Math.hypot(p.x, p.z)))));

    function showDetail(node) {
      const box = q('.sn-detail'); box.replaceChildren(); box.classList.toggle('is-empty', !node);
      if (!node) {
        box.append(text('p', '每颗星是一条记忆，同一主题的连成一团。', 'sn-hint'), text('p', '点一颗星，或在下面的列表里选一条，原文会显示在这里。', 'sn-hint sub'));
        return;
      }
      const group = groupById.get(node.groupId);
      const head = document.createElement('header'); head.style.setProperty('--zc', toneVar(node));
      head.append(text('i', '', node.kind === 'skill' ? 'sn-swatch sq' : 'sn-swatch'), text('span', node.kind === 'skill' ? '技能' : group.name));
      if (node.pinned && node.groupId !== 'pinned') head.append(text('em', '置顶', 'sn-badge')); // 已在「置顶」主题里就不再挂徽标
      const close = document.createElement('button'); close.type = 'button'; close.className = 'sn-x'; close.title = '取消选中'; close.setAttribute('aria-label', '取消选中');
      close.innerHTML = ico('x', 14) || '×'; close.onclick = () => { selected = null; showDetail(null); renderList(); requestPaint(); };
      head.append(close); box.append(head);
      if (node.kind === 'skill') box.append(text('h4', node.title || '未命名技能'));
      box.append(text('div', node.kind === 'skill' ? node.description || '暂无描述' : node.text || node.title, 'sn-content'));
      const facts = document.createElement('dl'); facts.className = 'sn-facts';
      const fact = (k, v) => { if (!v) return; facts.append(text('dt', k), text('dd', v)); };
      if (node.kind === 'skill') {
        fact('触发', node.active ? '主动（每轮都会考虑）' : '按需（用到才调）');
        fact('用过', `${node.uses || 0} 次`);
      } else {
        const t = timeOf(node);
        fact('记下', t ? `${new Date(t).toLocaleDateString('zh-CN')} · ${relative(t)}` : '');
        fact('来源', sourceLabel(node));
      }
      if (facts.children.length) box.append(facts);
      if (node.kind === 'skill' && node.prompt) { const more = document.createElement('details'); more.append(text('summary', '查看技能提示词'), text('div', node.prompt, 'sn-content')); box.append(more); }
      const tags = (node.displayTags || node.tags || []).filter(Boolean);
      if (node.kind !== 'skill' && tags.length) {
        const row = document.createElement('div'); row.className = 'sn-tags';
        for (const tag of tags) row.append(text('span', '#' + tag));
        box.append(row);
      }
      const siblings = group.nodes.length - 1;
      if (node.kind !== 'skill' && siblings > 0 && zone !== group.id) {
        const more = document.createElement('button'); more.type = 'button'; more.className = 'sn-more';
        more.textContent = `同主题还有 ${siblings} 条，只看这个主题`;
        more.onclick = () => { zone = group.id; applyFilters(); focusPosition(group.position); };
        box.append(more);
      }
    }

    function choose(node) {
      selected = node; showDetail(node); touch();
      const index = matches.indexOf(node); if (index >= 0) page = Math.floor(index / pageSize);
      updateDrawNodes(); renderList(); focusPosition(node.position);
    }

    function renderList() {
      const list = q('.sn-list'); list.replaceChildren();
      q('.sn-index-head b').textContent = String(matches.length);
      for (const node of matches.slice(page * pageSize, (page + 1) * pageSize)) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'sn-item' + (selected === node ? ' selected' : '');
        button.style.setProperty('--zc', toneVar(node)); button.setAttribute('aria-pressed', String(selected === node));
        button.title = (node.kind === 'skill' ? '技能' : groupById.get(node.groupId).name);
        const t = timeOf(node);
        button.append(text('i', '', node.kind === 'skill' ? 'sq' : node.pinned ? 'pin' : ''), text('span', (node.title || '').slice(0, 90) || '未命名'));
        if (t) button.append(text('time', relative(t)));
        button.onclick = () => choose(node); list.append(button);
      }
      if (!matches.length) list.append(text('p', model.nodes.length ? '没有匹配的内容，换个词试试。' : '还没有记忆。', 'sn-hint'));
      const pages = Math.max(1, Math.ceil(matches.length / pageSize));
      q('.sn-pager span').textContent = `${page + 1} / ${pages}`;
      q('.sn-pager').hidden = pages <= 1;
      q('[data-page="prev"]').disabled = page === 0; q('[data-page="next"]').disabled = page >= pages - 1;
    }

    // 星座线：每个主题内部做一棵最小生成树（球面弦长），只连画出来的点。
    function buildEdges() {
      edges = [];
      const byGroup = new Map();
      shown.forEach((node, i) => { if (!byGroup.has(node.groupId)) byGroup.set(node.groupId, []); byGroup.get(node.groupId).push(i); });
      for (const ids of byGroup.values()) {
        if (ids.length < 2) continue;
        const inTree = new Set([ids[0]]), best = new Map(ids.slice(1).map(i => [i, { d: Infinity, from: ids[0] }]));
        const dist = (a, b) => { const p = shown[a].position, r = shown[b].position; return (p.x - r.x) ** 2 + (p.y - r.y) ** 2 + (p.z - r.z) ** 2; };
        for (const [i, b] of best) b.d = dist(ids[0], i);
        while (best.size) {
          let pick = null, pd = Infinity;
          for (const [i, b] of best) if (b.d < pd) { pd = b.d; pick = i; }
          edges.push([best.get(pick).from, pick]); inTree.add(pick); best.delete(pick);
          for (const [i, b] of best) { const d = dist(pick, i); if (d < b.d) { b.d = d; b.from = pick; } }
        }
      }
    }

    function updateDrawNodes() {
      shownGroups = model.groups.filter(g => matches.some(n => n.groupId === g.id));
      // 分区轮询取样，防止一个大分区挤掉其他主题；列表始终包含全部结果。
      const buckets = new Map(shownGroups.map(g => [g.id, []]));
      for (const node of matches) buckets.get(node.groupId).push(node);
      const quotas = new Map(shownGroups.map(g => [g.id, 0]));
      let remaining = Math.min(drawLimit, matches.length);
      while (remaining > 0) for (const group of shownGroups) {
        if (remaining && quotas.get(group.id) < buckets.get(group.id).length) { quotas.set(group.id, quotas.get(group.id) + 1); remaining--; }
      }
      shown = [];
      for (const group of shownGroups) {
        const bucket = buckets.get(group.id), quota = quotas.get(group.id);
        for (let i = 0; i < quota; i++) shown.push(bucket[Math.floor(i * bucket.length / quota)]);
      }
      if (selected && matches.includes(selected) && !shown.includes(selected)) shown[shown.length - 1] = selected;
      buildEdges();
      const truncated = q('.sn-truncated');
      truncated.hidden = matches.length <= shown.length;
      truncated.textContent = `星图画了 ${shown.length} / ${matches.length} 条，全部见右侧列表`;
      const empty = q('.sn-empty'); empty.hidden = matches.length > 0; empty.textContent = model.nodes.length ? '没有找到，换个关键词或清除筛选试试。' : '还没有记忆。点「管理记忆」添加第一条。';
      requestPaint();
    }

    function renderZones() {
      const box = q('.sn-zones'); box.replaceChildren();
      box.append(text('span', '主题', 'sn-zones-label'));
      const add = (group, name, count) => {
        const id = group ? group.id : '';
        const button = document.createElement('button'); button.type = 'button'; button.className = 'sn-zone' + (zone === id ? ' active' : '');
        button.setAttribute('aria-pressed', String(zone === id)); button.title = group ? `只看「${name}」· ${count} 条` : `显示全部 · ${count} 条`;
        if (group) button.style.setProperty('--zc', `var(--sn-t${group.sn.tone})`);
        button.append(text('i', '', group ? (group.kind === 'skill' ? 'sn-swatch sq' : 'sn-swatch') : 'sn-swatch all'), text('span', name), text('small', String(count)));
        button.onclick = () => { zone = id; applyFilters(); if (id) focusPosition(group.position); else animateTo(yaw, -0.2, 1); }; box.append(button);
      };
      add(null, '全部', model.nodes.filter(n => kind === 'all' || n.kind === kind).length);
      model.groups.filter(g => kind === 'all' || g.kind === kind).forEach(g => add(g, g.name, g.nodes.length));
    }

    function applyFilters() {
      matches = model.nodes.filter(n => (kind === 'all' || n.kind === kind) && (!zone || n.groupId === zone) && (!query || n.search.includes(query)));
      page = 0; hovered = null; q('.sn-hover').hidden = true;
      if (selected && !matches.includes(selected)) { selected = null; showDetail(null); }
      root.querySelectorAll('[data-kind]').forEach(b => { const active = b.dataset.kind === kind; b.classList.toggle('active', active); b.setAttribute('aria-pressed', String(active)); });
      renderZones(); updateDrawNodes(); renderList();
    }

    // 天球经纬线预计算，旋转时只做投影。
    const wires = [];
    for (let lat = -2; lat <= 2; lat++) {
      const line = [], phi = lat * Math.PI / 6;
      for (let i = 0; i <= 72; i++) { const a = i * Math.PI / 36; line.push({ x: Math.cos(phi) * Math.sin(a), y: Math.sin(phi), z: Math.cos(phi) * Math.cos(a) }); }
      wires.push(line);
    }
    for (let lon = 0; lon < 6; lon++) {
      const line = [], a = lon * Math.PI / 6;
      for (let i = 0; i <= 72; i++) { const p = i * Math.PI / 36; line.push({ x: Math.sin(p) * Math.sin(a), y: Math.cos(p), z: Math.sin(p) * Math.cos(a) }); }
      wires.push(line);
    }
    const SANS = '"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif';
    const MONO = 'ui-monospace,"JetBrains Mono","Cascadia Code",Consolas,monospace';
    let tones = [], ink = '#ededed', muted = '#949494', surface = '#171717', dark = true, sprites = [], colorKey = '';
    // 辉光精灵图：每个色调一张，主题切换时重做。
    function makeSprite(color) {
      const s = document.createElement('canvas'); s.width = s.height = 64;
      const g = s.getContext('2d'), grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, color); grad.addColorStop(0.18, color); grad.addColorStop(0.4, 'rgba(0,0,0,0)');
      g.fillStyle = grad; g.globalAlpha = 0.45; g.fillRect(0, 0, 64, 64);
      const halo = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      halo.addColorStop(0, color); halo.addColorStop(1, 'rgba(0,0,0,0)');
      g.globalAlpha = 0.28; g.fillStyle = halo; g.fillRect(0, 0, 64, 64);
      return s;
    }
    function readColors() {
      const cs = getComputedStyle(root);
      const next = Array.from({ length: 8 }, (_, i) => cs.getPropertyValue('--sn-t' + i).trim() || '#999');
      ink = cs.getPropertyValue('--sn-ink').trim() || ink; muted = cs.getPropertyValue('--sn-muted').trim() || muted;
      surface = cs.getPropertyValue('--sn-stage').trim() || surface; dark = document.documentElement.dataset.theme === 'dark';
      const key = next.join() + ink + dark;
      if (key !== colorKey) { colorKey = key; tones = next; sprites = tones.map(makeSprite); }
    }
    const hexAlpha = (color, a) => {
      const m = /^#([0-9a-f]{6})$/i.exec(color);
      if (!m) return color;
      const n = parseInt(m[1], 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
    };

    function step(t) {
      const dt = Math.min(64, lastTime ? t - lastTime : 16); lastTime = t;
      if (intro < 1) { if (!introStart) introStart = t; intro = Math.min(1, (t - introStart) / 700); }
      if (anim) {
        const k = Math.min(1, (t - anim.t0) / anim.dur), e = easeOut(k);
        yaw = anim.yaw + anim.dy * e; pitch = anim.pitch + anim.dp * e; zoom = anim.zoom + anim.dz * e;
        if (k >= 1) anim = null;
      } else if (!gesture && (Math.abs(vyaw) > 1e-4 || Math.abs(vpitch) > 1e-4)) {
        yaw += vyaw * dt; pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + vpitch * dt));
        const decay = Math.pow(0.94, dt / 16); vyaw *= decay; vpitch *= decay;
      } else if (spin && !gesture && !hovered && !selected && t - lastInput > 2500) {
        yaw += 0.000045 * dt;
      }
    }

    function paint(t = now()) {
      frame = 0; if (disposed || !root.isConnected || document.hidden) return;
      if (!viewport.getClientRects().length) { lastTime = 0; return; } // 页面被藏起来就停，重新显示时 ResizeObserver 会再叫醒
      readColors(); step(t);
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cx = Math.cos(pitch), sx = Math.sin(pitch);
      const appear = easeOut(intro);
      const radius = Math.min(width * 0.36, height * 0.36) * zoom * (0.94 + 0.06 * appear);
      const ox = width / 2, oy = height / 2;
      const project = p => {
        const x = cy * p.x + sy * p.z, z = -sy * p.x + cy * p.z;
        const y = cx * p.y - sx * z, depth = sx * p.y + cx * z, scale = 3 / (3 - depth);
        return { x: ox + radius * x * scale, y: oy + radius * y * scale, z: depth, scale };
      };
      ctx.clearRect(0, 0, width, height);
      const limb = radius * 1.0607;
      // 球体体积感：一层很淡的径向渐变
      const body = ctx.createRadialGradient(ox - limb * 0.35, oy - limb * 0.4, limb * 0.1, ox, oy, limb);
      body.addColorStop(0, dark ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.6)');
      body.addColorStop(1, dark ? 'rgba(255,255,255,0.008)' : 'rgba(0,0,0,0.025)');
      ctx.globalAlpha = appear; ctx.fillStyle = body; ctx.beginPath(); ctx.arc(ox, oy, limb, 0, Math.PI * 2); ctx.fill();
      // 刻度环（纯装饰，不带读数）
      const ringR = limb + 14;
      if (ringR < Math.min(width, height) / 2 - 4) {
        ctx.strokeStyle = ink; ctx.lineWidth = 1;
        for (let a = 0; a < 360; a += 5) {
          const major = a % 30 === 0, r0 = ringR - (major ? 6 : 3), th = (a - 90) * Math.PI / 180 + yaw;
          ctx.globalAlpha = (major ? 0.22 : 0.09) * appear;
          ctx.beginPath(); ctx.moveTo(ox + Math.cos(th) * r0, oy + Math.sin(th) * r0); ctx.lineTo(ox + Math.cos(th) * ringR, oy + Math.sin(th) * ringR); ctx.stroke();
        }
      }
      ctx.globalAlpha = 0.18 * appear; ctx.strokeStyle = ink; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(ox, oy, limb, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 0.7;
      for (const wire of wires) {
        const pts = wire.map(project);
        for (const front of [false, true]) {
          ctx.beginPath(); let started = false;
          for (const p of pts) { if ((p.z >= 0) !== front) { started = false; continue; } if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y); }
          ctx.globalAlpha = (front ? 0.09 : 0.03) * appear; ctx.setLineDash(front ? [] : [2, 3]); ctx.stroke();
        }
      }
      ctx.setLineDash([]);
      const spread = Math.min(0.6, 1.2 / Math.sqrt(Math.max(1, model.groups.length)));
      const hubs = shownGroups.map(g => ({ ...project(g.position), group: g }));
      const pts = shown.map(node => ({ ...project(node.position), node }));
      // 星团光晕
      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
      for (const hub of hubs) {
        if (hub.z < -0.25) continue;
        const color = tones[hub.group.sn.tone], r = radius * spread * hub.scale * 1.05;
        const focus = (zone === hub.group.id || selected?.groupId === hub.group.id) ? 1.6 : 1, dim = selected && selected.groupId !== hub.group.id ? 0.4 : 1;
        const g = ctx.createRadialGradient(hub.x, hub.y, 0, hub.x, hub.y, r);
        g.addColorStop(0, hexAlpha(color, (dark ? 0.11 : 0.09) * focus * dim)); g.addColorStop(1, hexAlpha(color, 0));
        ctx.globalAlpha = appear * Math.min(1, (hub.z + 0.25) * 3); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(hub.x, hub.y, r, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
      // 星座线
      ctx.lineWidth = 0.8;
      for (const [a, b] of edges) {
        const p = pts[a], r = pts[b], color = tones[groupById.get(p.node.groupId).sn.tone];
        const z = (p.z + r.z) / 2, mine = selected && selected.groupId === p.node.groupId, dim = selected && !mine;
        ctx.globalAlpha = appear * (z < 0 ? 0.07 : dim ? 0.06 : mine ? 0.6 : 0.3);
        ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(r.x, r.y); ctx.stroke();
      }
      // 星点（远的先画）
      hitTargets = [];
      const order = pts.map((p, i) => i).sort((a, b) => pts[a].z - pts[b].z);
      for (const i of order) {
        const p = pts[i], node = p.node, tone = groupById.get(node.groupId).sn.tone, color = tones[tone];
        const bright = brightness.get(node) ?? 0.7, emphasis = selected === node || hovered === node.id, dim = selected && selected.groupId !== node.groupId;
        const back = p.z < 0, alpha = appear * (back ? 0.22 : dim ? 0.28 : 0.4 + 0.6 * bright);
        const r = (node.pinned ? 3.1 : 2.1 + 0.6 * bright) * p.scale * (emphasis ? 1.25 : 1);
        if (!back && sprites[tone]) {
          const g = r * (dark ? 7 : 5.5);
          ctx.globalAlpha = alpha * (dark ? 0.9 : 0.55) * (emphasis ? 1.3 : 1);
          ctx.drawImage(sprites[tone], p.x - g / 2, p.y - g / 2, g, g);
        }
        ctx.globalAlpha = alpha; ctx.fillStyle = color; ctx.beginPath();
        if (node.kind === 'skill') { ctx.moveTo(p.x, p.y - r * 1.3); ctx.lineTo(p.x + r * 1.3, p.y); ctx.lineTo(p.x, p.y + r * 1.3); ctx.lineTo(p.x - r * 1.3, p.y); ctx.closePath(); }
        else ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
        if (dark && !back && node.kind !== 'skill') { ctx.globalAlpha = alpha * 0.8; ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(p.x, p.y, r * 0.38, 0, Math.PI * 2); ctx.fill(); }
        if (node.pinned && !back) { ctx.globalAlpha = alpha * 0.7; ctx.lineWidth = 0.9; ctx.strokeStyle = color; ctx.beginPath(); ctx.arc(p.x, p.y, r + 3, 0, Math.PI * 2); ctx.stroke(); }
        hitTargets.push({ ...p, r: Math.max(9, r + 5), type: 'node' });
      }
      // 选中 / 悬停：准星 + 引线标签
      for (const p of pts) {
        const node = p.node, isSel = selected === node, isHover = hovered === node.id && !isSel;
        if (!isSel && !isHover) continue;
        const color = tones[groupById.get(node.groupId).sn.tone];
        const R = isSel ? 11 : 8; ctx.globalAlpha = isSel ? 0.95 : 0.6; ctx.strokeStyle = color; ctx.lineWidth = 1.1;
        ctx.beginPath(); ctx.arc(p.x, p.y, R, 0, Math.PI * 2); ctx.stroke();
        if (!isSel) continue;
        ctx.beginPath();
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { ctx.moveTo(p.x + dx * (R - 3), p.y + dy * (R - 3)); ctx.lineTo(p.x + dx * (R + 5), p.y + dy * (R + 5)); }
        ctx.stroke();
        const label = Array.from(node.title || '').slice(0, 16).join('') + ((node.title || '').length > 16 ? '…' : '');
        ctx.font = `12px ${SANS}`; const tw = ctx.measureText(label).width;
        const right = p.x + 40 + tw < width - 8, ex = right ? p.x + 28 : p.x - 28, ey = Math.max(16, p.y - 24);
        ctx.globalAlpha = 0.7; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(p.x + (right ? 8 : -8), p.y - 8); ctx.lineTo(ex, ey); ctx.lineTo(ex + (right ? 10 : -10), ey); ctx.stroke();
        const lx = right ? ex + 14 : ex - 14 - tw;
        ctx.globalAlpha = 1; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.lineWidth = 4; ctx.strokeStyle = surface; ctx.strokeText(label, lx, ey);
        ctx.fillStyle = ink; ctx.fillText(label, lx, ey);
      }
      // 主题标签：贴在星团外沿、沿球心向外，避免互相压住
      const labels = [];
      ctx.textBaseline = 'middle';
      for (const hub of [...hubs].sort((a, b) => b.z - a.z)) {
        if (hub.z < -0.05) continue;
        const group = hub.group, color = tones[group.sn.tone], active = zone === group.id || selected?.groupId === group.id;
        const dx = hub.x - ox, dy = hub.y - oy, len = Math.hypot(dx, dy) || 1;
        const off = radius * spread * hub.scale * 0.75 + 12;
        const name = group.name.length > 9 ? group.name.slice(0, 9) + '…' : group.name, count = String(group.nodes.length);
        ctx.font = `${active ? 600 : 500} 12px ${SANS}`; const nw = ctx.measureText(name).width;
        ctx.font = `11px ${MONO}`; const cw = ctx.measureText(count).width;
        const w = 12 + nw + 6 + cw, h = 18;
        let lx = hub.x + dx / len * off, ly = hub.y + dy / len * off;
        lx = dx >= 0 ? lx : lx - w; ly -= h / 2;
        lx = Math.max(6, Math.min(width - w - 6, lx)); ly = Math.max(6, Math.min(height - h - 6, ly));
        if (labels.some(b => lx < b.x + b.w + 4 && lx + w + 4 > b.x && ly < b.y + b.h + 2 && ly + h + 2 > b.y)) continue;
        labels.push({ x: lx, y: ly, w, h });
        const fade = appear * Math.min(1, (hub.z + 0.05) * 5) * (selected && !active ? 0.45 : 1);
        ctx.globalAlpha = fade; ctx.fillStyle = color; ctx.beginPath(); ctx.arc(lx + 4, ly + h / 2, 3, 0, Math.PI * 2); ctx.fill();
        ctx.font = `${active ? 600 : 500} 12px ${SANS}`; ctx.lineJoin = 'round'; ctx.lineWidth = 4; ctx.strokeStyle = surface;
        ctx.strokeText(name, lx + 12, ly + h / 2); ctx.fillStyle = ink; ctx.globalAlpha = fade * (active ? 1 : 0.85); ctx.fillText(name, lx + 12, ly + h / 2);
        ctx.font = `11px ${MONO}`; ctx.strokeText(count, lx + 18 + nw, ly + h / 2 + 1); ctx.fillStyle = muted; ctx.fillText(count, lx + 18 + nw, ly + h / 2 + 1);
        hitTargets.push({ x: lx + w / 2, y: ly + h / 2, z: 2, rect: { x: lx - 4, y: ly - 3, w: w + 8, h: h + 6 }, group, type: 'group' });
      }
      ctx.globalAlpha = 1; ctx.textBaseline = 'alphabetic';
      hitTargets.sort((a, b) => a.z - b.z);
      if (moving()) requestPaint(); else lastTime = 0;
    }

    function resize() {
      width = Math.max(1, viewport.clientWidth); height = Math.max(1, viewport.clientHeight);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); requestPaint();
    }
    const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(viewport);
    const themeObserver = new MutationObserver(requestPaint); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    function dispose() {
      if (disposed) return; disposed = true; cancelAnimationFrame(frame); clearTimeout(searchTimer);
      resizeObserver.disconnect(); themeObserver.disconnect(); detachObserver.disconnect(); document.removeEventListener('visibilitychange', visibility);
    }
    const detachObserver = new MutationObserver(() => { if (!root.isConnected) dispose(); });
    detachObserver.observe(body, { childList: true }); if (body.parentElement) detachObserver.observe(body.parentElement, { childList: true });
    function visibility() { if (document.hidden) { cancelAnimationFrame(frame); frame = 0; lastTime = 0; } else requestPaint(); }
    document.addEventListener('visibilitychange', visibility);
    const locate = event => { const r = canvas.getBoundingClientRect(); return { x: event.clientX - r.left, y: event.clientY - r.top }; };
    const pick = p => [...hitTargets].reverse().find(t => t.rect ? (p.x >= t.rect.x && p.x <= t.rect.x + t.rect.w && p.y >= t.rect.y && p.y <= t.rect.y + t.rect.h) : Math.hypot(p.x - t.x, p.y - t.y) < t.r);
    const setZoom = value => { anim = null; zoom = Math.max(0.6, Math.min(2.6, value)); touch(); requestPaint(); };
    const resetView = () => { touch(); animateTo(0.35, -0.2, 1); };
    const hideTip = () => { q('.sn-tip').classList.add('gone'); };
    function showHover(hit, p) {
      const tip = q('.sn-hover'); tip.replaceChildren(); tip.hidden = !hit;
      if (!hit) return;
      if (hit.type === 'node') {
        const node = hit.node, group = groupById.get(node.groupId), t = timeOf(node);
        const head = text('div', '', 'sn-hover-head'); head.style.setProperty('--zc', toneVar(node));
        head.append(text('i', '', node.kind === 'skill' ? 'sn-swatch sq' : 'sn-swatch'), text('span', node.kind === 'skill' ? '技能' : group.name));
        if (t) head.append(text('time', relative(t)));
        tip.append(head, text('p', (node.title || '').slice(0, 120)));
      } else {
        tip.append(text('p', `${hit.group.name} · ${hit.group.nodes.length} 条`), text('small', '点击只看这个主题'));
      }
      tip.style.left = Math.min(width - 270, Math.max(8, p.x + 16)) + 'px'; tip.style.top = Math.max(8, Math.min(height - 90, p.y - 12)) + 'px';
    }
    canvas.onpointerdown = event => {
      if (event.button !== 0) return;
      canvas.focus({ preventScroll: true }); canvas.setPointerCapture(event.pointerId);
      const p = locate(event); pointers.set(event.pointerId, p); anim = null; vyaw = vpitch = 0; touch(); hideTip();
      if (pointers.size === 1) gesture = { start: p, last: p, lastT: now(), moved: false };
      else { gesture.moved = true; const [a, b] = [...pointers.values()]; gesture.distance = Math.hypot(a.x - b.x, a.y - b.y); }
      canvas.classList.add('dragging'); q('.sn-hover').hidden = true;
    };
    canvas.onpointermove = event => {
      const p = locate(event);
      if (!pointers.has(event.pointerId)) {
        const hit = pick(p), id = hit?.node?.id || (hit?.group ? 'group:' + hit.group.id : null);
        if (hovered !== id) { hovered = id; showHover(hit, p); canvas.style.cursor = hit ? 'pointer' : ''; requestPaint(); }
        else if (hit) showHover(hit, p);
        return;
      }
      pointers.set(event.pointerId, p); touch();
      if (pointers.size > 1) {
        const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (gesture.distance > 0) setZoom(zoom * distance / gesture.distance); gesture.distance = distance; gesture.moved = true; return;
      }
      if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 5) gesture.moved = true;
      if (gesture.moved) {
        const dx = p.x - gesture.last.x, dy = p.y - gesture.last.y, dt = Math.max(1, now() - gesture.lastT);
        yaw += dx * 0.007; pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch + dy * 0.007));
        vyaw = dx * 0.007 / dt; vpitch = dy * 0.007 / dt; requestPaint();
      }
      gesture.last = p; gesture.lastT = now();
    };
    const endPointer = event => {
      if (!pointers.has(event.pointerId)) return;
      const click = event.type === 'pointerup' && pointers.size === 1 && !gesture.moved;
      if (now() - (gesture?.lastT || 0) > 80) vyaw = vpitch = 0; // 停住再松手就不甩
      pointers.delete(event.pointerId); if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      if (click) {
        const hit = pick(locate(event));
        if (hit?.type === 'node') choose(hit.node);
        else if (hit) { zone = hit.group.id; applyFilters(); focusPosition(hit.group.position); }
        else if (selected) { selected = null; showDetail(null); renderList(); }
      }
      if (pointers.size) { const p = [...pointers.values()][0]; gesture = { start: p, last: p, lastT: now(), moved: true }; } else { gesture = null; canvas.classList.remove('dragging'); }
      touch(); requestPaint();
    };
    canvas.onpointerup = endPointer; canvas.onpointercancel = endPointer; canvas.onlostpointercapture = endPointer;
    canvas.onpointerleave = () => { if (hovered) { hovered = null; q('.sn-hover').hidden = true; canvas.style.cursor = ''; touch(); requestPaint(); } };
    canvas.addEventListener('wheel', event => { event.preventDefault(); hideTip(); setZoom(zoom * Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.002)); }, { passive: false });
    canvas.onkeydown = event => {
      if (event.key === 'Escape' && selected) { event.preventDefault(); selected = null; showDetail(null); renderList(); requestPaint(); return; }
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', 'Home'].includes(event.key)) return;
      event.preventDefault(); anim = null; touch(); hideTip();
      if (event.key === 'ArrowLeft') yaw -= 0.12; if (event.key === 'ArrowRight') yaw += 0.12;
      if (event.key === 'ArrowUp') pitch = Math.max(-Math.PI / 2, pitch - 0.12); if (event.key === 'ArrowDown') pitch = Math.min(Math.PI / 2, pitch + 0.12);
      if (['+', '='].includes(event.key)) setZoom(zoom * 1.15); if (event.key === '-') setZoom(zoom / 1.15);
      if (event.key === 'Home') resetView(); else requestPaint();
    };
    const spinButton = q('[data-view="spin"]');
    const syncSpin = () => {
      spinButton.setAttribute('aria-pressed', String(spin)); spinButton.title = spin ? '自动旋转：开（点一下停）' : '自动旋转：关（点一下开）';
      spinButton.innerHTML = spin ? (ico('pause', 14) || 'Ⅱ') : (ico('play', 14) || '▶');
    };
    syncSpin();
    root.querySelectorAll('[data-view]').forEach(button => {
      button.onclick = () => {
        const v = button.dataset.view;
        if (v === 'spin') { spin = !spin; syncSpin(); lastInput = 0; requestPaint(); }
        else if (v === 'reset') resetView();
        else { touch(); animateTo(yaw, pitch, Math.max(0.6, Math.min(2.6, zoom * (v === 'in' ? 1.2 : 1 / 1.2)))); }
      };
    });
    root.querySelectorAll('[data-kind]').forEach(button => { button.onclick = () => { kind = button.dataset.kind; zone = ''; applyFilters(); }; });
    search.oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { query = search.value.trim().toLocaleLowerCase(); applyFilters(); }, 100); };
    q('[data-page="prev"]').onclick = () => { page--; renderList(); };
    q('[data-page="next"]').onclick = () => { page++; renderList(); };
    showDetail(null); applyFilters(); resize();
    setTimeout(hideTip, 6000);
    return dispose;
  };
})();
