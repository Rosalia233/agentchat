/* MCP 工具生态中心 + 本地定时 Agent 自动化工作流 — 融进「插件」工作区 */
(function () {
  'use strict';

  function ensureCss() {
    if (document.querySelector('link[data-local-kb-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/local-kb.css?v=h111bf296';
    link.dataset.localKbCss = 'true';
    document.head.append(link);
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function localApi(path, options = {}) {
    if (!window.AgentChatCollabBridge?.privateLocalApi) throw new Error('本机引擎加载中，请稍后刷新');
    return window.AgentChatCollabBridge.privateLocalApi(path, options);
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
                  ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'mcp-f-cmd', title: '选择 MCP 可执行文件', filter: 'exe', label: '选择', cls: 'lkb-btn' }) || ''}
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
                        <div class="lkb-source-item" data-mcp-tool-row style="flex-wrap:wrap;align-items:flex-start">\n                          <div style="min-width:0;flex:1;overflow-wrap:anywhere">
                            <b>${esc(tool.name)}</b> <span class="lkb-muted">${esc(tool.description || '')}</span>
                          </div>
                          <div class="lkb-row">
                            <label class="lkb-bind-chip"><input type="checkbox" data-mcp-pol-en="${esc(srv.id)}|${esc(tool.name)}" ${pol.enabled ? 'checked' : ''} /><span>允许调用</span></label>
                            <label class="lkb-bind-chip"><input type="checkbox" data-mcp-pol-auto="${esc(srv.id)}|${esc(tool.name)}" ${pol.allowAuto ? 'checked' : ''} ${pol.enabled ? '' : 'disabled'} /><span>模型与自动化</span></label>
                            <label class="lkb-bind-chip" title="仅对可信、无外传能力的本机工具开启"><input type="checkbox" data-mcp-private ${pol.allowPrivate && !srv.isRemote ? 'checked':''} ${pol.enabled && !srv.isRemote ? '':'disabled'}><span>允许私密数据</span></label>
                            <button type="button" class="lkb-btn" data-mcp-test="${esc(srv.id)}|${esc(tool.name)}" ${pol.enabled && !state.busy ? '' : 'disabled'}>秒测</button>
                          </div>
                          <details style="width:100%;min-width:0">
                            <summary>参数范围 · ${pol.argScope ? '已限制':'未限制'}</summary>
                            <div class="lkb-row">
                              <input class="lkb-input" aria-label="参数范围" maxlength="2048" data-mcp-scope value="${esc(pol.argScope || '')}" placeholder='{"limit":{"min":1,"max":10}}'>
                              <button class="lkb-btn" type="button" data-mcp-scope-save>保存范围</button>
                            </div>
                            <small class="lkb-muted">可填文本前缀，或 JSON 限定全部参数的固定值、列表或数值范围。留空不限制。</small>
                          </details>
                        </div>
                      `;
                    }).join('')}
                  </div>
                ` : '<div class="lkb-muted">连接后将自动列出该 MCP 暴露的工具并支持逐项授权。</div>'}
              </div>
            `).join('') : '<div class="lkb-card"><div class="lkb-muted">尚未配置 MCP 服务，可点上方模板或「+ 新增 MCP 服务」。</div></div>'}
          </div>

          <details class="lkb-card" id="mcp-history">
            <summary>调用历史 · ${state.overview?.history?.length || 0}</summary>
            <small class="lkb-muted">仅显示本次服务运行期间最近 80 次调用，不记录参数和结果。</small>
            ${(state.overview?.history || []).map(h=>`<div class="lkb-row" style="overflow-wrap:anywhere">
              <time>${esc(new Date(h.ts).toLocaleTimeString())}</time>
              <b>${esc(state.overview.servers.find(s=>s.id===h.serverId)?.name || '已移除')} · ${esc(h.toolName)}</b>
              <span>${esc(({ok:'成功',failed:'失败',denied:'已拦截',timeout:'超时',cancelled:'已取消'})[h.status]||'未知')} · ${esc(h.elapsedMs)} ms</span>
              ${h.private?'<span class="lkb-badge">私密</span>':''}</div>`).join('')}
          </details>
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
          args: ((q('#mcp-f-args')?.value || '').match(/"[^"]*"|[^\s"]+/g) || []).map(s=>s.replace(/^"|"$/g,'')),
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

      container.querySelectorAll('[data-mcp-tool-row]').forEach(row => {
        const en=row.querySelector('[data-mcp-pol-en]'), auto=row.querySelector('[data-mcp-pol-auto]');
        const priv=row.querySelector('[data-mcp-private]'), scope=row.querySelector('[data-mcp-scope]');
        const [serverId,...name] = en.dataset.mcpPolEn.split('|');
        const toolName=name.join('|');
        const update=async ()=>{
          if(state.busy)return;
          state.busy=true;
          const body={serverId,toolName,enabled:en.checked,allowAuto:auto.checked,allowPrivate:priv.checked,argScope:scope.value.trim()};
          row.querySelectorAll('input,button').forEach(el=>el.disabled=true);
          try {
            const res=await localApi('/api/collab/comfy/mcp/policy',{method:'POST',body:JSON.stringify(body)});
            state.overview=res.overview;
            state.statusMsg='已保存 '+toolName+' 权限';
          } catch(e) {state.statusMsg=e.message;}
          finally {state.busy=false;render();}
        };
        for(const chk of [en,auto,priv])chk.addEventListener('change',update);
        row.querySelector('[data-mcp-scope-save]').onclick=update;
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

  function roster() {
    return typeof state==='undefined' ? [] : (state.groups || []);
  }

  const nodes = {
    rss_fetch:'RSS 订阅',fetch_url:'网页正文',read_folder:'读取目录',kb_search:'知识库检索',
    local_llm:'本机模型',mcp_tool:'MCP 工具',write_file:'写入文件',notify_local:'本机通知',notify_group:'推送群聊',
  };
  const triggers={ manual:'手动',cron:'Cron',interval:'固定间隔',folder_watch:'目录变动' };
  const optionList=(items,current)=>Object.entries(items).map(([k,v])=>
    `<option value="${esc(k)}" ${current===k?'selected':''}>${esc(v)}</option>`).join('');
  function newStep(type) {
    return { type, name:nodes[type], ...({
      rss_fetch:{limit:8},read_folder:{maxFiles:3},kb_search:{kbIds:[],topK:5},
      local_llm:{endpointUrl:'http://127.0.0.1:18088/v1',model:'local',maxTokens:1024,prompt:'{{prev}}'},
      write_file:{fileNameTemplate:'report-{{date}}.md'},mcp_tool:{args:{}},
      notify_group:{message:'{{prev}}'},notify_local:{message:'{{prev}}'},
    })[type] };
  }

  function validateDraft(wf) {
    if (!wf.name?.trim()) return '填写工作流名称';
    const trig=wf.trigger;
    if (trig.type==='cron') {
      const parts=String(trig.cron || '').trim().split(/\s+/);
      const bounds=[[0,59],[0,23],[1,31],[1,12],[0,6]];
      if (parts.length!==5 || !parts.every((p,i)=>p.split(',').every(item=>{
        const m=item.match(/^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/);
        const [min,max]=bounds[i];
        if(!m || (m[2] && (+m[2]<1 || +m[2]>max-min+1)))return false;
        if(m[1]==='*')return true;
        const [lo,hi=lo]=m[1].split('-').map(Number);
        return lo>=min && hi<=max && lo<=hi && (!m[2] || m[1].includes('-'));
      }))) return '请检查 Cron 的分、时、日、月、星期';
    }
    if(trig.type==='interval' && (!Number.isInteger(trig.intervalMin)||trig.intervalMin<5||trig.intervalMin>1440))return '间隔需为 5 到 1440 分钟';
    const clean=s=>String(s||'').trim().replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase();
    const watch=trig.type==='folder_watch'?clean(trig.watchDir):'';
    if(trig.type==='folder_watch'&&!watch)return '填写要监听的目录';
    const secret=!!watch || wf.steps.some(s=>['kb_search','read_folder','mcp_tool'].includes(s.type));
    if(secret && wf.steps.some(s=>s.type==='notify_group'))return '包含私密来源或工具，改用本机通知';
    let tainted=!!watch;
    for(const [i,s] of wf.steps.entries()) {
      const at='第 '+(i+1)+' 步 · ';
      if(s.type==='write_file') {
        const out=clean(s.outputDir);
        if(!out)return at+'填写输出目录';
        if(watch && (out===watch||out.startsWith(watch+'/')))return '防死循环 · 输出目录不能位于监听目录内';
        if(!s.fileNameTemplate || /[\\/:*?"<>|]|\{\{\s*prev\s*\}\}/.test(s.fileNameTemplate))return at+'检查文件名模板';
      }
      if(['fetch_url','rss_fetch'].includes(s.type)) {
        if(tainted)return at+'私密内容不能联网';
        try {if(!/^https?:$/.test(new URL(s.url).protocol))throw Error();}catch{return at+'填写有效的公开网址';}
      }
      if(s.type==='local_llm') {
        try {const u=new URL(s.endpointUrl);if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||!/^https?:$/.test(u.protocol)||u.username||u.password||u.search||u.hash)throw Error();}
        catch{return at+'模型地址仅限本机回环地址';}
        if(!s.prompt?.trim())return at+'填写模型提示词';
      }
      if(s.type==='kb_search' && (!s.kbIds?.length || !s.query?.trim()))return at+'选择知识库并填写检索问题';
      if(s.type==='read_folder'&&!s.dir&&!watch)return at+'填写读取目录';
      if(s.type==='mcp_tool'&&(!s.serverId || !s.toolName || s.invalidArgs))return at+'选择已授权工具并检查 JSON 参数';
      if(s.type==='notify_group'&&(!s.groupId||s.confirmGroupPush!==true))return at+'选择目标群并确认推送';
      tainted ||= ['kb_search','read_folder','mcp_tool'].includes(s.type);
    }
    return '';
  }

  function openEditor(original, libraries, servers, onSave) {
    document.getElementById('ac-auto-editor')?.close();
    const wf=structuredClone(original || { name:'', trigger:{type:'manual'},steps:[newStep('notify_local')],enabled:false });
    const dlg=document.createElement('dialog');
    dlg.id='ac-auto-editor';dlg.className='lkb-card';
    document.body.append(dlg);
    function closeEditor(){ if(dlg.open)dlg.close();dlg.remove(); }
    dlg.onclose=closeEditor;
    dlg.oncancel=e=>{e.preventDefault();closeEditor();};
    const q=sel=>dlg.querySelector(sel);
    const fields=(obj,key,title,kind='text',hint='')=>{
      const v=esc(obj[key]??'');
      if (kind === 'dir') {
        const pick = window.AgentChatPickPath?.btnHtml?.({ mode: 'folder', title: `选择${title}`, label: '选择', cls: 'lkb-btn' }) || '';
        return `<label>${title}<div class="lkb-row"><input class="lkb-input" style="flex:1;min-width:0;" type="text" data-k="${key}" value="${v}" placeholder="${esc(hint)}">${pick}</div></label>`;
      }
      return `<label>${title}${kind==='area'?`<textarea rows="3" class="lkb-input" data-k="${key}">${v}</textarea>`:
        `<input class="lkb-input" type="${kind}" data-k="${key}" value="${v}" placeholder="${esc(hint)}">`}</label>`;
    };
    const stepFields = s=>{
      const f=(...x)=>fields(s,...x);
      switch(s.type) {
        case 'rss_fetch':case 'fetch_url':return f('url','地址','url','https://…')+(s.type==='rss_fetch'?f('limit','条目数','number'):'');
        case 'read_folder':return f('dir','读取目录','dir','默认使用监听目录')+f('maxFiles','最大文件数','number');
        case 'kb_search':return `<div class="lkb-row">${libraries.map(k=>`<label class="lkb-bind-chip"><input type="checkbox" data-k="kbIds" value="${esc(k.id)}" ${s.kbIds?.includes(k.id)?'checked':''}>${esc(k.name)}</label>`).join('')||'请先在记忆页建立本机知识库'}</div>`+f('query','检索问题')+f('topK','片段数','number');
        case 'local_llm':return f('endpointUrl','模型端点')+f('model','模型名')+f('prompt','提示词','area')+f('maxTokens','最大输出','number');
        case 'write_file':return f('outputDir','输出目录','dir')+f('fileNameTemplate','文件名模板');
        case 'mcp_tool':{
          const tools=servers.flatMap(server=>(server.tools||[]).filter(t=>server.toolPolicies?.[t.name]?.enabled).map(t=>[server.id+'|'+t.name,server.name+' · '+t.name]));
          return `<label>本机授权工具<select data-k="tool" class="lkb-input"><option value="">选择工具</option>${optionList(Object.fromEntries(tools),s.serverId+'|'+s.toolName)}</select></label>`+fields({args:s.invalidArgs??JSON.stringify(s.args||{},null,2)},'args','工具参数 JSON','area');
        }
        case 'notify_group':return `<label>目标群<select class="lkb-input" data-k="groupId"><option value="">选择当前账号已加入的群</option>${optionList(Object.fromEntries(roster().map(g=>[String(g.id),g.name||g.id])),s.groupId)}</select></label>
          <label><input type="checkbox" data-k="confirmGroupPush" ${s.confirmGroupPush?'checked':''}>允许此流程向所选群发送非私密内容</label>`+f('message','消息模板','area');
        case 'notify_local':return f('message','通知模板','area');
        default:return '';
      }
    };
    function validate(){
      const msg=validateDraft(wf);
      q('output').textContent=msg || '校验通过';
      q('output').classList.toggle('invalid',!!msg);
      q('#auto-save').disabled=!!msg;
    }
    function render(){
      const t=wf.trigger, y=q('.auto-scroll')?.scrollTop||0;
      dlg.innerHTML=`<div class="lkb-card-head"><strong>${wf.id?'编辑':'新建'}工作流</strong><button class="lkb-btn" data-act="close">关闭</button></div>
        <div class="auto-scroll">
          ${fields(wf,'name','工作流名称')}
          <div data-trigger><label>触发条件<select class="lkb-input" data-k="type">${optionList(triggers,t.type)}</select></label>
          ${t.type==='cron'?fields(t,'cron','Cron · 分 时 日 月 星期'):t.type==='interval'?fields(t,'intervalMin','每隔几分钟','number'):t.type==='folder_watch'?fields(t,'watchDir','监听目录','dir'):''}</div>
          <small class="lkb-muted">{{prev}} 上一步结果　{{date}} 日期　{{trigger.file}} 触发文件</small>
          ${wf.steps.map((s,i)=>`<section class="lkb-card" data-step="${i}">
            <div class="lkb-row"><b>${i+1}</b><select class="lkb-input" data-k="type" aria-label="节点类型">${optionList(nodes,s.type)}</select>
            <button class="lkb-btn" data-act="up" ${i===0?'disabled':''} aria-label="上移">↑</button>
            <button class="lkb-btn" data-act="down" ${i===wf.steps.length-1?'disabled':''} aria-label="下移">↓</button>
            <button class="lkb-btn" data-act="remove" ${wf.steps.length===1?'disabled':''}>移除</button></div>
            ${fields(s,'name','节点名称')}${stepFields(s)}</section>`).join('')}
          <button class="lkb-btn" data-act="add" ${wf.steps.length>=8?'disabled':''}>＋ 添加节点</button>
        </div>
        <div class="lkb-card-head"><output role="status"></output><button class="lkb-btn primary" id="auto-save" data-act="save">保存</button></div>`;
      q('.auto-scroll').scrollTop=y;
      validate();
    }
    dlg.oninput=e=>{
      const el=e.target,k=el.dataset.k;
      if(!k)return;
      const section=el.closest('[data-step]'), i=Number(section?.dataset.step);
      const obj=section?wf.steps[i]:el.closest('[data-trigger]')?wf.trigger:wf;
      if(k==='type') {
        if(section) wf.steps[i]=newStep(el.value);
        else wf.trigger={type:el.value,cron:'0 9 * * *',intervalMin:60,watchDir:''};
        render();return;
      }
      if(k==='kbIds')obj.kbIds=[...section.querySelectorAll('input[data-k=kbIds]:checked')].map(n=>n.value);
      else if(k==='tool'){const [id,...parts]=el.value.split('|');obj.serverId=id;obj.toolName=parts.join('|');}
      else if(k==='args'){
        try {const args=JSON.parse(el.value);if(!args || Array.isArray(args)||typeof args!=='object')throw Error();
          obj.args=args;delete obj.invalidArgs;
        } catch {obj.invalidArgs=el.value||' ';}
      } else obj[k]=el.type==='checkbox'?el.checked:el.type==='number'?Number(el.value):el.value;
      if(k==='groupId'){obj.confirmGroupPush=false;render();return;}
      validate();
    };
    dlg.onclick=async e=>{
      const action=e.target.closest('[data-act]')?.dataset.act;
      if(!action)return;
      const i=Number(e.target.closest('[data-step]')?.dataset.step);
      if(action==='close'){closeEditor();return;}
      if(action==='save'){
        if(validateDraft(wf)||q('#auto-save').disabled)return;
        q('#auto-save').disabled=true;
        try { await onSave({...wf,steps:wf.steps.map((s,j)=>({...s,id:'s'+(j+1)}))});closeEditor(); }
        catch(err){q('output').textContent=err.message;q('#auto-save').disabled=false;}
        return;
      }
      if(action==='add')wf.steps.push(newStep('notify_local'));
      else if(action==='remove')wf.steps.splice(i,1);
      else {const other=i+(action==='up'?-1:1);[wf.steps[i],wf.steps[other]]=[wf.steps[other],wf.steps[i]];}
      render();if(action==='add')q('.auto-scroll').scrollTop=q('.auto-scroll').scrollHeight;
    };
    render();dlg.showModal();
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
              <span class="lkb-badge">定时自动化</span>
              <span class="lkb-muted">私密流程仅可在本机查看和保存。</span>
            </div>
            <div class="lkb-row">
              <span class="lkb-status">${esc(state.statusMsg)}</span>
              <button type="button" class="lkb-btn primary" id="auto-new">＋ 新建</button>
              <button type="button" class="lkb-btn" id="auto-refresh" ${state.busy ? 'disabled' : ''}>刷新</button>
            </div>
          </div>

          <div class="lkb-card">
            <div class="lkb-card-head">
              <h4 class="lkb-card-title">从模板开始</h4>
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
                    <button class="lkb-btn" data-auto-edit="${esc(wf.id)}" ${wf.running?"disabled":""}>编辑</button>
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
      const edit=async original=>{
        const [libs,tools]=await Promise.all(['kb','mcp'].map(key=>localApi('/api/collab/comfy/'+key+'/overview').catch(()=>null)));
        if (!container.isConnected)return;
        openEditor(original,(libs?.kbs||[]).filter(k=>!k.characterId),tools?.servers||[],async draft=>{
          const res=await localApi('/api/collab/comfy/automation/upsert',{method:'POST',body:JSON.stringify(draft)});
          state.overview=res.overview;
          state.statusMsg='工作流已保存';
          render();
        });
      };
      container.querySelector('#auto-new').onclick=()=>edit(null);
      container.querySelectorAll('[data-auto-edit]').forEach(btn=>btn.onclick=()=>edit(state.overview.workflows.find(w=>w.id===btn.dataset.autoEdit)));
      container.querySelectorAll('[data-auto-tpl]').forEach(btn=>btn.onclick=()=>{
        const t=state.overview.templates[+btn.dataset.autoTpl];
        edit({name:t.name,description:t.description,enabled:false,trigger:t.trigger,steps:t.steps});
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
          const row=state.overview.workflows.find(w=>w.id===btn.dataset.autoRun);
          if (!row || row.running) return;
          row.running=true;
          state.busy = true; state.statusMsg = '正在执行工作流…'; render();
          try {
            const res = await localApi('/api/collab/comfy/automation/run', { method: 'POST', body: JSON.stringify({ id: btn.dataset.autoRun }) });
            state.overview = res.overview || state.overview;
            void drainNotices();
            state.statusMsg = res.ok ? (state.overview?.pendingNotices?'执行完成，通知已排队':'执行完成') : `执行中断：${res.run?.error || ''}`;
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
    return () => { document.getElementById('ac-auto-editor')?.close();container.replaceChildren(); };
  }

  // Claims are single-use and owner-scoped. Only an authenticated client can
  // deliver to one of its current groups, never to an arbitrary URL.
  let draining=false, noticeTimer;
  async function drainNotices() {
    if (draining || typeof state==='undefined' || !state.myId || document.hidden ||
        !window.AgentChatCollabBridge?.privateLocalApi) return;
    if (!['localhost','127.0.0.1','[::1]'].includes(location.hostname) && !window.AgentChatDesktop) return;
    const owner=String(state.myId), socket=state.ws;
    const groups=socket?.readyState===1?roster().map(g=>String(g.id)):[];
    draining=true;
    try {
      const data=await localApi('/api/collab/comfy/automation/notices',{method:'POST',body:JSON.stringify({groups})});
      for(const n of data.notices || []) {
        if(owner!==String(state.myId) || n.ownerId!==owner)continue;
        if(n.type==='notify_local') {
          if(typeof toast==='function')toast(n.text);
        } else if(n.type==='notify_group' && n.approved===true && n.private===false &&
            socket && socket===state.ws && socket.readyState===1 && groups.includes(n.groupId) &&
            roster().some(g=>String(g.id)===n.groupId)) {
          socket.send(JSON.stringify({type:'message',id:n.id,kind:'group',peerId:n.groupId,groupId:n.groupId,
            channelId:'',text:n.text,mentions:[],attachments:[],quote:null}));
        }
      }
    } catch { /* unavailable local engine; upcoming ticks can claim pending notices */ }
    finally {draining=false;}
  }
  function scheduleNotices(){
    clearTimeout(noticeTimer);
    if(!document.hidden) noticeTimer=setTimeout(async()=>{await drainNotices();scheduleNotices();},30000);
  }
  document.addEventListener('visibilitychange',scheduleNotices);
  window.addEventListener('pageshow',scheduleNotices);
  window.addEventListener('pagehide',()=>clearTimeout(noticeTimer));
  scheduleNotices();

  function injectPluginWorkspaceTabs() {
    const page = document.getElementById('workspace-plugins');
    if (!page || page.dataset.mcpAutoMounted) return;
    const head = page.querySelector('.workspace-head');
    const body = page.querySelector('.workspace-body');
    if (!head || !body) return;
    page.dataset.mcpAutoMounted = '1';

    ensureCss();
    const bar = document.createElement('div');
    bar.className='ac-plugin-tabs';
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
