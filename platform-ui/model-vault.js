/* Unified "My Model Vault" UI (platform-ui/model-vault.js)
 * Configure once locally (API keys stay on PC), reuse across Tavern Characters, Collab Studio & Local Bots.
 */
(() => {
  'use strict';

  const STYLE_ID = 'ac-model-vault-style';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
#ac-model-vault {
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
#ac-model-vault::backdrop { background: rgba(6,10,18,.62); backdrop-filter: blur(4px); }
.mv-shell { display: flex; flex-direction: column; max-height: min(88vh, 820px); }
.mv-hd {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid rgba(148,163,184,.16);
}
.mv-hd h3 { margin: 0; font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
.mv-hd small { color: #94a3b8; font-weight: 400; font-size: 12px; }
.mv-body { padding: 16px 18px; overflow-y: auto; display: grid; gap: 16px; }
.mv-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.mv-stat {
  padding: 10px 12px; border-radius: 12px;
  background: rgba(148,163,184,.08); border: 1px solid rgba(148,163,184,.16);
}
.mv-stat b { display: block; font-size: 18px; margin-top: 2px; }
.mv-stat span { font-size: 12px; color: #94a3b8; }
.mv-presets { display: flex; flex-wrap: wrap; gap: 8px; }
.mv-preset-btn {
  padding: 6px 11px; border-radius: 999px; font-size: 12px; cursor: pointer;
  background: rgba(99,102,241,.14); color: #c7d2fe; border: 1px solid rgba(99,102,241,.35);
  transition: .15s;
}
.mv-preset-btn:hover, .mv-preset-btn.is-active {
  background: rgba(99,102,241,.32); color: #fff; border-color: rgba(129,140,248,.75);
}
.mv-form {
  display: grid; gap: 10px; padding: 14px; border-radius: 12px;
  background: rgba(15,23,42,.38); border: 1px solid rgba(148,163,184,.18);
}
.mv-grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.mv-field { display: grid; gap: 4px; font-size: 12px; color: #cbd5e1; }
.mv-field input, .mv-field select {
  width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px;
  background: rgba(15,23,42,.72); color: #f8fafc;
  border: 1px solid rgba(148,163,184,.28); font-size: 13px;
}
.mv-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mv-row > input, .mv-row > select { flex: 1; min-width: 160px; }
.mv-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mv-chip {
  padding: 3px 8px; border-radius: 6px; font-size: 11px; cursor: pointer;
  background: rgba(148,163,184,.14); color: #cbd5e1; border: 1px solid rgba(148,163,184,.22);
}
.mv-chip:hover { background: rgba(99,102,241,.28); color: #fff; }
.mv-btn {
  padding: 7px 12px; border-radius: 8px; font-size: 12.5px; cursor: pointer;
  background: rgba(148,163,184,.16); color: #f1f5f9; border: 1px solid rgba(148,163,184,.26);
}
.mv-btn:hover:not(:disabled) { background: rgba(148,163,184,.28); }
.mv-btn:disabled { opacity: .55; cursor: not-allowed; }
.mv-btn.primary { background: #4f46e5; border-color: #6366f1; color: #fff; }
.mv-btn.primary:hover:not(:disabled) { background: #4338ca; }
.mv-btn.success { background: rgba(16,185,129,.2); border-color: rgba(16,185,129,.5); color: #6ee7b7; }
.mv-btn.danger { background: rgba(239,68,68,.16); border-color: rgba(239,68,68,.4); color: #fca5a5; }
.mv-status { font-size: 12.5px; min-height: 18px; color: #94a3b8; }
.mv-status.is-ok { color: #34d399; }
.mv-status.is-err { color: #f87171; }
.mv-list { display: grid; gap: 8px; }
.mv-card {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  padding: 11px 13px; border-radius: 12px;
  background: rgba(148,163,184,.07); border: 1px solid rgba(148,163,184,.18);
}
.mv-card-main { min-width: 200px; flex: 1; }
.mv-card-title { font-size: 13.5px; font-weight: 600; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mv-tag {
  font-size: 11px; padding: 1px 6px; border-radius: 5px;
  background: rgba(99,102,241,.2); color: #c7d2fe; font-weight: 500;
}
.mv-tag.local { background: rgba(16,185,129,.18); color: #6ee7b7; }
.mv-card-sub { font-size: 11.5px; color: #94a3b8; margin-top: 3px; word-break: break-all; }
.mv-card-acts { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.mv-sec-title { font-size: 13px; font-weight: 600; color: #e2e8f0; margin: 0 0 6px; display: flex; align-items: center; justify-content: space-between; }
.mv-readonly-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; }
.mv-ro-item {
  padding: 8px 10px; border-radius: 10px; font-size: 12px;
  background: rgba(148,163,184,.06); border: 1px solid rgba(148,163,184,.14);
}
.mv-ro-item b { display: block; font-size: 12.5px; margin-bottom: 2px; }
.mv-ro-item small { color: #94a3b8; }
@media (max-width: 640px) {
  .mv-summary, .mv-grid2 { grid-template-columns: 1fr; }
}
`;
    document.head.appendChild(style);
  }

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(action, body) {
    const bridge = window.AgentChatCollabBridge?.privateLocalApi;
    if (!bridge) throw new Error('模型库需要在桌面端（本机引擎在线）打开配置');
    const opts = action === 'list'
      ? { method: 'GET' }
      : { method: 'POST', body: JSON.stringify(body || {}) };
    const res = await bridge('/api/collab/comfy/model-vault/' + action, opts);
    if (!res?.ok) throw new Error(res?.error || '模型库请求失败');
    return res;
  }

  function open(opts = {}) {
    ensureStyles();
    const existing = document.getElementById('ac-model-vault');
    if (existing) existing.remove();

    const dialog = document.createElement('dialog');
    dialog.id = 'ac-model-vault';
    dialog.innerHTML = `
      <div class="mv-shell">
        <header class="mv-hd">
          <div>
            <h3>🗂 我的模型库</h3>
            <small>本机统一配置，酒馆角色卡 / 协作室 / 本地 Bot 处处复用 · API Key 仅存本机绝不上传云端</small>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <button type="button" class="mv-btn" data-mv-doctor title="3 秒检测显卡、本地模型、CLI、云端 API 与手机中继">🩺 环境体检</button>
            <button type="button" class="mv-btn" data-mv-close>关闭</button>
          </div>
        </header>
        <div class="mv-body">
          <div class="mv-summary">
            <div class="mv-stat"><span>云端 / 自定义方案</span><b data-mv-cnt-vault>0</b></div>
            <div class="mv-stat"><span>本机算力实例</span><b data-mv-cnt-local>0</b></div>
            <div class="mv-stat"><span>本机订阅 CLI</span><b data-mv-cnt-cli>0</b></div>
          </div>

          <div>
            <div class="mv-sec-title"><span>1. 新增 / 编辑模型方案（点预设快速填充）</span><button type="button" class="mv-btn" data-mv-reset hidden>取消编辑</button></div>
            <div class="mv-presets" data-mv-presets></div>
          </div>

          <form class="mv-form" data-mv-form>
            <input type="hidden" data-mv-id value="">
            <input type="hidden" data-mv-provider value="custom">
            <div class="mv-grid2">
              <label class="mv-field">方案名称（便于下拉识别）
                <input type="text" data-mv-name maxlength="80" placeholder="如：DeepSeek 角色扮演主力">
              </label>
              <label class="mv-field">API 地址（Base URL）
                <input type="url" data-mv-endpoint required placeholder="https://api.deepseek.com/v1">
              </label>
            </div>
            <div class="mv-grid2">
              <label class="mv-field">API Key（本机接口可留空）
                <input type="password" data-mv-key maxlength="600" placeholder="sk-...（编辑已有方案时留空沿用旧密钥）" autocomplete="new-password">
              </label>
              <label class="mv-field">模型名称（Model ID）
                <div class="mv-row">
                  <input type="text" data-mv-model required maxlength="160" placeholder="deepseek-chat">
                  <button type="button" class="mv-btn" data-mv-fetch-models title="从该接口自动拉取可用模型列表">🔍 拉取模型</button>
                </div>
              </label>
              <label class="mv-field" style="grid-column:1 / -1;">思考强度（Reasoning Effort · 调低或关闭可提速并避免长 JSON 截断）
                <select data-mv-effort style="padding:8px 10px;border-radius:9px;border:1px solid rgba(148,163,184,.28);background:rgba(15,23,42,.55);color:#f1f5f9;font-size:13px;outline:none;">
                  <option value="">默认（由模型自行决定）</option>
                  <option value="off">关闭思考（off · 最快，适合角色卡 / 技能 JSON 生成）</option>
                  <option value="low">低思考（low · 省额度、速度快）</option>
                  <option value="medium">中等思考（medium）</option>
                  <option value="high">高强度思考（high）</option>
                </select>
              </label>
            </div>
            <div class="mv-chips" data-mv-suggested></div>
            <div class="mv-row" style="justify-content:space-between;margin-top:4px;">
              <div class="mv-status" data-mv-status>选一个上方预设或填写任意 OpenAI 兼容接口即可开始。</div>
              <div class="mv-row">
                <button type="button" class="mv-btn success" data-mv-test>⚡ 一键测通</button>
                <button type="submit" class="mv-btn primary" data-mv-save>💾 保存到模型库</button>
              </div>
            </div>
          </form>

          <div>
            <div class="mv-sec-title"><span>2. 已保存的模型方案（点击「选用」或直接在各模块下拉框切换）</span></div>
            <div class="mv-list" data-mv-list></div>
          </div>

          <details>
            <summary class="mv-sec-title" style="cursor:pointer;"><span>3. 本机已就绪算力（算力中枢实例 & 订阅 CLI 汇总）</span></summary>
            <div class="mv-readonly-grid" data-mv-readonly style="margin-top:8px;"></div>
          </details>
        </div>
      </div>
    `;
    document.body.appendChild(dialog);

    const q = (s) => dialog.querySelector(s);
    let data = { presets: [], profiles: [], localSlots: [], cliModels: [] };

    function setStatus(text, kind = '') {
      const el = q('[data-mv-status]');
      el.textContent = text;
      el.className = 'mv-status' + (kind ? ' is-' + kind : '');
    }

    function renderSuggested(models) {
      const box = q('[data-mv-suggested]');
      box.replaceChildren();
      (models || []).slice(0, 12).forEach((m) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mv-chip';
        chip.textContent = m;
        chip.onclick = () => { q('[data-mv-model]').value = m; };
        box.appendChild(chip);
      });
    }

    function resetForm() {
      q('[data-mv-id]').value = '';
      q('[data-mv-provider]').value = 'custom';
      q('[data-mv-name]').value = '';
      q('[data-mv-endpoint]').value = '';
      q('[data-mv-key]').value = '';
      q('[data-mv-key]').placeholder = 'sk-...（本机接口可留空）';
      q('[data-mv-model]').value = '';
      if (q('[data-mv-effort]')) q('[data-mv-effort]').value = '';
      q('[data-mv-reset]').hidden = true;
      q('[data-mv-save]').textContent = '💾 保存到模型库';
      q('[data-mv-presets]').querySelectorAll('.mv-preset-btn').forEach((b) => b.classList.remove('is-active'));
      renderSuggested([]);
    }

    function renderAll() {
      q('[data-mv-cnt-vault]').textContent = String(data.profiles.length);
      q('[data-mv-cnt-local]').textContent = String(data.localSlots.length);
      q('[data-mv-cnt-cli]').textContent = String(data.cliModels.length);

      // Presets
      const pWrap = q('[data-mv-presets]');
      pWrap.replaceChildren();
      (data.presets || []).forEach((preset) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mv-preset-btn';
        b.textContent = preset.label;
        b.title = preset.hint || '';
        b.onclick = () => {
          const curEp = q('[data-mv-endpoint]').value.trim();
          let originChanged = false;
          try { originChanged = Boolean(curEp && new URL(curEp).origin !== new URL(preset.endpoint).origin); } catch { originChanged = true; }
          if (q('[data-mv-id]').value && originChanged) resetForm();
          pWrap.querySelectorAll('.mv-preset-btn').forEach((x) => x.classList.remove('is-active'));
          b.classList.add('is-active');
          q('[data-mv-provider]').value = preset.id;
          q('[data-mv-endpoint]').value = preset.endpoint;
          if (!q('[data-mv-id]').value) {
            q('[data-mv-name]').value = `${preset.label} · ${preset.defaultModel}`;
          }
          q('[data-mv-model]').value = preset.defaultModel;
          renderSuggested(preset.suggestedModels || []);
          setStatus(`已填入「${preset.label}」预设：${preset.hint || ''}`);
        };
        pWrap.appendChild(b);
      });

      // Profiles list
      const listEl = q('[data-mv-list]');
      listEl.replaceChildren();
      if (!data.profiles.length) {
        const empty = document.createElement('div');
        empty.className = 'mv-ro-item';
        empty.innerHTML = '<b>还没有保存云端或自定义方案</b><small>点上方「DeepSeek / OpenRouter / 硅基流动」等预设，填好 API Key 保存即可在酒馆角色卡和协作室里直接下拉选用。</small>';
        listEl.appendChild(empty);
      } else {
        data.profiles.forEach((p) => {
          const card = document.createElement('div');
          card.className = 'mv-card';
          const effortMap = { off: '关闭思考', low: '思考:低', medium: '思考:中', high: '思考:高' };
          const effortLabel = effortMap[p.reasoningEffort] || '';
          card.innerHTML = `
            <div class="mv-card-main">
              <div class="mv-card-title">
                <span>${esc(p.name)}</span>
                <span class="mv-tag ${p.isLocal ? 'local' : ''}">${p.isLocal ? '本机接口' : '云端 API'}</span>
                <span class="mv-tag">${esc(p.model)}</span>
                ${effortLabel ? `<span class="mv-tag">${esc(effortLabel)}</span>` : ''}
              </div>
              <div class="mv-card-sub">${esc(p.endpoint)} · ${p.hasApiKey ? '密钥已存本机 (' + esc(p.keyMask) + ')' : '无密钥'}</div>
            </div>
            <div class="mv-card-acts"></div>
          `;
          const acts = card.querySelector('.mv-card-acts');
          if (typeof opts.onSelect === 'function') {
            const useBtn = document.createElement('button');
            useBtn.type = 'button';
            useBtn.className = 'mv-btn primary';
            useBtn.textContent = '选用';
            useBtn.onclick = () => {
              opts.onSelect(`vault:${p.id}`, p);
              dialog.close();
            };
            acts.appendChild(useBtn);
          }
          const testBtn = document.createElement('button');
          testBtn.type = 'button';
          testBtn.className = 'mv-btn success';
          testBtn.textContent = '⚡ 测通';
          testBtn.onclick = async () => {
            testBtn.disabled = true;
            testBtn.textContent = '测通中…';
            setStatus(`正在测试「${p.name}」连通性…`);
            try {
              const res = await api('test', { id: p.id });
              setStatus(`✅ 「${p.name}」已连通 · 延迟 ${res.latencyMs}ms · 回复: ${res.replyPreview}`, 'ok');
            } catch (err) {
              setStatus(`❌ 「${p.name}」测通失败：${err.message}`, 'err');
            } finally {
              testBtn.disabled = false;
              testBtn.textContent = '⚡ 测通';
            }
          };
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'mv-btn';
          editBtn.textContent = '编辑';
          editBtn.onclick = () => {
            q('[data-mv-id]').value = p.id;
            q('[data-mv-provider]').value = p.provider || 'custom';
            q('[data-mv-name]').value = p.name;
            q('[data-mv-endpoint]').value = p.endpoint;
            q('[data-mv-model]').value = p.model;
            if (q('[data-mv-effort]')) q('[data-mv-effort]').value = p.reasoningEffort || '';
            q('[data-mv-key]').value = '';
            q('[data-mv-key]').placeholder = p.hasApiKey ? `已保存 ${p.keyMask}（留空则沿用旧密钥）` : 'sk-...（可留空）';
            q('[data-mv-reset]').hidden = false;
            q('[data-mv-save]').textContent = '💾 更新方案';
            setStatus(`正在编辑「${p.name}」，修改后点「更新方案」即可。`);
          };
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'mv-btn danger';
          delBtn.textContent = '删除';
          delBtn.onclick = async () => {
            if (!confirm(`确定删除模型方案「${p.name}」吗？`)) return;
            try {
              await api('delete', { id: p.id });
              if (q('[data-mv-id]').value === p.id) resetForm();
              await reload();
              opts.onChanged?.();
              setStatus(`已删除方案「${p.name}」`, 'ok');
            } catch (err) {
              setStatus(err.message, 'err');
            }
          };
          acts.append(testBtn, editBtn, delBtn);
          listEl.appendChild(card);
        });
      }

      // Readonly local slots & CLIs (with one-click select when opened from a role/room)
      const ro = q('[data-mv-readonly]');
      ro.replaceChildren();
      [
        ...data.localSlots.map((s) => ({ id: s.id, title: `🖥️ ${s.label}`, sub: `${s.model || '本机算力中枢'} · ${s.endpoint || '自动唤醒'}` })),
        ...data.cliModels.map((c) => ({ id: c.id, title: `💻 ${c.label}`, sub: '本机订阅 CLI · 免单独填 Key' })),
      ].forEach((item) => {
        const el = document.createElement('div');
        el.className = 'mv-ro-item';
        el.style.display = 'flex';
        el.style.alignItems = 'center';
        el.style.justifyContent = 'space-between';
        el.style.gap = '8px';
        el.innerHTML = `<div style="min-width:0;flex:1;"><b>${esc(item.title)}</b><small>${esc(item.sub)}</small></div>`;
        if (typeof opts.onSelect === 'function' && item.id) {
          const useBtn = document.createElement('button');
          useBtn.type = 'button';
          useBtn.className = 'mv-btn primary';
          useBtn.style.flex = 'none';
          useBtn.textContent = '选用';
          useBtn.onclick = () => {
            opts.onSelect(item.id, item);
            dialog.close();
          };
          el.appendChild(useBtn);
        }
        ro.appendChild(el);
      });
      if (!ro.childElementCount) {
        ro.innerHTML = '<div class="mv-ro-item"><small>暂未检测到本机算力实例或已登录订阅 CLI。</small></div>';
      }
    }

    async function reload() {
      data = await api('list');
      renderAll();
    }

    q('[data-mv-close]').onclick = () => dialog.close();
    if (q('[data-mv-doctor]')) {
      q('[data-mv-doctor]').onclick = () => window.AgentChatEnvDoctor?.open?.();
    }
    q('[data-mv-reset]').onclick = () => { resetForm(); setStatus('已取消编辑。'); };

    q('[data-mv-fetch-models]').onclick = async () => {
      const btn = q('[data-mv-fetch-models]');
      const endpoint = q('[data-mv-endpoint]').value.trim();
      const apiKey = q('[data-mv-key]').value.trim();
      const id = q('[data-mv-id]').value.trim();
      if (!endpoint && !id) { setStatus('请先填写 API 地址再拉取模型列表', 'err'); return; }
      btn.disabled = true;
      btn.textContent = '拉取中…';
      setStatus('正在向接口请求可用模型列表…');
      try {
        const res = await api('remote-models', { id, endpoint, apiKey });
        renderSuggested(res.models || []);
        if (res.models?.length && !q('[data-mv-model]').value.trim()) {
          q('[data-mv-model]').value = res.models[0];
        }
        setStatus(`✅ 成功拉取到 ${res.models?.length || 0} 个模型，点击下方标签即可填入。`, 'ok');
      } catch (err) {
        setStatus(`拉取失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '🔍 拉取模型';
      }
    };

    q('[data-mv-test]').onclick = async () => {
      const btn = q('[data-mv-test]');
      const id = q('[data-mv-id]').value.trim();
      const endpoint = q('[data-mv-endpoint]').value.trim();
      const model = q('[data-mv-model]').value.trim();
      const apiKey = q('[data-mv-key]').value.trim();
      if (!endpoint || !model) { setStatus('请先填写 API 地址和模型名称再测通', 'err'); return; }
      btn.disabled = true;
      btn.textContent = '测通中…';
      setStatus('正在发送测试请求（最多 18 秒）…');
      try {
        const res = await api('test', { id, endpoint, model, apiKey });
        setStatus(`✅ 接口已测通！延迟 ${res.latencyMs}ms · 模型回复：${res.replyPreview}`, 'ok');
      } catch (err) {
        setStatus(`❌ 测通失败：${err.message}`, 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '⚡ 一键测通';
      }
    };

    q('[data-mv-form]').onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = q('[data-mv-save]');
      saveBtn.disabled = true;
      try {
        const payload = {
          id: q('[data-mv-id]').value.trim() || undefined,
          provider: q('[data-mv-provider]').value.trim() || 'custom',
          name: q('[data-mv-name]').value.trim(),
          endpoint: q('[data-mv-endpoint]').value.trim(),
          model: q('[data-mv-model]').value.trim(),
          reasoningEffort: q('[data-mv-effort]') ? q('[data-mv-effort]').value.trim() : '',
          apiKey: q('[data-mv-key]').value.trim(),
        };
        const res = await api('save', payload);
        resetForm();
        await reload();
        opts.onChanged?.(res.profile);
        if (payload.reasoningEffort && !res.profile?.reasoningEffort) {
          setStatus(`⚠️ 已保存「${res.profile.name}」，但当前本机服务版本较旧未保存「思考强度」，请更新并重启桌面端后重试。`, 'err');
        } else {
          setStatus(`✅ 已保存「${res.profile.name}」到我的模型库，现在酒馆角色卡与协作室均可直接选用！`, 'ok');
        }
      } catch (err) {
        setStatus(`保存失败：${err.message}`, 'err');
      } finally {
        saveBtn.disabled = false;
      }
    };

    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    reload().catch((err) => setStatus(err.message || '无法加载模型库，请确认本机服务已启动', 'err'));
  }

  window.AgentChatModelVault = { open };
})();
