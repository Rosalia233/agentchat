// 内建「接入本机 QQ Agent」。
// 群友不用 cmd、不用令牌：桌面客户端自己扫本机 QQ Agent，
// 一键把人设/规则/记忆带过来。数据全程留在本机，只把人设文本发给自己的账号。
(() => {
  const desktop = window.AgentChatDesktop;
  const isDesktop = !!desktop?.isDesktop;
  let detected = [];
  let scanning = false;
  let importing = false;
  let collapsed = false;
  let panel = null;

  const EXCLUDED_SEG_RE = /(?:^\.|^\$|^node_modules$|\._(?:removed|backup|bak|old|tmp|temp|deleted)(?:[-_.]|$)|(?:^|[-_.])(?:backup|removed|bak|deleted|trash|snapshot)(?:[-_.]|$))/i;

  function isExcludedQqaItem(item) {
    if (!item || !item.dir) return true;
    const segments = String(item.dir).split(/[/\\]+/).filter(Boolean);
    return segments.some((seg) => EXCLUDED_SEG_RE.test(seg));
  }

  function filterDetectedItems(items) {
    if (!Array.isArray(items)) return [];
    return items.filter((item) => !isExcludedQqaItem(item));
  }

  function getQqaSourceParent(dir) {
    const segments = String(dir || '').split(/[/\\]+/).filter(Boolean);
    if (segments.length <= 1) return '';
    const parents = segments.slice(0, -1);
    if (parents.length >= 3 && /^(?:app|dist|build)$/i.test(parents[parents.length - 1]) && /^resources$/i.test(parents[parents.length - 2])) {
      return parents.slice(-3).join('\\');
    }
    return parents[parents.length - 1] || '';
  }

  function ensureStyles() {
    if (document.getElementById('qqa-bridge-styles')) return;
    const style = document.createElement('style');
    style.id = 'qqa-bridge-styles';
    style.textContent = `
      #workspace-apibots:not(.hidden) {
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      #workspace-apibots .workspace-head {
        position: sticky;
        top: 0;
        z-index: 10;
        flex: 0 0 auto;
        background: var(--airy-surface-solid, #ffffff);
        backdrop-filter: none;
      }
      :root[data-theme="dark"] #workspace-apibots .workspace-head {
        background: var(--airy-surface-solid, #141a25);
      }
      #workspace-apibots .workspace-body.apibot-layout {
        flex: 1 1 auto;
        min-height: 0;
        overflow: auto;
      }
      #workspace-apibots .qqa-panel {
        position: relative;
        z-index: 1;
        flex: 0 0 auto;
        padding: 12px 22px;
        border-bottom: 1px solid var(--airy-hairline, #edf0f5);
        display: flex;
        flex-direction: column;
        gap: 8px;
        background: var(--airy-surface-soft, #f8fafe);
      }
      :root[data-theme="dark"] #workspace-apibots .qqa-panel {
        background: #1a212b;
        border-bottom-color: #242c38;
      }
      .qqa-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      .qqa-head-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .qqa-head-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .qqa-count {
        font-size: 11px;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(51, 115, 223, 0.12);
        color: #2f6cd0;
        font-weight: 500;
      }
      :root[data-theme="dark"] .qqa-count {
        background: rgba(88, 148, 255, 0.18);
        color: #8bb4ff;
      }
      .qqa-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
        max-height: 220px;
        overflow-y: auto;
        padding-right: 4px;
      }
      .qqa-row-title {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .qqa-source-badge {
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 4px;
        background: #eef2f8;
        color: #4b5c74;
        font-weight: 500;
      }
      :root[data-theme="dark"] .qqa-source-badge {
        background: #273244;
        color: #b4c2d6;
      }
    `;
    document.head.append(style);
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (tag === 'button') node.type = 'button';
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function paint(state, detail) {
    if (!panel) return;
    panel.replaceChildren();

    const head = el('div', 'qqa-head');
    const headLeft = el('div', 'qqa-head-left');
    headLeft.append(el('div', 'qqa-title', '本机 QQ Agent'));
    if (state === 'found' && detected.length) {
      headLeft.append(el('span', 'qqa-count', `已发现 ${detected.length} 个`));
    }
    head.append(headLeft);

    const headActions = el('div', 'qqa-head-actions');
    if (isDesktop && state !== 'importing') {
      const pair = el('button', 'qqa-btn', '📱 手机配对');
      pair.onclick = () => openPairDialog();
      headActions.append(pair);
    }
    if (state === 'found') {
      const toggle = el('button', 'qqa-btn', collapsed ? '展开' : '收起');
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.onclick = () => {
        collapsed = !collapsed;
        paint('found');
      };
      headActions.append(toggle);
    }
    if (headActions.childNodes.length) head.append(headActions);
    panel.append(head);

    const desc = el('div', 'qqa-desc');
    const addScan = () => {
      const actions = el('div', 'qqa-head-actions');
      const again = el('button', 'qqa-btn', '重新检测');
      again.onclick = () => scan(true);
      actions.append(again);
      if (typeof desktop.qqaSelectDir === 'function') {
        const choose = el('button', 'qqa-btn', '选择 QQ Agent 文件夹');
        choose.onclick = () => chooseFolder();
        actions.append(choose);
      }
      panel.append(actions);
    };

    if (!isDesktop) {
      desc.textContent = '浏览器版看不到本机 QQ Agent。要用自己的 Bot，请打开 Agent Chat 桌面客户端。';
      panel.append(desc);
      return;
    }
    if (state === 'scanning') {
      desc.textContent = '正在检查这台电脑上有没有 QQ Agent…';
      panel.append(desc);
      return;
    }
    if (state === 'none') {
      desc.textContent = '暂未找到 QQ Agent 数据。可以重新检测以扩大搜索，或直接选择它的安装目录 / data 目录。';
      panel.append(desc);
      addScan();
      return;
    }

    if (state === 'found') {
      if (collapsed) return;
      desc.textContent = '找到了。接进来之后人设、记忆、插件配置都留在本机，不上传服务器。';
      panel.append(desc);
      const list = el('div', 'qqa-list');
      for (const item of detected) {
        const row = el('div', 'qqa-row');
        const info = el('div', 'qqa-info');
        const titleRow = el('div', 'qqa-row-title');
        titleRow.append(el('b', '', item.name || 'QQ Agent'));
        const sourceParent = getQqaSourceParent(item.dir);
        if (sourceParent) {
          titleRow.append(el('span', 'qqa-source-badge', sourceParent));
        }
        info.append(titleRow);
        const memoryLabel = Number.isFinite(item.memoryCount) ? `${item.memoryCount} 条记忆` : item.hasMemory ? '已有记忆目录' : '无记忆目录';
        info.append(el('small', '', `${item.personaLength} 字人设 · ${memoryLabel} · ${item.model || '未知模型'}`));
        info.append(el('small', 'qqa-path', item.dir));
        const use = el('button', 'qqa-btn primary', '接入');
        use.onclick = () => importOne(item, use);
        row.append(info, use);
        list.append(row);
      }
      panel.append(list);
      addScan();
      return;
    }
    if (state === 'importing') {
      desc.textContent = `正在导入「${detail || ''}」…`;
      panel.append(desc);
      return;
    }
    if (state === 'done') {
      desc.textContent = `「${detail || ''}」接进来了。`;
      panel.append(desc);
      const actions = el('div', 'qqa-head-actions');
      const refresh = el('button', 'qqa-btn primary', '刷新看看');
      refresh.onclick = async () => {
        try { await window.refreshApiBotContacts?.(); } catch { /* 忽略 */ }
        location.reload();
      };
      actions.append(refresh);
      panel.append(actions);
      return;
    }
    if (state === 'error') {
      desc.textContent = detail || '出错了';
      panel.append(desc);
      addScan();
    }
  }

  async function importOne(item, button) {
    if (importing) return;
    importing = true;
    let timer;
    try {
      button.disabled = true;
      paint('importing', item.name);
      let created;
      if (typeof desktop.qqaConnect === 'function') {
        // The desktop process verifies the owner, then imports directly through the local service.
        created = await desktop.qqaConnect({ dir: item.dir, token: typeof state !== 'undefined' ? state.token : '' });
        if (!created?.ok) throw new Error(created?.error || '本机接入失败');
      } else {
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), 120000);
        created = await api('/api/apibots/import-qqa', { method: 'POST', body: JSON.stringify({ dir: item.dir }), signal: controller.signal });
      }
      if (!created.bot?.id) throw new Error('接入结果不完整，请刷新 Bot 列表确认');
      paint('done', (created.bot.name||item.name)+(created.alreadyConnected?' · 已有接入，保留现有配置和记忆':' · 已导入'+(created.bot.memoryCount||0)+'条记忆、'+(created.bot.sessionCount||0)+'段历史会话')+(created.bot.importWarnings?.length?'；有'+created.bot.importWarnings.length+'项会话未读取，原始数据仍在QQA':''));
      try {
        if (typeof loadApiBots === 'function') await loadApiBots();
        if (typeof selectApiBot === 'function') await selectApiBot(created.bot.id);
        await window.refreshApiBotContacts?.(true);
      } catch { if (typeof show === 'function') show('status', '接入已完成，列表刷新失败，请刷新页面查看'); }
    } catch (error) {
      const timeout = error?.name === 'AbortError' || error?.name === 'TimeoutError';
      paint('error', timeout ? '接入等待超时。请先刷新 Bot 列表确认是否已完成；再次接入不会重复创建。' : (error?.message || '接入失败，请检查本机 Bot 连接'));
    } finally {
      clearTimeout(timer);
      importing = false;
      button.disabled = false;
    }
  }

  async function scan(manual) {
    if (scanning || importing) return;
    if (!isDesktop) { paint('nosupport'); return; }
    scanning = true;
    paint('scanning');
    try {
      const data = await desktop.qqaDetect({ extended: manual === true });
      if (!data?.ok) throw new Error(data?.error || '检测失败');
      detected = filterDetectedItems(data.found || []);
      collapsed = false;
      paint(detected.length ? 'found' : 'none');
    } catch (error) {
      paint('error', error.message);
    } finally {
      scanning = false;
    }
  }

  async function chooseFolder() {
    if (scanning || importing || typeof desktop.qqaSelectDir !== 'function') return;
    scanning = true;
    try {
      const data = await desktop.qqaSelectDir();
      if (data?.canceled) return;
      if (!data?.ok) throw new Error(data?.error || '读取目录失败');
      if (!data.found?.length) throw new Error('这个文件夹里没有找到 QQ Agent 配置，请选择安装目录或包含 config.json 的 data 目录。');
      const filtered = filterDetectedItems(data.found);
      const picked = filtered.length ? filtered : data.found;
      const byPath = new Map(detected.map(item => [item.dir.toLowerCase(), item]));
      for (const item of picked) byPath.set(item.dir.toLowerCase(), item);
      detected = [...byPath.values()];
      collapsed = false;
      paint('found');
    } catch (error) { paint('error', error.message); }
    finally { scanning = false; }
  }

  function mount() {
    if (!isDesktop) return;
    ensureStyles();
    const head = document.querySelector('#workspace-apibots .workspace-head');
    if (!head) return;
    if (document.querySelector('.qqa-panel')) return;
    panel = document.createElement('div');
    panel.className = 'qqa-panel';
    head.after(panel);
    scan(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();


/**
 * 手机配对：显示二维码和链接。
 * 手机和电脑同一个账号，扫一下就能用电脑上的 Bot。
 */
async function openPairDialog() {
  try {
    const data = await api('/api/local-bots/pair');
    if (!data.ok) return show('status', data.error || '配对信息读取失败');

    if (!data.remoteBase) {
      show('status', '当前本机 Bot 尚未建立手机可用的连接。请在 Windows 客户端检查本机 Bot 的连接状态。');
      return;
    }

    // 弹窗
    let dlg = document.getElementById('pair-dialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'pair-dialog';
      dlg.innerHTML = `
        <form method="dialog" class="dialog-head"><h2>手机配对</h2><button class="icon-btn">×</button></form>
        <div class="dialog-body">
          <p class="muted">用手机扫这个码，或者把链接发到手机打开。同一个账号，电脑上的 Bot 手机上也能用。</p>
          <div id="pair-qr" style="display:flex;justify-content:center;margin:14px 0"></div>
          <input id="pair-url" readonly style="width:100%;font-size:12px">
          <button type="button" class="primary full" id="pair-copy" style="margin-top:10px">复制链接</button>
          <p class="muted" style="margin-top:12px">注意：电脑要保持开机、本机服务要一直运行。</p>
        </div>`;
      document.body.append(dlg);
    }

    const input = dlg.querySelector('#pair-url');
    input.value = data.pairUrl;

    // 生成二维码（用 api.qrserver.com，不依赖本地库）
    const qrBox = dlg.querySelector('#pair-qr');
    qrBox.innerHTML = '';
    const img = document.createElement('img');
    img.src = 'https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=' + encodeURIComponent(data.pairUrl);
    img.alt = '配对二维码';
    img.style.cssText = 'width:220px;height:220px;border-radius:10px;background:#fff;padding:8px';
    img.onerror = () => { qrBox.innerHTML = '<p class="muted">二维码加载失败，直接复制下面的链接。</p>'; };
    qrBox.append(img);

    dlg.querySelector('#pair-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(data.pairUrl);
        show('status', '链接已复制，发到手机打开即可');
      } catch {
        input.select();
        document.execCommand('copy');
        show('status', '链接已复制');
      }
    };

    dlg.showModal();
  } catch (error) {
    show('status', error.message);
  }
}
