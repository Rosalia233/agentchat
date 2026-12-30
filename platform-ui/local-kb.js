/* 本地私密知识库 (RAG) 前端工作台 — 挂载于「记忆」工作区 */
(function () {
  'use strict';

  function ensureCss() {
    if (document.querySelector('link[data-local-kb-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/local-kb.css?v=hc8f24b77';
    link.dataset.localKbCss = 'true';
    document.head.append(link);
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtBytes(b) {
    const n = Number(b) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  async function kbFetch(path, options = {}) {
    if (!window.AgentChatCollabBridge?.privateLocalApi) throw new Error('本机引擎加载中，请稍后刷新');
    return window.AgentChatCollabBridge.privateLocalApi(path, options);
  }

  function mount(container) {
    ensureCss();
    let disposed = false, progressTimer, polling = false;
    const state = {
      overview: null,
      groups: [],
      selectedKbId: '',
      busy: false,
      statusMsg: '',
      searchQuery: '',
      searchHits: [],
      searched: false,
      showCreateForm: false,
      addTab: 'dir', // 'dir' | 'note'
    };

    const setStatus = (msg) => {
      state.statusMsg = msg;
      const el = container.querySelector('#lkb-status');
      if (el) el.textContent = msg;
    };

    async function loadAll() {
      state.busy = true;
      render();
      try {
        const [ov, comp] = await Promise.all([
          kbFetch('/api/collab/comfy/kb/overview'),
          kbFetch('/api/collab/comfy/compute/overview').catch(() => null),
        ]);
        state.overview = ov;
        state.groups = Array.isArray(comp?.overview?.fleetSquads) ? comp.overview.fleetSquads : [];
        const kbs = ov?.kbs || [];
        if (!state.selectedKbId || !kbs.some((k) => k.id === state.selectedKbId)) {
          state.selectedKbId = kbs[0]?.id || '';
        }
        state.statusMsg = '';
      } catch (err) {
        state.statusMsg = window.AgentChatUX?.explain(err,'memory') || '连接失败，请检查桌面端后刷新。';
      } finally {
        state.busy = false;
        render();
      }
    }

    function currentKb() {
      return (state.overview?.kbs || []).find((k) => k.id === state.selectedKbId) || null;
    }

    function render() {
      if (disposed) return;
      const scroll = container.querySelector('.lkb-root')?.scrollTop || 0;
      const ov = state.overview || { kbs: [], bindings: { groupIds: {}, roomIds: {} }, limits: {} };
      const kbs = ov.kbs || [];
      const active = currentKb();
      const groupBindings = ov.bindings?.groupIds || {};
      const embed = active?.embedding;

      container.innerHTML = `
        <div class="lkb-root">
          <div class="lkb-banner">
            <div class="lkb-banner-left">
              <span class="lkb-badge">100% 本机离线 · 严禁云端同步</span>
              <span class="lkb-muted">添加 PDF、笔记或代码，供这台电脑上的模型查阅。</span>
            </div>
            <div class="lkb-row">
              <span id="lkb-status" class="lkb-status">${esc(state.statusMsg)}</span>
              <button type="button" class="lkb-btn primary" id="lkb-toggle-create" ${state.busy ? 'disabled' : ''}>+ 新建知识库</button>
              <button type="button" class="lkb-btn" id="lkb-refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
            </div>
          </div>

          ${state.showCreateForm ? `
            <div class="lkb-card">
              <div class="lkb-card-head"><h4 class="lkb-card-title">新建本地私密知识库</h4></div>
              <div class="lkb-row">
                <input type="text" id="lkb-new-name" class="lkb-input" style="flex:1;min-width:180px;" placeholder="知识库名称（例如：世界观设定集 / Obsidian 笔记）" maxlength="64" />
                <input type="text" id="lkb-new-desc" class="lkb-input" style="flex:1.4;min-width:200px;" placeholder="简短描述（可选）" maxlength="200" />
                <button type="button" class="lkb-btn primary" id="lkb-create-submit" ${state.busy ? 'disabled' : ''}>确认创建</button>
                <button type="button" class="lkb-btn" id="lkb-create-cancel">取消</button>
              </div>
            </div>
          ` : ''}

          <div class="lkb-grid">
            <aside class="lkb-card">
              <div class="lkb-card-head">
                <h4 class="lkb-card-title">知识库列表 (${kbs.length})</h4>
              </div>
              <div class="lkb-kb-list">
                ${kbs.length ? kbs.map((kb) => `
                  <button type="button" class="lkb-kb-item ${kb.id === state.selectedKbId ? 'active' : ''}" data-lkb-select="${esc(kb.id)}">
                    <div class="lkb-kb-top">
                      <b>${esc(kb.name)}</b>
                      <span class="lkb-muted">${kb.indexing ? '索引中…' : `${kb.stats?.chunkCount || 0} 切片`}</span>
                    </div>
                    <span class="lkb-muted">${kb.stats?.fileCount || 0} 份文档 · ${fmtBytes(kb.stats?.textBytes || 0)}</span>
                  </button>
                `).join('') : '<div class="lkb-muted">暂无本地知识库，点击右上角「+ 新建知识库」开始。</div>'}
              </div>
            </aside>

            <section style="display:flex;flex-direction:column;gap:12px;min-width:0;">
              ${active ? `
                <div class="lkb-card">
                  <div class="lkb-card-head">
                    <div>
                      <h4 class="lkb-card-title">${esc(active.name)}</h4>
                      <div class="lkb-muted">${esc(active.description || '本地离线文本知识库')} · 已索引 ${active.stats?.fileCount || 0} 份文档 / ${active.stats?.chunkCount || 0} 切片</div>
                    </div>
                    <div class="lkb-row">
                      <button type="button" class="lkb-btn primary" id="lkb-reindex" ${state.busy || active.indexing ? 'disabled' : ''}>${active.indexing ? '索引中…' : '增量重建索引'}</button>
                      <button type="button" class="lkb-btn danger" id="lkb-delete-kb" ${state.busy || active.indexing ? 'disabled' : ''}>删除库</button>
                    </div>
                  </div>

                  <div id="lkb-progress" aria-live="polite" ${active.indexing || polling ? '' : 'hidden'}><span>准备索引…</span><progress></progress></div>
                  <details class="lkb-settings">
                    <summary>检索设置 · ${active.stats?.matchMode === 'rrf' ? 'BM25 + 向量' : 'BM25'}</summary>
                    <div class="lkb-row"><label><input type="checkbox" id="lkb-pdf" ${active.includePdf!==false?'checked':''}> 提取文本 PDF</label></div>
                    <label>本机向量增强<select class="lkb-input" id="lkb-provider">
                      <option value="">关闭 · BM25</option><option value="ollama" ${embed?.provider==='ollama'?'selected':''}>Ollama</option>
                      <option value="llama" ${embed?.provider?.startsWith('llama')?'selected':''}>llama-server</option></select></label>
                    <label>回环地址<input class="lkb-input" id="lkb-endpoint" value="${esc(embed?.endpoint || '')}" placeholder="http://127.0.0.1:11434"></label>
                    <label>向量模型<input class="lkb-input" id="lkb-model" value="${esc(embed?.model || '')}" placeholder="Ollama 必填"></label>
                    <button class="lkb-btn" id="lkb-settings-save" ${state.busy || active.indexing ? 'disabled':''}>保存并重建</button>
                    <span class="lkb-muted">模型离线时自动使用 BM25</span>
                  </details>
                  <div class="lkb-row">
                    <button type="button" class="lkb-btn ${state.addTab === 'dir' ? 'primary' : ''}" data-lkb-addtab="dir">绑定本机目录 / 文件</button>
                    <button type="button" class="lkb-btn ${state.addTab === 'note' ? 'primary' : ''}" data-lkb-addtab="note">直接粘贴导入文本</button>
                  </div>

                  ${state.addTab === 'dir' ? `
                    <div class="lkb-row">
                      <input type="text" id="lkb-src-path" class="lkb-input" style="flex:1;min-width:220px;" placeholder="输入本机绝对路径（例如 D:\\Notes\\Obsidian 或单个 .md/.txt 文件）" />
                      ${window.AgentChatPickPath?.btnHtml?.({ mode: 'folder', target: 'lkb-src-path', title: '选择知识库文件夹', label: '选文件夹', cls: 'lkb-btn' }) || ''}
                      ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'lkb-src-path', title: '选择知识库文件', filter: 'doc', label: '选文件', cls: 'lkb-btn' }) || ''}
                      <button type="button" class="lkb-btn primary" id="lkb-add-path" ${state.busy ? 'disabled' : ''}>添加并索引</button>
                    </div>
                  ` : `
                    <div style="display:flex;flex-direction:column;gap:7px;">
                      <input type="text" id="lkb-note-title" class="lkb-input" placeholder="文档标题（例如：角色设定_琴音）" maxlength="64" />
                      <textarea id="lkb-note-content" class="lkb-textarea" placeholder="粘贴 Markdown / 设定集 / 资料正文…"></textarea>
                      <div class="lkb-row">
                        <button type="button" class="lkb-btn primary" id="lkb-add-note" ${state.busy ? 'disabled' : ''}>导入并索引</button>
                      </div>
                    </div>
                  `}

                  <div style="display:flex;flex-direction:column;gap:6px;">
                    ${(active.sources || []).length ? active.sources.map((src) => `
                      <div class="lkb-source-item">
                        <div style="min-width:0;flex:1;">
                          <div><b>${esc(src.label)}</b> <span class="lkb-muted">(${src.kind === 'dir' ? '目录' : (src.kind === 'note' ? '内联文本' : '单文件')})</span></div>
                          <div class="lkb-source-path" title="${esc(src.path)}">${esc(src.path)}</div>
                        </div>
                        <button type="button" class="lkb-btn danger" data-lkb-rm-src="${esc(src.id)}" ${state.busy ? 'disabled' : ''}>移除</button>
                      </div>
                    `).join('') : '<div class="lkb-muted">还没有资料。添加文件夹或粘贴笔记后，就能在这里搜索。</div>'}
                  </div>

                  ${active.stats?.skippedCount ? `
                    <details class="lkb-skips"><summary>跳过 ${active.stats.skippedCount} 项</summary>
                      ${(active.stats.skippedReasons || []).map(x=>`<div>${esc(x)}</div>`).join('')}
                      ${active.stats.skippedCount>200 ? '<small>仅显示前 200 项</small>':''}
                    </details>
                  ` : ''}
                </div>

                ${active.characterId ? '<div class="lkb-card"><strong>角色专属世界书</strong> · 仅绑定原角色，不能分享给模型组或协作室。</div>' : `
                <div class="lkb-card">
                  <div class="lkb-card-head">
                    <h4 class="lkb-card-title">选择能查阅这份资料的本机模型组</h4>
                    <span class="lkb-muted">勾选后，模型会在对话时自动查找相关段落。文档仅作参考。</span>
                  </div>
                  <div class="lkb-row">
                    ${state.groups.length ? state.groups.map((g) => {
                      const bound = Array.isArray(groupBindings[g.id]) && groupBindings[g.id].includes(active.id);
                      return `<label class="lkb-bind-chip"><input type="checkbox" data-lkb-bind-group="${esc(g.id)}" ${bound ? 'checked' : ''} /><span>${esc(g.name)}</span></label>`;
                    }).join('') : '<span class="lkb-muted">尚未在「算力中枢 → 模型控制台」中融合创建模型组。</span>'}
                  </div>
                  <h4 class="lkb-card-title">协作室</h4>
                  <div class="lkb-row">
                    ${(ov.rooms || []).map(room=>`<label class="lkb-bind-chip"><input type="checkbox" data-lkb-bind-room="${esc(room.id)}" ${ov.bindings?.roomIds?.[room.id]?.includes(active.id)?'checked':''}><span>${esc(room.name)}</span></label>`).join('') || '<span class="lkb-muted">暂无本人托管的房间</span>'}
                  </div>
                  <span class="lkb-muted">在房间助手栏点「本机知识」，内容不写入房间记录。</span>
                </div>

                `}
                <div class="lkb-card">
                  <div class="lkb-card-head">
                    <h4 class="lkb-card-title">离线检索测试</h4>
                  </div>
                  <div class="lkb-row">
                    <input type="text" id="lkb-search-input" class="lkb-input" style="flex:1;min-width:200px;" value="${esc(state.searchQuery)}" placeholder="输入问题，看看能找到哪些段落…" />
                    <button type="button" class="lkb-btn primary" id="lkb-search-btn" ${state.busy ? 'disabled' : ''}>检索</button>
                  </div>
                  ${state.searched ? (state.searchHits.length ? state.searchHits.map((h, idx) => `
                    <div class="lkb-hit">
                      <div class="lkb-hit-head">
                        <span>#${idx + 1} ${esc(h.relPath)}${h.heading ? ` § ${esc(h.heading)}` : ''} · 相关度 ${h.score}</span>
                        <button type="button" class="lkb-btn" data-lkb-copy-hit="${idx}">复制引用</button>
                      </div>
                      <div class="lkb-hit-body">${esc(h.text)}</div>
                    </div>
                  `).join('') : '<div class="lkb-muted">未命中高相关片段（请确认已点击「增量重建索引」或换关键词尝试）。</div>') : ''}
                </div>
              ` : `
                <div class="lkb-card">
                  <div class="lkb-muted">请在左侧选择或新建一个本地私密知识库。</div>
                </div>
              `}
            </section>
          </div>
        </div>
      `;

      bindEvents();
      container.querySelector('.lkb-root').scrollTop = scroll;
      clearTimeout(progressTimer);
      if (polling || active?.indexing) progressTimer = setTimeout(updateProgress, 600);
    }

    async function updateProgress() {
      if (disposed || !container.isConnected) return;
      try {
        const ov = await kbFetch('/api/collab/comfy/kb/overview');
        if (disposed) return;
        const kb = ov.kbs?.find(k=>k.id===state.selectedKbId);
        const p = kb?.progress;
        const bar = container.querySelector('#lkb-progress');
        if (bar && p) {
          bar.hidden = false;
          bar.querySelector('span').textContent = p.stage + ' · ' + p.done + ' / ' + p.total;
          bar.querySelector('progress').max = p.total || 1;
          bar.querySelector('progress').value = p.done;
        }
        if (!kb?.indexing && !polling) {
          if (currentKb()?.indexing) { state.overview = ov; render(); }
          return;
        }
      } catch {}
      if (!disposed && (polling || currentKb()?.indexing)) {
        clearTimeout(progressTimer);
        progressTimer = setTimeout(updateProgress, 650);
      }
    }

    async function reindex(kbId) {
      polling = true;
      clearTimeout(progressTimer);
      progressTimer = setTimeout(updateProgress, 400);
      try { return await kbFetch('/api/collab/comfy/kb/reindex', {method:'POST',body:JSON.stringify({kbId})}); }
      finally { clearTimeout(progressTimer); polling = false; }
    }

    function bindEvents() {
      const q = (sel) => container.querySelector(sel);
      q('#lkb-settings-save')?.addEventListener('click', async () => {
        const id = currentKb().id, provider = q('#lkb-provider').value;
        const payload = { id, includePdf:q('#lkb-pdf').checked,
          embedding:provider ? {provider,endpoint:q('#lkb-endpoint').value,model:q('#lkb-model').value} : null };
        state.busy = true; render();
        try {
          const saved = await kbFetch('/api/collab/comfy/kb/update',{method:'POST',body:JSON.stringify(payload)});
          state.overview = saved.overview;
          const res = await reindex(id);
          state.overview = res.overview;
          setStatus(res.stats?.matchMode==='rrf'?'已启用混合检索':'已启用 BM25');
        } catch(e) { setStatus(e.message); }
        finally { state.busy=false; render(); }
      });
      q('#lkb-refresh')?.addEventListener('click', () => loadAll());
      q('#lkb-toggle-create')?.addEventListener('click', () => { state.showCreateForm = !state.showCreateForm; render(); });
      q('#lkb-create-cancel')?.addEventListener('click', () => { state.showCreateForm = false; render(); });
      q('#lkb-create-submit')?.addEventListener('click', async () => {
        const name = q('#lkb-new-name')?.value?.trim() || '';
        const description = q('#lkb-new-desc')?.value?.trim() || '';
        if (!name) return setStatus('请填写知识库名称');
        state.busy = true; render();
        try {
          const res = await kbFetch('/api/collab/comfy/kb/create', { method: 'POST', body: JSON.stringify({ name, description }) });
          state.overview = res.overview || state.overview;
          state.selectedKbId = res.kb?.id || state.selectedKbId;
          state.showCreateForm = false;
          state.statusMsg = `已创建「${name}」`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      container.querySelectorAll('[data-lkb-select]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.selectedKbId = btn.dataset.lkbSelect;
          state.searched = false;
          state.searchHits = [];
          render();
        });
      });

      container.querySelectorAll('[data-lkb-addtab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.addTab = btn.dataset.lkbAddtab;
          render();
        });
      });

      q('#lkb-add-path')?.addEventListener('click', async () => {
        const active = currentKb();
        const targetPath = q('#lkb-src-path')?.value?.trim() || '';
        if (!active || !targetPath) return setStatus('请填写本机绝对路径');
        state.busy = true; setStatus('正在校验路径并建立索引…'); render();
        try {
          await kbFetch('/api/collab/comfy/kb/add-source', { method: 'POST', body: JSON.stringify({ kbId: active.id, kind: 'dir', targetPath }) });
          const r2 = await reindex(active.id);
          state.overview = r2.overview || state.overview;
          state.statusMsg = `已绑定并索引 ${r2.stats?.fileCount || 0} 份文档`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      q('#lkb-add-note')?.addEventListener('click', async () => {
        const active = currentKb();
        const title = q('#lkb-note-title')?.value?.trim() || '';
        const content = q('#lkb-note-content')?.value || '';
        if (!active || !content.trim()) return setStatus('请粘贴要导入的文本内容');
        state.busy = true; setStatus('正在导入并建立索引…'); render();
        try {
          await kbFetch('/api/collab/comfy/kb/add-source', { method: 'POST', body: JSON.stringify({ kbId: active.id, kind: 'note', title, content }) });
          const r2 = await reindex(active.id);
          state.overview = r2.overview || state.overview;
          state.statusMsg = `导入完成，共 ${r2.stats?.chunkCount || 0} 个切片`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      container.querySelectorAll('[data-lkb-rm-src]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const active = currentKb();
          if (!active) return;
          state.busy = true; render();
          try {
            await kbFetch('/api/collab/comfy/kb/remove-source', { method: 'POST', body: JSON.stringify({ kbId: active.id, sourceId: btn.dataset.lkbRmSrc }) });
            const r2 = await reindex(active.id);
            state.overview = r2.overview || state.overview;
            state.statusMsg = '已移除数据源并更新索引';
          } catch (err) {
            state.statusMsg = err.message;
          } finally {
            state.busy = false; render();
          }
        });
      });

      q('#lkb-reindex')?.addEventListener('click', async () => {
        const active = currentKb();
        if (!active) return;
        state.busy = true; setStatus('正在后台增量重建索引…'); render();
        try {
          const res = await reindex(active.id);
          state.overview = res.overview || state.overview;
          state.statusMsg = `索引完成：${res.stats?.fileCount || 0} 份文档 / ${res.stats?.chunkCount || 0} 切片`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      q('#lkb-delete-kb')?.addEventListener('click', async () => {
        const active = currentKb();
        if (!active || !window.confirm(`确定删除知识库「${active.name}」吗？（不会删除你本机原文件夹中的文件）`)) return;
        state.busy = true; render();
        try {
          const res = await kbFetch('/api/collab/comfy/kb/delete', { method: 'POST', body: JSON.stringify({ id: active.id }) });
          state.overview = res.overview || state.overview;
          state.selectedKbId = state.overview?.kbs?.[0]?.id || '';
          state.statusMsg = '已删除知识库';
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      container.querySelectorAll('[data-lkb-bind-group],[data-lkb-bind-room]').forEach((chk) => {
        chk.addEventListener('change', async () => {
          const active = currentKb();
          if (!active) return;
          const targetType = chk.dataset.lkbBindRoom ? 'room' : 'group';
          const groupId = chk.dataset.lkbBindRoom || chk.dataset.lkbBindGroup;
          const bucket = targetType === 'room' ? 'roomIds':'groupIds';
          chk.disabled = true;
          const prev = Array.isArray(state.overview?.bindings?.[bucket]?.[groupId]) ? [...state.overview.bindings[bucket][groupId]] : [];
          const next = chk.checked ? [...new Set([...prev, active.id])] : prev.filter((x) => x !== active.id);
          try {
            const res = await kbFetch('/api/collab/comfy/kb/bindings', {
              method: 'POST',
              body: JSON.stringify({ targetType, targetId: groupId, kbIds: next }),
            });
            state.overview = res.overview || state.overview;
            setStatus(chk.checked ? '已绑定' : '已解除绑定');
          } catch (err) {
            chk.checked = !chk.checked;
            setStatus(err.message);
          } finally { chk.disabled = false; }
        });
      });

      const doSearch = async () => {
        const active = currentKb();
        const query = q('#lkb-search-input')?.value?.trim() || '';
        state.searchQuery = query;
        if (!active || !query) return;
        state.busy = true; render();
        try {
          const res = await kbFetch('/api/collab/comfy/kb/search', {
            method: 'POST',
            body: JSON.stringify({ query, kbIds: [active.id], topK: 6 }),
          });
          state.searchHits = res.hits || [];
          state.searched = true;
          state.statusMsg = `命中 ${state.searchHits.length} 条片段`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      };

      q('#lkb-search-btn')?.addEventListener('click', doSearch);
      q('#lkb-search-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

      container.querySelectorAll('[data-lkb-copy-hit]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const h = state.searchHits[Number(btn.dataset.lkbCopyHit)];
          if (!h) return;
          const text = `[${h.kbName} / ${h.relPath}${h.heading ? ` § ${h.heading}` : ''}]\n${h.text}`;
          try { await navigator.clipboard.writeText(text); setStatus('已复制引用片段'); } catch {}
        });
      });
    }

    loadAll();
    return () => { disposed = true; clearTimeout(progressTimer); container.replaceChildren(); };
  }

  async function openRoom(roomId) {
    if (!roomId) return;
    ensureCss();
    const previous=document.querySelector('#lkb-room-dialog');
    if(previous){previous.close();previous.remove();}
    const dlg = document.createElement('dialog');
    dlg.id = 'lkb-room-dialog';
    dlg.className = 'lkb-card';
    dlg.innerHTML = `<div class="lkb-card-head"><b>本机知识</b><button class="lkb-btn" type="button">关闭</button></div>
      <form class="lkb-settings"><label>回答方式<select class="lkb-input"><option value="">仅检索原文</option></select></label>
      <input class="lkb-input" maxlength="2000" required placeholder="检索当前房间绑定的资料" aria-label="检索内容">
      <button class="lkb-btn primary" disabled>查询</button></form><output aria-live="polite">检查房间绑定…</output>`;
    const q = s=>dlg.querySelector(s), out=q('output'), submit=q('form button');
    const close=()=>{if(dlg.open)dlg.close();dlg.remove();};
    q('button').onclick=close;
    dlg.onclose=close;
    dlg.oncancel=e=>{e.preventDefault();close();};
    document.body.append(dlg); dlg.showModal();
    try {
      const ov=await kbFetch('/api/collab/comfy/kb/overview');
      if (!ov.bindings?.roomIds?.[roomId]?.length) {out.textContent='请先到「记忆 → 本地知识库」勾选此房间。';return;}
      const models=await kbFetch('/api/collab/comfy/compute/fleet/v1/models').catch(()=>null);
      for(const m of models?.data || []) q('select').add(new Option(m.name,m.id));
      out.textContent='仅在本机展示，不进入协作记录。';
      submit.disabled=false;
      q('form').onsubmit=async e=>{
        e.preventDefault();
        const query=q('input').value.trim(), model=q('select').value;
        if(!query || submit.disabled)return;
        submit.disabled=true; out.textContent='查询中…';
        try {
          const body=model ? {roomId,model,messages:[{role:'user',content:query}]} : {targetType:'room',targetId:roomId,query};
          const data=await kbFetch('/api/collab/comfy/'+(model?'compute/fleet/v1/chat/completions':'kb/search'),{method:'POST',body:JSON.stringify(body)});
          out.textContent=(model ? data.choices?.[0]?.message?.content : data.hits?.map(h=>h.relPath+'\n'+h.text).join('\n\n')) || '未找到匹配内容';
        } catch { out.textContent='无法查询，请检查房间权限与本机模型。'; }
        finally { submit.disabled=false; }
      };
    } catch { out.textContent='仅限本机房主使用。'; }
  }

  window.AgentChatLocalKB = { mount, openRoom };
})();
