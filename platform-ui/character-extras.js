/* Character Long-Term Memory & ComfyUI Gallery Bridge UI (platform-ui/character-extras.js) */
(() => {
  'use strict';

  const STYLE_ID = 'ac-char-extras-style';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.ce-dlg {
  width: min(860px, calc(100vw - 24px));
  max-height: min(88vh, 820px);
  padding: 0;
  border: 1px solid rgba(148,163,184,.28);
  border-radius: 16px;
  background: var(--bg-panel, #171923);
  color: var(--text-primary, #f1f5f9);
  box-shadow: 0 24px 64px rgba(0,0,0,.45);
  overflow: hidden;
}
.ce-dlg::backdrop { background: rgba(6,10,18,.62); backdrop-filter: blur(4px); }
.ce-shell { display: flex; flex-direction: column; max-height: min(88vh, 820px); }
.ce-hd {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid rgba(148,163,184,.16);
}
.ce-hd h3 { margin: 0; font-size: 16px; font-weight: 700; }
.ce-hd small { display: block; color: #94a3b8; font-size: 12px; margin-top: 2px; }
.ce-body { padding: 16px 18px; overflow-y: auto; display: grid; gap: 14px; }
.ce-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ce-btn {
  padding: 7px 12px; border-radius: 8px; font-size: 12.5px; cursor: pointer;
  background: rgba(148,163,184,.16); color: #f1f5f9; border: 1px solid rgba(148,163,184,.26);
}
.ce-btn:hover:not(:disabled) { background: rgba(148,163,184,.28); }
.ce-btn:disabled { opacity: .55; cursor: not-allowed; }
.ce-btn.primary { background: #4f46e5; border-color: #6366f1; color: #fff; }
.ce-btn.primary:hover:not(:disabled) { background: #4338ca; }
.ce-btn.danger { background: rgba(239,68,68,.16); border-color: rgba(239,68,68,.4); color: #fca5a5; }
.ce-input, .ce-select {
  padding: 8px 10px; border-radius: 8px; font-size: 13px;
  background: rgba(15,23,42,.72); color: #f8fafc;
  border: 1px solid rgba(148,163,184,.28);
}
.ce-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.ce-form input[type="text"] { flex: 1; min-width: 220px; }
.ce-status { font-size: 12.5px; color: #94a3b8; min-height: 18px; }
.ce-status.is-ok { color: #34d399; }
.ce-status.is-err { color: #f87171; }
.ce-mem-list { display: grid; gap: 8px; }
.ce-mem-card {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 11px 13px; border-radius: 12px;
  background: rgba(148,163,184,.07); border: 1px solid rgba(148,163,184,.18);
}
.ce-mem-card.is-pinned { border-color: rgba(245,158,11,.55); background: rgba(245,158,11,.08); }
.ce-tag { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: rgba(99,102,241,.22); color: #c7d2fe; }
.ce-tag.pin { background: rgba(245,158,11,.22); color: #fcd34d; }
.ce-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; }
.ce-pic-card {
  display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 12px;
  background: rgba(148,163,184,.07); border: 1px solid rgba(148,163,184,.18);
}
.ce-pic-card img {
  width: 100%; height: 180px; object-fit: cover; border-radius: 8px; background: rgba(15,23,42,.5);
}
.ce-pic-placeholder {
  width: 100%; height: 180px; border-radius: 8px; display: flex; align-items: center; justify-content: center;
  background: rgba(15,23,42,.55); color: #94a3b8; font-size: 12px; text-align: center; padding: 8px; box-sizing: border-box;
}
.ce-pic-name { font-size: 12px; font-weight: 600; word-break: break-all; }
.ce-pic-acts { display: flex; gap: 6px; flex-wrap: wrap; }
.ce-pic-acts .ce-btn { padding: 4px 8px; font-size: 11.5px; flex: 1; }
.ce-sec-hd { font-size: 13.5px; font-weight: 700; color: #e2e8f0; margin: 4px 0 0; }
`;
    document.head.appendChild(style);
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function callCharApi(action, body) {
    const bridge = window.AgentChatCollabBridge?.privateLocalApi;
    if (!bridge) throw new Error('此功能需要在桌面端（本机引擎在线）使用');
    const res = await bridge('/api/collab/comfy/characters/' + action, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    });
    if (!res?.ok) throw new Error(res?.error || '操作失败');
    return res;
  }

  const KIND_LABEL = { event: '剧情', relation: '关系', preference: '喜好', fact: '约定' };

  function openMemory({ botId, botName = '角色' } = {}) {
    ensureStyles();
    document.getElementById('ac-char-memory-dlg')?.remove();
    const dlg = document.createElement('dialog');
    dlg.id = 'ac-char-memory-dlg';
    dlg.className = 'ce-dlg';
    dlg.innerHTML = `
      <div class="ce-shell">
        <header class="ce-hd">
          <div>
            <h3>🧠 ${esc(botName)} · 专属长期记忆</h3>
            <small>完全独立存储在当前角色名下，绝不与小柚 / 桐子 / 椿花等其他 Bot 串记忆</small>
          </div>
          <button type="button" class="ce-btn" data-ce-close>关闭</button>
        </header>
        <div class="ce-body">
          <div class="ce-bar">
            <label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;">
              <input type="checkbox" data-mem-enabled checked> 聊天时自动召回并注入本角色长期记忆
            </label>
            <button type="button" class="ce-btn primary" data-mem-extract>✨ 从最近对话一键提炼记忆</button>
          </div>
          <div class="ce-bar" style="padding:8px 10px;border-radius:10px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);gap:10px;">
            <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;">
              <input type="checkbox" data-mem-auto> 🕒 定期自动提炼长期记忆
            </label>
            <select class="ce-select" data-mem-auto-every style="padding:4px 8px;font-size:12px;">
              <option value="6">每 6 轮对话</option>
              <option value="10" selected>每 10 轮对话</option>
              <option value="15">每 15 轮对话</option>
              <option value="20">每 20 轮对话</option>
            </select>
            <small data-mem-auto-hint style="font-size:11.5px;opacity:.72;margin-left:auto;">开启后在后台无感提炼，不阻塞聊天</small>
          </div>
          <form class="ce-form" data-mem-form>
            <select class="ce-select" data-mem-kind>
              <option value="event">重要剧情</option>
              <option value="relation">关系与好感</option>
              <option value="preference">喜好与习惯</option>
              <option value="fact">约定与设定</option>
            </select>
            <input type="text" class="ce-input" data-mem-text maxlength="220" placeholder="手动记一条（如：和琴音约定周末去海边看日落）…" required>
            <button type="submit" class="ce-btn primary">＋ 添加</button>
          </form>
          <div class="ce-status" data-ce-status>正在读取记忆…</div>
          <div class="ce-mem-list" data-mem-list></div>
        </div>
      </div>
    `;
    document.body.appendChild(dlg);

    const q = (s) => dlg.querySelector(s);
    const setStatus = (msg, kind = '') => {
      const el = q('[data-ce-status]');
      el.textContent = msg;
      el.className = 'ce-status' + (kind ? ' is-' + kind : '');
    };

    function render(data) {
      q('[data-mem-enabled]').checked = data.enabled !== false;
      const autoCb = q('[data-mem-auto]');
      const autoSel = q('[data-mem-auto-every]');
      const autoHint = q('[data-mem-auto-hint]');
      if (autoCb) autoCb.checked = Boolean(data.autoExtract);
      if (autoSel) {
        const v = String(data.autoExtractEvery || 10);
        if ([...autoSel.options].some((o) => o.value === v)) autoSel.value = v;
        autoSel.disabled = !data.autoExtract;
      }
      if (autoHint) {
        if (data.lastExtractedAt) {
          const d = new Date(data.lastExtractedAt);
          const hh = String(d.getHours()).padStart(2, '0');
          const mm = String(d.getMinutes()).padStart(2, '0');
          autoHint.textContent = `上次提炼：${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
        } else {
          autoHint.textContent = data.autoExtract ? `已开启（每 ${data.autoExtractEvery || 10} 轮后台自动提炼）` : '开启后在后台无感提炼，不阻塞聊天';
        }
      }
      const list = q('[data-mem-list]');
      list.replaceChildren();
      const items = data.items || [];
      if (!items.length) {
        list.innerHTML = '<div class="ce-mem-card"><small style="color:#94a3b8;">暂无长期记忆。点击上方「✨ 从最近对话一键提炼记忆」，或手动添加你们的关键剧情与约定。</small></div>';
        return;
      }
      items.forEach((m) => {
        const card = document.createElement('div');
        card.className = 'ce-mem-card' + (m.pinned ? ' is-pinned' : '');
        card.innerHTML = `
          <div style="flex:1;min-width:220px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
              <span class="ce-tag">${esc(KIND_LABEL[m.kind] || '记忆')}</span>
              ${m.pinned ? '<span class="ce-tag pin">📌 置顶常驻</span>' : ''}
              ${(m.tags || []).map((t) => `<span class="ce-tag" style="opacity:.75;">#${esc(t)}</span>`).join('')}
            </div>
            <div style="font-size:13px;line-height:1.5;">${esc(m.summary)}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" class="ce-btn" data-pin>${m.pinned ? '取消置顶' : '📌 置顶'}</button>
            <button type="button" class="ce-btn danger" data-del>删除</button>
          </div>
        `;
        card.querySelector('[data-pin]').onclick = async () => {
          try {
            const res = await callCharApi('memory', { id: botId, op: 'update', memoryId: m.id, pinned: !m.pinned });
            render(res);
            setStatus(m.pinned ? '已取消置顶' : '已置顶为常驻记忆（每次对话都会带上）', 'ok');
          } catch (e) { setStatus(e.message, 'err'); }
        };
        card.querySelector('[data-del]').onclick = async () => {
          try {
            const res = await callCharApi('memory', { id: botId, op: 'delete', memoryId: m.id });
            render(res);
            setStatus('已删除该条记忆', 'ok');
          } catch (e) { setStatus(e.message, 'err'); }
        };
        list.appendChild(card);
      });
    }

    q('[data-ce-close]').onclick = () => dlg.close();
    q('[data-mem-enabled]').onchange = async () => {
      try {
        const res = await callCharApi('memory', { id: botId, op: 'toggle', enabled: q('[data-mem-enabled]').checked });
        render(res);
        setStatus(res.enabled ? '已开启本角色长期记忆自动注入' : '已暂停本角色长期记忆注入', 'ok');
      } catch (e) { setStatus(e.message, 'err'); }
    };
    const saveAutoExtractConfig = async () => {
      try {
        const autoExtract = q('[data-mem-auto]').checked;
        const autoExtractEvery = Number(q('[data-mem-auto-every]').value) || 10;
        const res = await callCharApi('memory', { id: botId, op: 'autoConfig', autoExtract, autoExtractEvery });
        render(res);
        setStatus(res.autoExtract ? `✅ 已开启定期自动提炼（每 ${res.autoExtractEvery} 轮对话后台自动提炼）` : '已关闭定期自动提炼，仍可随时手动一键提炼', 'ok');
      } catch (e) { setStatus(e.message, 'err'); }
    };
    q('[data-mem-auto]').onchange = saveAutoExtractConfig;
    q('[data-mem-auto-every]').onchange = saveAutoExtractConfig;
    q('[data-mem-form]').onsubmit = async (e) => {
      e.preventDefault();
      const summary = q('[data-mem-text]').value.trim();
      if (!summary) return;
      try {
        const res = await callCharApi('memory', { id: botId, op: 'add', kind: q('[data-mem-kind]').value, summary });
        q('[data-mem-text]').value = '';
        render(res);
        setStatus(res.deduplicated ? '已合并到相似记忆中' : '✅ 已写入本角色专属长期记忆', 'ok');
      } catch (err) { setStatus(err.message, 'err'); }
    };
    q('[data-mem-extract]').onclick = async () => {
      const btn = q('[data-mem-extract]');
      btn.disabled = true;
      btn.textContent = '提炼中…';
      setStatus('正在用当前角色模型从最近对话提炼关键记忆…');
      try {
        const res = await callCharApi('memory', { id: botId, op: 'extract' });
        render(res);
        setStatus(`✅ 已提炼 ${res.extractedCount} 条关键记忆（新增 ${res.addedCount} 条，重复项已自动合并）`, 'ok');
      } catch (err) {
        setStatus(`提炼失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '✨ 从最近对话一键提炼记忆';
      }
    };

    dlg.onclose = () => dlg.remove();
    dlg.showModal();
    callCharApi('memory', { id: botId, op: 'list' })
      .then((res) => { render(res); setStatus(`共 ${res.items?.length || 0} 条专属长期记忆。`); })
      .catch((e) => setStatus(e.message, 'err'));
  }

  function openGallery({ botId, botName = '角色', onChanged = null } = {}) {
    ensureStyles();
    document.getElementById('ac-char-gallery-dlg')?.remove();
    const dlg = document.createElement('dialog');
    dlg.id = 'ac-char-gallery-dlg';
    dlg.className = 'ce-dlg';
    dlg.innerHTML = `
      <div class="ce-shell">
        <header class="ce-hd">
          <div>
            <h3>🖼️ ${esc(botName)} · 角色专属图库</h3>
            <small>把创作台用 LoRA 画好的精修美图一键存入这里并命名场景，聊天时角色会在合适剧情自动发出 [图片:编号]</small>
          </div>
          <button type="button" class="ce-btn" data-ce-close>关闭</button>
        </header>
        <div class="ce-body">
          <div class="ce-bar">
            <label class="ce-btn primary" style="display:inline-flex;align-items:center;gap:6px;">
              📁 从本地上传图片
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-gal-upload hidden>
            </label>
            <div class="ce-status" data-ce-status>正在加载图库与创作台成品…</div>
          </div>

          <div class="ce-sec-hd">1. 当前角色图库（<span data-gal-count>0</span> / 32）</div>
          <div class="ce-grid" data-gal-list></div>

          <div class="ce-sec-hd">2. 🎨 ComfyUI 创作台最近成品（点「收入图库」一键绑定给 ${esc(botName)}）</div>
          <div class="ce-grid" data-comfy-list></div>
        </div>
      </div>
    `;
    document.body.appendChild(dlg);

    const q = (s) => dlg.querySelector(s);
    const setStatus = (msg, kind = '') => {
      const el = q('[data-ce-status]');
      el.textContent = msg;
      el.className = 'ce-status' + (kind ? ' is-' + kind : '');
    };

    function render(data) {
      const items = data.items || [];
      q('[data-gal-count]').textContent = String(items.length);
      const galEl = q('[data-gal-list]');
      galEl.replaceChildren();
      if (!items.length) {
        galEl.innerHTML = '<div class="ce-pic-placeholder" style="grid-column:1/-1;height:86px;">角色图库还是空的：可直接点上方「📁 本地上传」，或在下方从 ComfyUI 创作台最近成品一键收入！</div>';
      } else {
        items.forEach((p) => {
          const card = document.createElement('div');
          card.className = 'ce-pic-card';
          card.innerHTML = `
            <img src="${esc(p.src)}" alt="${esc(p.name)}" loading="lazy">
            <div class="ce-pic-name">[图片:${p.index}] ${esc(p.name)}</div>
            <div class="ce-pic-acts">
              <button type="button" class="ce-btn" data-ren>改场景名</button>
              <button type="button" class="ce-btn danger" data-del>删除</button>
            </div>
          `;
          card.querySelector('[data-ren]').onclick = async () => {
            const next = prompt('给这张图起个场景名（例如：客厅微笑、海边夕阳，模型会按名字决定何时发图）：', p.name.replace(/\.[^.]+$/, ''));
            if (!next || !next.trim()) return;
            try {
              const res = await callCharApi('gallery', { id: botId, op: 'rename', index: p.index, sceneName: next.trim() });
              render({ items: res.items, comfyRecent: data.comfyRecent });
              onChanged?.();
              setStatus('✅ 已更新场景名', 'ok');
            } catch (e) { setStatus(e.message, 'err'); }
          };
          card.querySelector('[data-del]').onclick = async () => {
            if (!confirm(`确定从角色图库移除「${p.name}」吗？`)) return;
            try {
              const res = await callCharApi('gallery', { id: botId, op: 'delete', index: p.index });
              render({ items: res.items, comfyRecent: data.comfyRecent });
              onChanged?.();
              setStatus('已移除图片', 'ok');
            } catch (e) { setStatus(e.message, 'err'); }
          };
          galEl.appendChild(card);
        });
      }

      const comfyEl = q('[data-comfy-list]');
      comfyEl.replaceChildren();
      const recent = data.comfyRecent || [];
      if (!recent.length) {
        comfyEl.innerHTML = '<div class="ce-pic-placeholder" style="grid-column:1/-1;height:86px;">暂未在创作台找到最近生成的成品图。去「创作台」用你的 LoRA 生成精修图后，这里会自动出现！</div>';
      } else {
        recent.forEach((c) => {
          const card = document.createElement('div');
          card.className = 'ce-pic-card';
          card.innerHTML = `
            ${c.thumb ? `<img src="${esc(c.thumb)}" alt="${esc(c.filename)}" loading="lazy">` : `<div class="ce-pic-placeholder">${esc(c.filename)}<br>(${Math.round((c.size || 0) / 1024)} KB)</div>`}
            <div class="ce-pic-name">${esc(c.filename)}</div>
            <div class="ce-pic-acts">
              <button type="button" class="ce-btn primary" data-imp>＋ 收入图库</button>
            </div>
          `;
          card.querySelector('[data-imp]').onclick = async () => {
            const scene = prompt('为这张创作台成品起个场景名（留空用原文件名）：', '');
            if (scene === null) return;
            const btn = card.querySelector('[data-imp]');
            btn.disabled = true;
            btn.textContent = '导入中…';
            try {
              const res = await callCharApi('gallery', { id: botId, op: 'import_comfy', filename: c.filename, sceneName: scene.trim() });
              render({ items: res.items, comfyRecent: recent });
              onChanged?.();
              setStatus(`✅ 已收入角色图库（编号 [图片:${res.image}]）`, 'ok');
            } catch (e) {
              setStatus(e.message, 'err');
            } finally {
              btn.disabled = false;
              btn.textContent = '＋ 收入图库';
            }
          };
          comfyEl.appendChild(card);
        });
      }
    }

    q('[data-ce-close]').onclick = () => dlg.close();
    q('[data-gal-upload]').onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      if (f.size > 4 * 1024 * 1024) { setStatus('单张图片请控制在 4 MB 以内', 'err'); return; }
      const scene = prompt('给这张图起个场景名（例如：微笑立绘、夜景约会）：', f.name.replace(/\.[^.]+$/, ''));
      if (scene === null) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const res = await callCharApi('gallery', { id: botId, op: 'upload', name: scene.trim() || f.name, src: String(reader.result || '') });
          const fresh = await callCharApi('gallery', { id: botId, op: 'list' });
          render(fresh);
          onChanged?.();
          setStatus(`✅ 已上传到角色图库（编号 [图片:${res.image}]）`, 'ok');
        } catch (err) { setStatus(err.message, 'err'); }
      };
      reader.readAsDataURL(f);
    };

    dlg.onclose = () => dlg.remove();
    dlg.showModal();
    callCharApi('gallery', { id: botId, op: 'list' })
      .then((res) => { render(res); setStatus(`图库已有 ${res.items?.length || 0} 张图，检测到创作台最近 ${res.comfyRecent?.length || 0} 张成品。`); })
      .catch((e) => setStatus(e.message, 'err'));
  }

  window.AgentChatCharacterExtras = { openMemory, openGallery };
})();
