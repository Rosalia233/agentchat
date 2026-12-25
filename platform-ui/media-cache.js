// Media URLs must pass through window.fetch so the desktop local-bot bridge can authenticate them.
const MediaCache = (() => {
  const DB_NAME = 'agent-chat-media', STORE = 'files';
  const objectUrls = new Map(), pending = new Map(), requests = new WeakMap();
  // A stalled IndexedDB must not hold up every avatar and sticker on the page.
  const readForDisplay = key => bounded(read(key), 800).catch(() => null);
  const managed = path => /^\/(?:media|stickers|api\/space\/posts\/[^/]+\/media\/)/.test(path);
  const loopback = host => /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(host);
  const MISSING_TTL_MS = 5 * 60 * 1000;
  const missingUrls = new Map();
  function isMissingKey(key) {
    const at = missingUrls.get(key);
    if (!at) return false;
    if (Date.now() - at < MISSING_TTL_MS) return true;
    missingUrls.delete(key);
    return false;
  }
  function markMissingKey(key) {
    if (missingUrls.size > 1000) missingUrls.clear();
    missingUrls.set(key, Date.now());
  }
  function normalizeUrl(value) {
    const raw = String(value || '').trim().replace(/\\/g, '/');
    try {
      const url = new URL(raw, location.href);
      if (!/^https?:$/.test(url.protocol) || !managed(url.pathname)) return raw;
      // Only repair stale loopback ports on a loopback page. Remote origins retain their identity.
      if (url.origin === location.origin || (url.hash === '#agentchat-local-avatar' && loopback(url.hostname) && window.AgentChatLocalBots?.native?.()) || (loopback(url.hostname) && loopback(location.hostname)))
        return url.pathname + url.search + url.hash;
    } catch {}
    return raw;
  }
  function currentState() { try { return state; } catch { return null; } }
  function needsAuthOrBridge(value = '') {
    const url = normalizeUrl(value);
    if (url.includes('#agentchat-local-avatar')) return true;
    if (/^\/api\/space\/posts\/[^/]+\/media\//.test(url)) return true;
    const st = currentState();
    return st?.view === 'apibots' || st?.target?.kind === 'apiBot';
  }
  function source(url = '') {
    const localView = currentState()?.view === 'apibots' || currentState()?.target?.kind === 'apiBot';
    return (localView || url.includes('#agentchat-local-avatar')) ? (window.AgentChatLocalBots?.mediaSource?.() || location.origin) : location.origin;
  }
  const cacheKey = url => source(url) + '|'  + normalizeUrl(url);
  function peek(value) {
    const url = normalizeUrl(value);
    if (!url || !managed(url)) return '';
    return objectUrls.get(cacheKey(url)) || '';
  }
  function isMissing(value) {
    const url = normalizeUrl(value);
    if (!url || !managed(url)) return false;
    return isMissingKey(cacheKey(url));
  }
  const bounded = (promise, ms = 2500) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Media operation timed out')), ms);
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
  let dbPromise;
  function openDb() {
    if (!dbPromise) {
      dbPromise = bounded(new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'url' }).createIndex('savedAt', 'savedAt');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(Error('Media database blocked'));
      })).catch(error => { dbPromise = null; throw error; });
    }
    return dbPromise;
  }
  async function read(key) {
    try {
      const db = await openDb();
      return await bounded(new Promise((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }));
    } catch { return null; }
  }
  async function write(key, blob) {
    try {
      const db = await openDb();
      await bounded(new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        if (blob) tx.objectStore(STORE).put({ url: key, blob, size: blob.size, savedAt: Date.now() });
        else tx.objectStore(STORE).delete(key);
        tx.oncomplete = resolve;
        tx.onerror = tx.onabort = () => reject(tx.error);
      }));
    } catch {}
  }
  const validBlob = blob => blob instanceof Blob && blob.size > 0 && /^(image|audio|video)\//i.test(blob.type);
  function evict(key) {
    const old = objectUrls.get(key);
    if (old) URL.revokeObjectURL(old);
    objectUrls.delete(key);
    void write(key, null);
  }
  async function resolve(value, fresh = false) {
    const url = normalizeUrl(value);
    if (!managed(url)) return url;
    const key = cacheKey(url), taskKey = key + (fresh ? '|fresh' : '');
    if (!fresh && isMissingKey(key)) return null;
    if (pending.has(taskKey)) return pending.get(taskKey);
    const task = (async () => {
      if (fresh) {
        evict(key);
        missingUrls.delete(key);
      } else {
        if (objectUrls.has(key)) return objectUrls.get(key);
        const item = await readForDisplay(key);
        if (validBlob(item?.blob)) {
          if (!objectUrls.has(key)) objectUrls.set(key, URL.createObjectURL(item.blob));
          return objectUrls.get(key);
        }
        if (item) evict(key);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const useAuth = needsAuthOrBridge(url);
        const headers = {};
        if (useAuth) {
          const token = currentState()?.token || '';
          if (token) headers.authorization = 'Bearer ' + token;
        }
        const response = await bounded(fetchMedia(url, { credentials: useAuth ? 'include' : 'same-origin', headers, signal: controller.signal, ...(fresh ? { cache: 'reload' } : {}) }), 30500);
        if (response.status === 404 || response.status === 410) {
          markMissingKey(key);
          return null;
        }
        if (!response.ok) return null;
        const blob = await bounded(response.blob(), 30000);
        if (!validBlob(blob)) return null;
        missingUrls.delete(key);
        const objectUrl = URL.createObjectURL(blob);
        objectUrls.set(key, objectUrl);
        void write(key, blob);
        return objectUrl;
      } catch { return url; }
      finally { clearTimeout(timer); }
    })();
    pending.set(taskKey, task);
    try { return await task; } finally { pending.delete(taskKey); }
  }
  async function fetchMedia(url, options) {
    if (!url.includes('#agentchat-local-avatar')) return fetch(url, options);
    const path = new URL(url, location.href);
    const sameOrigin = () => fetch(path.pathname + path.search, options);
    if (!window.AgentChatLocalBots?.native?.()) return sameOrigin();
    const desktop = window.AgentChatDesktop, requestId = crypto.randomUUID();
    const cancel = () => desktop.localBotCancel?.(requestId);
    options.signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await bounded(desktop.localBotRequest({ requestId, path: path.pathname + path.search, method: 'GET', token: currentState()?.token || '' }), 30000);
      if (!result?.ok || result.streamId || result.status < 200 || result.status >= 300) throw Error('Local avatar unavailable');
      const bytes = Uint8Array.from(atob(result.bodyBase64 || ''), c => c.charCodeAt(0));
      return new Response(bytes, { status: result.status, headers: result.headers });
    } catch (error) {
      cancel();
      if (options.signal.aborted) throw error;
      return sameOrigin();
    }
    finally { options.signal.removeEventListener('abort', cancel); }
  }
  const placeholder = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="12" fill="#ddd"/><path d="M12 48l14-18 10 10 8-12 10 20" fill="none" stroke="#888" stroke-width="4"/></svg>');
  async function bindImage(img, value, immediate = false) {
    if (!img || !value) return;
    const url = normalizeUrl(value), ticket = {};
    if (!needsAuthOrBridge(url)) {
      requests.delete(img);
      img.dataset.mediaUrl = url;
      img.dataset.mediaCached = url;
      const cached = peek(url);
      if (cached) {
        if (img.src !== cached) img.src = cached;
        return;
      }
      if (isMissing(url)) {
        if (typeof img.onerror === 'function') {
          const fn = img.onerror;
          img.onerror = null;
          fn.call(img, new Event('error'));
        } else if (!img.closest?.('.avatar') && !img.hasAttribute('data-original-src')) {
          img.src = placeholder;
          img.title ||= '图片暂时无法加载';
        }
        return;
      }
      if (img.getAttribute('src') !== url) img.src = url;
      return;
    }
    if (!immediate && lazyMediaImages && img.loading === 'lazy') {
      requests.delete(img);
      img.dataset.mediaUrl = url;
      img.dataset.mediaCached = url;
      img.dataset.mediaDeferred = url;
      lazyMediaImages.observe(img);
      return;
    }
    const previous = requests.get(img);
    const fallback = previous && previous.handler === img.onerror ? previous.fallback : img.onerror;
    ticket.fallback = fallback;
    img.dataset.mediaUrl = url;
    requests.set(img, ticket);
    img.dataset.mediaCached = url;
    const fail = event => {
      if (requests.get(img) !== ticket) return;
      img.onerror = null;
      if (fallback) {
        fallback.call(img, event);
      } else if (!img.closest('.avatar') && !img.hasAttribute('data-original-src')) {
        img.src = placeholder;
        img.title ||= '图片暂时无法加载';
      }
    };
    let retried = false;
    img.onerror = async event => {
      if (requests.get(img) !== ticket) return;
      if (!retried && managed(url) && !isMissing(url)) {
        retried = true;
        const result = await resolve(url, true);
        if (requests.get(img) !== ticket) return;
        if (result) img.src = result;
        else fail(event);
        return;
      }
      fail(event);
    };
    ticket.handler = img.onerror;
    const result = await resolve(url);
    if (requests.get(img) !== ticket) return;
    if (result) img.src = result;
    else fail(new Event('error'));
  }
  async function stats() {
    try {
      const db = await openDb();
      return await bounded(new Promise((resolve, reject) => {
        let count = 0, bytes = 0;
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
        req.onsuccess = () => { const cur = req.result; if (cur) { count++; bytes += cur.value.size || 0; cur.continue(); } else resolve({ count, bytes }); };
        req.onerror = () => reject(req.error);
      }));
    } catch { return { count: 0, bytes: 0 }; }
  }
  async function clear() {
    for (const url of objectUrls.values()) URL.revokeObjectURL(url);
    objectUrls.clear();
    missingUrls.clear();
    try { const db = await openDb(); await bounded(new Promise((resolve, reject) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).clear(); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); })); } catch {}
  }
  function put(url, blob) {
    if (!validBlob(blob)) return Promise.resolve('');
    const normalized = normalizeUrl(url);
    if (!normalized) return Promise.resolve('');
    const key = cacheKey(normalized);
    const old = objectUrls.get(key);
    if (old) URL.revokeObjectURL(old);
    const objUrl = URL.createObjectURL(blob);
    objectUrls.set(key, objUrl);
    missingUrls.delete(key);
    return write(key, blob).then(() => objUrl);
  }
  return { resolve, bindImage, displayImage: bindImage, normalizeUrl, needsAuthOrBridge, peek, isMissing, stats, clear, put };
})();
window.MediaCache = MediaCache;

