/* One-Click Environment Health Check & Self-Heal UI (platform-ui/env-doctor.js) */
(() => {
  'use strict';

  const STYLE_ID = 'ac-env-doctor-style';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
#ac-env-doctor {
  width: min(760px, calc(100vw - 24px));
  max-height: min(88vh, 780px);
  padding: 0;
  border: 1px solid rgba(148,163,184,.28);
  border-radius: 16px;
  background: var(--bg-panel, #171923);
  color: var(--text-primary, #f1f5f9);
  box-shadow: 0 24px 64px rgba(0,0,0,.45);
  overflow: hidden;
}
#ac-env-doctor::backdrop { background: rgba(6,10,18,.62); backdrop-filter: blur(4px); }
.ed-shell { display: flex; flex-direction: column; max-height: min(88vh, 780px); }
.ed-hd {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid rgba(148,163,184,.16);
}
.ed-hd h3 { margin: 0; font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
.ed-hd small { color: #94a3b8; font-size: 12px; display: block; margin-top: 2px; }
.ed-body { padding: 16px 18px; overflow-y: auto; display: grid; gap: 14px; }
.ed-banner {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 12px 14px; border-radius: 12px;
  background: rgba(99,102,241,.12); border: 1px solid rgba(99,102,241,.3);
}
.ed-banner.is-ok { background: rgba(16,185,129,.12); border-color: rgba(16,185,129,.35); }
.ed-banner.is-warn { background: rgba(245,158,11,.12); border-color: rgba(245,158,11,.35); }
.ed-banner.is-error { background: rgba(239,68,68,.14); border-color: rgba(239,68,68,.4); }
.ed-banner b { font-size: 14px; display: block; }
.ed-banner span { font-size: 12px; color: #94a3b8; }
.ed-list { display: grid; gap: 10px; }
.ed-item {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 12px 14px; border-radius: 12px;
  background: rgba(148,163,184,.07); border: 1px solid rgba(148,163,184,.18);
}
.ed-item.is-ok { border-left: 4px solid #10b981; }
.ed-item.is-warn { border-left: 4px solid #f59e0b; }
.ed-item.is-error { border-left: 4px solid #ef4444; }
.ed-item-main { flex: 1; min-width: 240px; }
.ed-item-title { font-size: 13.5px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.ed-badge {
  font-size: 11px; padding: 1px 7px; border-radius: 999px; font-weight: 500;
}
.ed-badge.ok { background: rgba(16,185,129,.2); color: #6ee7b7; }
.ed-badge.warn { background: rgba(245,158,11,.2); color: #fcd34d; }
.ed-badge.error { background: rgba(239,68,68,.22); color: #fca5a5; }
.ed-item-summary { font-size: 12.5px; color: #e2e8f0; margin-top: 4px; }
.ed-item-detail { font-size: 11.5px; color: #94a3b8; margin-top: 2px; line-height: 1.45; }
.ed-btn {
  padding: 7px 12px; border-radius: 8px; font-size: 12.5px; cursor: pointer;
  background: rgba(148,163,184,.16); color: #f1f5f9; border: 1px solid rgba(148,163,184,.26);
  white-space: nowrap;
}
.ed-btn:hover:not(:disabled) { background: rgba(148,163,184,.28); }
.ed-btn:disabled { opacity: .55; cursor: not-allowed; }
.ed-btn.primary { background: #4f46e5; border-color: #6366f1; color: #fff; }
.ed-btn.primary:hover:not(:disabled) { background: #4338ca; }
.ed-toast { font-size: 12.5px; min-height: 18px; color: #94a3b8; }
.ed-toast.is-ok { color: #34d399; }
.ed-toast.is-err { color: #f87171; }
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
    if (!bridge) throw new Error('环境体检需要在桌面端（本机引擎在线）运行');
    const opts = action === 'check'
      ? { method: 'GET' }
      : { method: 'POST', body: JSON.stringify(body || {}) };
    const res = await bridge('/api/collab/comfy/env-doctor/' + action, opts);
    if (!res?.ok) throw new Error(res?.error || '环境体检请求失败');
    return res;
  }

  function open() {
    ensureStyles();
    const existing = document.getElementById('ac-env-doctor');
    if (existing) existing.remove();

    const dialog = document.createElement('dialog');
    dialog.id = 'ac-env-doctor';
    dialog.innerHTML = `
      <div class="ed-shell">
        <header class="ed-hd">
          <div>
            <h3>🩺 一键环境体检 & 自愈</h3>
            <small>3 秒查清引擎、显卡、本地模型、订阅 CLI、模型库、ComfyUI 与手机中继状态</small>
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="ed-btn primary" data-ed-recheck>🔄 重新体检</button>
            <button type="button" class="ed-btn" data-ed-close>关闭</button>
          </div>
        </header>
        <div class="ed-body">
          <div class="ed-banner" data-ed-banner>
            <div>
              <b data-ed-headline>正在并行检测 6 项核心环境…</b>
              <span data-ed-meta>预计 1~2 秒完成</span>
            </div>
          </div>
          <div class="ed-toast" data-ed-toast></div>
          <div class="ed-list" data-ed-list></div>
        </div>
      </div>
    `;
    document.body.appendChild(dialog);

    const q = (s) => dialog.querySelector(s);
    const setToast = (msg, kind = '') => {
      const el = q('[data-ed-toast]');
      el.textContent = msg;
      el.className = 'ed-toast' + (kind ? ' is-' + kind : '');
    };

    function badgeLabel(st) {
      if (st === 'ok') return '正常';
      if (st === 'error') return '异常';
      return '待处理';
    }

    function renderReport(report) {
      const banner = q('[data-ed-banner]');
      banner.className = 'ed-banner ' + (report.errorCount > 0 ? 'is-error' : (report.warnCount > 0 ? 'is-warn' : 'is-ok'));
      q('[data-ed-headline]').textContent = report.headline || '体检完成';
      q('[data-ed-meta]').textContent = `耗时 ${report.durationMs || 0}ms · 健康 ${report.okCount}/${report.total}`;

      const list = q('[data-ed-list]');
      list.replaceChildren();
      (report.items || []).forEach((item) => {
        const row = document.createElement('div');
        row.className = `ed-item is-${item.status || 'warn'}`;
        row.innerHTML = `
          <div class="ed-item-main">
            <div class="ed-item-title">
              <span>${esc(item.title)}</span>
              <span class="ed-badge ${esc(item.status || 'warn')}">${badgeLabel(item.status)}</span>
            </div>
            <div class="ed-item-summary">${esc(item.summary)}</div>
            <div class="ed-item-detail">${esc(item.detail)}</div>
          </div>
          <div class="ed-item-act"></div>
        `;
        if (item.action) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ed-btn primary';
          btn.textContent = item.action.label;
          btn.onclick = async () => {
            if (item.action.id === 'open_model_vault') {
              if (window.AgentChatModelVault?.open) {
                window.AgentChatModelVault.open({ onChanged: () => void runCheck() });
              } else {
                setToast('模型库模块尚未加载，请刷新页面后重试', 'err');
              }
              return;
            }
            btn.disabled = true;
            const prevText = btn.textContent;
            btn.textContent = '修复中…';
            setToast(`正在执行「${prevText}」…`);
            try {
              const res = await api('heal', { actionId: item.action.id });
              setToast(`✅ ${res.message || '修复完成'}`, 'ok');
              await runCheck();
            } catch (err) {
              setToast(`❌ ${err.message || '修复失败'}`, 'err');
              btn.disabled = false;
              btn.textContent = prevText;
            }
          };
          row.querySelector('.ed-item-act').appendChild(btn);
        }
        list.appendChild(row);
      });
    }

    async function runCheck() {
      const btn = q('[data-ed-recheck]');
      btn.disabled = true;
      btn.textContent = '体检中…';
      try {
        const report = await api('check');
        renderReport(report);
      } catch (err) {
        q('[data-ed-banner]').className = 'ed-banner is-error';
        q('[data-ed-headline]').textContent = '无法连接本机引擎（3323）';
        q('[data-ed-meta]').textContent = err.message || '请确认已启动 Agent Chat 桌面端';
        setToast(err.message || '体检失败', 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = '🔄 重新体检';
      }
    }

    q('[data-ed-close]').onclick = () => dialog.close();
    q('[data-ed-recheck]').onclick = () => void runCheck();
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    void runCheck();
  }

  window.AgentChatEnvDoctor = { open };
})();
