/* AgentChat 3.0 用量与额度面板（platform-ui/usage-panel.js）
 * 支持两种视角（同一组件渲染）：
 *   1. owner-ledger（机主本机账本）：完整按天/按工具/按角色/按房间统计
 *   2. relay-summary（副指挥/手机端中继摘要）：仅展示按天×工具汇总、Codex 额度曲线与角色排名，无房间名
 */
(() => {
  'use strict';

  const TOOLS = [
    { key: 'claude', label: 'Claude Code', cssVar: '--up-s1' },
    { key: 'codex', label: 'Codex', cssVar: '--up-s2' },
    { key: 'deepseek', label: 'DeepSeek', cssVar: '--up-s3' },
    { key: 'gemini', label: 'Gemini', cssVar: '--up-s4' },
  ];

  const ROLE_LABELS = {
    lead: '主控架构师',
    'worker-strong': '强执行师',
    'worker-light': '轻量执行师',
    reviewer: '质量审查官',
    supervisor: '巡检监工',
    backup: '备用接力',
    worker: '执行成员',
  };

  const state = {
    range: '7d',
    chartMode: 'chart', // 'chart' | 'table'
    hostId: '',
    // #5：默认只看自己的工作流；friend = 好友工作室（可再按 owner 精确到某位好友 / 某个工作室）
    scope: 'self',
    owner: '',
    loading: false,
    error: '',
    data: null,
    localMeta: null,
    friendRelay: null,
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function fmtTok(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${Math.round(num / 100) / 10}K`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
    return String(Math.round(num));
  }

  function fmtHm(ts) {
    const n = Number(ts) || 0;
    if (!n) return '--:--';
    const d = new Date(n);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function platformHeaders() {
    const tok = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    return tok ? { authorization: `Bearer ${tok}` } : {};
  }

  function scopeQuery() {
    if (state.scope === 'friend' && String(state.owner || '').startsWith('relay:')) return '&scope=friend';
    const sc = state.scope === 'friend' && state.owner ? 'owner' : state.scope;
    return `&scope=${encodeURIComponent(sc)}${sc === 'owner' ? `&owner=${encodeURIComponent(state.owner)}` : ''}`;
  }

  async function tryFetchOwnerSummary(range) {
    // 1. 优先复用 collab-studio.js 已建立的本地引擎通道
    if (typeof window.__agentChatCollabUsageSummary === 'function') {
      const res = await window.__agentChatCollabUsageSummary(range, scopeQuery());
      if (res && res.ok && res.view === 'owner-ledger') return res;
    }

    // 2. 独立尝试本地绑定与当前源 /api/collab/usage/summary
    const urls = [];
    try {
      const desktopBridge = await window.AgentChatDesktop?.collabBridge?.();
      if (desktopBridge?.ok && desktopBridge.baseUrl && desktopBridge.token) {
        urls.push({
          url: `${String(desktopBridge.baseUrl).replace(/\/+$/, '')}/api/collab/usage/summary?range=${encodeURIComponent(range)}${scopeQuery()}`,
          headers: { authorization: `Bearer ${desktopBridge.token}` },
        });
      }
    } catch { /* ignore */ }
    try {
      const raw = localStorage.getItem('agent-chat-local-bots-v1') || sessionStorage.getItem('agent-chat-local-bots-s') || '';
      const b = raw ? JSON.parse(raw) : null;
      if (b && b.enabled !== false && b.token) {
        urls.push({
          url: `http://127.0.0.1:3323/api/collab/usage/summary?range=${encodeURIComponent(range)}${scopeQuery()}`,
          headers: { authorization: `Bearer ${b.token}` },
        });
      }
    } catch { /* ignore */ }
    urls.push({
      url: `/api/collab/usage/summary?range=${encodeURIComponent(range)}${scopeQuery()}`,
      headers: platformHeaders(),
    });

    for (const item of urls) {
      try {
        const resp = await fetch(item.url, {
          method: 'GET',
          headers: item.headers,
          credentials: 'same-origin',
          signal: AbortSignal.timeout(4000),
        });
        if (!resp.ok) continue;
        const data = await resp.json().catch(() => null);
        if (data && data.ok && data.view === 'owner-ledger') return data;
      } catch { /* try next */ }
    }
    return null;
  }

  async function fetchRelaySummary(hostId = '', range = state.range) {
    const qs = new URLSearchParams();
    if (hostId) qs.set('hostId', hostId);
    if (range) qs.set('range', range);
    const q = qs.toString() ? `?${qs}` : '';
    const resp = await fetch(`/api/collab-relay/usage-summary${q}`, {
      method: 'GET',
      headers: platformHeaders(),
      credentials: 'same-origin',
      signal: AbortSignal.timeout(6000),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok) {
      throw new Error(data?.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function mergeLocalAndRelaySummary(localData, relayData) {
    if (!localData) return relayData || null;
    if (!relayData) return localData;
    const relayDaily = Array.isArray(relayData.dailyByTool) ? relayData.dailyByTool : [];
    const relayMap = new Map(relayDaily.map((r) => [r.date, r]));
    const localDaily = Array.isArray(localData.dailyByTool) ? localData.dailyByTool : [];
    const mergedDaily = (localDaily.length ? localDaily : relayDaily).map((row) => {
      const rr = localDaily.length ? relayMap.get(row.date) : null;
      if (!rr) return { ...row };
      return {
        ...row,
        claude: (Number(row.claude) || 0) + (Number(rr.claude) || 0),
        codex: (Number(row.codex) || 0) + (Number(rr.codex) || 0),
        deepseek: (Number(row.deepseek) || 0) + (Number(rr.deepseek) || 0),
        gemini: (Number(row.gemini) || 0) + (Number(rr.gemini) || 0),
        other: (Number(row.other) || 0) + (Number(rr.other) || 0),
        calls: (Number(row.calls) || 0) + (Number(rr.calls) || 0),
        totalTokens: (Number(row.totalTokens) || 0) + (Number(rr.totalTokens) || 0),
      };
    });

    const rankMap = new Map();
    for (const item of [...(localData.memberRanking || []), ...(relayData.memberRanking || [])]) {
      if (!item) continue;
      const role = String(item.role || 'worker');
      const prev = rankMap.get(role) || { role, calls: 0, totalTokens: 0 };
      prev.calls += Number(item.calls) || 0;
      prev.totalTokens += Number(item.totalTokens) || 0;
      rankMap.set(role, prev);
    }

    return {
      ...localData,
      kpis: {
        ...(localData.kpis || {}),
        todayCalls: (Number(localData.kpis?.todayCalls) || 0) + (Number(relayData.kpis?.todayCalls) || 0),
        weekRuns: (Number(localData.kpis?.weekRuns) || 0) + (Number(relayData.kpis?.weekRuns) || 0),
      },
      dailyByTool: mergedDaily,
      memberRanking: [...rankMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens),
      hasRemoteFriendData: relayDaily.some((r) => (Number(r.calls) || 0) > 0) || (Number(relayData.kpis?.todayCalls) || 0) > 0,
    };
  }

  async function loadUsageData() {
    state.loading = true;
    state.error = '';
    render();
    try {
      const ownerSel = String(state.owner || '');
      const relayHostTarget = state.scope === 'friend' && ownerSel.startsWith('relay:') ? ownerSel.slice(6) : '';
      let data = null;
      let friendRelay = null;

      if (!state.hostId) {
        const [localData, relayFriends] = await Promise.all([
          tryFetchOwnerSummary(state.range).catch(() => null),
          fetchRelaySummary('__friends__', state.range).catch(() => null),
        ]);
        friendRelay = relayFriends;
        if (localData) {
          state.localMeta = {
            scopeTotals: localData.scopeTotals || { self: { calls: 0, totalTokens: 0 }, friend: { calls: 0, totalTokens: 0 }, group: { calls: 0, totalTokens: 0 } },
            parties: Array.isArray(localData.parties) ? localData.parties : [],
          };
          if (relayHostTarget) {
            data = await fetchRelaySummary(relayHostTarget, state.range);
          } else if (state.scope === 'friend' && !ownerSel) {
            data = mergeLocalAndRelaySummary(localData, relayFriends);
          } else if (state.scope === 'all') {
            data = mergeLocalAndRelaySummary(localData, relayFriends);
          } else {
            data = localData;
          }
        }
      }
      if (!data) {
        state.localMeta = null;
        data = await fetchRelaySummary(state.hostId, state.range);
      }
      state.friendRelay = friendRelay;
      state.data = data;
      if (!state.localMeta && data?.view === 'relay-summary' && data.hostId) {
        state.hostId = data.hostId;
      }
    } catch (err) {
      state.error = err?.message || '读取用量数据失败';
    } finally {
      state.loading = false;
      render();
    }
  }

  function showTip(host, html, leftPx, topPx) {
    let tip = host.querySelector('.up-tip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'up-tip';
      host.appendChild(tip);
    }
    tip.innerHTML = html;
    tip.style.opacity = '1';
    const maxW = host.clientWidth || 320;
    tip.style.left = `${Math.max(0, Math.min(leftPx - 70, maxW - 160))}px`;
    tip.style.top = `${Math.max(4, topPx - tip.offsetHeight - 8)}px`;
  }

  function hideTip(host) {
    const tip = host.querySelector('.up-tip');
    if (tip) tip.style.opacity = '0';
  }

  function drawStackedBars(host, rows = []) {
    if (!host) return;
    if (!rows.length) {
      host.innerHTML = '<div class="up-empty">选定时间范围内暂无调用记录</div>';
      return;
    }
    const W = 640;
    const H = 178;
    const pl = 34;
    const pr = 78;
    const pt = 10;
    const pb = 22;
    const totals = rows.map((r) => TOOLS.reduce((s, t) => s + (Number(r[t.key]) || 0), 0));
    const maxVal = Math.max(8, Math.ceil(Math.max(...totals, 4) * 1.18 / 4) * 4);
    const bw = (W - pl - pr) / rows.length;
    const barW = Math.min(22, Math.max(6, bw - 6));
    const y = (v) => pt + (H - pt - pb) * (1 - v / maxVal);

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每天调用次数，按工具堆叠；可切到表查看具体数值">`;
    [0, Math.round(maxVal * 0.33), Math.round(maxVal * 0.66), maxVal].forEach((g) => {
      svg += `<line x1="${pl}" x2="${W - pr}" y1="${y(g)}" y2="${y(g)}" stroke="var(--up-grid)"/>`;
      svg += `<text x="${pl - 6}" y="${y(g) + 3.5}" font-size="10" text-anchor="end" fill="var(--airy-ink-muted)">${g}</text>`;
    });

    const stepLabel = rows.length > 16 ? 4 : (rows.length > 9 ? 2 : 1);
    rows.forEach((row, i) => {
      const x = pl + i * bw + (bw - barW) / 2;
      const nonZeroTools = TOOLS.filter((t) => (Number(row[t.key]) || 0) > 0);
      let acc = 0;
      let lastLabelY = Infinity;
      nonZeroTools.forEach((tool, idx) => {
        const val = Number(row[tool.key]) || 0;
        const y0 = y(acc);
        const y1 = y(acc + val);
        acc += val;
        const gap = idx === 0 ? 0 : 2;
        const h = Math.max(1, y0 - y1 - gap);
        const isTop = idx === nonZeroTools.length - 1;
        if (isTop) {
          const r = Math.min(3, barW / 2, h / 2);
          svg += `<path d="M${x} ${y1 + h} V${y1 + r} Q${x} ${y1} ${x + r} ${y1} H${x + barW - r} Q${x + barW} ${y1} ${x + barW} ${y1 + r} V${y1 + h} Z" fill="var(${tool.cssVar})"/>`;
        } else {
          svg += `<rect x="${x}" y="${y1}" width="${barW}" height="${h}" fill="var(${tool.cssVar})"/>`;
        }
        if (i === rows.length - 1) {
          const ly = Math.min((y0 + y1) / 2 + 3, lastLabelY - 11);
          lastLabelY = ly;
          svg += `<text x="${x + barW + 6}" y="${ly}" font-size="10" fill="var(--airy-ink-secondary)">${esc(tool.label)}</text>`;
        }
      });
      if (i % stepLabel === 0 || i === rows.length - 1) {
        svg += `<text x="${x + barW / 2}" y="${H - 5}" font-size="10" text-anchor="middle" fill="var(--airy-ink-muted)">${esc(row.label || row.date.slice(5))}</text>`;
      }
      svg += `<rect class="up-hit" data-i="${i}" x="${pl + i * bw}" y="${pt}" width="${bw}" height="${H - pt - pb}" fill="transparent" style="cursor:pointer"/>`;
    });

    host.innerHTML = `${svg}</svg>`;
    const popTip = (hit) => {
      const i = Number(hit.dataset.i);
      const row = rows[i];
      if (!row) return;
      const box = host.getBoundingClientRect();
      const hb = hit.getBoundingClientRect();
      hit.setAttribute('fill', 'color-mix(in srgb, var(--airy-ink) 7%, transparent)');
      const lines = TOOLS.map((t) => (
        `<div><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:var(${t.cssVar});margin-right:5px"></i>${esc(t.label)}</span><span>${Number(row[t.key]) || 0}</span></div>`
      )).join('') + (Number(row.other) > 0 ? `<div><span>其他</span><span>${Number(row.other)}</span></div>` : '');
      showTip(
        host,
        `<b>${esc(row.date)} · ${Number(row.calls) || 0} 次 (${fmtTok(row.totalTokens || 0)} tok)</b>${lines}`,
        hb.left - box.left + hb.width / 2,
        hb.top - box.top + 22,
      );
    };
    host.querySelectorAll('.up-hit').forEach((hit) => {
      hit.addEventListener('mouseenter', () => popTip(hit));
      hit.addEventListener('click', () => popTip(hit));
      hit.addEventListener('mouseleave', () => {
        hit.setAttribute('fill', 'transparent');
        hideTip(host);
      });
    });
  }

  function drawQuotaCurve(host, points = []) {
    if (!host) return;
    const valid = points.filter((p) => p && (p.weekRemaining !== null && p.weekRemaining !== undefined || p.window5hRemaining !== null && p.window5hRemaining !== undefined));
    if (!valid.length) {
      host.innerHTML = '<div class="up-empty">暂无 Codex 历史额度采样曲线（每 10 分钟采样一次）</div>';
      return;
    }
    const W = 640;
    const H = 128;
    const pl = 34;
    const pr = 16;
    const pt = 12;
    const pb = 22;
    const x = (i) => (valid.length === 1 ? (W - pl - pr) / 2 + pl : pl + (W - pl - pr) * i / (valid.length - 1));
    const y = (v) => pt + (H - pt - pb) * (1 - Math.max(0, Math.min(100, v)) / 100);
    const valOf = (p) => (p.weekRemaining != null ? p.weekRemaining : p.window5hRemaining);

    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Codex 剩余额度变化曲线">`;
    [0, 50, 100].forEach((g) => {
      svg += `<line x1="${pl}" x2="${W - pr}" y1="${y(g)}" y2="${y(g)}" stroke="var(--up-grid)"/>`;
      svg += `<text x="${pl - 6}" y="${y(g) + 3.5}" font-size="10" text-anchor="end" fill="var(--airy-ink-muted)">${g}%</text>`;
    });
    svg += `<line x1="${pl}" x2="${W - pr}" y1="${y(20)}" y2="${y(20)}" stroke="var(--up-warn)" stroke-dasharray="3 3" opacity="0.8"/>`;
    svg += `<text x="${pl + 4}" y="${y(20) - 5}" font-size="10" fill="var(--up-warn)">20% 偏低提醒线</text>`;

    if (valid.length > 1) {
      svg += `<polyline fill="none" stroke="var(--up-s2)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${valid.map((p, i) => `${x(i)},${y(valOf(p))}`).join(' ')}"/>`;
    }
    const lastIdx = valid.length - 1;
    const lastV = valOf(valid[lastIdx]);
    svg += `<circle cx="${x(lastIdx)}" cy="${y(lastV)}" r="4" fill="var(--up-s2)" stroke="var(--airy-surface-solid)" stroke-width="2"/>`;
    svg += `<text x="${Math.max(pl + 24, x(lastIdx) - 8)}" y="${Math.max(12, y(lastV) - 8)}" font-size="11" font-weight="600" text-anchor="end" fill="var(--airy-ink)">${lastV}%</text>`;

    const labelIdxs = valid.length <= 2 ? [0, valid.length - 1] : [0, Math.floor((valid.length - 1) / 2), valid.length - 1];
    [...new Set(labelIdxs)].forEach((idx, pos, arr) => {
      const anchor = pos === 0 ? 'start' : (pos === arr.length - 1 ? 'end' : 'middle');
      svg += `<text x="${x(idx)}" y="${H - 5}" font-size="10" text-anchor="${anchor}" fill="var(--airy-ink-muted)">${esc(valid[idx].label || fmtHm(valid[idx].at))}</text>`;
    });

    svg += `<line id="up-q-xh" y1="${pt}" y2="${H - pb}" stroke="var(--airy-ink-muted)" stroke-width="1" opacity="0"/>`;
    svg += `<circle id="up-q-xd" r="4" fill="var(--up-s2)" stroke="var(--airy-surface-solid)" stroke-width="2" opacity="0"/>`;
    svg += `<rect id="up-q-hit" x="${pl}" y="0" width="${W - pl}" height="${H}" fill="transparent" style="cursor:crosshair"/>`;
    host.innerHTML = `${svg}</svg>`;

    const svgEl = host.querySelector('svg');
    const xh = svgEl.querySelector('#up-q-xh');
    const xd = svgEl.querySelector('#up-q-xd');
    const hit = svgEl.querySelector('#up-q-hit');
    const onMove = (clientX) => {
      const b = svgEl.getBoundingClientRect();
      const sx = (clientX - b.left) * W / Math.max(1, b.width);
      const i = valid.length === 1
        ? 0
        : Math.max(0, Math.min(valid.length - 1, Math.round((sx - pl) / ((W - pl - pr) / (valid.length - 1)))));
      const ptObj = valid[i];
      const v = valOf(ptObj);
      xh.setAttribute('x1', x(i));
      xh.setAttribute('x2', x(i));
      xh.setAttribute('opacity', '0.6');
      xd.setAttribute('cx', x(i));
      xd.setAttribute('cy', y(v));
      xd.setAttribute('opacity', '1');
      showTip(
        host,
        `<b>${esc(ptObj.label || fmtHm(ptObj.at))}</b>`
          + (ptObj.weekRemaining != null ? `<div><span>本周剩余</span><span>${ptObj.weekRemaining}%</span></div>` : '')
          + (ptObj.window5hRemaining != null ? `<div><span>5 小时剩余</span><span>${ptObj.window5hRemaining}%</span></div>` : ''),
        x(i) * b.width / W,
        y(v) * b.height / H,
      );
    };
    hit.addEventListener('mousemove', (e) => onMove(e.clientX));
    hit.addEventListener('click', (e) => onMove(e.clientX));
    hit.addEventListener('mouseleave', () => {
      xh.setAttribute('opacity', '0');
      xd.setAttribute('opacity', '0');
      hideTip(host);
    });
  }

  function renderKpiCard({ label, value, unit = '', percent = null }) {
    const isLow = percent !== null && percent !== undefined && Number(percent) < 20;
    return `
      <div class="up-tile ${isLow ? 'is-low' : ''}">
        <div class="up-tile-top">
          <small>${esc(label)}</small>
          ${isLow ? '<span class="up-low-tag">偏低</span>' : ''}
        </div>
        <div class="up-tile-val">
          <b>${esc(value)}</b>${unit ? `<em>${esc(unit)}</em>` : ''}
        </div>
      </div>
    `;
  }

  function render() {
    const root = document.getElementById('usage-panel-root');
    if (!root) return;

    if (state.loading && !state.data) {
      root.innerHTML = '<div class="up-wrap"><div class="up-card"><div class="up-empty">正在读取用量账本与额度数据…</div></div></div>';
      return;
    }

    if (state.error && !state.data) {
      root.innerHTML = `<div class="up-wrap"><div class="up-card"><div class="up-empty">⚠️ ${esc(state.error)}</div></div></div>`;
      return;
    }

    const d = state.data || {};
    const isRelay = d.view === 'relay-summary';
    const hasScopeTabs = Boolean(state.localMeta || d.scopeTotals);
    const isSpecificRelayFriend = Boolean(state.localMeta && isRelay);
    const isStale = Boolean(isRelay && d.stale);
    const k = d.kpis || {};
    const c5 = k.codex5hRemaining;
    const c7 = k.codexWeekRemaining;
    const dailyRows = Array.isArray(d.dailyByTool) ? d.dailyByTool : [];
    const ranking = Array.isArray(d.memberRanking) ? d.memberRanking : [];
    const maxRankCalls = Math.max(1, ...ranking.map((x) => Number(x.calls) || 0));

    const viewBadgeText = isSpecificRelayFriend
      ? `好友工作室（${d.hostName || d.hostId}）· 更新于 ${fmtHm(d.asOf)}${isStale ? ' · 已超30分钟未更新' : ''}`
      : isRelay
        ? `机主${d.hostName ? `（${d.hostName}）` : ''}摘要 · 更新于 ${fmtHm(d.asOf)}${isStale ? ' · 已超30分钟未更新' : ''}`
        : d.hasRemoteFriendData
          ? '本机账本 + 好友共享汇总'
          : '本机账本';

    const hostSelectorHtml = !state.localMeta && isRelay && Array.isArray(d.hosts) && d.hosts.length > 1
      ? `<select class="up-host-select" id="up-host-select">${d.hosts.map((h) => `<option value="${esc(h.hostId)}" ${h.hostId === d.hostId ? 'selected' : ''}>机主：${esc(h.hostName || h.hostId)}</option>`).join('')}</select>`
      : '';

    const legendHtml = TOOLS.map((t) => `<span><i style="background:var(${t.cssVar})"></i>${esc(t.label)}</span>`).join('');

    const tableRowsHtml = [...dailyRows].reverse().map((r) => `
      <tr>
        <td>${esc(r.date)}</td>
        <td>${Number(r.claude) || 0}</td>
        <td>${Number(r.codex) || 0}</td>
        <td>${Number(r.deepseek) || 0}</td>
        <td>${Number(r.gemini) || 0}</td>
        <td>${Number(r.calls) || 0}</td>
        <td>${esc(fmtTok(r.totalTokens || 0))}</td>
      </tr>
    `).join('');

    const rankHtml = ranking.length
      ? ranking.slice(0, 8).map((item) => {
          const pct = Math.max(4, Math.round(((Number(item.calls) || 0) / maxRankCalls) * 100));
          const roleText = ROLE_LABELS[item.role] || item.role || '成员';
          return `
            <div class="up-rank-row">
              <span>${esc(roleText)}</span>
              <span class="up-rank-bar"><i style="width:${pct}%"></i></span>
              <span class="up-rank-meta">${Number(item.calls) || 0} 次 · ${esc(fmtTok(item.totalTokens || 0))} tok</span>
            </div>
          `;
        }).join('')
      : '<div class="up-empty">暂无成员角色调用统计</div>';

    // 房间下钻仅在 owner-ledger 视角可见；relay-summary 严格不显示房间明细
    const friendHostRowsHtml = (d.hasRemoteFriendData && Array.isArray(state.friendRelay?.hosts))
      ? state.friendRelay.hosts
          .filter((h) => h && !h.isSelf && (Number(h.calls) || 0) > 0)
          .map((h) => `<tr><td>${esc(h.hostName || h.hostId)} <span class="up-tag">好友工作室</span></td><td>${Number(h.calls) || 0}</td><td>${esc(fmtTok(h.totalTokens || 0))}</td></tr>`)
          .join('')
      : '';
    const localRoomRowsHtml = Array.isArray(d.roomBreakdown) && d.roomBreakdown.length
      ? d.roomBreakdown.map((rb) => `<tr><td>${esc(rb.roomName || rb.roomId)}${rb.studioScope && rb.studioScope !== 'self' ? ` <span class="up-tag">${rb.studioScope === 'group' ? '协作组' : '好友'}${rb.studioOwnerName && rb.studioOwnerName !== '我' ? ` · ${esc(rb.studioOwnerName)}` : ''}</span>` : ''}</td><td>${Number(rb.calls) || 0}</td><td>${esc(fmtTok(rb.totalTokens || 0))}</td></tr>`).join('')
      : '';
    const breakdownRowsHtml = state.scope === 'friend'
      ? `${friendHostRowsHtml}${localRoomRowsHtml}`
      : `${localRoomRowsHtml}${state.scope === 'all' ? friendHostRowsHtml : ''}`;
    const roomsCardHtml = !isRelay
      ? `
        <div class="up-card">
          <div class="up-chart-head"><h3>${state.scope === 'friend' ? '按好友工作室汇总' : '按协作室下钻（仅本机可见）'}</h3></div>
          ${breakdownRowsHtml
            ? `<div class="up-tablewrap"><table class="up-vtable"><thead><tr><th>${state.scope === 'friend' ? '工作室 / 来源' : '协作室'}</th><th>调用次数</th><th>Token 消耗</th></tr></thead><tbody>${breakdownRowsHtml}</tbody></table></div>`
            : '<div class="up-empty">暂无按协作室汇总记录</div>'}
        </div>
      `
      : '';

    const scopeTotals = d.scopeTotals || state.localMeta?.scopeTotals || null;
    const parties = Array.isArray(d.parties) ? d.parties : (state.localMeta?.parties || []);
    const remoteFriendHosts = Array.isArray(state.friendRelay?.hosts)
      ? state.friendRelay.hosts.filter((h) => h && !h.isSelf)
      : [];
    const remoteFriendCalls = remoteFriendHosts.reduce((a, h) => a + (Number(h.calls) || 0), 0);
    const remoteFriendTokens = remoteFriendHosts.reduce((a, h) => a + (Number(h.totalTokens) || 0), 0);
    const scopeTip = (key) => {
      if (!scopeTotals) return '';
      const t = key === 'friend'
        ? {
            calls: (scopeTotals.friend?.calls || 0) + (scopeTotals.group?.calls || 0) + remoteFriendCalls,
            totalTokens: (scopeTotals.friend?.totalTokens || 0) + (scopeTotals.group?.totalTokens || 0) + remoteFriendTokens,
          }
        : key === 'all'
          ? {
              calls: ['self', 'friend', 'group'].reduce((a, k2) => a + (scopeTotals[k2]?.calls || 0), 0) + remoteFriendCalls,
              totalTokens: ['self', 'friend', 'group'].reduce((a, k2) => a + (scopeTotals[k2]?.totalTokens || 0), 0) + remoteFriendTokens,
            }
          : scopeTotals.self || { calls: 0, totalTokens: 0 };
      return `<small>${Number(t.calls) || 0} 次 · ${esc(fmtTok(t.totalTokens || 0))}</small>`;
    };
    const ownerOptionsHtml = [
      ...remoteFriendHosts.map((h) => `<option value="relay:${esc(h.hostId)}" ${`relay:${h.hostId}` === state.owner ? 'selected' : ''}>${esc(h.hostName || h.hostId)} · 好友工作室（${Number(h.calls) || 0} 次 · ${esc(fmtTok(h.totalTokens || 0))}）</option>`),
      ...parties.map((p) => `<option value="${esc(p.id)}" ${p.id === state.owner ? 'selected' : ''}>${esc(p.name || p.id)}${p.scope === 'group' ? ' · 协作组' : ' · 本机好友'}（${Number(p.calls) || 0} 次）</option>`),
    ].join('');
    const scopeBarHtml = !hasScopeTabs
      ? '<p class="up-scope-note">中继摘要只包含<b>机主自己工作室、自己发起</b>的调用，好友工作室的消耗不会混进来，也不透出好友名字。</p>'
      : `
      <div class="up-scope" role="tablist" aria-label="用量归属">
        <button type="button" role="tab" data-up-scope="self" aria-selected="${state.scope === 'self'}"><b>我的工作流</b>${scopeTip('self')}</button>
        <button type="button" role="tab" data-up-scope="all" aria-selected="${state.scope === 'all'}"><b>全部工作室</b>${scopeTip('all')}</button>
        <button type="button" role="tab" data-up-scope="friend" aria-selected="${state.scope === 'friend'}"><b>好友工作室</b>${scopeTip('friend')}</button>
        ${state.scope === 'friend' ? `<select class="up-owner-select" id="up-owner-select" aria-label="按好友或工作室筛选"><option value="">全部好友 / 协作组</option>${ownerOptionsHtml}</select>` : ''}
      </div>
      <p class="up-scope-note">${state.scope === 'self'
        ? '只统计<b>你自己的工作室、由你发起</b>的调用。好友在你工作室里跑的、你在好友工作室里用的，都不算进来。'
        : state.scope === 'all'
          ? '包含你自己的工作流，以及好友 / 协作组工作室产生的全部调用。'
          : '只看<b>好友工作室或协作组</b>产生的消耗（含好友机器上的共享协作室，已汇总脱敏）：方便看清每条工作流的模型耗费。'}</p>`;

    root.innerHTML = `
      <div class="up-wrap">
        ${scopeBarHtml}
        <div class="up-head">
          <div class="up-view-bar">
            <span class="up-view-pill ${isRelay ? (isStale ? 'is-stale' : '') : 'is-owner'}">${esc(viewBadgeText)}</span>
            ${hostSelectorHtml}
          </div>
          ${(!isRelay || isSpecificRelayFriend) ? `
            <div class="up-seg" role="group" aria-label="统计周期">
              <button type="button" data-up-range="7d" aria-pressed="${state.range === '7d'}">近 7 天</button>
              <button type="button" data-up-range="14d" aria-pressed="${state.range === '14d'}">近 14 天</button>
              <button type="button" data-up-range="30d" aria-pressed="${state.range === '30d'}">近 30 天</button>
            </div>
          ` : ''}
        </div>

        <div class="up-tiles">
          ${renderKpiCard({ label: 'Codex 5 小时剩余', value: c5 != null ? `${c5}%` : '--', percent: c5 })}
          ${renderKpiCard({ label: 'Codex 本周剩余', value: c7 != null ? `${c7}%` : '--', percent: c7 })}
          ${renderKpiCard({ label: '今天调用', value: String(Number(k.todayCalls) || 0), unit: '次' })}
          ${renderKpiCard({ label: '本周协作', value: String(Number(k.weekRuns) || 0), unit: '轮' })}
        </div>

        <div class="up-card">
          <div class="up-chart-head">
            <h3>每天调用次数（按工具）</h3>
            <div class="up-legend">${legendHtml}</div>
            <div class="up-seg" role="group" aria-label="切换图表或表格视图">
              <button type="button" data-up-viz="chart" aria-pressed="${state.chartMode === 'chart'}">图</button>
              <button type="button" data-up-viz="table" aria-pressed="${state.chartMode === 'table'}">表</button>
            </div>
          </div>
          <div class="up-viz" id="up-bars-host" ${state.chartMode === 'table' ? 'hidden' : ''}></div>
          <div class="up-tablewrap" id="up-bars-table" ${state.chartMode === 'chart' ? 'hidden' : ''}>
            <table class="up-vtable">
              <thead><tr><th>日期</th><th>Claude Code</th><th>Codex</th><th>DeepSeek</th><th>Gemini</th><th>合计</th><th>Token</th></tr></thead>
              <tbody>${tableRowsHtml || '<tr><td colspan="7" style="text-align:center;">暂无记录</td></tr>'}</tbody>
            </table>
          </div>
        </div>

        <div class="up-card">
          <div class="up-chart-head"><h3>Codex 本周剩余额度 %</h3></div>
          <div class="up-viz" id="up-quota-host"></div>
        </div>

        <div class="${!isRelay ? 'up-grid-two' : ''}">
          <div class="up-card">
            <div class="up-chart-head"><h3>成员角色调用排行</h3></div>
            <div class="up-rank-list">${rankHtml}</div>
          </div>
          ${roomsCardHtml}
        </div>
      </div>
    `;

    drawStackedBars(document.getElementById('up-bars-host'), dailyRows);
    drawQuotaCurve(document.getElementById('up-quota-host'), Array.isArray(d.quotaCurve) ? d.quotaCurve : []);

    root.querySelectorAll('[data-up-range]').forEach((btn) => {
      btn.onclick = () => {
        const next = btn.getAttribute('data-up-range');
        if (next && next !== state.range) {
          state.range = next;
          loadUsageData();
        }
      };
    });
    root.querySelectorAll('[data-up-viz]').forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.getAttribute('data-up-viz');
        if (!mode || mode === state.chartMode) return;
        state.chartMode = mode;
        const barsEl = document.getElementById('up-bars-host');
        const tblEl = document.getElementById('up-bars-table');
        if (barsEl) barsEl.hidden = mode === 'table';
        if (tblEl) tblEl.hidden = mode !== 'table';
        root.querySelectorAll('[data-up-viz]').forEach((b) => {
          b.setAttribute('aria-pressed', String(b.getAttribute('data-up-viz') === mode));
        });
      };
    });
    root.querySelectorAll('[data-up-scope]').forEach((btn) => {
      btn.onclick = () => {
        const next = btn.getAttribute('data-up-scope');
        if (!next || next === state.scope) return;
        state.scope = next;
        state.owner = '';
        loadUsageData();
      };
    });
    const ownerSel = document.getElementById('up-owner-select');
    if (ownerSel) {
      ownerSel.onchange = () => {
        state.owner = ownerSel.value;
        loadUsageData();
      };
    }
    const hostSel = document.getElementById('up-host-select');
    if (hostSel) {
      hostSel.onchange = () => {
        state.hostId = hostSel.value;
        loadUsageData();
      };
    }
  }

  document.getElementById('usage-refresh-btn')?.addEventListener('click', () => {
    loadUsageData();
  });

  window.renderUsagePanel = () => loadUsageData();
})();
