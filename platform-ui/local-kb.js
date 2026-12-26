/* 本地私密知识库 (RAG) 前端工作台 — 挂载于「记忆」工作区 */
(function () {
  'use strict';

  function ensureCss() {
    if (document.querySelector('link[data-local-kb-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/local-kb.css?v=20261226a';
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
    if (typeof window.collabFetch === 'function') {
      return window.collabFetch(path, options);
    }
    const resp = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) throw new Error(data?.error || `请求失败 (${resp.status})`);
    return data;
  }

  function mount(container) {
    ensureCss();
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
        state.statusMsg = `连接本机知识库服务失败：${err.message || err}`;
      } finally {
        state.busy = false;
        render();
      }
    }

    function currentKb() {
      return (state.overview?.kbs || []).find((k) => k.id === state.selectedKbId) || null;
    }

    function render() {
      const ov = state.overview || { kbs: [], bindings: { groupIds: {}, roomIds: {} }, limits: {} };
      const kbs = ov.kbs || [];
      const active = currentKb();
      const groupBindings = ov.bindings?.groupIds || {};

      container.innerHTML = `
        <div class="lkb-root">
          <div class="lkb-banner">
            <div class="lkb-banner-left">
              <span class="lkb-badge">100% 本机离线 · 严禁云端同步</span>
              <span class="lkb-muted">支持 Obsidian 笔记库、Markdown、设定集与代码文档；绑定至本机模型组后自动注入参考片段。</span>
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

                  <div class="lkb-row">
                    <button type="button" class="lkb-btn ${state.addTab === 'dir' ? 'primary' : ''}" data-lkb-addtab="dir">绑定本机目录 / 文件</button>
                    <button type="button" class="lkb-btn ${state.addTab === 'note' ? 'primary' : ''}" data-lkb-addtab="note">直接粘贴导入文本</button>
                  </div>

                  ${state.addTab === 'dir' ? `
                    <div class="lkb-row">
                      <input type="text" id="lkb-src-path" class="lkb-input" style="flex:1;min-width:220px;" placeholder="输入本机绝对路径（例如 D:\\Notes\\Obsidian 或单个 .md/.txt 文件）" />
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
                    `).join('') : '<div class="lkb-muted">尚未添加数据源。绑定目录或粘贴文本后将自动建立本地 BM25 索引。</div>'}
                  </div>

                  ${active.stats?.skippedCount ? `
                    <div class="lkb-muted">上次索引跳过 ${active.stats.skippedCount} 项：${esc((active.stats.skippedReasons || []).slice(0, 3).join('；'))}</div>
                  ` : ''}
                </div>

                <div class="lkb-card">
                  <div class="lkb-card-head">
                    <h4 class="lkb-card-title">绑定到本机算力模型组（仅限 loopback 本机模型）</h4>
                    <span class="lkb-muted">勾选后，该模型组在对话时自动检索本库并附带不可信参考块</span>
                  </div>
                  <div class="lkb-row">
                    ${state.groups.length ? state.groups.map((g) => {
                      const bound = Array.isArray(groupBindings[g.id]) && groupBindings[g.id].includes(active.id);
                      return `<label class="lkb-bind-chip"><input type="checkbox" data-lkb-bind-group="${esc(g.id)}" ${bound ? 'checked' : ''} /><span>${esc(g.name)}</span></label>`;
                    }).join('') : '<span class="lkb-muted">尚未在「算力中枢 → 模型控制台」中融合创建模型组。</span>'}
                  </div>
                </div>

                <div class="lkb-card">
                  <div class="lkb-card-head">
                    <h4 class="lkb-card-title">离线检索测试台（BM25 中英混合）</h4>
                  </div>
                  <div class="lkb-row">
                    <input type="text" id="lkb-search-input" class="lkb-input" style="flex:1;min-width:200px;" value="${esc(state.searchQuery)}" placeholder="输入问题测试本库召回效果…" />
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
    }

    function bindEvents() {
      const q = (sel) => container.querySelector(sel);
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
          const r2 = await kbFetch('/api/collab/comfy/kb/reindex', { method: 'POST', body: JSON.stringify({ kbId: active.id }) });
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
          const r2 = await kbFetch('/api/collab/comfy/kb/reindex', { method: 'POST', body: JSON.stringify({ kbId: active.id }) });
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
            const r2 = await kbFetch('/api/collab/comfy/kb/reindex', { method: 'POST', body: JSON.stringify({ kbId: active.id }) });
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
          const res = await kbFetch('/api/collab/comfy/kb/reindex', { method: 'POST', body: JSON.stringify({ kbId: active.id }) });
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

      container.querySelectorAll('[data-lkb-bind-group]').forEach((chk) => {
        chk.addEventListener('change', async () => {
          const active = currentKb();
          if (!active) return;
          const groupId = chk.dataset.lkbBindGroup;
          const prev = Array.isArray(state.overview?.bindings?.groupIds?.[groupId]) ? [...state.overview.bindings.groupIds[groupId]] : [];
          const next = chk.checked ? [...new Set([...prev, active.id])] : prev.filter((x) => x !== active.id);
          try {
            const res = await kbFetch('/api/collab/comfy/kb/bindings', {
              method: 'POST',
              body: JSON.stringify({ targetType: 'group', targetId: groupId, kbIds: next }),
            });
            state.overview = res.overview || state.overview;
            setStatus(chk.checked ? '已绑定到该本机模型组' : '已解除绑定');
          } catch (err) {
            chk.checked = !chk.checked;
            setStatus(err.message);
          }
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
    return () => { container.replaceChildren(); };
  }

  window.AgentChatLocalKB = { mount };
})();
