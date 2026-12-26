/* MCP 工具生态中心 + 本地定时 Agent 自动化工作流 — 融进「插件」工作区 */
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

  async function localApi(path, options = {}) {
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

  function mountMcpPanel(container) {
    ensureCss();
    const state = {
      overview: null,
      busy: false,
      statusMsg: '',
      showForm: false,
      draft: { name: '', transport: 'stdio', command: '', argsText: '', url: '', allowRemote: false },
      testResult: null,
    };

    const load = async () => {
      state.busy = true; render();
      try {
        state.overview = await localApi('/api/collab/comfy/mcp/overview');
        state.statusMsg = '';
      } catch (err) {
        state.statusMsg = `连接本机 MCP 服务失败：${err.message || err}`;
      } finally {
        state.busy = false; render();
      }
    };

    const render = () => {
      const ov = state.overview || { servers: [], templates: [], logs: [] };
      const servers = ov.servers || [];
      const templates = ov.templates || [];
      container.innerHTML = `
        <div class="lkb-root">
          <div class="lkb-banner">
            <div class="lkb-banner-left">
              <span class="lkb-badge">MCP 标准协议 · 显式白名单授权</span>
              <span class="lkb-muted">禁止直接执行 .cmd / shell；未知工具默认拒绝，无人值守需单独授予 allowAuto。</span>
            </div>
            <div class="lkb-row">
              <span class="lkb-status">${esc(state.statusMsg)}</span>
              <button type="button" class="lkb-btn primary" id="mcp-add-toggle" ${state.busy ? 'disabled' : ''}>+ 新增 MCP 服务</button>
              <button type="button" class="lkb-btn" id="mcp-refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
            </div>
          </div>

          ${state.showForm ? `
            <div class="lkb-card">
              <div class="lkb-card-head"><h4 class="lkb-card-title">配置本地 / HTTP MCP 服务</h4></div>
              <div class="lkb-row">
                <input type="text" id="mcp-f-name" class="lkb-input" style="flex:1;min-width:160px;" value="${esc(state.draft.name)}" placeholder="服务名称（如：本地文件只读）" />
                <select id="mcp-f-transport" class="lkb-input" style="width:140px;">
                  <option value="stdio" ${state.draft.transport === 'stdio' ? 'selected' : ''}>stdio 本机进程</option>
                  <option value="http" ${state.draft.transport === 'http' ? 'selected' : ''}>HTTP (JSON-RPC)</option>
                </select>
              </div>
              ${state.draft.transport === 'stdio' ? `
                <div class="lkb-row">
                  <input type="text" id="mcp-f-cmd" class="lkb-input" style="flex:1;" value="${esc(state.draft.command)}" placeholder="命令（node 或可信 .exe 绝对路径，禁止 .cmd/shell）" />
                  <input type="text" id="mcp-f-args" class="lkb-input" style="flex:1.4;" value="${esc(state.draft.argsText)}" placeholder="参数（空格分隔，如 D:\\mcp\\index.js D:\\Notes）" />
                </div>
              ` : `
                <div class="lkb-row">
                  <input type="text" id="mcp-f-url" class="lkb-input" style="flex:1;" value="${esc(state.draft.url)}" placeholder="例如 http://127.0.0.1:3800/mcp" />
                  <label class="lkb-bind-chip"><input type="checkbox" id="mcp-f-remote" ${state.draft.allowRemote ? 'checked' : ''} /><span>允许远程地址</span></label>
                </div>
              `}
              <div class="lkb-row">
                <button type="button" class="lkb-btn primary" id="mcp-f-save" ${state.busy ? 'disabled' : ''}>保存服务</button>
                <button type="button" class="lkb-btn" id="mcp-f-cancel">取消</button>
              </div>
            </div>
          ` : ''}

          <div class="lkb-card">
            <div class="lkb-card-head"><h4 class="lkb-card-title">精选 MCP 快速模板</h4></div>
            <div class="lkb-row">
              ${templates.map((t, i) => `
                <button type="button" class="lkb-btn" data-mcp-tpl="${i}" title="${esc(t.description)}">+ ${esc(t.name)}</button>
              `).join('')}
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:10px;">
            ${servers.length ? servers.map((srv) => `
              <div class="lkb-card">
                <div class="lkb-card-head">
                  <div>
                    <h4 class="lkb-card-title">${esc(srv.name)} <span class="lkb-muted">(${esc(srv.transport.toUpperCase())}${srv.isRemote ? ' · 远程' : ' · 本机'})</span></h4>
                    <div class="lkb-source-path">${esc(srv.transport === 'http' ? srv.url : `${srv.command} ${(srv.args || []).join(' ')}`)}</div>
                  </div>
                  <div class="lkb-row">
                    <span class="lkb-badge" style="${srv.connected ? '' : 'color:#9ca3af;background:rgba(156,163,175,0.12);border-color:rgba(156,163,175,0.3);'}">${srv.connected ? `已连接 · ${(srv.tools || []).length} 工具` : '未连接'}</span>
                    ${srv.connected
                      ? `<button type="button" class="lkb-btn" data-mcp-disc="${esc(srv.id)}" ${state.busy ? 'disabled' : ''}>断开</button>`
                      : `<button type="button" class="lkb-btn primary" data-mcp-conn="${esc(srv.id)}" ${state.busy ? 'disabled' : ''}>连接并探测工具</button>`}
                    <button type="button" class="lkb-btn danger" data-mcp-del="${esc(srv.id)}" ${state.busy ? 'disabled' : ''}>删除</button>
                  </div>
                </div>
                ${srv.lastError ? `<div class="lkb-muted" style="color:#f87171;">错误：${esc(srv.lastError)}</div>` : ''}
                ${(srv.tools || []).length ? `
                  <div style="display:flex;flex-direction:column;gap:6px;">
                    ${srv.tools.map((tool) => {
                      const pol = srv.toolPolicies?.[tool.name] || { enabled: false, allowAuto: false };
                      return `
                        <div class="lkb-source-item">
                          <div style="min-width:0;flex:1;">
                            <b>${esc(tool.name)}</b> <span class="lkb-muted">${esc(tool.description || '')}</span>
                          </div>
                          <div class="lkb-row">
                            <label class="lkb-bind-chip"><input type="checkbox" data-mcp-pol-en="${esc(srv.id)}|${esc(tool.name)}" ${pol.enabled ? 'checked' : ''} /><span>允许调用</span></label>
                            <label class="lkb-bind-chip"><input type="checkbox" data-mcp-pol-auto="${esc(srv.id)}|${esc(tool.name)}" ${pol.allowAuto ? 'checked' : ''} ${pol.enabled ? '' : 'disabled'} /><span>无人值守放行</span></label>
                            <button type="button" class="lkb-btn" data-mcp-test="${esc(srv.id)}|${esc(tool.name)}" ${pol.enabled && !state.busy ? '' : 'disabled'}>秒测</button>
                          </div>
                        </div>
                      `;
                    }).join('')}
                  </div>
                ` : '<div class="lkb-muted">连接后将自动列出该 MCP 暴露的工具并支持逐项授权。</div>'}
              </div>
            `).join('') : '<div class="lkb-card"><div class="lkb-muted">尚未配置 MCP 服务，可点上方模板或「+ 新增 MCP 服务」。</div></div>'}
          </div>

          ${state.testResult ? `
            <div class="lkb-card">
              <div class="lkb-card-head"><h4 class="lkb-card-title">最近一次工具调用结果：${esc(state.testResult.toolName)}</h4></div>
              <pre class="lkb-hit-body" style="margin:0;">${esc(state.testResult.output || '')}</pre>
            </div>
          ` : ''}
        </div>
      `;
      bindMcpEvents();
    };

    const bindMcpEvents = () => {
      const q = (sel) => container.querySelector(sel);
      q('#mcp-refresh')?.addEventListener('click', load);
      q('#mcp-add-toggle')?.addEventListener('click', () => { state.showForm = !state.showForm; render(); });
      q('#mcp-f-cancel')?.addEventListener('click', () => { state.showForm = false; render(); });
      q('#mcp-f-transport')?.addEventListener('change', (e) => { state.draft.transport = e.target.value; render(); });

      container.querySelectorAll('[data-mcp-tpl]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tpl = (state.overview?.templates || [])[Number(btn.dataset.mcpTpl)];
          if (!tpl) return;
          state.draft = {
            name: tpl.name,
            transport: tpl.transport,
            command: tpl.command || '',
            argsText: Array.isArray(tpl.args) ? tpl.args.join(' ') : '',
            url: tpl.url || '',
            allowRemote: Boolean(tpl.allowRemote),
          };
          state.showForm = true;
          render();
        });
      });

      q('#mcp-f-save')?.addEventListener('click', async () => {
        const name = q('#mcp-f-name')?.value?.trim() || '';
        const transport = q('#mcp-f-transport')?.value || 'stdio';
        const payload = {
          name,
          transport,
          command: q('#mcp-f-cmd')?.value?.trim() || '',
          args: (q('#mcp-f-args')?.value || '').trim().split(/\s+/).filter(Boolean),
          url: q('#mcp-f-url')?.value?.trim() || '',
          allowRemote: Boolean(q('#mcp-f-remote')?.checked),
        };
        state.busy = true; render();
        try {
          const res = await localApi('/api/collab/comfy/mcp/upsert', { method: 'POST', body: JSON.stringify(payload) });
          state.overview = res.overview || state.overview;
          state.showForm = false;
          state.statusMsg = `已保存 MCP「${name}」`;
        } catch (err) {
          state.statusMsg = err.message;
        } finally {
          state.busy = false; render();
        }
      });

      container.querySelectorAll('[data-mcp-conn]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          state.busy = true; state.statusMsg = '正在连接并探测工具…'; render();
          try {
            const res = await localApi('/api/collab/comfy/mcp/connect', { method: 'POST', body: JSON.stringify({ id: btn.dataset.mcpConn }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = '连接成功';
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });

      container.querySelectorAll('[data-mcp-disc]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          state.busy = true; render();
          try {
            const res = await localApi('/api/collab/comfy/mcp/disconnect', { method: 'POST', body: JSON.stringify({ id: btn.dataset.mcpDisc }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = '已断开';
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });

      container.querySelectorAll('[data-mcp-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!window.confirm('确定删除这个 MCP 服务配置吗？')) return;
          state.busy = true; render();
          try {
            const res = await localApi('/api/collab/comfy/mcp/delete', { method: 'POST', body: JSON.stringify({ id: btn.dataset.mcpDel }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = '已删除';
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });

      const updatePolicy = async (serverId, toolName, enabled, allowAuto) => {
        try {
          const res = await localApi('/api/collab/comfy/mcp/policy', {
            method: 'POST',
            body: JSON.stringify({ serverId, toolName, enabled, allowAuto }),
          });
          state.overview = res.overview || state.overview;
          state.statusMsg = `已更新 ${toolName} 权限`;
          render();
        } catch (err) { state.statusMsg = err.message; render(); }
      };

      container.querySelectorAll('[data-mcp-pol-en]').forEach((chk) => {
        chk.addEventListener('change', () => {
          const [serverId, toolName] = chk.dataset.mcpPolEn.split('|');
          const srv = (state.overview?.servers || []).find((s) => s.id === serverId);
          const curAuto = Boolean(srv?.toolPolicies?.[toolName]?.allowAuto);
          updatePolicy(serverId, toolName, chk.checked, chk.checked && curAuto);
        });
      });

      container.querySelectorAll('[data-mcp-pol-auto]').forEach((chk) => {
        chk.addEventListener('change', () => {
          const [serverId, toolName] = chk.dataset.mcpPolAuto.split('|');
          updatePolicy(serverId, toolName, true, chk.checked);
        });
      });

      container.querySelectorAll('[data-mcp-test]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const [serverId, toolName] = btn.dataset.mcpTest.split('|');
          const raw = window.prompt(`输入工具 ${toolName} 的 JSON 参数（留空为 {}）：`, '{}');
          if (raw === null) return;
          let args = {};
          try { args = raw.trim() ? JSON.parse(raw) : {}; } catch { state.statusMsg = 'JSON 参数格式错误'; render(); return; }
          state.busy = true; state.statusMsg = `正在调用 ${toolName}…`; render();
          try {
            const res = await localApi('/api/collab/comfy/mcp/call', {
              method: 'POST',
              body: JSON.stringify({ serverId, toolName, args }),
            });
            state.testResult = res;
            state.statusMsg = `${toolName} 调用成功`;
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });
    };

    load();
    return () => { container.replaceChildren(); };
  }

  function mountAutomationPanel(container) {
    ensureCss();
    const state = {
      overview: null,
      busy: false,
      statusMsg: '',
    };

    const load = async () => {
      state.busy = true; render();
      try {
        state.overview = await localApi('/api/collab/comfy/automation/overview');
        state.statusMsg = '';
      } catch (err) {
        state.statusMsg = `连接本机自动化引擎失败：${err.message || err}`;
      } finally {
        state.busy = false; render();
      }
    };

    const render = () => {
      const ov = state.overview || { workflows: [], runs: [], templates: [] };
      const workflows = ov.workflows || [];
      const runs = ov.runs || [];
      const templates = ov.templates || [];
      container.innerHTML = `
        <div class="lkb-root">
          <div class="lkb-banner">
            <div class="lkb-banner-left">
              <span class="lkb-badge">本地定时 Agent · local_private 隐私隔离</span>
              <span class="lkb-muted">内置 Cron 跨重启去重、SSRF 防护、目录防自激死循环与 90s 超时传播。</span>
            </div>
            <div class="lkb-row">
              <span class="lkb-status">${esc(state.statusMsg)}</span>
              <button type="button" class="lkb-btn" id="auto-refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
            </div>
          </div>

          <div class="lkb-card">
            <div class="lkb-card-head">
              <h4 class="lkb-card-title">开箱即用精选模板（一键创建后可试跑或开启定时）</h4>
            </div>
            <div class="lkb-row">
              ${templates.map((t, i) => `
                <button type="button" class="lkb-btn primary" data-auto-tpl="${i}" ${state.busy ? 'disabled' : ''} title="${esc(t.description)}">+ ${esc(t.name)}</button>
              `).join('')}
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:10px;">
            ${workflows.length ? workflows.map((wf) => `
              <div class="lkb-card">
                <div class="lkb-card-head">
                  <div>
                    <h4 class="lkb-card-title">${esc(wf.name)}</h4>
                    <div class="lkb-muted">
                      触发：${wf.trigger?.type === 'cron' ? `Cron (${esc(wf.trigger.cron)})` : (wf.trigger?.type === 'folder_watch' ? `目录监听 (${esc(wf.trigger.watchDir || '未配置目录')})` : (wf.trigger?.type === 'interval' ? `每 ${wf.trigger.intervalMin} 分钟` : '手动触发'))}
                      · 节点：${(wf.steps || []).map((s) => esc(s.name || s.type)).join(' → ')}
                    </div>
                  </div>
                  <div class="lkb-row">
                    <label class="lkb-bind-chip"><input type="checkbox" data-auto-toggle="${esc(wf.id)}" ${wf.enabled ? 'checked' : ''} /><span>${wf.enabled ? '已启用' : '已暂停'}</span></label>
                    ${wf.running
                      ? `<button type="button" class="lkb-btn danger" data-auto-cancel="${esc(wf.id)}">取消运行</button>`
                      : `<button type="button" class="lkb-btn primary" data-auto-run="${esc(wf.id)}" ${state.busy ? 'disabled' : ''}>立即试跑</button>`}
                    <button type="button" class="lkb-btn danger" data-auto-del="${esc(wf.id)}" ${state.busy ? 'disabled' : ''}>删除</button>
                  </div>
                </div>
              </div>
            `).join('') : '<div class="lkb-card"><div class="lkb-muted">暂无定时自动化工作流，点击上方精选模板一键创建。</div></div>'}
          </div>

          <div class="lkb-card">
            <div class="lkb-card-head"><h4 class="lkb-card-title">最近执行记录 (${runs.length})</h4></div>
            ${runs.length ? runs.map((r) => `
              <div class="lkb-hit">
                <div class="lkb-hit-head">
                  <span>${esc(r.workflowName)} · ${r.status === 'ok' ? '成功' : '中断'}${r.taintedPrivate ? ' · [local_private 已脱敏]' : ''}</span>
                  <span class="lkb-muted">${new Date(r.startedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                </div>
                ${r.error ? `<div class="lkb-muted" style="color:#f87171;">${esc(r.error)}</div>` : ''}
                <div class="lkb-muted">${(r.steps || []).map((s) => `${esc(s.name)}:${s.ok ? `${s.latencyMs}ms` : '失败'}`).join(' → ')}</div>
              </div>
            `).join('') : '<div class="lkb-muted">尚无执行记录。</div>'}
          </div>
        </div>
      `;
      bindAutoEvents();
    };

    const bindAutoEvents = () => {
      container.querySelector('#auto-refresh')?.addEventListener('click', load);
      container.querySelectorAll('[data-auto-tpl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tpl = (state.overview?.templates || [])[Number(btn.dataset.autoTpl)];
          if (!tpl) return;
          state.busy = true; render();
          try {
            const res = await localApi('/api/collab/comfy/automation/upsert', {
              method: 'POST',
              body: JSON.stringify({
                name: tpl.name,
                description: tpl.description,
                enabled: false,
                trigger: tpl.trigger,
                steps: tpl.steps,
              }),
            });
            state.overview = res.overview || state.overview;
            state.statusMsg = `已创建模板工作流「${tpl.name}」`;
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });

      container.querySelectorAll('[data-auto-toggle]').forEach((chk) => {
        chk.addEventListener('change', async () => {
          const wf = (state.overview?.workflows || []).find((w) => w.id === chk.dataset.autoToggle);
          if (!wf) return;
          try {
            const res = await localApi('/api/collab/comfy/automation/upsert', {
              method: 'POST',
              body: JSON.stringify({ ...wf, enabled: chk.checked }),
            });
            state.overview = res.overview || state.overview;
            state.statusMsg = chk.checked ? `已启用「${wf.name}」` : `已暂停「${wf.name}」`;
            render();
          } catch (err) {
            chk.checked = !chk.checked;
            state.statusMsg = err.message;
            render();
          }
        });
      });

      container.querySelectorAll('[data-auto-run]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          state.busy = true; state.statusMsg = '正在执行工作流…'; render();
          try {
            const res = await localApi('/api/collab/comfy/automation/run', { method: 'POST', body: JSON.stringify({ id: btn.dataset.autoRun }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = res.ok ? '执行完成' : `执行中断：${res.run?.error || ''}`;
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });

      container.querySelectorAll('[data-auto-cancel]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const res = await localApi('/api/collab/comfy/automation/cancel', { method: 'POST', body: JSON.stringify({ id: btn.dataset.autoCancel }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = '已请求取消';
            render();
          } catch (err) { state.statusMsg = err.message; render(); }
        });
      });

      container.querySelectorAll('[data-auto-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!window.confirm('确定删除这条本地自动化工作流吗？')) return;
          state.busy = true; render();
          try {
            const res = await localApi('/api/collab/comfy/automation/delete', { method: 'POST', body: JSON.stringify({ id: btn.dataset.autoDel }) });
            state.overview = res.overview || state.overview;
            state.statusMsg = '已删除';
          } catch (err) { state.statusMsg = err.message; }
          finally { state.busy = false; render(); }
        });
      });
    };

    load();
    return () => { container.replaceChildren(); };
  }

  function injectPluginWorkspaceTabs() {
    const page = document.getElementById('workspace-plugins');
    if (!page || page.dataset.mcpAutoMounted) return;
    const head = page.querySelector('.workspace-head');
    const body = page.querySelector('.workspace-body');
    if (!head || !body) return;
    page.dataset.mcpAutoMounted = '1';

    const bar = document.createElement('div');
    bar.style.cssText = 'display:inline-flex;gap:6px;margin-left:12px;align-items:center;';
    bar.innerHTML = `
      <button type="button" class="lkb-btn primary" data-plug-tab="plugins">插件</button>
      <button type="button" class="lkb-btn" data-plug-tab="mcp">MCP 工具</button>
      <button type="button" class="lkb-btn" data-plug-tab="auto">定时自动化</button>
    `;
    head.appendChild(bar);

    const mcpHost = document.createElement('div');
    mcpHost.className = 'workspace-body';
    mcpHost.hidden = true;
    const autoHost = document.createElement('div');
    autoHost.className = 'workspace-body';
    autoHost.hidden = true;
    body.after(mcpHost, autoHost);

    let activeTab = 'plugins';
    let disposeMcp = null;
    let disposeAuto = null;

    const switchTab = (tab) => {
      activeTab = tab;
      bar.querySelectorAll('[data-plug-tab]').forEach((b) => {
        b.classList.toggle('primary', b.dataset.plugTab === tab);
      });
      body.hidden = tab !== 'plugins';
      mcpHost.hidden = tab !== 'mcp';
      autoHost.hidden = tab !== 'auto';
      disposeMcp?.(); disposeMcp = null;
      disposeAuto?.(); disposeAuto = null;
      if (tab === 'mcp') disposeMcp = mountMcpPanel(mcpHost);
      else if (tab === 'auto') disposeAuto = mountAutomationPanel(autoHost);
    };

    bar.querySelectorAll('[data-plug-tab]').forEach((b) => {
      b.addEventListener('click', () => switchTab(b.dataset.plugTab));
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectPluginWorkspaceTabs, { once: true });
  } else {
    injectPluginWorkspaceTabs();
  }

  window.AgentChatMcpAutomation = { mountMcpPanel, mountAutomationPanel, injectPluginWorkspaceTabs };
})();
