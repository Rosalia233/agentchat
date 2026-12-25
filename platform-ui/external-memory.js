/* external-memory.js —— #4（2026-12-07）「外部 Agent 记忆接入向导」
 * 入口：记忆页头部「接入外部 Agent」按钮 → window.openExternalMemoryWizard({ botId })。
 * 文件只由用户在浏览器里亲手选择（文件夹 / 文件 / 拖拽），前端读成文本或 base64 后上传给
 * /api/external-memory/preview（只预览，不落盘）→ /import（写入目标 AI Bot，按批次记账）→ /batches/:id/revert（撤销）。
 * 所有外来文本只用 textContent 渲染。
 */
(function () {
  'use strict';
  const SOURCES = [
    { id: 'deepseek-harness', name: 'DeepSeek Harness', hint: '会话目录里的 .jsonl / .md，或 sessions.db（SQLite）' },
    { id: 'claude-code', name: 'Claude Code', hint: '~/.claude/projects 下各项目的 .jsonl' },
    { id: 'codex', name: 'Codex', hint: '~/.codex/sessions 下的 rollout-*.jsonl' },
    { id: 'generic', name: '通用会话', hint: 'JSON / JSONL / Markdown / ChatGPT 导出 conversations.json' },
  ];
  const ACCEPT = /\.(jsonl|json|md|markdown|txt|sqlite3?|db)$/i;
  const MAX_BYTES = 24 * 1024 * 1024;
  const REDACT_LABEL = { privateKey: '私钥', apiKey: '密钥', bearer: '令牌', secretFile: '凭据文件路径', email: '邮箱', idCard: '证件号', phone: '手机号', userPath: '用户目录', homePath: '用户目录', longToken: '长令牌' };
  const st = { source: 'deepseek-harness', files: [], botId: '', bots: [], preview: null, busy: false };
  let dlg = null;

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const token = () => localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
  async function call(path, opts = {}) {
    const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}`, ...(opts.headers || {}) } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  }
  const fmtBytes = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

  function build() {
    dlg = el('dialog', 'xm-dialog');
    dlg.id = 'external-memory-dialog';
    dlg.setAttribute('aria-labelledby', 'xm-title');
    const head = el('header', 'xm-head');
    const h = el('h2', '', '接入外部 Agent 的会话记忆');
    h.id = 'xm-title';
    const x = el('button', 'xm-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', '关闭');
    x.onclick = () => dlg.close();
    head.append(h, x);
    const body = el('div', 'xm-body');
    // 1 来源
    const s1 = el('section', 'xm-step');
    s1.append(el('h3', 'xm-step-h', '① 选择来源'));
    const srcs = el('div', 'xm-sources');
    srcs.setAttribute('role', 'radiogroup');
    for (const s of SOURCES) {
      const b = el('button', 'xm-source');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.source = s.id;
      b.append(el('b', '', s.name), el('small', '', s.hint));
      b.onclick = () => { st.source = s.id; st.preview = null; paint(); };
      srcs.append(b);
    }
    s1.append(srcs);
    // 2 文件
    const s2 = el('section', 'xm-step');
    s2.append(el('h3', 'xm-step-h', '② 选择本机文件夹或会话归档'));
    const drop = el('div', 'xm-drop');
    drop.tabIndex = 0;
    drop.append(el('p', '', '把会话文件 / 文件夹拖到这里，或者：'));
    const pickDir = el('button', 'v3-btn', '选择文件夹');
    pickDir.type = 'button';
    const pickFiles = el('button', 'v3-btn', '选择文件');
    pickFiles.type = 'button';
    const inDir = el('input');
    inDir.type = 'file'; inDir.hidden = true; inDir.multiple = true; inDir.setAttribute('webkitdirectory', '');
    const inFiles = el('input');
    inFiles.type = 'file'; inFiles.hidden = true; inFiles.multiple = true; inFiles.accept = '.jsonl,.json,.md,.markdown,.txt,.sqlite,.sqlite3,.db';
    pickDir.onclick = () => inDir.click();
    pickFiles.onclick = () => inFiles.click();
    inDir.onchange = () => takeFiles(inDir.files);
    inFiles.onchange = () => takeFiles(inFiles.files);
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('is-over'); takeFiles(e.dataTransfer.files); });
    const row = el('div', 'xm-row');
    row.append(pickDir, pickFiles, inDir, inFiles);
    drop.append(row, el('p', 'xm-files', ''));
    s2.append(drop, el('p', 'xm-note', '文件只在你的浏览器里读取后上传给自己的服务；服务端不会去翻你电脑上的其他目录。.web-bot-token、SSH 密钥这类文件会被自动跳过。'));
    // 3 预览与选项
    const s3 = el('section', 'xm-step');
    s3.append(el('h3', 'xm-step-h', '③ 预览、去重与脱敏，挂到哪个 Bot'));
    const opts = el('div', 'xm-opts');
    const botSel = el('select', 'xm-bot');
    botSel.setAttribute('aria-label', '挂载到 Bot');
    botSel.onchange = () => { st.botId = botSel.value; st.preview = null; paint(); loadBatches(); };
    const redact = el('label', 'xm-check');
    const rc = el('input'); rc.type = 'checkbox'; rc.checked = true; rc.className = 'xm-redact';
    redact.append(rc, document.createTextNode(' 隐私脱敏（邮箱 / 手机号 / 证件号 / 密钥 / 用户目录）'));
    const dedupe = el('label', 'xm-check');
    const dc = el('input'); dc.type = 'checkbox'; dc.checked = true; dc.className = 'xm-dedupe';
    dedupe.append(dc, document.createTextNode(' 去重（和这个 Bot 已有记忆比对）'));
    rc.onchange = dc.onchange = () => { st.preview = null; paint(); };
    const label = el('input', 'xm-label');
    label.placeholder = '批次名（可选），例如：12 月项目复盘';
    label.maxLength = 40;
    opts.append(botSel, redact, dedupe, label);
    const prevBtn = el('button', 'v3-btn', '生成预览');
    prevBtn.type = 'button';
    prevBtn.className = 'v3-btn xm-preview-btn';
    prevBtn.onclick = () => doPreview();
    const pv = el('div', 'xm-preview');
    pv.setAttribute('aria-live', 'polite');
    s3.append(opts, prevBtn, pv);
    // 4 批次
    const s4 = el('section', 'xm-step');
    s4.append(el('h3', 'xm-step-h', '已导入批次（可一键撤销）'));
    const bl = el('ul', 'xm-batches');
    s4.append(bl);
    body.append(s1, s2, s3, s4);
    const foot = el('footer', 'xm-foot');
    const status = el('p', 'xm-status');
    status.setAttribute('role', 'status');
    const go = el('button', 'v3-btn is-primary xm-go', '导入并点亮星团');
    go.type = 'button';
    go.onclick = () => doImport();
    foot.append(status, go);
    dlg.append(head, body, foot);
    document.body.append(dlg);
  }
  const $ = (s) => dlg.querySelector(s);
  function setStatus(t) { $('.xm-status').textContent = t || ''; }

  async function takeFiles(list) {
    const arr = [...(list || [])].filter((f) => ACCEPT.test(f.name) && !/(^|[\\/])(\.web-bot-token|\.collab-local-token|\.local-admin-token|id_rsa|id_ed25519)$|[\\/]\.ssh[\\/]/i.test(f.webkitRelativePath || f.name));
    const total = arr.reduce((a, f) => a + f.size, 0);
    if (total > MAX_BYTES) { setStatus(`选中的文件共 ${fmtBytes(total)}，超过 24 MB，请分批导入`); return; }
    st.files = arr;
    st.preview = null;
    setStatus(arr.length ? '' : '没有识别到可导入的会话文件（支持 .jsonl / .json / .md / .txt / .sqlite / .db）');
    paint();
  }
  async function readFiles() {
    const out = [];
    for (const f of st.files) {
      const name = f.webkitRelativePath || f.name;
      if (/\.(sqlite3?|db)$/i.test(f.name)) {
        const buf = new Uint8Array(await f.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        out.push({ name, encoding: 'base64', content: btoa(bin) });
      } else out.push({ name, encoding: 'utf8', content: await f.text() });
    }
    return out;
  }
  function payload(files) {
    return { source: st.source, botId: st.botId, label: $('.xm-label').value.trim(), options: { redact: $('.xm-redact').checked, dedupe: $('.xm-dedupe').checked }, files };
  }
  async function doPreview() {
    if (st.busy) return;
    if (!st.files.length) { setStatus('先选会话文件或文件夹'); return; }
    if (!st.botId) { setStatus('先选要挂载的 AI Bot'); return; }
    st.busy = true; paint(); setStatus('正在读取并解析…');
    try {
      const d = await call('/api/external-memory/preview', { method: 'POST', body: JSON.stringify(payload(await readFiles())) });
      st.preview = d.preview;
      setStatus('');
    } catch (e) { setStatus(`预览失败：${e.message}`); }
    finally { st.busy = false; paint(); }
  }
  async function doImport() {
    if (st.busy || !st.preview) return;
    st.busy = true; paint(); setStatus('正在导入…');
    try {
      const d = await call('/api/external-memory/import', { method: 'POST', body: JSON.stringify(payload(await readFiles())) });
      setStatus(`已导入 ${d.batch.count} 条，星图里会多出「${d.batch.tag}」星团。批次 ${d.batch.id}，随时可在下面撤销。`);
      st.preview = null;
      await loadBatches();
      window.dispatchEvent(new CustomEvent('external-memory-imported', { detail: { botId: st.botId } }));
    } catch (e) { setStatus(`导入失败：${e.message}`); }
    finally { st.busy = false; paint(); }
  }
  async function loadBatches() {
    const ul = $('.xm-batches');
    ul.textContent = '';
    if (!st.botId) return;
    try {
      const d = await call(`/api/external-memory/batches?botId=${encodeURIComponent(st.botId)}`);
      if (!d.batches.length) { ul.append(el('li', 'xm-empty', '这个 Bot 还没有外部导入批次')); return; }
      for (const b of d.batches) {
        const li = el('li', `xm-batch${b.revertedAt ? ' is-reverted' : ''}`);
        const copy = el('span', 'xm-batch-copy');
        copy.append(el('b', '', b.label || b.tag), el('small', '', `${new Date(b.createdAt).toLocaleString('zh-CN')} · ${b.count} 条 · ${b.sessions} 个会话 · ${b.revertedAt ? '已撤销' : b.tag}`));
        li.append(copy);
        if (!b.revertedAt) {
          const rv = el('button', 'v3-btn is-danger', '撤销这一批');
          rv.type = 'button';
          rv.onclick = async () => {
            const ok = typeof confirmAction === 'function' ? await confirmAction({ title: '撤销外部导入', message: `删除这一批导入的 ${b.count} 条记忆？手动改过的条目也会一并删除。`, okText: '撤销' }) : confirm('撤销这一批导入？');
            if (!ok) return;
            rv.disabled = true;
            try { const r = await call(`/api/external-memory/batches/${encodeURIComponent(b.id)}/revert`, { method: 'POST', body: '{}' }); setStatus(`已撤销，删除 ${r.removed} 条`); await loadBatches(); window.dispatchEvent(new CustomEvent('external-memory-imported', { detail: { botId: st.botId } })); }
            catch (e) { setStatus(`撤销失败：${e.message}`); rv.disabled = false; }
          };
          li.append(rv);
        }
        ul.append(li);
      }
    } catch (e) { ul.append(el('li', 'xm-empty', `读取批次失败：${e.message}`)); }
  }
  function paint() {
    dlg.querySelectorAll('.xm-source').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.source === st.source)));
    const total = st.files.reduce((a, f) => a + f.size, 0);
    $('.xm-files').textContent = st.files.length ? `已选 ${st.files.length} 个文件 · ${fmtBytes(total)}${st.files.length <= 4 ? `：${st.files.map((f) => f.name).join('、')}` : ''}` : '还没选文件';
    const sel = $('.xm-bot');
    if (sel.options.length !== st.bots.length + 1) {
      sel.textContent = '';
      sel.append(new Option(st.bots.length ? '挂载到哪个 AI Bot…' : '还没有 AI Bot（先在「AI」页新建）', ''));
      for (const b of st.bots) sel.append(new Option(b.name || b.id, b.id));
    }
    sel.value = st.botId;
    const pv = $('.xm-preview');
    pv.textContent = '';
    const p = st.preview;
    if (p) {
      const grid = el('dl', 'xm-stats');
      const red = Object.entries(p.redactions || {});
      for (const [k, v] of [['文件', p.files], ['会话', p.sessions], ['消息', p.messages], ['将生成记忆', p.entries], ['去重跳过', p.duplicates], ['脱敏处理', red.reduce((a, [, n]) => a + n, 0)]]) {
        const d = el('div'); d.append(el('dt', '', k), el('dd', '', v)); grid.append(d);
      }
      pv.append(grid);
      if (red.length) pv.append(el('p', 'xm-note', `脱敏明细：${red.map(([k, n]) => `${REDACT_LABEL[k] || k} ${n}`).join('、')}`));
      if (p.warnings?.length) pv.append(el('p', 'xm-warn', p.warnings.join('；')));
      pv.append(el('p', 'xm-note', `导入后打上标签「${p.tag}」，在记忆星图里独立成一个星团。`));
      const ul = el('ul', 'xm-samples');
      for (const s of p.samples || []) ul.append(el('li', '', s));
      if (p.samples?.length) pv.append(el('h4', 'xm-sub', '样例（前几条）'), ul);
    }
    $('.xm-preview-btn').disabled = st.busy || !st.files.length || !st.botId;
    $('.xm-go').disabled = st.busy || !p || !p.entries;
  }
  async function open({ botId = '' } = {}) {
    if (!dlg) build();
    st.botId = botId || st.botId;
    try { const d = await call('/api/apibots'); st.bots = Array.isArray(d.bots) ? d.bots : []; } catch { st.bots = []; }
    if (!st.bots.some((b) => b.id === st.botId)) st.botId = st.bots[0]?.id || '';
    paint();
    loadBatches();
    if (!dlg.open) dlg.showModal();
  }
  window.openExternalMemoryWizard = open;
})();
