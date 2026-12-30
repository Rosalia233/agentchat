(() => {
  let sideButton, floatButton, dialog, listSection, syncBadge, dispatchAllBtn;
  let checking = false, loadingInbox = false, acking = false;
  let lastToken = '', deniedToken = '';
  let cachedToken = '', cachedItems = null, lastCount = 0;
  let canManageFeedback = false;

  const token = () => localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';

  async function api(route, body, timeoutMs = 12000) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0;
    try {
      const r = await fetch(route, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token(), 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      });
      const d = await r.json();
      if (!r.ok) {
        const err = new Error(d.error || '读取失败');
        err.status = r.status;
        throw err;
      }
      return d;
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('请求超时，请稍后重试');
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function makeButton(className) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.hidden = true;
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.textContent = '问题反馈';
    btn.onclick = open;
    return btn;
  }

  function ensureEntries() {
    const host = document.querySelector('.side-actions');
    if (!sideButton && host) {
      sideButton = makeButton('feedback-admin-entry');
      host.append(sideButton);
    } else if (sideButton && host && sideButton.parentElement !== host) {
      host.append(sideButton);
    }
    if (!floatButton) {
      floatButton = makeButton('feedback-admin-entry feedback-admin-float');
      document.body.append(floatButton);
    }
    return [sideButton, floatButton].filter(Boolean);
  }

  function renderButtons(visible, count = 0) {
    lastCount = count;
    const label = count ? '问题反馈 · ' + count + ' 未读' : '问题反馈';
    const hasUnread = count > 0;
    for (const b of ensureEntries()) {
      b.hidden = !visible;
      b.textContent = label;
      b.classList.toggle('has-unread', hasUnread);
      b.setAttribute('aria-label', label);
    }
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'feedback-admin-dialog';
    dialog.setAttribute('aria-label', '问题反馈');

    const head = document.createElement('header');
    const titleWrap = document.createElement('div');
    titleWrap.className = 'feedback-admin-title-wrap';
    const title = document.createElement('h2');
    title.textContent = '问题反馈';
    syncBadge = document.createElement('span');
    syncBadge.className = 'feedback-admin-sync';
    syncBadge.hidden = true;
    titleWrap.append(title, syncBadge);

    const headActions = document.createElement('div');
    headActions.className = 'feedback-admin-head-actions';

    dispatchAllBtn = document.createElement('button');
    dispatchAllBtn.type = 'button';
    dispatchAllBtn.className = 'feedback-admin-dispatch feedback-admin-dispatch-all';
    dispatchAllBtn.textContent = '一键派发未解决';
    dispatchAllBtn.hidden = true;
    dispatchAllBtn.onclick = async () => {
      const unresolved = (cachedItems || []).filter((x) => x && x.status !== 'done');
      if (!unresolved.length) {
        alert('当前没有未解决的问题反馈。');
        return;
      }
      const brief = formatBatchFeedbackForCollab(unresolved);
      if (typeof window.dispatchFeedbackToCollab === 'function') {
        if (dialog?.open) dialog.close();
        await window.dispatchFeedbackToCollab(brief, {
          batch: true,
          count: unresolved.length,
          seqs: unresolved.map((x) => x.seq).filter(Boolean),
        });
      } else {
        try {
          await navigator.clipboard.writeText(brief);
          alert(`已复制全部 ${unresolved.length} 条未解决反馈，请粘贴到协作室输入框。`);
        } catch {
          alert('请打开协作室后输入 @feedback 一键拉取全部未解决反馈。');
        }
      }
    };

    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.onclick = () => dialog.close();
    headActions.append(dispatchAllBtn, close);
    head.append(titleWrap, headActions);

    listSection = document.createElement('section');
    dialog.append(head, listSection);
    document.body.append(dialog);
    return dialog;
  }

  function setSyncHint(text, isError = false) {
    if (!syncBadge) return;
    syncBadge.textContent = text || '';
    syncBadge.hidden = !text;
    syncBadge.classList.toggle('is-error', Boolean(isError));
  }

  function formatFeedbackForCollab(item) {
    if (!item) return '';
    const statusLabel = ({ new: '待处理', read: '已查看', done: '已解决' }[item.status] || '待处理');
    const kindLabel = ({ bug: 'Bug', suggestion: '功能建议', other: '其他' }[item.kind] || item.kind || '反馈');
    const ctx = item.context || {};
    const envBits = [ctx.version && ('版本 ' + ctx.version), ctx.platform, ctx.page].filter(Boolean).join(' · ');
    const timeText = item.createdAt ? new Date(item.createdAt).toLocaleString() : '';
    const lines = [
      `请排查并修复以下线上用户问题反馈（#${item.seq || '?'}${item.id ? ` · ID:${item.id}` : ''} · ${kindLabel} · ${statusLabel}）：`,
      envBits ? `- 环境：${envBits}` : '',
      item.userName ? `- 提交人：${item.userName}` : '',
      timeText ? `- 时间：${timeText}` : '',
      '- 反馈内容：',
      String(item.text || '').trim(),
      '',
      '请先定位根因，再完成修复并给出验证结果。',
      '',
      '【收尾要求】本条反馈 ID 已自动绑定本轮协作：当协作室全部任务修复并验收通过（非手动中止或失败）后，系统会自动将本条反馈标记为「已解决」；若未能完成修复或中途停止，将保持原状态。',
    ].filter((l) => l !== '');
    return lines.join('\n');
  }

  function formatBatchFeedbackForCollab(items) {
    const unresolved = (items || []).filter((x) => x && x.status !== 'done');
    if (!unresolved.length) return '';
    if (unresolved.length === 1) return formatFeedbackForCollab(unresolved[0]);
    const MAX_ITEMS = 20;
    const shown = unresolved.slice(0, MAX_ITEMS);
    const lines = [
      `请按优先级逐条排查并修复以下 ${unresolved.length} 条尚未解决的线上用户问题反馈（可合并关联问题一并修复，最后请按 #编号 逐条给出根因、修复改动与验证结果）：`,
      '',
    ];
    for (let i = 0; i < shown.length; i += 1) {
      const item = shown[i];
      const statusLabel = ({ new: '待处理', read: '已查看', done: '已解决' }[item.status] || '待处理');
      const kindLabel = ({ bug: 'Bug', suggestion: '功能建议', other: '其他' }[item.kind] || item.kind || '反馈');
      const ctx = item.context || {};
      const envBits = [ctx.version && ('版本 ' + ctx.version), ctx.platform, ctx.page].filter(Boolean).join(' · ');
      const timeText = item.createdAt ? new Date(item.createdAt).toLocaleString() : '';
      const metaBits = [
        envBits && `环境：${envBits}`,
        item.userName && `提交人：${item.userName}`,
        timeText && `时间：${timeText}`,
      ].filter(Boolean).join(' ｜ ');
      lines.push(`### ${i + 1}. #${item.seq || '?'}${item.id ? `（ID:${item.id}）` : ''}（${kindLabel} · ${statusLabel}）`);
      if (metaBits) lines.push(metaBits);
      lines.push(String(item.text || '').trim().slice(0, 1200));
      lines.push('');
    }
    if (unresolved.length > MAX_ITEMS) {
      lines.push(`（其余 ${unresolved.length - MAX_ITEMS} 条未解决反馈已省略，可在问题反馈列表继续查看。）`);
    }
    lines.push(
      '【收尾要求】以上反馈 ID 已自动绑定本轮协作：请逐条排查并修复；当本轮协作验收通过并定稿后，系统会自动将上述对应问题反馈标记为「已解决」；若中途停止或验收未通过，将保持原状态。',
    );
    return lines.join('\n').trim();
  }

  function renderInboxItems(items) {
    ensureDialog();
    listSection.replaceChildren();
    const unresolvedCount = (items || []).filter((x) => x && x.status !== 'done').length;
    if (dispatchAllBtn) {
      dispatchAllBtn.hidden = unresolvedCount === 0;
      dispatchAllBtn.disabled = unresolvedCount === 0;
      dispatchAllBtn.textContent = unresolvedCount > 0 ? `一键派发未解决 (${unresolvedCount})` : '一键派发未解决';
    }
    let through = 0;
    for (const item of items || []) {
      through = Math.max(through, item.seq || 0);
      const card = document.createElement('article');
      const meta = document.createElement('small');
      const text = document.createElement('p');
      meta.textContent = ({ new: '待处理', read: '已查看', done: '已解决' }[item.status] || '待处理')
        + ' · #' + item.seq
        + ' · ' + (item.kind || '')
        + ' · ' + (item.context?.version || '')
        + ' · ' + new Date(item.createdAt).toLocaleString();
      text.textContent = item.text;
      card.append(meta, text);
      if (Array.isArray(item.attachments) && item.attachments.length) {
        const attRow = document.createElement('div');
        attRow.className = 'feedback-admin-attachments';
        attRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 8px';
        for (const att of item.attachments) {
          const attUrl = '/api/feedback/attachment/' + encodeURIComponent(item.id) + '/' + encodeURIComponent(att.id);
          const sz = att.size < 1024 * 1024 ? Math.max(1, Math.round((att.size || 0) / 1024)) + ' KB' : ((att.size || 0) / 1024 / 1024).toFixed(1) + ' MB';
          if (att.isImage) {
            const imgBtn = document.createElement('button');
            imgBtn.type = 'button';
            imgBtn.title = `点击查看原图：${att.name} (${sz})`;
            imgBtn.style.cssText = 'padding:3px;border:1px solid rgba(255,255,255,.16);border-radius:8px;background:rgba(255,255,255,.04);cursor:pointer;display:inline-flex;flex-direction:column;align-items:center;gap:3px;max-width:140px';
            const img = document.createElement('img');
            img.alt = att.name;
            img.style.cssText = 'width:128px;height:84px;object-fit:cover;border-radius:6px;display:block;background:rgba(0,0,0,.2)';
            const cap = document.createElement('span');
            cap.textContent = `${att.name} (${sz})`;
            cap.style.cssText = 'font-size:11px;opacity:.8;max-width:128px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
            imgBtn.append(img, cap);
            let blobUrl = '';
            fetch(attUrl, { headers: token() ? { authorization: 'Bearer ' + token() } : {} })
              .then((r) => r.ok ? r.blob() : null)
              .then((b) => { if (b) { blobUrl = URL.createObjectURL(b); img.src = blobUrl; } })
              .catch(() => {});
            imgBtn.onclick = () => {
              if (!blobUrl) return;
              const viewer = document.createElement('dialog');
              viewer.style.cssText = 'max-width:92vw;max-height:90dvh;padding:12px;border-radius:12px;background:#181a20;color:#eee;border:1px solid #3c404b';
              const full = document.createElement('img');
              full.src = blobUrl; full.alt = att.name;
              full.style.cssText = 'max-width:86vw;max-height:78dvh;display:block;border-radius:8px';
              const closeV = document.createElement('button');
              closeV.type = 'button'; closeV.textContent = '关闭';
              closeV.style.cssText = 'margin-top:8px;padding:4px 12px';
              closeV.onclick = () => viewer.close();
              viewer.onclick = (ev) => { if (ev.target === viewer) viewer.close(); };
              viewer.onclose = () => viewer.remove();
              viewer.append(full, closeV);
              document.body.append(viewer);
              viewer.showModal();
            };
            attRow.append(imgBtn);
          } else {
            const dlBtn = document.createElement('button');
            dlBtn.type = 'button';
            dlBtn.textContent = `📄 ${att.name} (${sz})`;
            dlBtn.style.cssText = 'font-size:12px;padding:4px 10px;border-radius:8px';
            dlBtn.onclick = async () => {
              dlBtn.disabled = true;
              try {
                const r = await fetch(attUrl, { headers: token() ? { authorization: 'Bearer ' + token() } : {} });
                if (!r.ok) throw new Error('下载失败 HTTP ' + r.status);
                const b = await r.blob();
                const u = URL.createObjectURL(b);
                const a = document.createElement('a');
                a.href = u; a.download = att.name || att.id;
                document.body.append(a); a.click(); a.remove();
                setTimeout(() => URL.revokeObjectURL(u), 3000);
              } catch (e) { alert(e.message || '下载附件失败'); }
              finally { dlBtn.disabled = false; }
            };
            attRow.append(dlBtn);
          }
        }
        card.append(attRow);
      }
      if (item.resolution) {
        const note = document.createElement('p');
        note.textContent = '解决说明：' + item.resolution;
        card.append(note);
      }
      const actions = document.createElement('div');
      actions.className = 'feedback-admin-actions';
      const dispatchBtn = document.createElement('button');
      dispatchBtn.type = 'button';
      dispatchBtn.className = 'feedback-admin-dispatch';
      dispatchBtn.textContent = '派发到协作室';
      dispatchBtn.onclick = async () => {
        const brief = formatFeedbackForCollab(item);
        if (typeof window.dispatchFeedbackToCollab === 'function') {
          if (dialog?.open) dialog.close();
          await window.dispatchFeedbackToCollab(brief, item);
        } else {
          try { await navigator.clipboard.writeText(brief); alert('已复制该反馈，请粘贴到协作室输入框。'); }
          catch { alert('请打开协作室后输入 @feedback#' + item.seq); }
        }
      };
      actions.append(dispatchBtn);
      if (item.status !== 'done') {
        const done = document.createElement('button');
        done.type = 'button';
        done.textContent = '标记已解决';
        done.onclick = async () => {
          done.disabled = true;
          try {
            await api('/api/feedback/' + encodeURIComponent(item.id), { status: 'done', resolution: '管理员确认已解决' });
            cachedItems = (cachedItems || []).map((x) => (x.id === item.id ? { ...x, status: 'done', resolution: '管理员确认已解决' } : x));
            renderInboxItems(cachedItems);
            void open();
          } catch (e) {
            alert(e.message);
          } finally {
            done.disabled = false;
          }
        };
        actions.append(done);
      }
      card.append(actions);
      listSection.append(card);
    }
    if (!through) {
      const empty = document.createElement('p');
      empty.className = 'feedback-admin-empty';
      empty.textContent = '暂无反馈';
      listSection.append(empty);
    }
    return through;
  }

  async function refresh() {
    const t = token();
    if (t !== lastToken) {
      lastToken = t;
      deniedToken = '';
      cachedToken = '';
      cachedItems = null;
      canManageFeedback = false;
      if (dialog?.open) dialog.close();
      renderButtons(false, 0);
    }
    if (!t) {
      canManageFeedback = false;
      renderButtons(false, 0);
      return;
    }
    if (checking || acking || deniedToken === t || document.hidden) return;
    checking = true;
    try {
      const d = await api('/api/feedback/unread');
      if (t !== token()) return;
      if (d && d.canManage === false) {
        deniedToken = t;
        canManageFeedback = false;
        renderButtons(false, 0);
        return;
      }
      canManageFeedback = true;
      renderButtons(true, Number(d?.count) || 0);
    } catch (e) {
      if (e && e.status === 403) {
        deniedToken = t;
        canManageFeedback = false;
        renderButtons(false, 0);
      }
    } finally {
      checking = false;
      if (t !== token()) void refresh();
    }
  }

  async function open() {
    const t = token();
    ensureDialog();
    ensureEntries();

    if (cachedItems && cachedToken === t) {
      renderInboxItems(cachedItems);
      setSyncHint('正在同步最新…');
    } else {
      listSection.replaceChildren();
      const loading = document.createElement('p');
      loading.className = 'feedback-admin-loading';
      loading.textContent = '正在加载反馈列表…';
      listSection.append(loading);
      setSyncHint('加载中…');
    }
    if (!dialog.isConnected) document.body.append(dialog);
    if (!dialog.open) {
      try { dialog.showModal(); }
      catch { dialog.setAttribute('open', ''); }
    }

    if (loadingInbox) return;
    loadingInbox = true;

    try {
      const d = await api('/api/feedback/inbox', undefined, 20000);
      if (t !== token()) return;
      const items = Array.isArray(d?.items) ? d.items : [];
      cachedToken = t;
      cachedItems = items;
      const through = renderInboxItems(items);
      setSyncHint('');
      renderButtons(true, 0);
      if (through > 0) {
        acking = true;
        const ackOnce = () => api('/api/feedback/ack', { throughSeq: through }, 12000);
        void ackOnce()
          .catch(() => new Promise((r) => setTimeout(r, 1200)).then(ackOnce))
          .finally(() => {
            acking = false;
            void refresh();
          });
      }
    } catch (e) {
      if (e && e.status === 403) {
        deniedToken = t;
        renderButtons(false, 0);
      }
      setSyncHint('同步失败：' + e.message, true);
      if (!cachedItems || cachedToken !== t) {
        listSection.replaceChildren();
        const errP = document.createElement('p');
        errP.textContent = '反馈暂时无法加载：' + e.message;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.textContent = '重试';
        retryBtn.onclick = () => void open();
        listSection.append(errP, retryBtn);
      }
    } finally {
      loadingInbox = false;
    }
  }

  const style = document.createElement('style');
  style.textContent = [
    '.feedback-admin-entry[hidden]{display:none!important}',
    '.feedback-admin-float{position:fixed;right:max(14px,env(safe-area-inset-right));bottom:calc(88px + env(safe-area-inset-bottom));z-index:10050;max-width:calc(100vw - 28px);padding:7px 12px;border:1px solid var(--airy-hairline-strong,#aaa8);border-radius:10px;background:var(--airy-surface-solid,#fff);color:var(--airy-ink,#243044);box-shadow:0 4px 16px rgba(15,23,42,.14);font-size:12px;cursor:pointer}',
    'html.airy-drawer-open .feedback-admin-float,html.airy-compact-home .feedback-admin-float{display:none!important}',
    '.feedback-admin-entry.has-unread{color:#9b4209!important;background:#fff0d0!important;border:2px solid #d58c32!important;font-weight:700}',
    '.feedback-admin-dialog{box-sizing:border-box;width:min(760px,calc(100vw - 24px));max-width:calc(100vw - 24px);max-height:calc(100dvh - 24px);overflow:auto;margin:auto;padding:16px;border:1px solid #aaa8;border-radius:12px;background:var(--airy-surface-solid,#fff);color:var(--airy-ink,#243044)}',
    '.feedback-admin-dialog header{display:flex;position:sticky;top:-16px;z-index:1;background:var(--airy-surface-solid,#fff);align-items:center;justify-content:space-between;gap:12px;padding:4px 0 8px}',
    '.feedback-admin-title-wrap{display:flex;align-items:center;gap:10px;min-width:0}',
    '.feedback-admin-title-wrap h2{margin:0}',
    '.feedback-admin-sync{font-size:12px;color:var(--airy-ink-muted,#64748b)}',
    '.feedback-admin-sync.is-error{color:#c0392b}',
    '.feedback-admin-loading,.feedback-admin-empty{padding:18px 4px;color:var(--airy-ink-muted,#64748b);font-size:13px}',
    '.feedback-admin-dialog header button{flex-shrink:0}',
    '.feedback-admin-head-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}',
    '.feedback-admin-dispatch-all{font-weight:600}',
    '.feedback-admin-dialog article{border-bottom:1px solid #aaa5;padding:12px 0}',
    '.feedback-admin-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}',
    '.feedback-admin-dispatch{background:#3373df;color:#fff;border:none;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer}',
    '.feedback-admin-dispatch:hover{background:#2861c2}',
    '.feedback-admin-dialog p{white-space:pre-wrap;overflow-wrap:anywhere}',
    '.feedback-admin-dialog::backdrop{background:#0006}',
  ].join('');
  document.head.append(style);

  async function markResolved(id, resolution) {
    const cleanId = String(id || '').trim();
    if (!cleanId) throw new Error('缺少反馈 ID');
    const cleanRes = String(resolution || '协作室已修复并验收通过').trim().slice(0, 1800);
    await api('/api/feedback/' + encodeURIComponent(cleanId), { status: 'done', resolution: cleanRes });
    if (Array.isArray(cachedItems)) {
      cachedItems = cachedItems.map((x) => (x && x.id === cleanId ? { ...x, status: 'done', resolution: cleanRes } : x));
      if (dialog?.open) renderInboxItems(cachedItems);
    }
    void refresh();
    return { ok: true, id: cleanId };
  }

  window.AgentFeedback = { refresh, open };
  window.FeedbackAdminBridge = {
    canManage: () => canManageFeedback,
    fetchInbox: () => api('/api/feedback/inbox', undefined, 12000),
    markResolved,
    formatItem: formatFeedbackForCollab,
    formatBatch: formatBatchFeedbackForCollab,
  };
  window.addEventListener('storage', refresh);
  window.addEventListener('focus', () => { deniedToken = ''; void refresh(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  setInterval(refresh, 15000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
  else refresh();
})();
