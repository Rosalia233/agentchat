// 官网多线程下载：单条 Tunnel 连接可能被限速，拆成小段并行后再合并。
// 全程不经过第三方，文件仍从 agent-chat.top 下载；失败可随时改用普通下载。
const fastDownload = (() => {
  const defaults = { threads: 8, chunkSize: 1024 * 1024, retries: 4 };
  const $ = (id) => document.getElementById(id);
  const human = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1024))} KB`;
  const speedText = (n) => `${n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'}/s`;
  let running = null;

  async function head(url, options) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(15000) });
        const size = Number(response.headers.get('content-length'));
        if (!response.ok || !Number.isSafeInteger(size) || size < 1) throw new Error(`服务器没有返回正确的文件大小（HTTP ${response.status}）`);
        if (response.headers.get('accept-ranges') !== 'bytes') throw new Error('当前节点不支持分段下载，请使用普通下载');
        return size;
      } catch (error) { lastError = error; await new Promise((r) => setTimeout(r, 500)); }
    }
    throw lastError || new Error('连接下载服务器失败');
  }

  async function range(url, start, end, signal) {
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal });
    const expected = response.headers.get('content-range');
    if (response.status !== 206 || !expected?.startsWith(`bytes ${start}-${end}/`)) {
      throw new Error(`分段请求失败（HTTP ${response.status}）`);
    }
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== end - start + 1) throw new Error(`分段长度不正确（${buffer.byteLength}）`);
    return buffer;
  }

  function filename(url) {
    try { return decodeURIComponent(new URL(url, location.href).pathname.split('/').pop()) || 'Agent-Chat-Setup.exe'; }
    catch { return 'Agent-Chat-Setup.exe'; }
  }

  async function download(url, options = {}) {
    if (running) throw new Error('已有一个加速下载在进行，请先完成或取消它');
    const config = { ...defaults, ...options };
    const controller = new AbortController();
    const progress = options.onProgress || (() => {});
    const state = { phase: '连接服务器…', received: 0, total: 0, speed: 0, paused: false, startedAt: Date.now(), canPause: false };
    let paused = false;
    let resumeWaiters = [];
    const emit = () => progress({ ...state });
    const gate = async () => {
      if (paused) { state.phase = '已暂停'; state.speed = 0; emit(); await new Promise((r) => resumeWaiters.push(r)); }
    };
    const cancel = () => {
      paused = false;
      for (const r of resumeWaiters.splice(0)) r();
      controller.abort();
    };
    running = { cancel, pause: () => { paused = true; }, resume: () => { paused = false; for (const r of resumeWaiters.splice(0)) r(); } };
    try {
      const size = await head(url, controller.signal);
      state.total = size;
      state.canPause = false;
      emit();
      const count = Math.max(1, Math.ceil(size / config.chunkSize));
      const parts = new Array(count);
      const done = new Uint8Array(count);
      const receivedByChunk = new Uint32Array(count);
      let next = 0;
      let finished = 0;
      const t0 = performance.now();
      const tick = setInterval(() => {
        state.received = receivedByChunk.reduce((sum, n) => sum + n, 0);
        state.speed = Math.max(0, Math.round(state.received / Math.max(0.1, (performance.now() - t0) / 1000)));
        emit();
      }, 500);
      try {
        await Promise.all(Array.from({ length: Math.min(config.threads, count) }, async () => {
          while (true) {
            const index = next++;
            if (index >= count) return;
            const start = index * config.chunkSize;
            const end = Math.min(size - 1, start + config.chunkSize - 1);
            let buffer;
            for (let attempt = 0; attempt <= config.retries; attempt += 1) {
              await gate();
              if (controller.signal.aborted) throw new DOMException('下载已取消', 'AbortError');
              if (done[index]) { buffer = parts[index]; break; }
              try {
                buffer = await range(url, start, end, controller.signal);
                parts[index] = buffer;
                done[index] = 1;
                receivedByChunk[index] = buffer.byteLength;
                break;
              } catch (error) {
                if (controller.signal.aborted || attempt >= config.retries) throw error;
                state.phase = `第 ${index + 1} 段重连中…`;
                await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
              }
            }
            finished += 1;
            state.phase = `正在下载 · ${finished}/${count} 段`;
            state.received = receivedByChunk.reduce((sum, n) => sum + n, 0);
            emit();
          }
        }));
      } finally { clearInterval(tick); }
      if (controller.signal.aborted) throw new DOMException('下载已取消', 'AbortError');
      if (parts.some((part) => !part) || parts.reduce((sum, part) => sum + part.byteLength, 0) !== size) throw new Error('文件不完整，没有保存安装包');
      state.phase = '正在合并安装包…';
      state.speed = 0;
      emit();
      // 每一段都验证了长度，整体也核对了字节数；安装时仍会走 Windows/系统自己的校验。
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      const name = options.filename || filename(url);
      if (window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: '安装包', accept: { 'application/octet-stream': [name.toLowerCase().endsWith('.apk') ? '.apk' : '.exe'] } }] });
        const stream = await handle.createWritable();
        await stream.write(blob);
        await stream.close();
      } else {
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
      }
      state.phase = `下载完成 · ${human(size)}`;
      state.received = size;
      state.canPause = false;
      emit();
      return { size, filename: name };
    } finally { running = null; }
  }

  function bind(buttonId, progressId, cancelId, pauseId) {
    const button = $(buttonId);
    if (!button) return;
    const progress = $(progressId);
    const cancelButton = $(cancelId);
    const pauseButton = $(pauseId);
    let active = false;
    const paint = (s) => {
      if (!progress) return;
      const percent = s.total ? Math.min(100, Math.floor(s.received * 100 / s.total)) : 0;
      progress.innerHTML = `<span>${s.phase}</span><span>${human(s.received)} / ${human(s.total)} · ${percent}%${s.speed ? ` · ${speedText(s.speed)}` : ''}</span><div class="dl-track"><i style="width:${percent}%"></i></div>`;
      if (cancelButton) cancelButton.hidden = !active;
      if (pauseButton) { pauseButton.hidden = !active || !s.canPause; pauseButton.textContent = s.paused ? '继续' : '暂停'; }
    };
    button.addEventListener('click', async (event) => {
      if (active) return;
      event.preventDefault();
      active = true;
      const original = button.textContent;
      button.textContent = '正在准备…';
      button.setAttribute('aria-busy', 'true');
      paint({ phase: '连接服务器…', received: 0, total: 0, speed: 0 });
      try { await download(button.href, { onProgress: paint }); }
      catch (error) {
        if (error.name !== 'AbortError') paint({ phase: `${error.message}。可以重试，或点旁边的普通下载。`, received: 0, total: 0, speed: 0 });
        else paint({ phase: '已取消，没有保存不完整的安装包。', received: 0, total: 0, speed: 0 });
      } finally {
        active = false;
        button.textContent = original;
        button.removeAttribute('aria-busy');
        if (cancelButton) cancelButton.hidden = true;
        if (pauseButton) pauseButton.hidden = true;
      }
    });
    cancelButton?.addEventListener('click', () => running?.cancel());
    pauseButton?.addEventListener('click', () => { if (running?.pause && !pauseButton.textContent.includes('继续')) running.pause(); else running?.resume(); });
  }

  return { download, bind, head, range };
})();