// Preserve native lazy loading: observing an offscreen sticker must not fetch it.
const lazyMediaImages = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
  for (const { target: img, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    lazyMediaImages.unobserve(img);
    const url = img.dataset.mediaDeferred;
    delete img.dataset.mediaDeferred;
    if (img.isConnected !== false && url) MediaCache.bindImage(img, url, true);
  }
}, { rootMargin: '160px' }) : null;

function applyMediaCacheToImage(img) {
  const src = img.getAttribute('src') || '';
  const normalized = MediaCache.normalizeUrl(src);
  if (!/^\/(?:media|stickers)\//.test(normalized) || img.dataset.mediaCached === normalized) return;
  if (!MediaCache.needsAuthOrBridge?.(normalized)) {
    const cached = MediaCache.peek?.(normalized);
    img.dataset.mediaUrl = normalized;
    img.dataset.mediaCached = normalized;
    if (cached && img.src !== cached) img.src = cached;
    return;
  }
  MediaCache.bindImage(img, normalized);
}
(function watchMediaImages() {
  const patch = root => root.querySelectorAll?.('img[src]').forEach(applyMediaCacheToImage);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => patch(document));
  else patch(document);
  window.addEventListener('agentchat-bot-source-changed', () => {
    document.querySelectorAll('img[data-media-url]').forEach(img => MediaCache.bindImage(img, img.dataset.mediaUrl));
  });
  const roots = new Set(), images = new Set();
  let scheduled = false;
  const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : queueMicrotask;
  const flush = () => {
    scheduled = false;
    const current = [...roots]; roots.clear();
    for (const node of current) {
      if (node.isConnected === false || current.some(parent => parent !== node && parent.contains?.(node))) continue;
      patch(node);
    }
    for (const img of images) if (img.isConnected !== false) applyMediaCacheToImage(img);
    images.clear();
  };
  new MutationObserver(mutations => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target?.tagName === 'IMG') images.add(m.target);
      for (const node of m.addedNodes || []) {
        if (!(node instanceof Element)) continue;
        if (node.tagName === 'IMG') images.add(node);
        else roots.add(node);
      }
    }
    if (!scheduled && (roots.size || images.size)) { scheduled = true; schedule(flush); }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
})();
