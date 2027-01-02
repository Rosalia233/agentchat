/* AgentChat ComfyUI 创作台前端 (platform-ui/comfy-studio.js)
 * 自挂载 #workspace-comfy 工作区（不改 app.js），对接 /api/collab/comfy/*。
 */
(() => {
  'use strict';
  if (window.__agentChatComfyStudioLoaded) return;
  window.__agentChatComfyStudioLoaded = true;

  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const CS_SVG = {
    palette: '<path d="M12 22a1 1 0 0 1 0-10 1 1 0 0 0 0-10A10 10 0 1 0 12 22z"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="10.5" cy="7" r="1"/><circle cx="15" cy="8" r="1"/>',
    import: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
    sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    circle: '<circle cx="12" cy="12" r="8"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    sparkle: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3z"/>',
    bot: '<rect width="18" height="10" x="3" y="11" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><path d="M8 16h.01M16 16h.01"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
    code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/>',
    up: '<path d="m18 15-6-6-6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 12h18"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    folderPlus: '<path d="M12 10v6M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    hardDrive: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>',
    arrowRight: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
    maximize: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
    minimize: '<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>',
    panelLeft: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
    panelRight: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
    book: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
    cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
    wand: '<path d="m15 4-1 2-2 1 2 1 1 2 1-2 2-1-2-1-1-2z"/><path d="M5 19 14 10"/><path d="m11 7 6 6"/><path d="M3 21 5 19"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  };
  const csIcon = (name, size = 14) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${CS_SVG[name] || ''}</svg>`;

  const safeStorageGet = (key, fallback = '') => {
    try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
  };
  const safeStorageSet = (key, val) => {
    try { localStorage.setItem(key, val); } catch {}
  };

  const BATCH_PRESETS = [1, 2, 4, 8, 20, 50];
  const MAX_BATCH_COUNT = 200;
  function clampBatch(raw) {
    const n = Math.round(Number(raw) || 1);
    return Math.max(1, Math.min(MAX_BATCH_COUNT, Number.isFinite(n) ? n : 1));
  }

  const savedStudioMode = safeStorageGet('agent-chat-comfy-studio-mode', 'image');
  const state = {
    open: false,
    mounted: false,
    loading: false,
    studioMode: ['image', 'video', 'comic'].includes(savedStudioMode) ? savedStudioMode : 'image', // 'image' | 'video' | 'comic'
    viewTab: 'catalog', // 'catalog' | 'workbench'
    showEndFrameRow: false,
    tierFilter: '',
    styleFilter: 'all',
    videoSubFilter: 'all',
    catalogQuery: '',
    catalogOnlyReady: false,
    catalogFitOnly: false,
    pendingI2vImage: '',
    batchCount: clampBatch(safeStorageGet('agent-chat-comfy-batch-count', '1')),
    fastDraft: safeStorageGet('agent-chat-comfy-fast-draft', '0') === '1',
    stableBestOf: safeStorageGet('agent-chat-comfy-stable-bestof', '0') === '1',
    justArrivedNames: new Set(),
    gallerySelectMode: false,
    selectedOutputs: new Set(),
    deletingOutputs: false,
    bootstrap: null,
    selectedWorkflowId: safeStorageGet('agent-chat-comfy-last-wf', ''),
    lastWfByMode: {
      image: safeStorageGet('agent-chat-comfy-last-wf-image', ''),
      video: safeStorageGet('agent-chat-comfy-last-wf-video', ''),
    },
    lorasCache: [],
    loraLibFilter: 'character', // 'all' | 'character' | 'style' | 'mounted'
    loraLibFamily: 'all',
    loraLibQuery: '',
    charBarExpanded: false,
    boundRoomByWfId: new Map(), // workflowId -> bound room object
    unifiedCreativeRoom: null, // shared unified creative collab room across image/video/comic
    drivesCache: [],
    dismissedOnboarding: false,
    onboardDrive: '',
    onboardFolderName: 'AgentChat-ComfyWorkspace',
    onboardExistingDir: '',
    leftCollapsed: true,
    canvasMode: 'preview',
    previewPick: null,
    proUi: safeStorageGet('agent-chat-comfy-pro-ui', '0') === '1',
    rightCollapsed: false,
    rightTab: (['prompt', 'director', 'outputs', 'params', 'loras'].includes(localStorage.getItem('agent-chat-comfy-right-tab'))
      ? localStorage.getItem('agent-chat-comfy-right-tab')
      : 'prompt'),
    directorSubMode: (['ai', 'bridge', 'relay'].includes(safeStorageGet('agent-chat-comfy-director-mode', 'ai'))
      ? safeStorageGet('agent-chat-comfy-director-mode', 'ai')
      : 'ai'),
    directorStoryDraft: '',
    directorTargetKeyframes: 6,
    directorAutoMode: 'full_auto',
    directorShootStyle: (['single_take', 'multicam_cut', 'bridge'].includes(safeStorageGet('agent-chat-comfy-dir-shoot-style', 'single_take'))
      ? safeStorageGet('agent-chat-comfy-dir-shoot-style', 'single_take')
      : 'single_take'),
    directorAnchorImage: '',
    directorAnatomyGuard: safeStorageGet('agent-chat-comfy-dir-anatomy-guard', '1') !== '0',
    directorAutoRefine: safeStorageGet('agent-chat-comfy-dir-auto-refine', '0') === '1',
    directorKeyframes: [],
    enhancingVideoNames: new Set(),
    promptMode: (['direct', 'local_polish', 'collab_ai'].includes(safeStorageGet('agent-chat-comfy-prompt-mode', 'direct'))
      ? safeStorageGet('agent-chat-comfy-prompt-mode', 'direct')
      : 'direct'),
    polisherStatus: null,
    polisherDraft: '',
    polisherAutoRun: safeStorageGet('agent-chat-comfy-polisher-autorun', '1') !== '0',
    polisherOverwriteNeg: safeStorageGet('agent-chat-comfy-polisher-ow-neg', '1') !== '0',
    polisherUseCurrent: safeStorageGet('agent-chat-comfy-polisher-use-cur', '0') === '1',
    polisherDevice: (['cpu', 'gpu'].includes(safeStorageGet('agent-chat-comfy-polisher-device', 'cpu'))
      ? safeStorageGet('agent-chat-comfy-polisher-device', 'cpu')
      : 'cpu'),
    polisherModelPath: safeStorageGet('agent-chat-comfy-polisher-model', ''),
    polisherBusy: false,
    polisherLastResult: null,
    polisherError: '',
    polisherShowDownloads: false,
    polisherHistoryByWfId: (() => {
      const m = new Map();
      try {
        const raw = localStorage.getItem('agent-chat-comfy-polisher-history-v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
              if (Array.isArray(v) && v.length) m.set(k, v.slice(-12));
            }
          }
        }
      } catch {}
      return m;
    })(), // wfId -> [{ user, positive, negative }]
    directorEngine: (['local', 'collab'].includes(safeStorageGet('agent-chat-comfy-director-engine', 'local'))
      ? safeStorageGet('agent-chat-comfy-director-engine', 'local')
      : 'local'),
    localDirectorModelPath: safeStorageGet('agent-chat-comfy-local-dir-model', ''),
    localDirectorDevice: (['cpu', 'gpu'].includes(safeStorageGet('agent-chat-comfy-local-dir-device', 'cpu'))
      ? safeStorageGet('agent-chat-comfy-local-dir-device', 'cpu')
      : 'cpu'),
    localDirectorBusy: false,
    localDirectorError: '',
    localDirectorPlan: null,
    localDirectorHistory: [],
    directorPollTimer: 0,
    catalogPolisherExpanded: false,
    catalogEnhancerExpanded: false,
    dlDockCollapsed: safeStorageGet('agent-chat-comfy-dl-dock-collapsed', '0') === '1',
    comicState: null,
    comicLoading: false,
    selectedComicId: safeStorageGet('agent-chat-comfy-last-comic', ''),
    comicBusyStoryboard: false,
    comicFastDraft: safeStorageGet('agent-chat-comfy-comic-fast-draft', '0') === '1',
    comicShowBubbles: safeStorageGet('agent-chat-comfy-comic-bubbles', '1') !== '0',
    comicShowNumbers: true,
    comicBwFilter: false,
    comicShowNeg: false,
    comicExporting: false,
    comicPollTimer: 0,
    comicLastSig: '',
    directShowNeg: false,
    directDraftByWfId: new Map(), // wfId -> { pos, neg, rev }
    aiAutoRun: localStorage.getItem('agent-chat-comfy-ai-autorun') !== '0',
    aiPerm: (() => { try { const v = localStorage.getItem('agent-chat-comfy-ai-perm'); return (v === 'assist' || v === 'auto') ? v : 'observe'; } catch { return 'observe'; } })(),
    aiEngine: (() => { try { return localStorage.getItem('agent-chat-comfy-ai-engine') === 'local' ? 'local' : 'room'; } catch { return 'room'; } })(),
    polisherModelLabel: '',
    aiPromptDraft: '',
    aiBridge: {
      busy: false,
      wfId: '',
      roomId: '',
      turnId: '',
      streamingText: '',
      replyText: '',
      error: '',
      pendingAction: null,
      lastAppliedAction: null,
      statusNote: '',
    },
    aiStreamController: null,
    galleryOpen: null, // legacy unused flag kept for safety
    activeJob: null,
    jobEventSource: null,
    showRawJson: false,
    graphViewByWfId: new Map(), // wfId -> { positions, nodeIdsSig, customPositions, scale, tx, ty, initialized, selectedNodeId }
    objectUrls: new Map(), // output url -> blob url
    toastTimer: 0,
    dlPollTimer: 0,
    runtimeBusy: false,
  };

  function readLocalBridge() {
    try {
      const raw = localStorage.getItem('agent-chat-local-bots-v1') || sessionStorage.getItem('agent-chat-local-bots-s') || '';
      const v = raw ? JSON.parse(raw) : null;
      if (v && v.enabled !== false && v.token) return v;
    } catch {}
    return null;
  }

  function authHeaders() {
    const b = readLocalBridge();
    if (b?.token) return { authorization: 'Bearer ' + b.token };
    const plat = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    return plat ? { authorization: 'Bearer ' + plat } : {};
  }

  let apiBaseCache = null;
  let apiBaseCacheAt = 0;
  let apiBasePending = null;
  const API_BASE_CACHE_TTL_MS = 20_000;

  function invalidateApiBaseCache() {
    apiBaseCache = null;
    apiBaseCacheAt = 0;
  }

  async function resolveApiBase() {
    const now = Date.now();
    if (apiBaseCache && (now - apiBaseCacheAt) < API_BASE_CACHE_TTL_MS) {
      return apiBaseCache;
    }
    if (apiBasePending) return apiBasePending;
    apiBasePending = (async () => {
      const bridge = window.AgentChatCollabBridge;
      if (bridge?.ensureDesktopCollabBridge) {
        await bridge.ensureDesktopCollabBridge().catch(() => {});
      }
      try {
        const dInfo = typeof window.AgentChatDesktop?.collabBridge === 'function'
          ? await window.AgentChatDesktop.collabBridge()
          : null;
        if (dInfo?.ok && dInfo?.baseUrl && dInfo?.token) {
          return { base: String(dInfo.baseUrl).replace(/\/+$/, ''), headers: { authorization: 'Bearer ' + dInfo.token } };
        }
      } catch {}
      const b = readLocalBridge();
      if (b?.token) {
        try {
          const health = await fetch('http://127.0.0.1:3323/api/collab-health', { signal: AbortSignal.timeout(800) });
          if (health.ok) return { base: 'http://127.0.0.1:3323', headers: { authorization: 'Bearer ' + b.token } };
        } catch {}
      }
      return { base: '', headers: authHeaders() };
    })()
      .then((res) => {
        apiBaseCache = res;
        apiBaseCacheAt = Date.now();
        return res;
      })
      .finally(() => {
        apiBasePending = null;
      });
    return apiBasePending;
  }

  const mediaPending=new Map();
  let mediaEpoch=0,mediaCount=0;
  const mediaQueue=[];
  function pumpMedia(){
    while(mediaCount<4&&mediaQueue.length){
      const item=mediaQueue.shift();
      const anyLive = item.anyDetachedSafe || (item.slots && [...item.slots].some((s) => s?.isConnected));
      if(item.epoch!==mediaEpoch||!anyLive){item.done('');continue}
      mediaCount++;
      loadMediaBlob(item.url,item.epoch).then(item.done,()=>item.done('')).finally(()=>{mediaCount--;pumpMedia()});
    }
  }
  function fetchBlobUrl(url,slot){
    if(state.objectUrls.has(url))return Promise.resolve(state.objectUrls.get(url));
    if(mediaPending.has(url)){
      const item=mediaPending.get(url);
      if (slot) item.slots?.add(slot);
      else item.anyDetachedSafe = true;
      return item.promise;
    }
    const item={url,slots:new Set(slot ? [slot] : []),anyDetachedSafe:!slot,epoch:mediaEpoch};
    item.promise=new Promise(done=>item.done=done).finally(()=>{if(mediaPending.get(url)===item)mediaPending.delete(url)});
    mediaPending.set(url,item);mediaQueue.push(item);pumpMedia();return item.promise;
  }
  let galleryObserver, graphObserver;
  function observeCard(slot,fn){
    if(!slot||!window.IntersectionObserver)return void fn();
    galleryObserver??=new IntersectionObserver(entries=>{
      for(const e of entries)if(e.isIntersecting){galleryObserver.unobserve(e.target);e.target._csLoad?.();delete e.target._csLoad}
    },{rootMargin:'260px 0px'});
    slot._csLoad=fn;galleryObserver.observe(slot);
  }
  const deviceApi=action=>comfyApi('/api/collab/comfy/devices',{method:'POST',body:JSON.stringify(action)});
  async function editDevices(){
    const d=document.createElement('dialog');d.className='cs-devices';
    d.innerHTML='<header><b>同账号创作台</b><button type="button" aria-label="关闭">×</button></header><section>检查连接中…</section>';
    document.body.append(d);d.showModal();d.onclose=()=>d.remove();
    d.querySelector('button').onclick=()=>d.close();
    const box=d.querySelector('section');
    async function update(action='status'){
      try{
       const result=await deviceApi({action});
       if(!result.accountOnly){box.textContent='请更新并重启本机 AC 测试服务。';return}
       box.innerHTML='<p>仅本机和测试版。使用同一机主账号登录即可查看进度、提交任务和下载成品。退出或更换账号会关闭创作台。</p><button></button>';
       const btn=box.querySelector('button');btn.textContent=result.enabled?'关闭同账号访问':'开启同账号访问';
       btn.onclick=()=>{btn.disabled=true;update(result.enabled?'stop':'start')};
      }catch(e){box.textContent=e.message}
    }
    await update();
  }

  let pendingStudioFrame = 0;
  let bootstrapEpoch = 0;
  let catalogRequest = 0;
  let downloadRevision = 0;
  let switchingDownloadSource = false;
  let quietRefreshSeq = 0;
  let openingStudio = null;
  function refreshLiveView() {
    if (!state.open || pendingStudioFrame) return;
    const update = () => {
      pendingStudioFrame = 0;
      if (!state.open) return;
      const focus = document.activeElement;
      const editing = document.getElementById('workspace-comfy')?.contains(focus)
        && (focus?.matches('input, textarea, select') || focus?.isContentEditable);
      if (editing || document.hidden) {
        pendingStudioFrame = setTimeout(update, 500);
        return;
      }
      renderBody();
    };
    update();
  }

  function askConfirmStartComfy(message) {
    return window.confirm(String(message || '本机 ComfyUI 未运行') + '\n是否启动本机 ComfyUI 并继续本次操作？');
  }

  let devicePoll=0,lastActivity='',polling=false;
  function watchDevices(){
    if(devicePoll)return;
    devicePoll=setInterval(async()=>{
      if(polling||!state.open||document.hidden||!state.bootstrap?.localExecution||state.loading)return;
      polling=true;
      const epoch=bootstrapEpoch;
      try{
        const {activity}=await deviceApi({action:'activity'});if(!activity?.length||!state.open||epoch!==bootstrapEpoch)return;
        const sig=JSON.stringify(activity);if(sig===lastActivity)return;
        const existing=state.bootstrap.jobs||[];
        if(activity.every(([id,status,count])=>existing.some(j=>j.id===id&&j.status===status&&j.outputs?.length===count))){lastActivity=sig;return}
        const out=await comfyApi('/api/collab/comfy/jobs');if(!state.open||epoch!==bootstrapEpoch||!Array.isArray(out?.jobs))return;
        state.bootstrap.jobs=out.jobs;lastActivity=sig;
        const job=pickActiveLiveJob(out.jobs);
        if(job&&job.id!==state.activeJob?.id){state.activeJob=job;subscribeJobEvents(job.id)}
        const hasPlayingVideo = [...document.querySelectorAll('#workspace-comfy video')].some((v) => !v.paused && !v.ended);
        if(state.viewTab==='workbench'&&state.rightTab==='outputs'&&!document.querySelector('dialog[open]')&&!hasPlayingVideo)refreshLiveView();
        else showToast('远程任务有更新，可在成品栏查看','ok');
      }catch{}finally{polling=false}
    },6000);
  }

  let studioHost = null, hostProbe = null, hostProbeFailedAt = 0;
  async function selectStudioHost({ force = false } = {}) {
    if (studioHost) return studioHost;
    if (hostProbe) return hostProbe;
    if (!force && hostProbeFailedAt && (Date.now() - hostProbeFailedAt) < 5000) return null;
    const pending = (async () => {
      const desktop = await window.AgentChatDesktop?.collabBridge?.().catch(() => null);
      const desktopBase = /^http:\/\/127\.0\.0\.1:332[23]\/?$/.test(desktop?.baseUrl || '')
        ? String(desktop.baseUrl).replace(/\/+$/, '')
        : '';
      const token = desktopBase
        ? desktop.token
        : (/^(127\.0\.0\.1|localhost)$/.test(location.hostname) ? readLocalBridge()?.token : '');
      if (!token) {
        hostProbeFailedAt = Date.now();
        return null;
      }
      const candidates = Array.from(new Set([desktopBase, 'http://127.0.0.1:3323', 'http://127.0.0.1:3322'].filter(Boolean)));
      for (const base of candidates) {
        const host = { base, token };
        try {
          const r = await studioFetch('/api/collab/comfy/devices', { signal: AbortSignal.timeout(2500) }, host);
          if (r.ok && (await r.json()).ok) {
            hostProbeFailedAt = 0;
            return (studioHost = host);
          }
        } catch {}
      }
      hostProbeFailedAt = Date.now();
      return null;
    })().finally(() => {
      if (hostProbe === pending) hostProbe = null;
    });
    hostProbe = pending;
    return pending;
  }
  function studioFetch(path,opts,host=studioHost){
    const url=new URL(path,host.base);
    if(url.origin!==host.base||!url.pathname.startsWith('/api/collab/comfy/'))throw Error('无效的创作台地址');
    return fetch(url.href,{...opts,credentials:'omit',redirect:'error',targetAddressSpace:'loopback',headers:{...opts.headers,authorization:'Bearer '+host.token}});
  }
  async function comfyApi(path, opts = {}) {
    const timeoutMs = Number(opts.timeoutMs) || 35000;
    const reqOpts = {
      ...opts,
      headers: {
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
      signal: opts.signal || AbortSignal.timeout(timeoutMs),
    };
    if (path.startsWith('/api/collab/comfy/') && await selectStudioHost()) {
      let fellThrough = false;
      try {
        const resp = await studioFetch(path, reqOpts);
        if (resp.status === 401) {
          studioHost = null;
          hostProbeFailedAt = Date.now();
          fellThrough = true;
        } else {
          const data = await resp.json().catch(() => ({ ok: false, error: '创作台服务未返回有效信息' }));
          if (!resp.ok || data.ok === false) {
            throw Object.assign(Error(data.error || '创作台请求失败'), { status: resp.status, data });
          }
          return data;
        }
      } catch (err) {
        if (opts.signal?.aborted || err?.name === 'AbortError' || err?.status) throw err;
        studioHost = null;
        hostProbeFailedAt = Date.now();
        fellThrough = true;
      }
      if (fellThrough && !opts.signal) {
        reqOpts.signal = AbortSignal.timeout(timeoutMs);
      }
    }
    if (window.AgentChatCollabBridge?.collabFetch) {
      try {
        const out = await window.AgentChatCollabBridge.collabFetch(path, reqOpts);
        const resp = out?.resp || out;
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 401 && !opts._retriedAuth) {
          studioHost = null;
          hostProbe = null;
          invalidateApiBaseCache();
          const fresh = await window.AgentChatDesktop?.collabBridge?.().catch(() => null);
          if (fresh?.ok && fresh?.baseUrl && fresh?.token) {
            const healedBase = String(fresh.baseUrl).replace(/\/+$/, '');
            studioHost = { base: healedBase, token: fresh.token };
            const retryResp = await fetch(`${healedBase}${path}`, {
              ...reqOpts,
              headers: { ...reqOpts.headers, authorization: 'Bearer ' + fresh.token },
            });
            const retryData = await retryResp.json().catch(() => ({}));
            if (retryResp.ok && retryData.ok !== false) return retryData;
          }
        }
        if (!resp.ok || data.ok === false) {
          throw Object.assign(new Error(data.error || `请求失败 (${resp.status})`), { status: resp.status, data });
        }
        return data;
      } catch (err) {
        if (!String(err?.message || '').includes('未找到可用协作引擎')) throw err;
      }
    }
    const target = await resolveApiBase();
    const headers = {
      ...target.headers,
      ...reqOpts.headers,
    };
    const resp = await fetch(`${target.base}${path}`, {
      ...reqOpts,
      headers,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw Object.assign(new Error(data.error || `请求失败 (${resp.status})`), { status: resp.status, data });
    }
    return data;
  }

  const MAX_OBJECT_URLS = 80;
  function touchObjectUrl(relUrl, objUrl) {
    if (state.objectUrls.has(relUrl)) state.objectUrls.delete(relUrl);
    state.objectUrls.set(relUrl, objUrl);
    if (state.objectUrls.size > MAX_OBJECT_URLS) {
      const liveSrcs = new Set();
      try {
        document.querySelectorAll('#workspace-comfy img[src^="blob:"], #workspace-comfy video[src^="blob:"], #workspace-collab img[src^="blob:"]').forEach((el) => {
          if (el.src) liveSrcs.add(el.src);
        });
      } catch {}
      for (const [oldKey, oldUrl] of state.objectUrls.entries()) {
        if (state.objectUrls.size <= MAX_OBJECT_URLS) break;
        if (oldKey === relUrl || liveSrcs.has(oldUrl)) continue;
        state.objectUrls.delete(oldKey);
        try { URL.revokeObjectURL(oldUrl); } catch {}
      }
    }
  }

  async function resolveDirectMediaUrl(relUrl) {
    if (studioHost || !relUrl || !relUrl.startsWith('/api/collab/comfy/outputs/')) return '';
    try {
      const target = await resolveApiBase();
      const auth = String(target?.headers?.authorization || '');
      if (target?.base === 'http://127.0.0.1:3323' && auth.startsWith('Bearer ')) {
        const tok = auth.slice(7).trim();
        if (tok) {
          const sep = relUrl.includes('?') ? '&' : '?';
          return `${target.base}${relUrl}${sep}token=${encodeURIComponent(tok)}`;
        }
      }
    } catch {}
    return '';
  }

  async function loadMediaBlob(relUrl,epoch) {
    if (state.objectUrls.has(relUrl)) {
      const hit = state.objectUrls.get(relUrl);
      touchObjectUrl(relUrl, hit);
      return hit;
    }
    try {
      let resp;
      if (studioHost && relUrl.startsWith('/api/collab/comfy/')) {
        resp = await studioFetch(relUrl, { method: 'GET' });
      } else if (window.AgentChatCollabBridge?.collabFetch) {
        const out = await window.AgentChatCollabBridge.collabFetch(relUrl, { method: 'GET' });
        resp = out?.resp || out;
      } else {
        const target = await resolveApiBase();
        resp = await fetch(`${target.base}${relUrl}`, { headers: target.headers });
      }
      if (resp && resp.status === 401 && relUrl.startsWith('/api/collab/comfy/')) {
        const fresh = await window.AgentChatDesktop?.collabBridge?.().catch(() => null);
        if (fresh?.ok && fresh?.baseUrl && fresh?.token) {
          const healedBase = String(fresh.baseUrl).replace(/\/+$/, '');
          studioHost = { base: healedBase, token: fresh.token };
          resp = await studioFetch(relUrl, { method: 'GET' }, studioHost);
        }
      }
      if (!resp || !resp.ok) return '';
      const blob = await resp.blob();
      if(epoch!==mediaEpoch)return '';
      const objUrl = URL.createObjectURL(blob);
      touchObjectUrl(relUrl, objUrl);
      return objUrl;
    } catch {
      return '';
    }
  }

  function revokeObjectUrls() {
    mediaEpoch++;
    while (mediaQueue.length) {
      const item = mediaQueue.shift();
      try { item?.done?.(''); } catch {}
    }
    mediaPending.clear();
    galleryObserver?.disconnect();
    for (const u of state.objectUrls.values()) {
      try { URL.revokeObjectURL(u); } catch {}
    }
    state.objectUrls.clear();
  }

  function showToast(msg, kind = 'info', durationMs = 3800) {
    const el = $('#cs-toast');
    if (!el) return;
    const ms = Math.max(1200, Number(durationMs) || 3800);
    el.textContent = kind==='error' && window.AgentChatUX ? window.AgentChatUX.explain(msg,'comfy') : msg;
    el.className = `cs-pill ${kind === 'error' ? 'danger' : (kind === 'ok' ? 'ok' : 'warn')}`;
    el.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  function ensureNavAndSection() {
    const conv = document.querySelector('main.conversation');
    if (!conv) return false;
    if (!document.getElementById('workspace-comfy')) {
      const sec = document.createElement('section');
      sec.id = 'workspace-comfy';
      sec.className = 'workspace hidden comfy-studio';
      sec.setAttribute('aria-label', 'ComfyUI 创作台');
      conv.prepend(sec);
    }
    const moreTabs = document.querySelector('.list-tabs-more');
    if (moreTabs && !moreTabs.querySelector('[data-view="comfy"]')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'list-tab';
      btn.dataset.view = 'comfy';
      btn.title = 'ComfyUI 自适应生图/视频与 LoRA 创作台';
      btn.textContent = '创作台';
      const overflow = moreTabs.querySelector('.tabs-overflow');
      if (overflow) moreTabs.insertBefore(btn, overflow);
      else moreTabs.appendChild(btn);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openStudio();
      });
    }
    if (!window.__agentChatComfyClickHooked) {
      window.__agentChatComfyClickHooked = true;
      document.addEventListener('click', (e) => {
        if (!state.open) return;
        const tab = e.target?.closest?.('.list-tab[data-view]');
        if (tab && tab.dataset.view !== 'comfy') {
          closeStudio({ clearWorkspaceFlag: tab.dataset.view === 'recent' });
        }
      }, true);
    }
    state.mounted = true;
    return true;
  }

  function closeJobStream() {
    if (state.jobEventSource) {
      try { state.jobEventSource.abort(); } catch {}
      state.jobEventSource = null;
    }
  }

  function closeAiStream() {
    if (state.aiStreamController) {
      try { state.aiStreamController.abort(); } catch {}
      state.aiStreamController = null;
    }
  }

  function resetAiBridge({ wfId = '' } = {}) {
    closeAiStream();
    state.aiBridge = {
      busy: false,
      wfId,
      roomId: '',
      turnId: '',
      streamingText: '',
      replyText: '',
      error: '',
      pendingAction: null,
      lastAppliedAction: null,
      statusNote: '',
    };
  }

  function stripComfyActionFence(text = '') {
    return String(text || '').replace(/```(?:comfy-action|assistant-dispatch|assistant-config)[\s\S]*$/i, '').trim();
  }

  function findOutputRecord(jobId = '', filename = '') {
    const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
    const targetName = String(filename || '').trim();
    const targetJobId = String(jobId || '').trim();
    if (!targetName) return null;
    if (targetJobId) {
      const exactJob = jobs.find((j) => j.id === targetJobId);
      const exactOut = (exactJob?.outputs || []).find((o) => o.filename === targetName);
      if (exactOut) return { output: exactOut, job: exactJob };
    }
    for (const j of jobs) {
      const found = (j?.outputs || []).find((o) => o.filename === targetName);
      if (found) return { output: found, job: j };
    }
    return null;
  }

  async function deleteOutputsByNames(filenames = []) {
    const cleanNames = Array.from(new Set(
      (Array.isArray(filenames) ? filenames : [])
        .map((s) => String(s || '').trim())
        .filter(Boolean),
    ));
    if (!cleanNames.length || state.deletingOutputs) return false;
    state.deletingOutputs = true;
    try {
      const res = await comfyApi('/api/collab/comfy/outputs/delete', {
        method: 'POST',
        body: JSON.stringify({ filenames: cleanNames }),
      });
      if (Array.isArray(res?.jobs) && state.bootstrap) {
        state.bootstrap.jobs = res.jobs;
      }
      for (const name of cleanNames) {
        state.selectedOutputs.delete(name);
        state.justArrivedNames?.delete(name);
        const encSuffix = `/${encodeURIComponent(name)}`;
        for (const [k, blobUrl] of state.objectUrls.entries()) {
          if (k === name || k.endsWith(encSuffix) || k.endsWith(`/${name}`)) {
            try { URL.revokeObjectURL(blobUrl); } catch {}
            state.objectUrls.delete(k);
          }
        }
        if (state.pendingI2vImage === name) state.pendingI2vImage = '';
      }
      showToast(cleanNames.length === 1 ? '已删除该成品' : `已批量删除 ${cleanNames.length} 个成品`, 'ok');
      renderBody();
      return true;
    } catch (err) {
      showToast(`删除成品失败：${err.message}`, 'error');
      return false;
    } finally {
      state.deletingOutputs = false;
    }
  }

  function pickActiveLiveJob(jobsList) {
    const list = Array.isArray(jobsList) ? jobsList.filter(Boolean) : [];
    const running = list.filter((j) => j.status === 'running');
    if (running.length) {
      // Prefer the job that is actually executing on GPU (higher progress, or earliest startedAt when tied)
      return [...running].sort((a, b) => {
        const pa = Number(a.progress?.percent || 0);
        const pb = Number(b.progress?.percent || 0);
        if (pb !== pa) return pb - pa;
        return Number(a.startedAt || a.createdAt || 0) - Number(b.startedAt || b.createdAt || 0);
      })[0];
    }
    const queued = list.filter((j) => j.status === 'queued');
    if (queued.length) {
      return [...queued].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))[0];
    }
    return null;
  }

  async function enhanceVideoOutput(filename, targetWf = null, { interpolate2x = true } = {}) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return;
    if (!state.bootstrap?.localExecution) {
      showToast('视频高清精绘仅支持在本机桌面端运行', 'warn');
      return;
    }
    if (state.enhancingVideoNames.has(cleanName)) {
      showToast('该视频的高清精绘正在提交或运行中，无需重复点击', 'info');
      return;
    }
    state.enhancingVideoNames.add(cleanName);
    renderBody();
    const submitEnhance = async (confirmStart = false) => comfyApi('/api/collab/comfy/videos/enhance', {
      method: 'POST',
      timeoutMs: 95000,
      body: JSON.stringify({
        filename: cleanName,
        workflowId: targetWf?.id || currentWorkflow()?.id || '',
        upscalerName: (targetWf || currentWorkflow())?.params?.videoUpscaler || '',
        interpolate2x: Boolean(interpolate2x),
        ...(confirmStart ? { confirmStartComfy: true } : {}),
      }),
    });
    try {
      let res;
      try {
        res = await submitEnhance(false);
      } catch (err) {
        if (err?.data?.needsStartConfirm) {
          const ok = await askConfirmStartComfy(err.message);
          if (!ok) return;
          res = await submitEnhance(true);
        } else if (err?.data?.code === 'MISSING_UPSCALER') {
          const dlId = err.data.downloadPresetId || 'enhancer:upscale-animesharp-4x';
          showModal('缺少高清超分模型（仅 32 MB）', `
            <div style="display:flex;flex-direction:column;gap:10px;">
              <p class="cs-muted" style="margin:0;line-height:1.6;">
                视频「高清精绘」使用 <b>4x-AnimeSharp 二次元超分模型</b>（仅 32 MB，显存占用 &lt;3 GB），支持长视频自动分段防爆内存，完成 <b>2× 清晰度放大 + 32fps 丝滑补帧</b>。
              </p>
              <div class="cs-modal-foot">
                <button type="button" class="cs-btn sm" id="cs-miss-up-cancel">稍后再说</button>
                <button type="button" class="cs-btn sm primary" id="cs-miss-up-dl">${csIcon('download', 13)}<span>一键下载 4x-AnimeSharp (32 MB)</span></button>
              </div>
            </div>
          `, (modal, close) => {
            $('#cs-miss-up-cancel', modal).onclick = close;
            $('#cs-miss-up-dl', modal).onclick = () => {
              close();
              startCatalogDownloads(dlId, 'default', []);
            };
          });
          return;
        } else {
          throw err;
        }
      }
      if (res?.job) {
        state.activeJob = res.job;
        const prevJobs = (state.bootstrap?.jobs || []).filter((j) => j.id !== res.job.id);
        state.bootstrap.jobs = [res.job, ...prevJobs];
        subscribeJobEvents(res.job.id);
        showToast(
          res.alreadyRunning
            ? '该视频已在执行高清精绘中，已自动切回实时进度'
            : `已启动高清精绘（${res.upscaler || 'AnimeSharp'} 2× 分段超分${interpolate2x ? ' + 32fps 补帧' : ''}）`,
          res.alreadyRunning ? 'info' : 'ok',
        );
        renderBody();
      }
    } catch (err) {
      if (err?.message !== '已取消启动') showToast(err.message || '启动高清精绘失败', 'error');
    } finally {
      state.enhancingVideoNames.delete(cleanName);
      renderBody();
    }
  }

  async function upscaleImageOutput(filename, tier = '4k', targetWf = null) {
    const cleanName = String(filename || '').trim();
    const cleanTier = ['2k', '4k', '8k'].includes(String(tier || '').toLowerCase()) ? String(tier).toLowerCase() : '4k';
    if (!cleanName) return;
    if (!state.bootstrap?.localExecution) {
      showToast('成品超分重绘仅支持在本机桌面端运行', 'warn');
      return;
    }
    const key = `${cleanName}:${cleanTier}`;
    if (!state.upscalingImageKeys) state.upscalingImageKeys = new Set();
    if (state.upscalingImageKeys.has(key)) {
      showToast(`该成品正在提交 ${cleanTier.toUpperCase()} 超分重绘，请稍候`, 'info');
      return;
    }
    state.upscalingImageKeys.add(key);
    const submitUp = async (confirmStart = false) => comfyApi('/api/collab/comfy/images/upscale', {
      method: 'POST',
      timeoutMs: 95000,
      body: JSON.stringify({
        filename: cleanName,
        tier: cleanTier,
        workflowId: targetWf?.id || currentWorkflow()?.id || '',
        ...(confirmStart ? { confirmStartComfy: true } : {}),
      }),
    });
    try {
      let res;
      try {
        res = await submitUp(false);
      } catch (err) {
        if (err?.data?.needsStartConfirm) {
          const ok = await askConfirmStartComfy(err.message);
          if (!ok) return;
          res = await submitUp(true);
        } else {
          throw err;
        }
      }
      if (res?.job) {
        state.activeJob = res.job;
        const prevJobs = (state.bootstrap?.jobs || []).filter((j) => j.id !== res.job.id);
        state.bootstrap.jobs = [res.job, ...prevJobs];
        subscribeJobEvents(res.job.id);
        showToast(`已启动 ${cleanTier.toUpperCase()} 避中轴分块重绘（${res.targetW}×${res.targetH} · 共 ${res.tileTotal} 块），不改常驻档位`, 'ok');
        renderBody();
      }
    } catch (err) {
      if (err?.message !== '已取消启动') showToast(err.message || `启动 ${cleanTier.toUpperCase()} 超分失败`, 'error');
    } finally {
      state.upscalingImageKeys.delete(key);
    }
  }

  async function outpaintImageOutput(filename, targetWf = null, { aspectRatio = 'auto', prompt = '' } = {}) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return;
    if (!state.upscalingImageKeys) state.upscalingImageKeys = new Set();
    const key = `${cleanName}:wide`;
    if (state.upscalingImageKeys.has(key)) {
      showToast('该成品正在提交无缝扩宽幅，请稍候', 'info');
      return;
    }
    state.upscalingImageKeys.add(key);
    const submitWide = async (confirmStart = false) => comfyApi('/api/collab/comfy/images/outpaint', {
      method: 'POST',
      timeoutMs: 95000,
      body: JSON.stringify({
        filename: cleanName,
        workflowId: targetWf?.id || currentWorkflow()?.id || '',
        aspectRatio: aspectRatio || 'auto',
        ...(prompt ? { prompt } : {}),
        ...(confirmStart ? { confirmStartComfy: true } : {}),
      }),
    });
    try {
      let res;
      try {
        res = await submitWide(false);
      } catch (err) {
        if (err?.data?.needsStartConfirm) {
          const ok = await askConfirmStartComfy(err.message);
          if (!ok) return;
          res = await submitWide(true);
        } else {
          throw err;
        }
      }
      if (res?.job) {
        state.activeJob = res.job;
        const prevJobs = (state.bootstrap?.jobs || []).filter((j) => j.id !== res.job.id);
        state.bootstrap.jobs = [res.job, ...prevJobs];
        subscribeJobEvents(res.job.id);
        showToast(`已启动无缝扩宽幅（${aspectRatio === 'auto' ? '四周延展' : aspectRatio} · ${res.targetW}×${res.targetH}）`, 'ok');
        renderBody();
      }
    } catch (err) {
      if (err?.message !== '已取消启动') showToast(err.message || '启动无缝扩宽幅失败', 'error');
    } finally {
      state.upscalingImageKeys.delete(key);
    }
  }

  function openOutpaintModal(filename, targetWf = null) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return;
    const wfName = targetWf?.name || currentWorkflow()?.name || '当前工作流';
    let pickedRatio = '16:9';
    openModal(`
      <div class="cs-modal-head">
        <h3>↔ 无缝扩宽幅 · 选择目标比例</h3>
        <button type="button" class="cs-btn sm icon-only" id="cs-modal-x">×</button>
      </div>
      <div class="cs-modal-body" style="display:flex;flex-direction:column;gap:12px;">
        <div style="font-size:12px;opacity:.78;">当前将在 <b>${esc(wfName)}</b> 中执行扩图（复杂建筑/竖图推荐先切到 FLUX.1-Fill 专业场景扩图）。</div>
        <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;" id="cs-op-ratios">
          ${[
            ['16:9', '16:9 宽屏壁纸', '竖图/横图直接扩成标准 16:9'],
            ['21:9', '21:9 影院超宽', '带鱼屏 / 电影感超广角'],
            ['3:2', '3:2 自然横图', '竖图温和扩成横构图'],
            ['auto', '四周微扩 (+30%)', '按原图比例向四周自然延展'],
          ].map(([val, title, desc]) => `
            <button type="button" class="cs-btn ${val === pickedRatio ? 'primary' : ''}" data-op-ratio="${val}" style="flex-direction:column;align-items:flex-start;padding:9px 11px;height:auto;text-align:left;gap:2px;">
              <b style="font-size:12.5px;">${title}</b>
              <span style="font-size:11px;opacity:.75;font-weight:400;">${desc}</span>
            </button>
          `).join('')}
        </div>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:12px;">
          <span style="opacity:.82;">周围延展环境描述（可选，留空自动沿用原图画风与背景）</span>
          <input type="text" id="cs-op-prompt" placeholder="例如：sunny rooftop cafe terrace, city skyline, blue sky（建议英文或留空）" style="width:100%;">
        </label>
      </div>
      <div class="cs-modal-foot">
        <button type="button" class="cs-btn sm" id="cs-op-cancel">取消</button>
        <button type="button" class="cs-btn sm primary" id="cs-op-go">开始无缝扩宽幅</button>
      </div>
    `, (modal, close) => {
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-op-cancel', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };
      modal.querySelectorAll('[data-op-ratio]').forEach((btn) => {
        btn.onclick = () => {
          pickedRatio = String(btn.dataset.opRatio || '16:9');
          modal.querySelectorAll('[data-op-ratio]').forEach((b) => b.classList.toggle('primary', b === btn));
        };
      });
      $('#cs-op-go', modal).onclick = () => {
        const extraPrompt = String($('#cs-op-prompt', modal)?.value || '').trim();
        close();
        outpaintImageOutput(cleanName, targetWf, { aspectRatio: pickedRatio, prompt: extraPrompt });
      };
    });
  }

  async function openLocalInpaintModal({
    filename,
    url,
    workflowId = '',
    positive = '',
    negative = '',
    directorRunId = '',
    shotIndex = 0,
    subtitle = '',
  } = {}) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return;
    if (!state.bootstrap?.localExecution) {
      showToast('局部修关节功能仅支持在本机桌面端运行', 'warn');
      return;
    }
    const blobUrl = await fetchBlobUrl(url || `/api/collab/comfy/outputs/${encodeURIComponent(cleanName)}`);
    if (!blobUrl) {
      showToast('载入原图失败，请刷新后重试', 'error');
      return;
    }
    const title = directorRunId && shotIndex
      ? `局部涂抹修关节 · 镜 ${shotIndex}`
      : '局部涂抹修关节 / 手脚';

    showModal(title, `
      <div class="cs-inpaint-wrap">
        <div class="cs-inpaint-stage">
          <div class="cs-inpaint-canvas-box" id="cs-inp-box">
            <div class="cs-inpaint-canvas-inner">
              <canvas id="cs-inp-bg"></canvas>
              <canvas id="cs-inp-mask"></canvas>
              <div class="cs-inp-crop-rect" id="cs-inp-crop-rect" hidden><span>AI 参照周边身体范围</span></div>
            </div>
          </div>
          <div class="cs-inpaint-toolbar">
            <div class="cs-inpaint-tool-group">
              <button type="button" class="cs-seg-chip active" id="cs-inp-tool-lasso" title="像圈重点一样绕扭曲关节画一圈，松手自动填满内部">画圈填充</button>
              <button type="button" class="cs-seg-chip" id="cs-inp-tool-brush" title="用细画笔精准涂抹局部">细画笔</button>
              <button type="button" class="cs-seg-chip" id="cs-inp-tool-eraser">橡皮擦</button>
              <button type="button" class="cs-btn sm" id="cs-inp-undo" disabled>撤销</button>
              <button type="button" class="cs-btn sm" id="cs-inp-clear">清空</button>
            </div>
            <label class="cs-inpaint-slider-lbl">
              <span>笔刷</span>
              <input type="range" id="cs-inp-size" min="8" max="96" value="24">
              <b id="cs-inp-size-val">24px</b>
            </label>
          </div>
        </div>

        <div class="cs-inpaint-side">
          ${subtitle ? `<div class="cs-ldir-anchor-line">${esc(subtitle)}</div>` : ''}
          <div class="cs-muted" style="font-size:11.5px;line-height:1.5;">
            用<b>「画圈填充」</b>或<b>「细画笔」</b>只圈住扭曲的脚踝、膝盖或手指即可！开启下方「聚焦放大修」后，引擎会自动带上周围青色虚线框里的<b>正常身体部位作比例参照</b>，放大重画圈内关节后再像素级无损回贴。
          </div>

          <div class="cs-inpaint-sec cs-refine-inp-sec">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              <span class="cs-inpaint-sec-lbl">${csIcon('sparkle', 12)} 先让 Gemma 看图找问题（推荐）</span>
              <button type="button" class="cs-btn sm lavender" id="cs-refine-inp-review">${csIcon('sparkle', 12)}<span>开始审图</span></button>
            </div>
            <div class="cs-muted" style="font-size:11px;line-height:1.5;margin:2px 0 6px;">它看完会列出画错的地方。勾上要修的，修复词自动填好；然后<b>只涂抹</b>出问题的位置（圈准一点：圈进去的东西都会被重画，不要把好的部分也圈进来）。</div>
            <div id="cs-refine-inp-list"></div>
            <label class="cs-check" style="margin-top:6px;">
              <input type="checkbox" id="cs-refine-inp-erase"> 涂抹的地方有<b>多余的东西要删掉</b>（多出的鞋、手脚、物体）
            </label>
            <div class="cs-muted" style="font-size:11px;margin:2px 0 0 24px;">Gemma 经常数不出画面里多了一只鞋这类问题，所以这一项由你来判断。</div>
            <div id="cs-refine-inp-bg" hidden style="margin:6px 0 0 24px;">
              <span class="cs-muted" style="font-size:11px;">擦掉之后这里应该是什么：</span>
              <div class="cs-inpaint-chips" style="margin-top:4px;">
                <button type="button" class="cs-seg-chip active" data-inp-bg="wooden floor, floorboards, empty floor">木地板</button>
                <button type="button" class="cs-seg-chip" data-inp-bg="carpet, rug, fabric texture">地毯</button>
                <button type="button" class="cs-seg-chip" data-inp-bg="white bed sheet, bedding, fabric folds">床单</button>
                <button type="button" class="cs-seg-chip" data-inp-bg="plain wall, painted wall">墙面</button>
                <button type="button" class="cs-seg-chip" data-inp-bg="sofa fabric, cushion">沙发/坐垫</button>
                <button type="button" class="cs-seg-chip" data-inp-bg="skin, smooth skin, plain background">皮肤/其他</button>
              </div>
              <div class="cs-muted" style="font-size:10.5px;margin-top:4px;">选错会画出奇怪的东西。不确定就按画面里旁边的材质选。</div>
            </div>
          </div>

          <div class="cs-inpaint-sec">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              <span class="cs-inpaint-sec-lbl">${csIcon('sparkle', 12)} 告诉 AI 助手圈里哪里不对（直接说中文）</span>
              <button type="button" class="cs-link-btn" id="cs-inp-ai-preview-btn" title="先让本地无审查 AI 把你的中文问题翻译成专业修复词和推荐强度给我看">✨ 预览方案</button>
            </div>
            <textarea id="cs-inp-issue" rows="2" placeholder="直接用大白话说问题即可，例如：左脚脚踝扭反了，帮我摆自然；或：右下角多出一只奇怪的脚，帮我擦掉还原成床单…"></textarea>
            <div class="cs-inpaint-chips">
              <button type="button" class="cs-seg-chip" data-inp-issue="这里脚踝和腿部关节扭曲不自然，请参照旁边另一条腿的比例重画自然的腿型与脚踝，保持穿白丝">脚踝/腿部扭曲</button>
              <button type="button" class="cs-seg-chip" data-inp-issue="圈里多出来一只奇怪的多余手脚，请彻底擦掉并自然还原成周围原本的床单和背景">多出手脚擦掉</button>
              <button type="button" class="cs-seg-chip" data-inp-issue="这里的手指或脚趾粘连畸形，请重画自然修长的五指/五趾轮廓">手指/脚趾畸形</button>
              <button type="button" class="cs-seg-chip" data-inp-issue="这里的五官眼神有点崩，请保留角色脸型与神态微修得更精致自然">五官/眼神有点崩</button>
            </div>
            <div id="cs-inp-ai-plan-box" class="cs-ldir-anchor-line" hidden></div>
          </div>

          <div class="cs-inpaint-sec">
            <span class="cs-inpaint-sec-lbl">重绘强度：决定涂抹区域"改多少"</span>
            <div class="cs-inpaint-presets">
              <button type="button" class="cs-seg-chip" data-inp-denoise="0.55" title="保留原有轮廓，只修模糊与轻度畸变。删不掉多出来的东西">微修细节 0.55</button>
              <button type="button" class="cs-seg-chip active" data-inp-denoise="0.90" title="重画涂抹区域：修手指脚趾、关节。推荐">修手脚/关节 0.90</button>
              <button type="button" class="cs-seg-chip" data-inp-denoise="1.00" title="完全清空涂抹区域再画。要删掉多出来的鞋、手脚时用这个">擦除多余的东西 1.00</button>
            </div>
            <label class="cs-inpaint-slider-lbl" style="margin-top:4px;">
              <span>手动微调</span>
              <input type="range" id="cs-inp-denoise" min="0.30" max="1.00" step="0.02" value="0.90">
              <b id="cs-inp-denoise-val">0.90</b>
            </label>
            <div class="cs-muted" style="font-size:11px;margin-top:2px;">要删掉多出来的东西、修粘连的脚趾，用 0.90 以上。低了改不动。</div>
          </div>

          <label class="cs-check" style="margin-top:2px;">
            <input type="checkbox" id="cs-inp-crop-focus"> 聚焦放大修（带周边身体参照 · 细节更清且快 2×）
          </label>
          <label class="cs-check" style="margin-top:0;">
            <input type="checkbox" id="cs-inp-guard" checked> 自动追加骨骼防扭曲负向护栏（推荐）
          </label>

          <div class="cs-modal-foot" style="margin-top:auto;">
            <button type="button" class="cs-btn sm" id="cs-inp-cancel">取消</button>
            <button type="button" class="cs-btn sm primary" id="cs-inp-submit">${csIcon('wand', 12)}<span>${directorRunId && shotIndex ? '修复并替换该分镜' : '开始局部修复'}</span></button>
          </div>
        </div>
      </div>
    `, (modal, close) => {
      const bgCanvas = $('#cs-inp-bg', modal);
      const maskCanvas = $('#cs-inp-mask', modal);
      const cropRectEl = $('#cs-inp-crop-rect', modal);
      const bgCtx = bgCanvas.getContext('2d');
      const maskCtx = maskCanvas.getContext('2d');
      const sizeIn = $('#cs-inp-size', modal);
      const sizeVal = $('#cs-inp-size-val', modal);
      const denoiseIn = $('#cs-inp-denoise', modal);
      const denoiseVal = $('#cs-inp-denoise-val', modal);
      const issueIn = $('#cs-inp-issue', modal);
      const aiPreviewBtn = $('#cs-inp-ai-preview-btn', modal);
      const aiPlanBox = $('#cs-inp-ai-plan-box', modal);
      const cropFocusCb = $('#cs-inp-crop-focus', modal);
      const guardCb = $('#cs-inp-guard', modal);
      const undoBtn = $('#cs-inp-undo', modal);
      const clearBtn = $('#cs-inp-clear', modal);
      const lassoBtn = $('#cs-inp-tool-lasso', modal);
      const brushBtn = $('#cs-inp-tool-brush', modal);
      const eraserBtn = $('#cs-inp-tool-eraser', modal);
      const submitBtn = $('#cs-inp-submit', modal);
      $('#cs-inp-cancel', modal).onclick = close;

      let tool = 'lasso';
      let drawing = false;
      let hasPainted = false;
      let imgW = 0;
      let imgH = 0;
      const undoStack = [];
      let lassoPoints = [];
      let lastCropRegion = null;
      let manualDenoiseTouched = false;
      let cachedAiPlan = null;
      let cachedAiIssue = '';
      // SMART-REFINE × 局部重绘（2026-12-19）：Gemma 看图列出问题，勾选后把修复词直接作为局部重绘词。
      // 勾选的修复词走 regionPrompt 通道（见下方 postInpaint），不再需要用户打字描述。
      let gemmaReview = null;
      const refineReviewBtn = $('#cs-refine-inp-review', modal);
      const refineListEl = $('#cs-refine-inp-list', modal);
      const selectedGemmaFix = () => {
        const checked = gemmaReview ? [...refineListEl.querySelectorAll('[data-gemma-issue]:checked')].map((c) => c.dataset.gemmaIssue) : [];
        const eraseCb0 = $('#cs-refine-inp-erase', modal);
        // 没勾任何问题，但勾了"有多余的东西要删掉" → 仍然生成纯擦除词（不需要先审图）
        if (!checked.length && !eraseCb0?.checked) return null;
        const pos = []; const neg = []; const texts = [];
        for (const idx of checked) {
          const it = gemmaReview.issues[Number(idx)];
          if (!it) continue;
          texts.push(it.text);
          if (it.fixPositive) pos.push(...it.fixPositive.split(/,\s*/));
          if (it.fixNegative) neg.push(...it.fixNegative.split(/,\s*/));
        }
        const eraseOnly = !checked.length;
        if (!pos.length && !neg.length && !eraseOnly) return null;
        // 保险：问题描述里出现"多出来/额外/third"等词但 Gemma 没给擦除指令时，
        // 自动补上"擦掉并还原成背景"的词。否则模型看到那里原本是鞋，就继续画鞋（2026-12-19 实测）。
        const textsJoined = texts.join(' ').toLowerCase();
        const needsErase = /extra|additional|third|duplicated|more than|多出|多余|多了一只|多了一只/i.test(textsJoined);
        if (needsErase) {
          // 只补"这块应该是背景"，不要把整个类别（如 shoes）加进排除词 ——
          // 否则穿着的那只鞋也会被擦掉（2026-12-19 实测踩坑）。
          if (!/floor|background|bedding|carpet|wall|sheet/i.test(pos.join(' '))) pos.push('empty floor', 'wooden floor', 'background');
          for (const t of ['extra object', 'duplicated object']) if (!neg.includes(t)) neg.push(t);
        }
        // 用户手动勾了"有多余的东西要删掉"：擦除模式下修复词 = 用户选的背景材质（不要别的！）
        // 实测：哪怕多带一句"画一个女孩"都会在鞋的位置长出人头（2026-12-19）。
        const eraseCb = $('#cs-refine-inp-erase', modal);
        if (eraseCb?.checked) {
          const bgChip = refineListEl.parentElement.querySelector('[data-inp-bg].active');
          const bgWords = String(bgChip?.dataset.inpBg || 'wooden floor, floorboards, empty floor');
          return { regionPrompt: bgWords, regionNegative: 'extra object, duplicated object, extra limb, person, girl, face, hands, feet, shoes', texts, userErase: true };
        }
        return { regionPrompt: [...new Set(pos.filter(Boolean))].join(', '), regionNegative: [...new Set(neg.filter(Boolean))].join(', '), texts, userErase: false };
      };
      if (refineReviewBtn) {
        // 「有多余的东西」开关：展开/收起背景选项
        const eraseToggle = $('#cs-refine-inp-erase', modal);
        const bgBox = $('#cs-refine-inp-bg', modal);
        if (eraseToggle && bgBox) {
          eraseToggle.onchange = () => { bgBox.hidden = !eraseToggle.checked; };
          bgBox.querySelectorAll('[data-inp-bg]').forEach((b) => {
            b.onclick = () => bgBox.querySelectorAll('[data-inp-bg]').forEach((x) => x.classList.toggle('active', x === b));
          });
        }
        refineReviewBtn.onclick = async () => {
          refineReviewBtn.disabled = true;
          const sp = refineReviewBtn.querySelector('span');
          const oldSp = sp.textContent; sp.textContent = '看图中…';
          refineListEl.innerHTML = '<div class="cs-muted" style="font-size:11.5px;">本地 Gemma 正在看图，约 20~40 秒…</div>';
          try {
            const res = await comfyApi('/api/collab/comfy/refine/review', {
              method: 'POST', timeoutMs: 240000,
              body: JSON.stringify({ filename: cleanName, workflowId, level: 'mid', positive, negative }),
            });
            const issues = Array.isArray(res?.issues) ? res.issues : [];
            if (!res?.ok && !issues.length) throw new Error(res?.error || '审图失败');
            gemmaReview = { issues, reviewId: res.reviewId };
            refineListEl.innerHTML = issues.length
              ? issues.map((it, i) => {
                const hasFix = it.fixPositive || it.fixNegative;
                return `<label class="cs-refine-issue ${it.severity === 'major' ? 'is-major' : ''}" style="${hasFix ? '' : 'opacity:.6'}">
                  <input type="checkbox" data-gemma-issue="${i}" ${hasFix ? 'checked' : ''} ${hasFix ? '' : 'disabled'}>
                  <span class="cs-refine-issue-sev">${it.severity === 'major' ? '严重' : '轻微'}${it.erase ? ' · 需擦除' : ''}</span>
                  <span class="cs-refine-issue-txt">${esc(it.text)}</span>
                  ${hasFix ? `<code class="cs-refine-issue-fix">${esc(it.fixPositive || '')}${it.fixNegative ? ` ✗${esc(it.fixNegative)}` : ''}</code>` : '<span class="cs-muted" style="font-size:10.5px;">（无修复词）</span>'}
                </label>`;
              }).join('')
              : '<div class="cs-muted" style="font-size:11.5px;">Gemma 没发现明显问题。你可以直接涂抹想细化的地方。</div>';
            refineListEl.querySelectorAll('[data-gemma-issue]').forEach((c) => {
              c.onchange = () => {
                // 勾选变化 → 修复词覆盖到下方方案框，让用户看到将用什么词
                const sel = selectedGemmaFix();
                if (aiPlanBox) {
                  if (sel) {
                    aiPlanBox.hidden = false;
                    aiPlanBox.innerHTML = `<b>✓ 使用 Gemma 的修复词（勾选了 ${sel.texts.length} 个问题）：</b><div class="cs-muted" style="font-size:10.5px;margin-top:3px;">修复词：<code>${esc(sel.regionPrompt)}</code>${sel.regionNegative ? ` · 避坑词：<code>${esc(sel.regionNegative)}</code>` : ''}</div>`;
                  } else if (!cachedAiPlan) {
                    aiPlanBox.hidden = true;
                  }
                }
              };
            });
            const sel = selectedGemmaFix();
            if (sel && aiPlanBox) {
              aiPlanBox.hidden = false;
              aiPlanBox.innerHTML = `<b>✓ 使用 Gemma 的修复词（勾选了 ${sel.texts.length} 个问题）：</b><div class="cs-muted" style="font-size:10.5px;margin-top:3px;">修复词：<code>${esc(sel.regionPrompt)}</code>${sel.regionNegative ? ` · 避坑词：<code>${esc(sel.regionNegative)}</code>` : ''}</div>`;
            }
          } catch (err) {
            refineListEl.innerHTML = `<div class="cs-lora-del-warn">审图失败：${esc(err?.message || err)}</div>`;
          } finally {
            refineReviewBtn.disabled = false;
            sp.textContent = gemmaReview?.issues?.length ? '重新审图' : oldSp;
          }
        };
      }

      const pushUndo = () => {
        if (!imgW || !imgH) return;
        undoStack.push(maskCtx.getImageData(0, 0, imgW, imgH));
        if (undoStack.length > 20) undoStack.shift();
        undoBtn.disabled = undoStack.length === 0;
      };

      const computeContextCrop = () => {
        if (!imgW || !imgH) return null;
        const data = maskCtx.getImageData(0, 0, imgW, imgH).data;
        let minX = imgW, minY = imgH, maxX = -1, maxY = -1;
        // Stride by 4px for instant <2ms bbox scan even on 2000px images
        for (let y = 0; y < imgH; y += 4) {
          const rowOff = y * imgW * 4;
          for (let x = 0; x < imgW; x += 4) {
            if (data[rowOff + x * 4 + 3] > 24) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        if (maxX < minX || maxY < minY) return null;
        const bw = Math.max(32, maxX - minX + 16);
        const bh = Math.max(32, maxY - minY + 16);
        // Expand 2.6x around the circled joint (at least 56% of shorter edge) so surrounding intact limbs/torso provide strong anatomical reference!
        const minSide = Math.round(Math.min(imgW, imgH) * 0.56);
        const padW = Math.min(imgW, Math.max(minSide, Math.round(bw * 2.6)));
        const padH = Math.min(imgH, Math.max(minSide, Math.round(bh * 2.6)));
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        const rx = Math.max(0, Math.min(imgW - padW, Math.round(cx - padW / 2)));
        const ry = Math.max(0, Math.min(imgH - padH, Math.round(cy - padH / 2)));
        const rw = Math.min(imgW - rx, padW);
        const rh = Math.min(imgH - ry, padH);
        if (rw * rh >= imgW * imgH * 0.85) return null;
        return { x: rx, y: ry, width: rw, height: rh };
      };

      const refreshCropPreview = () => {
        lastCropRegion = cropFocusCb.checked ? computeContextCrop() : null;
        if (!cropRectEl) return;
        if (!lastCropRegion || !imgW || !imgH) {
          cropRectEl.hidden = true;
          return;
        }
        cropRectEl.hidden = false;
        cropRectEl.style.left = `${(lastCropRegion.x / imgW) * 100}%`;
        cropRectEl.style.top = `${(lastCropRegion.y / imgH) * 100}%`;
        cropRectEl.style.width = `${(lastCropRegion.width / imgW) * 100}%`;
        cropRectEl.style.height = `${(lastCropRegion.height / imgH) * 100}%`;
      };

      const img = new Image();
      img.onload = () => {
        imgW = img.naturalWidth || 1024;
        imgH = img.naturalHeight || 1024;
        bgCanvas.width = imgW;
        bgCanvas.height = imgH;
        maskCanvas.width = imgW;
        maskCanvas.height = imgH;
        bgCtx.drawImage(img, 0, 0, imgW, imgH);
        maskCtx.clearRect(0, 0, imgW, imgH);
        refreshCropPreview();
      };
      img.src = blobUrl;

      const getPos = (ev) => {
        const rect = maskCanvas.getBoundingClientRect();
        const scaleX = rect.width > 0 ? (imgW / rect.width) : 1;
        const scaleY = rect.height > 0 ? (imgH / rect.height) : 1;
        return {
          x: (ev.clientX - rect.left) * scaleX,
          y: (ev.clientY - rect.top) * scaleY,
          radius: Math.max(4, Number(sizeIn.value || 24) * ((scaleX + scaleY) / 2) * 0.5),
        };
      };

      let lastPt = null;
      const strokeSegment = (p1, p2) => {
        maskCtx.save();
        maskCtx.lineCap = 'round';
        maskCtx.lineJoin = 'round';
        maskCtx.lineWidth = tool === 'lasso' ? Math.max(6, p2.radius * 0.65) : p2.radius * 2;
        if (tool === 'eraser') {
          maskCtx.globalCompositeOperation = 'destination-out';
          maskCtx.strokeStyle = 'rgba(0,0,0,1)';
          maskCtx.fillStyle = 'rgba(0,0,0,1)';
        } else {
          maskCtx.globalCompositeOperation = 'source-over';
          maskCtx.strokeStyle = 'rgba(244,63,94,1)';
          maskCtx.fillStyle = 'rgba(244,63,94,1)';
        }
        maskCtx.beginPath();
        maskCtx.moveTo(p1.x, p1.y);
        maskCtx.lineTo(p2.x, p2.y);
        maskCtx.stroke();
        if (tool !== 'lasso') {
          maskCtx.beginPath();
          maskCtx.arc(p2.x, p2.y, p2.radius, 0, Math.PI * 2);
          maskCtx.fill();
        }
        maskCtx.restore();
      };

      maskCanvas.addEventListener('pointerdown', (ev) => {
        if (!imgW || !imgH) return;
        ev.preventDefault();
        maskCanvas.setPointerCapture?.(ev.pointerId);
        pushUndo();
        drawing = true;
        hasPainted = true;
        const pt = getPos(ev);
        lastPt = pt;
        lassoPoints = tool === 'lasso' ? [pt] : [];
        strokeSegment(pt, pt);
      });
      maskCanvas.addEventListener('pointermove', (ev) => {
        if (!drawing || !lastPt) return;
        const pt = getPos(ev);
        if (tool === 'lasso') lassoPoints.push(pt);
        strokeSegment(lastPt, pt);
        lastPt = pt;
      });
      const endStroke = () => {
        if (!drawing) return;
        if (tool === 'lasso' && lassoPoints.length >= 3) {
          maskCtx.save();
          maskCtx.globalCompositeOperation = 'source-over';
          maskCtx.fillStyle = 'rgba(244,63,94,1)';
          maskCtx.beginPath();
          maskCtx.moveTo(lassoPoints[0].x, lassoPoints[0].y);
          for (let i = 1; i < lassoPoints.length; i += 1) {
            maskCtx.lineTo(lassoPoints[i].x, lassoPoints[i].y);
          }
          maskCtx.closePath();
          maskCtx.fill();
          maskCtx.restore();
        }
        drawing = false;
        lastPt = null;
        lassoPoints = [];
        refreshCropPreview();
      };
      maskCanvas.addEventListener('pointerup', endStroke);
      maskCanvas.addEventListener('pointercancel', endStroke);

      const setTool = (next) => {
        tool = next;
        lassoBtn.classList.toggle('active', next === 'lasso');
        brushBtn.classList.toggle('active', next === 'brush');
        eraserBtn.classList.toggle('active', next === 'eraser');
      };
      lassoBtn.onclick = () => setTool('lasso');
      brushBtn.onclick = () => setTool('brush');
      eraserBtn.onclick = () => setTool('eraser');
      cropFocusCb.onchange = refreshCropPreview;
      sizeIn.oninput = () => { sizeVal.textContent = `${sizeIn.value}px`; };
      undoBtn.onclick = () => {
        const snap = undoStack.pop();
        if (snap) maskCtx.putImageData(snap, 0, 0);
        undoBtn.disabled = undoStack.length === 0;
        refreshCropPreview();
      };
      clearBtn.onclick = () => {
        if (!imgW || !imgH) return;
        pushUndo();
        maskCtx.clearRect(0, 0, imgW, imgH);
        hasPainted = false;
        refreshCropPreview();
      };

      const syncDenoisePresetActive = (val) => {
        modal.querySelectorAll('[data-inp-denoise]').forEach((b) => {
          b.classList.toggle('active', Math.abs(Number(b.dataset.inpDenoise) - val) < 0.015);
        });
      };
      modal.querySelectorAll('[data-inp-denoise]').forEach((btn) => {
        btn.onclick = () => {
          const v = Number(btn.dataset.inpDenoise) || 0.9;
          manualDenoiseTouched = true;
          denoiseIn.value = v.toFixed(2);
          denoiseVal.textContent = v.toFixed(2);
          syncDenoisePresetActive(v);
        };
      });
      denoiseIn.oninput = () => {
        const v = Number(denoiseIn.value) || 0.9;
        manualDenoiseTouched = true;
        denoiseVal.textContent = v.toFixed(2);
        syncDenoisePresetActive(v);
      };
      modal.querySelectorAll('[data-inp-issue]').forEach((btn) => {
        btn.onclick = () => {
          const txt = btn.dataset.inpIssue || '';
          issueIn.value = txt;
          cachedAiPlan = null;
          cachedAiIssue = '';
          if (aiPlanBox) aiPlanBox.hidden = true;
        };
      });
      issueIn.addEventListener('input', () => {
        if (issueIn.value.trim() !== cachedAiIssue) {
          cachedAiPlan = null;
          if (aiPlanBox) aiPlanBox.hidden = true;
        }
      });

      const runAiPreviewPlan = async () => {
        const txt = issueIn.value.trim();
        if (!txt) {
          showToast('请先输入圈里哪里不对（例如：脚踝扭曲了 / 多出一只脚帮我擦掉）', 'warn');
          return;
        }
        aiPreviewBtn.disabled = true;
        aiPreviewBtn.textContent = 'AI 分析中…';
        try {
          const plan = await comfyApi('/api/collab/comfy/polisher/inpaint-plan', {
            method: 'POST',
            timeoutMs: 130000,
            body: JSON.stringify({
              issueText: txt,
              workflowId,
              positive,
              negative,
              denoise: Number(denoiseIn.value) || 0.9,
            }),
          });
          cachedAiPlan = plan;
          cachedAiIssue = txt;
          if (!manualDenoiseTouched && Number.isFinite(Number(plan.suggestedDenoise))) {
            const v = Number(plan.suggestedDenoise);
            denoiseIn.value = v.toFixed(2);
            denoiseVal.textContent = v.toFixed(2);
            syncDenoisePresetActive(v);
          }
          if (aiPlanBox) {
            aiPlanBox.hidden = false;
            aiPlanBox.innerHTML = `<b>✓ AI 修复方案 (${esc(plan.modelUsed || '本地AI')} · ${((plan.elapsedMs || 0) / 1000).toFixed(1)}s)：</b>${esc(plan.summary || '')}<div class="cs-muted" style="font-size:10.5px;margin-top:3px;">修复词：<code>${esc(plan.regionPositive || '')}</code>${plan.regionNegative ? ` · 避坑词：<code>${esc(plan.regionNegative)}</code>` : ''}</div>`;
          }
        } catch (err) {
          showToast(err?.message || 'AI 分析修复方案失败', 'error');
        } finally {
          aiPreviewBtn.disabled = false;
          aiPreviewBtn.textContent = '✨ 预览方案';
        }
      };
      aiPreviewBtn.onclick = runAiPreviewPlan;

      const exportFeatheredMaskDataUrl = () => {
        if (!imgW || !imgH) return '';
        const raw = maskCtx.getImageData(0, 0, imgW, imgH).data;
        let paintedPx = 0;
        for (let i = 3; i < raw.length; i += 4) {
          if (raw[i] > 16) { paintedPx += 1; break; }
        }
        if (!paintedPx) return '';
        // Build solid white-on-transparent canvas, then blur onto black canvas for smooth DifferentialDiffusion edges
        const whiteC = document.createElement('canvas');
        whiteC.width = imgW;
        whiteC.height = imgH;
        const wCtx = whiteC.getContext('2d');
        wCtx.drawImage(maskCanvas, 0, 0);
        wCtx.globalCompositeOperation = 'source-in';
        wCtx.fillStyle = '#ffffff';
        wCtx.fillRect(0, 0, imgW, imgH);

        const outC = document.createElement('canvas');
        outC.width = imgW;
        outC.height = imgH;
        const oCtx = outC.getContext('2d');
        oCtx.fillStyle = '#000000';
        oCtx.fillRect(0, 0, imgW, imgH);
        const featherPx = Math.max(8, Math.round(Math.min(imgW, imgH) * 0.012));
        // Soft outer feather halo first, then crisp 100% solid white core on top so thin strokes stay full strength!
        try { oCtx.filter = `blur(${featherPx}px)`; } catch {}
        oCtx.drawImage(whiteC, 0, 0);
        try { oCtx.filter = 'none'; } catch {}
        oCtx.drawImage(whiteC, 0, 0);
        return outC.toDataURL('image/png');
      };

      submitBtn.onclick = async () => {
        const maskDataUrl = exportFeatheredMaskDataUrl();
        if (!hasPainted || !maskDataUrl) {
          showToast('请先用画圈或画笔标出需要修复的部位', 'warn');
          return;
        }
        const issueText = issueIn.value.trim();
        const useCached = Boolean(cachedAiPlan && cachedAiIssue === issueText);
        // Gemma 勾选的修复词优先于"打字 + AI 诊断"那条路
        const gemmaFix = selectedGemmaFix();
        const useGemma = Boolean(gemmaFix?.regionPrompt);
        // 删东西必须完全重画，0.9 以下模型看到原来是什么就继续画什么
        const denoiseOverride = gemmaFix?.userErase ? 1.0 : (Number(denoiseIn.value) || 0.9);
        submitBtn.disabled = true;
        const origLabel = submitBtn.innerHTML;
        if (useGemma) {
          submitBtn.innerHTML = '<span class="cs-ai-spinner"></span><span>按 Gemma 的修复方案启动重绘…</span>';
        } else if (issueText && !useCached) {
          submitBtn.innerHTML = '<span class="cs-ai-spinner"></span><span>AI 诊断问题并启动修复…</span>';
        }
        const postInpaint = async (confirmStart = false) => comfyApi('/api/collab/comfy/images/inpaint', {
          method: 'POST',
          timeoutMs: 160000,
          body: JSON.stringify({
            filename: cleanName,
            maskDataUrl,
            workflowId,
            positive,
            negative,
            // 用 Gemma 修复词时不再走"文字描述 → AI 诊断"（那条路不看图，词是凭空编的）
            issueText: useGemma ? '' : issueText,
            useAiAssist: useGemma ? false : Boolean(issueText && !useCached),
            autoDenoise: !manualDenoiseTouched,
            ...(useGemma ? {
              regionPrompt: gemmaFix.regionPrompt,
              regionNegative: gemmaFix.regionNegative,
              eraseMode: Boolean(gemmaFix.userErase),
            } : useCached ? {
              regionPrompt: cachedAiPlan.regionPositive || '',
              regionNegative: cachedAiPlan.regionNegative || '',
            } : {}),
            denoise: denoiseOverride,
            maskGrow: 8,
            eraseOldStructure: denoiseOverride >= 0.72,
            ...(cropFocusCb.checked && lastCropRegion ? { cropRegion: lastCropRegion } : {}),
            anatomyGuard: Boolean(guardCb.checked),
            ...(directorRunId && shotIndex ? { directorRunId, shotIndex } : {}),
            ...(confirmStart ? { confirmStartComfy: true } : {}),
          }),
        });
        try {
          let res;
          try {
            res = await postInpaint(false);
          } catch (err) {
            if (err?.data?.needsStartConfirm) {
              const ok = await askConfirmStartComfy(err.message);
              if (!ok) { submitBtn.disabled = false; submitBtn.innerHTML = origLabel; return; }
              res = await postInpaint(true);
            } else {
              throw err;
            }
          }
          close();
          if (res?.job) {
            state.activeJob = res.job;
            state.bootstrap.jobs = [res.job, ...(state.bootstrap.jobs || [])];
            subscribeJobEvents(res.job.id);
          }
          const aiNote = res?.aiPlan?.summary ? ` · AI：${res.aiPlan.summary}` : '';
          if (directorRunId && shotIndex) {
            await syncStudioBootstrapQuiet();
            syncDirectorRunPolling();
            showToast(`已开始修复镜 ${shotIndex}（强度 ${res?.denoise ?? 0.9}${aiNote}），修完自动替换`, 'ok');
          } else {
            showToast(`已启动局部修复（强度 ${res?.denoise ?? 0.9}${aiNote}）`, 'ok');
          }
          renderBody();
        } catch (err) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = origLabel;
          if (err?.message !== '已取消启动') showToast(err.message || '启动局部修复失败', 'error');
        }
      };
    }, { wide: true });
  }

  function openOutputLightbox(blobUrl, { filename = '', kind = 'image', subtitle = '', seed = null, draftMode = false, wfId = '', positive = '', negative = '', recordedOutput = null, jobId = '' } = {}) {
    if (!blobUrl) return;
    const isVid = kind === 'video' || /\.(mp4|webm)$/i.test(String(filename || ''));
    const targetWf = (wfId ? (state.bootstrap?.workflows || []).find((w) => w.id === wfId) : null) || currentWorkflow();
    const hasSeed = seed != null && Number.isFinite(Number(seed));
    const cleanPos = typeof positive === 'string' ? positive.trim() : '';
    showModal(
      filename ? `成品预览 · ${filename}` : '生成成品大图预览',
      `
        <div class="cs-lb-media">
          ${isVid
            ? `<video controls autoplay loop playsinline src="${esc(blobUrl)}" style="max-width:100%;max-height:74vh;border-radius:8px;"></video>`
            : `<img src="${esc(blobUrl)}" alt="${esc(filename || '成品预览')}" style="max-width:100%;max-height:74vh;object-fit:contain;border-radius:8px;">`}
        </div>
        ${subtitle || hasSeed ? `<div class="cs-muted" style="text-align:center;display:flex;justify-content:center;gap:10px;flex-wrap:wrap;align-items:center;">${subtitle ? `<span>${esc(subtitle)}</span>` : ''}${hasSeed ? `<code>Seed: ${esc(seed)}</code>` : ''}${draftMode ? '<span class="cs-tag">极速草稿</span>' : ''}${recordedOutput?.enhanced ? `<span class="cs-tag" style="color:#2dd4bf;border-color:rgba(45,212,191,0.4);">HD 2× · ${esc(recordedOutput.fps || 32)}fps</span>` : ''}</div>` : ''}
        ${cleanPos ? `<div class="cs-lb-prompt-box" title="生成该成品时记录的正向提示词"><b>原提示词：</b><span>${esc(cleanPos)}</span></div>` : ''}
        <div class="cs-modal-foot" style="padding:10px 0 0;border-top:1px solid var(--airy-hairline,rgba(255,255,255,.08));">
          ${filename ? `<button type="button" class="cs-btn sm danger" id="cs-lb-delete" style="margin-right:auto;" title="永久删除此成品">${csIcon('trash', 12)}<span>删除</span></button>` : ''}
          ${!isVid && filename ? `<button type="button" class="cs-btn sm" id="cs-lb-i2v" title="以此图为首帧跳转到视频创作 (I2V)">${csIcon('film', 12)}<span>转视频</span></button>` : ''}
          ${!isVid && filename ? `<button type="button" class="cs-btn sm" id="cs-lb-comic" title="以此图作为基准主图跳转到漫画创作，AI 看图扩写分镜剧情">${csIcon('book', 12)}<span>扩写漫画</span></button>` : ''}
          ${hasSeed ? `<button type="button" class="cs-btn sm" id="cs-lb-copy-seed">${csIcon('copy', 12)}<span>复制 Seed</span></button>` : ''}
          ${isVid && filename && !recordedOutput?.enhanced ? `<button type="button" class="cs-btn sm lavender" id="cs-lb-enhance-vid" title="2× 二次元超分去糊 + 32fps 丝滑补帧（约 5~15 秒，<3GB 显存）">${csIcon('sparkle', 12)}<span>高清精绘 2×+32fps</span></button>` : ''}
          ${hasSeed && targetWf ? `<button type="button" class="cs-btn sm ${isVid ? '' : 'lavender'}" id="cs-lb-refine" title="${isVid ? '按相同提示词与 Seed 加步数重跑视频扩散（耗时较长）' : '让 Gemma 看图找出画错的地方，再在原图上重绘修正（低/中/高三档）'}">${csIcon('sparkle', 12)}<span>${isVid ? '同 Seed 重跑' : '智能精修'}</span></button>` : ''}
          <button type="button" class="cs-btn sm" id="cs-lb-close">关闭</button>
          <a class="cs-btn sm primary" href="${esc(blobUrl)}" download="${esc(filename || (isVid ? 'output.mp4' : 'output.png'))}">${csIcon('download', 13)}<span>${isVid ? '下载视频' : '下载原图'}</span></a>
        </div>
      `,
      (modal, close) => {
        const closeBtn = $('#cs-lb-close', modal);
        if (closeBtn) closeBtn.onclick = close;
        const delBtn = $('#cs-lb-delete', modal);
        if (delBtn && filename) {
          delBtn.onclick = async () => {
            delBtn.disabled = true;
            const ok = await deleteOutputsByNames([filename]);
            if (ok) close();
            else delBtn.disabled = false;
          };
        }
        $('#cs-lb-i2v', modal)?.addEventListener('click', () => {
          close();
          sendImageOutputToVideo(filename);
        });
        $('#cs-lb-comic', modal)?.addEventListener('click', () => {
          close();
          sendImageOutputToComic(filename, { wfId, positive: cleanPos, seed: hasSeed ? Number(seed) : null });
        });
        $('#cs-lb-copy-seed', modal)?.addEventListener('click', () => {
          navigator.clipboard?.writeText(String(seed)).catch(() => {});
          showToast(`已复制 Seed ${seed}`, 'ok');
        });
        $('#cs-lb-enhance-vid', modal)?.addEventListener('click', () => {
          close();
          enhanceVideoOutput(filename, targetWf, { interpolate2x: true });
        });
        $('#cs-lb-refine', modal)?.addEventListener('click', () => {
          close();
          // SMART-REFINE（2026-12-19）：改为"看图找问题 → 原图重绘"
          openSmartRefineModal({ filename, targetWf, jobId });
        });
      },
      { wide: true },
    );
  }

  // ── SMART-REFINE（2026-12-19）───────────────────────────────────────────────
  // 整图重绘：只负责"让画面更精细/修画风"。它不会删除或新增画面内容 ——
  // 实测（2026-12-19）：多出来的鞋、粘连的脚趾，整图重绘 0.36 一只都删不掉。
  // 那类问题必须走「修」(局部重绘)。这里把档位名称改诚实，避免误导。
  const REFINE_LEVELS_UI = [
    { id: 'low', label: '低 · 细化画风', hint: '线条和上色更干净，画面内容基本不变', denoise: 0.22 },
    { id: 'mid', label: '中 · 细化画风（加强）', hint: '幅度更大，细节更丰富，人物和构图保留', denoise: 0.36 },
    { id: 'high', label: '高 · 画风重度修正', hint: '画面粗糙、糊、风格不对时用，改动较大', denoise: 0.52 },
  ];
  // 审图结果里出现这些词 = 整图重绘修不了，需要局部重绘
  const NEEDS_INPAINT_RE = /extra|additional|third|missing|fused|floating|extra (hand|foot|leg|arm|shoe|finger|toe)|多出|多余|粘连|悬空/i;
  function openSmartRefineModal({ filename, targetWf, jobId }) {
    const rec = findOutputRecord(jobId, filename);
    const out = rec?.output || null;
    const label = String(out?.aliases?.split(/[,，]/)[0] || filename || '').trim();
    let picked = 'mid';
    let review = null;
    const inpaintUrl = out?.url || `/api/collab/comfy/outputs/${encodeURIComponent(filename)}`;
    showModal('智能精修', `
      <div class="cs-refine-hint">
        <b>这里只做"让画面更精细 / 修画风"。</b>
        要修<b>多出来的手脚、鞋子，或手指脚趾数量不对</b>，请用
        <button type="button" class="cs-link-btn" id="cs-refine-goto-inpaint">「修」局部重绘 →</button>
      </div>
      <div class="cs-field">
        <div style="font-size:12.5px;color:var(--muted);line-height:1.6;margin-bottom:8px;">在<b>原图上重绘</b>，让线条和上色更精细。构图和人物会保留，画面里有的东西不会少、没有的也不会多。</div>
        <div class="cs-refine-levels">
          ${REFINE_LEVELS_UI.map((lv) => `
            <button type="button" class="cs-refine-level ${lv.id === picked ? 'is-active' : ''}" data-refine-level="${lv.id}">
              <b>${esc(lv.label)}</b>
              <span>${esc(lv.hint)}</span>
            </button>
          `).join('')}
        </div>
      </div>
      <div class="cs-refine-result" id="cs-refine-result"></div>
      <div class="cs-modal-foot" style="padding:12px 0 0;border:0;gap:8px;">
        <button type="button" class="cs-btn" id="cs-refine-x">关闭</button>
        <button type="button" class="cs-btn lavender" id="cs-refine-review">${csIcon('sparkle', 13)}<span>开始审图</span></button>
        <button type="button" class="cs-btn primary" id="cs-refine-go" disabled>开始精修</button>
      </div>
    `, (modal, close) => {
      const result = $('#cs-refine-result', modal);
      const reviewBtn = $('#cs-refine-review', modal);
      const goBtn = $('#cs-refine-go', modal);
      $('#cs-refine-x', modal).onclick = close;
      $('#cs-refine-goto-inpaint', modal).onclick = () => {
        close();
        openLocalInpaintModal({
          filename,
          url: inpaintUrl,
          workflowId: targetWf?.id || '',
          positive: out?.positive || '',
          negative: out?.negative || '',
        });
      };
      modal.querySelectorAll('[data-refine-level]').forEach((b) => {
        b.onclick = () => {
          picked = b.dataset.refineLevel;
          modal.querySelectorAll('[data-refine-level]').forEach((x) => x.classList.toggle('is-active', x === b));
          // 换档位后上一次的审图结果作废
          review = null;
          goBtn.disabled = true;
          result.innerHTML = '';
        };
      });
      reviewBtn.onclick = async () => {
        reviewBtn.disabled = true;
        reviewBtn.querySelector('span').textContent = '看图中…';
        result.innerHTML = '<div class="cs-muted" style="font-size:12px;">正在让 Gemma 看图找问题，大约需要 30~60 秒（如果它正在休息，会先自动唤醒，请耐心等待）…</div>';
        try {
          const res = await comfyApi('/api/collab/comfy/refine/review', {
            method: 'POST',
            // 审图本身约 40s；Gemma 空闲关闭时还要冷启动约 10~15s。默认 35s 必超时。
            timeoutMs: 180000,
            body: JSON.stringify({ filename, workflowId: targetWf?.id || '', level: picked }),
          });
          if (!res?.ok && !res?.reviewId) throw new Error(res?.error || '审图失败');
          review = res;
          const issues = Array.isArray(res.issues) ? res.issues : [];
          // 整图重绘修不了的问题 → 明说，并引导去局部重绘
          const stuck = issues.filter((it) => NEEDS_INPAINT_RE.test(String(it?.text || it)));
          result.innerHTML = `
            ${stuck.length ? `<div class="cs-refine-stuck">⚠ 有 ${stuck.length} 个问题<b>整图重绘修不了</b>（多出来的东西删不掉、缺的部分补不上）。要修它们请用 <button type="button" class="cs-link-btn" id="cs-refine-stuck-inpaint">「修」局部重绘</button>。</div>` : ''}
            <div class="cs-refine-found">
              <b>${res.ok ? `发现 ${issues.length} 个问题` : '没看明白这张图'}</b>
              ${res.ok && !issues.length ? '<div class="cs-muted" style="font-size:12px;margin-top:4px;">这张图没发现明显问题，精修只会细化画风。</div>' : ''}
              ${issues.length ? `<ul>${issues.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
              ${!res.ok ? `<div class="cs-muted" style="font-size:12px;margin-top:6px;">将沿用原提示词，只做原图重绘细化。</div>` : ''}
            </div>
            <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;">
              <span>重绘幅度</span>
              <input type="range" id="cs-refine-denoise" min="0.08" max="0.75" step="0.01" value="${REFINE_LEVELS_UI.find((x) => x.id === picked)?.denoise ?? 0.36}" style="flex:1;">
              <span id="cs-refine-denoise-val" style="width:36px;text-align:right;font-variant-numeric:tabular-nums;">${(REFINE_LEVELS_UI.find((x) => x.id === picked)?.denoise ?? 0.36).toFixed(2)}</span>
            </label>
            <div class="cs-muted" style="font-size:11.5px;margin-top:2px;">幅度小只修细节；幅度大改得多，但人物和构图可能变化。</div>
          `;
          const slider = $('#cs-refine-denoise', modal);
          const sliderVal = $('#cs-refine-denoise-val', modal);
          slider.oninput = () => { sliderVal.textContent = Number(slider.value).toFixed(2); };
          $('#cs-refine-stuck-inpaint', modal)?.addEventListener('click', () => {
            close();
            openLocalInpaintModal({ filename, url: inpaintUrl, workflowId: targetWf?.id || '', positive: out?.positive || '', negative: out?.negative || '' });
          });
          goBtn.disabled = false;
        } catch (e) {
          result.innerHTML = `<div class="cs-lora-del-warn">审图失败：${esc(e?.message || e)}</div>`;
        } finally {
          reviewBtn.disabled = false;
          reviewBtn.querySelector('span').textContent = '重新审图';
        }
      };
      goBtn.onclick = async () => {
        if (!review) return;
        goBtn.disabled = true;
        goBtn.textContent = '启动中…';
        try {
          const denoise = Number($('#cs-refine-denoise', modal)?.value);
          const res = await comfyApi('/api/collab/comfy/refine/run', {
            method: 'POST',
            body: JSON.stringify({ reviewId: review.reviewId, denoise }),
          });
          if (!res?.ok || !res.job) throw new Error(res?.error || '精修启动失败');
          state.activeJob = res.job;
          state.bootstrap.jobs = [res.job, ...(state.bootstrap.jobs || [])];
          subscribeJobEvents(res.job.id);
          showToast(`智能精修已启动（${REFINE_LEVELS_UI.find((x) => x.id === picked)?.label || picked} · 幅度 ${Number(denoise).toFixed(2)}）`, 'ok');
          close();
          renderBody();
        } catch (e) {
          showToast(`精修失败：${e?.message || e}`, 'error');
          goBtn.disabled = false;
          goBtn.textContent = '开始精修';
        }
      };
    });
  }

  function getRoomWorkflowIdsList(room) {
    const out = [];
    const seen = new Set();
    const push = (v) => {
      const s = String(v || '').trim();
      if (s && !seen.has(s)) { seen.add(s); out.push(s); }
    };
    if (Array.isArray(room?.comfyWorkflowIds)) {
      for (const id of room.comfyWorkflowIds) push(id);
    }
    push(room?.comfyWorkflowId);
    return out;
  }

  async function ensureBoundCollabRoom(wf) {
    if (!wf?.id) throw new Error('请先选择一个工作流');
    await refreshBoundRooms();
    const existing = state.boundRoomByWfId.get(wf.id);
    if (existing?.id) {
      if (String(existing.comfyWorkflowId || '').trim() !== wf.id) {
        try {
          const updated = await comfyApi(`/api/collab/rooms/${encodeURIComponent(existing.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ comfyWorkflowId: wf.id, addComfyWorkflowId: wf.id }),
          });
          if (updated?.room?.id) {
            await refreshBoundRooms();
            return updated.room;
          }
        } catch {}
      }
      return existing;
    }

    // Reuse the existing unified creative collab room (avoid workspaceDir conflict across image/video/comic)
    const unified = state.unifiedCreativeRoom;
    if (unified?.id) {
      const updated = await comfyApi(`/api/collab/rooms/${encodeURIComponent(unified.id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          comfyStudioEnabled: true,
          comfyWorkflowId: wf.id,
          addComfyWorkflowId: wf.id,
        }),
      });
      if (updated?.room?.id) {
        await refreshBoundRooms();
        return updated.room;
      }
      await refreshBoundRooms();
      return state.boundRoomByWfId.get(wf.id) || unified;
    }

    const wsDir = state.bootstrap?.config?.workspaceDir || '';
    try {
      const created = await comfyApi('/api/collab/rooms', {
        method: 'POST',
        body: JSON.stringify({
          templateId: 'comfy-creative',
          name: '创作室 · 统一创作协作室',
          comfyStudioEnabled: true,
          comfyWorkflowId: wf.id,
          comfyWorkflowIds: [wf.id],
          ...(wsDir ? { workspaceDir: wsDir } : {}),
        }),
      });
      if (created?.room?.id) {
        state.unifiedCreativeRoom = created.room;
        state.boundRoomByWfId.set(wf.id, created.room);
        return created.room;
      }
      throw new Error('未能创建专属协作室');
    } catch (err) {
      if (String(err?.message || '').includes('已绑定') || String(err?.message || '').includes('工作区目录')) {
        await refreshBoundRooms();
        const raced = state.boundRoomByWfId.get(wf.id) || state.unifiedCreativeRoom;
        if (raced?.id) {
          if (!getRoomWorkflowIdsList(raced).includes(wf.id) || String(raced.comfyWorkflowId || '') !== wf.id) {
            const attached = await comfyApi(`/api/collab/rooms/${encodeURIComponent(raced.id)}`, {
              method: 'PUT',
              body: JSON.stringify({ comfyStudioEnabled: true, comfyWorkflowId: wf.id, addComfyWorkflowId: wf.id }),
            }).catch(() => null);
            await refreshBoundRooms();
            return attached?.room || raced;
          }
          return raced;
        }
      }
      throw err;
    }
  }

  async function syncStudioBootstrapQuiet() {
    const epoch = bootstrapEpoch, seq = ++quietRefreshSeq;
    try {
      const data = await comfyApi('/api/collab/comfy/bootstrap');
      if (epoch !== bootstrapEpoch || seq !== quietRefreshSeq) return;
      if (!data) return false;
      state.bootstrap = data;
      panelState.lastBootAt = 0;
      return true;
    } catch {}
  }

  function renderAiBridgeStatusHtml() {
    const ab = state.aiBridge;
    const parts = [];
    if (ab.error) {
      parts.push(`<div class="cs-ai-msg is-error">${esc(ab.error)}</div>`);
    } else if (ab.busy) {
      const streamPreview = stripComfyActionFence(ab.streamingText);
      parts.push(`
        <div class="cs-ai-msg is-busy">
          <div class="cs-ai-msg-meta"><span class="cs-ai-spinner"></span><span>${esc(ab.statusNote || '专属创作室助手正在构思提示词…')}</span></div>
          ${streamPreview ? `<div class="cs-ai-msg-text">${esc(streamPreview.slice(-260))}</div>` : ''}
        </div>
      `);
    } else {
      const cleanReply = stripComfyActionFence(ab.replyText);
      if (ab.statusNote || cleanReply) {
        parts.push(`
          <div class="cs-ai-msg ${ab.lastAppliedAction ? 'is-ok' : ''}">
            ${ab.statusNote ? `<div class="cs-ai-msg-meta">${csIcon('check', 12)}<span>${esc(ab.statusNote)}</span></div>` : ''}
            ${cleanReply ? `<div class="cs-ai-msg-text">${esc(cleanReply.length > 260 ? `${cleanReply.slice(0, 260)}…` : cleanReply)}</div>` : ''}
          </div>
        `);
      }
    }

    if (!ab.busy && ab.pendingAction && ab.pendingAction.status === 'pending') {
      const act = ab.pendingAction;
      const ops = Array.isArray(act.ops) ? act.ops : [];
      parts.push(`
        <div class="cs-ai-action-card is-pending">
          <div class="cs-ai-action-title">${esc(act.summary || '待确认工作流调整')}</div>
          ${ops.length ? `<ul class="cs-ai-ops">${ops.slice(0, 4).map((o) => `<li>${esc(o.text || '')}</li>`).join('')}</ul>` : ''}
          <div class="cs-ai-action-btns">
            <button type="button" class="cs-btn sm" id="cs-ai-cancel-btn" data-act-id="${esc(act.id)}">忽略</button>
            <button type="button" class="cs-btn sm primary" id="cs-ai-confirm-btn" data-act-id="${esc(act.id)}">${act.hasDirector ? '确认分镜并开拍长视频' : (act.hasRun || state.aiAutoRun ? '确认改词并出图' : '应用到工作流')}</button>
            ${(!act.hasRun && !act.hasDirector && !state.aiAutoRun) ? `<button type="button" class="cs-btn sm lavender" id="cs-ai-confirm-run-btn" data-act-id="${esc(act.id)}" title="应用这次修改并立即重新出图">${csIcon('play', 12)}<span>应用并重新出图</span></button>` : ''}
          </div>
        </div>
      `);
    } else if (!ab.busy && ab.lastAppliedAction && ab.lastAppliedAction.status === 'applied' && ab.lastAppliedAction.reversible) {
      const act = ab.lastAppliedAction;
      parts.push(`
        <div class="cs-ai-action-foot">
          <span class="cs-muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(act.summary || '已应用工作流调整')}</span>
          <button type="button" class="cs-btn sm" id="cs-ai-undo-btn" data-act-id="${esc(act.id)}">撤销改词</button>
        </div>
      `);
    }
    return parts.join('');
  }

  function updateAiBridgeStatusDom() {
    const el = $('#cs-ai-status');
    if (el) el.innerHTML = renderAiBridgeStatusHtml();
  }

  function startWorkflowRunFromBridge(wf) {
    if (!wf?.id) return;
    executeWorkflowRunWithAutoStart(wf, {
      onQueued: (res) => {
        state.activeJob = res.job;
        if (state.bootstrap) {
          state.bootstrap.jobs = [res.job, ...(state.bootstrap.jobs || [])];
        }
        subscribeJobEvents(res.job.id);
        renderBody();
      },
      onError: (err) => {
        if (err?.message !== '已取消启动') showToast(err.message, 'error');
      },
    });
  }

  async function sendStudioAiPrompt(wf, rawText, { autoRun = state.aiAutoRun, rawInstruction = false } = {}) {
    const text = String(rawText || '').trim();
    if (!wf?.id || !text || state.aiBridge.busy) return;

    resetAiBridge({ wfId: wf.id });
    state.aiBridge.busy = true;
    state.aiBridge.statusNote = '正在连接专属创作室…';
    renderBody();

    let room;
    try {
      room = await ensureBoundCollabRoom(wf);
      state.aiBridge.roomId = room.id;
      state.aiBridge.statusNote = '已连接，正在请求助手改写提示词…';
      updateAiBridgeStatusDom();
    } catch (err) {
      state.aiBridge.busy = false;
      state.aiBridge.error = `连接专属创作室失败：${err.message}`;
      renderBody();
      return;
    }

    // 2026-12-22 统一改词入口：选「本地模型」时用本机润色模型改词，再走同一条方案卡→确认→出图→看图评审路径
    if (state.aiEngine === 'local') {
      try {
        state.aiBridge.statusNote = '本机模型正在改写提示词…';
        updateAiBridgeStatusDom();
        const pol = await comfyApi('/api/collab/comfy/polisher/polish', {
          method: 'POST',
          body: JSON.stringify({ prompt: text, workflowId: wf.id }),
        });
        const act = await comfyApi(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-local-action`, {
          method: 'POST',
          body: JSON.stringify({ positive: pol?.result?.positive || pol?.positive || '', negative: pol?.result?.negative || pol?.negative || '', autoRun, promptHint: text }),
        });
        state.aiBridge.busy = false;
        state.aiBridge.statusNote = act?.action ? (autoRun ? '本机模型已改词，正在确认出图…' : '本机模型已改词，已生成方案卡') : '本机模型改词完成';
        if (act?.action?.id && autoRun) {
          await comfyApi(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-comfy-confirm`, { method: 'POST', body: JSON.stringify({ actionId: act.action.id }) });
          state.aiBridge.statusNote = '本机模型改词完成，已开始出图；出图后会自动看图检查';
        }
        renderBody();
      } catch (err) {
        state.aiBridge.busy = false;
        state.aiBridge.error = `本机模型改词失败：${err?.message || err}`;
        renderBody();
      }
      return;
    }

    const sentAt = Date.now();
    const beforeWfRev = Number(wf.revision || 0);
    let activeTurnId = '';
    let assistantMsgId = '';
    let finished = false;
    let pollTimer = 0;
    const bufferedEvents = [];

    const ac = new AbortController();
    state.aiStreamController = ac;

    const finishTurn = async (payload) => {
      if (finished) return;
      finished = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      closeAiStream();
      state.aiBridge.busy = false;

      if (payload?.stopped) {
        state.aiBridge.statusNote = '已停止本轮助手回复';
        state.aiBridge.replyText = String(payload?.message?.text || '').trim();
        renderBody();
        return;
      }
      if (payload?.error || payload?.message?.status === 'error') {
        state.aiBridge.error = String(payload?.error || payload?.message?.text || '助手调用失败');
        renderBody();
        return;
      }

      const act = payload?.comfyAction || null;
      const msgText = String(payload?.message?.text || state.aiBridge.streamingText || '').trim();
      state.aiBridge.replyText = msgText;
      state.aiPromptDraft = '';

      if (act?.status === 'applied') {
        state.aiBridge.lastAppliedAction = act;
        state.aiBridge.statusNote = autoRun
          ? (wf.kind === 'video' ? '提示词已更新，正在启动本机视频生成…' : '提示词已更新，正在启动本机生图…')
          : '已将新提示词同步至工作流';
        await syncStudioBootstrapQuiet();
        renderBody();
        if (autoRun) {
          const updatedWf = (state.bootstrap?.workflows || []).find((w) => w.id === wf.id) || wf;
          startWorkflowRunFromBridge(updatedWf);
        }
        return;
      }
      if (act?.status === 'pending') {
        if (payload?.comfyWorkflowChanged) await syncStudioBootstrapQuiet();
        state.aiBridge.pendingAction = act;
        state.aiBridge.statusNote = '助手已拟好修改方案，请点击下方确认';
        renderBody();
        return;
      }

      await syncStudioBootstrapQuiet();
      const updatedWf = (state.bootstrap?.workflows || []).find((w) => w.id === wf.id) || wf;
      const revBumped = Number(updatedWf?.revision || 0) > beforeWfRev;
      if (payload?.comfyWorkflowChanged || revBumped) {
        state.aiBridge.statusNote = autoRun
          ? (wf.kind === 'video' ? '工作流已更新，正在启动本机视频生成…' : '工作流已更新，正在启动本机生图…')
          : '已将新提示词同步至工作流';
        renderBody();
        if (autoRun) startWorkflowRunFromBridge(updatedWf);
        return;
      }

      state.aiBridge.statusNote = act?.reason || '助手已完成回复';
      renderBody();
    };

    const pollAssistantCompletionOnce = async () => {
      if (finished || ac.signal.aborted) return;
      try {
        const res = await comfyApi(`/api/collab/rooms/${encodeURIComponent(room.id)}`);
        const th = res?.room?.assistantThread;
        if (!th) return;
        const msgs = Array.isArray(th.messages) ? th.messages : [];
        const msg = msgs.slice().reverse().find((m) => (
          m && (m.type === 'agent' || m.role === 'assistant') && (
            (activeTurnId && m.turnId === activeTurnId)
            || (assistantMsgId && m.id === assistantMsgId)
            || (Number(m.createdAt) >= sentAt - 2000)
          )
        ));
        if (th.running) {
          if (msg && msg.status === 'streaming' && typeof msg.text === 'string' && msg.text.length > (state.aiBridge.streamingText || '').length) {
            state.aiBridge.streamingText = msg.text;
            state.aiBridge.statusNote = '创作助手正在撰写提示词方案…';
            updateAiBridgeStatusDom();
          }
          return;
        }
        if (msg && msg.status !== 'streaming') {
          let actionId = String(msg.comfyActionId || '').trim();
          if (!actionId) {
            const comfyCardMsg = msgs.slice().reverse().find((m) => (
              m && m.type === 'comfy' && m.comfyActionId && Number(m.createdAt) >= sentAt - 2000
            ));
            if (comfyCardMsg) actionId = String(comfyCardMsg.comfyActionId).trim();
          }
          let comfyAct = actionId ? th.comfyActions?.[actionId] : null;
          if (!comfyAct && th.comfyActions && typeof th.comfyActions === 'object') {
            const recentActs = Object.values(th.comfyActions)
              .filter((a) => a && Number(a.createdAt || a.appliedAt || 0) >= sentAt - 2000 && (!a.workflowId || a.workflowId === wf.id))
              .sort((a, b) => Number(b.appliedAt || b.createdAt || 0) - Number(a.appliedAt || a.createdAt || 0));
            comfyAct = recentActs[0] || null;
          }
          await finishTurn({
            turnId: msg.turnId || activeTurnId,
            ok: msg.status === 'done',
            stopped: msg.status === 'stopped',
            error: msg.status === 'error' ? msg.text : '',
            message: msg,
            comfyAction: comfyAct || null,
            comfyWorkflowChanged: comfyAct?.status === 'applied' && Boolean(comfyAct?.hasMutation),
          });
        }
      } catch {}
    };

    const handleRoomEvent = (evName, payload) => {
      if (finished) return;
      if (!activeTurnId && !assistantMsgId) {
        if (evName === 'assistant-message-delta' || evName === 'assistant-turn-end') {
          bufferedEvents.push([evName, payload]);
        }
        return;
      }
      const matchTurn = (payload?.turnId && payload.turnId === activeTurnId)
        || (payload?.id && payload.id === assistantMsgId)
        || (payload?.message?.id && payload.message.id === assistantMsgId);
      if (!matchTurn) return;

      if (evName === 'assistant-message-delta') {
        const nextTxt = typeof payload?.fullText === 'string'
          ? payload.fullText
          : `${state.aiBridge.streamingText || ''}${payload?.delta || ''}`;
        state.aiBridge.streamingText = nextTxt;
        state.aiBridge.statusNote = '创作助手正在撰写提示词方案…';
        updateAiBridgeStatusDom();
      } else if (evName === 'assistant-turn-end') {
        void finishTurn(payload);
      }
    };

    // Start room SSE listener before posting assistant-chat so no delta or completion event is missed
    void (async () => {
      try {
        let resp;
        const evPath = `/api/collab/rooms/${encodeURIComponent(room.id)}/events`;
        if (window.AgentChatCollabBridge?.collabFetch) {
          const out = await window.AgentChatCollabBridge.collabFetch(evPath, {
            method: 'GET',
            headers: { accept: 'text/event-stream' },
            signal: ac.signal,
          });
          resp = out?.resp || out;
        } else {
          const target = await resolveApiBase();
          resp = await fetch(`${target.base}${evPath}`, {
            headers: target.headers,
            signal: ac.signal,
          });
        }
        if (!resp || !resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (!finished && !ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let eventBreak;
          while ((eventBreak = /\r?\n\r?\n/.exec(buf))) {
            const block = buf.slice(0, eventBreak.index);
            buf = buf.slice(eventBreak.index + eventBreak[0].length);
            let evName = 'message';
            let dataLine = '';
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith('event:')) evName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLine += (dataLine ? '\n' : '') + line.slice(5).trim();
            }
            if (!dataLine) continue;
            let payload;
            try { payload = JSON.parse(dataLine); } catch { continue; }
            handleRoomEvent(evName, payload);
          }
        }
      } catch {
        /* Fallback timer handles SSE disconnect gracefully */
      } finally {
        if (!finished && !ac.signal.aborted) {
          void pollAssistantCompletionOnce();
        }
      }
    })();

    // Safety fallback poll in case SSE disconnects or finishes before stream attaches
    let pollCount = 0;
    pollTimer = setInterval(async () => {
      if (finished || ac.signal.aborted) {
        clearInterval(pollTimer);
        pollTimer = 0;
        return;
      }
      pollCount += 1;
      if (pollCount > 120) {
        clearInterval(pollTimer);
        pollTimer = 0;
        if (!finished) {
          await finishTurn({ ok: false, error: '等待创作助手回复超时，可点「打开协作室」查看对话' });
        }
        return;
      }
      await pollAssistantCompletionOnce();
    }, 2500);

    const wrappedPrompt = rawInstruction
      ? text
      : `【仅本次由创作台接力，不影响后续在创作室直接出图】请基于当前工作流与已挂载的 LoRA，直接帮我改写正向/负向提示词来满足下面的画面需求（仅本条不要附带 runWorkflow，由创作台接力出图）：\n${text}`;
    try {
      const chatRes = await comfyApi(`/api/collab/rooms/${encodeURIComponent(room.id)}/assistant-chat`, {
        method: 'POST',
        body: JSON.stringify({ message: wrappedPrompt }),
      });
      activeTurnId = String(chatRes?.turnId || '');
      assistantMsgId = String(chatRes?.assistantMessage?.id || '');
      state.aiBridge.turnId = activeTurnId;
      while (bufferedEvents.length) {
        const [evN, evP] = bufferedEvents.shift();
        handleRoomEvent(evN, evP);
      }
    } catch (err) {
      if (!finished) {
        finished = true;
        if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
        closeAiStream();
        state.aiBridge.busy = false;
        state.aiBridge.error = `发送给创作助手失败：${err.message}`;
        renderBody();
      }
    }
  }

  async function stopStudioAiPrompt() {
    const ab = state.aiBridge;
    if (!ab.roomId) {
      closeAiStream();
      ab.busy = false;
      renderBody();
      return;
    }
    try {
      await comfyApi(`/api/collab/rooms/${encodeURIComponent(ab.roomId)}/assistant-stop`, {
        method: 'POST',
        body: JSON.stringify({ turnId: ab.turnId || '' }),
      });
      closeAiStream();
      ab.busy = false;
      ab.statusNote = '已停止本轮助手回复';
      renderBody();
    } catch (err) {
      showToast(`停止失败：${err.message}`, 'error');
    }
  }

  async function handleStudioAiComfyAction(wf, actionName, actionId, { runAfterConfirm = false } = {}) {
    const roomId = state.aiBridge.roomId || state.boundRoomByWfId.get(wf?.id)?.id;
    if (!roomId || !actionId) return;
    try {
      const res = await comfyApi(`/api/collab/rooms/${encodeURIComponent(roomId)}/assistant-comfy-${actionName}`, {
        method: 'POST',
        body: JSON.stringify({ actionId }),
      });
      if (actionName === 'cancel') {
        state.aiBridge.pendingAction = null;
        state.aiBridge.statusNote = '已忽略本次调整建议';
        renderBody();
        return;
      }
      if (actionName === 'undo') {
        state.aiBridge.lastAppliedAction = null;
        state.aiBridge.statusNote = '已撤销并恢复先前的提示词/参数';
        await syncStudioBootstrapQuiet();
        showToast('已撤销上次 AI 改词', 'ok');
        renderBody();
        return;
      }
      if (actionName === 'confirm') {
        state.aiBridge.pendingAction = null;
        if (res?.action?.status === 'applied' && res?.action?.reversible) {
          state.aiBridge.lastAppliedAction = res.action;
        }
        await syncStudioBootstrapQuiet();
        if (res?.directorStarted || res?.action?.hasDirector) {
          const runningJob = (state.bootstrap?.jobs || []).find((j) => ['queued', 'running', 'waiting_comfy'].includes(j.status));
          if (runningJob) {
            state.activeJob = runningJob;
            subscribeJobEvents(runningJob.id);
          }
          state.aiBridge.statusNote = 'AI 导演已开拍！正在按顺序生成分镜关键帧并自动首尾帧桥接长视频…';
          showToast('AI 导演长视频流水线已启动，可在成品区实时查看进度', 'ok');
          renderBody();
          return;
        }
        if (res?.jobId) {
          const matchedJob = (state.bootstrap?.jobs || []).find((j) => j.id === res.jobId);
          if (matchedJob) state.activeJob = matchedJob;
          state.aiBridge.statusNote = '已确认并开始本机生图';
          subscribeJobEvents(res.jobId);
          renderBody();
          return;
        }
        const updatedWf = (state.bootstrap?.workflows || []).find((w) => w.id === wf?.id) || wf;
        if (runAfterConfirm && updatedWf) {
          state.aiBridge.statusNote = '已同步工作流，正在启动本机生图…';
          renderBody();
          startWorkflowRunFromBridge(updatedWf);
        } else {
          state.aiBridge.statusNote = '已确认并同步到当前工作流';
          renderBody();
        }
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  const wfDomain = (wf) => (wf?.kind === 'video' ? 'video' : 'image');

  function domainWorkflows(mode = state.studioMode) {
    return (state.bootstrap?.workflows || []).filter((w) => wfDomain(w) === mode);
  }

  function outputMatchesDomain(o, isVideoMode = state.studioMode === 'video') {
    const isVidOut = o?.kind === 'video' || /\.(mp4|webm)$/i.test(String(o?.filename || ''));
    return isVideoMode ? isVidOut : !isVidOut;
  }

  function currentWorkflow() {
    const list = domainWorkflows(state.studioMode);
    return list.find((w) => w.id === state.selectedWorkflowId) || list[0] || null;
  }

  function selectDomainWorkflow(wfId, mode = state.studioMode) {
    const m = mode === 'video' ? 'video' : 'image';
    state.selectedWorkflowId = wfId || '';
    if (!state.lastWfByMode) state.lastWfByMode = { image: '', video: '' };
    state.lastWfByMode[m] = state.selectedWorkflowId;
    safeStorageSet('agent-chat-comfy-last-wf', state.selectedWorkflowId);
    safeStorageSet(`agent-chat-comfy-last-wf-${m}`, state.selectedWorkflowId);
  }

  function switchStudioMode(nextMode, { targetView = '', preferWorkflowId = '' } = {}) {
    const mode = ['image', 'video', 'comic'].includes(nextMode) ? nextMode : 'image';
    const changed = state.studioMode !== mode;
    state.studioMode = mode;
    safeStorageSet('agent-chat-comfy-studio-mode', mode);
    if (changed) {
      state.catalogSection = 'base';
      state.catalogQuery = '';
      state.gallerySelectMode = false;
      state.selectedOutputs.clear();
    }
    if (mode === 'comic') {
      if (!state.comicState) {
        loadComicState().catch(() => {});
      } else {
        syncComicPolling();
      }
      if (!state.polisherStatus && state.bootstrap?.localExecution) {
        loadPolisherStatus().then(() => renderBody()).catch(() => {});
      }
      updateHeaderPills();
      renderBody();
      return;
    }
    stopComicPolling();
    const domainList = domainWorkflows(mode);
    const remembered = state.lastWfByMode?.[mode] || '';
    const picked = (preferWorkflowId ? domainList.find((w) => w.id === preferWorkflowId) : null)
      || domainList.find((w) => w.id === state.selectedWorkflowId)
      || domainList.find((w) => w.id === remembered)
      || domainList[0]
      || null;
    selectDomainWorkflow(picked?.id || '', mode);
    state.viewTab = targetView || (domainList.length > 0 ? 'workbench' : 'catalog');
    if (changed) resetAiBridge({ wfId: picked?.id || '' });
    updateHeaderPills();
    renderBody();
  }

  async function sendImageOutputToVideo(filename) {
    const cleanName = String(filename || '').trim();
    if (!cleanName) return;
    try {
      const up = await comfyApi('/api/collab/comfy/upload-image', {
        method: 'POST',
        body: JSON.stringify({ sourceOutputFilename: cleanName }),
      });
      const inputName = String(up?.filename || '').trim();
      if (!inputName) throw new Error('未能写入 ComfyUI 首帧目录');
      const vidList = domainWorkflows('video');
      const targetVidWf = vidList.find((w) => ['wan_video', 'wan22_moe_video', 'ltx_video'].includes(w.loaderFamily)) || vidList[0] || null;
      if (targetVidWf) {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(targetVidWf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: { inputImage: inputName } }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(`已将成品设为「${targetVidWf.name}」首帧图`, 'ok');
        switchStudioMode('video', { targetView: 'workbench', preferWorkflowId: targetVidWf.id });
      } else {
        state.pendingI2vImage = inputName;
        state.videoSubFilter = 'i2v';
        showToast('已选定首帧图，请选一款支持 I2V 的视频基底一键部署', 'ok');
        switchStudioMode('video', { targetView: 'catalog' });
      }
    } catch (err) {
      showToast(`转视频准备失败：${err.message}`, 'error');
    }
  }

  function workspaceBasename(p) {
    const parts = String(p || '').split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function resolveSelectedDriveObj() {
    const drives = state.drivesCache || [];
    if (!drives.length) return null;
    return drives.find((d) => d.letter === state.onboardDrive || d.root === state.onboardDrive)
      || drives.find((d) => d.recommended)
      || drives[0];
  }

  function formatDrivePreviewPath(driveObj, folderName) {
    const clean = String(folderName || '').trim() || 'AgentChat-ComfyWorkspace';
    if (!driveObj?.root) return clean;
    const sep = driveObj.root.endsWith('\\') || driveObj.root.endsWith('/') ? '' : '\\';
    return `${driveObj.root}${sep}${clean}`;
  }

  async function refreshBoundRooms() {
    const epoch = bootstrapEpoch;
    try {
      const res = await comfyApi('/api/collab/rooms');
      if (epoch !== bootstrapEpoch) return state.boundRoomByWfId;
      const next = new Map();
      const wsDirNorm = String(state.bootstrap?.config?.workspaceDir || '').trim().toLowerCase().replace(/[\\/]+$/, '');
      let unifiedCandidate = null;
      for (const r of (res?.rooms || [])) {
        if (!r) continue;
        const ids = getRoomWorkflowIdsList(r);
        for (const wid of ids) {
          next.set(wid, r);
        }
        if (r.comfyStudioEnabled === true) {
          const rWsNorm = String(r.workspaceDir || '').trim().toLowerCase().replace(/[\\/]+$/, '');
          if (!unifiedCandidate || (wsDirNorm && rWsNorm === wsDirNorm)) {
            unifiedCandidate = r;
          }
        }
      }
      state.boundRoomByWfId = next;
      state.unifiedCreativeRoom = unifiedCandidate;
      return next;
    } catch {
      return state.boundRoomByWfId;
    }
  }

  async function loadDrives() {
    try {
      const res = await comfyApi('/api/collab/comfy/drives');
      if (Array.isArray(res?.drives)) {
        state.drivesCache = res.drives;
        const matched = res.drives.some((d) => d.letter === state.onboardDrive || d.root === state.onboardDrive);
        if (!matched) {
          const rec = res.drives.find((d) => d.recommended) || res.drives[0];
          state.onboardDrive = rec ? (rec.letter === 'HOME' ? rec.root : rec.letter) : '';
        }
      }
      if (res?.defaultFolderName && !state.onboardFolderName) {
        state.onboardFolderName = res.defaultFolderName;
      }
      return state.drivesCache;
    } catch {
      return state.drivesCache;
    }
  }

  async function pickFolderInto(inputEl, title = '选择文件夹') {
    if (!inputEl) return;
    const picker = window.AgentChatPickPath;
    if (picker?.canPick?.('folder')) {
      try {
        await picker.pickInto(inputEl, { mode: 'folder', title });
      } catch (err) {
        showToast('无法打开文件夹选择器：' + err.message, 'warn');
      }
      return;
    }
    if (typeof window.AgentChatDesktop?.chooseCollabWorkspace !== 'function') return;
    try {
      const selected = await window.AgentChatDesktop.chooseCollabWorkspace();
      if (selected && inputEl.isConnected) {
        inputEl.value = selected;
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } catch (err) {
      showToast('无法打开文件夹选择器：' + err.message, 'warn');
    }
  }

  async function chooseDownloadFolder(currentDir = '') {
    if (window.AgentChatPickPath?.canPick?.('folder')) {
      try {
        return await window.AgentChatPickPath.pick({
          mode: 'folder',
          title: '选择成品下载文件夹',
          defaultPath: String(currentDir || '').trim(),
        });
      } catch (err) {
        showToast('无法打开文件夹选择器：' + err.message, 'warn');
        return '';
      }
    }
    if (typeof window.AgentChatDesktop?.chooseCollabWorkspace === 'function') {
      try {
        const selected = await window.AgentChatDesktop.chooseCollabWorkspace();
        return String(selected || '').trim();
      } catch (err) {
        showToast('无法打开文件夹选择器：' + err.message, 'warn');
        return '';
      }
    }
    return new Promise((resolve) => {
      showModal('选择成品下载文件夹', `
        <div class="cs-field">
          <label>输入要保存图片/视频的本机文件夹绝对路径（不存在会自动创建）</label>
          <input id="cs-dl-dir-input" type="text" value="${esc(currentDir || '')}" placeholder="例如 D:\\我的图库\\椿花">
        </div>
        <div class="cs-modal-foot">
          <button type="button" class="cs-btn" id="cs-dl-dir-cancel">取消</button>
          <button type="button" class="cs-btn primary" id="cs-dl-dir-ok">确定保存到此文件夹</button>
        </div>
      `, (modal, close) => {
        const inp = $('#cs-dl-dir-input', modal);
        setTimeout(() => inp?.focus(), 30);
        $('#cs-dl-dir-cancel', modal).onclick = () => { close(); resolve(''); };
        $('#cs-dl-dir-ok', modal).onclick = () => {
          const val = String(inp?.value || '').trim();
          resolve(val);
          close();
        };
      }, { onClose: () => resolve('') });
    });
  }

  function renderShell() {
    const sec = document.getElementById('workspace-comfy');
    if (!sec) return;
    sec.innerHTML = `
      <div class="cs-shell">
        <header class="cs-topbar">
          <div class="cs-topbar-left">
            <div class="cs-title-group">
              <span class="cs-title-ico">${csIcon('palette', 16)}</span>
              <h2 class="cs-title">创作台</h2>
            </div>
            <div class="cs-studio-domain" role="tablist" aria-label="创作板块切换">
              <button type="button" class="cs-domain-tab is-img ${state.studioMode === 'image' ? 'active' : ''}" id="cs-domain-image" data-studio-domain="image" title="切换到生图创作板块（生图工作流与模型库）">${csIcon('image', 13)}<span>生图创作</span><small id="cs-domain-image-cnt">0</small></button>
              <button type="button" class="cs-domain-tab is-vid ${state.studioMode === 'video' ? 'active' : ''}" id="cs-domain-video" data-studio-domain="video" title="切换到视频创作板块（T2V/I2V 视频工作流与模型库）">${csIcon('film', 13)}<span>视频创作</span><small id="cs-domain-video-cnt">0</small></button>
              <button type="button" class="cs-domain-tab is-comic ${state.studioMode === 'comic' ? 'active' : ''}" id="cs-domain-comic" data-studio-domain="comic" title="切换到漫画创作板块（角色卡一致性 + 剧情分镜 + 对话气泡拼页导出）">${csIcon('book', 13)}<span>漫画创作</span><small id="cs-domain-comic-cnt">0</small></button>
            </div>

            <span class="cs-pill" id="cs-comfy-pill"><span class="cs-dot"></span><span>检测 ComfyUI…</span></span>
            <button type="button" class="cs-btn sm" id="cs-comfy-act-btn" hidden></button>
            <span class="cs-pill" id="cs-toast" hidden></span>
          </div>
          <div class="cs-topbar-right">
            <div class="cs-tabs" role="tablist">
              <button type="button" class="cs-tab" id="cs-tab-catalog" data-cs-tab="catalog">推荐基底</button>
              <button type="button" class="cs-tab" id="cs-tab-workbench" data-cs-tab="workbench">工作台</button>
              <button type="button" class="cs-tab" id="cs-tab-train" data-cs-tab="train" hidden>训练</button>
              <button type="button" class="cs-tab" id="cs-tab-loras" data-cs-tab="loras" title="独立全宽 LoRA 与游戏角色卡管理面板">LoRA 角色库</button>
              <button type="button" class="cs-tab" id="cs-tab-civitai" title="直接搜索 Civitai SafeTensor LoRA、看封面与触发词并一键安全导入">Civitai 市场</button>
            </div>
            <button type="button" class="cs-btn sm" id="cs-gallery-btn" title="瀑布流作品墙：按工作流、星标或关键词快速捞金精选成品">${csIcon('image', 13)}<span>作品墙</span></button>
            <button type="button" class="cs-btn sm" id="cs-queue-btn" title="查看实时出图队列、采样测速 (it/s) 与快捷打断">${csIcon('layers', 13)}<span>队列</span><span id="cs-queue-badge" hidden style="padding:0 5px;border-radius:99px;background:rgba(82,196,140,0.18);color:#78d4a7;font-size:10px;font-weight:600;line-height:15px;">0</span></button>
            <button type="button" class="cs-btn sm" id="cs-monitor-btn" hidden title="实时查看本机多卡 GPU 温度、显存、功耗、风扇与 CPU/内存波形图">${csIcon('zap', 13)}<span>硬件监控</span></button>
            <button type="button" class="cs-btn sm" id="cs-devices-btn" hidden>我的设备</button>
            <details class="cs-tools"><summary class="cs-btn sm" aria-label="更多工具">${csIcon('sliders',14)} 工具</summary>
              <div class="cs-tools-list">            <button type="button" class="cs-btn sm cs-ws-pill" id="cs-ws-btn" title="切换或新建创作工作区">${csIcon('folder', 13)}<span id="cs-ws-label">工作区</span></button>
            <button type="button" class="cs-btn sm" id="cs-top-import-btn" title="导入 ComfyUI API JSON">${csIcon('import', 13)}<span>导入 JSON</span></button>
            <button type="button" class="cs-btn sm" id="cs-png-info-btn" title="拖入任意 ComfyUI / C 站 PNG 成品图，秒拆正负向提示词、Seed 与 LoRA">${csIcon('sparkle', 13)}<span>从 PNG 读取提示词</span></button>
            <button type="button" class="cs-btn sm" id="cs-extensions-btn" title="管理内置扩展模块与本机 extensions/*.ext.json 自定义魔改包">${csIcon('layers', 13)}<span>管理扩展</span></button>
            <button type="button" class="cs-btn sm" id="cs-free-vram-btn" title="安全释放 ComfyUI 空闲显存">${csIcon('zap', 13)}<span>释放显存</span></button>
            <button type="button" class="cs-btn sm" id="cs-install-comfy-btn" title="未安装 ComfyUI？一键下载官方便携版、自动解压并关联目录">${csIcon('download', 13)}<span>一键安装 ComfyUI</span></button>
            <button type="button" class="cs-btn sm" id="cs-config-btn">${csIcon('sliders', 13)}<span>设置</span></button>
            <button type="button" class="cs-btn sm" id="cs-pro-ui-btn" title="切换极简默认视图与专业参数展开视图">${csIcon('sliders', 13)}<span id="cs-pro-ui-label">${state.proUi ? '切回极简视图' : '展开专业控件'}</span></button>
            <button type="button" class="cs-btn sm" id="cs-refresh-btn" title="刷新本地硬件与模型清单">${csIcon('refresh', 14)} 刷新</button>
            <span class="cs-pill" id="cs-hw-pill"><span class="cs-dot"></span><span>检测硬件中…</span></span></div>
            </details>

            <button type="button" class="ux-guide" data-ux-guide="comfy" title="新手指南" aria-label="新手指南"><b aria-hidden="true">?</b><span>新手指南</span></button>
          </div>
        </header>
        <div class="cs-body" id="cs-body"></div>
        <div class="cs-dl-dock-host" id="cs-dl-dock-host"></div>
      </div>
    `;
    const tools = $('.cs-tools', sec);
    sec.querySelector('.cs-topbar').addEventListener('click', e=>{
      const btn=e.target.closest('[data-cs-tab]');
      const tab=btn?.dataset.csTab;
      if(['catalog','workbench','loras'].includes(tab) && !btn.hasAttribute('data-guide-jump'))
        window.AgentChatUX?.write('studio.view.'+state.studioMode,tab);
    });
    sec.querySelector('.cs-shell').addEventListener('click',e=>{
      const target=e.target.closest('[data-cs-setup]')?.dataset.csSetup;
      if(!target)return;
      if(target==='start'){
        // Only start an available local runtime. Never turn a stale invitation into Stop.
        if(state.bootstrap?.localExecution && !state.bootstrap.health?.online && state.bootstrap.runtime?.canStart
          && !state.bootstrap.runtime.starting && !state.bootstrap.runtime.stopping && !state.runtimeBusy)void handleComfyRuntimeAction();
      }else if(target==='config')openConfigModal();
      else if(target==='refresh')loadBootstrap(true);
      else if(target==='catalog')$('#cs-tab-catalog')?.click();
      else if(target==='write'){
        if(!domainWorkflows(state.studioMode).length)return;
        state.rightCollapsed=false;
        state.rightTab='prompt';
        state.promptMode='direct';
        $('#cs-tab-workbench')?.click();
        const input=$('#cs-direct-pos');
        input?.scrollIntoView({block:'center'});input?.focus({preventScroll:true});
      }
    });
    sec.querySelector('.cs-shell').addEventListener('click', e => {
      if (!e.target.closest('.cs-tools') || e.target.closest('.cs-tools-list button')) tools.open = false;
    });
    sec.querySelector('.cs-shell').addEventListener('keydown', e => {
      if (e.key === 'Escape' && tools.open) { tools.open = false; tools.querySelector('summary').focus(); }
    });
    $('#cs-domain-image', sec).onclick = () => switchStudioMode('image');
    $('#cs-domain-video', sec).onclick = () => switchStudioMode('video');
    $('#cs-domain-comic', sec).onclick = () => switchStudioMode('comic');
    $('#cs-gallery-btn', sec).onclick = () => openMasonryGalleryModal();
    $('#cs-queue-btn', sec).onclick = (e) => {
      e.stopPropagation();
      toggleQueueHudPopover(e.currentTarget);
    };
    $('#cs-monitor-btn', sec).onclick = (e) => {
      e.stopPropagation();
      toggleHardwareMonitorPopover(e.currentTarget);
    };
    $('#cs-tab-catalog', sec).onclick = () => { state.dismissedOnboarding = true; state.viewTab = 'catalog'; updateHeaderPills(); renderBody(); };
    $('#cs-tab-workbench', sec).onclick = () => { state.dismissedOnboarding = true; state.viewTab = 'workbench'; updateHeaderPills(); renderBody(); };
    $('#cs-tab-train', sec).onclick=()=>{state.dismissedOnboarding=true;state.viewTab='train';renderBody()};
    $('#cs-tab-loras', sec).onclick = () => { state.dismissedOnboarding = true; state.viewTab = 'loras'; updateHeaderPills(); renderBody(); };
    $('#cs-ws-btn', sec).onclick = () => openWorkspaceModal();
    $('#cs-top-import-btn', sec).onclick = () => openImportJsonModal();
    $('#cs-png-info-btn', sec).onclick = () => openPngInfoModal();
    $('#cs-extensions-btn', sec).onclick = () => openExtensionsCenterModal();
    $('#cs-tab-civitai', sec).onclick = () => openCivitaiSearchModal();
    $('#cs-refresh-btn', sec).onclick = () => loadBootstrap(true);
    $('#cs-free-vram-btn', sec).onclick = () => handleFreeVram();
    $('#cs-install-comfy-btn', sec).onclick = () => openComfyInstallerModal();
    $('#cs-devices-btn', sec).onclick = editDevices;
    $('#cs-config-btn', sec).onclick = () => openConfigModal();
    sec.dataset.comfyUi = state.proUi ? 'pro' : 'clean';
    const proBtn = $('#cs-pro-ui-btn', sec);
    if (proBtn) {
      proBtn.onclick = () => {
        state.proUi = !state.proUi;
        sec.dataset.comfyUi = state.proUi ? 'pro' : 'clean';
        try { localStorage.setItem('agent-chat-comfy-pro-ui', state.proUi ? '1' : '0'); } catch {}
        const lbl = $('#cs-pro-ui-label', sec);
        if (lbl) lbl.textContent = state.proUi ? '切回极简视图' : '展开专业控件';
        if (!state.proUi) {
          if (state.canvasMode !== 'preview') state.canvasMode = 'preview';
          if (state.rightTab === 'params' || state.rightTab === 'loras') {
            state.rightTab = 'prompt';
            try { localStorage.setItem('agent-chat-comfy-right-tab', 'prompt'); } catch {}
          }
        }
        renderBody();
      };
    }
    $('#cs-comfy-act-btn', sec).onclick = () => handleComfyRuntimeAction();
    if (!sec.dataset.csKeyBound) {
      sec.dataset.csKeyBound = '1';
      sec.addEventListener('keydown', (e) => {
        if (!e.defaultPrevented && !e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter' && state.open && state.viewTab === 'workbench') {
          if (e.target?.id === 'cs-ai-prompt' || document.getElementById('cs-modal-backdrop')) return;
          const runBtn = $('#cs-run-btn', sec);
          if (runBtn && !runBtn.disabled) {
            e.preventDefault();
            runBtn.click();
          }
        }
      });
    }
  }

  function updateHeaderPills() {
    const bs = state.bootstrap;
    const hwPill = $('#cs-hw-pill');
    const comfyPill = $('#cs-comfy-pill');
    const actBtn = $('#cs-comfy-act-btn');
    const wsBtn = $('#cs-ws-btn');
    const wsLabel = $('#cs-ws-label');
    const qBadge = $('#cs-queue-badge');
    if (qBadge) {
      const qCount = (bs?.jobs || []).filter((j) => j && ['running', 'preparing', 'queued'].includes(j.status)).length;
      qBadge.textContent = String(qCount);
      qBadge.hidden = qCount === 0;
    }
    if (hwPill && bs?.hardware) {
      const hw = bs.hardware;
      const shortGpu = gpuCaption(hw).replace(/NVIDIA\s+GeForce\s+/i, '');
      const freeTxt = hw.vramTotalGB
        ? (hw.vramFreeKnown === false ? `${hw.vramTotalGB} GB 总显存` : `${hw.vramFreeGB}/${hw.vramTotalGB} GB`)
        : '显存待检测';
      const detailTip = `${gpuCaption(hw)} · ${hw.vramTierLabel || ""} · 按单卡显存推荐`;
      hwPill.innerHTML = `<span class="cs-dot"></span><span>${esc(shortGpu)} · ${esc(freeTxt)}</span>`;
      hwPill.className = `cs-pill ${hw.vramContention ? 'warn' : 'ok'}`;
      hwPill.title = detailTip;
    }
    const monBtn = $('#cs-monitor-btn');
    if (monBtn && bs) {
      monBtn.hidden = !(bs.localExecution && hasStudioCapability('system_health_monitor'));
    }
    const civTab = $('#cs-tab-civitai');
    if (civTab && bs) {
      civTab.hidden = !hasStudioCapability('civitai_lora_search');
    }
    if (comfyPill && bs) {
      const online = Boolean(bs.health?.online);
      const rt = bs.runtime || {};
      const needsRestart = Boolean(online && rt.needsRestartForConfig);
      const label = needsRestart
        ? 'ComfyUI 需重启生效'
        : (online ? 'ComfyUI 在线' : (rt.starting || state.runtimeBusy ? 'ComfyUI 启动中…' : 'ComfyUI 离线'));
      comfyPill.innerHTML = `<span class="cs-dot"></span><span>${esc(label)}</span>`;
      comfyPill.className = `cs-pill ${online && !needsRestart ? 'ok' : 'warn'}`;
      comfyPill.title = needsRestart
        ? (rt.configMismatchReason || '模型目录配置已更新，请点右侧「停止」后再「一键启动」使新模型目录生效')
        : (online
          ? `已连接本机 ComfyUI (${bs.config?.comfyUrl || ''})${rt.managedByUs ? ' · 托管运行中' : ' · 外部进程'}`
          : '本地 ComfyUI 未运行，可点右侧「启动」或在出图时自动拉起');
    }
    if (actBtn && bs) {
      const rt = bs.runtime || {};
      const online = Boolean(bs.health?.online);
      if (!bs.localExecution || (online && !rt.managedByUs && !rt.stopping)) {
        actBtn.hidden = true;
      } else if (state.runtimeBusy || rt.starting || rt.stopping) {
        actBtn.hidden = false;
        actBtn.disabled = true;
        actBtn.className = 'cs-btn sm';
        actBtn.innerHTML = `${csIcon('refresh', 12)}<span>${rt.stopping ? '停止中…' : '启动中…'}</span>`;
      } else if (!online) {
        actBtn.hidden = false;
        actBtn.disabled = !rt.canStart;
        actBtn.className = 'cs-btn sm primary';
        actBtn.title = rt.canStart ? '在后台拉起本机 ComfyUI' : (rt.cannotStartReason || '请先在设置中确认 ComfyUI 与 Python 路径');
        actBtn.innerHTML = `${csIcon('play', 12)}<span>一键启动</span>`;
      } else {
        actBtn.hidden = false;
        actBtn.disabled = false;
        actBtn.className = 'cs-btn sm';
        actBtn.title = '安全停止本软件托管启动的 ComfyUI';
        actBtn.innerHTML = `${csIcon('stop', 12)}<span>停止</span>`;
      }
    }
    if (wsBtn && wsLabel && bs) {
      const cfg = bs.config || {};
      const wsDir = cfg.workspaceDir || '';
      const base = workspaceBasename(wsDir);
      if (cfg.workspaceConfirmed && base) {
        wsLabel.textContent = base;
        wsBtn.classList.remove('is-unconfirmed');
        wsBtn.title = `当前创作工作区：${wsDir}（点击切换或新建）`;
      } else if (bs.localExecution) {
        wsLabel.textContent = '选择工作区';
        wsBtn.classList.add('is-unconfirmed');
        wsBtn.title = '尚未选定创作工作区，点击选择已有文件夹或在磁盘新建';
      } else {
        wsLabel.textContent = wsDir ? '工作区已绑定' : '工作区';
        wsBtn.classList.remove('is-unconfirmed');
      }
      wsBtn.hidden = !bs.localExecution;
    }
    const isVideoMode = state.studioMode === 'video';
    const isComicMode = state.studioMode === 'comic';
    const imgCount = (bs?.workflows || []).filter((w) => wfDomain(w) === 'image').length;
    const vidCount = (bs?.workflows || []).filter((w) => wfDomain(w) === 'video').length;
    const comicCount = (state.comicState?.projects || []).length;
    $('#cs-domain-image')?.classList.toggle('active', state.studioMode === 'image');
    $('#cs-domain-video')?.classList.toggle('active', isVideoMode);
    $('#cs-domain-comic')?.classList.toggle('active', isComicMode);
    const imgCntEl = $('#cs-domain-image-cnt');
    const vidCntEl = $('#cs-domain-video-cnt');
    const comicCntEl = $('#cs-domain-comic-cnt');
    if (imgCntEl) imgCntEl.textContent = String(imgCount);
    if (vidCntEl) vidCntEl.textContent = String(vidCount);
    if (comicCntEl) comicCntEl.textContent = String(comicCount);
    const tabsWrap = $('.cs-tabs');
    if (tabsWrap) tabsWrap.hidden = isComicMode;
    const catTab = $('#cs-tab-catalog');
    if (catTab) {
      catTab.textContent = isVideoMode ? '视频推荐基底' : '生图推荐基底';
      catTab.classList.toggle('active', !isComicMode && state.viewTab === 'catalog');
    }
    $('#cs-tab-workbench')?.classList.toggle('active', !isComicMode && state.viewTab === 'workbench');
    const deviceBtn=$('#cs-devices-btn');if(deviceBtn){deviceBtn.hidden=!bs?.localExecution||!studioHost;if(!deviceBtn.hidden&&state.open)watchDevices()}
    const trainTab=$('#cs-tab-train');if(trainTab){trainTab.hidden=!bs?.localExecution||isVideoMode||isComicMode;trainTab.classList.toggle('active',state.viewTab==='train')}
    $('#cs-tab-loras')?.classList.toggle('active', !isComicMode && state.viewTab === 'loras');
  }

  async function loadPolisherStatus() {
    if (!state.bootstrap?.localExecution) return null;
    try {
      const res = await comfyApi('/api/collab/comfy/polisher/status');
      if (res?.status) {
        state.polisherStatus = res.status;
        const chosenModel = (Array.isArray(res.status.models) ? res.status.models : []).find((m) => m.path === (state.polisherModelPath || res.status.defaultModelPath));
        state.polisherModelLabel = String(chosenModel?.label || chosenModel?.filename || '').replace(/^.*[\\/]/, '').slice(0, 40) || '本机润色模型';
        if (['cpu', 'gpu'].includes(res.status.device)) {
          state.polisherDevice = res.status.device;
          safeStorageSet('agent-chat-comfy-polisher-device', res.status.device);
        }
        const avail = Array.isArray(res.status.models) ? res.status.models : [];
        const hasChosen = avail.some((m) => m.path === state.polisherModelPath);
        if (!hasChosen) {
          state.polisherModelPath = res.status.defaultModelPath || avail[0]?.path || '';
          if (state.polisherModelPath) safeStorageSet('agent-chat-comfy-polisher-model', state.polisherModelPath);
        }
      }
      return state.polisherStatus;
    } catch {
      return null;
    }
  }

  async function loadBootstrap(refresh = false, { preferWorkbench = false } = {}) {
    const epoch = ++bootstrapEpoch;
    state.loading = true;
    const bodyEl = $('#cs-body');
    if (bodyEl && !state.bootstrap) {
      bodyEl.innerHTML = '<p class="cs-muted">正在查找电脑上的模型和创作工具…</p>';
    }
    const prevModeWfCount = domainWorkflows(state.studioMode).length;
    try {
      if (refresh || !studioHost || prevModeWfCount === 0) {
        hostProbeFailedAt = 0;
        invalidateApiBaseCache();
        if (window.AgentChatCollabBridge?.ensureDesktopCollabBridge) {
          await window.AgentChatCollabBridge.ensureDesktopCollabBridge({ force: Boolean(refresh || prevModeWfCount === 0) }).catch(() => null);
        }
      }
      const data = await comfyApi(`/api/collab/comfy/bootstrap${refresh ? '?refresh=1' : ''}`);
      if (epoch !== bootstrapEpoch) return;
      state.bootstrap = data;
      applyUserModThemeVars();
      state.tierFilter = data.catalog?.effectiveTier || data.hardware?.vramTier || 'mid_vram';
      const wfs = Array.isArray(data.workflows) ? data.workflows : [];
      if (preferWorkbench && state.selectedWorkflowId) {
        const explicitWf = wfs.find((w) => w.id === state.selectedWorkflowId);
        if (explicitWf) {
          state.studioMode = wfDomain(explicitWf);
          safeStorageSet('agent-chat-comfy-studio-mode', state.studioMode);
        }
      }
      const modeWfs = wfs.filter((w) => wfDomain(w) === state.studioMode);
      if (modeWfs.length) {
        const remembered = state.lastWfByMode?.[state.studioMode] || '';
        const picked = modeWfs.find((w) => w.id === state.selectedWorkflowId)
          || modeWfs.find((w) => w.id === remembered)
          || modeWfs[0];
        selectDomainWorkflow(picked.id, state.studioMode);
      } else {
        state.selectedWorkflowId = '';
      }
      if (!refresh) {
        const previous=window.AgentChatUX?.read('studio.view.'+state.studioMode);
        if (!preferWorkbench && (['catalog','loras'].includes(previous) || previous==='workbench' && modeWfs.length)) {
          state.viewTab=previous;
        } else if (modeWfs.length > 0) {
          state.viewTab = 'workbench';
        } else {
          state.viewTab = 'catalog';
        }
        if (!data.localExecution || data.config?.workspaceConfirmed || wfs.length > 0) {
          safeStorageSet('agent-chat-comfy-visited', '1');
        }
      } else if (prevModeWfCount === 0 && modeWfs.length > 0 && state.viewTab === 'catalog') {
        state.viewTab = 'workbench';
      }
      if (data.jobs?.length) {
        const running = pickActiveLiveJob(data.jobs);
        if (running) {
          state.activeJob = running;
          subscribeJobEvents(running.id);
        } else if (!state.activeJob) {
          state.activeJob = data.jobs[0];
        }
      }
      if (data.config?.workspaceDir && !state.onboardExistingDir) {
        state.onboardExistingDir = data.config.workspaceDir;
      }
      const tasks = [
        comfyApi('/api/collab/comfy/loras?limit=300').catch(() => null),
        refreshBoundRooms().catch(() => null),
      ];
      if (data.localExecution) {
        tasks.push(loadPolisherStatus().catch(() => null));
        tasks.push(loadComicState({ silent: true }).catch(() => null));
      }
      if (data.localExecution && (!data.config?.workspaceConfirmed || !state.drivesCache.length)) {
        tasks.push(loadDrives().catch(() => null));
      }
      const [lorasRes] = await Promise.all(tasks);
      if (epoch !== bootstrapEpoch) return;
      if (lorasRes?.items) state.lorasCache = lorasRes.items;
      syncDownloadPolling();
    } catch (err) {
      if (epoch !== bootstrapEpoch) return;
      if(state.bootstrap)showToast(err.message,'error');
      else if(bodyEl)bodyEl.innerHTML=`<section class="cs-first-step" role="status">
        <h3>暂时连不上创作台</h3><p>先打开电脑上的 Agent Chat，确认已登录，再点重新连接。</p>
        <button type="button" class="ux-action" data-cs-setup="refresh">重新连接</button></section>`;
    } finally {
      if (epoch !== bootstrapEpoch) return;
      state.loading = false;
      updateHeaderPills();
      renderBody();
    }
  }

  function formatDlBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
    if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function stopDownloadPolling() {
    if (state.dlPollTimer) {
      clearInterval(state.dlPollTimer);
      state.dlPollTimer = 0;
    }
  }

  function syncDownloadPolling() {
    const dl = state.bootstrap?.downloads;
    const tasks = Array.isArray(dl?.tasks) ? dl.tasks : [];
    const hasActive = tasks.some((t) => ['queued', 'downloading', 'verifying'].includes(t.status));
    if (hasActive && !state.dlPollTimer && state.open) {
      let inFlight = false;
      const timer = state.dlPollTimer = setInterval(async () => {
        if (!state.open) { stopDownloadPolling(); return; }
        if (document.hidden || inFlight || state.loading || switchingDownloadSource) return;
        const epoch = bootstrapEpoch;
        inFlight = true;
        try {
          const prevActive = (state.bootstrap?.downloads?.tasks || []).filter(t => ['queued','downloading','verifying'].includes(t.status));
          const revision = downloadRevision;
          const res = await comfyApi('/api/collab/comfy/downloads');
          if (revision !== downloadRevision || !state.bootstrap || timer !== state.dlPollTimer || !state.open || epoch !== bootstrapEpoch) return;
          state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
          const stillActive = (res.tasks || []).some((t) => ['queued', 'downloading', 'verifying'].includes(t.status));
          if (prevActive.length && !stillActive) {
            stopDownloadPolling();
            const finished = prevActive.map(t => (res.tasks || []).find(next => next.id === t.id));
            const failed = finished.find(t => t?.status === 'failed');
            const success = finished.every(t => t?.status === 'completed');
            let rescanned = false;
            try {
              const refreshed = await comfyApi('/api/collab/comfy/bootstrap?refresh=1');
              if (!state.open || epoch !== bootstrapEpoch || revision !== downloadRevision) return;
              if (refreshed?.ok) {
                state.bootstrap = refreshed;
                rescanned = true;
                syncDownloadPolling();
                if (state.activeJob && refreshed.jobs?.length) {
                  const updatedJob = refreshed.jobs.find((j) => j.id === state.activeJob.id);
                  if (updatedJob) state.activeJob = updatedJob;
                }
              }
            } catch {}
            if (!state.open || epoch !== bootstrapEpoch || revision !== downloadRevision) return;
            updateHeaderPills();
            updateDownloadDockInPlace();
            if (failed) showToast('下载失败，请在下载列表点「继续」或切换下载源', 'error');
            else if (!success) showToast('下载已暂停或移除，可在下载列表查看', 'info');
            else if (!rescanned) showToast('文件已下载，扫描未完成，请点刷新', 'warn');
            else showToast('下载已完成，已重新检查模型文件', 'ok');
            const ae = document.activeElement;
            const isTyping = Boolean(ae && document.getElementById('workspace-comfy')?.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName));
            if (!isTyping) renderBody();
            return;
          }
          updateDownloadDockInPlace();
        } catch {} finally { inFlight = false; }
      }, 1300);
    } else if (!hasActive) {
      stopDownloadPolling();
    }
  }

  async function handleComfyRuntimeAction() {
    const bs = state.bootstrap;
    if (!bs || !bs.localExecution || state.runtimeBusy) return;
    const online = Boolean(bs.health?.online);
    const rt = bs.runtime || {};
    if (!online) {
      state.runtimeBusy = true;
      updateHeaderPills();
      try {
        showToast('正在后台启动本地 ComfyUI，首次加载约 20~60 秒…', 'info');
        await comfyApi('/api/collab/comfy/runtime/start', { method: 'POST', body: '{}', timeoutMs: 95000 });
        showToast('ComfyUI 已就绪并连接成功', 'ok');
        await loadBootstrap(true);
      } catch (err) {
        showToast(`启动 ComfyUI 失败：${err.message}`, 'error');
      } finally {
        state.runtimeBusy = false;
        updateHeaderPills();
      }
      return;
    }
    if (!rt.managedByUs) return;
    const requestStop = async (force) => {
      state.runtimeBusy = true;
      updateHeaderPills();
      try {
        await comfyApi('/api/collab/comfy/runtime/stop', {
          method: 'POST',
          body: JSON.stringify({ force: Boolean(force) }),
        });
        showToast('已安全停止托管 ComfyUI', 'ok');
        await loadBootstrap(true);
      } catch (err) {
        if (!force && err.data?.requiresForceConfirm) {
          showModal('确认强行停止 ComfyUI', `
            <p class="cs-muted" style="margin:0;line-height:1.6;">${esc(err.message)}</p>
            <div class="cs-modal-foot" style="padding:12px 0 0;border:0;">
              <button type="button" class="cs-btn" id="cs-fstop-cancel">保持运行</button>
              <button type="button" class="cs-btn danger" id="cs-fstop-ok">确认强行结束进程树</button>
            </div>
          `, (modal, close) => {
            $('#cs-fstop-cancel', modal).onclick = close;
            $('#cs-fstop-ok', modal).onclick = async () => { close(); await requestStop(true); };
          });
        } else {
          showToast(err.message, 'error');
        }
      } finally {
        state.runtimeBusy = false;
        updateHeaderPills();
      }
    };
    await requestStop(false);
  }

  function hasModelDirectory(bs) {
    return Boolean(bs?.config?.comfyDirConfigured || String(bs?.config?.comfyModelsDir || '').trim());
  }

  async function enqueueModelFiles(presetId, tier, slots, mirror) {
    const res = await comfyApi('/api/collab/comfy/downloads', {
      method: 'POST',
      body: JSON.stringify({ presetId, tier, slots, mirror }),
    });
    downloadRevision++;
    if (state.bootstrap) state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
    syncDownloadPolling();
    updateDownloadDockInPlace();
  }

  function approveCatalogAction(presetId, slots) {
    const item = state.bootstrap?.catalog?.items?.find(i => i.id === presetId);
    if (!item || item.kind !== 'image') return true;
    const notes = [...(item.preflight?.issues || [])];
    if (item.precisionWarning && item.localHardwareNote) notes.push(item.localHardwareNote);
    for (const a of item.assetChecks || []) {
      if (a.wideEncoder && slots.includes(a.downloadSlot)) {
        notes.push('将下载 ' + a.recommendedFilename + '（约 ' + a.approxGB + ' GB），使用 CPU 加载，建议至少 ' + a.minRamGB + ' GB 系统内存。');
      }
    }
    return !notes.length || window.confirm(notes.join('\n') + '\n仍要继续' + (slots.length ? '下载' : '创建工作流') + '吗？');
  }

  async function startCatalogDownloads(presetId, tier, slots = []) {
    if (!approveCatalogAction(presetId, slots)) return;
    try {
      await enqueueModelFiles(presetId, tier, slots);
      showToast('已加入下载队列，可在下载列表查看进度', 'ok');
    } catch (err) {
      showToast(`启动下载失败：${err.message}`, 'error');
    }
  }

  // Per-task choices and an automatic fallback can differ from the saved default.
  function currentDownloadMirror(bs) {
    const active = (bs?.downloads?.tasks || []).filter(t => ['queued', 'downloading'].includes(t.status));
    const sources = new Set(active.map(t => t.mirror).filter(Boolean));
    const current = sources.size === 1 ? [...sources][0] : bs?.config?.downloadMirror;
    return current === 'huggingface' ? 'huggingface' : 'hf-mirror';
  }

  function renderDownloadDockHtml() {
    const bs = state.bootstrap;
    if (!bs?.localExecution) return '';
    const dl = bs.downloads || {};
    const allPending = (dl.tasks || []).filter((t) => ['queued', 'downloading', 'verifying', 'failed', 'cancelled'].includes(t.status));
    const tasks = allPending.slice(0, 12);
    const hasInactive = allPending.some((t) => t.status === 'failed' || t.status === 'cancelled');
    const partCaches = Array.isArray(dl.partCaches) ? dl.partCaches : [];
    if (!tasks.length && !partCaches.length) return '';

    const activeTasks = allPending.filter((t) => ['queued', 'downloading', 'verifying'].includes(t.status));
    const runningTasks = activeTasks.filter((t) => t.status === 'downloading' || t.status === 'verifying');
    const totalSpeed = runningTasks.reduce((acc, t) => acc + (Number(t.speedBytesPerSec) || 0), 0);
    const sumLabel = runningTasks.length
      ? `并行下载 ${runningTasks.length}/${activeTasks.length}${totalSpeed ? ` · ${formatDlBytes(totalSpeed)}/s` : ''}`
      : (activeTasks.length
        ? `下载排队中 (${activeTasks.length})`
        : (allPending.length ? `未完成下载 (${allPending.length})` : `断点缓存 (${partCaches.length})`));

    if (state.dlDockCollapsed) {
      return `
        <div class="cs-dl-dock is-collapsed">
          <button type="button" class="cs-dl-dock-pill" id="cs-dl-dock-toggle" title="展开左下角模型下载队列">
            ${csIcon('download', 13)}
            <span class="cs-dl-dock-dot ${runningTasks.length ? 'is-live' : ''}"></span>
            <b>${esc(sumLabel)}</b>
            <span class="cs-dl-dock-chevron">展开 ▲</span>
          </button>
        </div>
      `;
    }

    const curMirror = currentDownloadMirror(bs);
    const nextMirror = curMirror === 'huggingface' ? 'hf-mirror' : 'huggingface';
    const switchMirrorLabel = nextMirror === 'huggingface' ? '切 HF 源' : '切国内镜像';

    return `
      <div class="cs-dl-dock">
        <div class="cs-dl-dock-head">
          <div class="cs-dl-dock-title">
            ${csIcon('download', 13)}
            <span class="cs-dl-dock-dot ${runningTasks.length ? 'is-live' : ''}"></span>
            <b>${esc(sumLabel)}</b>
          </div>
          <div class="cs-dl-dock-actions">
            <button type="button" class="cs-btn sm" id="cs-dl-switch-mirror-btn" data-mirror="${nextMirror}" ${switchingDownloadSource ? 'disabled' : ''} title="更改默认来源并重启其他来源的下载。若两边文件版本不同，会重新下载。">${switchMirrorLabel}</button>
            ${hasInactive ? `<button type="button" class="cs-btn sm" id="cs-dl-clear-inactive-btn" title="删除失败或已取消的下载记录并清理断点缓存">清失败</button>` : ''}
            ${partCaches.length ? `<button type="button" class="cs-btn sm" id="cs-dl-cleanup-btn" title="清理未完成的 .agentchat.part 临时文件">清缓存(${partCaches.length})</button>` : ''}
            <button type="button" class="cs-btn sm" id="cs-dl-dock-toggle" title="折叠下载悬浮窗为紧凑胶囊">收起 ▼</button>
          </div>
        </div>
        <div class="cs-dl-dock-list" id="cs-dl-dock-list">
          ${tasks.map((t) => {
            const isActive = ['queued', 'downloading', 'verifying'].includes(t.status);
            const segTag = Number(t.segments) > 1 ? ` · ${Number(t.segments)}线程` : '';
            const mirrorBadge = t.mirror === 'huggingface' ? ' · HF' : (t.mirror === 'hf-mirror' ? ' · 镜像' : '');
            const statusTxt = t.status === 'downloading'
              ? `${t.percent}% · ${formatDlBytes(t.bytesDownloaded)}/${formatDlBytes(t.totalBytes)}${t.speedBytesPerSec ? ` · ${formatDlBytes(t.speedBytesPerSec)}/s` : ''}${segTag}${mirrorBadge}`
              : (t.status === 'verifying'
                ? '正在校验模型头与 SHA-256…'
                : (t.status === 'queued'
                  ? '排队等待空位…'
                  : (t.error || (t.status === 'cancelled' ? '已暂停' : '下载失败'))));
            return `
              <div class="cs-dl-dock-row">
                <div class="cs-dl-dock-row-main">
                  <div class="cs-dl-dock-row-name">
                    <b title="${esc(t.filename)}">${esc(t.filename)}</b>
                    <small>${esc(t.targetSubdir)}</small>
                  </div>
                  <div class="cs-bar" style="margin:4px 0 3px;"><i style="width:${Number(t.percent || 0)}%"></i></div>
                  <div class="cs-dl-dock-row-meta" style="${t.status === 'failed' ? 'color:#f87171;' : ''}">${esc(statusTxt)}</div>
                </div>
                <div class="cs-dl-dock-row-btns">
                  ${isActive
                    ? `<button type="button" class="cs-btn sm danger" data-dl-cancel="${esc(t.id)}">暂停</button>`
                    : `<button type="button" class="cs-btn sm primary" data-dl-resume-preset="${esc(t.presetId)}" data-dl-resume-slot="${esc(t.slot)}" data-dl-resume-tier="${esc(t.tier || '')}">继续</button><button type="button" class="cs-btn sm danger" data-dl-delete="${esc(t.id)}" title="删除此下载记录并清理未完成缓存">删除</button>`}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function updateDownloadDockInPlace() {
    const host = document.getElementById('cs-dl-dock-host');
    if (!host) return;
    const prevList = document.getElementById('cs-dl-dock-list');
    const prevScrollTop = prevList ? prevList.scrollTop : 0;
    const html = renderDownloadDockHtml();
    if (!html) {
      if (host.innerHTML) host.innerHTML = '';
      return;
    }
    host.innerHTML = html;
    const newList = document.getElementById('cs-dl-dock-list');
    if (newList && prevScrollTop > 0) newList.scrollTop = prevScrollTop;
    bindDownloadsBarEvents(host);
  }

  function bindDownloadsBarEvents(dockHost) {
    if (!dockHost) return;
    $('#cs-dl-dock-toggle', dockHost)?.addEventListener('click', () => {
      state.dlDockCollapsed = !state.dlDockCollapsed;
      safeStorageSet('agent-chat-comfy-dl-dock-collapsed', state.dlDockCollapsed ? '1' : '0');
      updateDownloadDockInPlace();
    });
    $('#cs-dl-switch-mirror-btn', dockHost)?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      if (switchingDownloadSource) return;
      const nextMirror = btn.dataset.mirror;
      switchingDownloadSource = true;
      downloadRevision++;
      btn.disabled = true;
      btn.textContent = '切源中…';
      try {
        const running = (state.bootstrap?.downloads?.tasks || []).filter(t =>
          ['queued', 'downloading'].includes(t.status) && t.presetId && t.slot && t.mirror !== nextMirror);
        await comfyApi('/api/collab/comfy/config', {
          method: 'PUT',
          body: JSON.stringify({ downloadMirror: nextMirror }),
        });
        if (state.bootstrap?.config) state.bootstrap.config.downloadMirror = nextMirror;
        const grouped = new Map();
        let failed = 0, restarted = 0;
        for (const t of running) {
          try {
            const res = await comfyApi(`/api/collab/comfy/downloads/${encodeURIComponent(t.id)}/cancel`, { method: 'POST', body: '{}' });
            if (res.task && res.task.status !== 'cancelled') continue;
            const k = `${t.presetId}|${t.tier || ''}`;
            if (!grouped.has(k)) grouped.set(k, { presetId: t.presetId, tier: t.tier || undefined, slots: [] });
            grouped.get(k).slots.push(t.slot);
          } catch { failed++; }
        }
        for (const g of grouped.values()) {
          try {
            const dlRes = await comfyApi('/api/collab/comfy/downloads', {
              method: 'POST', body: JSON.stringify({ ...g, mirror: nextMirror }),
            });
            if (state.bootstrap) state.bootstrap.downloads = { tasks: dlRes.tasks || [], partCaches: dlRes.partCaches || [] };
            restarted += g.slots.length;
          } catch { failed += g.slots.length; }
        }
        if (failed) {
          const latest = await comfyApi('/api/collab/comfy/downloads').catch(() => null);
          if (latest?.tasks && state.bootstrap) state.bootstrap.downloads = latest;
          showToast(`已更新默认来源，${failed} 个任务未能切换，请检查列表并重试`, 'warn', 4500);
        } else {
          showToast(`已切换为「${nextMirror === 'huggingface' ? 'HuggingFace 官方源' : 'HF-Mirror 国内镜像'}」${restarted ? `，已重新排队 ${restarted} 个任务` : ''}`, 'ok', 3600);
        }
      } catch (err) {
        showToast('切换下载源失败：' + (err?.message || err), 'error', 4000);
      } finally {
        switchingDownloadSource = false;
        downloadRevision++;
        syncDownloadPolling();
        updateDownloadDockInPlace();
      }
    });
    $('#cs-dl-clear-inactive-btn', dockHost)?.addEventListener('click', async () => {
      try {
        const res = await comfyApi('/api/collab/comfy/downloads/clear-inactive', { method: 'POST', body: '{}' });
        if (state.bootstrap) state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
        showToast(`已清空 ${res.removedTasks || 0} 条失败/已取消记录`, 'ok');
        updateDownloadDockInPlace();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    $('#cs-dl-cleanup-btn', dockHost)?.addEventListener('click', async () => {
      try {
        const res = await comfyApi('/api/collab/comfy/downloads/cleanup', { method: 'POST', body: '{}' });
        if (state.bootstrap) state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
        showToast(`已清理 ${res.removed || 0} 个未完成分段缓存`, 'ok');
        updateDownloadDockInPlace();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    dockHost.querySelectorAll('[data-dl-cancel]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const res = await comfyApi(`/api/collab/comfy/downloads/${encodeURIComponent(btn.dataset.dlCancel)}/cancel`, { method: 'POST', body: '{}' });
          if (state.bootstrap) state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
          syncDownloadPolling();
          updateDownloadDockInPlace();
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    });
    dockHost.querySelectorAll('[data-dl-delete]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const res = await comfyApi(`/api/collab/comfy/downloads/${encodeURIComponent(btn.dataset.dlDelete)}`, { method: 'DELETE' });
          if (state.bootstrap) state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
          showToast('已删除下载记录并清理未完成缓存', 'ok');
          syncDownloadPolling();
          updateDownloadDockInPlace();
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    });
    dockHost.querySelectorAll('[data-dl-resume-preset]').forEach((btn) => {
      btn.onclick = () => {
        const effTier = btn.dataset.dlResumeTier || state.tierFilter || state.bootstrap?.hardware?.vramTier || 'mid_vram';
        startCatalogDownloads(btn.dataset.dlResumePreset, effTier, [btn.dataset.dlResumeSlot]);
      };
    });
  }

  async function executeWorkflowRunWithAutoStart(wf, {
    overrides = null,
    batchCount = state.batchCount,
    fastDraft = state.fastDraft,
    stableBestOf = state.stableBestOf,
    onBeforeSubmit = null,
    onQueued = null,
    onError = null,
  } = {}) {
    const useStable = Boolean(stableBestOf && wf?.kind === 'image');
    const cleanBatch = clampBatch(useStable ? Math.max(2, Number(batchCount) || 2) : batchCount);
    const useDraft = Boolean(fastDraft);
    const submitRun = async (confirmStartComfy) => {
      if (onBeforeSubmit) await onBeforeSubmit();
      const bodyPayload = {
        confirmStartComfy: Boolean(confirmStartComfy),
        batchCount: cleanBatch,
        fastDraft: useDraft,
        ...(useStable ? { stableBestOf: true } : {}),
        ...(wf?.kind === 'video' ? {
          videoSegments: Math.max(1, Math.min(20, Math.round(Number(overrides?.videoSegments ?? wf.params?.videoSegments ?? 1)) || 1)),
          ...(Array.isArray(overrides?.videoSegmentPrompts || wf.params?.videoSegmentPrompts)
            ? { videoSegmentPrompts: overrides?.videoSegmentPrompts || wf.params?.videoSegmentPrompts }
            : {}),
          ...(Array.isArray(overrides?.videoKeyframes) && overrides.videoKeyframes.length >= 2
            ? { videoKeyframes: overrides.videoKeyframes }
            : {}),
        } : {}),
        ...(overrides && typeof overrides === 'object' ? { overrides } : {}),
      };
      const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/run`, {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
      });
      await onQueued?.(res);
      const matchedChars = Array.isArray(res?.job?.matchedCharacters) ? res.job.matchedCharacters : [];
      const skippedChars = Array.isArray(res?.job?.skippedCharacters) ? res.job.skippedCharacters : [];
      const familyMismatch = Array.isArray(res?.job?.familyMismatch) ? res.job.familyMismatch : [];
      // 2026-12-22 评审 P1-3：showToast 共用同一个 DOM，后弹的会覆盖先弹的。
      // 底模不匹配是用户必须看到的信息，拥有最高优先级并独占显示（时长 8s）；角色卡提示合并进同一条。
      const famLabel = (f) => ({ anima: 'Anima', sdxl: 'SDXL', sd15: 'SD 1.5', flux: 'Flux', flux2: 'Flux.2', moss: 'Moss', wan: 'Wan', hunyuan: 'Hunyuan', ltx: 'LTX', qwen: 'Qwen-Image', sd3: 'SD3' }[f] || f);
      if (familyMismatch.length) {
        const skipped = familyMismatch.map((m) => `${m.label || m.name}（${famLabel(m.family)}）`).join('、');
        const charPart = matchedChars.length ? ` 已调用角色卡：${matchedChars.join('、')}。` : '';
        showToast(`⚠️ 已跳过底模不匹配的 LoRA：${skipped}。当前工作流是 ${famLabel(familyMismatch[0].workflowFamily)} 底模，请到「基底选择」新建对应底模的工作流再挂载。${charPart}`, 'warn', 8000);
      } else if (matchedChars.length) {
        showToast(`已调用角色卡：${matchedChars.join('、')}`, 'ok');
      } else if (skippedChars.length) {
        showToast(`未点名角色卡（已跳过：${skippedChars.join('、')}）`, 'info');
      }
    };

    try {
      await submitRun(false);
    } catch (err) {
      if (err?.data?.code === 'COMFY_OFFLINE_CONFIRM_START' || err?.data?.needsStartConfirm) {
        const cfg = state.bootstrap?.config || {};
        showModal('本地 ComfyUI 尚未启动', `
          <p class="cs-muted" style="margin:0;line-height:1.6;">当前本机 ComfyUI（<code>${esc(cfg.comfyUrl || 'http://127.0.0.1:8188')}</code>）未运行。是否由创作台在后台自动启动后继续本次出图？</p>
          <label class="cs-check" style="margin-top:10px;"><input type="checkbox" id="cs-auto-start-remember"> 记住我的选择，以后离线点击生成时自动拉起</label>
          <div class="cs-modal-foot" style="padding:12px 0 0;border:0;">
            <button type="button" class="cs-btn" id="cs-as-cancel">取消</button>
            <button type="button" class="cs-btn primary" id="cs-as-confirm">${csIcon('play', 13)}<span>立即启动并出图</span></button>
          </div>
        `, (modal, close) => {
          $('#cs-as-cancel', modal).onclick = () => { close(); onError?.(new Error('已取消启动')); };
          $('#cs-as-confirm', modal).onclick = async () => {
            const confirmBtn = $('#cs-as-confirm', modal);
            const remember = Boolean($('#cs-auto-start-remember', modal)?.checked);
            confirmBtn.disabled = true;
            try {
              if (remember) {
                const up = await comfyApi('/api/collab/comfy/config', {
                  method: 'PUT',
                  body: JSON.stringify({ autoStartComfy: true }),
                });
                if (state.bootstrap && up?.config) state.bootstrap.config = up.config;
              }
              close();
              await submitRun(true);
            } catch (subErr) {
              confirmBtn.disabled = false;
              showToast(subErr.message, 'error');
              onError?.(subErr);
            }
          };
        });
        return;
      }
      onError?.(err);
    }
  }

  const trainBase='/api/collab/comfy/train/jobs';
  const trainUi={id:'',timer:0,auto:new Set(),busy:false,previews:new Map(),drafts:new Map(),strengths:new Map()};
  const trainStages={images:'选图',captioning:'打标中',ready:'待训练',training:'训练中',done:'已完成',failed:'已停止'};
  function stopTrainingPoll(){clearInterval(trainUi.timer);trainUi.timer=0}
  function trainRequest(path,body,method='POST'){
    return comfyApi(trainBase+path,{method,timeoutMs:path.endsWith('/preview')?660000:60000,...(body?{body:JSON.stringify(body)}:{})});
  }
  function trainDialog(title,fields,confirm,submit){
    showModal(title,'<form class="cs-train-form">'+fields+'<p class="cs-train-error" role="alert"></p><button class="cs-btn primary">'+confirm+'</button></form>',(root,close)=>{
      const form=$('form',root);$('input,textarea',form)?.focus();
      form.onsubmit=async e=>{
        e.preventDefault();const btn=$('button',form);btn.disabled=true;
        try{await submit(Object.fromEntries(new FormData(form)));close()}
        catch(err){$('.cs-train-error',form).textContent=err.message;btn.disabled=false}
      };
    });
  }
  async function prepareTrainingImage(file,canvasImport){
    const maxBytes=24*1024*1024;
    if(!file.size)throw Error('文件为空，请重新选择');
    if(file.size>maxBytes)throw Error('图片超过 24 MB，请缩小后再导入');
    const base64=blob=>new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(',')[1]);
      reader.onerror=()=>reject(Error('读取失败，请检查文件权限'));
      reader.readAsDataURL(blob);
    });
    if(!canvasImport)return {dataBase64:await base64(file)};
    const head=new Uint8Array(await file.slice(0,12).arrayBuffer());
    const magic=String.fromCharCode(...head);
    if(!(magic.startsWith('\u0089PNG')||magic.startsWith('\u00ff\u00d8\u00ff')||
      (magic.startsWith('RIFF')&&magic.slice(8)==='WEBP')))throw Error('内容不是 PNG、JPEG 或 WebP，请重新导出');
    // Reject oversized PNG headers before allocating a decoded bitmap.
    if(head[0]===137&&file.size>=24){
      const dims=new DataView(await file.slice(16,24).arrayBuffer());
      if(dims.getUint32(0)*dims.getUint32(4)>36000000)throw Error('图片超过 3600 万像素，请缩小后再导入');
    }
    let bitmap;
    try{bitmap=await createImageBitmap(file,{imageOrientation:'from-image'})}
    catch{throw Error('图片解码失败，请用看图软件打开后重新导出 PNG 或 JPEG')}
    const canvas=document.createElement('canvas');
    const encode=type=>new Promise((resolve,reject)=>canvas.toBlob(
      blob=>blob&&blob.type===type?resolve(blob):reject(Error('图片转换失败，请缩小尺寸后再试')),type,.8));
    try{
      const {width:w,height:h}=bitmap;
      if(Math.max(w,h)<768)throw Error('图片长边不足 768 像素，请选用更大的原图');
      if(w*h>36000000)throw Error('图片超过 3600 万像素，请缩小后再导入');
      const draw=(width,height)=>{
        canvas.width=width;canvas.height=height;
        const ctx=canvas.getContext('2d',{alpha:false});
        if(!ctx)throw Error('无法创建画布，请缩小尺寸后重试');
        ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);
        ctx.imageSmoothingQuality='high';
        ctx.drawImage(bitmap,0,0,width,height);
      };
      draw(w,h);
      const png=await encode('image/png');
      if(png.size>maxBytes)throw Error('转换为训练 PNG 后超过 24 MB，请缩小分辨率后再导入');
      const ratio=200/Math.max(w,h);
      draw(Math.max(1,Math.round(w*ratio)),Math.max(1,Math.round(h*ratio)));
      return {canvasPng:true,dataBase64:await base64(png),thumb:await base64(await encode('image/jpeg'))};
    }finally{bitmap.close();canvas.width=canvas.height=0;}
  }
  async function renderTrainView(body){
    stopTrainingPoll();
    const root=document.createElement('div');root.className='cs-train-layout';body.replaceChildren(root);
    const live=()=>root.isConnected&&state.open&&state.viewTab==='train';
    const redraw=()=>{if(live())renderTrainView(body)};
    const error=e=>{if(live())showToast(e.message||String(e),'error')};
    const guarded=fn=>async e=>{try{await fn(e)}catch(err){error(err)}};
    const kind=j=>j.kind==='style'?'画风':'角色';
    const status=j=>trainStages[j.stage]+(j.stage==='training'?' '+j.train.step+'/'+j.train.totalSteps:j.stage==='captioning'?' '+j.caption.done+'/'+j.images.length:'');
    try{
      const {jobs,environment}=await comfyApi(trainBase);if(!live())return;
      const j=jobs.find(x=>x.id===trainUi.id)||jobs[0];trainUi.id=j?.id||'';
      root.innerHTML=`<aside><button class="cs-btn primary" data-new>＋ 新建训练</button>
        ${jobs.map(x=>`<button class="cs-train-item" data-id="${x.id}" aria-pressed="${x===j}"><b>${esc(x.name)}</b><small>${kind(x)} · ${status(x)}</small></button>`).join('')}</aside>
        <main><h2>${esc(j?.name||'创建你的第一个 LoRA')}</h2><p>仅在本机运行。请只使用你有权训练的图片。</p></main>`;
      $('[data-new]',root).onclick=()=>trainDialog('新建训练',`<label>名称<input name="name" required maxlength="48" pattern="[A-Za-z0-9][A-Za-z0-9\\-]*" placeholder="例如 mint-robot"></label>
        <label>类型<select name="kind"><option value="style">画风 LoRA</option><option value="character">角色 LoRA</option></select></label>
        <label>触发词<input name="trigger" maxlength="60" placeholder="默认使用名称"></label>`,'创建任务',async data=>{
          data.trigger=data.trigger.trim()||data.name;trainUi.id=(await trainRequest('',data)).job.id;redraw()
        });
      root.querySelectorAll('[data-id]').forEach(b=>b.onclick=()=>{trainUi.id=b.dataset.id;redraw()});
      if(!j)return;
      const main=$('main',root),path='/'+j.id,n=j.images.length,t=j.train;
      const running=['training','captioning'].includes(j.stage),locked=running||j.stage==='done'||t.checkpoints.length>0;
      const disabled=locked?'disabled':'',active=j.stage==='done'?4:j.stage==='training'||j.stage==='ready'?2:n?1:0;
      main.insertAdjacentHTML('beforeend',`<div class="cs-train-steps">${['选图','打标','训练','预览与安装'].map((s,i)=>`<button type="button" data-stage="${i}" class="${i<=active?'on':''}">${i<active?'✓':i+1} ${s}</button>`).join('')}</div>
        <p class="cs-train-error" role="alert">${esc(j.error)}</p>
        <section><h3>选图 · 已选 ${n} 张</h3>
        <div data-drop class="cs-train-drop" ${locked?'hidden':''}>拖入图片，或 <button class="cs-btn" data-files>选择图片</button> <button class="cs-btn" data-folder>选择文件夹</button>
        <input type="file" multiple accept="image/jpeg,image/png,image/webp" hidden><input type="file" webkitdirectory multiple hidden>
        <small>PNG、JPEG、WebP · 长边至少 768 像素 · 最多 3600 万像素 · 每张最多 24 MB</small></div>
        ${environment&&(!environment.caption||!environment.train)?'<details><summary>可导入图片，'+(!environment.python?'训练环境未配置':!environment.caption&&!environment.train?'缺少打标和训练脚本':!environment.caption?'缺少自动打标脚本':'缺少训练脚本')+'</summary>可先整理图片、手动标注。请安装训练组件，或将 AGENTCHAT_PYTHON 指向训练环境的 Python，AGENTCHAT_TRAIN_DIR 指向包含 caption-studio.py 和 train-studio.py 的目录，然后重启客户端。</details>':''}
        <p data-upload>${n<10?'少于 10 张，建议补充不同场景的图片。':n>60?'建议挑最有代表性的 30～50 张。':''}</p>
        <div class="cs-train-grid">${j.images.map(i=>`<div><button data-img="${i.file}" title="查看或编辑标注"><img alt="${i.file}" loading="lazy"><small>${i.captioned?'✓ ':''}${i.w} × ${i.h}</small></button>${locked?'':`<button data-del="${i.file}" aria-label="删除 ${i.file}">×</button>`}</div>`).join('')}</div></section>
        <section><h3>自动打标 · ${kind(j)}</h3><label>触发词 <input data-trigger maxlength="60" value="${esc(j.trigger)}" ${disabled}></label>
        <button class="cs-btn" data-caption ${n?disabled:'disabled'}>${j.caption.done===n&&n?'更新触发词':'开始打标'}</button>
        <p>点击缩略图可检查标注。${j.kind==='character'?'请确认发色、瞳色、发型及标志性服装等固定特征。':'标注描述内容、光照和场景，避免加入画风词。'}</p>
        <div data-capprog></div></section>
        <section><h3>训练 · ${kind(j)} LoRA</h3>
        <p>1024 × 1024　·　Rank ${j.kind==='style'?16:32}　·　${t.totalEpochs} 轮　·　${t.totalSteps||0} 步　·　约 ${Math.ceil((t.totalSteps||0)*26/576)} 分钟</p>
        <p>打标与训练期间可能暂停本机聊天模型和出图，离开页面后任务会继续。</p>
        <button class="cs-btn primary" data-start ${j.stage==='ready'?'':'disabled'}>开始训练</button>
        ${running?'<button class="cs-btn danger" data-cancel>取消任务</button>':''}<div data-progress></div></section>
        <section><h3>预览与安装</h3>
        <p>使用当前生图工作流和固定种子 42 对比各轮结果。训练完成后自动逐张生成。</p>
        <label>预览提示词 <input data-prompt value="${esc(trainUi.drafts.get(j.id)||'outdoors, garden, soft sunlight, full view')}"></label>
        <div class="cs-train-previews">${t.checkpoints.map(c=>{const curStr=trainUi.strengths.get(j.id+'/'+c.epoch)??c.strength??.75;return `<article data-epoch="${c.epoch}"><b>第 ${c.epoch} 轮</b><div class="cs-train-preview-box" style="position:relative;min-height:180px;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,0.03);border-radius:8px;overflow:hidden"><span class="cs-train-preview-empty" style="color:var(--text-muted,#888);font-size:12px"${c.preview?' hidden':''}>等待预览</span><img alt="第 ${c.epoch} 轮预览" title="点击放大查看"${c.preview?'':' hidden'} style="cursor:zoom-in"></div><label>权重 <output>${curStr}</output>
        <input type="range" min=".5" max="1" step=".05" value="${curStr}"></label><button class="cs-btn" data-preview>重新出图</button><button class="cs-btn primary" data-install ${c.installed?'disabled':''}>${c.installed?'已安装':'安装这一版'}</button><small></small></article>`;}).join('')}</div></section>`);
      const sections=[...main.querySelectorAll(':scope > section')];
      const steps=[...main.querySelectorAll('[data-stage]')];
      const selectStep=index=>{
        steps.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
        sections.forEach((el,i)=>el.hidden=i!==index);
      };
      const autoStep=running || locked || j.stage==='ready' ? Math.min(active,3) : 0;
      steps.forEach((b,i)=>b.onclick=()=>selectStep(i));
      selectStep(autoStep);
      const cancel = $('[data-cancel]',main);
      if(cancel) $('.cs-train-steps',main).after(cancel);
      const progress=x=>{
        x.images.forEach((img,k)=>{const tag=main.querySelectorAll('[data-img] small')[k];if(tag&&img.captioned&&!tag.textContent.startsWith('✓'))tag.textContent='✓ '+tag.textContent});
        const a=x.caption,b=x.train;
        $('[data-capprog]',main).innerHTML=`<progress max="${a.total||1}" value="${a.done}"></progress> ${a.done}/${a.total} ${esc(a.current)}`;
        $('[data-progress]',main).innerHTML=`<progress max="${b.totalSteps||1}" value="${b.step}"></progress> ${b.step}/${b.totalSteps||0} 步 · 第 ${b.epoch||0}/${b.totalEpochs} 轮 · loss ${b.loss??'—'} · ${Math.floor((b.elapsedSec||0)/60)} 分 ${(b.elapsedSec||0)%60} 秒`;
        $('[aria-pressed=true] small',root).textContent=kind(x)+' · '+status(x);
      };
      progress(j);
      const imgData=file=>comfyApi(trainBase+path+'/images/'+file);
      const thumbs=[...main.querySelectorAll('[data-img]')];
      const observer=new IntersectionObserver(entries=>entries.forEach(({target,isIntersecting})=>{
        if(!isIntersecting)return;observer.unobserve(target);
        imgData(target.dataset.img).then(r=>{$('img',target).src='data:image/jpeg;base64,'+r.thumb}).catch(error);
      }),{root:body,rootMargin:'160px'});
      trainUi.observer?.disconnect();trainUi.observer=observer;
      thumbs.forEach(btn=>{
        observer.observe(btn);
        btn.onclick=guarded(async()=>{
          const file=btn.dataset.img,{text,thumb}=await imgData(file);
          trainDialog('图片标注 · '+file,`<img width="160" src="data:image/jpeg;base64,${thumb}"><textarea rows="6" name="text" ${locked?'readonly':'required'}>${esc(text)}</textarea>`,locked?'关闭':'保存标注',async data=>{
            if(!locked){await trainRequest(path+'/images/'+file,data,'PATCH');redraw()}
          });
        });
      });
      main.querySelectorAll('[data-del]').forEach(btn=>btn.onclick=guarded(async()=>{await trainRequest(path+'/images/'+btn.dataset.del,null,'DELETE');redraw()}));
      const upload=guarded(async files=>{
        if(locked||trainUi.busy)return;
        const list=[...files].filter(f=>/\.(jpe?g|png|webp)$/i.test(f.name));
        if(!list.length)throw Error('请选择 PNG、JPEG 或 WebP 图片');
        trainUi.busy=true;const rejected=[];
        try{
          for(const [index,f] of list.entries()){
            $('[data-upload]',main).textContent='正在导入 '+(index+1)+' / '+list.length;
            try{
              const image=await prepareTrainingImage(f,environment?.canvasImport);
              await trainRequest(path+'/images',{files:[image]});
            }catch(e){rejected.push(f.name+' · '+e.message)}
          }
        }finally{trainUi.busy=false;redraw()}
        if(rejected.length)showModal('有 '+rejected.length+' 张图片未导入','<p>'+rejected.map(esc).join('<br>')+'</p>',()=>{});
      });
      const drop=$('[data-drop]',main),inputs=drop.querySelectorAll('input');
      ['files','folder'].forEach((key,i)=>{$('[data-'+key+']',main).onclick=()=>inputs[i].click();inputs[i].onchange=()=>{const files=[...inputs[i].files];inputs[i].value='';return upload(files)}});
      drop.ondragover=e=>{e.preventDefault();drop.classList.add('over')};drop.ondragleave=()=>drop.classList.remove('over');
      drop.ondrop=e=>{e.preventDefault();drop.classList.remove('over');upload(e.dataTransfer.files)};
      for(const [key,action] of [['caption','caption'],['start','train'],['cancel','cancel']]){
        const el=$('[data-'+key+']',main);if(!el)continue;
        el.onclick=guarded(async()=>{
          if(trainUi.busy)throw Error('请等待图片导入完成');
          if(key==='start'&&$('[data-trigger]',main).value!==j.trigger)throw Error('请先更新触发词');
          el.disabled=true;try{await trainRequest(path+'/'+action,{trigger:$('[data-trigger]',main).value.trim()});redraw()}finally{el.disabled=false}
        });
      }
      if(running){
        let fetching=false;
        trainUi.timer=setInterval(async()=>{
          if(!live()||document.hidden)return;
          if(fetching)return;fetching=true;
          try{const {job}=await comfyApi(trainBase+path);if(!live())return;if(job.stage!==j.stage||job.train.checkpoints.length!==t.checkpoints.length)redraw();else progress(job)}
          catch(e){error(e)}finally{fetching=false}
        },3000);
      }
      const prompt=$('[data-prompt]',main);prompt.oninput=()=>trainUi.drafts.set(j.id,prompt.value);
      const openTrainLightbox=(src,title)=>{
        const ov=document.createElement('div');
        ov.style.cssText='position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.88);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;cursor:zoom-out;gap:10px';
        const img=document.createElement('img');
        img.src=src;
        img.style.cssText='max-width:94vw;max-height:88vh;object-fit:contain;border-radius:8px;box-shadow:0 12px 48px rgba(0,0,0,0.7);cursor:zoom-in;transition:transform .15s ease';
        let zoomed=false;
        img.onclick=e=>{
          e.stopPropagation();
          zoomed=!zoomed;
          img.style.maxWidth=zoomed?'none':'94vw';
          img.style.maxHeight=zoomed?'none':'88vh';
          img.style.cursor=zoomed?'zoom-out':'zoom-in';
          ov.style.overflow=zoomed?'auto':'hidden';
          ov.style.alignItems=zoomed?'flex-start':'center';
          ov.style.justifyContent=zoomed?'flex-start':'center';
        };
        const cap=document.createElement('div');
        cap.textContent=`${title} · 点击图片切换原图 1:1 放大 · 点击空白处或按 Esc 关闭`;
        cap.style.cssText='color:rgba(255,255,255,0.78);font-size:12px;user-select:none';
        ov.append(img,cap);
        const close=()=>{ov.remove();window.removeEventListener('keydown',onKey)};
        const onKey=e=>{if(e.key==='Escape')close()};
        ov.onclick=close;
        window.addEventListener('keydown',onKey);
        document.body.appendChild(ov);
      };
      const showImage=async(c,card)=>{
        const img=$('img',card);
        const src='data:image/png;base64,'+(await comfyApi(trainBase+path+'/preview/'+c.epoch)).data;
        img.src=src;
        img.hidden=false;
        const empty=$('.cs-train-preview-empty',card);
        if(empty)empty.hidden=true;
        img.onclick=()=>openTrainLightbox(src,`第 ${c.epoch} 轮`);
      };
      const auto=[];
      for(const c of t.checkpoints){
        const card=$('[data-epoch="'+c.epoch+'"]',main),range=$('input',card),label=$('small',card);
        range.oninput=()=>{trainUi.strengths.set(j.id+'/'+c.epoch,+range.value);$('output',card).textContent=range.value};
        if(c.preview)showImage(c,card).catch(error);
        if(running){$('[data-preview]',card).disabled=true;$('[data-install]',card).disabled=true;label.textContent='训练结束后可预览和安装'}
        const make=async()=>{
          if(!live()||running)return;
          const key=j.id+'/'+c.epoch;
          if(trainUi.previews.has(key))return trainUi.previews.get(key);
          const wf=currentWorkflow();if(!wf||wf.loaderFamily!=='anima'){label.textContent='请先选择 Anima 生图工作流';return}
          label.textContent='正在出图…';
          const chosenStrength=+range.value;
          trainUi.strengths.set(key,chosenStrength);
          const work=trainRequest(path+'/preview',{epoch:c.epoch,strength:chosenStrength,seed:42,workflowId:wf.id,prompt:prompt.value})
            .then(()=>{c.strength=chosenStrength;return showImage(c,card);}).then(()=>label.textContent='已生成').catch(e=>label.textContent=e.message).finally(()=>trainUi.previews.delete(key));
          trainUi.previews.set(key,work);return work;
        };
        $('[data-preview]',card).onclick=make;
        $('[data-install]',card).onclick=()=>trainDialog('安装第 '+c.epoch+' 轮',`<label>中文别名<input name="aliases" required></label>${j.kind==='character'?'<label>固定形象标签<textarea name="look" required placeholder="例如 blue hair, green eyes"></textarea></label>':''}`,'安装到 LoRA 库',async data=>{
          await trainRequest(path+'/install',{...data,epoch:c.epoch,strength:+range.value});
          state.lorasCache=(await comfyApi('/api/collab/comfy/loras?limit=300')).items;
          showToast('已加入 LoRA 库','ok');redraw();
        });
        if(!c.preview&&!running&&!c.installed&&!jobs.some(x=>['training','captioning'].includes(x.stage)))auto.push(make);
      }
      if(auto.length&&!trainUi.auto.has(j.id)){
        trainUi.auto.add(j.id);
        try{for(const fn of auto){if(!live())break;await fn()}}finally{trainUi.auto.delete(j.id)}
      }
    }catch(e){if(live())root.textContent='读取训练任务失败 · '+e.message}
  }

  const readingState=new Map();
  function rememberReading(root,scope){
    for(const el of root.querySelectorAll('details[data-read]')){
      const key=scope+'/'+el.dataset.read;
      const remembered=window.AgentChatUX?.read('studio.fold.'+key);
      if(remembered)el.open=remembered==='open';
      else if(readingState.has(key))el.open=true;
      el.ontoggle=()=>{
        if(!el.isConnected)return;
        window.AgentChatUX?.write('studio.fold.'+key,el.open?'open':'closed');
        if(el.open)readingState.set(key,true);else readingState.delete(key);
        if(readingState.size>150)readingState.delete(readingState.keys().next().value);
      };
    }
  }
  function computeReviewJobsSig(jobs) {
    return (Array.isArray(jobs) ? jobs : [])
      .slice(0, 60)
      .map((j) => `${j?.id || ''}:${j?.status || ''}:${j?.review?.status || ''}:${j?.outputs?.length || 0}`)
      .join('|');
  }
  function hasPendingReviewOrActiveJob(jobs) {
    return (Array.isArray(jobs) ? jobs : []).some((j) => {
      const st = String(j?.status || '');
      const rv = String(j?.review?.status || '');
      if (['queued', 'running', 'waiting_comfy'].includes(st)) return true;
      if (rv === 'running') return true;
      if (rv === 'waiting_output' && !['failed', 'cancelled', 'error', 'completed'].includes(st)) return true;
      return false;
    });
  }
  function renderBody() {
    // 看图进度轮询：仅在有真实进行中任务时每 4 秒静默拉取，且仅在数据确实变化时才重绘，避免无变化时每 4 秒整页闪烁
    try {
      const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
      const pending = state.open && hasPendingReviewOrActiveJob(jobs);
      if (pending && !state._reviewPollTimer) {
        state._reviewPollLastSig = computeReviewJobsSig(jobs);
        state._reviewPollTimer = setInterval(async () => {
          if (!state.open) {
            clearInterval(state._reviewPollTimer);
            state._reviewPollTimer = 0;
            return;
          }
          if (document.hidden || state._reviewPollBusy) return;
          const epoch = bootstrapEpoch;
          state._reviewPollBusy = true;
          try {
            const res = await comfyApi('/api/collab/comfy/jobs');
            if (epoch !== bootstrapEpoch || !state.open) return;
            if (Array.isArray(res?.jobs)) state.bootstrap.jobs = res.jobs;
          } catch { return; }
          finally { state._reviewPollBusy = false; }
          const js = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
          const still = hasPendingReviewOrActiveJob(js);
          if (!still && state._reviewPollTimer) { clearInterval(state._reviewPollTimer); state._reviewPollTimer = 0; }
          const nextSig = computeReviewJobsSig(js);
          const changed = nextSig !== state._reviewPollLastSig;
          state._reviewPollLastSig = nextSig;
          if (changed) refreshLiveView();
        }, 4000);
      } else if (!pending && state._reviewPollTimer) {
        clearInterval(state._reviewPollTimer);
        state._reviewPollTimer = 0;
      }
    } catch {}
    stopTrainingPoll();trainUi.observer?.disconnect();
    updateHeaderPills();
    const bodyEl = $('#cs-body');
    if (!bodyEl || !state.bootstrap) return;
    const cfgForOnboard = state.bootstrap.config || {};
    const alreadyConfigured = Boolean(
      cfgForOnboard.workspaceConfirmed
      || String(cfgForOnboard.workspaceDir || '').trim()
      || String(cfgForOnboard.comfyDir || '').trim()
      || state.bootstrap.health?.online
      || (Array.isArray(state.bootstrap.workflows) && state.bootstrap.workflows.length > 0),
    );
    const needOnboarding = Boolean(
      state.bootstrap.localExecution
      && !alreadyConfigured
      && !state.dismissedOnboarding,
    );
    if (needOnboarding) {
      bodyEl.classList.remove('is-workbench');
      renderOnboardingView(bodyEl);
      return;
    }
    const activeEl = document.activeElement;
    const focusSnap = (activeEl && bodyEl.contains(activeEl) && activeEl.id && /^(INPUT|TEXTAREA|SELECT)$/.test(activeEl.tagName))
      ? { id: activeEl.id, start: activeEl.selectionStart, end: activeEl.selectionEnd }
      : null;

    const nextViewKey = `${state.studioMode}:${state.viewTab}:${state.rightTab}:${state.selectedWorkflowId || ''}:${state.directorSubMode || ''}`;
    const preserveScroll = state._lastRenderViewKey === nextViewKey;
    const scrollSelectors = [
      '.cs-wb-left .cs-pane-body',
      '.cs-wb-center .cs-pane-body',
      '.cs-wb-right .cs-pane-body',
      '.cs-ldir-plan-list',
      '.cs-right-gallery',
      '.cs-comic-main',
      '.cs-comic-side',
    ];
    const savedScrolls = [];
    if (preserveScroll) {
      savedScrolls.push({ sel: null, top: bodyEl.scrollTop, left: bodyEl.scrollLeft });
      for (const sel of scrollSelectors) {
        const el = bodyEl.querySelector(sel);
        if (el && (el.scrollTop > 0 || el.scrollLeft > 0)) {
          savedScrolls.push({ sel, top: el.scrollTop, left: el.scrollLeft });
        }
      }
    }
    state._lastRenderViewKey = nextViewKey;galleryObserver?.disconnect();
    graphObserver?.disconnect(); graphObserver = null;

    const isComicMode = state.studioMode === 'comic';
    bodyEl.classList.toggle('is-workbench', !isComicMode && state.viewTab === 'workbench');
    bodyEl.classList.toggle('is-comic', isComicMode);
    if (isComicMode) renderComicView(bodyEl);
    else if (state.viewTab === 'catalog') renderCatalogView(bodyEl);
    else if(state.viewTab==='train'&&state.bootstrap.localExecution&&state.studioMode!=='video'){
      if (!bodyEl.querySelector('.cs-train')) renderTrainView(bodyEl);
    }
    else if (state.viewTab === 'loras') renderLoraLibraryView(bodyEl);
    else renderWorkbenchView(bodyEl);
    rememberReading(bodyEl,"wb/"+state.selectedWorkflowId);
    updateDownloadDockInPlace();

    if (focusSnap) {
      const restored = document.getElementById(focusSnap.id);
      if (restored && typeof restored.focus === 'function') {
        restored.focus({ preventScroll: true });
        if (typeof focusSnap.start === 'number' && typeof restored.setSelectionRange === 'function') {
          try { restored.setSelectionRange(focusSnap.start, focusSnap.end ?? focusSnap.start); } catch {}
        }
      }
    }

    if (savedScrolls.length) {
      for (const item of savedScrolls) {
        const target = item.sel ? bodyEl.querySelector(item.sel) : bodyEl;
        if (!target) continue;
        if (item.top > 0) target.scrollTop = item.top;
        if (item.left > 0) target.scrollLeft = item.left;
      }
    }
  }

  function buildWorkspacePickerHtml({
    includeComfyDir = false,
    submitCreateLabel = '新建工作区并进入',
    submitExistingLabel = '使用此文件夹并进入',
  } = {}) {
    const drives = state.drivesCache || [];
    const selectedDrive = resolveSelectedDriveObj();
    const folderName = state.onboardFolderName || 'AgentChat-ComfyWorkspace';
    const previewPath = formatDrivePreviewPath(selectedDrive, folderName);
    const hasNativePicker = typeof window.AgentChatDesktop?.chooseCollabWorkspace === 'function';
    const comfyDirVal = state.bootstrap?.config?.comfyDir || '';
    const existingVal = state.onboardExistingDir || state.bootstrap?.config?.workspaceDir || '';

    return `
      <div class="cs-onboard-grid">
        <div class="cs-onboard-card">
          <div class="cs-onboard-card-h">
            <span class="cs-onboard-ico">${csIcon('folderPlus', 16)}</span>
            <div>
              <h4>选一个磁盘一键新建</h4>
              <p class="cs-muted">自动建好 <code>workflows</code>、<code>outputs</code>、<code>assets</code>，适合从 0 开始</p>
            </div>
          </div>
          <div class="cs-drive-grid" id="cs-wp-drives">
            ${drives.length ? drives.map((d) => {
              const isSelected = selectedDrive && d.letter === selectedDrive.letter && d.root === selectedDrive.root;
              const usedPct = d.totalGB > 0 ? Math.max(4, Math.min(98, Math.round(((d.totalGB - d.freeGB) / d.totalGB) * 100))) : 0;
              return `
                <button type="button" class="cs-drive-card ${isSelected ? 'active' : ''}" data-wp-drive="${esc(d.letter === 'HOME' ? d.root : d.letter)}">
                  <div class="cs-drive-top">
                    <span class="cs-drive-name">${csIcon('hardDrive', 14)}<b>${esc(d.letter === 'HOME' ? '用户目录' : `${d.letter}:\\`)}</b></span>
                    ${d.recommended ? '<span class="cs-tag is-badge">推荐</span>' : (d.isSystemDrive ? '<span class="cs-tag">系统盘</span>' : '')}
                  </div>
                  <div class="cs-drive-meta">剩余 <b>${esc(d.freeGB)} GB</b> / ${esc(d.totalGB)} GB</div>
                  <div class="cs-drive-bar"><i style="width:${usedPct}%"></i></div>
                </button>
              `;
            }).join('') : '<div class="cs-empty-box" style="padding:12px;">未读取到本机磁盘列表，可在右侧直接填写或选择文件夹</div>'}
          </div>
          <div class="cs-field">
            <label for="cs-wp-folder">新文件夹名称</label>
            <input id="cs-wp-folder" type="text" value="${esc(folderName)}" placeholder="AgentChat-ComfyWorkspace">
          </div>
          <div class="cs-muted" id="cs-wp-preview">将创建：<code id="cs-wp-preview-code">${esc(previewPath)}</code></div>
          <button type="button" class="cs-btn primary" id="cs-wp-create-btn" ${drives.length ? '' : 'disabled'}>${csIcon('folderPlus', 14)}<span>${esc(submitCreateLabel)}</span></button>
        </div>

        <div class="cs-onboard-card">
          <div class="cs-onboard-card-h">
            <span class="cs-onboard-ico is-subtle">${csIcon('folder', 16)}</span>
            <div>
              <h4>选择电脑里已有的文件夹</h4>
              <p class="cs-muted">如果你已经有素材库或项目目录，可直接绑定为创作工作区</p>
            </div>
          </div>
          <div class="cs-field">
            <label for="cs-wp-existing">工作区文件夹路径</label>
            <div class="cs-input-row">
              <input id="cs-wp-existing" type="text" value="${esc(existingVal)}" placeholder="例如 D:\\MyComfyProjects">
              ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-wp-pick-existing">${csIcon('folder', 13)}<span>选择文件夹</span></button>` : ''}
            </div>
          </div>
          <div class="cs-muted" style="line-height:1.55;">工作流保存、生成历史汇总与「交给协作室 AI 调整」的专属协作室都会自动使用该目录；之后随时可点顶部工作区按钮切换。</div>
          <div style="margin-top:auto;">
            <button type="button" class="cs-btn" style="width:100%;" id="cs-wp-existing-btn">${csIcon('arrowRight', 14)}<span>${esc(submitExistingLabel)}</span></button>
          </div>
        </div>
      </div>
      ${includeComfyDir ? `
        <div class="cs-onboard-opt">
          <div class="cs-field" style="flex:1;min-width:220px;">
            <label for="cs-wp-comfy">ComfyUI 本地安装目录（选填，用于扫描本机底模与 LoRA）</label>
            <div class="cs-input-row">
              <input id="cs-wp-comfy" type="text" value="${esc(comfyDirVal)}" placeholder="例如 D:\\deepseek\\comfyui（还没安装可先留空）">
              ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-wp-pick-comfy">${csIcon('folder', 13)}<span>浏览</span></button>` : ''}
            </div>
          </div>
        </div>
      ` : ''}
    `;
  }

  function bindWorkspacePickerEvents(container, { includeComfyDir = false, onSuccess } = {}) {
    const drivesEl = $('#cs-wp-drives', container);
    const folderInput = $('#cs-wp-folder', container);
    const previewCode = $('#cs-wp-preview-code', container);
    const existingInput = $('#cs-wp-existing', container);
    const comfyInput = includeComfyDir ? $('#cs-wp-comfy', container) : null;

    const refreshPreview = () => {
      const sel = resolveSelectedDriveObj();
      if (folderInput) state.onboardFolderName = folderInput.value;
      if (previewCode) previewCode.textContent = formatDrivePreviewPath(sel, folderInput?.value);
    };

    drivesEl?.querySelectorAll('[data-wp-drive]').forEach((btn) => {
      btn.onclick = () => {
        state.onboardDrive = btn.dataset.wpDrive;
        drivesEl.querySelectorAll('[data-wp-drive]').forEach((b) => b.classList.toggle('active', b === btn));
        refreshPreview();
      };
    });
    folderInput?.addEventListener('input', refreshPreview);

    $('#cs-wp-pick-existing', container)?.addEventListener('click', () => pickFolderInto(existingInput));
    $('#cs-wp-pick-comfy', container)?.addEventListener('click', () => pickFolderInto(comfyInput));

    const submitInit = async (payload, btnEl) => {
      if (btnEl) btnEl.disabled = true;
      try {
        if (comfyInput) payload.comfyDir = comfyInput.value.trim();
        const res = await comfyApi('/api/collab/comfy/workspace/init', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.dismissedOnboarding = false;
        state.onboardExistingDir = res.workspaceDir || '';
        if (state.bootstrap) state.bootstrap.config = res.config;
        showToast(`工作区已就绪：${res.workspaceDir}`, 'ok');
        if (onSuccess) await onSuccess(res);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (btnEl?.isConnected) btnEl.disabled = false;
      }
    };

    $('#cs-wp-create-btn', container)?.addEventListener('click', (e) => {
      const sel = resolveSelectedDriveObj();
      if (!sel) {
        showToast('请先选择一个磁盘分区', 'warn');
        return;
      }
      submitInit({
        mode: 'create_on_drive',
        drive: sel.letter === 'HOME' ? sel.root : sel.letter,
        folderName: folderInput?.value?.trim() || 'AgentChat-ComfyWorkspace',
      }, e.currentTarget);
    });

    $('#cs-wp-existing-btn', container)?.addEventListener('click', (e) => {
      const dir = existingInput?.value?.trim() || '';
      if (!dir) {
        showToast('请先选择或填写一个已有文件夹路径', 'warn');
        return;
      }
      submitInit({
        mode: 'existing',
        workspaceDir: dir,
      }, e.currentTarget);
    });
  }

  function renderOnboardingView(root) {
    root.innerHTML = `
      <div class="cs-onboard-wrap">
        <div class="cs-onboard-head">
          <span class="cs-title-ico" style="width:40px;height:40px;border-radius:12px;">${csIcon('palette', 20)}</span>
          <div>
            <h3>先选一个保存作品的文件夹</h3>
            <p class="cs-muted" style="margin:4px 0 0;">如果你是从 0 开始，选一块剩余空间充足的盘一键建好文件夹即可；已有文件夹也能直接绑定。</p>
          </div>
        </div>
        ${buildWorkspacePickerHtml({
          includeComfyDir: true,
          submitCreateLabel: '新建工作区并进入',
          submitExistingLabel: '使用此文件夹并进入',
        })}
        <div class="cs-onboard-foot">
          <button type="button" class="cs-btn sm" id="cs-ob-skip-btn">先逛逛推荐基底，稍后再选工作区 →</button>
        </div>
      </div>
    `;
    bindWorkspacePickerEvents(root, {
      includeComfyDir: true,
      onSuccess: async () => {
        await loadBootstrap(true);
      },
    });
    $('#cs-ob-skip-btn', root)?.addEventListener('click', () => {
      state.dismissedOnboarding = true;
      state.viewTab = 'catalog';
      renderBody();
    });
  }

  async function openWorkspaceModal() {
    await loadDrives();
    showModal('切换或新建创作工作区', `
      ${buildWorkspacePickerHtml({
        includeComfyDir: false,
        submitCreateLabel: '在此磁盘新建并切换',
        submitExistingLabel: '切换到此文件夹',
      })}
    `, (modal, close) => {
      bindWorkspacePickerEvents(modal, {
        includeComfyDir: false,
        onSuccess: async () => {
          close();
          updateHeaderPills();
          renderBody();
        },
      });
    }, { wide: true });
  }

  function gpuBrand(hw) {
    const name = hw.primaryGpuName || hw.gpuName || '';
    if (hw.gpuVendor === 'nvidia') return 'N 卡';
    if (hw.gpuVendor === 'amd' || hw.arch?.family === 'amd' || /Radeon|\bAMD\b|\bRX\s*\d{4}/i.test(name)) return 'A 卡';
    if (/NVIDIA|GeForce|Quadro|RTX|GTX|Tesla/i.test(name)) return 'N 卡';
    return '';
  }

  function gpuCaption(hw) {
    return [gpuBrand(hw), hw.primaryGpuName || hw.gpuName || '本机显卡'].filter(Boolean).join(' · ');
  }

  function fitFilterText(catalog) {
    const video = state.studioMode === 'video';
    const count = (catalog.items || []).filter(item => (item.kind === 'video') === video && item.fitsBudget).length;
    return '显存宽裕 · ' + count;
  }

  function getFilteredCatalogItems(catalog) {
    const allItems = Array.isArray(catalog?.items) ? catalog.items : [];
    const isVideoMode = state.studioMode === 'video';
    const q = String(state.catalogQuery || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    return allItems.filter((item) => {
      if (isVideoMode ? item.kind !== 'video' : item.kind === 'video') return false;
      if (isVideoMode) {
        if (state.videoSubFilter !== 'all' && !(item.videoModes || []).includes(state.videoSubFilter)) return false;
      } else if (state.styleFilter === 'ultra_light') {
        if (!(item.ultraLight === true || (item.tierParams?.estimatedVramMB || 99999) <= 5200)) return false;
      } else if (state.styleFilter !== 'all' && item.style !== state.styleFilter) {
        return false;
      }
      if (state.catalogFitOnly && !item.fitsBudget) return false;
      if (state.catalogOnlyReady && item.installedStatus !== 'ready') return false;
      if (!tokens.length) return true;
      const assetTexts = (item.assetChecks || []).flatMap((a) => [a.label, a.recommendedFilename, a.matchedFile]);
      const hay = [
        item.id,
        item.name,
        item.shortName,
        item.badge,
        item.style,
        item.styleLabel,
        item.summary,
        item.loaderFamily,
        item.requiresCustomNode,
        ...(item.videoModes || []),
        ...(item.tags || []),
        ...(item.keywords || []),
        ...assetTexts,
      ].filter(Boolean).join(' ').toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  function renderCatalogCardsHtml(items, bs, effTier) {
    if(!items.length && !(bs.catalog?.items||[]).some(x=>state.studioMode==='video'?x.kind==='video':x.kind!=='video')){
      if(!bs.health?.online)return '';
      return `<section class="cs-cat-empty"><b>还没有可选的模型</b><p>在设置里添加模型目录，保存后刷新列表。已有工作流也可以直接导入。</p>
        <button class="ux-secondary" type="button" data-cs-setup="config">设置模型目录</button></section>`;
    }
    if (!items.length) {
      const hint = state.studioMode === 'video'
        ? '可以试试搜视频模型关键词（例如：Wan 2.2、Wan 2.1、LTX 0.9.8、混元、720p、I2V），或清空当前筛选条件。'
        : '可以试试搜模型架构或关键词（例如：Anima、NoobAI、Flux、Krea、SDXL、写实、中文排版），或清空当前筛选条件。';
      return `
        <div class="cs-cat-empty">
          <div style="font-size:14px;font-weight:600;color:var(--airy-ink, #ededed);">没有找到匹配的${state.studioMode === 'video' ? '视频' : '生图'}基底模型</div>
          <div class="cs-muted">${hint}</div>
          <div><button type="button" class="cs-btn sm" id="cs-cat-reset-filters">${csIcon('refresh', 13)}<span>清空搜索与筛选</span></button></div>
        </div>
      `;
    }
    return items.map((item) => {
      const tp = item.tierParams || {};
      const isReady = item.installedStatus === 'ready';
      const fitLevel = item.fitLevel || 'ok';
      const fitText = `${item.fitLabel || '可运行'}${Number.isFinite(item.fitScore) ? ` · ${item.fitScore}` : ''}`;
      const tierShortLabel = (bs.catalog?.tiers || []).find((t) => t.id === effTier)?.shortLabel || effTier;
      const dlSlots = (item.assetChecks || []).filter((a) => a.required !== false && !a.found && a.downloadable).map((a) => a.downloadSlot || a.slot);
      const canDl = Boolean(bs.localExecution && hasModelDirectory(bs) && dlSlots.length);
      const needsDirForDl = Boolean(bs.localExecution && !hasModelDirectory(bs) && dlSlots.length);
      const missGB = (item.assetChecks || []).filter((a) => a.required !== false && !a.found && a.downloadable).reduce((acc, a) => acc + (Number(a.approxGB) || 0), 0);
      const mirrorTag = bs.config?.downloadMirror === 'huggingface' ? 'HF' : '国内镜像';
      return `
        <article class="cs-model-card ${isReady ? 'is-ready' : ''} ${fitLevel === 'best' ? 'is-best-fit' : ''}">
          <div class="cs-card-head">
            <div>
              <h4 class="cs-card-title">${esc(item.name)}</h4>
              <div class="cs-tags">
                <span class="cs-fit-tag is-${esc(fitLevel)}" title="按所选显存档位、硬件架构与本地就绪度综合评分">${esc(fitText)}</span>
                ${item.preflight && !item.preflight.issues?.length && !item.precisionWarning ? `<span class="cs-mini-tag">${esc(item.preflight.label)}</span>` : ''}
                ${item.isPreviewOtherTier ? `<span class="cs-mini-tag" style="border-color:rgba(168,136,242,0.42);">预览 ${esc(tierShortLabel)} 配置</span>` : ''}
                <span class="cs-pill ${isReady ? 'ok' : (item.installedStatus === 'partial' ? 'warn' : '')}" style="height:22px;padding:0 8px;font-size:11px;"><span class="cs-dot"></span><span>${esc(item.installedLabel)}</span></span>
                ${item.badge ? `<span class="cs-tag is-badge">${esc(item.badge)}</span>` : ''}
                ${(item.tags || []).map((tg) => `<span class="cs-tag">${esc(tg)}</span>`).join('')}
              </div>
            </div>
          </div>
          <p class="cs-muted" style="margin:0;line-height:1.55;">${esc(item.summary)}</p>
          <div class="cs-spec-bar">
            <span><b>${esc(tp.variantLabel || '推荐配置')}</b></span>
            <span>${tp.width}×${tp.height}${tp.length ? ` · ${tp.length}帧` : ''}</span>
            <span>${tp.steps} 步</span>
            <span>约 ~${((tp.estimatedVramMB || 0) / 1024).toFixed(1)} GB 显存</span>
          </div>

          ${item.preflight?.issues?.length ? `<div class="cs-card-vram-warn">${esc(item.preflight.issues.join(' '))}${item.needsGguf && item.preflight.issues.some(issue => issue.includes('ComfyUI-GGUF')) ? ' <a style="color:inherit;text-decoration:underline" href="https://github.com/city96/ComfyUI-GGUF#installation" target="_blank" rel="noopener noreferrer">插件安装说明</a>' : ''}</div>` : ''}
          ${item.vramCheckWarning ? `<div class="cs-card-vram-warn">${csIcon('alert', 12)}<span>${esc(item.vramCheckWarning)}</span></div>` : ''}
          ${item.localHardwareNote ? `<div class="cs-muted" style="font-size:12px;line-height:1.5;overflow-wrap:anywhere;">${esc(item.localHardwareNote)}</div>` : ''}
          ${(item.assetChecks?.length || item.missingAssets?.some(m=>m.slot==='customNode') || tp.note) ? `<details class="cs-read cs-fold" data-read="files-${esc(item.id)}"><summary>配置与文件清单</summary>
          ${tp.note ? `<div class="cs-muted">${esc(tp.note)}</div>` : ''}
          <div class="cs-asset-list">
            ${(item.assetChecks || []).map((a) => `
              <div class="cs-asset-row">
                <span class="cs-asset-label ${a.found ? 'is-ok' : ''}">${csIcon(a.found ? 'check' : 'circle', 13)}<span>${esc(a.label)}</span></span>
                <code title="${esc(a.found ? a.matchedFile : `${a.required === false ? '可选 ' : '缺 '}${a.recommendedFilename} → ${a.targetDir}`)}">${esc(a.found ? a.matchedFile : (a.required === false ? `可选 · ${a.recommendedFilename}` : `缺 ${a.recommendedFilename}`))}</code>
              </div>
            `).join('')}
            ${item.missingAssets?.filter((m) => m.slot === 'customNode').map((m) => `
              <div class="cs-asset-row">
                <span class="cs-asset-label">${csIcon('circle', 13)}<span>${esc(m.label)}</span></span>
                <code>${esc(m.targetDir)}</code>
              </div>
            `).join('') || ''}
          </div></details>` : ''}
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:auto;padding-top:2px;flex-wrap:wrap;">
            ${canDl ? `
              <button type="button" class="cs-btn" data-dl-preset="${esc(item.id)}" data-dl-tier="${esc(effTier)}" data-dl-slots="${esc(dlSlots.join(','))}">${csIcon('download', 13)}<span>仅下载缺件 (${missGB.toFixed(1)}G · ${mirrorTag})</span></button>
              <button type="button" class="cs-btn primary" data-deploy-preset="${esc(item.id)}" data-dl-tier="${esc(effTier)}" data-dl-slots="${esc(dlSlots.join(','))}">${csIcon('sparkle', 13)}<span>一键部署 (${missGB.toFixed(1)}G)</span></button>
            ` : (needsDirForDl ? `
              <button type="button" class="cs-btn" data-create-preset="${esc(item.id)}">${csIcon('sparkle', 13)}<span>仅部署工作流</span></button>
              <button type="button" class="cs-btn primary" data-dl-need-dir="${esc(item.id)}" title="先关联本机 ComfyUI 根目录或模型目录，保存后即可一键下载缺件">${csIcon('download', 13)}<span>下载缺件 (${missGB.toFixed(1)}G · 先关联目录)</span></button>
            ` : `
              <button type="button" class="cs-btn primary" data-create-preset="${esc(item.id)}">${csIcon('sparkle', 13)}<span>一键部署工作流</span></button>
            `)}
          </div>
        </article>
      `;
    }).join('');
  }

  async function deployPresetFromCatalog(presetId, { downloadSlots = [], effTier = 'mid_vram', btn = null, idleHtml = '' } = {}) {
    if (!presetId || !approveCatalogAction(presetId, downloadSlots)) return;
    if (btn) {
      btn.disabled = true;
      btn.textContent = downloadSlots.length ? '启动下载并部署中…' : '创建适配中…';
    }
    try {
      if (downloadSlots.length) {
        await enqueueModelFiles(presetId, effTier, downloadSlots);
      }
      const catItem = (state.bootstrap?.catalog?.items || []).find((c) => c.id === presetId);
      const usePendingI2v = Boolean(
        state.studioMode === 'video'
        && state.pendingI2vImage
        && (catItem?.kind === 'video')
        && (catItem?.videoModes?.includes('i2v') || ['wan_video', 'wan22_moe_video', 'ltx_video'].includes(catItem?.loaderFamily)),
      );
      const overrides = { vramTier: effTier, ...(usePendingI2v ? { inputImage: state.pendingI2vImage } : {}) };
      const res = await comfyApi('/api/collab/comfy/workflows/from-preset', {
        method: 'POST',
        body: JSON.stringify({ presetId, autoAdapt: true, overrides }),
      });
      if (usePendingI2v) state.pendingI2vImage = '';
      state.bootstrap.workflows = [res.workflow, ...(state.bootstrap.workflows || [])];
      const domain = wfDomain(res.workflow);
      state.studioMode = domain;
      safeStorageSet('agent-chat-comfy-studio-mode', domain);
      selectDomainWorkflow(res.workflow.id, domain);
      safeStorageSet('agent-chat-comfy-visited', '1');
      state.viewTab = 'workbench';
      showToast(
        downloadSlots.length
          ? `已部署「${res.workflow.name}」并开始下载，下载结束后会重新检查工作流`
          : `已部署工作流「${res.workflow.name}」并按本机配置适配`,
        'ok',
      );
      updateHeaderPills();
      renderBody();
    } catch (err) {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        if (idleHtml) btn.innerHTML = idleHtml;
      }
      showToast(err.message, 'error');
    }
  }

  function bindCatalogCardEvents(root, effTier) {
    const grid = $('#cs-cards-grid', root) || root;
    $('#cs-cat-reset-filters', grid)?.addEventListener('click', () => {
      state.catalogQuery = '';
      state.styleFilter = 'all';
      state.videoSubFilter = 'all';
      state.catalogFitOnly = false;
      state.catalogOnlyReady = false;
      const searchEl = $('#cs-cat-search', root);
      if (searchEl) searchEl.value = '';
      root.querySelectorAll('[data-style]').forEach((b) => {
        b.classList.toggle('active', b.dataset.style === 'all');
      });
      root.querySelectorAll('[data-video-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.videoMode === 'all');
      });
      $('#cs-cat-fit', root)?.classList.remove('active');
      $('#cs-cat-only-ready', root)?.classList.remove('active');
      updateCatalogGridOnly(root);
      searchEl?.focus();
    });
    grid.querySelectorAll('[data-dl-preset]').forEach((btn) => {
      btn.onclick = () => {
        const slots = String(btn.dataset.dlSlots || '').split(',').map((s) => s.trim()).filter(Boolean);
        startCatalogDownloads(btn.dataset.dlPreset, btn.dataset.dlTier || effTier, slots);
      };
    });
    grid.querySelectorAll('[data-dl-need-dir]').forEach((btn) => {
      btn.onclick = () => {
        showToast('请先设置本机 ComfyUI 根目录或模型目录，保存后即可一键下载缺件', 'info', 4200);
        openConfigModal();
      };
    });
    grid.querySelectorAll('[data-deploy-preset]').forEach((btn) => {
      btn.onclick = () => {
        const slots = String(btn.dataset.dlSlots || '').split(',').map((s) => s.trim()).filter(Boolean);
        deployPresetFromCatalog(btn.dataset.deployPreset, {
          downloadSlots: slots,
          effTier: btn.dataset.dlTier || effTier,
          btn,
          idleHtml: btn.innerHTML,
        });
      };
    });
    grid.querySelectorAll('[data-create-preset]').forEach((btn) => {
      btn.onclick = () => {
        deployPresetFromCatalog(btn.dataset.createPreset, {
          downloadSlots: [],
          effTier,
          btn,
          idleHtml: btn.innerHTML,
        });
      };
    });
  }

  function updateCatalogGridOnly(root) {
    const bs = state.bootstrap;
    if (!bs) return;
    const catalog = bs.catalog || {};
    const effTier = catalog.effectiveTier || state.tierFilter || 'mid_vram';
    const isVideoMode = state.studioMode === 'video';
    const domainTotal = (catalog.items || []).filter((item) => (isVideoMode ? item.kind === 'video' : item.kind !== 'video')).length;
    const items = getFilteredCatalogItems(catalog);
    const grid = $('#cs-cards-grid', root);
    if (grid) {
      grid.innerHTML = renderCatalogCardsHtml(items, bs, effTier);
      rememberReading(grid,'wb/'+state.selectedWorkflowId);
    }
    const fitButton = $('#cs-cat-fit', root);
    if (fitButton) fitButton.textContent = fitFilterText(catalog);
    const countEl = $('#cs-cat-count', root);
    if (countEl) countEl.textContent = `显示 ${items.length} / ${domainTotal} 款${isVideoMode ? '视频' : '生图'}基底 · 按显卡与所选档位排序`;
    const clearBtn = $('#cs-cat-search-clear', root);
    if (clearBtn) clearBtn.hidden = !state.catalogQuery;
    bindCatalogCardEvents(root, effTier);
  }

  function renderCatalogPolisherShelfHtml(bs) {
    if (!bs?.localExecution) return '';
    const ps = state.polisherStatus;
    const presets = Array.isArray(ps?.presets) ? ps.presets : [];
    if (!presets.length) return '';
    const dlTasks = Array.isArray(bs?.downloads?.tasks) ? bs.downloads.tasks : [];
    const visiblePresets = state.catalogPolisherExpanded ? presets : presets.slice(0, 3);
    const readyModels = Array.isArray(ps?.models) ? ps.models : [];
    const canDl = hasModelDirectory(bs);
    const hasWorkflow = (bs.workflows || []).length > 0;

    return `
      <section class="cs-cat-pol-shelf" aria-label="配套本地润色模型推荐">
        <div class="cs-cat-pol-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <b>${csIcon('sparkle', 14)}<span>配套推荐 · 本地无审查提词 &amp; AI 导演模型（0.6B~30B）</span></b>
            <span class="cs-pill ok" style="height:22px;padding:0 8px;font-size:11px;"><span class="cs-dot"></span><span>0审核 · 用完秒关不抢显存</span></span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span class="cs-muted" style="font-size:11.5px;">${readyModels.length ? `本机已扫到 ${readyModels.length} 款（含 ${esc(readyModels[readyModels.length - 1].filename)}）` : '轻量提词选 2B/4B，高智商多轮导演选 Gemma4-12B / Gemma4-26B-MoE / Qwen3-30B-A3B'}</span>
            ${presets.length > 3 ? `<button type="button" class="cs-link-btn" id="cs-cat-pol-more" style="font-size:11.5px;">${state.catalogPolisherExpanded ? '收起 ▲' : `展开全部 ${presets.length} 款 ▼`}</button>` : ''}
          </div>
        </div>
        <div class="cs-cat-pol-grid">
          ${visiblePresets.map((p) => {
            const actTask = dlTasks.find((t) => t.presetId === p.id && ['queued', 'downloading', 'verifying'].includes(t.status));
            return `
              <div class="cs-cat-pol-card ${p.recommended ? 'is-rec' : ''}">
                <div class="cs-cat-pol-top">
                  <b title="${esc(p.name)}">${esc(p.name)}</b>
                  <span class="cs-mini-tag ${p.recommended ? 'is-bound' : ''}">${esc(p.badge || p.sizeLabel)}</span>
                </div>
                <div class="cs-muted" style="font-size:11.5px;line-height:1.45;">${esc(p.summary)}</div>
                <div class="cs-cat-pol-foot">
                  <span class="cs-muted" style="font-size:11px;">${esc(p.sizeLabel)}${p.bestFor ? ` · ${esc(p.bestFor)}` : ''}</span>
                  ${p.installed
                    ? `<div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
                        <button type="button" class="cs-btn sm ${hasWorkflow ? 'lavender' : ''}" data-cat-pol-use="${esc(p.installedPath)}" ${hasWorkflow ? '' : 'disabled title="先在下方任选一款生图基底创建工作流后即可去提词"'}>${csIcon('check', 11)}<span>${hasWorkflow ? '已就绪 · 去提词' : '已就绪'}</span></button>
                        ${p.deletable ? `<button type="button" class="cs-btn sm icon-only cs-out-del-btn" data-pol-del-id="${esc(p.id)}" data-pol-del-file="${esc(p.filename)}" data-pol-del-name="${esc(p.name)}" title="删除本地已下载的该润色模型释放空间">${csIcon('trash', 12)}</button>` : ''}
                      </div>`
                    : (actTask
                      ? `<span class="cs-mini-tag">下载中 ${actTask.percent || 0}%</span>`
                      : (canDl
                        ? `<button type="button" class="cs-btn sm ${p.recommended ? 'primary' : 'lavender'}" data-pol-dl="${esc(p.id)}">${csIcon('download', 11)}<span>一键下载</span></button>`
                        : `<button type="button" class="cs-btn sm" data-cs-link-models>关联模型目录</button>`))}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </section>
    `;
  }

  function openCommunityApply(item) {
    if (!item) return;
    const options = (state.bootstrap.workflows || []).filter(w => item.workflowIds?.includes(w.id));
    const hints = {
      'sdxl-dmd2-4step':'SDXL · 4 步 / CFG 1，会停用 Hyper-SDXL',
      'sdxl-hypersd-8step':'SDXL · 8 步 / CFG 4，会停用 DMD2',
      'flux-turbo-8step':'Flux.1 Dev GGUF · 8 步',
      'wan21-i2v-lightx2v':'Wan 2.1 I2V 14B · 4 步 / CFG 1',
      'wan22-i2v-lightx2v':'Wan 2.2 图生视频 · 双模型 4 步 / CFG 1',
      'wan22-t2v-lightx2v':'Wan 2.2 文生视频 · 双模型 4 步 / CFG 1',
      'wan22-svi2-pro':'Wan 2.2 图生视频 · 开启 SVI，需 KJNodes 和起始图',
    };
    showModal('应用到工作流', `
      <b>${esc(item.name)}</b>
      <p>${esc(hints[item.id] || '图片默认放大 2 倍，可在参数页更改。视频将在高清精绘时使用。')}</p>
      ${options.length ? `<div class="cs-field"><label for="cs-enh-wf">选择要修改的工作流</label>
      <select id="cs-enh-wf">${options.map(w=>`<option value="${esc(w.id)}" ${currentWorkflow()?.id===w.id?'selected':''}>${w.kind==='video'?'视频':'图片'} · ${esc(w.name)}</option>`).join('')}</select></div>
      <button class="cs-btn primary" id="cs-enh-confirm">保存并打开工作台</button>`
      : '<p>还没有匹配的工作流。请先从推荐基底创建对应工作流，再回来应用。</p>'}
    `, (modal, close) => {
      const btn = $('#cs-enh-confirm', modal);
      if (!btn) return;
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const id = $('#cs-enh-wf', modal).value;
          const result = await comfyApi('/api/collab/comfy/workflows/'+encodeURIComponent(id), {
            method:'PATCH', body:JSON.stringify({communityEnhancerId:item.id})
          });
          const wf = result.workflow;
          replaceWorkflowInCache(wf);
          if (!modal.isConnected) return;
          close();
          switchStudioMode(wf.kind,{targetView:'workbench',preferWorkflowId:wf.id});
          const issue = result.validation?.errors?.[0] || wf.validation?.errors?.[0];
          showToast(issue || '已保存到 '+wf.name+'，下次生成生效',issue?'warn':'ok');
        } catch(err) { btn.disabled=false; showToast(err.message,'error'); }
      };
    });
  }

  function renderUpscalePicker(wf,p) {
    const video = wf.kind === 'video';
    const selected = (video ? p.videoUpscaler : p.imageUpscaler) || '';
    const models = state.bootstrap?.inventory?.upscalers || [];
    if (!video && wf.mode === 'raw' && !selected) {
      const nodes = Object.values(wf.rawGraph || wf.graph || {});
      if (nodes.filter(n=>n?.class_type==='SaveImage').length !== 1 || nodes.some(n=>n?.class_type==='ImageUpscaleWithModel')) {
        return '<div class="cs-muted">已有超分节点或没有唯一保存节点，请在原工作流设置超分。</div>';
      }
    }
    return `<div class="cs-field" style="min-width:0"><label for="cs-p-upscale">${video?'视频精绘':'图片'}超分引擎</label>
      <select id="cs-p-upscale" style="width:100%;min-width:0">
        <option value="">${video?'自动选择':'关闭'}</option>
        ${selected&&!models.includes(selected)?`<option selected value="${esc(selected)}">未找到 · ${esc(selected)}</option>`:''}
        ${models.map(name=>`<option value="${esc(name)}" ${name===selected?'selected':''}>${esc(name)}</option>`).join('')}
      </select>
      ${video?'':`<select aria-label="超分输出倍率" id="cs-p-upscale-size" ${selected?'':'hidden'}>
        <option value="half" ${p.imageUpscalerHalf!==false?'selected':''}>超分 2K（4× 缩半 · 边缘更锐）</option>
        <option value="full" ${p.imageUpscalerHalf===false?'selected':''}>超分 4K（4× 直出 · 尺寸最大）</option>
      </select>`}
      <small class="cs-muted" id="cs-upscale-help">${video?'用于视频高清精绘和极速渲染后的自动超分。':'在保存前放大。无需勾选 HiRes，同时开启会叠加放大，增加显存占用。'}</small>
      <button type="button" id="cs-upscale-store" class="cs-link-btn">去推荐基底下载超分模型</button>
    </div>`;
  }

  function renderCatalogEnhancerShelfHtml(bs) {
    if (!bs?.localExecution) return '';
    const enh = bs.enhancers;
    const allItems = Array.isArray(enh?.items) ? enh.items : [];
    if (!allItems.length) return '';
    const isVideoMode = state.studioMode === 'video';
    const dlTasks = Array.isArray(bs?.downloads?.tasks) ? bs.downloads.tasks : [];
    const canDl = hasModelDirectory(bs);
    const cfg = bs.config || {};
    const hw = bs.hardware || {};
    const gpuAccel = enh?.gpuAccel || {};

    // Prioritize items matching current studio domain (video vs image), keeping 'both' upscalers at top
    const domainSorted = [...allItems].sort((a, b) => {
      const score = (x) => {
        if (x.id === 'upscale-animesharp-4x') return 0;
        if (isVideoMode && x.domain === 'video') return 1;
        if (!isVideoMode && x.domain === 'image') return 1;
        if (x.domain === 'both') return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    const visibleItems = state.catalogEnhancerExpanded ? domainSorted : domainSorted.slice(0, 3);
    const installedCount = allItems.filter((x) => x.installed || x.installedStatus === 'ready').length;

    const accelFlags = [
      {
        key: 'comfyLaunchFastFp16',
        label: 'FP16 快速累加',
        flag: '--fast fp16_accumulation',
        checked: Boolean(cfg.comfyLaunchFastFp16),
        supported: Boolean(gpuAccel.supportsFastFp16Accum),
        tier: 'RTX 20 / 30 / 40 / 50 通用',
        tip: '开启后可为矩阵累加提速约 8~15%（兼容 RTX 2080 Ti 及以上全系 N 卡），重启 ComfyUI 后生效',
      },
      {
        key: 'comfyLaunchSageAttention',
        label: 'SageAttention 2',
        flag: '--use-sage-attention',
        checked: Boolean(cfg.comfyLaunchSageAttention),
        supported: Boolean(gpuAccel.supportsSageAttention),
        tier: 'RTX 30 / 40 / 50 专属',
        tip: '视频注意力加速神器（提速 1.5~2.2×），需 Ampere/Ada/Blackwell 架构显卡及环境已装 sageattention，重启生效',
      },
      {
        key: 'comfyLaunchFastFp8',
        label: 'FP8 矩阵加速',
        flag: '--fast fp8_matrix_mult',
        checked: Boolean(cfg.comfyLaunchFastFp8),
        supported: Boolean(gpuAccel.supportsNativeFp8),
        tier: 'RTX 40 / 50 专属',
        tip: 'Ada / Blackwell 原生 FP8 Tensor Core 硬件加速（提速 15~30%），重启 ComfyUI 后生效',
      },
    ];

    return `
      <section class="cs-cat-pol-shelf cs-cat-enh-shelf" aria-label="社区加速与画质黑科技推荐">
        <div class="cs-cat-pol-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <b>${csIcon('zap', 14)}<span>社区加速与画质黑科技（高清超分 · 极速 LoRA · 硬件引擎）</span></b>
            <span class="cs-pill ok" style="height:22px;padding:0 8px;font-size:11px;"><span class="cs-dot"></span><span>已就绪 ${installedCount} / ${allItems.length} 款</span></span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span class="cs-muted" style="font-size:11.5px;">一键下载即可用于视频高清精绘、4~8步极速生图/视频</span>
            ${allItems.length > 3 ? `<button type="button" class="cs-link-btn" id="cs-cat-enh-more" style="font-size:11.5px;">${state.catalogEnhancerExpanded ? '收起 ▲' : `展开全部 ${allItems.length} 款 ▼`}</button>` : ''}
          </div>
        </div>
        <div class="cs-enh-protip">
          ${csIcon('sparkle', 13)}
          <span>下载完成后点「应用到工作流」，选择兼容的工作流。</span>
        </div>
        <div class="cs-cat-pol-grid">
          ${visibleItems.map((e) => {
            const presetKey = e.downloadPresetId || `enhancer:${e.id}`;
            const isReady = Boolean(e.installed || e.installedStatus === 'ready');
            const isFeatured = Boolean(e.featured);
            const actTasks = dlTasks.filter((t) => t.presetId === presetKey && ['queued', 'downloading', 'verifying'].includes(t.status));
            const dlPct = actTasks.length
              ? Math.round(actTasks.reduce((s, t) => s + Number(t.percent || 0), 0) / actTasks.length)
              : 0;
            const domLabel = e.domain === 'video' ? '视频专用' : (e.domain === 'image' ? '生图专用' : '图/视频通用');
            const catLabel = e.category === 'upscale' ? '高清超分' : '极速加速 LoRA';
            const sizeTxt = e.sizeLabel || (e.totalMB >= 1024 ? `${Number(e.totalGB || 0).toFixed(2)} GB` : `${Math.round(Number(e.totalMB || 0))} MB`);
            return `
              <div class="cs-cat-pol-card cs-cat-enh-card ${isFeatured ? 'is-rec' : ''}">
                <div class="cs-cat-pol-top">
                  <b title="${esc(e.name)}">${esc(e.name)}</b>
                  <span class="cs-mini-tag ${isFeatured ? 'is-bound' : ''}">${esc(e.badge || catLabel)}</span>
                </div>
                <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                  <span class="cs-tag" style="font-size:10px;padding:1px 6px;">${esc(domLabel)}</span>
                  <span class="cs-tag" style="font-size:10px;padding:1px 6px;color:#2dd4bf;border-color:rgba(45,212,191,0.32);">${esc(catLabel)}</span>
                </div>
                <div class="cs-muted" style="font-size:11.5px;line-height:1.45;">${esc(e.summary)}</div>
                ${e.proTip ? `<div class="cs-muted" style="font-size:10.5px;line-height:1.4;opacity:0.85;">💡 ${esc(e.proTip)}</div>` : ''}
                <div class="cs-cat-pol-foot">
                  <span class="cs-muted" style="font-size:11px;">${esc(sizeTxt)}</span>
                  ${isReady
                    ? `<button type="button" class="cs-btn sm" data-enh-apply="${esc(e.id)}">${Array.isArray(e.workflowIds)?'应用到工作流':'已就绪'}</button>`
                    : (actTasks.length
                      ? `<span class="cs-mini-tag">下载中 ${dlPct}%</span>`
                      : (canDl
                        ? `<button type="button" class="cs-btn sm ${isFeatured ? 'primary' : 'lavender'}" data-enh-dl="${esc(e.id)}">${csIcon('download', 11)}<span>一键下载</span></button>`
                        : `<button type="button" class="cs-btn sm" data-cs-link-models>关联模型目录</button>`))}
                </div>
              </div>
            `;
          }).join('')}
        </div>
        ${gpuBrand(hw) === 'A 卡' ? '<div class="cs-muted">A 卡 · 建议优先使用 FP16 或 GGUF 模型。已自动跳过 RTX 专用启动选项。</div>' : `<div class="cs-enh-accel-bar">
          <div class="cs-enh-accel-head">
            <span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:12px;">${csIcon('cpu', 13)}<span>ComfyUI 启动硬件加速引擎</span></span>
            <span class="cs-muted" style="font-size:11px;">当前显卡：<b>${esc(hw.gpuName || '未检测')}</b> · 勾选后重启 ComfyUI 生效（高代显卡用户强烈推荐）</span>
          </div>
          <div class="cs-enh-accel-chips">
            ${accelFlags.map((f) => `
              <label class="cs-enh-accel-chip ${f.checked ? 'is-on' : ''} ${f.supported ? '' : 'is-unsupported'}" title="${esc(f.tip)}">
                <input type="checkbox" data-enh-accel-key="${esc(f.key)}" ${f.checked ? 'checked' : ''}>
                <span class="cs-enh-accel-name">${esc(f.label)}</span>
                <span class="cs-enh-accel-tier">${esc(f.supported ? `${f.tier} · 本机支持` : `${f.tier} · 本机架构不适用`)}</span>
              </label>
            `).join('')}
          </div>
        </div>`}
      </section>
    `;
  }

  function firstStep(bs,hasWorkflow){
    const video=state.studioMode==='video';
    const running=bs.runtime?.starting||bs.runtime?.stopping||state.runtimeBusy;
    const canStart=bs.localExecution&&bs.runtime?.canStart;
    if(!bs.health?.online)return `<section class="cs-first-step" data-cs-offline>
      <h3>${running?'正在连接 ComfyUI…':'先连接电脑上的 ComfyUI'}</h3>
      <p>${bs.localExecution
        ?canStart?'点「启动 ComfyUI」，等状态变为在线。再选一个模型，写下想要的画面。':'打开设置，选好 ComfyUI 文件夹和 Python 程序。保存后启动，再检查连接。'
        :'在电脑上启动 ComfyUI，核对设置里的连接地址，再点「检查连接」。'}</p>
      <div>${canStart?`<button type="button" class="ux-action" data-cs-setup="start" ${running?'disabled':''}>启动 ComfyUI</button>`:''}
      <button type="button" class="${canStart?'ux-secondary':'ux-action'}" data-cs-setup="config">打开设置</button>
      <button type="button" class="ux-secondary" data-cs-setup="refresh">检查连接</button></div></section>`;
    if(hasWorkflow && !video)return `<section class="cs-first-step"><h3>一句话出图</h3><p>用已有工作流开始，输入画面描述后点生成。</p>
      <button type="button" class="ux-action" data-cs-setup="write">写画面描述</button></section>`;
    return '';
  }

  function renderCatalogView(root) {
    const bs = state.bootstrap;
    const hw = bs.hardware || {};
    const catalog = bs.catalog || {};
    const isVideoMode = state.studioMode === 'video';
    const tiers = catalog.tiers || [];
    const styles = (catalog.styles || []).filter((s) => s.id !== 'video');
    const videoModes = Array.isArray(catalog.videoModes) && catalog.videoModes.length
      ? catalog.videoModes
      : [
          { id: 'all', label: '全部视频' },
          { id: 'i2v', label: '图生视频 (I2V)' },
          { id: 't2v', label: '文生视频 (T2V)' },
          { id: 'fast', label: '8G~12G 轻量极速' },
          { id: 'cinema', label: '电影旗舰' },
        ];
    const effTier = catalog.effectiveTier || state.tierFilter || 'mid_vram';
    const baseCount = (bs.inventory?.counts?.checkpoints || 0) + (bs.inventory?.counts?.unets || 0) + (bs.inventory?.counts?.diffusionModels || 0);
    const loraCount = bs.inventory?.counts?.loras || 0;
    const domainTotal = (catalog.items || []).filter((item) => (isVideoMode ? item.kind === 'video' : item.kind !== 'video')).length;
    const items = getFilteredCatalogItems(catalog);
    const domainWfs = domainWorkflows(state.studioMode);
    const polishShelf = renderCatalogPolisherShelfHtml(bs);
    const enhancerShelf = renderCatalogEnhancerShelfHtml(bs);
    const sections = [['base','基底模型'],...(polishShelf ? [['polish','提词模型']] : []),...(enhancerShelf ? [['enhance','画质与加速']] : [])];
    const selected = sections.some(([key]) => key === state.catalogSection) ? state.catalogSection : 'base';
    const hwGpus = Array.isArray(hw.gpus) ? hw.gpus : [];
    const isMultiGpu = hwGpus.length >= 2;
    const totalVramFreeDisp = hw.vramFreeKnown === false || !hw.vramTotalGB ? '未知' : hw.vramFreeGB ?? '未知';
    const totalVramCapDisp = hw.vramTotalGB || '未知';
    const multiGpuSummary = isMultiGpu
      ? '按单卡推荐 · ' + hwGpus.map(g => (g.name || '显卡') + ' ' + (Number(g.vramTotalMB || 0) / 1024).toFixed(1) + ' GB').join(' · ')
      : '';
    root.innerHTML = `
      <div class="cs-catalog-wrap">
        ${selected==='base'?firstStep(bs,domainWfs.length>0):''}
        <div class="cs-hw-banner">
          <div class="cs-hw-main">
            <h3>${esc(gpuCaption(hw))} <small>${hw.vramTotalGB ? esc(hw.vramTotalGB) + ' GB 总显存' : '显存待检测'} · ${baseCount} 个底模</small></h3>
            ${multiGpuSummary ? `<div class="cs-muted" style="font-size:12px;margin:2px 0 6px;">${esc(multiGpuSummary)}</div>` : ''}
<details class="cs-read cs-fold" data-read="hardware"><summary>显存、模型目录与工作区</summary><div class="cs-fold-body">
            <div class="cs-muted" style="display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;">
              <span>创作工作区：<code>${esc(bs.config?.workspaceDir || '未选择（使用默认隔离目录）')}</code>${bs.localExecution ? ' <button type="button" class="cs-link-btn" id="cs-cat-pick-ws">切换/新建</button>' : ''}</span>
              <span>模型目录：<code>${esc(bs.config?.comfyDir || '未配置')}</code></span>
            </div>
            ${isVideoMode ? '<div class="cs-muted" style="font-size:12px;">支持文生视频 (T2V) 与图生视频 (I2V)：按显卡自动匹配量化档位并开启 CPU 卸载 + Tiled VAE；点「一键部署」可自动后台下载缺件并直达视频工作台。</div>' : ''}
            <div class="cs-kpis">
              <div class="cs-kpi"><span>本机推荐档</span><b>${esc(hw.vramTierLabel || '自动匹配')}</b></div>
              <div class="cs-kpi"><span>单卡可用 / 总显存</span><b>${esc(totalVramFreeDisp)} / ${esc(totalVramCapDisp)} GB</b></div>
              <div class="cs-kpi"><span>系统内存</span><b>${esc(hw.ramTotalGB ?? 0)} GB</b></div>
              <div class="cs-kpi"><span>本机底模 / LoRA</span><b>${baseCount} 个 / ${loraCount} 个</b></div>
            </div>
</div></details>
            ${(hw.warnings || []).map((w) => `<div class="cs-hw-warn">${csIcon('alert', 14)}<span>${esc(w)}</span></div>`).join('')}
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            ${bs.localExecution ? `<button type="button" class="cs-btn" id="cs-cat-link-models-btn" title="已有本地模型或 ComfyUI-Desktop 共享模型库？点此直接关联并扫描">${csIcon('folder', 14)}<span>关联本地模型目录</span></button>` : ''}
            ${bs.localExecution && !bs.config?.comfyDirConfigured ? `<button type="button" class="cs-btn primary" id="cs-cat-install-comfy-btn" title="还没装 ComfyUI？一键下载官方便携版、自动解压并关联目录">${csIcon('download', 14)}<span>一键部署 ComfyUI</span></button>` : ''}
            <details class="cs-read" data-read="external-import"><summary>已有工作流</summary>
            <button type="button" class="cs-btn" id="cs-cat-import-btn">${csIcon('import', 14)}<span>导入 JSON 文件</span></button></details>
            ${domainWfs.length ? `<button type="button" class="cs-btn primary" id="cs-cat-goto-wb">进入${isVideoMode ? '视频' : '生图'}工作台 (${domainWfs.length}) →</button>` : ''}
          </div>
        </div>

        ${(isVideoMode && state.pendingI2vImage) ? `
          <div class="cs-pending-i2v-banner">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              ${csIcon('film', 14)}
              <span>已选定首帧参考图 <code>${esc(state.pendingI2vImage)}</code>：选择下方任意带 I2V 标签的视频模型点击「一键部署」，将自动载入首帧开启图生视频。</span>
            </div>
            <button type="button" class="cs-btn sm" id="cs-clear-pending-i2v">取消首帧</button>
          </div>
        ` : ''}

        ${sections.length > 1 ? `<nav class="cs-subnav" aria-label="模型用途">${sections.map(([key,title])=>`<button type="button" data-shelf="${key}" aria-pressed="${key===selected}">${title}</button>`).join('')}</nav>` : ''}
        <div data-shelf-panel="polish" ${selected==='polish'?'':'hidden'}>${polishShelf}</div>
        <div data-shelf-panel="enhance" ${selected==='enhance'?'':'hidden'}>${enhancerShelf}</div>
        <div data-shelf-panel="base" ${selected==='base'?'':'hidden'}>

        <div class="cs-filters">
          <div class="cs-cat-toolbar">
            <div class="cs-cat-search-box">
              ${csIcon('search', 14)}
              <input id="cs-cat-search" type="search" value="${esc(state.catalogQuery)}" placeholder="${isVideoMode ? '搜索视频基底：Wan 2.2 5B / Wan 2.1 / LTX 0.9.8 / 混元 / I2V / 720p...' : '搜索生图基底：Anima / NoobAI / Illustrious / Flux Krea / MOSS / 中文排版...'}" autocomplete="off" />
              <button type="button" class="cs-cat-search-clear" id="cs-cat-search-clear" title="清空搜索" ${state.catalogQuery ? '' : 'hidden'}>${csIcon('x', 12)}</button>
            </div>
            <button type="button" class="cs-chip ${state.catalogFitOnly ? 'active' : ''}" id="cs-cat-fit" title="按当前所选档位筛选，预估显存占用不超过预算的 90%。实际占用还取决于分辨率和工作流。">${fitFilterText(catalog)}</button>
            <button type="button" class="cs-chip ${state.catalogOnlyReady ? 'active' : ''}" id="cs-cat-only-ready">仅看本机已就绪</button>
            <span class="cs-cat-count" id="cs-cat-count">显示 ${items.length} / ${domainTotal} 款${isVideoMode ? '视频' : '生图'}基底 · 按显卡与所选档位排序</span>
          </div>
          <div class="cs-cat-chips-bar">
            <div class="cs-chip-row" aria-label="显存档位">
              <span class="cs-filter-label">推荐档位</span>
              ${tiers.map((t) => `<button type="button" class="cs-chip ${effTier === t.id ? 'active' : ''}" data-tier="${esc(t.id)}">${esc(t.shortLabel)}${t.id === hw.vramTier ? ' · 本机推荐' : ''}</button>`).join('')}
            </div>
            ${isVideoMode ? `
              <div class="cs-chip-row" aria-label="视频模式筛选">
                <span class="cs-filter-label">视频模式</span>
                ${videoModes.map((m) => `<button type="button" class="cs-chip ${state.videoSubFilter === m.id ? 'active' : ''}" data-video-mode="${esc(m.id)}">${esc(m.label)}</button>`).join('')}
              </div>
            ` : `
              <div class="cs-chip-row" aria-label="创作风格">
                <span class="cs-filter-label">创作风格</span>
                ${styles.map((s) => `<button type="button" class="cs-chip ${state.styleFilter === s.id ? 'active' : ''}" data-style="${esc(s.id)}">${esc(s.label)}</button>`).join('')}
              </div>
            `}
          </div>
        </div>

        <div class="cs-cards-grid" id="cs-cards-grid">
          ${renderCatalogCardsHtml(items, bs, effTier)}
        </div>
        </div>
      </div>
    `;
    root.querySelectorAll('[data-shelf]').forEach(button => button.onclick=()=>{
      state.catalogSection=button.dataset.shelf;
      root.querySelectorAll('[data-shelf]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
      root.querySelectorAll('[data-shelf-panel]').forEach(p=>p.hidden=p.dataset.shelfPanel!==state.catalogSection);
    });
    rememberReading(root,'wb/'+state.selectedWorkflowId);
    $('#cs-cat-pick-ws', root)?.addEventListener('click', () => openWorkspaceModal());
    root.querySelectorAll('#cs-cat-link-models-btn,[data-cs-link-models]').forEach(btn => btn.onclick = () => openConfigModal());
    $('#cs-cat-install-comfy-btn', root)?.addEventListener('click', () => openComfyInstallerModal());
    $('#cs-cat-import-btn', root)?.addEventListener('click', () => openImportJsonModal());
    $('#cs-cat-goto-wb', root)?.addEventListener('click', () => { state.viewTab = 'workbench'; updateHeaderPills(); renderBody(); });
    $('#cs-clear-pending-i2v', root)?.addEventListener('click', () => { state.pendingI2vImage = ''; renderCatalogView(root); });
    bindCatalogCardEvents(root, effTier);
    $('#cs-cat-pol-more', root)?.addEventListener('click', () => {
      state.catalogPolisherExpanded = !state.catalogPolisherExpanded;
      renderCatalogView(root);
    });
    $('#cs-cat-enh-more', root)?.addEventListener('click', () => {
      state.catalogEnhancerExpanded = !state.catalogEnhancerExpanded;
      renderCatalogView(root);
    });
    root.querySelectorAll('[data-enh-apply]').forEach(btn => {
      btn.onclick = () => {
        const item = state.bootstrap?.enhancers?.items?.find(e=>e.id===btn.dataset.enhApply);
        if (!item?.workflowIds) return showToast('请先更新电脑端创作台服务。','warn');
        openCommunityApply(item);
      };
    });
    root.querySelectorAll('[data-enh-dl]').forEach((btn) => {
      btn.onclick = () => {
        const enhId = String(btn.dataset.enhDl || '').trim();
        if (enhId) startCatalogDownloads(`enhancer:${enhId}`, 'default', []);
      };
    });
    root.querySelectorAll('[data-enh-accel-key]').forEach((chk) => {
      chk.onchange = async () => {
        const key = String(chk.dataset.enhAccelKey || '').trim();
        if (!key) return;
        const checked = Boolean(chk.checked);
        try {
          const res = await comfyApi('/api/collab/comfy/config', {
            method: 'PUT',
            body: JSON.stringify({ [key]: checked }),
          });
          if (state.bootstrap && res?.config) state.bootstrap.config = res.config;
          const chip = chk.closest('.cs-enh-accel-chip');
          if (chip) chip.classList.toggle('is-on', checked);
          showToast(checked ? '已开启该硬件加速项，重启 ComfyUI 后生效' : '已关闭该硬件加速项，重启 ComfyUI 后生效', 'ok');
        } catch (err) {
          chk.checked = !checked;
          showToast(err.message || '保存硬件加速选项失败', 'error');
        }
      };
    });
    root.querySelectorAll('[data-pol-dl]').forEach((btn) => {
      btn.onclick = () => startPolisherDownload(btn.dataset.polDl);
    });
    root.querySelectorAll('[data-pol-del-file]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        btn.disabled = true;
        const ok = await deletePolisherModel({
          presetId: btn.dataset.polDelId || '',
          filename: btn.dataset.polDelFile || '',
          label: btn.dataset.polDelName || '',
        });
        if (!ok && btn.isConnected) btn.disabled = false;
      };
    });
    root.querySelectorAll('[data-cat-pol-use]').forEach((btn) => {
      btn.onclick = () => {
        const chosen = String(btn.dataset.catPolUse || '').trim();
        if (chosen) {
          state.polisherModelPath = chosen;
          safeStorageSet('agent-chat-comfy-polisher-model', chosen);
        }
        state.promptMode = 'local_polish';
        safeStorageSet('agent-chat-comfy-prompt-mode', 'local_polish');
        state.rightTab = 'prompt';
        safeStorageSet('agent-chat-comfy-right-tab', 'prompt');
        state.viewTab = 'workbench';
        renderBody();
      };
    });

    const searchEl = $('#cs-cat-search', root);
    let composing = false;
    searchEl?.addEventListener('compositionstart', () => { composing = true; });
    searchEl?.addEventListener('compositionend', () => {
      composing = false;
      state.catalogQuery = searchEl.value;
      updateCatalogGridOnly(root);
    });
    searchEl?.addEventListener('input', () => {
      state.catalogQuery = searchEl.value;
      const clearBtn = $('#cs-cat-search-clear', root);
      if (clearBtn) clearBtn.hidden = !state.catalogQuery;
      if (!composing) updateCatalogGridOnly(root);
    });
    searchEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.catalogQuery) {
        e.preventDefault();
        state.catalogQuery = '';
        searchEl.value = '';
        updateCatalogGridOnly(root);
      }
    });
    $('#cs-cat-search-clear', root)?.addEventListener('click', () => {
      state.catalogQuery = '';
      if (searchEl) {
        searchEl.value = '';
        searchEl.focus();
      }
      updateCatalogGridOnly(root);
    });
    $('#cs-cat-fit', root)?.addEventListener('click', (e) => {
      state.catalogFitOnly = !state.catalogFitOnly;
      e.currentTarget.classList.toggle('active', state.catalogFitOnly);
      updateCatalogGridOnly(root);
    });
    $('#cs-cat-only-ready', root)?.addEventListener('click', (e) => {
      state.catalogOnlyReady = !state.catalogOnlyReady;
      e.currentTarget.classList.toggle('active', state.catalogOnlyReady);
      updateCatalogGridOnly(root);
    });

    root.querySelectorAll('[data-tier]').forEach((btn) => {
      btn.onclick = async () => {
        const request = ++catalogRequest;
        const boot = state.bootstrap;
        const tier = btn.dataset.tier;
        try {
          const cat = await comfyApi(`/api/collab/comfy/catalog?tier=${encodeURIComponent(tier)}&style=all`);
          if (request !== catalogRequest || !btn.isConnected || state.bootstrap !== boot) return;
          state.tierFilter = cat.catalog.effectiveTier || tier;
          boot.catalog = cat.catalog;
          root.querySelectorAll('[data-tier]').forEach((b) => {
            b.classList.toggle('active', b.dataset.tier === state.tierFilter);
          });
          updateCatalogGridOnly(root);
        } catch (err) {
          if (request === catalogRequest && btn.isConnected) showToast(err.message, 'error');
        }
      };
    });
    root.querySelectorAll('[data-style]').forEach((btn) => {
      btn.onclick = () => {
        state.styleFilter = btn.dataset.style;
        root.querySelectorAll('[data-style]').forEach((b) => {
          b.classList.toggle('active', b.dataset.style === state.styleFilter);
        });
        updateCatalogGridOnly(root);
      };
    });
    root.querySelectorAll('[data-video-mode]').forEach((btn) => {
      btn.onclick = () => {
        state.videoSubFilter = btn.dataset.videoMode;
        root.querySelectorAll('[data-video-mode]').forEach((b) => {
          b.classList.toggle('active', b.dataset.videoMode === state.videoSubFilter);
        });
        updateCatalogGridOnly(root);
      };
    });
  }

  function renderWorkbenchView(root) {
    const bs = state.bootstrap;
    const isVideoMode = state.studioMode === 'video';
    const wfs = domainWorkflows(state.studioMode);
    const wf = currentWorkflow();
    const job = state.activeJob;
    const boundRoom = wf ? state.boundRoomByWfId.get(wf.id) : null;

    root.innerHTML = `
      <div class="cs-workbench ${state.leftCollapsed ? 'hide-left' : ''} ${state.rightCollapsed ? 'hide-right' : ''}">
        <aside class="cs-pane cs-wb-left">
          <div class="cs-pane-head">
            <span class="cs-wb-rail-title">${isVideoMode ? '视频工作流' : '生图工作流'} (${wfs.length})</span>
            <span class="cs-wb-rail-actions">
              <button type="button" class="cs-btn sm icon-only" id="cs-wb-dup" aria-label="复制当前工作流" title="复制当前工作流：模型、参数和全部 LoRA 搭配各复制一份，之后互不影响" ${wf ? '' : 'disabled'}>${csIcon('copy', 13)}</button>
              <button type="button" class="cs-btn sm icon-only" id="cs-wb-new" aria-label="新建工作流" title="新建一套工作流：先选模型，再从零搭配 LoRA">${csIcon('plus', 13)}</button>
              <button type="button" class="cs-btn sm icon-only" id="cs-close-list" aria-label="收起工作流列表">${csIcon('x',12)}</button>
            </span>
          </div>
          <div class="cs-pane-body">
            <button type="button" class="cs-btn" id="cs-wb-import-json">${csIcon('import', 13)}<span>导入外部 JSON</span></button>
            ${wfs.length ? wfs.map((item) => {
              const itemBound = state.boundRoomByWfId.has(item.id);
              return `
                <div class="cs-wf-item ${wf && wf.id === item.id ? 'active' : ''}" data-wf-select="${esc(item.id)}">
                  <div style="display:flex;align-items:flex-start;gap:6px;min-width:0;">
                    <span style="flex-shrink:0;margin-top:2px;opacity:.8;">${csIcon(item.kind === 'video' ? 'film' : 'image', 13)}</span>
                    <b style="flex:1;min-width:0;font-size:12.5px;line-height:1.35;white-space:normal;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;" title="${esc(item.name)}（双击重命名）"><span class="cs-wf-name" data-wf-rename="${esc(item.id)}">${esc(item.name)}</span></b>
                  </div>
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:4px;">
                    <small style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${item.mode === 'raw' ? '外部工作流' : esc(item.presetId || '预设')} · LoRA ${(item.loras || []).filter((l) => l.enabled !== false).length} 个${itemBound ? ' · 已绑协作室' : ''}</small>
                    <span style="display:inline-flex;align-items:center;gap:3px;flex-shrink:0;">
                      <button type="button" class="cs-btn sm icon-only cs-wf-rename-btn" data-wf-rename-btn="${esc(item.id)}" title="重命名工作流">${csIcon('edit', 11)}</button>
                      <button type="button" class="cs-btn sm icon-only danger cs-wf-del-btn" data-wf-del="${esc(item.id)}" title="删除">${csIcon('x', 11)}</button>
                    </span>
                  </div>
                </div>
              `;
            }).join('') : `<div class="cs-empty-box">暂无${isVideoMode ? '视频' : '生图'}工作流<br><button type="button" class="cs-link-btn" id="cs-left-goto-cat" style="margin-top:6px;">去「${isVideoMode ? '视频推荐基底' : '生图推荐基底'}」一键部署 →</button></div>`}
          </div>
        </aside>

        <section class="cs-pane cs-wb-center ${'is-' + state.canvasMode}">
          <div class="cs-pane-head">
            <div style="display:flex;align-items:center;gap:7px;min-width:0;">
              <button type="button" class="cs-btn sm icon-only ${state.leftCollapsed ? '' : 'is-toggled'}" id="cs-toggle-left" title="${state.leftCollapsed ? '展开工作流列表' : '收起工作流列表'}">${csIcon('panelLeft', 13)}</button>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${wf ? esc(wf.name) : `${isVideoMode ? '视频' : '生图'}流程与画布`}</span>
              ${wf ? `<button type="button" class="cs-btn sm icon-only" id="cs-rename-current-wf" title="重命名当前工作流">${csIcon('edit', 12)}</button>` : ''}
            </div>
            <div style="display:flex;gap:6px;align-items:center;">
              ${wf ? `<div class="cs-views" role="group" aria-label="画布视图">
                ${[['preview','预览'],['graph','节点'],['json','JSON']].map(([v,label]) => `<button type="button" data-cs-view="${v}" aria-pressed="${state.canvasMode === v}">${label}</button>`).join('')}
              </div>` : ''}
              ${(wf && bs.localExecution) ? `<button type="button" class="cs-btn sm" id="cs-open-native-comfy" title="自动将当前工作流推送到原生 ComfyUI 左侧工作流列表（不覆盖你的原有工作流）并打开原生画布">原生 ComfyUI ↗</button><button type="button" class="cs-btn sm" id="cs-pull-native-comfy" title="把你在原生 ComfyUI 中修改并运行过的最新工作流一键同步回创作台（默认另存为副本，绝不覆盖原工作流）">↙ 从原生同步</button>` : ''}
              ${wf ? `<button type="button" class="cs-btn sm ${(boundRoom || state.unifiedCreativeRoom) ? 'lavender' : ''}" id="cs-sendto-collab" aria-label="创作室" title="${boundRoom ? `已接入统一创作协作室「${esc(boundRoom.name)}」，点击直接进入并聚焦当前工作流` : (state.unifiedCreativeRoom ? `点击将当前工作流加入并聚焦到统一创作协作室「${esc(state.unifiedCreativeRoom.name)}」` : '首次点击自动创建统一创作协作室（生图/视频/漫画共用）')}">${csIcon('bot', 13)}<span>创作室</span></button>` : ''}
              <button type="button" class="cs-btn sm icon-only ${state.rightCollapsed ? '' : 'is-toggled'}" id="cs-toggle-right" title="${state.rightCollapsed ? '展开参数与 LoRA 面板' : '收起参数与 LoRA 面板'}">${csIcon('panelRight', 13)}</button>
            </div>
          </div>
          <div class="cs-pane-body">
            ${wf ? renderCenterWorkflowArea(wf, job) : `<div class="cs-empty-box"><div style="margin-bottom:10px;">当前「${isVideoMode ? '视频创作' : '生图创作'}」板块暂无工作流</div><button type="button" class="cs-btn sm primary" id="cs-center-goto-cat">${csIcon('plus', 13)}<span>去${isVideoMode ? '视频模型库一键部署' : '生图模型库创建'}</span></button></div>`}
          </div>
        </section>

        <aside class="cs-pane cs-wb-right">
          ${(() => {
            const galleryCount = Math.min(120, (bs.jobs || []).reduce((acc, j) => acc + (j.outputs || []).filter((o) => outputMatchesDomain(o, isVideoMode)).length, 0));
            const loraCount = wf ? (wf.loras || []).length : 0;
            const showProTabs = Boolean(state.proUi || state.rightTab === 'params' || state.rightTab === 'loras');
            const rt = (state.rightTab === 'director' && !isVideoMode) ? 'prompt' : (state.rightTab || 'prompt');
            return `
              <div class="cs-right-tabs" role="tablist" aria-label="创作台右侧面板切换">
                <button type="button" class="cs-rtab ${rt === 'prompt' ? 'active' : ''}" data-cs-rtab="prompt" role="tab" aria-selected="${rt === 'prompt'}">提词</button>
                ${isVideoMode ? `<button type="button" class="cs-rtab ${rt === 'director' ? 'active' : ''}" data-cs-rtab="director" role="tab" aria-selected="${rt === 'director'}">导演长片</button>` : ''}
                <button type="button" class="cs-rtab ${rt === 'outputs' ? 'active' : ''}" data-cs-rtab="outputs" role="tab" aria-selected="${rt === 'outputs'}">成品${wf ? `<small>${galleryCount}</small>` : ''}</button>
                ${showProTabs ? `
                  <button type="button" class="cs-rtab ${rt === 'params' ? 'active' : ''}" data-cs-rtab="params" role="tab" aria-selected="${rt === 'params'}">参数</button>
                  <button type="button" class="cs-rtab ${rt === 'loras' ? 'active' : ''}" data-cs-rtab="loras" role="tab" aria-selected="${rt === 'loras'}">LoRA${wf ? `<small>${loraCount}</small>` : ''}</button>
                ` : `<button type="button" class="cs-rtab cs-rtab-more" id="cs-rtab-expand-pro" title="展开专业参数与 LoRA 面板">高级 ▾</button>`}
              </div>
            `;
          })()}
          <div class="cs-pane-body">
            ${wf ? renderRightInspector(wf) : `<div class="cs-empty-box">选定或部署${isVideoMode ? '视频' : '生图'}工作流后，可直接提词、查看成品并调整参数与 LoRA。</div>`}
          </div>
        </aside>
      </div>
    `;

    root.querySelectorAll('[data-cs-rtab]').forEach((tabBtn) => {
      tabBtn.onclick = () => {
        const nextTab = tabBtn.dataset.csRtab;
        if (!nextTab || nextTab === state.rightTab) return;
        if (nextTab !== 'outputs') {
          state.gallerySelectMode = false;
          state.selectedOutputs.clear();
        }
        state.rightTab = nextTab;
        try { localStorage.setItem('agent-chat-comfy-right-tab', nextTab); } catch {}
        renderBody();
      };
    });
    $('#cs-rtab-expand-pro', root)?.addEventListener('click', () => {
      state.proUi = true;
      const host = document.getElementById('workspace-comfy');
      if (host) host.dataset.comfyUi = 'pro';
      try { localStorage.setItem('agent-chat-comfy-pro-ui', '1'); } catch {}
      const lbl = document.getElementById('cs-pro-ui-label');
      if (lbl) lbl.textContent = '切回极简视图';
      state.rightTab = 'params';
      try { localStorage.setItem('agent-chat-comfy-right-tab', 'params'); } catch {}
      renderBody();
    });
    $('#cs-close-list', root)?.addEventListener('click', () => $('#cs-toggle-left',root)?.click());
    $('#cs-toggle-left', root)?.addEventListener('click', () => {
      state.leftCollapsed = !state.leftCollapsed;
      if (wf && state.graphViewByWfId.has(wf.id)) state.graphViewByWfId.get(wf.id).initialized = false;
      renderBody();
    });
    $('#cs-toggle-right', root)?.addEventListener('click', () => {
      state.rightCollapsed = !state.rightCollapsed;
      if (wf && state.graphViewByWfId.has(wf.id)) state.graphViewByWfId.get(wf.id).initialized = false;
      renderBody();
    });
    const gotoCatalog = () => { state.viewTab = 'catalog'; updateHeaderPills(); renderBody(); };
    $('#cs-wb-new', root)?.addEventListener('click', gotoCatalog);
    $('#cs-wb-dup', root)?.addEventListener('click', () => { if (wf) openDuplicateWorkflowModal(wf); });
    $('#cs-left-goto-cat', root)?.addEventListener('click', gotoCatalog);
    $('#cs-center-goto-cat', root)?.addEventListener('click', gotoCatalog);
    $('#cs-wb-import-json', root)?.addEventListener('click', () => openImportJsonModal());
    root.querySelectorAll('[data-wf-select]').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest('[data-wf-del]')) return;
        const nextId = el.dataset.wfSelect;
        if (nextId !== state.selectedWorkflowId) {
          resetAiBridge({ wfId: nextId });
        }
        if (root.clientWidth < 1160) state.leftCollapsed = true;
        selectDomainWorkflow(nextId, state.studioMode);
        renderBody();
      };
    });
    root.querySelectorAll('[data-wf-del]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const id = btn.dataset.wfDel;        try {
          await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.bootstrap.workflows = (state.bootstrap.workflows || []).filter((w) => w.id !== id);
          state.boundRoomByWfId.delete(id);
          state.graphViewByWfId.delete(id);
          if (state.selectedWorkflowId === id) {
            const nextDomainWf = domainWorkflows(state.studioMode)[0] || null;
            selectDomainWorkflow(nextDomainWf?.id || '', state.studioMode);
          }
          updateHeaderPills();
          renderBody();
        } catch (err) { showToast(err.message, 'error'); }
      };
    });
    root.querySelectorAll('[data-wf-rename]').forEach((nameEl) => {
      nameEl.ondblclick = (e) => {
        e.stopPropagation();
        openRenameWorkflowModal(nameEl.dataset.wfRename);
      };
    });
    root.querySelectorAll('[data-wf-rename-btn]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        openRenameWorkflowModal(btn.dataset.wfRenameBtn);
      };
    });
    const renameCurBtn = $('#cs-rename-current-wf', root);
    if (renameCurBtn && wf) {
      renameCurBtn.onclick = (e) => {
        e.stopPropagation();
        openRenameWorkflowModal(wf.id);
      };
    }

    if(!bs.health?.online){
      const pane=root.querySelector('.cs-wb-right .cs-pane-body');
      pane?.insertAdjacentHTML('afterbegin',firstStep(bs,!!wf));
    }
    if (wf) {
      const inspector = $('.cs-wb-right', root);
      const actions = $('.cs-pane-body > .cs-run-bar',inspector);
      const estimate = $('.cs-run-bar .cs-pill',inspector);
      if (estimate && !wf.lastValidation?.vramEstimate) estimate.hidden = true;
      if (actions) inspector.append(actions);
      bindCenterEvents(root, wf, job);
      bindInspectorEvents(root, wf);
    }
  }

  const CS_PORT_COLORS = {
    MODEL: '#a888f2',
    CLIP: '#facc15',
    VAE: '#f87171',
    CONDITIONING: '#fb923c',
    LATENT: '#f472b6',
    IMAGE: '#38bdf8',
    VIDEO: '#3ecf8e',
    DEFAULT: '#94a3b8',
  };

  const CS_PORT_LABELS = {
    model: '模型',
    clip: 'CLIP',
    vae: 'VAE',
    positive: '正向条件',
    negative: '负向条件',
    conditioning: '条件',
    latent_image: '潜空间',
    samples: '采样潜空间',
    images: '图像',
    image: '图像',
    pixels: '图像',
    start_image: '首帧图',
    video: '视频',
    MODEL: '模型',
    CLIP: 'CLIP',
    VAE: 'VAE',
    CONDITIONING: '条件',
    LATENT: '潜空间',
    IMAGE: '图像',
    VIDEO: '视频',
    DEFAULT: '输出',
  };

  const isMediaOutputNode = (cls) => /^(?:SaveImage|PreviewImage|SaveAnimatedWEBP|VHS_VideoCombine)$/.test(String(cls || ''));

  const RAW_NODE_SKIP_KEYS_RE = /^(?:text|positive|negative|prompt|ckpt_name|unet_name|clip_name\d*|vae_name|lora_name|control_net_name|model_name|filename_prefix)$/i;
  function extractEditableRawNodeFields(graph) {
    if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return [];
    const entries = Object.entries(graph).sort((a, b) => {
      const na = Number(a[0]);
      const nb = Number(b[0]);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
      return String(a[0]).localeCompare(String(b[0]));
    });
    const out = [];
    for (const [nodeId, node] of entries) {
      if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') continue;
      const classType = String(node.class_type || '');
      const nodeTitle = String(node._meta?.title || classType || `节点 #${nodeId}`);
      for (const [key, val] of Object.entries(node.inputs)) {
        if (Array.isArray(val)) continue;
        let type = '';
        if (typeof val === 'boolean') type = 'boolean';
        else if (typeof val === 'number' && Number.isFinite(val)) type = 'number';
        else if (typeof val === 'string' && val.length <= 80 && !RAW_NODE_SKIP_KEYS_RE.test(key)) type = 'string';
        if (!type) continue;
        out.push({ nodeId: String(nodeId), nodeTitle, classType, key, value: val, type });
        if (out.length >= 80) return out;
      }
    }
    return out;
  }

  function inferComfyLinkType(inputKey = '', srcNode = null, srcSlot = 0) {
    const k = String(inputKey || '').toLowerCase();
    if (k.includes('model')) return 'MODEL';
    if (k.includes('clip')) return 'CLIP';
    if (k.includes('vae')) return 'VAE';
    if (k === 'positive' || k === 'negative' || k.includes('conditioning') || k.includes('guider')) return 'CONDITIONING';
    if (k.includes('latent') || k === 'samples') return 'LATENT';
    if (k.includes('image') || k === 'pixels') return 'IMAGE';
    if (k.includes('video')) return 'VIDEO';
    const cls = String(srcNode?.class_type || '');
    const slot = Number(srcSlot) || 0;
    if (cls === 'CheckpointLoaderSimple' || cls === 'LoraLoader') {
      if (slot === 0) return 'MODEL';
      if (slot === 1) return 'CLIP';
      if (slot === 2) return 'VAE';
    }
    if (/UnetLoader|UNETLoader|LoraLoaderModelOnly|ModelSampling/.test(cls)) return 'MODEL';
    if (/CLIPLoader/.test(cls)) return 'CLIP';
    if (/VAELoader/.test(cls)) return 'VAE';
    if (/CLIPTextEncode|FluxGuidance|Conditioning|LTXVConditioning|WanImageToVideo/.test(cls)) return 'CONDITIONING';
    if (/VAEDecode/.test(cls)) return 'IMAGE';
    if (/KSampler|Empty.*Latent|LatentUpscale/.test(cls)) return 'LATENT';
    return 'DEFAULT';
  }

  function extractNodeWidgets(node, cls) {
    const inp = node?.inputs || {};
    const out = [];
    if (/UnetLoader|UNETLoader|CheckpointLoader|CLIPLoader|VAELoader/.test(cls)) {
      const dualClip = (inp.clip_name1 || inp.clip_name2)
        ? [inp.clip_name1, inp.clip_name2].filter(Boolean).join(' + ')
        : '';
      const f = inp.unet_name || inp.ckpt_name || inp.clip_name || dualClip || inp.vae_name;
      if (f) out.push({ k: '模型', v: String(f) });
      if (inp.device === 'cpu') out.push({ k: '设备', v: 'CPU 32G 卸载' });
      return out;
    }
    if (/LoraLoader/.test(cls)) {
      if (inp.lora_name) out.push({ k: 'LoRA', v: String(inp.lora_name) });
      if (inp.strength_model != null) out.push({ k: '权重', v: Number(inp.strength_model).toFixed(2) });
      return out;
    }
    if (cls === 'CLIPTextEncode') {
      const txt = String(inp.text || '').trim();
      out.push({ k: '文本', v: txt ? txt.slice(0, 92) + (txt.length > 92 ? '…' : '') : '(空提示词)', isPrompt: true });
      return out;
    }
    if (/Empty.*Latent/.test(cls)) {
      if (inp.width && inp.height) out.push({ k: '画布', v: `${inp.width} × ${inp.height}` });
      if (inp.length) out.push({ k: '帧数', v: `${inp.length} 帧` });
      return out;
    }
    if (/LatentUpscale/.test(cls)) {
      if (inp.scale_by) out.push({ k: '倍率', v: `×${inp.scale_by}` });
      if (inp.upscale_method) out.push({ k: '算法', v: String(inp.upscale_method) });
      return out;
    }
    if (cls === 'KSampler') {
      const cfgDisp = inp.cfg != null && Number.isFinite(Number(inp.cfg))
        ? Math.round(Number(inp.cfg) * 10) / 10
        : (inp.cfg ?? '?');
      out.push({ k: '采样', v: `${inp.steps || '?'} 步 · CFG ${cfgDisp}` });
      if (inp.sampler_name) out.push({ k: '算法', v: `${inp.sampler_name}${inp.scheduler ? ' / ' + inp.scheduler : ''}` });
      if (inp.denoise != null && Number(inp.denoise) < 1) out.push({ k: '去噪', v: String(inp.denoise) });
      return out;
    }
    if (cls === 'VAEDecodeTiled') {
      out.push({ k: '解码', v: `Tiled 分块 (${inp.tile_size || 512}px)` });
      return out;
    }
    if (isMediaOutputNode(cls)) {
      if (inp.filename_prefix) out.push({ k: '前缀', v: String(inp.filename_prefix) });
      if (inp.frame_rate) out.push({ k: '帧率', v: `${inp.frame_rate} fps` });
      return out;
    }
    for (const [k, v] of Object.entries(inp)) {
      if (Array.isArray(v) || v == null || typeof v === 'object') continue;
      const sv = String(v).trim();
      if (!sv) continue;
      out.push({ k, v: sv.slice(0, 38) });
      if (out.length >= 3) break;
    }
    return out;
  }

  function estimateComfyNodeHeight(n, mediaAspect = 1.2) {
    const portRows = Math.max(n.inPorts.length, n.outPorts.length, 1);
    const widgetH = n.widgets.reduce((acc, w) => acc + (w.isPrompt ? 38 : 15), 0);
    const mediaH = isMediaOutputNode(n.classType) ? Math.round(Math.min(152, Math.max(104, 110 * Math.min(mediaAspect, 1.3)))) : 0;
    const raw = 30 + portRows * 16 + (n.widgets.length ? widgetH + 6 : 2) + (mediaH ? mediaH + 6 : 0);
    return Math.ceil(raw / 8) * 8;
  }

  function comfyNodeLaneRank(n, negativeTargets) {
    const cls = n.classType || '';
    const title = String(n.title || '');
    if (/UnetLoader|UNETLoader|CheckpointLoader|LoraLoader|ModelSampling/.test(cls)) return 0;
    if (/CLIPLoader/.test(cls)) return 1;
    if (/VAELoader/.test(cls)) return 6;
    if (/Empty.*Latent|LoadImage/.test(cls)) return 5;
    if (cls === 'CLIPTextEncode') {
      if (negativeTargets.has(n.id) || /负向|negative/i.test(title)) return 3;
      return 2;
    }
    if (/ConditioningZeroOut/.test(cls)) return 3;
    if (/FluxGuidance|LTXVConditioning|CLIP/.test(cls)) return 2;
    if (/KSampler|LatentUpscale|WanImageToVideo/.test(cls)) return 2.5;
    if (/VAEDecode/.test(cls) || isMediaOutputNode(cls)) return 3;
    return 4;
  }

  function buildComfyGraphModel(wf) {
    const snap8 = (v) => Math.round(v / 8) * 8;
    const isLoraCls = (cls) => /LoraLoader/.test(String(cls || ''));
    const graph = wf?.graph || {};
    const stageById = new Map((wf?.stages || []).map((s) => [String(s.id), s]));
    const nodesMap = new Map();

    for (const [rawId, rawNode] of Object.entries(graph)) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const id = String(rawId);
      const cls = String(rawNode.class_type || '');
      const st = stageById.get(id);
      const group = st?.group || (isMediaOutputNode(cls) ? 'output' : 'other');
      nodesMap.set(id, {
        id,
        classType: cls,
        title: rawNode._meta?.title || st?.title || cls,
        group,
        managedLora: Boolean(rawNode._meta?.agentchatManagedLora || st?.managedLora),
        inPorts: [],
        outPorts: new Map(), // slot -> { slot, type, color, label }
        widgets: extractNodeWidgets(rawNode, cls),
        width: isMediaOutputNode(cls) ? 208 : (isLoraCls(cls) ? 168 : 184),
        x: 0,
        y: 0,
        estH: 96,
        col: 0,
        laneRank: 4,
        loraRack: null,
      });
    }

    const edges = [];
    const negativeTargets = new Set();
    for (const [id, node] of nodesMap.entries()) {
      const rawInputs = graph[id]?.inputs || {};
      for (const [key, val] of Object.entries(rawInputs)) {
        if (!Array.isArray(val) || val.length < 2) continue;
        const fromId = String(val[0]);
        if (!nodesMap.has(fromId)) continue;
        if (key === 'negative') negativeTargets.add(fromId);
        const fromSlot = Number(val[1]) || 0;
        const fromNode = nodesMap.get(fromId);
        const type = inferComfyLinkType(key, graph[fromId], fromSlot);
        const color = CS_PORT_COLORS[type] || CS_PORT_COLORS.DEFAULT;
        node.inPorts.push({ key, fromId, fromSlot, type, color, label: CS_PORT_LABELS[key] || key });
        if (!fromNode.outPorts.has(fromSlot)) {
          fromNode.outPorts.set(fromSlot, {
            slot: fromSlot,
            type,
            color,
            label: CS_PORT_LABELS[type] || type,
          });
        }
        edges.push({ id: `${fromId}:${fromSlot}->${id}:${key}`, fromId, fromSlot, toId: id, toKey: key, type, color, colDiff: 1, isRackWrap: false });
      }
    }

    const nodes = [...nodesMap.values()].map((n) => ({
      ...n,
      laneRank: comfyNodeLaneRank(n, negativeTargets),
      outPorts: [...n.outPorts.values()].sort((a, b) => a.slot - b.slot),
    }));

    const consumersById = new Map();
    for (const e of edges) {
      if (!consumersById.has(e.fromId)) consumersById.set(e.fromId, []);
      consumersById.get(e.fromId).push(e.toId);
    }

    // Detect linear LoRA chains >= 3 nodes so long stacks arrange into a compact architectural matrix
    const loraModelParent = new Map();
    const loraNextCandidates = new Map();
    for (const n of nodes) {
      if (!isLoraCls(n.classType)) continue;
      const modelIn = n.inPorts.find((p) => p.key === 'model');
      if (modelIn && isLoraCls(nodesMap.get(modelIn.fromId)?.classType)) {
        loraModelParent.set(n.id, modelIn.fromId);
        if (!loraNextCandidates.has(modelIn.fromId)) loraNextCandidates.set(modelIn.fromId, []);
        loraNextCandidates.get(modelIn.fromId).push(n.id);
      }
    }

    const racks = [];
    const rackByNodeId = new Map();
    const visitedLora = new Set();
    for (const n of nodes) {
      if (!isLoraCls(n.classType) || visitedLora.has(n.id) || loraModelParent.has(n.id)) continue;
      const chain = [n.id];
      visitedLora.add(n.id);
      let cur = n.id;
      while (true) {
        const nexts = loraNextCandidates.get(cur) || [];
        if (nexts.length !== 1) break;
        const nxt = nexts[0];
        if (visitedLora.has(nxt)) break;
        const curUniqueCons = new Set(consumersById.get(cur) || []);
        if (curUniqueCons.size !== 1 || !curUniqueCons.has(nxt)) break;
        chain.push(nxt);
        visitedLora.add(nxt);
        cur = nxt;
      }
      if (chain.length >= 3) {
        const rackCols = chain.length <= 6 ? 2 : (chain.length <= 9 ? 2 : 3);
        const rackRows = Math.ceil(chain.length / rackCols);
        const rack = {
          chainId: `rack-${racks.length}`,
          nodeIds: chain,
          memberSet: new Set(chain),
          indexById: new Map(chain.map((nid, idx) => [nid, idx])),
          cols: rackCols,
          rows: rackRows,
          baseCol: 1,
          minRowH: 0,
        };
        racks.push(rack);
        for (const cid of chain) rackByNodeId.set(cid, rack);
      }
    }

    // Topological column assignment with collapsed LoRA rack columns
    const colOf = new Map(nodes.map((n) => [n.id, 0]));
    for (let pass = 0; pass < nodes.length + 2; pass += 1) {
      let changed = false;
      for (const rack of racks) {
        let base = 0;
        for (const cid of rack.nodeIds) {
          const nd = nodesMap.get(cid);
          for (const inp of nd.inPorts) {
            if (!rack.memberSet.has(inp.fromId)) {
              base = Math.max(base, (colOf.get(inp.fromId) || 0) + 1);
            }
          }
        }
        if (base !== rack.baseCol) {
          rack.baseCol = base;
          changed = true;
        }
        for (let idx = 0; idx < rack.nodeIds.length; idx += 1) {
          const cid = rack.nodeIds[idx];
          const targetCol = rack.baseCol + (idx % rack.cols);
          if (colOf.get(cid) !== targetCol) {
            colOf.set(cid, targetCol);
            changed = true;
          }
        }
      }
      for (const e of edges) {
        const fromRack = rackByNodeId.get(e.fromId);
        const toRack = rackByNodeId.get(e.toId);
        if (fromRack && toRack === fromRack) continue;
        const next = fromRack
          ? (fromRack.baseCol + fromRack.cols)
          : ((colOf.get(e.fromId) || 0) + 1);
        if (next > (colOf.get(e.toId) || 0)) {
          colOf.set(e.toId, next);
          changed = true;
        }
      }
      if (!changed) break;
    }

    // Pull ONLY VAELoader beside its VAE consumer
    for (const n of nodes) {
      if (n.inPorts.length === 0 && /VAELoader/.test(n.classType)) {
        const cons = consumersById.get(n.id) || [];
        if (!cons.length) continue;
        const minConsCol = Math.min(...cons.map((cid) => colOf.get(cid) ?? 1));
        if (minConsCol >= 2) colOf.set(n.id, minConsCol - 1);
      }
    }

    for (const n of nodes) {
      n.col = colOf.get(n.id) || 0;
      const rack = rackByNodeId.get(n.id);
      if (rack) {
        const idx = rack.indexById.get(n.id);
        n.loraRack = {
          chainId: rack.chainId,
          idx,
          row: Math.floor(idx / rack.cols),
          col: idx % rack.cols,
          cols: rack.cols,
          rows: rack.rows,
          total: rack.nodeIds.length,
        };
      }
    }
    for (const e of edges) {
      e.colDiff = (colOf.get(e.toId) || 0) - (colOf.get(e.fromId) || 0);
      const fr = rackByNodeId.get(e.fromId);
      const tr = rackByNodeId.get(e.toId);
      if (fr && tr === fr) {
        const fIdx = fr.indexById.get(e.fromId);
        const tIdx = fr.indexById.get(e.toId);
        e.isRackWrap = Math.floor(tIdx / fr.cols) > Math.floor(fIdx / fr.cols);
      }
    }

    const mediaAspect = Number(wf?.params?.width || 1024) && Number(wf?.params?.height || 1024)
      ? Number(wf.params.height || 1024) / Math.max(256, Number(wf.params.width || 1024))
      : 1.2;
    for (const n of nodes) {
      n.estH = estimateComfyNodeHeight(n, mediaAspect);
    }

    const cols = new Map();
    for (const n of nodes) {
      if (!cols.has(n.col)) cols.set(n.col, []);
      cols.get(n.col).push(n);
    }
    const sortedColKeys = [...cols.keys()].sort((a, b) => a - b);

    const COL_GAP = 32;
    const ROW_GAP = 14;
    const RACK_ROW_GAP = 14;
    const PAD_X = 20;
    const PAD_Y = 44; // Top headroom for parallel overhead architectural bus lanes

    const colX = new Map();
    let xCursor = PAD_X;
    for (const c of sortedColKeys) {
      const arr = cols.get(c);
      const colW = Math.max(...arr.map((n) => n.width));
      colX.set(c, snap8(xCursor));
      xCursor += colW + COL_GAP;
    }

    const yOrderHint = new Map();
    for (const c of sortedColKeys) {
      const arr = cols.get(c);
      arr.sort((a, b) => {
        if (a.loraRack && b.loraRack && a.loraRack.chainId === b.loraRack.chainId) {
          return a.loraRack.row - b.loraRack.row;
        }
        if (a.laneRank !== b.laneRank) return a.laneRank - b.laneRank;
        if (c > 0) {
          const avgParentY = (node) => {
            const ys = node.inPorts.map((p) => yOrderHint.get(p.fromId)).filter((v) => v != null);
            return ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : 1e6;
          };
          const dy = avgParentY(a) - avgParentY(b);
          if (Math.abs(dy) > 1) return dy;
        }
        return (Number(a.id) || 0) - (Number(b.id) || 0);
      });
      let cursor = 0;
      for (const n of arr) {
        yOrderHint.set(n.id, cursor + n.estH / 2);
        cursor += n.estH + ROW_GAP;
      }
    }

    let maxBottom = PAD_Y + 260;

    if (racks.length > 0) {
      // Lay out LoRA rack blocks in strict aligned grid rows, then center downstream pipeline cleanly
      let rackCursorY = PAD_Y;
      for (const rack of racks) {
        const rackStartY = rackCursorY;
        for (let r = 0; r < rack.rows; r += 1) {
          const rowNodes = rack.nodeIds
            .map((id) => nodes.find((n) => n.id === id))
            .filter((n) => n && n.loraRack && n.loraRack.row === r);
          const rowH = Math.max(80, ...rowNodes.map((n) => n.estH));
          for (const n of rowNodes) {
            n.x = colX.get(n.col);
            n.y = snap8(rackCursorY);
            maxBottom = Math.max(maxBottom, n.y + n.estH);
          }
          rackCursorY += rowH + (r < rack.rows - 1 ? RACK_ROW_GAP : ROW_GAP);
        }
        rack.topY = rackStartY;
        rack.bottomY = rackCursorY - ROW_GAP;
      }

      const mainRack = racks[0];
      const rackMidY = (mainRack.topY + mainRack.bottomY) / 2;
      const maxRackCol = Math.max(...racks.map((rk) => rk.baseCol + rk.cols - 1));

      for (const c of sortedColKeys) {
        const nonRackNodes = (cols.get(c) || []).filter((n) => !n.loraRack);
        if (!nonRackNodes.length) continue;

        const rackOccupants = (cols.get(c) || []).filter((n) => n.loraRack);
        if (rackOccupants.length > 0) {
          let yC = snap8(Math.max(...rackOccupants.map((n) => n.y + n.estH)) + ROW_GAP);
          for (const n of nonRackNodes) {
            n.x = colX.get(n.col);
            n.y = snap8(yC);
            yC += n.estH + ROW_GAP;
            maxBottom = Math.max(maxBottom, n.y + n.estH);
          }
          continue;
        }

        const totalH = nonRackNodes.reduce((s, n) => s + n.estH, 0) + Math.max(0, nonRackNodes.length - 1) * ROW_GAP;
        let yC = c > maxRackCol
          ? snap8(Math.max(PAD_Y, rackMidY - totalH / 2))
          : PAD_Y;
        for (const n of nonRackNodes) {
          n.x = colX.get(n.col);
          n.y = snap8(yC);
          yC += n.estH + ROW_GAP;
          maxBottom = Math.max(maxBottom, n.y + n.estH);
        }
      }
    } else {
      // Disciplined alignment for workflows without long LoRA chains (0..2 LoRAs)
      const col0 = cols.get(0) || [];
      const col0ModelH = col0.filter((n) => n.laneRank === 0).reduce((s, n) => s + n.estH + ROW_GAP, 0);
      const topLaneNodes = nodes.filter((n) => n.laneRank === 0 && n.col > 0);
      const topBandH = Math.max(
        col0ModelH,
        ...topLaneNodes.map((n) => n.estH + ROW_GAP),
        0,
      );
      const spineY = snap8(PAD_Y + topBandH);

      // Estimate typical spine height so columns after Loaders center cleanly along a single axis
      const spineColHeights = [];
      for (const c of sortedColKeys) {
        const arr = (cols.get(c) || []).filter((n) => n.laneRank > 0);
        if (c > 0 && arr.length) {
          spineColHeights.push(arr.reduce((s, n) => s + n.estH, 0) + Math.max(0, arr.length - 1) * ROW_GAP);
        }
      }
      const refBandH = spineColHeights.length ? Math.max(...spineColHeights) : 220;
      const spineMidY = spineY + refBandH / 2;

      for (const c of sortedColKeys) {
        const arr = cols.get(c);
        const topNodes = arr.filter((n) => n.laneRank === 0);
        const bodyNodes = arr.filter((n) => n.laneRank > 0);
        let yTop = PAD_Y;
        for (const n of topNodes) {
          n.x = colX.get(n.col);
          n.y = snap8(yTop);
          yTop += n.estH + ROW_GAP;
          maxBottom = Math.max(maxBottom, n.y + n.estH);
        }
        const bodyTotalH = bodyNodes.reduce((s, n) => s + n.estH, 0) + Math.max(0, bodyNodes.length - 1) * ROW_GAP;
        let yBody = c === 0
          ? snap8(Math.max(yTop, spineY))
          : snap8(Math.max(yTop, c >= 2 ? (spineMidY - bodyTotalH / 2) : spineY));
        for (const n of bodyNodes) {
          n.x = colX.get(n.col);
          n.y = snap8(yBody);
          yBody += n.estH + ROW_GAP;
          maxBottom = Math.max(maxBottom, n.y + n.estH);
        }
      }
    }

    return { nodes, edges, width: snap8(xCursor + PAD_X), height: snap8(maxBottom + PAD_Y) };
  }

  function syncGraphExecutionState(job) {
    const nodesRoot = document.getElementById('cs-graph-nodes');
    const wiresSvg = document.getElementById('cs-graph-wires');
    const curWfId = currentWorkflow()?.id || '';
    const sameWf = Boolean(job && (!curWfId || !job.workflowId || job.workflowId === curWfId));
    const running = Boolean(sameWf && job.status === 'running');
    const queued = Boolean(sameWf && job.status === 'queued');
    const activeNodeId = running ? String(job.progress?.node || '') : '';
    const doneSet = new Set(sameWf && Array.isArray(job?.completedNodes) ? job.completedNodes.map(String) : []);
    const pct = Number(job?.progress?.percent || 0);
    const val = Number(job?.progress?.value || 0);
    const max = Number(job?.progress?.max || 0);

    if (nodesRoot) {
      nodesRoot.querySelectorAll('.cs-node').forEach((nodeEl) => {
        const nid = String(nodeEl.dataset.nodeId || '');
        const isExec = running && activeNodeId && nid === activeNodeId;
        const isDone = (running || (sameWf && job?.status === 'completed')) && doneSet.has(nid) && !isExec;
        const isWaiting = running && !isExec && !isDone;
        nodeEl.classList.toggle('is-executing', isExec);
        nodeEl.classList.toggle('is-done', isDone);
        nodeEl.classList.toggle('is-waiting', isWaiting);

        let badge = nodeEl.querySelector('.cs-node-exec-badge');
        if (isExec || isDone) {
          if (!badge) {
            const head = nodeEl.querySelector('.cs-node-head');
            if (head) {
              badge = document.createElement('span');
              badge.className = 'cs-node-exec-badge';
              head.appendChild(badge);
            }
          }
          if (badge) {
            badge.classList.toggle('is-done', isDone);
            badge.textContent = isDone
              ? '✓'
              : (max > 0 ? `${val}/${max} · ${pct}%` : '运行中');
          }
        } else if (badge) {
          badge.remove();
        }

        let bar = nodeEl.querySelector('.cs-node-exec-bar');
        if (isExec) {
          if (!bar) {
            bar = document.createElement('div');
            bar.className = 'cs-node-exec-bar';
            bar.innerHTML = '<i></i>';
            nodeEl.appendChild(bar);
          }
          const inner = bar.querySelector('i');
          if (inner) inner.style.width = `${max > 0 ? pct : 35}%`;
        } else if (bar) {
          bar.remove();
        }
      });
    }

    if (wiresSvg) {
      wiresSvg.querySelectorAll('.cs-wire-group').forEach((g) => {
        const from = String(g.dataset.from || '');
        const to = String(g.dataset.to || '');
        const isFlowing = running && activeNodeId && to === activeNodeId;
        const isTraveled = running && doneSet.has(from) && (doneSet.has(to) || to === activeNodeId);
        const isPending = running && !isFlowing && !isTraveled;
        g.classList.toggle('is-flowing', isFlowing);
        g.classList.toggle('is-traveled', isTraveled);
        g.classList.toggle('is-pending', isPending);
      });
    }

    const computeJobProgressSnapshot = (j) => {
      const runningJ = j?.status === 'running';
      const queuedJ = j?.status === 'queued';
      const valJ = Number(j?.progress?.value || 0);
      const maxJ = Number(j?.progress?.max || 0);
      const pctJ = Number(j?.progress?.percent || 0);
      const bt = Math.max(1, Number(j?.batchTotal) || 1);
      const bc = Math.max(0, Number(j?.batchCurrent) || 0);
      const bDone = Math.max(0, Number(j?.batchCompleted) || 0);
      const st = Math.max(1, Number(j?.videoSegmentTotal) || 1);
      const sc = Math.max(0, Number(j?.videoSegmentCurrent) || 0);
      const batchPrefix = bt > 1 ? `连抽 ${Math.max(1, bc)}/${bt} · ` : '';
      const segPrefix = st > 1 ? `第 ${Math.max(1, sc)}/${st} 段 · ` : '';
      const draftTag = j?.fastDraft ? '极速 ' : '';
      const statusText = runningJ
        ? `${batchPrefix}${segPrefix}${draftTag}正在生成${j.attempt > 1 ? ` (重试 ${j.attempt}/${j.maxAttempts || 3})` : ''}`
        : (queuedJ
          ? (st > 1 ? `排队等待 ${st} 段长视频…` : (bt > 1 ? `排队等待连抽 (${bt} 张)…` : '排队等待本机 GPU…'))
          : (j?.status === 'completed'
            ? (bt > 1 ? `连抽完成 (${bDone}/${bt} 张)` : (st > 1 ? `${st} 段长视频完成` : '生成完成'))
            : (j?.status === 'cancelled' ? '已取消' : '生成失败')));
      const overallPct = j?.status === 'completed'
        ? 100
        : (st > 1 && runningJ
          ? Math.min(99, Math.max(2, Math.round((((Math.max(1, sc) - 1) + (pctJ / 100)) / st) * 100)))
          : (bt > 1 && runningJ
            ? Math.min(100, Math.round((((Math.max(1, bc) - 1) + (pctJ / 100)) / bt) * 100))
            : pctJ));
      const seedPart = j?.currentSeed ? ` · Seed ${j.currentSeed}` : '';
      const detailText = `${j?.progress?.nodeTitle || (queuedJ ? '排队等待 GPU…' : '准备中…')}${maxJ ? ` (${valJ}/${maxJ} · ${pctJ}%)` : ''}${seedPart}`;
      return { runningJ, queuedJ, bt, bc, bDone, st, sc, statusText, overallPct, detailText, pctJ };
    };

    const snap = computeJobProgressSnapshot(job);
    const box = document.getElementById('cs-prog-box');
    if (box && sameWf) {
      const statusEl = document.getElementById('cs-prog-status');
      const lblEl = document.getElementById('cs-prog-label');
      const fillEl = document.getElementById('cs-prog-fill');
      if (statusEl) statusEl.textContent = snap.statusText;
      if (lblEl) lblEl.textContent = snap.detailText;
      if (fillEl) fillEl.style.width = `${snap.overallPct}%`;
      const pips = box.querySelectorAll('.cs-batch-pip');
      pips.forEach((pip, idx) => {
        if (snap.st > 1) {
          pip.classList.toggle('is-done', idx < Math.max(0, snap.sc - 1));
          pip.classList.toggle('is-active', snap.runningJ && idx === Math.max(0, snap.sc - 1));
        } else {
          pip.classList.toggle('is-done', idx < snap.bDone);
          pip.classList.toggle('is-active', snap.runningJ && idx === (Math.max(1, snap.bc) - 1) && idx >= snap.bDone);
        }
      });
      const counterEl = document.getElementById('cs-batch-counter');
      if (counterEl) counterEl.textContent = snap.st > 1 ? `${Math.max(1, snap.sc)}/${snap.st} 段` : `${snap.bDone}/${snap.bt} 张`;
    }

    const sideBox = document.getElementById('cs-side-prog-box');
    if (sideBox && (!sideBox.dataset.jobId || sideBox.dataset.jobId === String(job?.id || ''))) {
      sideBox.classList.toggle('is-running', snap.runningJ);
      const sStatus = document.getElementById('cs-side-prog-status');
      const sPct = document.getElementById('cs-side-prog-pct');
      const sDetail = document.getElementById('cs-side-prog-detail');
      const sFill = document.getElementById('cs-side-prog-fill');
      if (sStatus) sStatus.textContent = snap.statusText;
      if (sPct) sPct.textContent = `${snap.overallPct}%`;
      if (sDetail) sDetail.textContent = snap.detailText;
      if (sFill) sFill.style.width = `${snap.overallPct}%`;
      sideBox.querySelectorAll('.cs-seg-pip').forEach((pip, idx) => {
        pip.classList.toggle('is-done', idx < Math.max(0, snap.sc - 1));
        pip.classList.toggle('is-active', snap.runningJ && idx === Math.max(0, snap.sc - 1));
      });
    }
  }

  function renderComfyGraphHtml(wf, job, graphModel) {
    const viewState = state.graphViewByWfId.get(wf.id);
    const nodeIdsSig = graphModel.nodes.map((n) => n.id).sort().join(',');
    const keepPos = viewState && viewState.customPositions && viewState.nodeIdsSig === nodeIdsSig;
    const bothCollapsed = state.leftCollapsed && state.rightCollapsed;
    const isJobForWf = job && (job.workflowId === wf.id || ['running', 'queued'].includes(job.status));
    const running = Boolean(isJobForWf && job.status === 'running');
    const completedForWf = (state.bootstrap?.jobs || []).find((j) => j.workflowId === wf.id && (j.outputs || []).length);
    const latestOutput = (completedForWf?.outputs || []).slice(-1)[0] || null;
    const runningNodeId = running ? String(job.progress?.node || '') : '';
    const doneSet = new Set(isJobForWf && Array.isArray(job?.completedNodes) ? job.completedNodes.map(String) : []);
    const pct = Number(job?.progress?.percent || 0);
    const val = Number(job?.progress?.value || 0);
    const max = Number(job?.progress?.max || 0);
    const dimW = Number(wf.params?.width || 1024);
    const dimH = Number(wf.params?.height || 1536);

    return `
      <div class="cs-graph-wrap">
        <div class="cs-graph-toolbar">
          <span class="cs-muted">${graphModel.nodes.length} 节点 · ${graphModel.edges.length} 连线</span>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <button type="button" class="cs-btn sm icon-only" id="cs-g-zout" title="缩小">−</button>
            <span class="cs-graph-zoom-val" id="cs-g-zoom">${Math.round((viewState?.scale || 1) * 100)}%</span>
            <button type="button" class="cs-btn sm icon-only" id="cs-g-zin" title="放大">+</button>
            <button type="button" class="cs-btn sm" id="cs-g-fit" title="自动缩放居中全部节点">适应画布</button>
            <button type="button" class="cs-btn sm" id="cs-g-reset" title="恢复默认自动排版">重置排版</button>
            <button type="button" class="cs-btn sm ${bothCollapsed ? 'lavender' : ''}" id="cs-g-expand" title="${bothCollapsed ? '恢复左右侧栏' : '收起左右侧栏，全屏查看节点连线'}">${csIcon(bothCollapsed ? 'minimize' : 'maximize', 12)}<span>${bothCollapsed ? '恢复三栏' : '大画布'}</span></button>
          </div>
        </div>
        <div class="cs-graph-viewport" id="cs-graph-viewport">
          <div class="cs-graph-stage" id="cs-graph-stage">
            <svg class="cs-graph-wires" id="cs-graph-wires" width="4000" height="4000"></svg>
            <div class="cs-graph-nodes" id="cs-graph-nodes">
              ${graphModel.nodes.map((n) => {
                const pos = keepPos && viewState.positions?.get(n.id) ? viewState.positions.get(n.id) : { x: n.x, y: n.y };
                const isExec = running && runningNodeId && runningNodeId === n.id;
                const isDone = (running || (isJobForWf && job?.status === 'completed')) && doneSet.has(n.id) && !isExec;
                const isWaiting = running && !isExec && !isDone;
                const isSelected = viewState?.selectedNodeId === n.id;
                let mediaHtml = '';
                if (isMediaOutputNode(n.classType)) {
                  if (isJobForWf && job.status === 'running' && job.previewDataUrl) {
                    mediaHtml = `<div class="cs-node-media"><img src="${esc(job.previewDataUrl)}" data-live-preview="1" alt="实时去噪预览"><span class="cs-node-media-badge is-live">实时预览</span></div>`;
                  } else if (latestOutput) {
                    mediaHtml = `<div class="cs-node-media"><div class="cs-node-media-slot" data-out-url="${esc(latestOutput.url)}" data-out-kind="${esc(latestOutput.kind)}"><span class="cs-muted">载入成品中…</span></div></div>`;
                  } else {
                    mediaHtml = `
                      <div class="cs-node-media">
                        <div class="cs-node-media-empty">
                          ${csIcon(wf.kind === 'video' ? 'film' : 'image', 22)}
                          <span>${esc(dimW)} × ${esc(dimH)}</span>
                          <small>运行后在此预览成品</small>
                        </div>
                      </div>
                    `;
                  }
                }
                const execBadgeHtml = isDone
                  ? '<span class="cs-node-exec-badge is-done">✓</span>'
                  : (isExec ? `<span class="cs-node-exec-badge">${max > 0 ? `${val}/${max} · ${pct}%` : '运行中'}</span>` : '');
                return `
                  <div class="cs-node ${n.group === 'lora' ? 'is-lora' : ''} ${isExec ? 'is-executing' : ''} ${isDone ? 'is-done' : ''} ${isWaiting ? 'is-waiting' : ''} ${isSelected ? 'is-selected' : ''}"
                       data-node-id="${esc(n.id)}"
                       data-group="${esc(n.group)}"
                       style="left:${Math.round(pos.x)}px;top:${Math.round(pos.y)}px;width:${n.width}px;">
                    <div class="cs-node-head" data-group="${esc(n.group)}">
                      <span class="cs-node-dot"></span>
                      <span class="cs-node-title" title="${esc(`${n.title} (${n.classType})`)}">${esc(n.title)}</span>
                      <span class="cs-node-id">#${esc(n.id)}</span>
                      ${execBadgeHtml}
                    </div>
                    ${(n.inPorts.length || n.outPorts.length) ? `
                      <div class="cs-node-ports">
                        <div class="cs-ports-in">
                          ${n.inPorts.map((p) => `
                            <div class="cs-port-row is-in">
                              <span class="cs-port-dot" data-port-in="${esc(n.id)}:${esc(p.key)}" style="--p-color:${p.color}" title="输入 · ${esc(p.type)}"></span>
                              <span class="cs-port-label">${esc(p.label)}</span>
                            </div>
                          `).join('')}
                        </div>
                        <div class="cs-ports-out">
                          ${n.outPorts.map((p) => `
                            <div class="cs-port-row is-out">
                              <span class="cs-port-label">${esc(p.label)}</span>
                              <span class="cs-port-dot" data-port-out="${esc(n.id)}:${p.slot}" style="--p-color:${p.color}" title="输出 · ${esc(p.type)}"></span>
                            </div>
                          `).join('')}
                        </div>
                      </div>
                    ` : ''}
                    ${n.widgets.length ? `
                      <div class="cs-node-widgets">
                        ${n.widgets.map((w) => w.isPrompt
                          ? `<div class="cs-widget-prompt" title="${esc(w.v)}">${esc(w.v)}</div>`
                          : `<div class="cs-widget-row"><span>${esc(w.k)}</span><b title="${esc(w.v)}">${esc(w.v)}</b></div>`).join('')}
                      </div>
                    ` : ''}
                    ${mediaHtml}
                    ${isExec ? `<div class="cs-node-exec-bar"><i style="width:${max > 0 ? pct : 35}%"></i></div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          </div>
          <div class="cs-graph-hint">拖动画布 · 滚轮缩放 · 点击节点查看连线</div>
        </div>
      </div>
    `;
  }

  function mountComfyGraph(root, wf, graphModel) {
    const viewport = $('#cs-graph-viewport', root);
    const stage = $('#cs-graph-stage', root);
    const wiresSvg = $('#cs-graph-wires', root);
    const nodesEl = $('#cs-graph-nodes', root);
    const zoomLabel = $('#cs-g-zoom', root);
    if (!viewport || !stage || !wiresSvg || !nodesEl) return;

    const nodeIdsSig = graphModel.nodes.map((n) => n.id).sort().join(',');
    let vs = state.graphViewByWfId.get(wf.id);
    if (!vs) {
      vs = { positions: new Map(), nodeIdsSig: '', customPositions: false, scale: 1, tx: 16, ty: 16, initialized: false, selectedNodeId: '' };
      state.graphViewByWfId.set(wf.id, vs);
    }
    if (!vs.customPositions || vs.nodeIdsSig !== nodeIdsSig) {
      const prevPos = vs.positions;
      const nextPos = new Map();
      for (const n of graphModel.nodes) {
        if (vs.customPositions && prevPos.has(n.id)) nextPos.set(n.id, prevPos.get(n.id));
        else nextPos.set(n.id, { x: n.x, y: n.y });
      }
      vs.positions = nextPos;
      vs.nodeIdsSig = nodeIdsSig;
    }

    const applyTransform = () => {
      stage.style.transform = `translate(${vs.tx.toFixed(1)}px, ${vs.ty.toFixed(1)}px) scale(${vs.scale})`;
      if (zoomLabel) zoomLabel.textContent = `${Math.round(vs.scale * 100)}%`;
    };

    const applyHighlight = (focusId) => {
      const activeId = focusId || vs.selectedNodeId || '';
      wiresSvg.querySelectorAll('.cs-wire-group').forEach((g) => {
        if (!activeId) {
          g.classList.remove('is-hl', 'is-dim');
          return;
        }
        const match = g.dataset.from === activeId || g.dataset.to === activeId;
        g.classList.toggle('is-hl', match);
        g.classList.toggle('is-dim', !match);
      });
    };

    const buildOrthoPath = (pts, radius = 6) => {
      if (!pts || !pts.length) return '';
      const cleaned = [pts[0]];
      for (let i = 1; i < pts.length; i += 1) {
        const prev = cleaned[cleaned.length - 1];
        const cur = pts[i];
        if (Math.hypot(cur.x - prev.x, cur.y - prev.y) > 0.6) cleaned.push(cur);
      }
      if (cleaned.length <= 2) {
        const end = cleaned[1] || cleaned[0];
        return `M ${cleaned[0].x.toFixed(1)} ${cleaned[0].y.toFixed(1)} L ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
      }
      let d = `M ${cleaned[0].x.toFixed(1)} ${cleaned[0].y.toFixed(1)}`;
      for (let i = 1; i < cleaned.length - 1; i += 1) {
        const p0 = cleaned[i - 1];
        const p1 = cleaned[i];
        const p2 = cleaned[i + 1];
        const dx1 = p1.x - p0.x;
        const dy1 = p1.y - p0.y;
        const dx2 = p2.x - p1.x;
        const dy2 = p2.y - p1.y;
        const len1 = Math.hypot(dx1, dy1);
        const len2 = Math.hypot(dx2, dy2);
        const rr = Math.min(radius, len1 * 0.45, len2 * 0.45);
        if (rr < 1) {
          d += ` L ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
          continue;
        }
        const ax = p1.x - (dx1 / len1) * rr;
        const ay = p1.y - (dy1 / len1) * rr;
        const bx = p1.x + (dx2 / len2) * rr;
        const by = p1.y + (dy2 / len2) * rr;
        d += ` L ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${bx.toFixed(1)} ${by.toFixed(1)}`;
      }
      const last = cleaned[cleaned.length - 1];
      d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
      return d;
    };

    const drawWires = () => {
      const scale = vs.scale || 1;
      const outCenters = new Map();
      const inCenters = new Map();
      const nodeBoxes = [];
      const boxById = new Map();
      nodesEl.querySelectorAll('.cs-node').forEach((nodeEl) => {
        const nid = nodeEl.dataset.nodeId;
        const pos = vs.positions.get(nid);
        if (!pos) return;
        const nRect = nodeEl.getBoundingClientRect();
        if (!nRect.width) return;
        const box = {
          id: nid,
          x1: pos.x,
          y1: pos.y,
          x2: pos.x + nRect.width / scale,
          y2: pos.y + nRect.height / scale,
        };
        nodeBoxes.push(box);
        boxById.set(nid, box);
        nodeEl.querySelectorAll('[data-port-out]').forEach((dot) => {
          const dRect = dot.getBoundingClientRect();
          outCenters.set(dot.dataset.portOut, {
            x: pos.x + ((dRect.left + dRect.width / 2) - nRect.left) / scale,
            y: pos.y + ((dRect.top + dRect.height / 2) - nRect.top) / scale,
          });
        });
        nodeEl.querySelectorAll('[data-port-in]').forEach((dot) => {
          const dRect = dot.getBoundingClientRect();
          inCenters.set(dot.dataset.portIn, {
            x: pos.x + ((dRect.left + dRect.width / 2) - nRect.left) / scale,
            y: pos.y + ((dRect.top + dRect.height / 2) - nRect.top) / scale,
          });
        });
      });

      let topLaneIdx = 0;
      let botLaneIdx = 0;
      const gutterEdgeCount = new Map();

      const paths = [];
      for (const e of graphModel.edges) {
        const a = outCenters.get(`${e.fromId}:${e.fromSlot}`);
        const b = inCenters.get(`${e.toId}:${e.toKey}`);
        if (!a || !b) continue;
        const fromBox = boxById.get(e.fromId);
        const toBox = boxById.get(e.toId);
        const yMin = Math.min(a.y, b.y) - 8;
        const yMax = Math.max(a.y, b.y) + 8;

        let d;
        let isSkip = false;
        if (e.isRackWrap && fromBox && toBox) {
          const channelMidY = Math.round((fromBox.y2 + toBox.y1) / 2);
          const slotShift = (Number(e.fromSlot) || 0) === 0 ? -3 : 3;
          const xExit = a.x + (slotShift < 0 ? 10 : 15);
          const xEnter = b.x - (slotShift < 0 ? 10 : 15);
          const channelY = channelMidY + slotShift;
          d = buildOrthoPath([
            a,
            { x: xExit, y: a.y },
            { x: xExit, y: channelY },
            { x: xEnter, y: channelY },
            { x: xEnter, y: b.y },
            b,
          ], 5);
        } else {
          const isBackward = b.x <= a.x + 20;
          const spanMinX = Math.min(a.x, b.x) + (isBackward ? -8 : 12);
          const spanMaxX = Math.max(a.x, b.x) - (isBackward ? -8 : 12);
          const interBoxes = (e.colDiff >= 2 && (b.x - a.x) > 120) || isBackward
            ? nodeBoxes.filter((box) => box.id !== e.fromId && box.id !== e.toId && box.x2 > spanMinX && box.x1 < spanMaxX && box.y2 >= yMin && box.y1 <= yMax)
            : [];
          isSkip = interBoxes.length > 0 || isBackward;

          if (isSkip) {
            const refBoxes = interBoxes.length ? interBoxes : [fromBox, toBox].filter(Boolean);
            const minTop = Math.min(...refBoxes.map((bx) => bx.y1));
            const maxBot = Math.max(...refBoxes.map((bx) => bx.y2));
            const avgY = (a.y + b.y) / 2;
            const useBottom = (maxBot - avgY) < (avgY - minTop);
            const lane = useBottom ? botLaneIdx : topLaneIdx;
            if (useBottom) botLaneIdx += 1;
            else topLaneIdx += 1;
            const busY = useBottom
              ? (maxBot + 10 + lane * 7)
              : (minTop - 10 - lane * 7);
            const xOut = a.x + 10 + (lane % 4) * 4;
            const xIn = b.x - 10 - (lane % 4) * 4;
            d = buildOrthoPath([
              a,
              { x: xOut, y: a.y },
              { x: xOut, y: busY },
              { x: xIn, y: busY },
              { x: xIn, y: b.y },
              b,
            ], 6);
          } else if (Math.abs(a.y - b.y) <= 2) {
            d = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} L ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
          } else {
            const gutterKey = `${fromBox ? Math.round(fromBox.x2 / 24) : 0}:${toBox ? Math.round(toBox.x1 / 24) : 0}`;
            const seq = gutterEdgeCount.get(gutterKey) || 0;
            gutterEdgeCount.set(gutterKey, seq + 1);
            const baseMid = (fromBox && toBox && toBox.x1 > fromBox.x2 + 16)
              ? (fromBox.x2 + toBox.x1) / 2
              : (a.x + b.x) / 2;
            const offset = ((seq % 5) - 2) * 4;
            const minX = a.x + 8;
            const maxX = Math.max(minX + 2, b.x - 8);
            const stepX = Math.max(minX, Math.min(maxX, baseMid + offset));
            d = buildOrthoPath([
              a,
              { x: stepX, y: a.y },
              { x: stepX, y: b.y },
              b,
            ], 6);
          }
        }
        paths.push(
          `<g class="cs-wire-group ${isSkip ? 'is-skip' : ''}" data-from="${esc(e.fromId)}" data-to="${esc(e.toId)}">`
          + `<path class="cs-wire-casing" d="${d}" fill="none"/>`
          + `<path class="cs-wire-core" d="${d}" fill="none" style="stroke:${e.color}"/>`
          + `<path class="cs-wire-flow" d="${d}" fill="none" style="stroke:${e.color}"/>`
          + '</g>',
        );
      }
      wiresSvg.innerHTML = paths.join('');
      applyHighlight('');
      syncGraphExecutionState(state.activeJob);
    };

    const fitToViewport = () => {
      const vw = viewport.clientWidth;
      const vh = viewport.clientHeight;
      if (!vw || !vh) {
        requestAnimationFrame(() => { if (viewport.isConnected) fitToViewport(); });
        return;
      }
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      nodesEl.querySelectorAll('.cs-node').forEach((nodeEl) => {
        const pos = vs.positions.get(nodeEl.dataset.nodeId);
        if (!pos) return;
        const w = nodeEl.offsetWidth || 184;
        const h = nodeEl.offsetHeight || 96;
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        maxX = Math.max(maxX, pos.x + w);
        maxY = Math.max(maxY, pos.y + h);
      });
      if (!Number.isFinite(minX)) return;
      const skipCount = graphModel.edges.filter((e) => e.colDiff >= 2).length;
      const laneReserve = Math.min(40, Math.max(16, skipCount * 6 + 12));
      const adjMinY = minY - laneReserve;
      const adjMaxY = maxY + laneReserve;
      const bw = Math.max(120, maxX - minX);
      const bh = Math.max(120, adjMaxY - adjMinY);
      const padX = 22;
      const padY = 20;
      vs.scale = Math.max(0.25, Math.min(1.0, Math.min((vw - padX) / bw, (vh - padY) / bh)));
      vs.tx = Math.round((vw - bw * vs.scale) / 2 - minX * vs.scale);
      vs.ty = Math.round((vh - bh * vs.scale) / 2 - adjMinY * vs.scale);
      vs.initialized = true;
      applyTransform();
      drawWires();
    };

    const zoomAround = (factor, clientX, clientY) => {
      const rect = viewport.getBoundingClientRect();
      const px = clientX ?? (rect.left + rect.width / 2);
      const py = clientY ?? (rect.top + rect.height / 2);
      const lx = (px - rect.left - vs.tx) / vs.scale;
      const ly = (py - rect.top - vs.ty) / vs.scale;
      const nextScale = Math.max(0.28, Math.min(1.65, vs.scale * factor));
      vs.tx = px - rect.left - lx * nextScale;
      vs.ty = py - rect.top - ly * nextScale;
      vs.scale = nextScale;
      applyTransform();
      drawWires();
    };

    applyTransform();
    requestAnimationFrame(() => {
      if (!viewport.isConnected) return;
      if (!vs.initialized) fitToViewport();
      else drawWires();
    });

    // Hover & node drag
    nodesEl.querySelectorAll('.cs-node').forEach((nodeEl) => {
      const nid = nodeEl.dataset.nodeId;
      nodeEl.addEventListener('mouseenter', () => applyHighlight(nid));
      nodeEl.addEventListener('mouseleave', () => applyHighlight(''));
      nodeEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button, a, img, video, .cs-node-media-slot')) return;
        e.stopPropagation();
        vs.selectedNodeId = nid;
        nodesEl.querySelectorAll('.cs-node').forEach((n) => n.classList.toggle('is-selected', n === nodeEl));
        applyHighlight('');

        const startX = e.clientX;
        const startY = e.clientY;
        const startPos = { ...(vs.positions.get(nid) || { x: 0, y: 0 }) };
        let moved = false;
        const onMove = (ev) => {
          const dx = (ev.clientX - startX) / vs.scale;
          const dy = (ev.clientY - startY) / vs.scale;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
            moved = true;
            vs.customPositions = true;
          }
          const nx = Math.round(startPos.x + dx);
          const ny = Math.round(startPos.y + dy);
          vs.positions.set(nid, { x: nx, y: ny });
          nodeEl.style.left = `${nx}px`;
          nodeEl.style.top = `${ny}px`;
          drawWires();
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          if (!moved) drawWires();
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    });

    // Pan empty canvas
    viewport.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.cs-node')) return;
      vs.selectedNodeId = '';
      nodesEl.querySelectorAll('.cs-node.is-selected').forEach((n) => n.classList.remove('is-selected'));
      applyHighlight('');
      viewport.classList.add('is-panning');
      const startX = e.clientX;
      const startY = e.clientY;
      const baseTx = vs.tx;
      const baseTy = vs.ty;
      const onMove = (ev) => {
        vs.tx = baseTx + (ev.clientX - startX);
        vs.ty = baseTy + (ev.clientY - startY);
        applyTransform();
      };
      const onUp = () => {
        viewport.classList.remove('is-panning');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    viewport.addEventListener('wheel', (e) => {
      e.preventDefault();
      zoomAround(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX, e.clientY);
    }, { passive: false });

    $('#cs-g-zin', root)?.addEventListener('click', () => zoomAround(1.18));
    $('#cs-g-zout', root)?.addEventListener('click', () => zoomAround(1 / 1.18));
    $('#cs-g-fit', root)?.addEventListener('click', () => fitToViewport());
    $('#cs-g-expand', root)?.addEventListener('click', () => {
      const both = state.leftCollapsed && state.rightCollapsed;
      state.leftCollapsed = !both;
      state.rightCollapsed = !both;
      vs.initialized = false;
      renderBody();
    });
    $('#cs-g-reset', root)?.addEventListener('click', () => {
      vs.customPositions = false;
      vs.positions = new Map(graphModel.nodes.map((n) => [n.id, { x: n.x, y: n.y }]));
      nodesEl.querySelectorAll('.cs-node').forEach((nodeEl) => {
        const p = vs.positions.get(nodeEl.dataset.nodeId);
        if (p) {
          nodeEl.style.left = `${Math.round(p.x)}px`;
          nodeEl.style.top = `${Math.round(p.y)}px`;
        }
      });
      fitToViewport();
    });

    if (typeof ResizeObserver === 'function') {
      graphObserver?.disconnect();
      const ro = graphObserver = new ResizeObserver(() => {
        if (!viewport.isConnected) { ro.disconnect(); return; }
        drawWires();
      });
      nodesEl.querySelectorAll('.cs-node').forEach((nodeEl) => ro.observe(nodeEl));
    }
  }

  function renderOutputCardHtml(o, isHero = false, selectable = false, stage = false) {
    const exportedFilesMap = state.bootstrap?.exportedOutputs?.files || {};
    const exportDirPath = state.bootstrap?.exportedOutputs?.exportDir || '';
      const hasSeed = o.seed != null && Number.isFinite(Number(o.seed));
      const isJustArrived = state.justArrivedNames?.has(o.filename);
      const isImgOut = !outputMatchesDomain(o, true);
      const isSelectOn = Boolean(selectable && state.gallerySelectMode);
      const isSelected = isSelectOn && state.selectedOutputs.has(o.filename);
      const expInfo = exportedFilesMap[o.filename] || null;
      const isExported = Boolean(expInfo);
      const footTitle = hasSeed
        ? `${o.batchTotal > 1 ? `#${o.batchIndex} · ` : ''}Seed ${o.seed}`
        : o.filename;
      const refineTitle = isImgOut
        ? (o.draftMode
          ? '恢复原提示词，将草稿升级为全精度高清精绘'
          : '恢复原提示词并开启二阶段高清细化 / 提升采样步数，让五官线条与细节更清晰')
        : '2× 二次元超分去糊 + 32fps 丝滑补帧（仅 5~15 秒，<3GB 显存），专治模糊、脚趾糊与轻微撕裂';
      const downloadStyle = stage ? 'cs-download-main' : 'icon-only';
      const downloadText = stage ? '<span>下载原件</span>' : '';
      const dlBtnHtml = state.bootstrap?.localExecution
        ? `<button type="button" class="cs-btn sm ${downloadStyle} ${isExported ? 'is-toggled' : ''}" data-export-output="${esc(o.filename)}" title="${isExported ? `已下载至 ${esc(expInfo.savedPath || exportDirPath)}（若本地删除，点刷新后会自动恢复为未下载）；点击重新保存` : (isImgOut ? '下载原图到本地下载目录（自动记录已下载状态）' : '下载视频到本地下载目录（自动记录已下载状态）')}">${csIcon('download', 12)}${downloadText}</button>`
        : `<a class="cs-btn sm ${downloadStyle} cs-dl-link" download="${esc(o.filename)}" title="${isImgOut ? '下载原图' : '下载视频'}">${csIcon('download', 12)}${downloadText}</a>`;
      return `
        <div class="cs-output-card ${isHero ? 'is-hero' : ''} ${isJustArrived ? 'is-just-arrived' : ''} ${isSelectOn ? 'is-select-mode' : ''} ${isSelected ? 'is-selected' : ''}" data-out-url="${esc(o.url)}" data-out-kind="${esc(o.kind)}" data-out-name="${esc(o.filename)}" data-out-jobid="${esc(o.jobId || '')}" data-out-wf="${esc(o.jobName || '')}" data-out-wfid="${esc(o.wfId || '')}" data-out-seed="${hasSeed ? esc(o.seed) : ''}" data-out-draft="${o.draftMode ? '1' : '0'}" data-out-exported="${isExported ? '1' : '0'}">
          ${isSelectOn ? `<span class="cs-select-badge ${isSelected ? 'checked' : ''}" title="${isSelected ? '取消选中' : '选中此成品'}">${isSelected ? csIcon('check', 11) : ''}</span>` : ''}
          <div class="cs-media-slot" title="${isSelectOn ? '点击选中或取消选中' : (o.kind === 'video' ? '' : '点击查看大图预览')}">
            <span class="cs-muted">载入中…</span>
          </div>
          <div class="cs-output-foot">
            <span class="cs-output-name" title="${esc(`${o.jobName || ''} · ${o.filename}${hasSeed ? ` · Seed ${o.seed}` : ''}`)}">${esc(footTitle)}</span>
            ${isExported ? `<span class="cs-draft-pill" style="background:rgba(62,207,142,0.16);color:#3ecf8e;border-color:rgba(62,207,142,0.38);" title="已下载至 ${esc(expInfo.savedPath || exportDirPath)}（若在电脑里删掉了，点顶部刷新会自动识别为未下载）">✓ 已下载</span>` : ''}
            ${o.draftMode ? '<span class="cs-draft-pill">草稿</span>' : ''}
            ${o.bestPick ? `<span class="cs-draft-pill" style="background:rgba(245,158,11,0.16);color:#f59e0b;border-color:rgba(245,158,11,0.38);" title="${esc(o.bestReason || `稳出优选：从 ${o.bestOfTotal || 2} 张候选中自动挑出表现最佳的一张`)}">★ 稳出优选</span>` : ''}
            ${o.inpainted ? '<span class="cs-draft-pill" style="background:rgba(45,212,191,0.16);color:#2dd4bf;border-color:rgba(45,212,191,0.34);">局部已修</span>' : ''}
            ${o.enhanced ? `<span class="cs-draft-pill" style="background:rgba(168,136,242,0.18);color:#c4b5fd;border-color:rgba(168,136,242,0.42);" title="${esc(o.upscaleModel ? `已用 ${o.upscaleModel} 完成超分` : '已完成高清超分')}">${o.upscaleTier ? `${esc(String(o.upscaleTier).toUpperCase())} 精绘` : (o.interpolated ? `HD 2× · ${esc(o.fps || 32)}fps` : 'HD 2×')}</span>` : ''}
            ${o.stitched && Number(o.segmentTotal) > 1 ? `<span class="cs-draft-pill" style="background:rgba(45,212,191,0.16);color:#2dd4bf;border-color:rgba(45,212,191,0.34);">${esc(o.segmentTotal)}段接力 · ${(Math.max(1, Number(o.totalFrames || 0)) / Math.max(1, Number(o.fps || 16))).toFixed(1)}s</span>` : ''}
            ${!o.stitched && Number(o.segmentIndex) > 0 && Number(o.segmentTotal) > 1 ? `<span class="cs-draft-pill">第 ${esc(o.segmentIndex)}/${esc(o.segmentTotal)} 段</span>` : ''}
            ${isImgOut ? `<button type="button" class="cs-btn sm cs-i2v-send-btn" data-img-to-video="${esc(o.filename)}" title="将此成品设为图生视频首帧，一键跳转视频创作">${csIcon('film', 11)}<span>转视频</span></button>` : ''}
            ${isImgOut ? `<button type="button" class="cs-btn sm" data-img-to-comic="${esc(o.filename)}" title="以此图为基准主图跳转到漫画创作，AI 看图锁定人物/穿搭/场景扩写整页漫画">${csIcon('book', 11)}<span>扩写漫画</span></button>` : ''}
            ${isImgOut ? `<button type="button" class="cs-btn sm" data-inpaint-img="${esc(o.filename)}" title="只涂抹手脚/关节/五官崩坏处做局部重绘，衣服与画面其余部分像素级无损保留">${csIcon('wand', 11)}<span>修局部</span></button>` : ''}
            ${isImgOut && stage ? `<button type="button" class="cs-btn sm" data-compare-img="${esc(o.filename)}" title="双图卷帘对比：左右拖动滑块对比两张成品的细节差异">${csIcon('sliders', 11)}<span>双图对比</span></button>` : ''}
            ${isImgOut && stage ? `<button type="button" class="cs-btn sm" data-showcase-card="${esc(o.filename)}" data-showcase-job="${esc(o.jobId || '')}" title="导出带模型、提示词与参数的暗色质感展示卡 PNG">${csIcon('image', 11)}<span>参数卡</span></button>` : ''}
            ${isImgOut && stage ? `<button type="button" class="cs-btn sm" data-share-chat="${esc(o.filename)}" data-share-job="${esc(o.jobId || '')}" title="将成品图与可一键复刻的咒语卡片发到当前聊天">${csIcon('send', 11)}<span>发到聊天</span></button>` : ''}
            ${isImgOut
              ? `${hasSeed ? `<button type="button" class="cs-btn sm cs-seed-refine-btn" data-refine-seed="${esc(o.seed)}" title="让 Gemma 看图找出画错的地方，再在原图上重绘修正（低/中/高三档）">${csIcon('sparkle', 11)}<span>精修</span></button>` : ''}<button type="button" class="cs-btn sm" data-outpaint-img="${esc(o.filename)}" title="2-Pass 无缝扩宽幅：把画面左右延展为超宽影院比例（自动羽化 + 全图去色差融合，零拼缝）">↔ 扩宽幅</button><button type="button" class="cs-btn sm" data-upscale-img="${esc(o.filename)}" data-upscale-tier="4k" title="直接拿这张成品图做 4K 避中轴分块超分重绘（约 4 分钟，不改常驻档位）">4K</button><button type="button" class="cs-btn sm" data-upscale-img="${esc(o.filename)}" data-upscale-tier="8k" title="直接拿这张成品图做 8K 避中轴分块超分重绘（约 15 分钟，不改常驻档位）">8K</button>`
              : (!o.enhanced ? `<button type="button" class="cs-btn sm cs-seed-refine-btn" data-enhance-video="${esc(o.filename)}" ${state.enhancingVideoNames?.has(o.filename) ? 'disabled' : ''} title="${refineTitle}">${csIcon('sparkle', 11)}<span>${state.enhancingVideoNames?.has(o.filename) ? '精绘中…' : '高清精绘'}</span></button>` : '')}
            ${hasSeed ? `<button type="button" class="cs-btn sm icon-only cs-seed-copy-btn" data-copy-seed="${esc(o.seed)}" title="复制 Seed (${esc(o.seed)})：随机种子号，用来复现同一张图">${csIcon('copy', 11)}</button>` : ''}
            ${isImgOut && hasSeed ? (() => {
              const curWfSeed = Number(currentWorkflow()?.params?.seed);
              const lockedHere = Number.isFinite(curWfSeed) && curWfSeed >= 0 && curWfSeed === Number(o.seed);
              return `<button type="button" class="cs-btn sm ${lockedHere ? 'lavender' : ''}" data-lock-seed="${esc(o.seed)}" data-lock-job="${esc(o.jobId || '')}" data-lock-file="${esc(o.filename)}" title="${lockedHere ? `已锁定 Seed ${esc(o.seed)}，点击解锁恢复随机种子` : `锁定这张图的 Seed (${esc(o.seed)})，微调 1~2 个提示词时尽量保留当前姿态和比例`}">${lockedHere ? '✓ 已锁种子' : '锁种子微调'}</button>`;
            })() : ''}
        ${isImgOut && o.jobId ? `<button type="button" class="cs-btn sm" data-copy-prompt-job="${esc(o.jobId)}" data-copy-prompt-file="${esc(o.filename)}" title="复制这张图的完整提示词（正向 + 负向 + Seed + 尺寸）">${csIcon('copy', 11)}<span>提示词</span></button>
        <button type="button" class="cs-btn sm" data-reuse-job="${esc(o.jobId)}" data-reuse-file="${esc(o.filename)}" title="用这张图的提示词和 Seed 填回参数面板并再次生成">${csIcon('refresh', 11)}<span>再次生成</span></button>` : ''}
            ${dlBtnHtml}
            <button type="button" class="cs-btn sm icon-only cs-out-del-btn" data-del-output="${esc(o.filename)}" title="删除此成品">${csIcon('trash', 11)}</button>
          </div>
        </div>
      `;
  }

  function previewItems(wf) {
    const video = wfDomain(wf) === 'video';
    return (state.bootstrap?.jobs || [])
      .flatMap(j => (j.outputs || []).slice().reverse().filter(o => o.url && outputMatchesDomain(o,video))
        .map(o => ({...o, jobId:j.id, jobName:j.workflowName, wfId:j.workflowId}))).slice(0,300);
  }

  function renderStage(wf,job) {
    const live = job?.workflowId === wf.id && ['running','queued'].includes(job.status);
    const items = previewItems(wf);
    const pick = state.previewPick;
    const index = pick?.wfId === wf.id && pick.latest === items[0]?.url
      ? Math.max(0, items.findIndex(o => o.url === pick.url)) : 0;
    const item = items[index];
    const art = live
      ? `<div class="cs-live-art">${job.previewDataUrl ? `<img id="cs-prog-preview" alt="实时预览" src="${esc(job.previewDataUrl)}">` : `<div class="cs-stage-empty">${csIcon('refresh',32)}<b>${job.status === 'queued' ? '等待生成' : '正在生成'}</b></div>`}</div>`
      : item ? renderOutputCardHtml(item,true,false,true)
      : `<div class="cs-stage-empty">${csIcon(wf.kind === 'video' ? 'film' : 'image',38)}<b>${wf.kind === 'video' ? '视频' : '画面'}预览</b><span>输入描述并生成，成品将显示在这里</span></div>`;
    return `<div class="cs-stage">
      <div class="cs-stage-info"><span>${live ? '实时预览' : item ? esc(item.filename) : '工作台'}</span>
        ${!live && items.length > 1 ? `<button class="cs-btn sm" data-step="-1" aria-label="上一件" ${index===0?'disabled':''}>‹</button>
          <small>${index+1} / ${items.length}</small><button class="cs-btn sm" data-step="1" aria-label="下一件" ${index===items.length-1?'disabled':''}>›</button>` : ''}
        <button type="button" class="cs-btn sm" id="cs-jump-outputs">全部成品</button>
      </div>${art}</div>`;
  }
  // Workflows may refer to files outside today's recommended tier. Match the
  // actual failed references, never an arbitrary URL or a similarly named file.
  function modelGaps(wf, boot = state.bootstrap) {
    const val = wf?.lastValidation || {};
    const gaps = new Map();
    const add = item => {
      if (typeof item?.file !== 'string' || !item.file.trim()) return;
      gaps.set(item.slot + '/' + item.file.toLowerCase(), item);
    };
    for (const item of val.missingModels || []) add(item);
    if (wf?.mode === 'preset' && !gaps.size && !boot?.inventory?.source?.includes('live') &&
        (!boot?.inventory?.source || boot.inventory.source === 'none')) {
      const card = boot?.catalog?.items?.find(c => c.id === wf.presetId);
      if (card && (!wf.vramTier || wf.vramTier === boot.catalog.effectiveTier)) {
        for (const a of card.assetChecks || []) {
          if (a.required === false || a.found || !a.recommendedFilename) continue;
          if (wf.baseModels?.[a.slot] && wf.baseModels[a.slot] !== a.recommendedFilename) continue;
          add({ slot: a.slot, file: a.recommendedFilename, targetDir: a.targetDir,
            download: a.downloadable && { presetId: card.id, tier: boot.catalog.effectiveTier, slot: a.downloadSlot || a.slot,
              expectedBytes: Math.round((a.approxGB || 0) * 1073741824) } });
        }
      }
    }
    return [...gaps.values()];
  }

  function openModelRepair(wf) {
    const bs = state.bootstrap;
    const gaps = modelGaps(wf, bs);
    if (!gaps.length) return;
    const local = bs?.localExecution === true;
    const ready = local && hasModelDirectory(bs);
    const known = gaps.filter(g => g.download?.presetId && g.download.slot);
    const mirror = bs?.config?.downloadMirror === 'huggingface' ? 'huggingface' : 'hf-mirror';
    const bytes = known.reduce((sum, g) => sum + (Number(g.download.expectedBytes) || 0), 0);
    const manual = known.length !== gaps.length;
    const folders = { checkpoints:'checkpoints', unets:'unet', diffusionModels:'diffusion_models', clips:'clip', vaes:'vae',
      loras:'loras', upscalers:'upscale_models', controlnets:'controlnet' };
    showModal('补齐工作流文件', `
      <div class="cs-repair">
        <p>${!local ? '请在运行此工作流的电脑上下载文件，再回到这里重新检查。'
          : !ready ? '先关联已有模型目录，或在设置里选择 ComfyUI 目录。'
          : '已有文件可直接放入对应目录，再点「重新检查」。'}</p>
        <div class="cs-repair-list">${gaps.map((g,i) => `
          <div class="cs-repair-file">
            <strong>${esc(g.file)}</strong>
            <button type="button" class="cs-btn sm" data-repair-copy="${i}">复制文件名</button>
            <small>${esc(g.targetDir || (folders[g.slot] ? 'models/' + folders[g.slot] : '查看工作流来源说明'))} · ${g.download?.presetId ? (g.download.expectedBytes ? formatDlBytes(g.download.expectedBytes) : '可下载') : '需手动查找'}</small>
          </div>`).join('')}</div>
        ${manual ? `<p>未收录的文件请从工作流作者处获取，或复制文件名到 <a href="https://huggingface.co/models" target="_blank" rel="noopener noreferrer">Hugging Face</a> 查找。请核对来源和版本。</p>` : ''}
        ${known.length && ready ? `<label>下载来源
          <select class="cs-input" id="cs-repair-source">
            <option value="hf-mirror" ${mirror === 'hf-mirror' ? 'selected' : ''}>国内镜像</option>
            <option value="huggingface" ${mirror === 'huggingface' ? 'selected' : ''}>Hugging Face 官方源</option>
          </select></label>` : ''}
        <div class="cs-repair-actions">
          ${local ? '<button type="button" class="cs-btn sm" data-repair-config>关联模型目录</button>' : ''}
          ${local && gaps.some(g=>g.slot==='loras' && !g.download) ? '<button type="button" class="cs-btn sm" data-repair-lora>去 Civitai 找 LoRA</button>' : ''}
          <button type="button" class="cs-btn sm" data-repair-rescan>重新检查</button>
          ${known.length && ready ? `<button type="button" class="cs-btn primary" data-repair-start>下载 ${known.length} 个文件${bytes ? ' · ' + formatDlBytes(bytes) : ''}</button>` : ''}
        </div>
        <div role="alert" class="cs-repair-error"></div>
      </div>`, (root, close) => {
      const error = text => { $('.cs-repair-error', root).textContent = text; };
      root.querySelectorAll('[data-repair-copy]').forEach(btn => btn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(gaps[Number(btn.dataset.repairCopy)].file);
          btn.textContent = '已复制';
        } catch { error('无法写入剪贴板，请选中文件名手动复制。'); }
      });
      $('[data-repair-config]', root)?.addEventListener('click', () => { close(); openConfigModal(); });
      $('[data-repair-lora]', root)?.addEventListener('click', () => { close(); openCivitaiSearchModal(); });
      $('[data-repair-rescan]', root).onclick = () => { close(); loadBootstrap(true, { preferWorkbench:true }); };
      $('[data-repair-start]', root)?.addEventListener('click', async ev => {
        const btn = ev.currentTarget;
        if (btn.disabled || !local || !ready) return;
        if (wf.id !== currentWorkflow()?.id || bs !== state.bootstrap) {
          error('工作流或模型列表已更新，请重新检查。');
          return;
        }
        const groups = new Map();
        for (const {download:d} of known) {
          const key = d.presetId + '|' + d.tier;
          if (!groups.has(key)) groups.set(key, { presetId:d.presetId, tier:d.tier, slots:new Set() });
          groups.get(key).slots.add(d.slot);
        }
        btn.disabled = true;
        const source = $('#cs-repair-source', root).value;
        let count = 0;
        try {
          for (const {presetId,tier,slots} of groups.values()) {
            await enqueueModelFiles(presetId,tier,[...slots],source);
            count += slots.size;
          }
          close();
          showToast(`已提交 ${count} 个文件${manual ? '，其余文件请手动获取' : '，可在下载列表查看进度'}`, 'ok');
        } catch (err) {
          error(`${count ? '已提交 ' + count + ' 个文件。' : ''}下载未全部提交，请检查目录或切换来源。${err.message}`);
          btn.disabled = false;
        }
      });
    });
  }

  function renderCenterWorkflowArea(wf, job) {
    const val = wf.lastValidation || {};
    const trustBanner = val.requiresUserTrust ? `
      <div class="cs-hw-warn">
        <b>安全门禁拦截：</b>该外部工作流包含未在可信白名单中的自定义节点（${esc((val.untrustedNodes || []).map((u) => u.classType).join(', '))}），自动执行已被禁止。
        <div style="margin-top:6px;"><button type="button" class="cs-btn sm primary" id="cs-trust-nodes-btn">我已核查节点安全，允许在本机运行</button></div>
      </div>
    ` : '';
    const gaps = modelGaps(wf);
    const issues = (val.errors || []).filter(msg => !gaps.length || !String(msg).startsWith('本机缺少工作流引用的模型文件'));
    const noInventory = !state.bootstrap?.inventory?.source || state.bootstrap.inventory.source === 'none';
    const errBanner = gaps.length || issues.length ? `
      <div class="cs-hw-warn cs-workflow-issue">
        ${gaps.length ? `<div class="cs-repair-actions"><b>${noInventory ? '待检查' : '缺少'} ${gaps.length} 个模型文件</b>
          <button type="button" class="cs-btn sm primary" id="cs-wb-dl-missing-btn">${csIcon('download', 12)}<span>下载与安装指引</span></button>
        </div>` : ''}
        ${issues.length ? `<div>${esc(issues[0])}${issues.length > 1 ? `<details><summary>另有 ${issues.length - 1} 个问题</summary>${issues.slice(1).map(esc).join('<br>')}</details>` : ''}</div>` : ''}
        ${issues.some(msg=>String(msg).includes('未安装节点')) ? '<small>请在电脑上用 ComfyUI 的节点管理器安装所需节点，重启后刷新。</small>' : ''}
      </div>
    ` : '';
    const graphModel = state.canvasMode === 'graph' ? buildComfyGraphModel(wf) : null;
    wf._lastGraphModel = graphModel;
    const stagesHtml = state.canvasMode === 'preview' ? renderStage(wf,job) : state.showRawJson
      ? `<div class="cs-field" style="display:flex;flex-direction:column;gap:8px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <label style="margin:0;">ComfyUI API Format JSON（专业模式：可直接编辑任意节点与连线后保存生效）</label>
            <div style="display:flex;gap:6px;align-items:center;">
              <button type="button" class="cs-btn sm" id="cs-json-copy-btn">复制 JSON</button>
              <button type="button" class="cs-btn sm primary" id="cs-json-save-btn">保存并应用到当前工作流</button>
            </div>
          </div>
          <div class="cs-muted" style="font-size:11.5px;">提示：预设工作流的正/负向提词会自动注入主 CLIPTextEncode 节点；若你的自定义工作流含多文本拼接/条件判断，建议直接在此编辑 JSON 或点顶部「原生 ComfyUI ↗」修改后保存为自定义图。</div>
          <textarea id="cs-raw-json-editor" rows="18" spellcheck="false" style="font-family:monospace;font-size:11.5px;line-height:1.45;resize:vertical;">${esc(JSON.stringify(wf.graph || {}, null, 2))}</textarea>
        </div>`
      : renderComfyGraphHtml(wf, job, graphModel);

    const isJobForWf = job && (job.workflowId === wf.id || (state.canvasMode !== 'preview' && ['running', 'queued'].includes(job.status)));
    const bt = Math.max(1, Number(job?.batchTotal) || 1);
    const bc = Math.max(0, Number(job?.batchCurrent) || 0);
    const bDone = Math.max(0, Number(job?.batchCompleted) || 0);
    const st = Math.max(1, Number(job?.videoSegmentTotal) || 1);
    const sc = Math.max(0, Number(job?.videoSegmentCurrent) || 0);
    const batchPrefix = bt > 1 ? `连抽 ${Math.max(1, bc)}/${bt} · ` : '';
    const segPrefix = st > 1 ? `第 ${Math.max(1, sc)}/${st} 段 · ` : '';
    const draftTag = job?.fastDraft ? '极速 ' : '';
    const statusLabel = job?.status === 'running'
      ? `${batchPrefix}${segPrefix}${draftTag}正在生成${job.attempt > 1 ? ` (重试 ${job.attempt}/${job.maxAttempts || 3})` : ''}`
      : (job?.status === 'queued'
        ? (st > 1 ? `排队等待 ${st} 段长视频…` : (bt > 1 ? `排队等待连抽 (${bt} 张)…` : '排队等待本机 GPU…'))
        : (job?.status === 'completed'
          ? (bt > 1 ? `连抽完成 (${bDone}/${bt} 张)` : (st > 1 ? `${st} 段长视频完成` : '生成完成'))
          : (job?.status === 'cancelled' ? '已取消' : '生成失败')));
    const pct = Number(job?.progress?.percent || 0);
    const overallPct = job?.status === 'completed'
      ? 100
      : (st > 1 && job?.status === 'running'
        ? Math.min(99, Math.round((((Math.max(1, sc) - 1) + (pct / 100)) / st) * 100))
        : (bt > 1 && job?.status === 'running'
          ? Math.min(100, Math.round((((Math.max(1, bc) - 1) + (pct / 100)) / bt) * 100))
          : pct));
    const seedPart = job?.currentSeed ? ` · Seed ${job.currentSeed}` : '';
    const progText = `${job?.progress?.nodeTitle || ''}${job?.progress?.max ? ` (${job.progress.value}/${job.progress.max} · ${job.progress.percent}%)` : ''}${seedPart}`;
    const pipsHtml = bt > 1
      ? (bt <= 12
        ? `<div class="cs-batch-pips">${Array.from({ length: bt }, (_, idx) => `<i class="cs-batch-pip ${idx < bDone ? 'is-done' : (job?.status === 'running' && idx === (Math.max(1, bc) - 1) ? 'is-active' : '')}" title="第 ${idx + 1} 张"></i>`).join('')}</div>`
        : `<span class="cs-mini-tag is-bound" id="cs-batch-counter">${bDone}/${bt} 张</span>`)
      : '';
    const jobBox = isJobForWf ? `
      <div class="cs-progress-box ${job?.status === 'running' ? 'is-running' : ''}" id="cs-prog-box">
        <div class="cs-prog-head">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <b id="cs-prog-status">${esc(statusLabel)}</b>
            <span class="cs-muted" id="cs-prog-label" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(progText)}</span>
          </div>
          ${pipsHtml}
          ${['running', 'queued'].includes(job.status) ? '<button type="button" class="cs-btn sm danger" id="cs-cancel-job-btn">取消任务</button>' : ''}
        </div>
        <div class="cs-bar"><i id="cs-prog-fill" style="width:${overallPct}%"></i></div>
        ${(job.degradationHistory || []).map((d) => `<div class="cs-muted" style="display:flex;align-items:center;gap:5px;">${csIcon('shield', 12)}<span>${esc(d)}</span></div>`).join('')}
        ${job.error ? `<div style="color:#f87171;font-size:12px;">${esc(job.error)}</div>` : ''}
        ${(state.showRawJson && job.previewDataUrl) ? `<img class="cs-preview-img" id="cs-prog-preview" src="${esc(job.previewDataUrl)}" alt="实时去噪预览">` : ''}
      </div>
    ` : '';

    return `
      ${trustBanner}
      ${errBanner}
      ${stagesHtml}
      ${state.canvasMode === 'preview' && job?.status === 'completed' ? '' : jobBox}
    `;
  }

  function getRunButtonLabel(wf, batchCount = state.batchCount, fastDraft = state.fastDraft) {
    const bt = Math.max(1, Number(batchCount) || 1);
    if (wf?.kind === 'video') {
      const segs = Math.max(1, Math.min(20, Math.round(Number(wf.params?.videoSegments) || 1)));
      if (segs > 1) {
        const len = Math.max(9, Number(wf.params?.length || 49));
        const fps = Math.max(8, Number(wf.params?.fps || 16));
        const sec = (Math.max(len, len * segs - (segs - 1)) / fps).toFixed(1);
        return bt > 1 ? `连抽 ${bt} 条 (${segs}段 ~${sec}s)` : `生成 ${segs} 段长视频 (~${sec}s)`;
      }
      return bt > 1 ? `连抽 ${bt} 条视频` : '生成视频';
    }
    const canDraft = wf?.mode === 'preset' && wf?.kind === 'image';
    const isDraft = canDraft && Boolean(fastDraft);
    const isStable = wf?.kind === 'image' && Boolean(state.stableBestOf);
    if (isStable) return `稳出优选 (${Math.max(2, bt)}选1)`;
    if (bt > 1) return isDraft ? `极速连抽 ${bt} 张` : `连抽 ${bt} 张`;
    return isDraft ? '极速试抽' : '开始生成';
  }

  function renderBatchControlsHtml(wf) {
    const bt = clampBatch(state.batchCount);
    const presets = wf?.kind === 'video' ? [1, 2, 4] : BATCH_PRESETS;
    const isCustom = !presets.includes(bt);
    const canDraft = wf?.mode === 'preset' && wf?.kind === 'image';
    const curW = Number(wf?.params?.width) || 0;
    const curH = Number(wf?.params?.height) || 0;
    const sizePresets = wf?.kind === 'video'
      ? [
          ['竖屏', 480, 832],
          ['方屏', 640, 640],
          ['横屏', 832, 480],
        ]
      : [
          ['竖图', 1024, 1536],
          ['手机', 896, 1536],
          ['方图', 1024, 1024],
          ['横图', 1536, 1024],
          ['宽屏', 1536, 896],
        ];
    const sizeBarHtml = wf?.mode === 'preset' ? `
      <div class="cs-batch-pills" aria-label="快捷画幅尺寸" style="margin-bottom:6px;">
        <span class="cs-muted" style="font-size:11px;margin-right:2px;">尺寸</span>
        ${sizePresets.map(([lbl, w, h]) => `<button type="button" class="cs-batch-chip ${(curW === w && curH === h) ? 'active' : ''}" data-quick-size="${w}x${h}" title="${lbl} (${w}×${h})">${lbl}</button>`).join('')}
        ${(curW && curH) ? `<span class="cs-muted" id="cs-quick-size-val" style="font-size:10.5px;margin-left:auto;font-variant-numeric:tabular-nums;">${curW}×${curH}</span>` : ''}
      </div>
    ` : '';
    return `
      <div class="cs-batch-bar">
        ${sizeBarHtml}
        <div class="cs-batch-pills" aria-label="批发连抽张数">
          <span class="cs-muted" style="font-size:11px;margin-right:2px;">连抽</span>
          ${presets.map((n) => `<button type="button" class="cs-batch-chip ${bt === n ? 'active' : ''}" data-batch-count="${n}" title="顺序连续生成 ${n} ${wf?.kind === 'video' ? '条视频' : '张随机构图'}">×${n}</button>`).join('')}
          <input type="number" id="cs-batch-custom" class="cs-batch-custom-input ${isCustom ? 'active' : ''}" min="1" max="${MAX_BATCH_COUNT}" step="1" inputmode="numeric" placeholder="自定义" value="${isCustom ? bt : ''}" title="输入自定义连抽数量 (1~${MAX_BATCH_COUNT})">
        </div>
        ${canDraft ? `<button type="button" class="cs-batch-chip is-draft ${state.fastDraft ? 'active' : ''}" id="cs-fast-draft-toggle" title="抽卡阶段跳过二次潜空间高清放大并控在 12 步内提速约 2 倍；选中满意构图可一键同 Seed 精绘">${csIcon('zap', 11)}<span>极速抽卡</span></button>` : ''}
        ${wf?.kind === 'image' ? `<button type="button" class="cs-batch-chip ${state.stableBestOf ? 'active' : ''}" id="cs-stable-bestof-toggle" title="稳出优选：一次自动抽多张随机种子并由本地视觉模型筛掉切脚/穿帮废片，优先展示表现最好的一张">${csIcon('sparkle', 11)}<span>稳出优选</span></button>` : ''}
      </div>
    `;
  }

  function resolveLoraMetaForEntry(l) {
    const name = String(l?.name || '').trim();
    const cacheMeta = name ? (state.lorasCache || []).find((c) => c.name === name) : null;
    const triggerWords = String(l?.triggerWords || cacheMeta?.triggerWords || cacheMeta?.detectedTriggerWords || '').trim();
    const aliases = String(l?.aliases || cacheMeta?.aliases || '').trim();
    const rawCat = String(l?.category || cacheMeta?.category || '').trim().toLowerCase();
    const category = rawCat === 'character' ? 'character' : 'style';
    const activationMode = category === 'character'
      ? (l?.activationMode === 'always' ? 'always' : 'on_mention')
      : 'always';
    return { name, cacheMeta, triggerWords, aliases, category, activationMode, fixedPrompt: cacheMeta?.fixedPrompt || '', fixedNegative: cacheMeta?.fixedNegative || '' };
  }

  function escapeCharRegExp(str = '') {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // AMBIGUOUS-ALIAS RULE (2026-12-19): when one card's alias is contained in another
  // card's alias (鸣潮「椿」 inside 椿花卡「椿花」, 鸣潮「心」 inside 心月狐), the short
  // alias may only be called inside brackets: （椿） / (椿). Plain text outside brackets
  // is matched by longest-alias-wins, so "椿花" activates 椿花卡 and never the wuwa card.
  const CHAR_ALIAS_AMBIGUOUS = new Set(['椿', '心']);

  function doesTextMatchCharLora(metaOrEntry = {}, ...texts) {
    const combined = texts.map((t) => String(t || '').trim()).filter(Boolean).join('\n').toLowerCase();
    if (!combined) return false;
    const testTerm = (raw, isAlias) => {
      const clean = String(raw || '').trim();
      if (!clean) return false;
      const lower = clean.toLowerCase();
      const nonAscii = /[^\x00-\x7f]/.test(lower);
      if (!nonAscii && lower.length <= 3) {
        if (lower.length < 2) return false;
        return new RegExp(`(?:^|[^a-z0-9_])${escapeCharRegExp(lower)}(?:$|[^a-z0-9_])`, 'i').test(combined);
      }
      if (nonAscii && lower.length < 2 && !isAlias) return false;
      // BRACKET-ONLY aliases: exact name inside （） or (), or the literal bracketed alias.
      if (CHAR_ALIAS_AMBIGUOUS.has(lower)) {
        const re = new RegExp(`[（(]\\s*${escapeCharRegExp(lower)}\\s*[）)]`);
        return re.test(combined);
      }
      // inside brackets the name must match the alias EXACTLY: （椿花） activates 椿花卡,
      // while （椿） must not (it is the bracket-only wuwa alias handled above).
      const inBrackets = (combined.match(/[（(]\s*([^（）()]*)\s*[）)]/g) || []).map((g) => g.replace(/[（()\s）]/g, ''));
      if (inBrackets.includes(lower)) return true;
      // outside brackets only: strip bracket groups so （椿） cannot activate 椿花卡.
      const outside = combined.replace(/[（(][^（）()]*[）)]/g, '\n');
      return outside.includes(lower);
    };
    for (const seg of String(metaOrEntry.aliases || '').split(/[,，、/|;\n]+/)) {
      const t = seg.trim();
      if (!t) continue;
      if (/\s/.test(t)) {
        if (t.split(/\s+/).some((s) => testTerm(s, true))) return true;
      } else if (testTerm(t, true)) {
        return true;
      }
    }
    for (const seg of String(metaOrEntry.triggerWords || '').split(/[,，\n]+/)) {
      if (testTerm(seg.trim(), false)) return true;
    }
    return false;
  }
  function parseLoraRoster(notes = '') {
    const raw = String(notes || '').trim();
    const idx = raw.indexOf('ROSTER:');
    if (idx < 0) return [];
    return raw.slice(idx + 7)
      .split('|')
      .map((item) => {
        const eq = item.indexOf('=');
        if (eq <= 0) return null;
        const label = item.slice(0, eq).trim();
        const trigger = item.slice(eq + 1).trim();
        return label && trigger ? { label, trigger } : null;
      })
      .filter(Boolean);
  }

  function renderLoraLibraryView(container) {
    const wf = currentWorkflow();
    const localLoras = Array.isArray(state.lorasCache) ? state.lorasCache : [];
    const mountedList = Array.isArray(wf?.loras) ? wf.loras : [];
    const mountedByName = new Map(mountedList.map((l, idx) => [l.name, { l, idx }]));
    const rosterByName = new Map(localLoras.map((x) => [x.name, parseLoraRoster(x.notes)]));
    const charCount = localLoras.filter((l) => l.category === 'character').length;
    const styleCount = localLoras.length - charCount;
    const newCount = localLoras.filter((l) => l.isNew).length;
    const families = [...new Set(localLoras.map((l) => String(l.family || '').trim()).filter(Boolean))];
    const filter = state.loraLibFilter || 'character';
    const famFilter = state.loraLibFamily || 'all';

    const getFilteredLoras = () => {
      const activeFilter = state.loraLibFilter || 'character';
      const activeFamFilter = state.loraLibFamily || 'all';
      const q = String(state.loraLibQuery || '').trim().toLowerCase();
      return localLoras.filter((item) => {
        const isMounted = mountedByName.has(item.name);
        if (activeFilter === 'character' && item.category !== 'character') return false;
        if (activeFilter === 'style' && item.category === 'character') return false;
        if (activeFilter === 'mounted' && !isMounted) return false;
        if (activeFamFilter !== 'all' && String(item.family || '').trim() !== activeFamFilter) return false;
        if (q) {
          const hay = `${item.name} ${item.aliases || ''} ${item.triggerWords || ''} ${item.family || ''} ${item.notes || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }).sort((a, b) => {
        const an = a.isNew ? 0 : 1;
        const bn = b.isNew ? 0 : 1;
        if (an !== bn) return an - bn;
        if (activeFilter === 'newest') {
          const tsDiff = (Number(b.importedAt || b.updatedAt || 0)) - (Number(a.importedAt || a.updatedAt || 0));
          if (tsDiff !== 0) return tsDiff;
        } else if (a.isNew && b.isNew) {
          const impDiff = (Number(b.importedAt || 0)) - (Number(a.importedAt || 0));
          if (impDiff !== 0) return impDiff;
        }
        const am = mountedByName.has(a.name) ? 0 : 1;
        const bm = mountedByName.has(b.name) ? 0 : 1;
        if (am !== bm) return am - bm;
        const ap = (rosterByName.get(a.name)?.length || 0) > 0 ? 0 : 1;
        const bp = (rosterByName.get(b.name)?.length || 0) > 0 ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return String(a.aliases || a.name).localeCompare(String(b.aliases || b.name), 'zh-CN');
      });
    };
    const filtered = getFilteredLoras();

    const renderLibCardHtml = (item) => {
      const mInfo = mountedByName.get(item.name);
      const isMounted = Boolean(mInfo);
      const isChar = item.category === 'character';
      const primaryAlias = String(item.aliases || '').split(/[,，、/|;\s]+/).find(Boolean) || '';
      const roster = rosterByName.get(item.name) || [];
      const isPack = roster.length >= 2;
      const strength = Number(mInfo?.l?.strengthModel ?? item.recommendedStrength ?? 0.75);
      const actMode = mInfo?.l?.activationMode === 'always' ? 'always' : 'mention';
      return `
        <article class="cs-lora-lib-card ${isMounted ? 'is-mounted' : ''} ${isPack ? 'is-pack' : ''} ${item.isNew ? 'is-new' : ''}" data-lib-lora="${esc(item.name)}" ${item.isNew ? 'style="border-color:rgba(245,158,11,0.55);box-shadow:0 0 0 1px rgba(245,158,11,0.22);"' : ''}>
          <div class="cs-lora-lib-card-head">
            <div style="min-width:0;flex:1;">
              <div class="cs-lora-lib-title">
                ${isChar ? '👤 ' : '🎨 '}${esc(primaryAlias || item.name)}
                ${item.isNew ? `<span class="cs-mini-tag" style="margin-left:5px;background:rgba(245,158,11,0.22);color:#fbbf24;border:1px solid rgba(245,158,11,0.48);font-weight:700;" title="新导入尚未整理：编辑并保存资料或切换分类后自动取消 NEW 标记">NEW</span>` : ''}
                ${item.family ? `<span class="cs-mini-tag is-bound" style="margin-left:5px;">${esc(item.family)}</span>` : ''}
                ${isPack ? `<span class="cs-mini-tag" style="margin-left:4px;">含 ${roster.length} 位角色</span>` : ''}
              </div>
              <div class="cs-lora-lib-file">${esc(item.name)}${item.sizeMB ? ` · ${item.sizeMB} MB` : ''}</div>
            </div>
            <div style="display:flex;gap:5px;flex-shrink:0;align-items:center;">
              ${wf ? (isMounted
                ? `<button type="button" class="cs-btn sm danger" data-lib-unmount="${esc(item.name)}" title="从当前工作流卸载">已挂载 · 卸载</button>`
                : `<button type="button" class="cs-btn sm primary" data-lib-mount="${esc(item.name)}" title="挂载到当前工作流（角色卡默认按点名自动启用）">${csIcon('plus', 11)}<span>挂载</span></button>`) : ''}


            </div>
          </div>

          <div class="cs-lora-meta-row cs-primary-meta">

            ${isMounted ? `              <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
                <span class="cs-muted" style="font-size:11px;">权重</span>
                <input type="range" class="cs-lib-strength" min="-1.5" max="1.8" step="0.05" value="${strength}" style="width:74px;">
                <input type="number" class="cs-lib-strength-val" min="-2" max="2" step="0.05" value="${strength.toFixed(2)}" title="直接输入权重数值（如 0.85），回车或失焦生效" style="width:52px;height:24px;padding:0 5px;border-radius:6px;border:1px solid var(--cs-border,rgba(255,255,255,0.14));background:var(--cs-input,rgba(0,0,0,0.25));color:inherit;font-size:11.5px;text-align:center;font-variant-numeric:tabular-nums;">
              </div>
              ${isChar ? `<button type="button" class="cs-btn sm" data-lib-act="${esc(item.name)}" title="切换触发方式：按点名 / 始终锁死">${actMode === 'always' ? '锁死中' : '按点名'}</button>` : ''}
            ` : ''}
            ${!isPack && (item.triggerWords || primaryAlias) && wf ? `<button type="button" class="cs-btn sm lavender" data-lib-use-char="${esc(item.name)}" data-lib-use-trig="${esc(item.triggerWords || '')}" data-lib-use-alias="${esc(primaryAlias || item.triggerWords || '')}" title="自动挂载该角色卡、把触发词填入提示词并切回工作台">点名去生图</button>` : ''}
          </div>
          <details class="cs-read cs-fold" data-read="edit-${esc(item.name)}"><summary>编辑资料与分类</summary>
          <div class="cs-fold-body">          <div class="cs-lora-meta-row" style="gap:6px;">
            <input type="text" class="cs-lora-meta-input cs-lib-alias-in" value="${esc(item.aliases || '')}" placeholder="中文备注/别名（逗号分隔）" title="中文名或别名，支持点名自动激活">
            <input type="text" class="cs-lora-meta-input cs-lib-family-in" style="max-width:110px;" value="${esc(item.family || '')}" placeholder="游戏/分组" title="游戏或作品分组（如：原神、鸣潮、崩铁、自训角色）">
          </div>
          <div class="cs-lora-meta-row" style="gap:6px;">
            <input type="text" class="cs-lora-meta-input cs-lib-trig-in" value="${esc(item.triggerWords || '')}" placeholder="触发词（英文 Tag）" title="调用此 LoRA 时自动注入的触发词">
</div>
          ${isChar ? `<div class="cs-lora-meta-row" style="gap:6px;">
            <button type="button" class="cs-btn sm" data-lib-fixed>${(item.fixedPrompt || item.fixedNegative) ? '已固定 · 编辑' : '固定提示词'}</button>
            <input type="text" class="cs-lora-meta-input cs-lib-look-in" value="${esc(item.appearance || '')}" placeholder="固定形象（英文标签，选填）" title="这个角色默认的发型、眼睛、服装。润色提示词时会自动带上；你在提示词里说要换衣服时，以你说的为准">
          </div>` : ''}
<div class="cs-meta-actions">              <button type="button" class="cs-btn sm primary" data-lib-save-meta="${esc(item.name)}" title="保存当前修改并清除 NEW 标记">保存修改</button>
              <button type="button" class="cs-btn sm" data-lib-toggle-cat="${esc(item.name)}" data-next-cat="${isChar ? 'style' : 'character'}" title="切换分类：角色卡 / 画风通用">${isChar ? '改画风' : '设角色'}</button>
              ${/^agentchat-external\//i.test(String(item.name || '').replace(/\\/g, '/')) ? `<button type="button" class="cs-btn sm icon-only cs-lib-del-btn" data-lib-delete="${esc(item.name)}" title="从 LoRA 库删除（需要确认）">${csIcon('trash', 13)}</button>` : ''}</div>
          </div></details>



          ${isPack ? `
<details class="cs-read cs-fold" data-read="roster-${esc(item.name)}"><summary>挑选角色 · ${roster.length}</summary><div class="cs-fold-body">
            <div class="cs-lora-roster-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <span class="cs-muted" style="font-size:11.5px;"><b>合集角色 · ${roster.length} 位</b></span>
                <input type="text" class="cs-lora-meta-input cs-lib-roster-search" style="max-width:190px;height:26px;" placeholder="筛选合集内角色名…">
              </div>
              <div class="cs-lora-roster-grid">
                ${roster.map((rc) => `
                  <button type="button" class="cs-lora-roster-chip" data-lib-use-char="${esc(item.name)}" data-lib-use-trig="${esc(rc.trigger)}" data-lib-use-alias="${esc(rc.label)}" data-roster-hay="${esc(`${rc.label} ${rc.trigger}`.toLowerCase())}" title="点击点名「${esc(rc.label)}」并插入触发词 ${esc(rc.trigger)}">
                    <span>${esc(rc.label)}</span>
                    <small>${esc(rc.trigger.replace(/\s*\(wuthering waves\)/i, ''))}</small>
                  </button>
                `).join('')}
              </div>
            </div>
</div></details>
          ` : ''}
        </article>
      `;
    };

    const renderLoraGridInnerHtml = (list) => (list.length
      ? list.map((item) => renderLibCardHtml(item)).join('')
      : '<div class="cs-empty-box" style="grid-column:1/-1;padding:30px;">没有匹配的 LoRA，试试切换上方分组或清空搜索词。</div>');

    container.innerHTML = `
      <div class="cs-lora-lib-page">
        <div class="cs-lora-lib-hero">
          <div style="display:flex;flex-direction:column;gap:4px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <b style="font-size:15.5px;">LoRA 角色库</b>
              <span class="cs-mini-tag is-bound">本机共 ${localLoras.length} 个（角色卡 ${charCount} · 画风/通用 ${styleCount}）</span>
              ${wf ? `<span class="cs-mini-tag">当前工作流：${esc(wf.name)}（已挂 ${mountedList.length}）</span>` : ''}
            </div>

          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">


            ${hasStudioCapability('civitai_lora_search') ? `<button type="button" class="cs-btn sm lavender" id="cs-lib-civitai-top-btn" title="直接在创作台搜索 Civitai LoRA、查看预览图与触发词，一键下载安装到本地模型目录">${csIcon('sparkle', 12)}<span>Civitai 搜 LoRA</span></button>` : ''}
            <button type="button" class="cs-btn sm primary" id="cs-lib-back-wb">${csIcon('arrowRight', 12)}<span>返回工作台</span></button>
          </div>
        </div>

        <details class="cs-read cs-fold cs-import-fold" data-read="lora-import"><summary>导入与安装 LoRA</summary>
        <div class="cs-fold-body"><div class="cs-meta-actions">            <button type="button" class="cs-btn sm lavender" id="cs-lib-civitai-btn" title="直接在创作台搜索 Civitai LoRA 并一键下载导入（自动带触发词和底模家族）">${csIcon('sparkle', 12)}<span>Civitai 搜 LoRA（一键导入）</span></button>
            <a href="https://civitai.com/models?types=LORA" target="_blank" rel="noopener noreferrer" class="cs-btn sm" title="在浏览器打开 Civitai 官网">${csIcon('arrowRight', 12)}<span>官网浏览 ↗</span></a>
            <button type="button" class="cs-btn sm" id="cs-lib-import-btn">${csIcon('plus', 12)}<span>导入外部 LoRA</span></button>${wf ? `<button type="button" class="cs-btn sm" id="cs-lib-snap-save" title="把当前工作流的 LoRA 链和参数存为本地快照">${csIcon('save', 12)}<span>保存LoRA工作流</span></button><button type="button" class="cs-btn sm" id="cs-lib-snap-list" title="从本地快照回滚">${csIcon('refresh', 12)}<span>快照回滚</span></button>` : ''}</div>
        <div id="cs-lora-dropzone" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 16px;border:1.5px dashed rgba(167,139,250,0.42);border-radius:12px;background:rgba(139,92,246,0.06);transition:all .15s ease;">
          <div style="display:flex;flex-direction:column;gap:3px;min-width:220px;flex:1;">
              <b>拖入 .safetensors 文件</b>
            <span class="cs-muted" id="cs-lora-drop-status" style="font-size:11.5px;">拖入 .safetensors 文件安装，支持多选。</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${wf ? `<label class="cs-check is-compact" style="font-size:11.5px;"><input type="checkbox" id="cs-lora-drop-automount" ${state.loraDropAutoMount !== false ? 'checked' : ''}><span>安装后自动挂载到 ${esc(wf.name)}</span></label>` : ''}
            <input type="file" id="cs-lora-drop-file-in" accept=".safetensors" multiple hidden>
            <button type="button" class="cs-btn sm lavender" id="cs-lora-drop-pick-btn">${csIcon('plus', 11)}<span>或点此选文件</span></button>
          </div>
        </div>
        </div></details>

        <div class="cs-lora-lib-toolbar">
          <div class="cs-lora-lib-filter-row">
            <input type="search" id="cs-lib-search" class="cs-lora-lib-search" value="${esc(state.loraLibQuery || '')}" placeholder="搜索角色中文名（如：椿花、芙宁娜、今汐、守岸人、花火）或文件名…">
            <div class="cs-dir-chip-group" style="flex-wrap:wrap;">
              <button type="button" class="cs-seg-chip ${filter === 'newest' ? 'active' : ''}" data-lib-filter="newest" title="优先把刚导入带 NEW 的 LoRA 与最近新增的排在最前面"${newCount && filter !== 'newest' ? ' style="border-color:rgba(245,158,11,0.5);color:#fbbf24;"' : ''}>✨ 最新${newCount ? ` (${newCount})` : ''}</button>
              <button type="button" class="cs-seg-chip ${filter === 'character' ? 'active' : ''}" data-lib-filter="character">👤 角色卡 (${charCount})</button>
              <button type="button" class="cs-seg-chip ${filter === 'mounted' ? 'active' : ''}" data-lib-filter="mounted">✓ 当前已挂载 (${mountedList.length})</button>
              <button type="button" class="cs-seg-chip ${filter === 'style' ? 'active' : ''}" data-lib-filter="style">🎨 画风/工具 (${styleCount})</button>
              <button type="button" class="cs-seg-chip ${filter === 'all' ? 'active' : ''}" data-lib-filter="all">全部 (${localLoras.length})</button>
            </div>
          </div>
          ${families.length ? `
            <div class="cs-lora-lib-filter-row">
              <span class="cs-muted" style="font-size:11.5px;">游戏/分组：</span>
              <div class="cs-dir-chip-group" style="flex-wrap:wrap;">
                <button type="button" class="cs-seg-chip ${famFilter === 'all' ? 'active' : ''}" data-lib-family="all">全部作品</button>
                ${families.map((fam) => `<button type="button" class="cs-seg-chip ${famFilter === fam ? 'active' : ''}" data-lib-family="${esc(fam)}">${esc(fam)}</button>`).join('')}
              </div>
            </div>
          ` : ''}
        </div>

        <div class="cs-lora-lib-grid">
          ${renderLoraGridInnerHtml(filtered)}
        </div>
      </div>
    `;
    rememberReading(container,'wb/'+state.selectedWorkflowId);
    $('#cs-lib-back-wb', container)?.addEventListener('click', () => {
      state.viewTab = 'workbench';
      updateHeaderPills();
      renderBody();
    });
    $('#cs-lib-import-btn', container)?.addEventListener('click', () => openImportLoraModal());
    $('#cs-lib-civitai-btn', container)?.addEventListener('click', () => openCivitaiSearchModal());
    $('#cs-lib-civitai-top-btn', container)?.addEventListener('click', () => openCivitaiSearchModal());
    if (wf) {
      $('#cs-lib-snap-save', container)?.addEventListener('click', () => openSaveSnapshotModal(wf));
      $('#cs-lib-snap-list', container)?.addEventListener('click', () => openSnapshotListModal(wf));
    }
    const dropZone = $('#cs-lora-dropzone', container);
    const dropStatus = $('#cs-lora-drop-status', container);
    const dropFileIn = $('#cs-lora-drop-file-in', container);
    const dropAutoMountChk = $('#cs-lora-drop-automount', container);
    if (dropAutoMountChk) {
      dropAutoMountChk.onchange = () => { state.loraDropAutoMount = Boolean(dropAutoMountChk.checked); };
    }
    const installDroppedLoraFiles = async (fileList) => {
      const files = Array.from(fileList || []).filter((f) => f && /\.safetensors$/i.test(f.name || ''));
      if (!files.length) {
        showToast('请拖入 .safetensors 格式的 LoRA 文件', 'warn');
        return;
      }
      const autoMount = Boolean(wf && state.loraDropAutoMount !== false);
      const installed = [];
      const errors = [];
      for (let i = 0; i < files.length; i += 1) {
        const f = files[i];
        if (dropStatus && dropStatus.isConnected) {
          dropStatus.textContent = `正在安装 (${i + 1}/${files.length})：${f.name}…`;
        }
        try {
          let res;
          const localPath = typeof f.path === 'string' ? f.path.trim() : '';
          if (localPath) {
            res = await comfyApi('/api/collab/comfy/loras/import', {
              method: 'POST',
              timeoutMs: 120000,
              body: JSON.stringify({
                sourcePath: localPath,
                filename: f.name,
                subdir: 'agentchat-external',
                overwrite: true,
              }),
            });
          } else {
            const upUrl = `/api/collab/comfy/loras/upload?filename=${encodeURIComponent(f.name)}&overwrite=1&subdir=agentchat-external`;
            res = await comfyApi(upUrl, {
              method: 'POST',
              timeoutMs: 240000,
              headers: { 'content-type': 'application/octet-stream' },
              body: f,
            });
          }
          if (res?.imported) installed.push(res.imported);
        } catch (err) {
          errors.push(`${f.name}: ${err?.message || '安装失败'}`);
        }
      }
      if (installed.length) {
        try {
          const lorasRes = await comfyApi('/api/collab/comfy/loras?limit=300');
          if (lorasRes?.items) state.lorasCache = lorasRes.items;
        } catch {}
        if (autoMount && wf) {
          const nextLoras = (wf.loras || []).slice();
          let changed = false;
          for (const imp of installed) {
            const rel = imp.relativePath;
            if (!rel || nextLoras.some((l) => l.name === rel)) continue;
            const cat = imp.meta?.category || 'character';
            const recStr = Number(imp.meta?.recommendedStrength || 0.75);
            nextLoras.push({
              name: rel,
              strengthModel: recStr,
              strengthClip: recStr,
              enabled: true,
              category: cat,
              activationMode: cat === 'character' ? 'on_mention' : 'always',
              aliases: imp.meta?.aliases || '',
              triggerWords: imp.meta?.triggerWords || imp.detectedTriggers || '',
            });
            changed = true;
          }
          let mountedOk = false;
          if (changed) {
            try {
              const mRes = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
                method: 'POST',
                body: JSON.stringify({ loras: nextLoras }),
              });
              if (mRes?.workflow && state.bootstrap) {
                state.bootstrap.workflows = (state.bootstrap.workflows || []).map((w) => (w.id === mRes.workflow.id ? mRes.workflow : w));
                mountedOk = true;
              } else if (mRes?.ok) {
                mountedOk = true;
              }
            } catch {}
          }
        }
        const firstTrig = installed[0]?.detectedTriggers || installed[0]?.meta?.triggerWords || '';
        const trigHint = firstTrig ? `（已自动提取触发词：${firstTrig.slice(0, 48)}）` : '';
        showToast(`已成功安装 ${installed.length} 个 LoRA${trigHint}${autoMount && mountedOk ? ' 并自动挂载' : ''}`, 'ok');
      }
      if (errors.length) {
        showToast(`部分安装失败：${errors[0]}`, 'error');
      }
      renderLoraLibraryView(container);
    };
    $('#cs-lora-drop-pick-btn', container)?.addEventListener('click', () => dropFileIn?.click());
    if (dropFileIn) {
      dropFileIn.onchange = () => {
        if (dropFileIn.files?.length) installDroppedLoraFiles(dropFileIn.files);
        dropFileIn.value = '';
      };
    }
    if (dropZone) {
      const setDragHi = (on) => {
        dropZone.style.borderColor = on ? '#c4b5fd' : 'rgba(167,139,250,0.42)';
        dropZone.style.background = on ? 'rgba(139,92,246,0.16)' : 'rgba(139,92,246,0.06)';
      };
      dropZone.addEventListener('dragenter', (e) => { e.preventDefault(); e.stopPropagation(); setDragHi(true); });
      dropZone.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); setDragHi(true); });
      dropZone.addEventListener('dragleave', (e) => { e.preventDefault(); e.stopPropagation(); setDragHi(false); });
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        setDragHi(false);
        if (e.dataTransfer?.files?.length) installDroppedLoraFiles(e.dataTransfer.files);
      });
    }
    const searchIn = $('#cs-lib-search', container);
    if (searchIn) {
      let libSearchComposing = false;
      const applyLibSearch = () => {
        state.loraLibQuery = searchIn.value;
        const gridEl = container.querySelector('.cs-lora-lib-grid');
        if (gridEl) {
          gridEl.innerHTML = renderLoraGridInnerHtml(getFilteredLoras());
          bindLoraCardEvents(gridEl);
        } else {
          renderLoraLibraryView(container);
        }
      };
      searchIn.addEventListener('compositionstart', () => { libSearchComposing = true; });
      searchIn.addEventListener('compositionend', () => {
        libSearchComposing = false;
        applyLibSearch();
      });
      searchIn.addEventListener('input', (e) => {
        if (e.isComposing || libSearchComposing) return;
        applyLibSearch();
      });
    }
    container.querySelectorAll('[data-lib-filter]').forEach((btn) => {
      btn.onclick = () => {
        state.loraLibFilter = btn.dataset.libFilter || 'character';
        renderLoraLibraryView(container);
      };
    });
    container.querySelectorAll('[data-lib-family]').forEach((btn) => {
      btn.onclick = () => {
        state.loraLibFamily = btn.dataset.libFamily || 'all';
        renderLoraLibraryView(container);
      };
    });

    const saveWfLoras = async (nextLoras, msg) => {
      if (!wf) return;
      const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
        method: 'POST',
        body: JSON.stringify({ loras: nextLoras }),
      });
      if (res?.workflow) replaceWorkflowInCache(res.workflow);
      if (msg) showToast(msg, 'ok');
      renderLoraLibraryView(container);
    };

    const saveLibMeta = async (loraName, patch) => {
      const res = await comfyApi('/api/collab/comfy/loras/meta', {
        method: 'PATCH',
        body: JSON.stringify({ loraName, ...patch }),
      });
      const cached = state.lorasCache.find((x) => x.name === loraName);
      if (cached && res?.meta) Object.assign(cached, res.meta);
      if (wf) {
        const cur = (wf.loras || []).find((x) => x.name === loraName);
        if (cur && res?.meta) {
          const next = (wf.loras || []).map((x) => (x.name === loraName ? {
            ...x,
            aliases: res.meta.aliases,
            triggerWords: res.meta.triggerWords,
            category: res.meta.category || x.category,
          } : x));
          await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
            method: 'POST',
            body: JSON.stringify({ loras: next }),
          }).then((r) => { if (r?.workflow) replaceWorkflowInCache(r.workflow); }).catch(() => {});
        }
      }
    };

    const bindLoraCardEvents = (scope) => {
      scope.querySelectorAll('[data-lib-mount]').forEach((btn) => {
        btn.onclick = async () => {
          const name = btn.dataset.libMount;
          const info = localLoras.find((x) => x.name === name);
          if (!wf || !info) return;
          const next = [...(wf.loras || []).filter((x) => x.name !== name), {
            name,
            enabled: true,
            strengthModel: Number(info.recommendedStrength ?? 0.75),
            strengthClip: Number(info.recommendedStrength ?? 0.75),
            category: info.category === 'character' ? 'character' : 'style',
            activationMode: info.category === 'character' ? 'mention' : 'always',
            aliases: info.aliases || '',
            triggerWords: info.triggerWords || '',
          }];
          await saveWfLoras(next, `已挂载：${info.aliases?.split(/[,，]/)[0] || name}`);
        };
      });
      scope.querySelectorAll('[data-lib-unmount]').forEach((btn) => {
        btn.onclick = async () => {
          const name = btn.dataset.libUnmount;
          if (!wf) return;
          const next = (wf.loras || []).filter((x) => x.name !== name);
          await saveWfLoras(next, `已卸载：${name}`);
        };
      });
      scope.querySelectorAll('[data-lib-toggle-cat]').forEach((btn) => {
        btn.onclick = async () => {
          const name = btn.dataset.libToggleCat;
          const nextCat = btn.dataset.nextCat === 'character' ? 'character' : 'style';
          await saveLibMeta(name, { category: nextCat });
          showToast(`已切换为${nextCat === 'character' ? '角色卡' : '画风/通用'}`, 'ok');
          renderLoraLibraryView(container);
        };
      });
      // DELETE-LORA（2026-12-19）：删除按钮 → 确认弹窗（要手动输入「删除」）→ 调后端。
      // 后端只把文件挪进 loras/_trash/，并拒绝删除还挂在工作流上的 LoRA。
      scope.querySelectorAll('[data-lib-delete]').forEach((btn) => {
        btn.onclick = () => {
          const name = btn.dataset.libDelete;
          const info = localLoras.find((x) => x.name === name);
          const label = (info?.aliases || '').split(/[,，]/)[0]?.trim() || name;
          const mounted = Boolean(wf && (wf.loras || []).some((x) => x.name === name));
          showModal('删除 LoRA', `
          <div class="cs-field">
            <div style="line-height:1.7;font-size:13px;">
              即将从 LoRA 库删除：<b>${esc(label)}</b><br>
              <span class="cs-muted" style="font-size:12px;word-break:break-all;">${esc(name)}</span>
            </div>
            ${mounted ? `<div class="cs-lora-del-warn">这个 LoRA 目前还挂在工作流上，需要先卸载才能删除。</div>` : ''}
            <div class="cs-lora-del-warn">删除后 LoRA 库里就看不到它了。文件会放进回收目录（loras/_trash），需要的话还能手动找回。</div>
            <label style="margin-top:6px;">请输入 <b>删除</b> 两个字以确认：</label>
            <input id="cs-lib-del-confirm" type="text" autocomplete="off" placeholder="删除" style="width:100%;">
          </div>
          <div class="cs-modal-foot" style="padding:12px 0 0;border:0;">
            <button type="button" class="cs-btn" data-del-cancel>取消</button>
            <button type="button" class="cs-btn danger" data-del-ok disabled>确认删除</button>
          </div>
        `, (backdrop, close) => {
            const input = backdrop.querySelector('#cs-lib-del-confirm');
            const ok = backdrop.querySelector('[data-del-ok]');
            const cancel = backdrop.querySelector('[data-del-cancel]');
            const sync = () => { ok.disabled = mounted || String(input?.value || '').trim() !== '删除'; };
            input?.addEventListener('input', sync);
            cancel.onclick = close;
            ok.onclick = async () => {
              if (ok.disabled) return;
              ok.disabled = true;
              ok.textContent = '删除中…';
              try {
                const res = await comfyApi('/api/collab/comfy/loras/delete', {
                  method: 'POST',
                  body: JSON.stringify({ loraName: name, confirm: '删除' }),
                });
                if (!res?.ok) throw new Error(res?.error || '删除失败');
                // 重新拉库列表，否则缓存里的旧条目会让卡片继续显示
                try {
                  const fresh = await comfyApi('/api/collab/comfy/loras?limit=300');
                  if (Array.isArray(fresh?.items)) state.lorasCache = fresh.items;
                } catch {}
                showToast(`已删除：${label}`, 'ok');
                close();
                renderLoraLibraryView(container);
              } catch (e) {
                ok.disabled = false;
                ok.textContent = '确认删除';
                showToast(`删除失败：${e?.message || e}`, 'err');
              }
            };
            setTimeout(() => input?.focus(), 30);
          });
        };
      });
      scope.querySelectorAll('[data-lib-act]').forEach((btn) => {
        btn.onclick = async () => {
          const name = btn.dataset.libAct;
          if (!wf) return;
          const next = (wf.loras || []).map((x) => (x.name === name ? {
            ...x,
            activationMode: x.activationMode === 'always' ? 'mention' : 'always',
          } : x));
          await saveWfLoras(next, '已切换角色触发模式');
        };
      });
      scope.querySelectorAll('.cs-lora-lib-card').forEach((card) => {
        const name = card.dataset.libLora;
        const aliasIn = card.querySelector('.cs-lib-alias-in');
        const famIn = card.querySelector('.cs-lib-family-in');
        const trigIn = card.querySelector('.cs-lib-trig-in');
        const lookIn = card.querySelector('.cs-lib-look-in');
        const fixed = card.querySelector('[data-lib-fixed]');
        if (fixed) fixed.onclick = () => openFixedPrompt(wf, [resolveLoraMetaForEntry({ name })], name, (value) => {
          fixed.textContent = value ? '已固定 · 编辑' : '固定提示词';
        });
        const saveRow = async () => {
          await saveLibMeta(name, {
            aliases: aliasIn?.value ?? '',
            family: famIn?.value ?? '',
            triggerWords: trigIn?.value ?? '',
            ...(lookIn ? { appearance: lookIn.value } : {}),
          });
          showToast('已保存资料并同步', 'ok');
          renderLoraLibraryView(container);
        };
        aliasIn?.addEventListener('change', saveRow);
        famIn?.addEventListener('change', saveRow);
        trigIn?.addEventListener('change', saveRow);
        lookIn?.addEventListener('change', saveRow);
        card.querySelector('[data-lib-save-meta]')?.addEventListener('click', saveRow);
        const sl = card.querySelector('.cs-lib-strength');
        const sv = card.querySelector('.cs-lib-strength-val');
        const commitLibStrength = async (rawVal) => {
          if (!wf) return;
          const parsed = Number(rawVal);
          if (!Number.isFinite(parsed)) {
            if (sv && sl) sv.value = Number(sl.value).toFixed(2);
            return;
          }
          const v = Math.round(Math.max(-2, Math.min(2, parsed)) * 100) / 100;
          if (sl) sl.value = String(Math.max(-1.5, Math.min(1.8, v)));
          if (sv) sv.value = v.toFixed(2);
          const next = (wf.loras || []).map((x) => (x.name === name ? { ...x, strengthModel: v, strengthClip: v } : x));
          await saveWfLoras(next, `权重已调为 ${v.toFixed(2)}`);
        };
        if (sl) {
          sl.addEventListener('input', () => { if (sv) sv.value = Number(sl.value).toFixed(2); });
          sl.addEventListener('change', () => commitLibStrength(sl.value));
        }
        if (sv) {
          sv.addEventListener('input', () => {
            const n = Number(sv.value);
            if (sl && Number.isFinite(n)) sl.value = String(Math.max(-1.5, Math.min(1.8, n)));
          });
          sv.addEventListener('change', () => commitLibStrength(sv.value));
          sv.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sv.blur(); } });
        }
        const rSearch = card.querySelector('.cs-lib-roster-search');
        if (rSearch) {
          rSearch.addEventListener('input', () => {
            const rq = rSearch.value.trim().toLowerCase();
            card.querySelectorAll('.cs-lora-roster-chip').forEach((ch) => {
              ch.style.display = (!rq || String(ch.dataset.rosterHay || '').includes(rq)) ? '' : 'none';
            });
          });
        }
      });
      scope.querySelectorAll('[data-lib-use-char]').forEach((btn) => {
        btn.onclick = async () => {
          const name = btn.dataset.libUseChar;
          const trig = String(btn.dataset.libUseTrig || '').trim();
          const alias = String(btn.dataset.libUseAlias || trig).trim();
          const insertToken = trig || alias;
          const imgWf = (wf && wf.kind !== 'video')
            ? wf
            : (state.bootstrap?.workflows || []).find((w) => w.kind !== 'video');
          if (!imgWf) {
            showToast('请先在生图创作中部署一个生图基底工作流', 'warn');
            return;
          }
          // Ensure mounted as character card (on_mention mode)
          if (!(imgWf.loras || []).some((x) => x.name === name)) {
            const info = localLoras.find((x) => x.name === name) || {};
            const next = [...(imgWf.loras || []), {
              name,
              enabled: true,
              strengthModel: Number(info.recommendedStrength ?? 0.75),
              strengthClip: Number(info.recommendedStrength ?? 0.75),
              category: 'character',
              activationMode: 'on_mention',
              aliases: info.aliases || alias,
              triggerWords: info.triggerWords || trig,
            }];
            await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(imgWf.id)}/loras`, {
              method: 'POST',
              body: JSON.stringify({ loras: next }),
            }).then((r) => { if (r?.workflow) replaceWorkflowInCache(r.workflow); }).catch(() => {});
          }
          // Strip leftover triggers / appearance tokens from OTHER mounted character cards before switching
          const metaByName = new Map(localLoras.map((x) => [x.name, x]));
          const splitCsv = (s) => String(s || '').split(/[,，\n]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
          const ownInfo = metaByName.get(name) || {};
          const ownTokens = new Set([
            ...splitCsv(trig), ...splitCsv(alias),
            ...splitCsv(ownInfo.triggerWords), ...splitCsv(ownInfo.aliases), ...splitCsv(ownInfo.appearance),
          ]);
          const otherCharTokens = new Set();
          for (const mounted of (imgWf.loras || [])) {
            if (!mounted || mounted.name === name) continue;
            const mInfo = metaByName.get(mounted.name) || {};
            const isOtherChar = mounted.category === 'character' || mounted.activationMode === 'on_mention' || mounted.activationMode === 'mention' || mInfo.category === 'character';
            if (!isOtherChar) continue;
            for (const rawTok of [
              ...splitCsv(mounted.triggerWords), ...splitCsv(mInfo.triggerWords),
              ...splitCsv(mounted.appearance), ...splitCsv(mInfo.appearance),
            ]) {
              if (rawTok && !ownTokens.has(rawTok)) otherCharTokens.add(rawTok);
            }
          }
          const curPosRaw = String(imgWf.params?.positive || '').trim();
          const cleanedCurPos = curPosRaw
            ? curPosRaw.split(/[,，\n]+/).map((s) => s.trim()).filter((seg) => {
              if (!seg) return false;
              const low = seg.toLowerCase();
              return !otherCharTokens.has(low);
            }).join(', ')
            : '';
          const hasInsert = insertToken && cleanedCurPos.toLowerCase().split(/[,，\n]+/).map((s) => s.trim()).includes(insertToken.toLowerCase());
          const nextPos = hasInsert
            ? cleanedCurPos
            : (insertToken ? (cleanedCurPos ? `${insertToken}, ${cleanedCurPos}` : `${insertToken}, 1girl, solo, masterpiece, best quality`) : cleanedCurPos);
          await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(imgWf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: { positive: nextPos } }),
          }).then((r) => { if (r?.workflow) replaceWorkflowInCache(r.workflow); }).catch(() => {});
          state.studioMode = 'image';
          state.selectedWorkflowId = imgWf.id;
          state.viewTab = 'workbench';
          state.rightTab = 'prompt';
          state.polisherDraft = state.polisherDraft
            ? (state.polisherDraft.includes(alias) ? state.polisherDraft : `${alias}，${state.polisherDraft}`)
            : `${alias}，`;
          updateHeaderPills();
          showToast(`已点名「${alias}」(${trig}) 并切回生图工作台`, 'ok');
          renderBody();
        };
      });
    };
    bindLoraCardEvents(container);
  }

  function fixedPromptButton(sorted) {
    const card = sorted.find((entry) => entry.matched)?.m || sorted[0].m;
    return `<button type="button" class="cs-link-btn" data-cs-fixed="${esc(card.name)}">固定提示词</button>`;
  }

  function openFixedPrompt(wf, cards, selected, onSaved) {
    const options = cards.map((c) => {
      const label = c.aliases || c.triggerWords || c.name;
      return `<option value="${esc(c.name)}" ${c.name === selected ? 'selected' : ''}>${esc(label)}${(c.fixedPrompt || c.fixedNegative) ? ' · 已固定' : ''}</option>`;
    }).join('');
    if (!options) return;
    const positive = String($('#cs-direct-pos')?.value ?? getDirectPromptDraft(wf).pos).trim();
    const negative = String($('#cs-direct-neg')?.value ?? getDirectPromptDraft(wf).neg).trim();
    showModal('角色卡 · 固定微调提示词', `
      <div class="cs-fixed-editor">
        <div class="cs-field"><label for="cs-fixed-card">保存到角色</label>
          <select id="cs-fixed-card">${options}</select>
          <small class="cs-muted" id="cs-fixed-path"></small>
        </div>
        <div class="cs-field"><label for="cs-fixed-text">固定正向微调词（点名出图自动加在角色触发词后）</label>
          <textarea id="cs-fixed-text" maxlength="4000" rows="4" placeholder="只填想长期保留的微调偏好，如 huge breasts, white thighhighs（勿重复默认外观）"></textarea>
        </div>
        <div class="cs-field"><label for="cs-fixed-neg">固定负向排除词（可选，点名时自动加入负向）</label>
          <textarea id="cs-fixed-neg" maxlength="4000" rows="3" placeholder="如 ponytail, see-through, sideboob, cleavage cutout"></textarea>
          <small class="cs-muted">同一张 LoRA 卡跨工作流共用。只保留长期微调，一次性场景动作可以删掉。</small>
        </div>
        <div class="cs-fixed-actions">
          <button type="button" class="cs-btn sm" id="cs-fixed-take" ${positive ? '' : 'disabled'}>取当前正向词</button>
          <button type="button" class="cs-btn sm" id="cs-fixed-take-neg" ${negative ? '' : 'disabled'}>取当前负向词</button>
          <button type="button" class="cs-btn sm" id="cs-fixed-clear">清空</button>
          <button type="button" class="cs-btn primary" id="cs-fixed-save">保存</button>
        </div>
        <span class="cs-muted" role="status" id="cs-fixed-status"></span>
      </div>`, (modal, close) => {
      const select = $('#cs-fixed-card', modal);
      const field = $('#cs-fixed-text', modal);
      const negField = $('#cs-fixed-neg', modal);
      const status = $('#cs-fixed-status', modal);
      const save = $('#cs-fixed-save', modal);
      const take = $('#cs-fixed-take', modal);
      const takeNeg = $('#cs-fixed-take-neg', modal);
      const clear = $('#cs-fixed-clear', modal);
      let active = '', initial = '', initialNeg = '';
      const sync = () => {
        const curPos = field.value.trim();
        const curNeg = negField.value.trim();
        const dirty = initial !== curPos || initialNeg !== curNeg;
        const tooLong = field.value.length > 4000 || negField.value.length > 4000;
        const hasAny = Boolean(curPos || curNeg);
        const hadAny = Boolean(initial || initialNeg);
        save.disabled = !dirty || tooLong;
        select.disabled = dirty;
        clear.disabled = !(field.value || negField.value);
        save.textContent = hasAny ? '保存' : '取消固定';
        status.textContent = tooLong ? '超过 4000 字，请精简后保存' :
          (dirty ? '保存后生效，关闭可放弃修改' : hadAny ? '已固定，清空后保存即可取消' : '这张角色卡还没有固定词');
      };
      select.onchange = async () => {
        active = select.value;
        $('#cs-fixed-path', modal).textContent = active;
        const card = cards.find((c) => c.name === active);
        let meta = card?.cacheMeta;
        if (!meta) {
          select.disabled = field.disabled = negField.disabled = take.disabled = takeNeg.disabled = clear.disabled = save.disabled = true;
          status.textContent = '正在读取角色卡…';
          try {
            const data = await comfyApi('/api/collab/comfy/loras?q=' + encodeURIComponent(active));
            meta = data.items?.find((item) => item.name === active);
            if (!meta) throw new Error();
          } catch {
            status.textContent = '未能读取这张卡，请在角色库确认文件后重试';
            select.disabled = false;
            return;
          }
        }
        field.disabled = false;
        negField.disabled = false;
        take.disabled = !positive;
        takeNeg.disabled = !negative;
        initial = field.value = meta.fixedPrompt || '';
        initialNeg = negField.value = meta.fixedNegative || '';
        sync();
      };
      field.oninput = sync;
      negField.oninput = sync;
      take.onclick = () => { field.value = positive; sync(); field.focus(); };
      takeNeg.onclick = () => { negField.value = negative; sync(); negField.focus(); };
      clear.onclick = () => { field.value = ''; negField.value = ''; sync(); field.focus(); };
      save.onclick = async () => {
        const fixedPrompt = field.value.trim();
        const fixedNegative = negField.value.trim();
        const patchBody = { loraName: active };
        if (fixedPrompt !== initial || fixedNegative === initialNeg) patchBody.fixedPrompt = fixedPrompt;
        if (fixedNegative !== initialNeg) patchBody.fixedNegative = fixedNegative;
        select.disabled = field.disabled = negField.disabled = take.disabled = takeNeg.disabled = clear.disabled = save.disabled = true;
        status.textContent = '正在保存…';
        try {
          const result = await comfyApi('/api/collab/comfy/loras/meta', {
            method: 'PATCH', body: JSON.stringify(patchBody),
          });
          if ('fixedPrompt' in patchBody && result?.meta?.fixedPrompt !== fixedPrompt) throw new Error('本机创作服务未确认保存，请更新客户端后重试');
          if ('fixedNegative' in patchBody && result?.meta?.fixedNegative !== undefined && result.meta.fixedNegative !== fixedNegative) {
            throw new Error('本机创作服务未确认保存固定负向词，请更新客户端后重试');
          }
          const cached = state.lorasCache.find((item) => item.name === active);
          if (cached) {
            cached.fixedPrompt = fixedPrompt;
            cached.fixedNegative = fixedNegative;
          } else {
            state.lorasCache.push(result.meta);
          }
        } catch (err) {
          field.disabled = false;
          negField.disabled = false;
          take.disabled = !positive;
          takeNeg.disabled = !negative;
          sync();
          status.textContent = err?.message || '没有保存成功，请检查本机连接后重试';
          return;
        }
        close();
        showToast((fixedPrompt || fixedNegative) ? '已固定，下次点名出图自动带上' : '已取消固定提示词', 'ok');
        onSaved?.(fixedPrompt);
      };
      select.onchange();
    });
  }

  function renderPolisherCharBarInnerHtml(wf, draftText = '') {
    const charEntries = (Array.isArray(wf?.loras) ? wf.loras : [])
      .filter((l) => l && l.enabled !== false)
      .map((l) => resolveLoraMetaForEntry(l))
      .filter((m) => m.category === 'character');
    if (!charEntries.length) return '';
    const refCur = state.polisherUseCurrent ? String(wf?.params?.positive || '') : '';
    const sorted = charEntries.map((m) => ({
      m,
      matched: m.activationMode === 'always' || doesTextMatchCharLora(m, draftText, refCur),
    })).sort((a, b) => (a.matched === b.matched ? 0 : (a.matched ? -1 : 1)));
    const maxVisible = state.charBarExpanded ? sorted.length : 6;
    const shown = sorted.slice(0, maxVisible);
    const hiddenCnt = Math.max(0, sorted.length - shown.length);
    const pills = shown.map(({ m, matched }) => {
      const dispName = (m.aliases || '').split(/[,，、/|;\s]+/).find(Boolean) || m.triggerWords || m.name;
      const insertTok = dispName;
      const tip = m.activationMode === 'always'
        ? `已设为始终锁死：每次都会调用 ${m.triggerWords || m.name}`
        : (matched
          ? `已点名激活：本次会加载「${m.name}」并注入 ${m.triggerWords || dispName}`
          : `待命中（未点名不加载）：点击插入「${insertTok}」即可调用`);
      return `<button type="button" class="cs-mini-tag cs-char-pill ${matched ? 'is-char-matched' : 'is-char-standby'}" data-pol-char-insert="${esc(insertTok)}" title="${esc(tip)}">${matched ? '✓' : '○'} ${esc(dispName)}${(m.fixedPrompt || m.fixedNegative) ? ' · 固' : ''}</button>`;
    }).join(' ');
    const moreBtn = hiddenCnt > 0
      ? `<button type="button" class="cs-link-btn" data-toggle-char-bar="1" style="font-size:11px;">+${hiddenCnt} 展开</button>`
      : (sorted.length > 6 ? '<button type="button" class="cs-link-btn" data-toggle-char-bar="1" style="font-size:11px;">收起</button>' : '');
    return `<span class="cs-muted">角色卡(${sorted.length})：${pills} ${moreBtn} ${fixedPromptButton(sorted)} <button type="button" class="cs-link-btn" data-open-lora-lib="1" style="font-size:11px;">进角色库→</button></span>`;
  }

  function renderDirectCharBarInnerHtml(wf, posText = '') {
    const charEntries = (Array.isArray(wf?.loras) ? wf.loras : [])
      .filter((l) => l && l.enabled !== false)
      .map((l) => resolveLoraMetaForEntry(l))
      .filter((m) => m.category === 'character');
    if (!charEntries.length) return '';
    const sorted = charEntries.map((m) => ({
      m,
      matched: m.activationMode === 'always' || doesTextMatchCharLora(m, posText),
    })).sort((a, b) => (a.matched === b.matched ? 0 : (a.matched ? -1 : 1)));
    const maxVisible = state.charBarExpanded ? sorted.length : 8;
    const shown = sorted.slice(0, maxVisible);
    const hiddenCnt = Math.max(0, sorted.length - shown.length);
    return `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <span class="cs-muted" style="font-size:10.5px;">角色 · ${sorted.length}</span>
        <div style="display:flex;gap:8px;align-items:center;">
          ${hiddenCnt > 0 ? `<button type="button" class="cs-link-btn" data-toggle-char-bar="1" style="font-size:11px;">展开全部 (+${hiddenCnt})</button>` : (sorted.length > 8 ? '<button type="button" class="cs-link-btn" data-toggle-char-bar="1" style="font-size:11px;">收起</button>' : '')}
          ${fixedPromptButton(sorted)}
          <button type="button" class="cs-link-btn" data-open-lora-lib="1" style="font-size:11px;">独立角色库→</button>
        </div>
      </div>
      <div class="cs-tag-chips">
        ${shown.map(({ m, matched }) => {
          const disp = (m.aliases || '').split(/[,，、/|;\s]+/).find(Boolean) || m.triggerWords || m.name;
          const trig = m.triggerWords || disp;
          return `<button type="button" class="cs-tag-chip is-char-chip ${matched ? 'is-on' : ''}" data-direct-tag="${esc(trig)}" title="${esc(matched ? `已点名：本次会加载 ${m.name}` : `点击插入 ${trig} 并调用 ${m.name}`)}">${matched ? '✓ ' : '○ '}${esc(disp)}${(m.fixedPrompt || m.fixedNegative) ? ' · 固' : ''}</button>`;
        }).join('')}
      </div>
    `;
  }

  const DIRECT_QUICK_TAGS = [
    'masterpiece, best quality',
    'soft rim lighting',
    'cinematic depth of field',
    'detailed eyes',
    'upper body portrait',
    'full body',
    'dynamic pose',
  ];

  function getDirectPromptDraft(wf) {
    if (!wf?.id) return { pos: '', neg: '', rev: 0 };
    const rev = Number(wf.revision || 0);
    const cached = state.directDraftByWfId.get(wf.id);
    if (cached && cached.rev === rev) return cached;
    const fresh = {
      pos: String(wf.params?.positive || ''),
      neg: String(wf.params?.negative || ''),
      rev,
    };
    state.directDraftByWfId.set(wf.id, fresh);
    return fresh;
  }

  function extractEnabledLoraTriggerTags(wf) {
    const out = [];
    const seen = new Set();
    for (const l of (Array.isArray(wf?.loras) ? wf.loras : [])) {
      if (!l || l.enabled === false) continue;
      const { triggerWords, category } = resolveLoraMetaForEntry(l);
      if (category === 'character' || !triggerWords) continue;
      for (const raw of String(triggerWords).split(/[,\n，]+/)) {
        const tok = raw.trim();
        if (!tok) continue;
        const key = tok.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tok);
      }
    }
    return out.slice(0, 12);
  }

  function togglePromptToken(promptText = '', token = '') {
    const cleanTok = String(token || '').trim();
    if (!cleanTok) return String(promptText || '');
    const cur = String(promptText || '');
    const lowerCur = cur.toLowerCase();
    const lowerTok = cleanTok.toLowerCase();
    if (lowerCur.includes(lowerTok)) {
      const parts = cur.split(',').map((s) => s.trim()).filter(Boolean);
      const filtered = parts.filter((p) => p.toLowerCase() !== lowerTok);
      if (filtered.length !== parts.length) return filtered.join(', ');
    }
    return cur.trim() ? `${cur.trim().replace(/,\s*$/, '')}, ${cleanTok}` : cleanTok;
  }

  function renderRightInspector(wf) {
    const p = wf.params || {};
    const loras = wf.loras || [];
    const isPreset = wf.mode === 'preset';
    const localLoras = state.lorasCache || [];
    const boundRoom = state.boundRoomByWfId.get(wf.id);
    const ab = state.aiBridge;
    const rt = (state.rightTab === 'director' && wf.kind !== 'video') ? 'prompt' : (state.rightTab || 'prompt');

    const vramEst = wf.lastValidation?.vramEstimate;
    const vramLevel = vramEst?.level === 'high_risk' ? 'danger' : (vramEst?.level === 'tight' ? 'warn' : 'ok');
    const vramPillHtml = `<span class="cs-pill ${vramLevel}" title="当前工作流预估显存占用" style="height:24px;padding:0 8px;font-size:11px;"><span class="cs-dot"></span><span>~${esc(vramEst?.estimatedGB ?? '?')} GB</span></span>`;

    const renderLiveSideProgressHtml = () => {
      const preferred = pickActiveLiveJob(state.bootstrap?.jobs || []);
      const liveJob = preferred
        || ((state.activeJob && ['running', 'queued'].includes(state.activeJob.status)) ? state.activeJob : null);
      if (!liveJob) return '';
      const isRun = liveJob.status === 'running';
      const st = Math.max(1, Number(liveJob.videoSegmentTotal) || 1);
      const sc = Math.max(0, Number(liveJob.videoSegmentCurrent) || 0);
      const bt = Math.max(1, Number(liveJob.batchTotal) || 1);
      const bc = Math.max(0, Number(liveJob.batchCurrent) || 0);
      const pct = Number(liveJob.progress?.percent || 0);
      const val = Number(liveJob.progress?.value || 0);
      const max = Number(liveJob.progress?.max || 0);
      const overallPct = st > 1 && isRun
        ? Math.min(99, Math.max(2, Math.round((((Math.max(1, sc) - 1) + (pct / 100)) / st) * 100)))
        : (bt > 1 && isRun
          ? Math.min(100, Math.round((((Math.max(1, bc) - 1) + (pct / 100)) / bt) * 100))
          : pct);
      const segPrefix = st > 1 ? `第 ${Math.max(1, sc)}/${st} 段 · ` : '';
      const batchPrefix = bt > 1 ? `连抽 ${Math.max(1, bc)}/${bt} · ` : '';
      const titleTxt = isRun
        ? `${batchPrefix}${segPrefix}${liveJob.kind === 'video' ? '正在生成视频' : '正在生成画面'}`
        : (st > 1 ? `排队等待 ${st} 段长视频…` : '排队等待本机 GPU…');
      const detailTxt = `${liveJob.progress?.nodeTitle || (isRun ? '加载模型与采样中…' : '等待前序任务完成…')}${max ? ` (${val}/${max} · ${pct}%)` : ''}`;
      const segPipsHtml = st > 1 && st <= 12
        ? `<div class="cs-side-seg-pips">${Array.from({ length: st }, (_, idx) => `<i class="cs-seg-pip ${idx < Math.max(0, sc - 1) ? 'is-done' : (isRun && idx === Math.max(0, sc - 1) ? 'is-active' : '')}" title="第 ${idx + 1}/${st} 段"></i>`).join('')}</div>`
        : '';
      return `
        <div class="cs-side-prog ${isRun ? 'is-running' : ''}" id="cs-side-prog-box" data-job-id="${esc(liveJob.id)}">
          <div class="cs-side-prog-head">
            <div style="display:flex;align-items:center;gap:6px;min-width:0;">
              <span class="cs-ai-spinner"></span>
              <b id="cs-side-prog-status">${esc(titleTxt)}</b>
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <span class="cs-mini-tag is-bound cs-num-tag" id="cs-side-prog-pct">${overallPct}%</span>
              <button type="button" class="cs-btn sm danger" data-cancel-live-job="${esc(liveJob.id)}" title="立即停止当前渲染任务">停止</button>
            </div>
          </div>
          <div class="cs-bar" style="height:6px;"><i id="cs-side-prog-fill" style="width:${overallPct}%"></i></div>
          ${segPipsHtml}
          <div class="cs-side-prog-detail" id="cs-side-prog-detail">${esc(detailTxt)}</div>
        </div>
      `;
    };
    const sideLiveProgHtml = renderLiveSideProgressHtml();

    const outputJobs = (state.bootstrap?.jobs || []).filter((j) => (j.outputs || []).length > 0);
    const isVidWf = wfDomain(wf) === 'video';
    const galleryItems = outputJobs
      .flatMap((j) => (j.outputs || []).slice().reverse()
        .filter((o) => outputMatchesDomain(o, isVidWf))
        .map((o) => ({ ...o, jobName: j.workflowName, jobId: j.id, wfId: j.workflowId })))
      .slice(0, 300);
    const runBtnLabel = getRunButtonLabel(wf);

    const exportedFilesMap = state.bootstrap?.exportedOutputs?.files || {};
    const exportDirPath = state.bootstrap?.exportedOutputs?.exportDir || '';

    const renderVideoQuickStripHtml = (targetWf) => {
      if (!targetWf || targetWf.kind !== 'video' || !['wan_video', 'wan22_moe_video', 'ltx_video'].includes(targetWf.loaderFamily)) return '';
      const tp = targetWf.params || {};
      const curImg = String(tp.inputImage || '').trim();
      const segs = Math.max(1, Math.min(20, Math.round(Number(tp.videoSegments) || 1)));
      const segLen = Math.max(9, Number(tp.length || 49));
      const fpsNum = Math.max(8, Number(tp.fps || 16));
      const wNum = Number(tp.width || 832);
      const hNum = Number(tp.height || 480);
      const orientTag = hNum > wNum ? '竖屏' : (wNum > hNum ? '横屏' : '方图');
      const totalFrames = Math.max(segLen, segLen * segs - (segs - 1));
      const estSec = (totalFrames / fpsNum).toFixed(1);
      const isWan22Moe = targetWf.loaderFamily === 'wan22_moe_video' && targetWf.mode === 'preset';
      let l2vBtnHtml = '';
      if (isWan22Moe) {
        const catItem = (state.bootstrap?.catalog?.items || []).find((c) => c.id === targetWf.presetId)
          || (state.bootstrap?.catalog?.items || []).find((c) => c.id === 'wan22-i2v-a14b-gguf');
        const l2vChecks = (catItem?.assetChecks || []).filter((a) => a.slot === 'loraLightx2vHigh' || a.slot === 'loraLightx2vLow');
        const missingL2v = l2vChecks.filter((a) => !a.found && a.downloadable);
        const l2vReady = l2vChecks.length === 2 && missingL2v.length === 0;
        const l2vEnabled = Boolean(tp.lightx2vEnabled);
        const dlTasks = state.bootstrap?.downloads?.tasks || [];
        const l2vDownloading = dlTasks.some((t) => ['queued', 'downloading', 'verifying'].includes(t.status) && (t.slot === 'loraLightx2vHigh' || t.slot === 'loraLightx2vLow'));
        const canLocalDl = Boolean(state.bootstrap?.localExecution && hasModelDirectory(state.bootstrap));
        if (l2vReady) {
          l2vBtnHtml = `<button type="button" class="cs-btn sm ${l2vEnabled ? 'lavender' : ''}" id="cs-l2v-toggle-btn" title="${l2vEnabled ? '已挂载 LightX2V 双专家 6步加速，点击切回标准步数' : '开启 LightX2V 6步极速加速（提速 4~8×）'}">${csIcon('zap', 11)}<span>${l2vEnabled ? `LightX2V · ${Number(tp.steps || 6)}步已开` : '开启 LightX2V 极速'}</span></button>`;
        } else if (canLocalDl) {
          l2vBtnHtml = `<button type="button" class="cs-btn sm primary" id="cs-l2v-dl-btn" data-l2v-preset="${esc(catItem?.id || targetWf.presetId || 'wan22-i2v-a14b-gguf')}" data-l2v-slots="${esc(missingL2v.map((a) => a.slot).join(','))}" ${l2vDownloading ? 'disabled' : ''}>${csIcon('download', 11)}<span>${l2vDownloading ? '加速包下载中…' : '下载 LightX2V 加速包'}</span></button>`;
        }
      }
      const shortImg = curImg ? (curImg.length > 20 ? `…${curImg.slice(-18)}` : curImg) : '未选首帧（纯文生）';
      const directorDesc = state.directorKeyframes.length >= 2
        ? `分镜桥接已排 ${state.directorKeyframes.length} 镜 · 去「导演长片」调整`
        : (segs > 1
          ? `当前已设 ${segs} 段接力 (~${estSec}s) · 去「导演长片」改分镜/接力`
          : '打开「导演长片」：AI 自动分镜拍长片 / 多图桥接 / 20段接力');
      return `
        <div class="cs-vid-quickbar">
          <div class="cs-i2v-head">
            <span style="display:inline-flex;align-items:center;gap:5px;font-weight:600;">${csIcon('film', 12)}<span>画面与视频配置</span></span>
            <span class="cs-mini-tag is-bound cs-num-tag" title="当前画幅、单段帧数与预计总时长（选首帧时自动匹配原图横竖比防裁切）">${orientTag} ${wNum}×${hNum} · ${segLen}帧 · ~${estSec}s</span>
          </div>
          <div class="cs-vid-quickbar-row">
            <span class="cs-vid-frame-pill ${curImg ? 'is-set' : ''}" title="${esc(curImg || '未选首帧图（默认纯文生 T2V）')}">${csIcon('image', 11)}<span>${esc(shortImg)}</span></span>
            <button type="button" class="cs-btn sm" id="cs-i2v-upload-btn" title="从电脑上传首帧图（自动适配横竖画幅）">传首帧</button>
            <input type="file" id="cs-i2v-file-in" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
            <button type="button" class="cs-btn sm" id="cs-i2v-pick-out-btn" title="从生图成品选取首帧（自动适配横竖画幅）">选成品</button>
            ${curImg ? `<button type="button" class="cs-btn sm danger" id="cs-i2v-clear-btn" title="清除首帧">${csIcon('x', 11)}</button>` : ''}
          </div>
          <div class="cs-vid-quickbar-row">
            ${targetWf.mode === 'preset' ? `
              <div class="cs-dir-chip-group" style="flex:0 0 auto;">
                ${[[49, '49帧·3s'], [81, '81帧·5s']].map(([flen, flabel]) => `<button type="button" class="cs-seg-chip ${segLen === flen ? 'active' : ''}" data-vid-len="${flen}">${flabel}</button>`).join('')}
              </div>
            ` : ''}
            ${l2vBtnHtml}
          </div>
          <button type="button" class="cs-vid-dir-link" id="cs-jump-director">
            <span>${esc(directorDesc)}</span>
            ${csIcon('arrowRight', 12)}
          </button>
        </div>
      `;
    };

    const renderVideoI2vBoxHtml = (targetWf) => {
      if (!targetWf || targetWf.kind !== 'video' || !['wan_video', 'wan22_moe_video', 'ltx_video'].includes(targetWf.loaderFamily)) return '';
      const tp = targetWf.params || {};
      const curImg = String(tp.inputImage || '').trim();
      const curEndImg = String(tp.endImage || '').trim();
      const supportsEndFrame = ['wan_video', 'wan22_moe_video'].includes(targetWf.loaderFamily);
      const showEndRow = supportsEndFrame && (targetWf.presetId === 'wan21-flf2v-14b-gguf' || Boolean(curEndImg) || state.showEndFrameRow);
      const segs = Math.max(1, Math.min(20, Math.round(Number(tp.videoSegments) || 1)));
      const segLen = Math.max(9, Number(tp.length || 49));
      const fpsNum = Math.max(8, Number(tp.fps || 16));
      const totalFrames = Math.max(segLen, segLen * segs - (segs - 1));
      const estDuration = (totalFrames / fpsNum).toFixed(1);
      const segPrompts = Array.isArray(tp.videoSegmentPrompts) ? tp.videoSegmentPrompts : [];

      const isWan22Moe = targetWf.loaderFamily === 'wan22_moe_video' && targetWf.mode === 'preset';
      let l2vHtml = '';
      if (isWan22Moe) {
        const catItem = (state.bootstrap?.catalog?.items || []).find((c) => c.id === targetWf.presetId)
          || (state.bootstrap?.catalog?.items || []).find((c) => c.id === 'wan22-i2v-a14b-gguf');
        const l2vChecks = (catItem?.assetChecks || []).filter((a) => a.slot === 'loraLightx2vHigh' || a.slot === 'loraLightx2vLow');
        const missingL2v = l2vChecks.filter((a) => !a.found && a.downloadable);
        const l2vReady = l2vChecks.length === 2 && missingL2v.length === 0;
        const l2vEnabled = Boolean(tp.lightx2vEnabled);
        const dlTasks = state.bootstrap?.downloads?.tasks || [];
        const l2vDownloading = dlTasks.some((t) => ['queued', 'downloading', 'verifying'].includes(t.status) && (t.slot === 'loraLightx2vHigh' || t.slot === 'loraLightx2vLow'));
        const l2vMissGB = missingL2v.reduce((acc, a) => acc + (Number(a.approxGB) || 0), 0);
        const canLocalDl = Boolean(state.bootstrap?.localExecution && hasModelDirectory(state.bootstrap));
        const mirrorLabel = state.bootstrap?.config?.downloadMirror === 'huggingface' ? 'HF' : '国内镜像';
        l2vHtml = `
          <div class="cs-l2v-section ${l2vEnabled ? 'is-active' : ''}">
            <div class="cs-i2v-head">
              <span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;">${csIcon('zap', 12)}<span>LightX2V 4~6 步极速加速</span></span>
              <span class="cs-mini-tag ${l2vEnabled ? 'is-bound' : ''}">${l2vEnabled ? `已开启 · ${Number(tp.steps || 6)}步 / CFG ${Number(tp.cfg || 1)}` : (l2vReady ? '加速包已就绪' : '提速 6~10×')}</span>
            </div>
            ${l2vReady ? `
              <div class="cs-l2v-row">
                <span class="cs-muted" style="font-size:11px;line-height:1.4;">${l2vEnabled ? '双专家已挂载 LightX2V 蒸馏 LoRA（6 步 · CFG 1.0），单段耗时由 ~20 分钟降至 ~2~3 分钟。' : '点击一键挂载高噪 + 低噪加速 LoRA，自动切至 6 步 / CFG 1.0 极速出片。'}</span>
                <button type="button" class="cs-btn sm ${l2vEnabled ? 'lavender' : 'primary'}" id="cs-l2v-toggle-btn">${csIcon('zap', 11)}<span>${l2vEnabled ? '关闭极速' : '开启极速'}</span></button>
              </div>
            ` : `
              <div class="cs-muted" style="font-size:11px;line-height:1.45;">下载一对高噪/低噪蒸馏 LoRA（约 ${l2vMissGB > 0 ? l2vMissGB.toFixed(2) : '1.17'} GB），开启后步数从 20 降至 6、CFG 降至 1.0，出片提速 6~10 倍。</div>
              <div class="cs-i2v-actions">
                ${canLocalDl ? `<button type="button" class="cs-btn sm primary" id="cs-l2v-dl-btn" data-l2v-preset="${esc(catItem?.id || targetWf.presetId || 'wan22-i2v-a14b-gguf')}" data-l2v-slots="${esc(missingL2v.map((a) => a.slot).join(','))}" ${l2vDownloading ? 'disabled' : ''}>${csIcon('download', 11)}<span>${l2vDownloading ? '正在左下角下载加速包…' : `一键${mirrorLabel}下载加速 LoRA (${l2vMissGB > 0 ? l2vMissGB.toFixed(2) : '1.17'}G)`}</span></button>` : '<span class="cs-muted" style="font-size:11px;">请在本机客户端配置 ComfyUI 目录后下载</span>'}
                ${l2vEnabled ? `<button type="button" class="cs-btn sm danger" id="cs-l2v-toggle-btn">关闭加速开关</button>` : ''}
              </div>
            `}
          </div>
        `;
      }

      return `
        <div class="cs-i2v-box">
          <div class="cs-i2v-head">
            <span style="display:inline-flex;align-items:center;gap:5px;font-weight:600;">${csIcon('film', 12)}<span>首帧 / 尾帧与长视频接力</span></span>
            <span class="cs-mini-tag ${curImg ? 'is-bound' : ''}">${curImg ? (curEndImg ? '首尾帧控' : 'I2V 已启用') : '纯文生 T2V'}</span>
          </div>
          <div class="cs-muted" style="font-size:11px;word-break:break-all;">${curImg ? `首帧：<code>${esc(curImg)}</code>` : '不选首帧时使用文字生成视频。'}</div>
          <div class="cs-i2v-actions">
            <button type="button" class="cs-btn sm" id="cs-i2v-upload-btn">${csIcon('import', 11)}<span>传首帧</span></button>
            <input type="file" id="cs-i2v-file-in" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
            <button type="button" class="cs-btn sm" id="cs-i2v-pick-out-btn">${csIcon('image', 11)}<span>从成品选首帧</span></button>
            ${curImg ? `<button type="button" class="cs-btn sm danger" id="cs-i2v-clear-btn">${csIcon('x', 11)}<span>清首帧</span></button>` : ''}
            ${supportsEndFrame && !showEndRow ? `<button type="button" class="cs-btn sm" id="cs-flf-show-btn" title="设置目标结束画面（配合 Wan FLF2V/I2V 实现首尾帧精准过渡）">+ 尾帧目标图</button>` : ''}
          </div>
          ${showEndRow ? `
            <div style="padding-top:4px;border-top:1px dashed rgba(45,212,191,0.18);display:flex;flex-direction:column;gap:5px;">
              <div class="cs-muted" style="font-size:11px;word-break:break-all;">${curEndImg ? `尾帧 (FLF2V)：<code>${esc(curEndImg)}</code>` : '尾帧（可选）'}</div>
              <div class="cs-i2v-actions">
                <button type="button" class="cs-btn sm" id="cs-flf-upload-btn">${csIcon('import', 11)}<span>传尾帧</span></button>
                <input type="file" id="cs-flf-file-in" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                <button type="button" class="cs-btn sm" id="cs-flf-pick-btn">${csIcon('image', 11)}<span>从成品选尾帧</span></button>
                ${curEndImg ? `<button type="button" class="cs-btn sm danger" id="cs-flf-clear-btn">${csIcon('x', 11)}<span>清尾帧</span></button>` : ''}
              </div>
            </div>
          ` : ''}
          ${l2vHtml ? `<details class="cs-read cs-fold" data-read="acceleration"><summary>视频加速</summary><div class="cs-fold-body">
          ${l2vHtml}
</div></details>` : ''}
          ${targetWf.mode === 'preset' ? `
<details class="cs-read cs-fold" data-read="segments"><summary>长视频接力 · ${segs} 段</summary><div class="cs-fold-body">
            <div class="cs-seg-section">
              <div class="cs-i2v-head">
                <span style="font-size:11.5px;font-weight:600;">长视频接力（最高 20 段）</span>
                <span class="cs-mini-tag ${segs > 1 ? 'is-bound' : ''}">预计 ~${estDuration}s（不增显存峰值）</span>
              </div>
              <div class="cs-seg-len-row">
                <span class="cs-muted" style="font-size:10.5px;">单段时长：</span>
                ${[[49, '49帧 (~3s)'], [81, '81帧 (~5s)']].map(([flen, flabel]) => `<button type="button" class="cs-seg-chip ${segLen === flen ? 'active' : ''}" data-vid-len="${flen}" title="设置每段生成的帧数（16fps 下 49帧≈3s，81帧≈5s）">${flabel}</button>`).join('')}
              </div>
              <div class="cs-seg-bar" role="group" aria-label="长视频接力段数">
                ${[1, 2, 4, 8, 12].map((n) => `<button type="button" class="cs-seg-chip ${segs === n ? 'active' : ''}" data-vid-segments="${n}" title="${n === 1 ? '单镜标准生成' : `自动将前段尾帧作为下段首帧连续生成 ${n} 段并无痕拼接（每段仅占单次显存）`}">${n === 1 ? '1 段' : `${n} 段`}</button>`).join('')}
                <label class="cs-seg-custom-wrap" title="输入 1~20 之间的自定义接力段数，回车生效">
                  <span>自定义</span>
                  <input type="number" id="cs-seg-custom-in" min="1" max="20" value="${segs}">
                  <span>段</span>
                </label>
              </div>
              ${segs >= 6 ? '<div class="cs-muted" style="font-size:10.5px;color:#fbbf24;line-height:1.4;">💡 超过 6 段纯尾帧接力可能有轻微偏色，建议开启 LightX2V 极速加速并填写分段剧情动作。</div>' : ''}
              ${segs > 1 ? `
                <details class="cs-seg-prompts" ${segPrompts.some((s) => String(s || '').trim()) ? 'open' : ''}>
                  <summary>分段动作描述（共 ${segs} 段，留空沿用主正向词）</summary>
                  <div class="cs-seg-prompt-list">
                    ${Array.from({ length: segs }, (_, idx) => `
                      <div class="cs-seg-prompt-row">
                        <span>第${idx + 1}段</span>
                        <input type="text" class="cs-seg-prompt-in" data-seg-idx="${idx}" value="${esc(segPrompts[idx] || '')}" placeholder="留空则沿用当前正向提示词…">
                      </div>
                    `).join('')}
                  </div>
                </details>
              ` : ''}
            </div>
</div></details>
          ` : ''}
        </div>
      `;
    };

    if (rt === 'director' && wf.kind === 'video') {
      const dm = state.directorSubMode || 'ai';
      const segLen = Math.max(9, Number(p.length || 49));
      const fpsNum = Math.max(8, Number(p.fps || 16));
      const shootStyle = ['single_take', 'multicam_cut', 'bridge'].includes(state.directorShootStyle)
        ? state.directorShootStyle
        : 'single_take';
      const isSingleTake = shootStyle === 'single_take';
      const isMulticamCut = shootStyle === 'multicam_cut';
      const targetKfs = Math.max(2, Math.min(12, Number(state.directorTargetKeyframes) || 6));
      const targetSegs = isSingleTake || isMulticamCut ? targetKfs : Math.max(1, targetKfs - 1);
      const estAiSec = (Math.max(segLen, segLen * targetSegs - (isSingleTake ? (targetSegs - 1) : 0)) / fpsNum).toFixed(0);
      const kfList = Array.isArray(state.directorKeyframes) ? state.directorKeyframes : [];
      const bridgeSegs = Math.max(0, kfList.length - 1);
      const estBridgeSec = bridgeSegs > 0
        ? (Math.max(segLen, segLen * bridgeSegs - (bridgeSegs - 1)) / fpsNum).toFixed(1)
        : '0.0';
      const canBridge = wf.mode === 'preset' && ['wan_video', 'wan22_moe_video'].includes(wf.loaderFamily);
      const isWan22MoeDir = wf.mode === 'preset' && wf.loaderFamily === 'wan22_moe_video';
      const isWanDir = wf.mode === 'preset' && ['wan_video', 'wan22_moe_video'].includes(wf.loaderFamily);
      const dirSpeedBarHtml = isWanDir ? (() => {
        const l2vOn = Boolean(p.lightx2vEnabled);
        const curSteps = Number(p.steps || (l2vOn ? 6 : 20));
        const ecGuardedOff = l2vOn && curSteps <= 6;
        const ecOn = Boolean(p.easyCacheEnabled) && !ecGuardedOff;
        const lowCfgOn = Boolean(p.lowNoiseCfgOne);
        const sviOn = Boolean(p.sviProEnabled);
        const fastUpOn = Boolean(p.fastUpscaleRender);
        let l2vReady = false;
        let l2vMissingSlots = '';
        let catId = wf.presetId || 'wan22-i2v-a14b-gguf';
        let sviReady = false;
        if (isWan22MoeDir) {
          const catItem = (state.bootstrap?.catalog?.items || []).find((c) => c.id === wf.presetId)
            || (state.bootstrap?.catalog?.items || []).find((c) => c.id === 'wan22-i2v-a14b-gguf');
          catId = catItem?.id || catId;
          const l2vChecks = (catItem?.assetChecks || []).filter((a) => a.slot === 'loraLightx2vHigh' || a.slot === 'loraLightx2vLow');
          const missing = l2vChecks.filter((a) => !a.found && a.downloadable);
          l2vReady = l2vChecks.length === 2 && missing.length === 0;
          l2vMissingSlots = missing.map((a) => a.slot).join(',');
          const sviEnh = (state.bootstrap?.enhancers?.items || []).find((e) => e.id === 'wan22-svi2-pro');
          sviReady = Boolean(sviEnh?.installed);
        }
        return `
          <div class="cs-vid-speed-bar" id="cs-dir-speed-bar">
            <div class="cs-vid-speed-head">
              <b>${csIcon('zap', 12)} 视频加速与锁脸引擎</b>
              <span class="cs-mini-tag ${l2vOn || ecOn || sviOn ? 'is-bound' : ''}">${sviOn ? '🔒 SVI 2.0 Pro · ' : ''}${l2vOn ? `LightX2V ${curSteps}步${ecOn ? ' + EasyCache' : ''}` : (ecOn ? 'EasyCache 已开' : `原版 ${curSteps}步 (较慢)`)}</span>
            </div>
            ${isWan22MoeDir ? (l2vReady ? `
              <div class="cs-dir-chip-group" style="flex-wrap:wrap;">
                <button type="button" class="cs-seg-chip ${l2vOn && curSteps <= 4 ? 'active' : ''}" data-vid-speed-preset="l2v4" title="LightX2V 4步极速（2+2 切分，高噪 0.80 护脸，自动关 EasyCache）">⚡ 4步极速</button>
                <button type="button" class="cs-seg-chip ${l2vOn && curSteps > 4 && curSteps <= 6 ? 'active' : ''}" data-vid-speed-preset="l2v6" title="LightX2V 6步推荐（3+3 切分，高噪 0.80 护脸，自动关 EasyCache）">⚡ 6步推荐</button>
                <button type="button" class="cs-seg-chip ${l2vOn && curSteps > 6 ? 'active' : ''}" data-vid-speed-preset="l2v8" title="LightX2V 8步高清（4+4 切分，高噪 0.80 护脸，自动关 EasyCache）">⚡ 8步高清</button>
                <button type="button" class="cs-seg-chip ${!l2vOn ? 'active' : ''}" data-vid-speed-preset="std20" title="关闭 LightX2V 跑原版 20 步（可配 EasyCache + 低噪 CFG=1）">原版20步</button>
              </div>
              ${!l2vOn ? '<div class="cs-vid-speed-tip">💡 本机已装好 LightX2V 加速包，当前在跑 20 步原版会很慢；点「⚡ 6步推荐」或「⚡ 8步高清」立刻提速 6~8 倍！</div>' : (isSingleTake && targetKfs >= 4 && !sviOn ? '<div class="cs-vid-speed-tip">💡 连续接力 ≥ 4 段建议开启下方「🔒 SVI 2.0 Pro 锁脸接力」，每段死锁第 1 帧原图人脸 + 潜空间无损续拍，彻底不崩脸。</div>' : '')}
            ` : `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;"><span class="cs-muted" style="font-size:11px;">下载 LightX2V 双专家加速包可提速 6~8×</span><button type="button" class="cs-btn sm primary" id="cs-dir-dl-l2v" data-l2v-preset="${esc(catId)}" data-l2v-slots="${esc(l2vMissingSlots)}">${csIcon('download', 11)}<span>一键下载</span></button></div>`) : ''}
            <div class="cs-dir-chip-group" style="flex-wrap:wrap;margin-top:2px;">
              ${isWan22MoeDir ? (sviReady
                ? `<button type="button" class="cs-seg-chip ${sviOn ? 'active' : ''}" id="cs-vid-toggle-svi" title="Stable Video Infinity 2.0 Pro：每段同时锚定第 1 帧原图人脸 + 上段潜空间无损接力，彻底根治多段长视频变脸与发糊">${sviOn ? '✓ 🔒 SVI 2.0 Pro 锁脸已开' : '🔒 开启 SVI 2.0 Pro 防崩脸'}</button>`
                : `<button type="button" class="cs-seg-chip" id="cs-dir-dl-svi" title="一键下载社区顶配 SVI 2.0 Pro 高/低噪双 LoRA（共 2.34 GB），装完即可开启长视频死锁人脸">${csIcon('download', 11)}<span>装 SVI 2.0 Pro 锁脸包 (2.3G)</span></button>`) : ''}
              <button type="button" class="cs-seg-chip ${fastUpOn ? 'active' : ''}" id="cs-vid-toggle-fast-upscale" title="自动以 ~384×576 极速画幅渲染（提速 2.2~2.8× 且显著减显存压力），完片自动走分段 4x-AnimeSharp 2× 超分拉回 ~768×1152 高清！">${fastUpOn ? '✓ 🚀 极速渲染+自动2×超分' : '🚀 极速渲染+自动2×超分 (提速 2.5×)'}</button>
              <button type="button" class="cs-seg-chip ${ecOn ? 'active' : ''}" id="cs-vid-toggle-easycache" title="${ecGuardedOff ? '4~6步蒸馏模式步数已极少，自动禁用 EasyCache 避免产生残影/白点；切到 8步或 20步可手动开启' : 'ComfyUI 0.37 内置原生 EasyCache 智能跳步节点，20步下推荐开启（8步下追求最稳人脸建议关闭）'}">${ecGuardedOff ? 'EasyCache (4~6步防残影已关)' : (ecOn ? '✓ EasyCache 智能跳步' : '⚡ EasyCache 智能跳步')}</button>
              ${isWan22MoeDir && !l2vOn ? `<button type="button" class="cs-seg-chip ${lowCfgOn ? 'active' : ''}" id="cs-vid-toggle-lowcfg" title="原版 20 步模式下低噪细化阶段自动 CFG=1，白嫖 1.3× 提速">${lowCfgOn ? '✓ 低噪 CFG=1' : '低噪 CFG=1'}</button>` : ''}
            </div>
          </div>
        `;
      })() : '';

      return `
        <div class="cs-run-bar">
          <button type="button" class="cs-btn primary" style="flex:1;" id="cs-run-btn">${csIcon('play', 13)}<span>${esc(runBtnLabel)}</span></button>
          <button type="button" class="cs-btn" id="cs-adapt-btn" title="自动按本机显存与硬件配置优化工作流">${csIcon('zap', 13)}<span>显存适配</span></button>
          ${vramPillHtml}
        </div>
        ${sideLiveProgHtml}
        <div class="cs-prompt-mode-tabs cs-dir-tabs" role="tablist" aria-label="长视频模式切换">
          <button type="button" class="cs-prompt-mode-tab ${dm === 'ai' ? 'active' : ''}" data-director-mode="ai" title="由协作室云端助手拆镜→自动生图画关键帧→首尾帧桥接拍成完整长片">${csIcon('sparkle', 11)}<span>AI 导演</span></button>
          <button type="button" class="cs-prompt-mode-tab ${dm === 'bridge' ? 'active' : ''}" data-director-mode="bridge" title="手动从生图成品勾选多张关键帧按顺序首尾帧桥接，零漂移不崩脸">${csIcon('film', 11)}<span>分镜桥接${kfList.length ? ` · ${kfList.length}` : ''}</span></button>
          <button type="button" class="cs-prompt-mode-tab ${dm === 'relay' ? 'active' : ''}" data-director-mode="relay" title="纯尾帧接力（最高 20 段）与首帧/尾帧/LightX2V 详细配置">${csIcon('refresh', 11)}<span>尾帧接力</span></button>
        </div>
        ${dirSpeedBarHtml}

        ${dm === 'ai' ? (() => {
          const dirEng = state.directorEngine === 'collab' ? 'collab' : 'local';
          const ps = state.polisherStatus;
          const localModels = Array.isArray(ps?.models) ? ps.models : [];
          // For local director, default to the smartest local model (preferring Gemma4 26B/12B, Qwen3 30B/14B/9B, Uncensored 4B)
          const sortedDirModels = [...localModels].sort((a, b) => {
            const rank = (m) => {
              const fn = String(m.filename || '').toLowerCase();
              if (/gemma.*26b.*uncensored|qwen3.*30b.*abliterated/.test(fn)) return 0;
              if (/gemma.*12b.*uncensored|qwen3.*14b.*abliterated|qwen3\.?5.*9b.*uncensored/.test(fn)) return 1;
              if (/gemma.*26b/.test(fn)) return 2;
              if (/uncensored|abliterated/.test(fn)) return 3;
              return 4;
            };
            const rDiff = rank(a) - rank(b);
            if (rDiff !== 0) return rDiff;
            return (b.sizeBytes || 0) - (a.sizeBytes || 0);
          });
          const dirModelPath = state.localDirectorModelPath && localModels.some((m) => m.path === state.localDirectorModelPath)
            ? state.localDirectorModelPath
            : (sortedDirModels[0]?.path || '');
          const chosenDirModel = localModels.find((m) => m.path === dirModelPath) || sortedDirModels[0] || null;
          const dirDev = state.localDirectorDevice === 'gpu' ? 'gpu' : 'cpu';
          const dirLocalReady = Boolean(state.bootstrap?.localExecution && ps?.llamaServerFound && chosenDirModel);
          const isBigDirModel = Boolean(chosenDirModel && (chosenDirModel.sizeBytes || 0) > 9.5 * 1024 * 1024 * 1024);
          const isBigMoeModel = Boolean(isBigDirModel && /(?:26b|30b|a3b|a4b|moe)/i.test(String(chosenDirModel?.filename || '')));
          const dirHistLen = Array.isArray(state.localDirectorHistory) ? state.localDirectorHistory.length : 0;
          const plan = state.localDirectorPlan;
          const dirRuns = Array.isArray(state.bootstrap?.directorRuns) ? state.bootstrap.directorRuns : [];
          const latestRun = dirRuns[0] || null;
          const isDirRunActive = Boolean(latestRun && (
            ['running_keyframes', 'running_video'].includes(latestRun.status)
            || (latestRun.shots || []).some((s) => s.status === 'running')
          ));
          const allJobsMap = new Map((state.bootstrap?.jobs || []).map((j) => [j.id, j]));
          const shotWallHtml = latestRun && Array.isArray(latestRun.shots) && latestRun.shots.length ? (() => {
            const doneShots = latestRun.shots.filter((s) => s.status === 'completed' && s.filename);
            const runStyle = latestRun.shootingStyle || (latestRun.shots.length === 1 ? 'single_take' : 'bridge');
            const runIsSingle = runStyle === 'single_take';
            const minReadyShots = runIsSingle ? 1 : 2;
            const stMap = {
              running_keyframes: { cls: 'warn', txt: runIsSingle ? '绘制起手定妆图中…' : `画分镜图中 ${doneShots.length}/${latestRun.shots.length}` },
              awaiting_review: { cls: 'ok', txt: runIsSingle ? '起手图已出 · 请审图' : '分镜图已出齐 · 请审图' },
              running_video: { cls: 'warn', txt: runIsSingle ? '一镜到底尾帧接力拍片中…' : (runStyle === 'multicam_cut' ? '多机位硬切拍片中…' : '正在首尾帧桥接拍视频…') },
              completed: { cls: 'ok', txt: '长视频已拍完' },
              failed: { cls: 'err', txt: '执行异常' },
            };
            const stInfo = stMap[latestRun.status] || { cls: '', txt: latestRun.status || '' };
            const anyReroll = latestRun.shots.some((s) => s.status === 'running');
            const segCnt = Array.isArray(latestRun.transitions) && latestRun.transitions.length ? latestRun.transitions.length : doneShots.length;
            return `
              <div class="cs-ldir-wall" id="cs-ldir-shot-wall">
                <div class="cs-ldir-preview-head">
                  <b>${csIcon('image', 12)} ${runIsSingle ? '起手定妆图（一镜到底锚点）' : `实时分镜出图墙 (${doneShots.length}/${latestRun.shots.length})`}</b>
                  <span class="cs-pill ${stInfo.cls}" style="height:20px;padding:0 7px;font-size:10px;"><span class="cs-dot"></span><span>${esc(stInfo.txt)}</span></span>
                </div>
                ${latestRun.outfitAnchor ? `<div class="cs-ldir-anchor-line"><b>锁定服装：</b>${esc(latestRun.outfitAnchor)}</div>` : ''}
                ${latestRun.baseSeed ? `<div class="cs-muted" style="font-size:10px;">一致性锁定 Seed：<code>${esc(latestRun.baseSeed)}</code>（点击可放大，不满意可点「修关节」或「重画」）</div>` : ''}
                ${latestRun.error ? `<div class="cs-ai-msg is-error" style="padding:5px 7px;font-size:11px;">${esc(latestRun.error)}</div>` : ''}
                <div class="cs-ldir-shot-grid" ${runIsSingle ? 'style="grid-template-columns:1fr;"' : ''}>
                  ${latestRun.shots.map((s) => {
                    const liveJob = s.jobId ? allJobsMap.get(s.jobId) : null;
                    const pct = liveJob?.progress?.percent || 0;
                    const isBusy = s.status === 'running';
                    return `
                      <div class="cs-ldir-shot-card ${s.status === 'completed' ? 'is-ready' : ''}" data-shot-url="${esc(s.url || '')}" data-shot-name="${esc(s.filename || '')}" data-shot-idx="${esc(s.index)}" data-shot-seed="${s.seed ?? ''}" data-shot-prompt="${esc(s.prompt || '')}">
                        <div class="cs-ldir-shot-media" title="${s.filename ? '点击查看大图' : ''}">
                          ${s.filename && s.url
                            ? '<span class="cs-muted" style="font-size:10.5px;">载入…</span>'
                            : (isBusy
                              ? `<div class="cs-ldir-shot-wait"><span class="cs-ai-spinner"></span><span>绘制中 ${pct}%</span></div>`
                              : (s.status === 'failed'
                                ? `<div class="cs-ldir-shot-wait" style="color:#f87171;"><span>生成失败</span></div>`
                                : `<div class="cs-ldir-shot-wait"><span>排队等画…</span></div>`))}
                        </div>
                        <div class="cs-ldir-shot-foot">
                          <span class="cs-mini-tag is-bound">${runIsSingle ? '起手图' : `镜 ${s.index}`}</span>
                          <div style="display:flex;gap:4px;align-items:center;">
                            ${s.filename && s.url ? `<button type="button" class="cs-btn sm" data-ldir-inpaint-run="${esc(latestRun.id)}" data-ldir-inpaint-shot="${esc(s.index)}" ${isBusy ? 'disabled' : ''} title="只涂抹图中扭曲的关节/脚踝/手部进行局部重绘，服装和构图 100% 不变并直接替换">${csIcon('wand', 10)}<span>修关节</span></button>` : ''}
                            <button type="button" class="cs-btn sm" data-ldir-reroll-run="${esc(latestRun.id)}" data-ldir-reroll-shot="${esc(s.index)}" ${isBusy ? 'disabled' : ''} title="保持相同服装与场景锚点，换新随机种子重画">${csIcon('refresh', 10)}<span>${isBusy ? '画中' : '重画'}</span></button>
                          </div>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>
                ${doneShots.length >= minReadyShots && latestRun.status !== 'running_keyframes' && latestRun.status !== 'running_video' ? `
                  <div class="cs-ldir-wall-actions">
                    ${!runIsSingle ? `<button type="button" class="cs-btn sm" id="cs-ldir-load-bridge" data-run-id="${esc(latestRun.id)}" title="把这批已画好的分镜图载入「分镜桥接」标签页自由调顺序或硬切">${csIcon('film', 11)}<span>进分镜微调</span></button>` : ''}
                    <button type="button" class="cs-btn sm primary" id="cs-ldir-shoot-ready" data-run-id="${esc(latestRun.id)}" ${(!canBridge || anyReroll) ? 'disabled' : ''} title="${runIsSingle ? '从这张起手图开始，自动尾帧接力连续拍完所有动作段落（不瞬移不变脸）' : '用这批审好的分镜图拍成完整长视频'}">${csIcon('play', 11)}<span>${runIsSingle ? `确认起手图 → 一镜到底接力拍 ${segCnt} 段` : `确认这 ${doneShots.length} 张图 → 立即拍视频`}</span></button>
                  </div>
                ` : ''}
              </div>
            `;
          })() : '';

          return `
            <section class="cs-card-box is-ai cs-dir-card" id="cs-director-ai-box">
              <div class="cs-card-box-head">
                <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                  ${csIcon('sparkle', 13)}
                  <b>AI 全自动长视频导演</b>
                </div>
                ${dirEng === 'collab'
                  ? `<button type="button" class="cs-link-btn" id="cs-ai-open-room">${boundRoom ? '进协作室' : '建协作室'}</button>`
                  : `<span class="cs-pill ${dirLocalReady ? 'ok' : 'warn'}" style="height:22px;padding:0 8px;font-size:10.5px;"><span class="cs-dot"></span><span>${dirLocalReady ? (dirDev === 'gpu' ? 'GPU 秒关' : 'CPU 0显存') : '待选模型'}</span></span>`}
              </div>
              <div class="cs-dir-engine-switch" role="tablist" aria-label="AI 导演引擎选择">
                <button type="button" class="cs-dir-eng-btn ${dirEng === 'local' ? 'active' : ''}" data-dir-engine="local" title="使用本机 GGUF 大模型（如 Gemma4-26B / 12B / Qwen3 无审查版）多轮拆镜，0 审核且出完分镜立刻杀进程不抢显存">${csIcon('zap', 11)}<span>本地无审查导演 (0审核·秒关)</span></button>
                <button type="button" class="cs-dir-eng-btn ${dirEng === 'collab' ? 'active' : ''}" data-dir-engine="collab" title="发送给绑定协作室的云端 AI 助手生成 comfy-action 分镜确认卡">${csIcon('bot', 11)}<span>协作室云端导演</span></button>
              </div>

              ${dirEng === 'local' ? `
                <div class="cs-director-tip">${csIcon('shield', 12)}<span>本机生成分镜，支持多轮修改。</span></div>
                <div class="cs-pol-model-stack">
                  <select id="cs-ldir-model" title="选择本地 AI 导演模型（建议 Gemma4-26B / 12B / Qwen3-9B/14B/30B）" ${(!sortedDirModels.length || state.localDirectorBusy) ? 'disabled' : ''}>
                    ${sortedDirModels.length
                      ? sortedDirModels.map((m) => `<option value="${esc(m.path)}" ${m.path === dirModelPath ? 'selected' : ''}>${esc(m.filename)} (${m.sizeLabel || (m.sizeMB >= 1024 ? `${(m.sizeMB / 1024).toFixed(1)}G` : `${m.sizeMB}M`)})</option>`).join('')
                      : '<option value="">暂无本地模型（请去基底页一键下载 Gemma4-12B / Qwen3.5-9B）</option>'}
                  </select>
                  <div class="cs-pol-dev-row">
                    <span class="cs-muted" style="font-size:11px;">算力位置${isBigMoeModel ? '（MoE 选 GPU 秒关自动混合卸载快 3×）' : (isBigDirModel && dirDev === 'gpu' ? '（>9.5G 建议选 CPU）' : '')}</span>
                    <div class="cs-pol-device-toggle" role="group" aria-label="本地导演计算位置">
                      <button type="button" class="cs-pol-dev-btn ${dirDev === 'cpu' ? 'active' : ''}" data-ldir-device="cpu" ${state.localDirectorBusy ? 'disabled' : ''}>CPU 0显存</button>
                      <button type="button" class="cs-pol-dev-btn ${dirDev === 'gpu' ? 'active' : ''}" data-ldir-device="gpu" ${state.localDirectorBusy ? 'disabled' : ''}>GPU 秒关</button>
                    </div>
                  </div>
                </div>
                ${dirHistLen > 0 ? `
                  <div class="cs-mem-bar">
                    <span>🧠 已记住 <b>${dirHistLen}</b> 轮分镜对话（可直接输入「第3镜改成特写…」追改）</span>
                    <button type="button" class="cs-link-btn" id="cs-ldir-clear-mem">清空记忆</button>
                  </div>
                ` : ''}
                <textarea id="cs-director-story" class="cs-ai-textarea" rows="4" placeholder="${dirHistLen > 0 ? '继续追改上一轮分镜，例如：第3镜拉近脚底特写，表情更坏笑一点…' : '用大白话直接描述完整剧情（本地模型 0 审核不讲道德课），例如：桐子穿着白丝裤袜在沙发上坏笑…'}" ${state.localDirectorBusy ? 'disabled' : ''}>${esc(state.directorStoryDraft)}</textarea>
                <div class="cs-dir-param-grid">
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">拍摄方式</span>
                    <div class="cs-dir-chip-group" style="flex-wrap:wrap;">
                      <button type="button" class="cs-seg-chip ${isSingleTake ? 'active' : ''}" data-dir-shoot-style="single_take" title="同场景连续动作首选！只用 1 张高清起手图，每段自动用上一段尾帧接力，脸型/服装/腿脚 100% 连贯不瞬移不变脸">一镜到底·尾帧接力 (推荐)</button>
                      <button type="button" class="cs-seg-chip ${isMulticamCut ? 'active' : ''}" data-dir-shoot-style="multicam_cut" title="多机位/换场景剪辑：画出多张不同角度分镜图，各自生成自然动态后电影硬切拼接，不做跨姿势硬形变">多机位分镜·硬切</button>
                    </div>
                  </div>
                  ${isSingleTake ? `
                    <div class="cs-dir-param-row">
                      <span class="cs-dir-param-lbl">起手图源</span>
                      <div class="cs-dir-chip-group" style="flex-wrap:wrap;align-items:center;">
                        <button type="button" class="cs-seg-chip ${state.directorAnchorImage ? 'active' : ''}" id="cs-dir-pick-anchor" title="直接从生图成品挑一张你最满意的图作为第 1 帧开拍，省去重画步骤">${state.directorAnchorImage ? `✓ 已选: ${esc(state.directorAnchorImage.slice(0, 18))}` : '从成品选起手图 (可选)'}</button>
                        ${state.directorAnchorImage ? '<button type="button" class="cs-link-btn" id="cs-dir-clear-anchor" style="font-size:11px;">改为 AI 画起手图</button>' : '<span class="cs-muted" style="font-size:10.5px;">未选则自动画 1 张起手图</span>'}
                      </div>
                    </div>
                  ` : ''}
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">${isSingleTake ? '接力段数' : '分镜规模'}</span>
                    <div class="cs-dir-chip-group">
                      ${[[4, isSingleTake ? '4 段' : '4 镜'], [6, isSingleTake ? '6 段' : '6 镜'], [9, isSingleTake ? '9 段' : '9 镜'], [12, isSingleTake ? '12 段' : '12 镜']].map(([cnt, lbl]) => `<button type="button" class="cs-seg-chip ${targetKfs === cnt ? 'active' : ''}" data-dir-kfs="${cnt}">${lbl}</button>`).join('')}
                    </div>
                    <span class="cs-mini-tag is-bound cs-num-tag">~${estAiSec}s</span>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">单段时长</span>
                    <div class="cs-dir-chip-group">
                      ${[[49, '49 帧 · 3s'], [81, '81 帧 · 5s']].map(([flen, flabel]) => `<button type="button" class="cs-seg-chip ${segLen === flen ? 'active' : ''}" data-vid-len="${flen}">${flabel}</button>`).join('')}
                    </div>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">出片流程</span>
                    <div class="cs-dir-chip-group">
                      <button type="button" class="cs-seg-chip ${state.directorAutoMode === 'full_auto' ? 'active' : ''}" data-dir-automode="full_auto" title="${isSingleTake ? '定好起手图后自动连续尾帧接力拍完所有段落并无损拼成 MP4' : '画完全部分镜图后自动逐镜拍成视频并硬切拼接'}">${isSingleTake ? '起手图 + 接力拍片' : '画图 + 拍视频'}</button>
                      <button type="button" class="cs-seg-chip ${state.directorAutoMode === 'keyframes_only' ? 'active' : ''}" data-dir-automode="keyframes_only" title="${isSingleTake ? '先只画 1 张起手图给你审图/修关节，确认满意再一键接力拍全片' : '只画分镜图供审片，暂不拍视频'}">${isSingleTake ? '先画起手图审片' : '只画分镜图'}</button>
                    </div>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">骨骼守护</span>
                    <div class="cs-dir-chip-group">
                      <button type="button" class="cs-seg-chip ${state.directorAnatomyGuard ? 'active' : ''}" data-dir-toggle="anatomyGuard" title="自动向起手图与视频注入关节/手脚防扭曲护栏词，减少肢体反折与多趾">${state.directorAnatomyGuard ? '✓ 骨骼防扭曲' : '骨骼防扭曲'}</button>
                      <button type="button" class="cs-seg-chip ${state.directorAutoRefine ? 'active' : ''}" data-dir-toggle="autoRefine" title="出图时自动加跑一轮 HiRes 高清精修，让手脚五官更锐利后再拍视频">${state.directorAutoRefine ? '✓ 自动精修起手图' : '自动精修起手图'}</button>
                    </div>
                  </div>
                </div>
                <div class="cs-ai-controls" style="justify-content:flex-end;gap:6px;">
                  <button type="button" class="cs-btn sm" id="cs-ldir-plan-btn" title="只让本地大模型写出剧本与提示词给你看和追改，暂不调用 ComfyUI" ${(!dirLocalReady || state.localDirectorBusy) ? 'disabled' : ''}>${csIcon('sparkle', 12)}<span>${state.localDirectorBusy ? '写词中…' : '只写文字剧本'}</span></button>
                  <button type="button" class="cs-btn sm primary" id="cs-ldir-run-btn" title="本地大模型写完剧本后秒关释放显存，立刻交由 ComfyUI 按上方出片流程执行" ${(!dirLocalReady || !canBridge || state.localDirectorBusy || isDirRunActive) ? 'disabled' : ''}>${csIcon('play', 12)}<span>${state.localDirectorBusy ? '执行中…' : (isDirRunActive ? '绘制中…' : (state.directorAutoMode === 'keyframes_only' ? (isSingleTake ? '写剧本并画起手图' : '写分镜并画图') : (isSingleTake ? '写剧本并一镜开拍' : '写分镜并开拍')))}</span></button>
                </div>
                ${state.localDirectorBusy ? `
                  <div class="cs-ai-msg is-busy">
                    <div class="cs-ai-msg-meta"><span class="cs-ai-spinner"></span><span>① 本地模型正在编写 ${isSingleTake ? `1 张起手图 + ${targetKfs} 段连续接力` : `${targetKfs} 镜多机位硬切`} JSON → ② 完成后毫秒级关闭进程释放显存</span></div>
                  </div>
                ` : (state.localDirectorError ? `<div class="cs-ai-msg is-error">${esc(state.localDirectorError)}</div>` : '')}
                ${shotWallHtml}
                ${plan?.directorLongVideo?.keyframes?.length ? (() => {
                  const pStyle = plan.directorLongVideo.shootingStyle || (plan.directorLongVideo.keyframes.length === 1 ? 'single_take' : 'bridge');
                  const pSingle = pStyle === 'single_take';
                  const pTrs = plan.directorLongVideo.transitions || [];
                  return `
                  <div class="cs-ldir-preview">
                    <div class="cs-ldir-preview-head">
                      <b>${esc(plan.summary || '本地 AI 分镜方案')}</b>
                      <span class="cs-muted" style="font-size:10.5px;">${esc(plan.modelUsed || '')} · ${((plan.elapsedMs || 0) / 1000).toFixed(1)}s · 已秒关</span>
                    </div>
                    ${plan.outfitAnchor ? `<div class="cs-ldir-anchor-line"><b>锁定服装：</b>${esc(plan.outfitAnchor)}</div>` : ''}
                    ${plan.sceneAnchor ? `<div class="cs-ldir-anchor-line"><b>锁定场景：</b>${esc(plan.sceneAnchor)}</div>` : ''}
                    <div class="cs-ldir-kf-list">
                      ${pSingle ? `
                        <div class="cs-ldir-kf-item">
                          <span class="cs-mini-tag is-bound">起手图</span>
                          <div class="cs-ldir-kf-txt">${state.directorAnchorImage ? `<b>复用成品：</b><code>${esc(state.directorAnchorImage)}</code>` : esc(plan.directorLongVideo.keyframes[0]?.prompt || '')}</div>
                        </div>
                        ${pTrs.map((t, idx) => `
                          <div class="cs-ldir-kf-item">
                            <span class="cs-mini-tag">第 ${idx + 1} 段</span>
                            <div class="cs-ldir-kf-txt"><div class="cs-ldir-tr-txt" style="margin:0;">→ 连续动作：${esc(t.prompt || '')}</div></div>
                          </div>
                        `).join('')}
                      ` : plan.directorLongVideo.keyframes.map((k, idx) => `
                        <div class="cs-ldir-kf-item">
                          <span class="cs-mini-tag is-bound">镜 ${idx + 1}</span>
                          <div class="cs-ldir-kf-txt">${esc(k.prompt)}${pTrs[idx]?.prompt ? `<div class="cs-ldir-tr-txt">→ 动作：${esc(pTrs[idx].prompt)}${pTrs[idx].hardCut ? ' [电影硬切]' : ''}</div>` : ''}</div>
                        </div>
                      `).join('')}
                    </div>
                    <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:6px;">
                      <button type="button" class="cs-btn sm primary" id="cs-ldir-launch-plan-btn" ${(!canBridge || isDirRunActive) ? 'disabled' : ''}>${csIcon('play', 12)}<span>${isDirRunActive ? '绘制中…' : (state.directorAutoMode === 'keyframes_only' ? (pSingle ? '立刻画出这张起手图' : `立刻画出这 ${plan.directorLongVideo.keyframes.length} 张分镜图`) : (pSingle ? `立即一镜到底接力拍 ${pTrs.length} 段` : `立即按此 ${plan.directorLongVideo.keyframes.length} 镜开拍`))}</span></button>
                    </div>
                  </div>
                `;
                })() : ''}
              ` : `
                <div class="cs-director-tip">${csIcon('shield', 12)}<span>内容将发送给协作室的云端助手，分镜由你确认。</span></div>
                <textarea id="cs-director-story" class="cs-ai-textarea" rows="4" placeholder="用自然语言描述完整剧情，例如：椿花在黄昏窗边回头微笑，起身走向镜头轻拂发丝，最后转身朝窗外挥手…" ${ab.busy ? 'disabled' : ''}>${esc(state.directorStoryDraft)}</textarea>
                <div class="cs-dir-param-grid">
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">分镜规模</span>
                    <div class="cs-dir-chip-group">
                      ${[[4, '4 镜'], [6, '6 镜'], [9, '9 镜'], [12, '12 镜']].map(([cnt, lbl]) => `<button type="button" class="cs-seg-chip ${targetKfs === cnt ? 'active' : ''}" data-dir-kfs="${cnt}">${lbl}</button>`).join('')}
                    </div>
                    <span class="cs-mini-tag is-bound cs-num-tag">~${estAiSec}s</span>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">单段时长</span>
                    <div class="cs-dir-chip-group">
                      ${[[49, '49 帧 · 3s'], [81, '81 帧 · 5s']].map(([flen, flabel]) => `<button type="button" class="cs-seg-chip ${segLen === flen ? 'active' : ''}" data-vid-len="${flen}">${flabel}</button>`).join('')}
                    </div>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">出片流程</span>
                    <div class="cs-dir-chip-group">
                      <button type="button" class="cs-seg-chip ${state.directorAutoMode === 'full_auto' ? 'active' : ''}" data-dir-automode="full_auto" title="ComfyUI 画完全部关键帧图片后，自动首尾帧桥接拼成完整长视频 MP4">画图 + 拍视频</button>
                      <button type="button" class="cs-seg-chip ${state.directorAutoMode === 'keyframes_only' ? 'active' : ''}" data-dir-automode="keyframes_only" title="只让 ComfyUI 画出关键帧图片供你挑图审片，暂不拍视频">只画分镜图</button>
                    </div>
                  </div>
                  <div class="cs-dir-param-row">
                    <span class="cs-dir-param-lbl">骨骼守护</span>
                    <div class="cs-dir-chip-group">
                      <button type="button" class="cs-seg-chip ${state.directorAnatomyGuard ? 'active' : ''}" data-dir-toggle="anatomyGuard" title="自动向每张分镜与视频桥接注入关节/手脚防扭曲护栏词，减少肢体反折与多趾">${state.directorAnatomyGuard ? '✓ 骨骼防扭曲' : '骨骼防扭曲'}</button>
                      <button type="button" class="cs-seg-chip ${state.directorAutoRefine ? 'active' : ''}" data-dir-toggle="autoRefine" title="全自动出图时每张分镜自动加跑一轮 HiRes 高清精修，让手脚五官更锐利后再拍视频（稍增耗时）">${state.directorAutoRefine ? '✓ 每镜自动精修' : '每镜自动精修'}</button>
                    </div>
                  </div>
                </div>
                <div class="cs-ai-controls" style="justify-content:flex-end;">
                  ${ab.busy
                    ? `<button type="button" class="cs-btn sm danger" id="cs-ai-stop-btn">${csIcon('stop', 12)}<span>停止导演任务</span></button>`
                    : `<button type="button" class="cs-btn sm primary" id="cs-director-send-btn" ${canBridge ? '' : 'disabled'}>${csIcon('sparkle', 12)}<span>${state.directorAutoMode === 'full_auto' ? '云端写分镜并开拍' : '云端写分镜并画图'}</span></button>`}
                </div>
                <div id="cs-ai-status">${renderAiBridgeStatusHtml()}</div>
              `}
            </section>
          `;
        })() : (dm === 'bridge' ? `
          <section class="cs-card-box cs-dir-card" id="cs-director-bridge-box">
            <div class="cs-card-box-head">
              <span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;">${csIcon('film', 13)}<span>多关键帧首尾桥接</span></span>
              <span class="cs-mini-tag cs-num-tag ${bridgeSegs > 0 ? 'is-bound' : ''}">${bridgeSegs > 0 ? `${bridgeSegs} 段 · ~${estBridgeSec}s` : '需选 ≥ 2 镜'}</span>
            </div>
            <div class="cs-muted" style="font-size:11px;line-height:1.5;">按顺序选 2–12 张图片，相邻两张作为一段的首尾帧。</div>
            <div class="cs-i2v-actions">
              <button type="button" class="cs-btn sm primary" id="cs-kf-pick-out-btn">${csIcon('image', 11)}<span>从生图成品选图</span></button>
              <button type="button" class="cs-btn sm" id="cs-kf-upload-btn">${csIcon('import', 11)}<span>上传本地图</span></button>
              <input type="file" id="cs-kf-file-in" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
              ${kfList.length ? `<button type="button" class="cs-btn sm danger" id="cs-kf-clear-btn" style="margin-left:auto;">清空</button>` : ''}
            </div>
            <div class="cs-dir-param-row">
              <span class="cs-dir-param-lbl">单段时长</span>
              <div class="cs-dir-chip-group">
                ${[[49, '49 帧 · 3s/段'], [81, '81 帧 · 5s/段']].map(([flen, flabel]) => `<button type="button" class="cs-seg-chip ${segLen === flen ? 'active' : ''}" data-vid-len="${flen}">${flabel}</button>`).join('')}
              </div>
            </div>
            ${kfList.length ? `
              <div class="cs-kf-list">
                ${kfList.map((kf, idx) => `
                  <div class="cs-kf-card" data-kf-idx="${idx}">
                    <div class="cs-kf-thumb" data-kf-url="${esc(kf.url || '')}"><span>#${idx + 1}</span></div>
                    <div class="cs-kf-meta">
                      <div class="cs-kf-title"><b>镜 ${idx + 1}</b><code>${esc(kf.image)}</code></div>
                      <div class="cs-kf-ops">
                        <button type="button" class="cs-btn sm" data-kf-move="${idx}:-1" ${idx === 0 ? 'disabled' : ''} title="上移">${csIcon('up', 11)}</button>
                        <button type="button" class="cs-btn sm" data-kf-move="${idx}:1" ${idx === kfList.length - 1 ? 'disabled' : ''} title="下移">${csIcon('down', 11)}</button>
                        <button type="button" class="cs-btn sm danger" data-kf-del="${idx}" title="移除">${csIcon('x', 11)}</button>
                      </div>
                    </div>
                  </div>
                  ${idx < kfList.length - 1 ? `
                    <div class="cs-kf-trans-row">
                      <span>镜${idx + 1}→${idx + 2}</span>
                      <input type="text" class="cs-kf-prompt-in" data-kf-prompt-idx="${idx}" value="${esc(kf.transitionPrompt || '')}" placeholder="过渡动作描述（留空沿用主正向词）…">
                      <label class="cs-check is-compact" title="勾选后本段不强制变形到下镜，而是镜${idx + 1}自由演绎后硬切到镜${idx + 2}"><input type="checkbox" class="cs-kf-hardcut-in" data-kf-cut-idx="${idx}" ${kf.hardCut ? 'checked' : ''}><span>硬切</span></label>
                    </div>
                  ` : ''}
                `).join('')}
              </div>
              <button type="button" class="cs-btn primary" id="cs-kf-run-bridge-btn" ${canBridge && kfList.length >= 2 ? '' : 'disabled'} style="width:100%;justify-content:center;">${csIcon('play', 13)}<span>一键首尾帧桥接拍长片（${bridgeSegs} 段 · ~${estBridgeSec}s）</span></button>
            ` : '<div class="cs-empty-box" style="padding:18px 10px;">尚未添加关键帧；点击上方「从生图成品选图」按顺序加入分镜画面。</div>'}
          </section>
        ` : renderVideoI2vBoxHtml(wf))}
      `;
    }

    if (rt === 'outputs') {
      if (galleryItems.length === 0 && state.gallerySelectMode) {
        state.gallerySelectMode = false;
        state.selectedOutputs.clear();
      }
      const visibleNames = galleryItems.map((o) => o.filename);
      const selectedVisibleCount = visibleNames.filter((n) => state.selectedOutputs.has(n)).length;
      const draftVisibleCount = galleryItems.filter((o) => o.draftMode).length;
      const exportedVisibleCount = visibleNames.filter((n) => Boolean(exportedFilesMap[n])).length;
      const undownloadedVisibleCount = visibleNames.length - exportedVisibleCount;
      return `
        <div class="cs-right-subbar">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;">
            <span class="cs-section-h" style="margin:0;">全部成品 (${galleryItems.length})</span>
            ${vramPillHtml}
          </div>
          <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
            ${galleryItems.length ? `<button type="button" class="cs-btn sm ${state.gallerySelectMode ? 'lavender' : ''}" id="cs-gallery-select-toggle" title="多选成品以批量下载或批量删除">${state.gallerySelectMode ? '完成' : '批量下载/管理'}</button>` : ''}
            <button type="button" class="cs-btn sm primary" id="cs-run-btn">${csIcon('play', 12)}<span>${esc(runBtnLabel)}</span></button>
          </div>
        </div>
        ${state.bootstrap?.localExecution ? `
<details class="cs-read cs-fold" data-read="downloads"><summary>下载位置</summary><div class="cs-fold-body">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:5px 8px;margin-bottom:6px;font-size:11px;">
            <div style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;">
              ${csIcon('folder', 12)}
              <span class="cs-muted" style="flex-shrink:0;">下载到:</span>
              <code style="font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(exportDirPath || '首次下载时选择文件夹')}">${esc(state.bootstrap?.exportedOutputs?.isCustomDir && exportDirPath ? exportDirPath : '未指定（下载时自选）')}</code>
            </div>
            <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
              <button type="button" class="cs-btn sm" id="cs-pick-export-dir" style="height:22px;padding:0 7px;font-size:10.5px;" title="选择成品保存的目标文件夹">选文件夹</button>
              ${exportDirPath ? `<button type="button" class="cs-btn sm icon-only" id="cs-open-export-dir" style="height:22px;width:24px;" title="在资源管理器中打开当前下载目录">${csIcon('folder', 11)}</button>` : ''}
            </div>
          </div>
</div></details>
        ` : ''}
        ${sideLiveProgHtml}
        ${state.gallerySelectMode && galleryItems.length ? `
          <div class="cs-gallery-batch-bar">
            <span class="cs-batch-stat">已选 <b>${selectedVisibleCount}</b> / ${galleryItems.length}</span>
            <button type="button" class="cs-btn sm" id="cs-batch-sel-all">全选</button>
            <button type="button" class="cs-btn sm" id="cs-batch-sel-inv">反选</button>
            ${state.bootstrap?.localExecution && undownloadedVisibleCount > 0 ? `<button type="button" class="cs-btn sm" id="cs-batch-sel-undl" title="一键选中全部尚未下载到本地的成品">选未下载 (${undownloadedVisibleCount})</button>` : ''}
            ${draftVisibleCount > 0 ? `<button type="button" class="cs-btn sm" id="cs-batch-sel-draft" title="快速选中全部极速草稿卡片">选草稿 (${draftVisibleCount})</button>` : ''}
            <button type="button" class="cs-btn sm" id="cs-batch-sel-clear" style="${selectedVisibleCount > 0 ? '' : 'display:none'}">取消选择</button>
            ${state.bootstrap?.localExecution ? `<button type="button" class="cs-btn sm primary" id="cs-batch-dl-selected" ${selectedVisibleCount === 0 ? 'disabled' : ''} title="将所选成品保存到目标文件夹（按住 Shift 点击可临时换文件夹）">${csIcon('download', 11)}<span>下载所选 (${selectedVisibleCount})</span></button>` : ''}
            ${state.bootstrap?.localExecution ? `<button type="button" class="cs-btn sm" id="cs-batch-dl-pick" ${selectedVisibleCount === 0 ? 'disabled' : ''} title="先弹出文件夹选择器，再把所选成品保存到指定文件夹">${csIcon('folder', 11)}<span>另存到…</span></button>` : ''}
            <button type="button" class="cs-btn sm danger" id="cs-batch-del-selected" ${selectedVisibleCount === 0 ? 'disabled' : ''}>${csIcon('trash', 11)}<span>删除所选 (${selectedVisibleCount})</span></button>
          </div>
        ` : ''}

        <details class="cs-read cs-fold" data-read="batch-gallery"><summary>生成设置 · ${esc(runBtnLabel)}</summary>${renderBatchControlsHtml(wf)}</details>
        <details class="cs-read cs-gallery-help" data-read="enhance"><summary>精绘说明</summary><div class="cs-gallery-protip">
          ${csIcon('sparkle', 12)}
          <span>${wf.kind === 'video'
            ? '<b>视频精绘</b>可放大至 2 倍并补帧到 32 fps。'
            : '<b>图片精绘</b>沿用原提示词和种子，放大并细化画面。'}</span>
        </div></details>
        ${galleryItems.length ? `
          <div class="cs-right-gallery" id="cs-gallery">
            ${galleryItems.map((o, idx) => renderOutputCardHtml(o, idx === 0, true)).join('')}
          </div>
        ` : '<div class="cs-empty-box" style="padding:24px 12px;">还没有成品，先到「提词」描述画面。</div>'}
      `;
    }

    if (rt === 'params') {
      const draft = getDirectPromptDraft(wf);
      const p = { ...wf.params, ...draft.quick, positive:draft.pos, negative:draft.neg };
      return `
        <div class="cs-run-bar">
          <button type="button" class="cs-btn primary" style="flex:1;" id="cs-run-btn">${csIcon('play', 13)}<span>${esc(runBtnLabel)}</span></button>
          <button type="button" class="cs-btn" id="cs-adapt-btn" title="自动按本机显存与硬件配置优化工作流">${csIcon('zap', 13)}<span>显存适配</span></button>
          ${vramPillHtml}
        </div>
        ${renderBatchControlsHtml(wf)}
        <div class="cs-field">
          <label style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <span>正向提示词</span>
            <button type="button" class="cs-link-btn" id="cs-tag-chips-toggle" style="font-size:11px;" title="切换胶囊标签视图：滚轮调权重、单击静音、一键去重">胶囊调权</button>
          </label>
          <textarea id="cs-p-pos" rows="4" placeholder="输入画面描述…">${esc(p.positive || '')}</textarea>
          <div id="cs-tag-chips-box" hidden style="margin-top:6px;padding:7px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));display:flex;flex-direction:column;gap:6px;"></div>
          <div id="cs-user-macros-bar" hidden style="margin-top:6px;display:flex;flex-wrap:wrap;gap:5px;align-items:center;"></div>
        </div>
        <div class="cs-field">
          <label>负向提示词</label>
          <textarea id="cs-p-neg" rows="2" placeholder="不想出现的元素…">${esc(p.negative || '')}</textarea>
        </div>
        ${isPreset ? `
          <div class="cs-row-2">
            <div class="cs-field"><label>宽度</label><input id="cs-p-w" type="number" step="64" min="256" max="2048" value="${Number(p.width || 1024)}"></div>
            <div class="cs-field"><label>高度</label><input id="cs-p-h" type="number" step="64" min="256" max="2048" value="${Number(p.height || 1536)}"></div>
        <div class="cs-field" style="grid-column:1 / -1;"><label>快速画幅</label><div class="cs-seg" id="cs-aspect-presets" style="flex-wrap:wrap;gap:6px;">
          ${[['方图','1024','1024'],['竖图 2:3','832','1216'],['竖图 3:4','768','1024'],['横图 3:2','1216','832'],['横图 16:9','1344','768'],['宽幅 21:9','1344','576'],['9:16','720','1280']].map(([n,w,h]) => `<button type="button" class="cs-seg-chip ${(Number(p.width)===+w && Number(p.height)===+h) ? 'active' : ''}" data-size="${w}x${h}">${n}</button>`).join('')}
        </div></div>
        ${wf.kind === 'image' ? `<div class="cs-field" style="grid-column:1 / -1;"><label>画质档位（避中轴超分重绘）</label><div class="cs-seg" id="cs-upscale-tier" style="flex-wrap:wrap;gap:6px;">
          ${[['','标准 (~30s)'],['2k','2K (~2m)'],['4k','4K (~4m)'],['8k','8K (~15m)']].map(([val, label]) => `<button type="button" class="cs-seg-chip ${(String(p.upscaleTier || '') === val) ? 'active' : ''}" data-tier="${val}">${label}</button>`).join('')}
        </div></div>` : ''}
          </div>
          ${wf.kind === 'video' ? `
            <div class="cs-row-2">
              <div class="cs-field"><label>视频帧数 (${(Math.max(9, Number(p.length || 49)) / Math.max(1, Number(p.fps || 16))).toFixed(1)}s)</label><input id="cs-p-length" type="number" step="4" min="9" max="241" value="${Number(p.length || 49)}"></div>
              <div class="cs-field"><label>帧率 (FPS)</label><input id="cs-p-fps" type="number" step="1" min="8" max="60" value="${Number(p.fps || 16)}"></div>
            </div>
          ` : ''}
          <div class="cs-row-2">
            <div class="cs-field"><label>采样步数</label><input id="cs-p-steps" type="number" min="1" max="80" value="${Number(p.steps || 12)}"></div>
            <div class="cs-field"><label>CFG</label><input id="cs-p-cfg" type="number" step="0.5" min="0.5" max="20" value="${Number(p.cfg || 4.5)}"></div>
          </div>
          <div class="cs-field"><label>随机种子 (-1 为每次随机)</label><input id="cs-p-seed" type="number" value="${Number(p.seed ?? -1)}"></div>
<details class="cs-read cs-fold" data-read="memory"><summary>显存与高清设置</summary><div class="cs-fold-body">
          <label class="cs-check"><input type="checkbox" id="cs-p-tiled" ${p.tiledVae !== false ? 'checked' : ''}> VAE 分块解码（省显存）</label>
          <label class="cs-check"><input type="checkbox" id="cs-p-cpuc" ${p.clipDevice === 'cpu' ? 'checked' : ''}> 使用 CPU 运行 CLIP</label>
          ${wf.kind === 'image' ? `<label class="cs-check"><input type="checkbox" id="cs-p-hires" ${p.hiresEnabled ? 'checked' : ''}> 高清放大（HiRes）</label><label class="cs-check"><input type="checkbox" id="cs-p-thirdpass" ${p.thirdPassEnabled ? 'checked' : ''}> 三段精绘（6步细节抛光）</label><label class="cs-check" title="全系显卡通用（仅作用于主采样，二/三采与4K/8K保持全精度；旧版 ComfyUI 无内置 EasyCache 节点时自动跳过）"><input type="checkbox" id="cs-p-easycache" ${p.easyCacheEnabled ? 'checked' : ''}> EasyCache 无损加速（全显卡通用 · 提速 ~23%）</label>` : ''}
</div></details>
        ` : (() => {
          const rawFields = extractEditableRawNodeFields(wf.rawGraph || wf.graph);
          const hint = '<div class="cs-muted">外部工作流保留原图结构，可在「LoRA」页挂载调整，或在「提词」页交给协作室助手改词。</div>';
          if (!rawFields.length) return hint;
          return `${hint}
            <details class="cs-read cs-fold" data-read="raw-nodes" open>
              <summary>外部节点参数直调 (${rawFields.length} 项)</summary>
              <div class="cs-fold-body" style="display:flex;flex-direction:column;gap:8px;">
                ${rawFields.length > 6 ? `<input type="search" id="cs-raw-node-filter" class="cs-lora-meta-input" placeholder="按节点名或参数名筛选（如 switch / 1）…">` : ''}
                <div id="cs-raw-nodes-list" style="display:flex;flex-direction:column;gap:6px;max-height:260px;overflow-y:auto;padding-right:2px;">
                  ${rawFields.map((f) => {
                    const hay = `${f.nodeId} ${f.nodeTitle} ${f.classType} ${f.key} ${f.value}`.toLowerCase();
                    const origJson = JSON.stringify(f.value);
                    const ctrl = f.type === 'boolean'
                      ? `<input type="checkbox" data-raw-nid="${esc(f.nodeId)}" data-raw-key="${esc(f.key)}" data-raw-type="boolean" data-raw-orig="${esc(origJson)}" ${f.value ? 'checked' : ''}>`
                      : f.type === 'number'
                        ? `<input type="number" step="any" style="width:96px;padding:3px 6px;border-radius:6px;border:1px solid var(--cs-border,rgba(255,255,255,0.14));background:var(--cs-input,rgba(0,0,0,0.25));color:inherit;font-size:12px;" data-raw-nid="${esc(f.nodeId)}" data-raw-key="${esc(f.key)}" data-raw-type="number" data-raw-orig="${esc(origJson)}" value="${esc(String(f.value))}">`
                        : `<input type="text" style="width:130px;padding:3px 6px;border-radius:6px;border:1px solid var(--cs-border,rgba(255,255,255,0.14));background:var(--cs-input,rgba(0,0,0,0.25));color:inherit;font-size:12px;" data-raw-nid="${esc(f.nodeId)}" data-raw-key="${esc(f.key)}" data-raw-type="string" data-raw-orig="${esc(origJson)}" value="${esc(f.value)}">`;
                    return `
                      <label class="cs-raw-node-row" data-raw-hay="${esc(hay)}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);font-size:11.5px;">
                        <span style="min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="#${esc(f.nodeId)} ${esc(f.nodeTitle)} (${esc(f.classType)}).${esc(f.key)}">
                          <span class="cs-muted">#${esc(f.nodeId)} ${esc(f.nodeTitle)}</span> · <b>${esc(f.key)}</b>
                        </span>
                        ${ctrl}
                      </label>
                    `;
                  }).join('')}
                </div>
                <button type="button" class="cs-btn sm primary" id="cs-raw-nodes-apply">应用节点修改</button>
              </div>
            </details>
          `;
        })()}
        ${renderVideoI2vBoxHtml(wf)}
        ${renderUpscalePicker(wf,p)}
        <button type="button" class="cs-btn" id="cs-save-params-btn">${csIcon('save', 13)}<span>保存参数</span></button>
      `;
    }

    if (rt === 'loras') {
      const indexedLoras = loras.map((l, idx) => ({ l, idx, meta: resolveLoraMetaForEntry(l) }));
      const styleEntries = indexedLoras.filter((x) => x.meta.category !== 'character' && x.meta.category !== 'scene');
      const sceneEntries = indexedLoras.filter((x) => x.meta.category === 'scene');
      const charEntries = indexedLoras.filter((x) => x.meta.category === 'character');
      const mountedNames = new Set(loras.map((l) => l.name));
      const curPosText = String(wf.params?.positive || '');
      const unmountedChars = localLoras.filter((l) => l.category === 'character' && !mountedNames.has(l.name));
      const stylePickerOptions = localLoras
        .slice()
        .sort((a, b) => (a.category === 'character' ? 1 : 0) - (b.category === 'character' ? 1 : 0));
      const charPickerOptions = localLoras
        .slice()
        .sort((a, b) => (a.category === 'character' ? 0 : 1) - (b.category === 'character' ? 0 : 1));

      const renderLoraCardHtml = ({ l, idx, meta }, sectionKind) => {
        const isCharSection = sectionKind === true || sectionKind === 'character';
        const isSceneSection = sectionKind === 'scene';
        const isKeywordTriggered = isCharSection || isSceneSection;
        const { triggerWords: effTrig, aliases: effAlias, activationMode } = meta;
        const primaryAlias = (effAlias || '').split(/[,，、/|;\s]+/).find(Boolean) || '';
        const matchedNow = isKeywordTriggered && l.enabled !== false && (activationMode === 'always' || doesTextMatchCharLora(meta, curPosText));
        const statusChip = isKeywordTriggered
          ? (l.enabled === false
            ? '<span class="cs-mini-tag">已停用</span>'
            : (activationMode === 'always'
              ? '<span class="cs-mini-tag is-bound">始终固定</span>'
              : (matchedNow
                ? `<span class="cs-mini-tag is-char-matched" title="当前工作流提示词中已命中关键词，生图时会自动调用">${isSceneSection ? '✓ 场景已触发' : '✓ 当前已点名'}</span>`
                : `<span class="cs-mini-tag is-char-standby" title="当前提示词未命中关键词，生图时会自动跳过、不占权重">${isSceneSection ? '💤 待命·未提场景不加载' : '💤 待命·未点名不加载'}</span>`)))
          : '';
        return `
          <div class="cs-lora-item ${isCharSection ? 'is-character-card' : ''}" data-lora-idx="${idx}">
            <div class="cs-lora-top">
              <label style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;cursor:pointer;">
                <input type="checkbox" class="cs-lora-toggle" ${l.enabled !== false ? 'checked' : ''} style="accent-color:var(--accent,#a888f2);">
                <div style="min-width:0;display:flex;flex-direction:column;">
                  ${isKeywordTriggered && primaryAlias
                    ? `<span class="cs-lora-name"><b>${esc(primaryAlias)}</b> <span class="cs-muted" style="font-size:10.5px;font-weight:400;">(${esc(l.name)})</span></span>`
                    : `<span class="cs-lora-name">${esc(l.name)}</span>`}
                </div>
              </label>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                ${isKeywordTriggered
                  ? `<button type="button" class="cs-btn sm" data-lora-act-mode="${idx}" title="切换触发方式：按关键词自动调用 / 每张图都始终固定">${activationMode === 'always' ? '锁死中' : (isSceneSection ? '按词触发' : '按点名')}</button>
                     <button type="button" class="cs-btn sm" data-lora-set-cat="${idx}" data-next-cat="style" title="移回画风/通用 LoRA 区">移回画风</button>`
                  : `<button type="button" class="cs-btn sm" data-lora-set-cat="${idx}" data-next-cat="scene" title="移入场景环境卡专区（仅在提示词提到场景关键词时自动调用，不与角色卡冲突）">设为场景卡</button>
                     <button type="button" class="cs-btn sm" data-lora-set-cat="${idx}" data-next-cat="character" title="移入角色卡专区（仅在提示词指定角色名/触发词时调用）">设为角色卡</button>
                     <button type="button" class="cs-btn sm icon-only" data-lora-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="上移">${csIcon('up', 12)}</button>
                     <button type="button" class="cs-btn sm icon-only" data-lora-down="${idx}" ${idx === loras.length - 1 ? 'disabled' : ''} title="下移">${csIcon('down', 12)}</button>`}
                <button type="button" class="cs-btn sm icon-only danger" data-lora-rm="${idx}" title="从工作流移除">${csIcon('x', 12)}</button>
              </div>
            </div>
            ${statusChip ? `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">${statusChip}${isKeywordTriggered && !effAlias && !effTrig ? `<span class="cs-mini-tag" style="color:#fbbf24;">${isSceneSection ? '请填写场景关键词（如：暗巷, 街景, alley）以便自动触发' : '请填写角色别名或触发词以便点名'}</span>` : ''}</div>` : ''}
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="cs-muted">权重</span>
              <input type="range" class="cs-lora-slider" min="-1.5" max="1.8" step="0.05" value="${Number(l.strengthModel ?? 0.75)}">
              <input type="number" class="cs-lora-val" min="-2" max="2" step="0.05" value="${Number(l.strengthModel ?? 0.75).toFixed(2)}" title="直接输入权重数值（如 0.85），回车或失焦生效" style="width:56px;height:26px;padding:0 6px;border-radius:6px;border:1px solid var(--cs-border,rgba(255,255,255,0.14));background:var(--cs-input,rgba(0,0,0,0.25));color:inherit;font-size:12px;text-align:center;font-variant-numeric:tabular-nums;">
            </div>
            <div class="cs-lora-meta-row">
              <input type="text" class="cs-lora-meta-input cs-lora-alias-in" value="${esc(effAlias)}" placeholder="${isSceneSection ? '场景关键词(如:暗巷, 街角, alley)' : (isCharSection ? '角色名/别名(如:椿花, 小椿)' : '中文别名(选填)')}" title="${isSceneSection ? '填写中英文场景关键词，提示词命中时自动挂载此场景卡，不与角色卡冲突' : (isCharSection ? '写角色中文名，只有提示词提到这些名字或触发词时才会调用此角色卡' : '画风或概念中文别名')}">
              <input type="text" class="cs-lora-meta-input cs-lora-trig-in" value="${esc(effTrig)}" placeholder="触发词(自动识别)" title="LoRA 训练触发词，调用该 LoRA 时自动注入">
            </div>
            ${isCharSection ? `<input type="text" class="cs-lora-meta-input cs-lora-look-in" style="width:100%;" value="${esc(l.appearance || '')}" placeholder="固定形象（英文标签，选填）" title="这个角色默认的发型、眼睛、服装。润色提示词时会自动带上；你在提示词里说要换衣服时，以你说的为准">` : ''}
            ${effTrig ? `<button type="button" class="cs-btn sm" data-insert-trigger="${esc(effTrig)}" title="点击插入触发词到提示词">${isKeywordTriggered ? `点名插入：${esc(primaryAlias ? `${primaryAlias} (${effTrig})` : effTrig)}` : `插入触发词：${esc(effTrig)}`}</button>` : ''}
          </div>
        `;
      };

      return `
        <div class="cs-right-subbar">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;">
            <span class="cs-section-h" style="margin:0;">LoRA (${styleEntries.length} 画风 · ${sceneEntries.length} 场景 · ${charEntries.length} 角色)</span>
            ${vramPillHtml}
            ${wf ? `<span class="cs-mini-tag" title="这里的 LoRA 搭配只属于当前工作流，切换左栏的其它工作流不会互相影响" style="max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">属于：${esc(wf.name)}</span>` : ''}
          </div>
          <button type="button" class="cs-btn sm primary" data-open-lora-lib="1" title="在独立宽屏面板中管理所有角色卡、鸣潮 56 角色表与中文备注">${csIcon('layers', 12)}<span>角色库</span></button>
        </div>

        <section class="cs-lora-section is-character">
          <div class="cs-lora-sec-head">
            <b>角色卡 (${charEntries.length})</b>
            <button type="button" class="cs-link-btn" data-open-lora-lib="1" style="font-size:11px;">管理角色 →</button>
          </div>
          ${charEntries.length ? `
            <div class="cs-lora-side-compact-grid">
              ${charEntries.map(({ l, idx, meta }) => {
                const disp = (meta.aliases || '').split(/[,，、/|;\s]+/).find(Boolean) || meta.triggerWords || l.name;
                const matched = l.enabled !== false && (meta.activationMode === 'always' || doesTextMatchCharLora(meta, curPosText));
                const trig = meta.triggerWords || disp;
                return `
                  <div class="cs-lora-side-mini ${matched ? 'is-matched' : ''}" title="${esc(`${disp} · ${l.name}（点击插入触发词 ${trig}）`)}">
                    <span class="cs-lora-side-mini-name" data-insert-trigger="${esc(trig)}">${matched ? '✓ ' : '○ '}${esc(disp)}</span>
                    <button type="button" class="cs-btn sm icon-only danger" style="height:20px;width:20px;padding:0;" data-lora-rm="${idx}" title="移除">${csIcon('x', 10)}</button>
                  </div>
                `;
              }).join('')}
            </div>
          ` : '<div class="cs-empty-box" style="padding:10px;font-size:11.5px;">暂无角色卡；点上方「打开独立角色库」一键挑选挂载。</div>'}
        </section>

        <section class="cs-lora-section is-scene">
          <div class="cs-lora-sec-head">
            <b>🏞️ 场景环境卡 (${sceneEntries.length})</b>
            <span class="cs-mini-tag">按场景词触发 · 不与角色互斥</span>
          </div>
          <div class="cs-lora-stack">
            ${sceneEntries.length
              ? sceneEntries.map((item) => renderLoraCardHtml(item, 'scene')).join('')
              : '<div class="cs-empty-box" style="padding:10px;font-size:11.5px;">暂无场景环境卡；导入外景/内饰/光影 LoRA 时选「场景环境卡」，或在下方点「设为场景卡」移入。</div>'}
          </div>
        </section>

        <section class="cs-lora-section is-style">
          <div class="cs-lora-sec-head">
            <b>🎨 画风 / 通用 LoRA (${styleEntries.length})</b>
            <span class="cs-mini-tag">每次常驻生效</span>
          </div>
          <div style="display:flex;gap:6px;">
            <select id="cs-lora-picker" style="flex:1;min-width:0;">
              <option value="">选择本机已有 LoRA 挂载到画风区…</option>
              ${stylePickerOptions.map((l) => `<option value="${esc(l.name)}">${esc(l.name)}${l.sizeMB ? ` (${l.sizeMB}MB)` : ''}</option>`).join('')}
            </select>
            <button type="button" class="cs-btn sm" id="cs-lora-add-btn">挂载</button>
          </div>
          <div id="cs-lora-list" class="cs-lora-stack">
            ${styleEntries.length
              ? styleEntries.map((item) => renderLoraCardHtml(item, false)).join('')
              : '<div class="cs-empty-box" style="padding:14px 12px;">当前未挂载画风 / 通用 LoRA</div>'}
          </div>
        </section>
      `;
    }

  function renderLocalPolisherHtml(wf) {
    const bs = state.bootstrap;
    const isLocal = Boolean(bs?.localExecution);
    const ps = state.polisherStatus;
    const models = Array.isArray(ps?.models) ? ps.models : [];
    const presets = Array.isArray(ps?.presets) ? ps.presets : [];
    const dlTasks = Array.isArray(bs?.downloads?.tasks) ? bs.downloads.tasks : [];
    const chosenPath = state.polisherModelPath || ps?.defaultModelPath || models[0]?.path || '';
    const chosenModel = models.find((m) => m.path === chosenPath) || models[0] || null;
    const device = state.polisherDevice === 'gpu' ? 'gpu' : 'cpu';
    const ready = isLocal && Boolean(ps?.llamaServerFound && chosenModel);
    const statusPillHtml = !isLocal
      ? `<span class="cs-pill warn cs-pol-status-pill"><span class="cs-dot"></span><span>仅支持本机端</span></span>`
      : (ready
        ? `<span class="cs-pill ok cs-pol-status-pill" title="已自动就绪 ${esc(chosenModel.filename)}；润色完立刻强制关闭进程释放全部资源"><span class="cs-dot"></span><span>${device === 'gpu' ? 'GPU 秒开秒关' : 'CPU 0显存 · 秒关'}</span></span>`
        : (!ps?.llamaServerFound
          ? `<span class="cs-pill warn cs-pol-status-pill"><span class="cs-dot"></span><span>缺 llama-server</span></span>`
          : `<span class="cs-pill warn cs-pol-status-pill"><span class="cs-dot"></span><span>待下载轻量模型</span></span>`));

    const quickMissingPreset = (!chosenModel && ps?.llamaServerFound && isLocal)
      ? presets.filter((p) => !p.installed).slice(0, 2)
      : [];
    const showDlList = state.polisherShowDownloads || (!chosenModel && isLocal);
    const styleLoraPairs = (Array.isArray(wf?.loras) ? wf.loras : [])
      .filter((l) => l && l.enabled !== false)
      .map((l) => resolveLoraMetaForEntry(l))
      .filter((x) => x.category !== 'character' && (x.triggerWords || x.aliases));
    const charLoraBarHtml = renderPolisherCharBarInnerHtml(wf, state.polisherDraft);
    const unmountedHints = Array.isArray(state.polisherLastResult?.unmountedLoraHints)
      ? state.polisherLastResult.unmountedLoraHints
      : [];
    const polHist = wf?.id ? (state.polisherHistoryByWfId.get(wf.id) || []) : [];

    return `
      <section class="cs-card-box is-polisher" id="cs-polisher-card">
        <div class="cs-card-box-head">
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            ${csIcon('zap', 13)}
            <b>本地润色</b>
          </div>
          ${statusPillHtml}
        </div>
        ${quickMissingPreset.length ? `
          <div class="cs-pol-quick-dl">
            <span class="cs-muted" style="font-size:11px;">推荐模型</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${quickMissingPreset.map((p) => `<button type="button" class="cs-btn sm lavender" data-pol-dl="${esc(p.id)}">${csIcon('download', 11)}<span>${esc(p.name.split(' ')[0])} ${esc(p.name.split(' ')[1] || '')} (${esc(p.sizeLabel)})</span></button>`).join('')}
            </div>
          </div>
        ` : ''}
        <div class="cs-pol-lora-bar">
          ${styleLoraPairs.length
            ? `<details class="cs-read" data-read="style"><summary>常驻画风 · ${styleLoraPairs.length}</summary><span class="cs-muted">${styleLoraPairs.map((x) => `<span class="cs-mini-tag is-bound">${esc(x.aliases ? `${x.aliases}→${x.triggerWords || x.name}` : (x.triggerWords || x.name))}</span>`).join(' ')}</span></details>`
            : ''}
          <div id="cs-pol-char-bar" class="cs-pol-char-bar">${charLoraBarHtml}</div>
          ${(!styleLoraPairs.length && !charLoraBarHtml)
            ? `<button type="button" class="cs-link-btn" id="cs-pol-goto-loras">管理画风和角色 →</button>`
            : ''}
        </div>
        ${polHist.length > 0 ? `
          <div class="cs-mem-bar">
            <span>已记住 <b>${polHist.length}</b> 轮对话</span>
            <button type="button" class="cs-link-btn" id="cs-pol-clear-mem">清空记忆</button>
          </div>
        ` : ''}
        <textarea id="cs-pol-idea" class="cs-ai-textarea" rows="3" placeholder="${polHist.length > 0 ? '继续修改，例如换个角度、调整光线' : '用中文描述画面，例如雨夜窗边的柔光人像'}" ${state.polisherBusy ? 'disabled' : ''}>${esc(state.polisherDraft)}</textarea>
        <div class="cs-pol-model-stack">
          <select id="cs-pol-model" title="选择本机轻量 GGUF 润色模型" ${(!models.length || state.polisherBusy) ? 'disabled' : ''}>
            ${models.length
              ? models.map((m) => `<option value="${esc(m.path)}" ${m.path === chosenPath ? 'selected' : ''}>${esc(m.filename)} (${m.sizeMB >= 1024 ? `${(m.sizeMB / 1024).toFixed(1)}G` : `${m.sizeMB}M`})</option>`).join('')
              : '<option value="">暂无可用本地小模型</option>'}
          </select>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:2px;">
            <span class="cs-muted" style="font-size:11px;">支持任意本地 GGUF / Ollama</span>
            <button type="button" class="cs-link-btn" id="cs-pol-custom-cfg-btn" style="font-size:11.5px;" title="指定你电脑上任意已下载的 .gguf 模型文件、llama-server 或 Ollama 模型">📂 指定本地模型 / Ollama</button>
          </div>
          <div class="cs-pol-dev-row">
            <span class="cs-muted" style="font-size:11px;">算力位置</span>
            <div class="cs-pol-device-toggle" role="group" aria-label="润色计算位置">
              <button type="button" class="cs-pol-dev-btn ${device === 'cpu' ? 'active' : ''}" data-pol-device="cpu" title="完全运行在系统内存（0 MB 显存），润色完立即关闭进程" ${state.polisherBusy ? 'disabled' : ''}>CPU 0显存</button>
              <button type="button" class="cs-pol-dev-btn ${device === 'gpu' ? 'active' : ''}" data-pol-device="gpu" title="借用显卡极速润色后立刻强制杀进程清空显存，再启动 ComfyUI" ${state.polisherBusy ? 'disabled' : ''}>GPU 秒关</button>
            </div>
          </div>
        </div>
        <div class="cs-pol-opts-row">
          <label class="cs-check is-compact" title="默认开启：本地润色时自动更新工作流负向词（清掉旧约束并只保留画质过滤词）">
            <input type="checkbox" id="cs-pol-ow-neg" ${state.polisherOverwriteNeg ? 'checked' : ''} ${state.polisherBusy ? 'disabled' : ''}>
            <span>同步改负向词</span>
          </label>
          <label class="cs-check is-compact" title="勾选后把当前工作流已有的正向词带给小模型，方便说「以刚刚的提示词改为…」继续微调">
            <input type="checkbox" id="cs-pol-use-cur" ${state.polisherUseCurrent ? 'checked' : ''} ${state.polisherBusy ? 'disabled' : ''}>
            <span>参考当前词</span>
          </label>
        </div>
        <div class="cs-ai-controls">
          <label class="cs-check is-compact" title="润色输出后先强制关闭本地小模型进程，再提交工作流到 ComfyUI 出图">
            <input type="checkbox" id="cs-pol-autorun" ${state.polisherAutoRun ? 'checked' : ''} ${state.polisherBusy ? 'disabled' : ''}>
            <span>润色后出图</span>
          </label>
          <button type="button" class="cs-btn sm lavender" id="cs-pol-run-btn" ${(!ready || state.polisherBusy) ? 'disabled' : ''}>
            ${csIcon('sparkle', 12)}<span>${state.polisherBusy ? '润色中…' : (state.polisherAutoRun ? '润色并出图' : '仅本地润色')}</span>
          </button>
        </div>
        ${state.polisherBusy ? `
          <div class="cs-ai-msg is-busy">
            <div class="cs-ai-msg-meta"><span class="cs-ai-spinner"></span><span>① 本地小模型润色中 → ② 用完秒关进程 → ③ ${state.polisherAutoRun ? '出图' : '填入工作流'}</span></div>
          </div>
        ` : (state.polisherError ? `
          <div class="cs-ai-msg is-error">${esc(state.polisherError)}</div>
        ` : (state.polisherLastResult ? `
          <div class="cs-ai-msg is-ok">
            <div class="cs-ai-msg-meta">${csIcon('check', 12)}<span>${esc(state.polisherLastResult.modelUsed)} · ${(state.polisherLastResult.elapsedMs / 1000).toFixed(1)}s · ${state.polisherLastResult.device === 'gpu' ? 'GPU 进程已秒关' : 'CPU 0显存 · 已秒关'}</span></div>
            <div class="cs-ai-msg-text">${esc(state.polisherLastResult.positive)}</div>
            ${unmountedHints.length ? `
              <div class="cs-pol-unmounted-warn">
                <span>提示词提到未挂载的角色 LoRA：</span>
                ${unmountedHints.map((h) => `<button type="button" class="cs-btn sm lavender" data-quick-mount-lora="${esc(h.name)}">${csIcon('plus', 11)}<span>一键挂载 ${esc(h.aliases || h.name)}</span></button>`).join('')}
              </div>
            ` : ''}
            <div style="display:flex;justify-content:flex-end;">
              <button type="button" class="cs-link-btn" id="cs-pol-goto-direct">去「本地直写」微调 →</button>
            </div>
          </div>
        ` : ''))}
        ${isLocal ? `
          <div class="cs-pol-dl-wrap">
            <button type="button" class="cs-link-btn" id="cs-pol-dl-toggle">${showDlList ? '收起本地模型库 ▲' : `本地模型 (${presets.filter((p) => p.installed).length}/${presets.length} 已就绪) ▼`}</button>
            ${showDlList ? `
              <div class="cs-pol-dl-list">
                ${presets.map((p) => {
                  const actTask = dlTasks.find((t) => t.presetId === p.id && ['queued', 'downloading', 'verifying'].includes(t.status));
                  return `
                    <div class="cs-pol-dl-row">
                      <div style="min-width:0;flex:1;">
                        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
                          <b style="font-size:11.5px;">${esc(p.name)}</b>
                          <span class="cs-mini-tag ${p.recommended ? 'is-bound' : ''}">${esc(p.badge || p.sizeLabel)}</span>
                          <span class="cs-mini-tag">${esc(p.sizeLabel)}</span>
                        </div>
                        <div class="cs-muted" style="font-size:10.5px;line-height:1.35;">${esc(p.summary)}</div>
                      </div>
                      ${p.installed
                        ? `<div style="display:flex;align-items:center;gap:5px;flex-shrink:0;"><span class="cs-pill ok" style="height:22px;padding:0 7px;font-size:10.5px;">已就绪</span>${p.deletable ? `<button type="button" class="cs-btn sm icon-only cs-out-del-btn" data-pol-del-id="${esc(p.id)}" data-pol-del-file="${esc(p.filename)}" data-pol-del-name="${esc(p.name)}" title="删除本地已下载的该润色模型释放空间">${csIcon('trash', 11)}</button>` : ''}</div>`
                        : (actTask
                          ? `<span class="cs-mini-tag">${actTask.percent || 0}%</span>`
                          : `<button type="button" class="cs-btn sm" data-pol-dl="${esc(p.id)}">${csIcon('download', 11)}<span>下载</span></button>`)}
                    </div>
                  `;
                }).join('')}
              </div>
            ` : ''}
          </div>
        ` : ''}
      </section>
    `;
  }

  function renderDirectPromptHtml(wf) {
    const draft = getDirectPromptDraft(wf);
    const loraTriggers = extractEnabledLoraTriggerTags(wf);
    const posLower = draft.pos.toLowerCase();
    const showNeg = Boolean(state.directShowNeg);
    const quick = draft.quick || {};
    const value = (key, fallback) => esc(quick[key] ?? wf.params?.[key] ?? fallback);
    return `
      <section class="cs-card-box is-direct" id="cs-direct-card">
        <div class="cs-card-box-head">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            ${csIcon('code', 13)}
            <b>画面描述</b>
            
          </div>
          <button type="button" class="cs-link-btn" id="cs-direct-neg-toggle">${showNeg ? '收起负向词' : (String(draft.neg || '').trim() ? '负向词 (已填)' : '负向词')}</button>
        </div>
        <textarea id="cs-direct-pos" aria-label="画面描述" class="cs-ai-textarea" rows="4" placeholder="用一句话描述画面，例如清晨海边的白色灯塔，淡彩水粉画">${esc(draft.pos)}</textarea>
        ${wf.mode === 'preset' ? `<details class="cs-read cs-quick-advanced" data-read="size-seed" ${state.proUi?'open':''}><summary>画面尺寸、步数与随机种子</summary><div class="cs-quick">
          <div><span>画面尺寸</span><div><input aria-label="宽度" type="number" data-quick="width" min="256" max="2048" value="${value('width',1024)}"> × <input aria-label="高度" type="number" data-quick="height" min="256" max="2048" value="${value('height',1536)}"></div></div>
          <label>采样步数<input type="number" data-quick="steps" min="1" max="80" value="${value('steps',12)}"></label>
          <label title="-1 表示每次随机">随机种子<input type="number" data-quick="seed" min="-1" value="${value('seed',-1)}"></label>
        </div></details>` : ''}
        <div class="cs-tag-group" id="cs-direct-char-bar">${renderDirectCharBarInnerHtml(wf, draft.pos)}</div>
        ${loraTriggers.length ? `
          <details class="cs-read" data-read="triggers"><summary>画风触发词 · ${loraTriggers.length}</summary>
            <div class="cs-tag-chips">
              ${loraTriggers.map((t) => `<button type="button" class="cs-tag-chip ${posLower.includes(t.toLowerCase()) ? 'is-on' : ''}" data-direct-tag="${esc(t)}">${esc(t)}</button>`).join('')}
            </div>
          </details>
        ` : ''}
        <details class="cs-read" data-read="modifiers"><summary>常用修饰词</summary>
          <div class="cs-tag-chips">
            ${DIRECT_QUICK_TAGS.map((t) => `<button type="button" class="cs-tag-chip ${posLower.includes(t.toLowerCase()) ? 'is-on' : ''}" data-direct-tag="${esc(t)}">${esc(t)}</button>`).join('')}
          </div>
        </details>
        ${showNeg ? `
          <div class="cs-field" id="cs-direct-neg-wrap">
            <label style="font-size:11px;">负向提示词</label>
            <textarea id="cs-direct-neg" class="cs-ai-textarea" rows="2" placeholder="不想出现的元素…">${esc(draft.neg)}</textarea>
          </div>
        ` : ''}
        <div class="cs-ai-controls" style="justify-content:flex-end;">
          <button type="button" class="cs-btn sm" id="cs-direct-save-btn">${csIcon('save', 12)}<span>保存设置</span></button>

        </div>
      </section>
    `;
  }

    // Default: 'prompt' tab (本地直写 / 本地小模型润色 / 协作室 AI 三模式切换 + 批发抽卡 + 最新成品)

    const pm = state.promptMode || 'local_polish';
    const aiStyleLoraPairs = (Array.isArray(wf?.loras) ? wf.loras : [])
      .filter((l) => l && l.enabled !== false)
      .map((l) => resolveLoraMetaForEntry(l))
      .filter((x) => x.category !== 'character' && (x.triggerWords || x.aliases));
    const aiCharBarHtml = renderPolisherCharBarInnerHtml(wf, state.aiPromptDraft);
    const collabBridgeHtml = `
      <section class="cs-card-box is-ai" id="cs-ai-bridge">
        <div class="cs-card-box-head">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;">
            ${csIcon('sparkle', 13)}
            <b>协作室助手</b>
            <span class="cs-mini-tag ${boundRoom ? 'is-bound' : ''}">${boundRoom ? '已连接' : '自动建室'}</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
            ${boundRoom ? `<button type="button" class="cs-link-btn" id="cs-ai-reset-room" title="开启新一轮干净对话，避免旧角色/旧废图串词">新对话</button>` : ''}
            <button type="button" class="cs-link-btn" id="cs-ai-open-room" title="前往绑定协作室查看完整对话">${boundRoom ? '进协作室' : '新建协作室'}</button>
          </div>
        </div>
        <div class="cs-pol-lora-bar">
          ${aiStyleLoraPairs.length
            ? `<details class="cs-read" data-read="ai-style"><summary>常驻画风 · ${aiStyleLoraPairs.length}</summary><span class="cs-muted">${aiStyleLoraPairs.map((x) => `<span class="cs-mini-tag is-bound">${esc(x.aliases ? `${x.aliases}→${x.triggerWords || x.name}` : (x.triggerWords || x.name))}</span>`).join(' ')}</span></details>`
            : ''}
          <div id="cs-ai-char-bar" class="cs-pol-char-bar">${aiCharBarHtml}</div>
        </div>
        <textarea id="cs-ai-prompt" class="cs-ai-textarea" rows="3" placeholder="用中文描述你想生成的画面，点上方角色卡即可快速点名…" ${ab.busy ? 'disabled' : ''}>${esc(state.aiPromptDraft)}</textarea>
        <div class="cs-ai-select-row">
          <select id="cs-ai-engine" class="cs-select cs-ai-engine" title="选择改词模型：协作室 AI（云端成员模型）或本机润色模型。两种都会经过同一套规则、角色兜底与出图后看图检查" ${ab.busy ? 'disabled' : ''}>
            <option value="room" ${state.aiEngine !== 'local' ? 'selected' : ''}>协作室 AI（云端）</option>
            <option value="local" ${state.aiEngine === 'local' ? 'selected' : ''}>本地模型（${esc(String(state.polisherModelLabel || '本机润色模型'))}）</option>
          </select>
          <select id="cs-ai-perm" class="cs-select cs-ai-perm" title="助手对创作台的权限：观察=只能看图和读工作流；助手=什么都能改，但每次改动生成方案卡等你确认；全自动=直接改、直接出图、自己看图迭代（有轮数上限）" ${ab.busy ? 'disabled' : ''}>
            <option value="observe" ${state.aiPerm !== 'assist' && state.aiPerm !== 'auto' ? 'selected' : ''}>观察</option>
            <option value="assist" ${state.aiPerm === 'assist' ? 'selected' : ''}>助手</option>
            <option value="auto" ${state.aiPerm === 'auto' ? 'selected' : ''}>全自动</option>
          </select>
        </div>
        <div class="cs-ai-action-row">
          <label class="cs-check is-compact" title="勾选后，助手改完当前工作流提示词会直接启动本机出图">
            <input type="checkbox" id="cs-ai-autorun" ${state.aiAutoRun ? 'checked' : ''} ${ab.busy ? 'disabled' : ''}>
            <span>改完直接出图</span>
          </label>
          ${ab.busy
            ? `<button type="button" class="cs-btn sm danger" id="cs-ai-stop-btn">${csIcon('stop', 12)}<span>停止</span></button>`
            : `<button type="button" class="cs-btn sm lavender" id="cs-ai-send-btn">${csIcon('sparkle', 12)}<span>${state.aiAutoRun ? '改词并出图' : '让助手改词'}</span></button>`}
        </div>
        <div id="cs-ai-status">${renderAiBridgeStatusHtml()}</div>
      </section>
    `;

    return `
      <div class="cs-run-bar">
        <button type="button" class="cs-btn primary" style="flex:1;" id="cs-run-btn">${csIcon('play', 13)}<span>${esc(runBtnLabel)}</span></button>
        <button type="button" class="cs-btn" id="cs-adapt-btn" title="自动按本机显存与硬件配置优化工作流">${csIcon('zap', 13)}<span>显存适配</span></button>
        ${vramPillHtml}
      </div>
      ${sideLiveProgHtml}
      ${state.studioMode==='video' || state.proUi ? renderBatchControlsHtml(wf) : `<details class="cs-read" data-read="batch"><summary>批量生成</summary>${renderBatchControlsHtml(wf)}</details>`}
      ${renderVideoQuickStripHtml(wf)}

      <div class="cs-prompt-mode-tabs" role="tablist" aria-label="提词方式切换">
        <button type="button" class="cs-prompt-mode-tab ${pm === 'direct' ? 'active' : ''}" data-prompt-mode="direct" title="直接写正负提示词并注入 LoRA 触发词，零外部调用">${state.studioMode==='video'?'画面描述':'一句话出图'}</button>
        <button type="button" class="cs-prompt-mode-tab ${pm === 'local_polish' ? 'active' : ''}" data-prompt-mode="local_polish" title="本机 0.6B~4B 轻量 GGUF 润色提示词，默认 CPU 0显存且用完秒关">本地润色</button>
        <button type="button" class="cs-prompt-mode-tab ${pm === 'collab_ai' ? 'active' : ''}" data-prompt-mode="collab_ai" title="连接专属协作室 AI 助手同时调参数与挂 LoRA">协作室 AI</button>
      </div>

      ${pm === 'direct' ? renderDirectPromptHtml(wf) : (pm === 'local_polish' ? renderLocalPolisherHtml(wf) : collabBridgeHtml)}

    `;
  }

  async function jumpToWorkflowCollabRoom(wf) {
    const cached = wf?.id ? state.boundRoomByWfId.get(wf.id) : null;
    const fastHit = cached?.id && String(cached.comfyWorkflowId || '').trim() === wf.id ? cached : null;
    const roomObj = fastHit || await ensureBoundCollabRoom(wf);
    if (fastHit) {
      refreshBoundRooms().catch(() => {});
    }
    if (!window.AgentChatCollab?.openRoom && !window.AgentChatCollab?.open) {
      throw new Error('协作室模块仍在加载中，请稍候 1 秒再试');
    }
    closeStudio({ clearWorkspaceFlag: false });
    if (window.AgentChatCollab?.openRoom && roomObj?.id) {
      await window.AgentChatCollab.openRoom(roomObj.id);
    } else {
      await window.AgentChatCollab?.open?.();
    }
  }

  async function startPolisherDownload(presetId) {
    if (!presetId) return;
    try {
      const res = await comfyApi('/api/collab/comfy/polisher/download', {
        method: 'POST',
        body: JSON.stringify({ presetId }),
      });
      if (state.bootstrap) {
        state.bootstrap.downloads = { tasks: res.tasks || [], partCaches: res.partCaches || [] };
      }
      showToast('已加入轻量润色模型下载队列（HF-Mirror 校验下载）', 'ok');
      syncDownloadPolling();
      updateDownloadDockInPlace();
    } catch (err) {
      showToast(`启动轻量模型下载失败：${err.message}`, 'error');
    }
  }

  async function deletePolisherModel({ presetId = '', filename = '', label = '' } = {}) {
    if (!presetId && !filename) return false;
    try {
      const res = await comfyApi('/api/collab/comfy/polisher/delete', {
        method: 'POST',
        body: JSON.stringify({ presetId, filename }),
      });
      if (res?.status) state.polisherStatus = res.status;
      if (res?.config && state.bootstrap) state.bootstrap.config = res.config;
      const remainingPaths = new Set((res?.status?.models || []).map((m) => m.path));
      if (state.polisherModelPath && !remainingPaths.has(state.polisherModelPath)) {
        state.polisherModelPath = res?.status?.defaultModelPath || '';
        safeStorageSet('agent-chat-comfy-polisher-model', state.polisherModelPath);
      }
      const mb = Math.max(1, Math.round((Number(res?.freedBytes) || 0) / 1048576));
      showToast(`已删除润色模型 ${label || filename || presetId}（释放 ${mb} MB）`, 'ok');
      renderBody();
      return true;
    } catch (err) {
      showToast(`删除润色模型失败：${err.message}`, 'error');
      return false;
    }
  }

  async function runLocalPromptPolish(wf, rawText, { autoRun = state.polisherAutoRun } = {}) {
    const text = String(rawText ?? state.polisherDraft ?? '').trim();
    if (!wf?.id) return;
    if (!text) {
      showToast('请先输入你想要生成的画面描述或关键词', 'warn');
      return;
    }
    if (state.polisherBusy) return;
    state.polisherDraft = text;
    state.polisherBusy = true;
    state.polisherError = '';
    renderBody();

    try {
      const prevHist = state.polisherHistoryByWfId.get(wf.id) || [];
      const res = await comfyApi('/api/collab/comfy/polisher/polish', {
        method: 'POST',
        timeoutMs: 170000,
        body: JSON.stringify({
          prompt: text,
          workflowId: wf.id,
          device: state.polisherDevice || 'cpu',
          modelPath: state.polisherModelPath || undefined,
          history: prevHist.slice(-6),
          applyToWorkflow: true,
          overwriteNegative: Boolean(state.polisherOverwriteNeg),
          useCurrentPositive: Boolean(state.polisherUseCurrent),
        }),
      });
      state.polisherLastResult = res.result || null;
      if (res.result?.positive) {
        const nextHist = [...prevHist, { user: text, positive: res.result.positive, negative: res.result.negative || '' }].slice(-6);
        state.polisherHistoryByWfId.set(wf.id, nextHist);
        try {
          const obj = {};
          for (const [k, v] of state.polisherHistoryByWfId.entries()) {
            if (Array.isArray(v) && v.length) obj[k] = v.slice(-12);
          }
          safeStorageSet('agent-chat-comfy-polisher-history-v1', JSON.stringify(obj));
        } catch {}
      }
      if (res.workflow) {
        replaceWorkflowInCache(res.workflow);
        state.directDraftByWfId.set(wf.id, {
          pos: String(res.workflow.params?.positive || res.result?.positive || ''),
          neg: String(res.workflow.params?.negative || res.result?.negative || ''),
          rev: Number(res.workflow.revision || 0),
        });
      }
      state.polisherBusy = false;
      renderBody();
      showToast(
        res.result?.closedCleanly
          ? `润色完成 (${((res.result?.elapsedMs || 0) / 1000).toFixed(1)}s)，已秒关进程释放资源`
          : '本地润色完成，已填入工作流',
        'ok',
      );
      if (autoRun) {
        const updatedWf = (state.bootstrap?.workflows || []).find((w) => w.id === wf.id) || res.workflow || wf;
        startWorkflowRunFromBridge(updatedWf);
      }
    } catch (err) {
      state.polisherBusy = false;
      const rawMsg = String(err?.message || '');
      const isTimeoutLike = err?.name === 'AbortError' || err?.name === 'TimeoutError' || /aborted|timed?\s*out/i.test(rawMsg);
      state.polisherError = isTimeoutLike
        ? '本地润色等待超时，请先点顶部「释放显存」后重试，或改用更轻量的 0.8B/2B 模型'
        : (rawMsg || '本地润色失败');
      renderBody();
    }
  }

  function bindCenterEvents(root, wf, job) {
    $('#cs-wb-dl-missing-btn', root)?.addEventListener('click', () => openModelRepair(wf));
    function refreshCanvas() {
      // Keep in-progress edits in the inspector while changing views and browsing.
      const fields = [...root.querySelectorAll('.cs-wb-right input[id],.cs-wb-right textarea[id],.cs-wb-right select[id]')]
        .filter(el => el.type !== 'file').map(el => [el.id, el.value, el.checked]);
      renderBody();
      for (const [id,value,checked] of fields) {
        const el = document.getElementById(id);
        if (el && root.contains(el)) { el.value = value; if (checked !== undefined) el.checked = checked; }
      }
    }
    root.querySelectorAll('[data-cs-view]').forEach(btn => btn.onclick = () => {
      if (state.canvasMode === btn.dataset.csView) return;
      state.canvasMode = btn.dataset.csView;
      state.showRawJson = state.canvasMode === 'json';
      refreshCanvas();
    });
    root.querySelectorAll('.cs-stage [data-step]').forEach(btn => btn.onclick = () => {
      const items = previewItems(wf);
      const current = $('.cs-stage [data-out-url]',root)?.dataset.outUrl;
      const index = items.findIndex(o => o.url === current);
      const next = items[index + Number(btn.dataset.step)];
      if (!next || index < 0) return;
      state.previewPick = { wfId:wf.id, latest:items[0].url, url:next.url };
      refreshCanvas();
    });



    $('#cs-trust-nodes-btn', root)?.addEventListener('click', async () => {
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/trust`, {
          method: 'POST',
          body: JSON.stringify({ confirmTrust: true }),
        });
        replaceWorkflowInCache(res.workflow);
        showToast('已确认信任本机外部节点', 'ok');
        renderBody();
      } catch (err) { showToast(err.message, 'error'); }
    });
    $('#cs-cancel-job-btn', root)?.addEventListener('click', async () => {
      if (!job) return;
      try {
        await comfyApi(`/api/collab/comfy/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST', body: '{}' });
        showToast('已取消任务', 'info');
      } catch (err) { showToast(err.message, 'error'); }
    });
    root.querySelectorAll('[data-cancel-live-job]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const jid = String(btn.dataset.cancelLiveJob || '').trim();
        if (!jid) return;
        btn.disabled = true;
        try {
          await comfyApi(`/api/collab/comfy/jobs/${encodeURIComponent(jid)}/cancel`, { method: 'POST', body: '{}' });
          showToast('已发送停止任务请求', 'info');
          await syncStudioBootstrapQuiet();
          renderBody();
        } catch (err) {
          if (btn.isConnected) btn.disabled = false;
          showToast(err.message || '取消失败', 'error');
        }
      };
    });
    $('#cs-sendto-collab', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      const lbl = btn.querySelector('span');
      const prevText = lbl ? lbl.textContent : '';
      if (lbl) lbl.textContent = '进入中…';
      try {
        await jumpToWorkflowCollabRoom(wf);
      } catch (err) {
        showToast('打开协作室失败：' + err.message, 'error');
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          if (lbl && prevText) lbl.textContent = prevText;
        }
      }
    });

    // Hydrate authenticated media preview inside SaveImage node
    root.querySelectorAll('.cs-node-media-slot[data-out-url]').forEach(async (slot) => {
      const url = slot.dataset.outUrl;
      const kind = slot.dataset.outKind;
      const blobUrl = await fetchBlobUrl(url);
      if (!blobUrl || !slot.isConnected) return;
      if (kind === 'video') {
        slot.innerHTML = `<video controls playsinline preload="metadata" src="${esc(blobUrl)}"></video>`;
      } else {
        slot.innerHTML = `<img src="${esc(blobUrl)}" alt="成品预览" title="点击查看大图">`;
        slot.onclick = () => openOutputLightbox(blobUrl, { filename: '节点成品预览', kind });
      }
    });

    if (!state.showRawJson && wf._lastGraphModel) {
      mountComfyGraph(root, wf, wf._lastGraphModel);
    }
  }

  function bindInspectorEvents(root, wf) {
    const bindCharActions = (scope) => {
      scope.querySelectorAll('[data-cs-fixed]').forEach((btn) => {
        btn.onclick = () => {
          const cards = (wf.loras || []).filter((l) => l && l.enabled !== false)
            .map(resolveLoraMetaForEntry).filter((card) => card.category === 'character');
          openFixedPrompt(wf, cards, btn.dataset.csFixed, () => {
            if (!root.isConnected) return;
            refreshAiCharBar();
            refreshPolCharBar();
            syncDirectChipsActive(directPosTa?.value ?? getDirectPromptDraft(wf).pos);
          });
        };
      });
      scope.querySelectorAll('[data-open-lora-lib]').forEach((btn) => {
        btn.onclick = () => {
          state.viewTab = 'loras';
          updateHeaderPills();
          renderBody();
        };
      });
      scope.querySelectorAll('[data-toggle-char-bar]').forEach((btn) => {
        btn.onclick = () => {
          state.charBarExpanded = !state.charBarExpanded;
          renderBody();
        };
      });
    };
    bindCharActions(root);
    galleryObserver?.disconnect();
    // Hydrate output cards in right column and enable click-to-zoom lightbox or multi-select toggle
    root.querySelectorAll('.cs-output-card[data-out-url]').forEach(async (card) => {
      const url = card.dataset.outUrl;
      const kind = outputMatchesDomain({kind:card.dataset.outKind,filename:card.dataset.outName},true) ? 'video' : 'image';
      const filename = card.dataset.outName || 'output';
      const jobId = card.dataset.outJobid || '';
      const wfName = card.dataset.outWf || '';
      const wfId = card.dataset.outWfid || '';
      const seedRaw = card.dataset.outSeed;
      const seed = seedRaw !== '' && seedRaw != null && Number.isFinite(Number(seedRaw)) ? Number(seedRaw) : null;
      const draftMode = card.dataset.outDraft === '1';
      const isSelectCard = card.classList.contains('is-select-mode');
      const slot = card.querySelector('.cs-media-slot');
      const dl = card.querySelector('.cs-dl-link');
      const badge = card.querySelector('.cs-select-badge');
      const toggleCardSelect = () => {
        if (!filename) return;
        if (state.selectedOutputs.has(filename)) state.selectedOutputs.delete(filename);
        else state.selectedOutputs.add(filename);
        const nowSel = state.selectedOutputs.has(filename);
        card.classList.toggle('is-selected', nowSel);
        if (badge) {
          badge.classList.toggle('checked', nowSel);
          badge.innerHTML = nowSel ? csIcon('check', 11) : '';
          badge.title = nowSel ? '取消选中' : '选中此成品';
        }
        const galleryCards = root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]');
        let selCnt = 0;
        galleryCards.forEach((c) => {
          if (state.selectedOutputs.has(c.dataset.outName || '')) selCnt += 1;
        });
        const statEl = root.querySelector('.cs-batch-stat');
        if (statEl) statEl.innerHTML = `已选 <b>${selCnt}</b> / ${galleryCards.length}`;
        const dlSelBtn = root.querySelector('#cs-batch-dl-selected');
        if (dlSelBtn) {
          dlSelBtn.disabled = selCnt === 0;
          const sp = dlSelBtn.querySelector('span');
          if (sp) sp.textContent = `下载所选 (${selCnt})`;
        }
        const dlPickBtn = root.querySelector('#cs-batch-dl-pick');
        if (dlPickBtn) dlPickBtn.disabled = selCnt === 0;
        const delSelBtn = root.querySelector('#cs-batch-del-selected');
        if (delSelBtn) {
          delSelBtn.disabled = selCnt === 0;
          const sp = delSelBtn.querySelector('span');
          if (sp) sp.textContent = `删除所选 (${selCnt})`;
        }
        const clrBtn = root.querySelector('#cs-batch-sel-clear');
        if (clrBtn) clrBtn.style.display = selCnt > 0 ? '' : 'none';
      };
      if (isSelectCard) {
        if (badge) {
          badge.onclick = (e) => {
            e.stopPropagation();
            toggleCardSelect();
          };
        }
        if (slot) {
          slot.onclick = (e) => {
            e.stopPropagation();
            toggleCardSelect();
          };
        }
      }
      observeCard(card,async()=>{
      if (kind === 'video') {
        const directUrl = await resolveDirectMediaUrl(url);
        const mediaUrl = directUrl || await fetchBlobUrl(url, card);
        if (!slot?.isConnected) return;
        if (!mediaUrl) {
          slot.innerHTML = '<button class="cs-btn sm">加载失败，重试</button>';
          slot.querySelector('button').onclick = e => { e.stopPropagation(); renderBody(); };
          return;
        }
        slot.innerHTML = `<video ${isSelectCard ? '' : 'controls '}playsinline preload="metadata" src="${esc(mediaUrl)}"></video>${isSelectCard ? '<div class="cs-select-overlay" title="点击选中或取消选中"></div>' : ''}`;
        if (dl) dl.href = mediaUrl;
        return;
      }
      const blobUrl = await fetchBlobUrl(url,card);
      if (!slot?.isConnected) return;
      if (!blobUrl) {
        slot.innerHTML = '<button class="cs-btn sm">加载失败，重试</button>';
        slot.querySelector('button').onclick = e => { e.stopPropagation(); renderBody(); };
        return;
      }
      if (false) {
      } else {
        slot.innerHTML = isSelectCard
          ? `<img src="${esc(blobUrl)}" alt="${esc(filename)}"><div class="cs-select-overlay" title="点击选中或取消选中"></div>`
          : `<img src="${esc(blobUrl)}" alt="${esc(filename)}"><span class="cs-zoom-hint">${csIcon('maximize', 11)}<span>放大</span></span>`;
        if (!isSelectCard) {
          slot.onclick = () => {
            const rec = findOutputRecord(jobId, filename);
            openOutputLightbox(blobUrl, {
              filename,
              kind,
              subtitle: wfName,
              seed,
              draftMode,
              wfId,
              positive: rec?.output?.positive || '',
              negative: rec?.output?.negative || '',
              recordedOutput: rec?.output || null,
              jobId,
            });
          };
        }
      }
      if (dl) dl.href = blobUrl;
      });
    });

    const exportOutputsByNames = async (names, { overwrite = false, isSingle = false, forcePick = false } = {}) => {
      const list = [...new Set((names || []).map((n) => String(n || '').trim()).filter(Boolean))];
      if (!list.length) return;
      let targetDir = '';
      const hasCustomDir = Boolean(state.bootstrap?.exportedOutputs?.isCustomDir);
      if (forcePick || !hasCustomDir) {
        targetDir = await chooseDownloadFolder(state.bootstrap?.exportedOutputs?.exportDir || '');
        if (!targetDir) return;
      }
      try {
        const res = await comfyApi('/api/collab/comfy/outputs/export', {
          method: 'POST',
          body: JSON.stringify({
            filenames: list,
            overwrite,
            ...(targetDir ? { targetDir, rememberDir: true } : {}),
          }),
        });
        if (res?.exportedOutputs && state.bootstrap) {
          state.bootstrap.exportedOutputs = res.exportedOutputs;
        }
        const expCnt = (res?.exported || []).length;
        const skipCnt = (res?.skipped || []).length;
        const failCnt = (res?.failed || []).length;
        const dirHint = res?.exportDir ? `（${res.exportDir}）` : '';
        if (isSingle && skipCnt > 0 && expCnt === 0) {
          showToast(`这张图在该目录下已经下载过了${dirHint}；按住 Shift 点击可换其他文件夹，或本地删掉后刷新重新识别`, 'info');
        } else if (expCnt > 0 && skipCnt > 0) {
          showToast(`已下载 ${expCnt} 个新成品${dirHint}，跳过 ${skipCnt} 个已存在文件`, 'ok');
        } else if (expCnt > 0) {
          showToast(`已下载 ${expCnt} 个成品到${dirHint}${failCnt ? `（${failCnt} 个失败）` : ''}`, 'ok');
        } else if (skipCnt > 0) {
          showToast(`所选 ${skipCnt} 个成品均已在该目录中${dirHint}（无需重复下载）`, 'info');
        } else {
          showToast('没有可下载的有效成品', 'warn');
        }
        renderBody();
      } catch (err) {
        showToast(err?.message || '下载成品失败', 'error');
      }
    };

    root.querySelectorAll('[data-export-output]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const fn = String(btn.dataset.exportOutput || '').trim();
        if (!fn) return;
        exportOutputsByNames([fn], { overwrite: false, isSingle: true, forcePick: Boolean(e.shiftKey) });
      };
    });
    $('#cs-pick-export-dir', root)?.addEventListener('click', async () => {
      const picked = await chooseDownloadFolder(state.bootstrap?.exportedOutputs?.exportDir || '');
      if (!picked) return;
      try {
        await comfyApi('/api/collab/comfy/config', {
          method: 'PUT',
          body: JSON.stringify({ exportDir: picked }),
        });
        showToast(`下载目录已设为：${picked}`, 'ok');
        await loadBootstrap(true);
      } catch (err) {
        showToast(err?.message || '设置下载目录失败', 'error');
      }
    });
    $('#cs-open-export-dir', root)?.addEventListener('click', async () => {
      try {
        await comfyApi('/api/collab/comfy/outputs/open-export-dir', { method: 'POST', body: '{}' });
      } catch (err) {
        showToast(err?.message || '打开目录失败', 'error');
      }
    });
    root.querySelectorAll('[data-del-output]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        deleteOutputsByNames([btn.dataset.delOutput]);
      };
    });
    $('#cs-gallery-select-toggle', root)?.addEventListener('click', () => {
      state.gallerySelectMode = !state.gallerySelectMode;
      if (!state.gallerySelectMode) state.selectedOutputs.clear();
      renderBody();
    });
    $('#cs-batch-sel-all', root)?.addEventListener('click', () => {
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        if (c.dataset.outName) state.selectedOutputs.add(c.dataset.outName);
      });
      renderBody();
    });
    $('#cs-batch-sel-inv', root)?.addEventListener('click', () => {
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        const n = c.dataset.outName;
        if (!n) return;
        if (state.selectedOutputs.has(n)) state.selectedOutputs.delete(n);
        else state.selectedOutputs.add(n);
      });
      renderBody();
    });
    $('#cs-batch-sel-undl', root)?.addEventListener('click', () => {
      state.selectedOutputs.clear();
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        const n = c.dataset.outName;
        if (n && c.dataset.outExported !== '1') state.selectedOutputs.add(n);
      });
      renderBody();
    });
    $('#cs-batch-sel-draft', root)?.addEventListener('click', () => {
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        const n = c.dataset.outName;
        if (n && c.dataset.outDraft === '1') state.selectedOutputs.add(n);
      });
      renderBody();
    });
    $('#cs-batch-sel-clear', root)?.addEventListener('click', () => {
      state.selectedOutputs.clear();
      renderBody();
    });
    const collectSelectedOutputNames = () => {
      const names = [];
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        const n = c.dataset.outName;
        if (n && state.selectedOutputs.has(n)) names.push(n);
      });
      return names;
    };
    $('#cs-batch-dl-selected', root)?.addEventListener('click', (e) => {
      exportOutputsByNames(collectSelectedOutputNames(), { overwrite: false, isSingle: false, forcePick: Boolean(e.shiftKey) });
    });
    $('#cs-batch-dl-pick', root)?.addEventListener('click', () => {
      exportOutputsByNames(collectSelectedOutputNames(), { overwrite: false, isSingle: false, forcePick: true });
    });
    $('#cs-batch-del-selected', root)?.addEventListener('click', () => {
      const names = [];
      root.querySelectorAll('#cs-gallery .cs-output-card[data-out-name]').forEach((c) => {
        const n = c.dataset.outName;
        if (n && state.selectedOutputs.has(n)) names.push(n);
      });
      deleteOutputsByNames(names);
    });

    root.querySelectorAll('[data-img-to-video]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        sendImageOutputToVideo(btn.dataset.imgToVideo);
      };
    });
    root.querySelectorAll('[data-img-to-comic]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const fn = String(btn.dataset.imgToComic || '').trim();
        if (!fn) return;
        const card = btn.closest('.cs-output-card');
        const jobId = card?.dataset?.outJobid || '';
        const cardWfId = card?.dataset?.outWfid || '';
        const rec = findOutputRecord(jobId, fn);
        sendImageOutputToComic(fn, {
          wfId: cardWfId || (wf.kind !== 'video' ? wf.id : ''),
          positive: rec?.output?.positive || '',
          seed: rec?.output?.seed ?? null,
        });
      };
    });
    root.querySelectorAll('[data-compare-img]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const filename = String(btn.dataset.compareImg || '').trim();
        if (filename) openImageCompareModal(filename);
      };
    });
    root.querySelectorAll('[data-showcase-card]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const filename = String(btn.dataset.showcaseCard || '').trim();
        const jobId = String(btn.dataset.showcaseJob || '').trim();
        if (filename) exportShowcaseCard(filename, jobId);
      };
    });
    root.querySelectorAll('[data-share-chat]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const filename = String(btn.dataset.shareChat || '').trim();
        const jobId = String(btn.dataset.shareJob || '').trim();
        if (filename) shareOutputToChat(filename, jobId);
      };
    });
    root.querySelectorAll('[data-inpaint-img]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const filename = String(btn.dataset.inpaintImg || '').trim();
        if (!filename) return;
        const card = btn.closest('.cs-output-card');
        const jobId = card?.dataset?.outJobid || '';
        const cardWfId = card?.dataset?.outWfid || '';
        const url = card?.dataset?.outUrl || `/api/collab/comfy/outputs/${encodeURIComponent(filename)}`;
        const rec = findOutputRecord(jobId, filename);
        openLocalInpaintModal({
          filename,
          url,
          workflowId: (wf && wf.kind !== 'video' ? wf.id : '') || cardWfId,
          positive: rec?.output?.positive || '',
          negative: rec?.output?.negative || '',
        });
      };
    });
    root.querySelectorAll('[data-enhance-video]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const filename = String(btn.dataset.enhanceVideo || '').trim();
        if (!filename) return;
        const card = btn.closest('.cs-output-card');
        const cardWfId = card?.dataset?.outWfid || '';
        const targetWf = (cardWfId ? (state.bootstrap?.workflows || []).find((w) => w.id === cardWfId) : null) || wf;
        enhanceVideoOutput(filename, targetWf, { interpolate2x: true });
      };
    });
    root.querySelectorAll('[data-refine-seed]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const card = btn.closest('.cs-output-card');
        const jobId = card?.dataset?.outJobid || '';
        const filename = card?.dataset?.outName || '';
        const cardWfId = card?.dataset?.outWfid || '';
        const targetWf = (wf && wf.kind !== 'video' ? wf : null) || (cardWfId ? (state.bootstrap?.workflows || []).find((w) => w.id === cardWfId) : null) || wf;
        // SMART-REFINE（2026-12-19）：改为"看图找问题 → 原图重绘"，不再只是加步数
        openSmartRefineModal({ filename, targetWf, jobId });
      };
    });
    root.querySelectorAll('[data-upscale-img]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const card = btn.closest('.cs-output-card');
        const filename = String(btn.dataset.upscaleImg || card?.dataset?.outName || '').trim();
        const tier = String(btn.dataset.upscaleTier || '4k').trim();
        const cardWfId = card?.dataset?.outWfid || '';
        const targetWf = (wf && wf.kind !== 'video' ? wf : null) || (cardWfId ? (state.bootstrap?.workflows || []).find((w) => w.id === cardWfId) : null) || wf;
        upscaleImageOutput(filename, tier, targetWf);
      };
    });
    root.querySelectorAll('[data-outpaint-img]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const card = btn.closest('.cs-output-card');
        const filename = String(btn.dataset.outpaintImg || card?.dataset?.outName || '').trim();
        const cardWfId = card?.dataset?.outWfid || '';
        const targetWf = (wf && wf.kind !== 'video' ? wf : null) || (cardWfId ? (state.bootstrap?.workflows || []).find((w) => w.id === cardWfId) : null) || wf;
        openOutpaintModal(filename, targetWf);
      };
    });
    root.querySelectorAll('[data-copy-seed]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const s = String(btn.dataset.copySeed || '');
        navigator.clipboard?.writeText(s).catch(() => {});
        showToast(`已复制 Seed ${s}（随机种子号，同种子同参数可复现这张图）`, 'ok');
      };
    });
    // 2026-12-22 成品卡：复制提示词 / 再次生成。成品列表不带提示词，按 jobId 从任务记录取。
    const findOutputMeta = async (jobId, filename) => {
      const local = (state.jobs || state.bootstrap?.jobs || []).find((j) => j.id === jobId);
      if (local?.outputs?.length) return local.outputs.find((x) => x.filename === filename) || local.outputs[0];
      try {
        const res = await comfyApi('/api/collab/comfy/jobs');
        const job = (res?.jobs || []).find((j) => j.id === jobId);
        return job?.outputs?.find((x) => x.filename === filename) || job?.outputs?.[0] || null;
      } catch { return null; }
    };
    root.querySelectorAll('[data-copy-prompt-job]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const meta = await findOutputMeta(btn.dataset.copyPromptJob, btn.dataset.copyPromptFile);
        if (!meta) { showToast('找不到这张图的生成记录', 'error'); return; }
        const text = [`正向: ${meta.positive || ''}`, `负向: ${meta.negative || ''}`, `Seed: ${meta.seed ?? '-'}`, `尺寸: ${meta.width || wf?.params?.width || '-'}×${meta.height || wf?.params?.height || '-'}`].join('\n');
        try { await navigator.clipboard.writeText(text); showToast('已复制完整提示词（正向/负向/Seed/尺寸）', 'ok'); }
        catch { showToast('复制失败：浏览器未授权剪贴板', 'error'); }
      };
    });
    root.querySelectorAll('[data-lock-seed]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!wf) return;
        const targetSeed = Number(btn.dataset.lockSeed);
        if (!Number.isFinite(targetSeed) || targetSeed < 0) return;
        const curSeed = Number(wf.params?.seed);
        const unlocking = Number.isFinite(curSeed) && curSeed === targetSeed;
        const nextSeed = unlocking ? -1 : targetSeed;
        const meta = !unlocking && btn.dataset.lockJob
          ? await findOutputMeta(btn.dataset.lockJob, btn.dataset.lockFile)
          : null;
        try {
          const nextParams = { seed: nextSeed };
          if (!unlocking && meta?.positive) nextParams.positive = String(meta.positive);
          if (!unlocking && meta?.negative) nextParams.negative = String(meta.negative);
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: nextParams }),
          });
          if (res?.workflow) replaceWorkflowInCache(res.workflow);
          const draft = getDirectPromptDraft(res?.workflow || wf);
          if (!unlocking && meta?.positive) draft.pos = String(meta.positive);
          if (!unlocking && meta?.negative) draft.neg = String(meta.negative);
          (draft.quick ||= {}).seed = nextSeed;
          state.directDraftByWfId.set(wf.id, draft);
          renderBody();
          showToast(
            unlocking
              ? '已解锁随机种子（Seed = -1），下次将自由抽卡'
              : `已锁定 Seed ${targetSeed} 并带回提示词：微调 1~2 个词再生成可尽量保持原构图`,
            'ok',
          );
        } catch (err) {
          showToast(err?.message || '切换种子锁定失败', 'error');
        }
      };
    });
    root.querySelectorAll('[data-reuse-job]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const meta = await findOutputMeta(btn.dataset.reuseJob, btn.dataset.reuseFile);
        if (!meta) { showToast('找不到这张图的生成记录', 'error'); return; }
        const draft = getDirectPromptDraft(wf);
        draft.pos = String(meta.positive || '');
        draft.neg = String(meta.negative || '');
        (draft.quick ||= {}).seed = meta.seed ?? -1;
        state.directDraftByWfId.set(wf.id, draft);
        renderBody();
        showToast(`已填回这张图的提示词和 Seed ${meta.seed ?? ''}，正在出图…`, 'ok');
        setTimeout(() => document.getElementById('cs-run-btn')?.click(), 150);
      };
    });

    const syncBatchUi = (nextCount) => {
      state.batchCount = nextCount;
      safeStorageSet('agent-chat-comfy-batch-count', String(nextCount));
      root.querySelectorAll('[data-batch-count]').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.batchCount) === nextCount);
      });
      const customIn = $('#cs-batch-custom', root);
      if (customIn) {
        customIn.classList.toggle('active', !BATCH_PRESETS.includes(nextCount));
      }
      const runSpan = $('#cs-run-btn span', root);
      if (runSpan) runSpan.textContent = getRunButtonLabel(wf);
    };

    $('#cs-open-native-comfy', root)?.addEventListener('click', async (e) => {
      const fallbackUrl = String(state.bootstrap?.config?.comfyUrl || 'http://127.0.0.1:8188').trim();
      const btn = e.currentTarget;
      if (wf) {
        btn.disabled = true;
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/push-native`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          const targetUrl = res.comfyUrl || fallbackUrl;
          const fname = String(res.filename || '');
          const warnHtml = Array.isArray(res.warnings) && res.warnings.length
            ? `<div style="margin:10px 0 0;padding:8px 10px;border-radius:8px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.3);font-size:12px;line-height:1.5;color:#fbbf24;"><b>注意：</b><br>${res.warnings.slice(0, 4).map((w) => esc(w)).join('<br>')}</div>`
            : '';
          showModal('已推送到原生 ComfyUI 工作流列表', `
            <p style="margin:0 0 10px;line-height:1.6;">已将当前工作流（${Number(res.nodeCount || 0)} 个节点）写入原生 ComfyUI 的 <code>userdata/workflows/</code>，<b>不会覆盖你自己的原生工作流</b>：</p>
            <div style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.12);margin-bottom:10px;">
              <code style="flex:1;word-break:break-all;font-size:12.5px;">${esc(fname)}</code>
              <button type="button" class="cs-btn sm" id="cs-copy-pushed-name">复制文件名</button>
            </div>
            <p class="cs-muted" style="margin:0;font-size:12.5px;line-height:1.65;">
              1. 打开原生 ComfyUI 后，浏览器会默认停留在你上次打开的旧标签页。<br>
              2. 请在原生界面左侧栏「工作流 / Workflows」中先点右上角 <b>↻ 刷新</b>（如果原生页面之前就开着），再找到并点击 <b>${esc(fname)}</b>，即可看到当前工作流的可转换节点与连线。<br>
              3. 修改完后在原生界面点一次「运行」，再回到创作台点「↙ 从原生同步」即可安全同步回来。
            </p>
            ${warnHtml}
            <div class="cs-modal-foot" style="justify-content:flex-end;gap:8px;margin-top:14px;">
              <button type="button" class="cs-btn" id="cs-push-close">关闭</button>
              <button type="button" class="cs-btn primary" id="cs-push-open-win">立即打开原生 ComfyUI ↗</button>
            </div>
          `, (modal, close) => {
            $('#cs-push-close', modal).onclick = close;
            $('#cs-copy-pushed-name', modal).onclick = async () => {
              try {
                await navigator.clipboard.writeText(fname);
                showToast('已复制工作流文件名', 'ok', 2000);
              } catch {
                showToast(fname, 'info', 3000);
              }
            };
            $('#cs-push-open-win', modal).onclick = () => {
              window.open(targetUrl, '_blank', 'noopener');
              close();
            };
          });
          return;
        } catch (err) {
          showModal('推送到原生 ComfyUI 失败', `
            <p style="margin:0 0 10px;line-height:1.6;color:#f87171;">未能将当前工作流写入原生 ComfyUI 的工作流列表：</p>
            <div style="padding:8px 10px;border-radius:8px;background:rgba(248,113,113,0.1);border:1px solid rgba(248,113,113,0.28);font-size:12.5px;word-break:break-all;margin-bottom:10px;">${esc(err?.message || '推送失败')}</div>
            <p class="cs-muted" style="margin:0;font-size:12.5px;line-height:1.6;">请确认本机 ComfyUI 处于在线状态（当前地址：<code>${esc(fallbackUrl)}</code>），且客户端已更新到最新版本。</p>
            <div class="cs-modal-foot" style="justify-content:flex-end;gap:8px;margin-top:14px;">
              <button type="button" class="cs-btn" id="cs-push-err-close">关闭</button>
              <button type="button" class="cs-btn primary" id="cs-push-err-open">仍然直接打开原生 ComfyUI ↗</button>
            </div>
          `, (modal, close) => {
            $('#cs-push-err-close', modal).onclick = close;
            $('#cs-push-err-open', modal).onclick = () => {
              window.open(fallbackUrl, '_blank', 'noopener');
              close();
            };
          });
          return;
        } finally {
          btn.disabled = false;
        }
      }
      window.open(fallbackUrl, '_blank', 'noopener');
    });
    $('#cs-pull-native-comfy', root)?.addEventListener('click', () => {
      if (!wf) return;
      showModal('从原生 ComfyUI 同步工作流', `
        <p class="cs-muted" style="margin:0 0 12px;line-height:1.6;">将读取原生 ComfyUI 最近一次点击「运行」后的完整节点图并同步回创作台。<br>为保证你的原工作流绝对安全，推荐优先选择<b>另存为新工作流</b>。</p>
        <div class="cs-modal-foot" style="justify-content:flex-end;gap:8px;">
          <button type="button" class="cs-btn" id="cs-pull-cancel">取消</button>
          <button type="button" class="cs-btn" id="cs-pull-overwrite" title="自动备份当前工作流快照后再覆盖">覆盖当前（自动备份）</button>
          <button type="button" class="cs-btn primary" id="cs-pull-copy">另存为新工作流（推荐）</button>
        </div>
      `, (modal, close) => {
        const doPull = async (asCopy, triggerBtn) => {
          triggerBtn.disabled = true;
          try {
            const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/pull-native`, {
              method: 'POST',
              body: JSON.stringify({ asCopy }),
            });
            close();
            if (res?.workflow) {
              if (asCopy) {
                state.bootstrap.workflows = [res.workflow, ...(state.bootstrap.workflows || []).filter((w) => w.id !== res.workflow.id)];
                selectDomainWorkflow(res.workflow.id, wfDomain(res.workflow));
              } else {
                Object.assign(wf, res.workflow);
              }
            }
            showToast(asCopy ? `已另存为新工作流「${res?.workflow?.name || ''}」` : '已同步到当前工作流（原版已自动快照备份）', 'ok', 3200);
            await loadBootstrap(true);
            renderBody();
          } catch (err) {
            triggerBtn.disabled = false;
            showToast(err.message || '同步失败', 'error', 4200);
          }
        };
        $('#cs-pull-cancel', modal).onclick = close;
        $('#cs-pull-copy', modal).onclick = (ev) => doPull(true, ev.currentTarget);
        $('#cs-pull-overwrite', modal).onclick = (ev) => doPull(false, ev.currentTarget);
      });
    });
    $('#cs-pol-custom-cfg-btn', root)?.addEventListener('click', () => openConfigModal());
    $('#cs-json-copy-btn', root)?.addEventListener('click', async () => {
      const ta = $('#cs-raw-json-editor', root);
      if (!ta) return;
      try {
        await navigator.clipboard.writeText(ta.value);
        showToast('已复制工作流 JSON', 'ok', 1600);
      } catch {
        ta.select();
        showToast('请按 Ctrl+C 复制', 'info', 1800);
      }
    });
    $('#cs-json-save-btn', root)?.addEventListener('click', async (e) => {
      const ta = $('#cs-raw-json-editor', root);
      if (!ta || !wf) return;
      let parsed = null;
      try {
        parsed = JSON.parse(ta.value);
      } catch (err) {
        showToast(`JSON 格式有误：${err.message}`, 'error', 3500);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Array.isArray(parsed.nodes)) {
        showToast('请粘贴 ComfyUI API Format JSON（节点 ID 为键的对象，而非 UI nodes 数组）', 'error', 4000);
        return;
      }
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ rawGraph: parsed }),
        });
        if (res?.workflow) Object.assign(wf, res.workflow);
        showToast('已保存并应用自定义工作流 JSON', 'ok', 2200);
        await loadBootstrap(true);
        renderBody();
      } catch (err) {
        showToast(err.message || '保存工作流 JSON 失败', 'error', 3500);
      } finally {
        btn.disabled = false;
      }
    });

    root.querySelectorAll('[data-quick-size]').forEach((btn) => {
      btn.onclick = async () => {
        const [w, h] = String(btn.dataset.quickSize || '').split('x').map(Number);
        if (!w || !h || !wf) return;
        const prevW = wf.params?.width;
        const prevH = wf.params?.height;
        wf.params = { ...(wf.params || {}), width: w, height: h };
        root.querySelectorAll('[data-quick-size]').forEach((b) => b.classList.toggle('active', b === btn));
        const valEl = $('#cs-quick-size-val', root);
        if (valEl) valEl.textContent = `${w}×${h}`;
        try {
          const updated = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: { width: w, height: h } }),
          });
          if (updated?.workflow) Object.assign(wf, updated.workflow);
          showToast(`已切换尺寸为 ${w}×${h}`, 'ok', 1800);
        } catch (err) {
          wf.params.width = prevW;
          wf.params.height = prevH;
          showToast(err.message || '切换尺寸失败', 'error');
        }
      };
    });
    root.querySelectorAll('[data-batch-count]').forEach((btn) => {
      btn.onclick = () => {
        const nextCount = clampBatch(btn.dataset.batchCount);
        const customIn = $('#cs-batch-custom', root);
        if (customIn) customIn.value = '';
        syncBatchUi(nextCount);
      };
    });
    const batchCustomIn = $('#cs-batch-custom', root);
    if (batchCustomIn) {
      batchCustomIn.addEventListener('input', () => {
        const raw = String(batchCustomIn.value || '').trim();
        if (!raw) return;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1) return;
        syncBatchUi(clampBatch(n));
      });
      batchCustomIn.addEventListener('change', () => {
        const raw = String(batchCustomIn.value || '').trim();
        if (!raw) {
          batchCustomIn.value = BATCH_PRESETS.includes(state.batchCount) ? '' : String(state.batchCount);
          syncBatchUi(state.batchCount);
          return;
        }
        const nextCount = clampBatch(raw);
        batchCustomIn.value = BATCH_PRESETS.includes(nextCount) ? '' : String(nextCount);
        syncBatchUi(nextCount);
      });
    }
    $('#cs-fast-draft-toggle', root)?.addEventListener('click', (e) => {
      state.fastDraft = !state.fastDraft;
      safeStorageSet('agent-chat-comfy-fast-draft', state.fastDraft ? '1' : '0');
      e.currentTarget.classList.toggle('active', state.fastDraft);
      const runSpan = $('#cs-run-btn span', root);
      if (runSpan) runSpan.textContent = getRunButtonLabel(wf);
    });
    $('#cs-stable-bestof-toggle', root)?.addEventListener('click', (e) => {
      state.stableBestOf = !state.stableBestOf;
      safeStorageSet('agent-chat-comfy-stable-bestof', state.stableBestOf ? '1' : '0');
      e.currentTarget.classList.toggle('active', state.stableBestOf);
      const runSpan = $('#cs-run-btn span', root);
      if (runSpan) runSpan.textContent = getRunButtonLabel(wf);
      showToast(
        state.stableBestOf
          ? `已开启稳出优选：点击生成将自动连抽 ${Math.max(2, clampBatch(state.batchCount))} 张并优先展示最佳成品`
          : '已关闭稳出优选，恢复常规生成',
        'info',
      );
    });

    $('#cs-jump-outputs', root)?.addEventListener('click', () => {
      state.rightCollapsed = false;
      state.rightTab = 'outputs';
      try { localStorage.setItem('agent-chat-comfy-right-tab', 'outputs'); } catch {}
      renderBody();
    });

    // Prompt tab 3-mode switcher
    root.querySelectorAll('[data-prompt-mode]').forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.dataset.promptMode;
        if (!['direct', 'local_polish', 'collab_ai'].includes(nextMode) || nextMode === state.promptMode) return;
        state.promptMode = nextMode;
        safeStorageSet('agent-chat-comfy-prompt-mode', nextMode);
        if (nextMode === 'local_polish' && !state.polisherStatus && state.bootstrap?.localExecution) {
          loadPolisherStatus().then(() => renderBody()).catch(() => {});
        }
        renderBody();
      };
    });

    // Mode 1: Direct Prompt Editor
    const directPosTa = $('#cs-direct-pos', root);
    const directNegTa = $('#cs-direct-neg', root);
    const syncDirectChipsActive = (posVal) => {
      const lower = String(posVal || '').toLowerCase();
      const charBar = $('#cs-direct-char-bar', root);
      if (charBar) {
        charBar.innerHTML = renderDirectCharBarInnerHtml(wf, posVal);
        bindDirectTagChips(charBar);
        bindCharActions(charBar);
      }
      root.querySelectorAll('[data-direct-tag]').forEach((chip) => {
        if (chip.classList.contains('is-char-chip')) return;
        const tag = String(chip.dataset.directTag || '').trim().toLowerCase();
        chip.classList.toggle('is-on', Boolean(tag && lower.includes(tag)));
      });
    };
    const bindDirectTagChips = (scopeRoot) => {
      (scopeRoot || root).querySelectorAll('[data-direct-tag]').forEach((chip) => {
        chip.onclick = () => {
          const tok = chip.dataset.directTag || '';
          const d = getDirectPromptDraft(wf);
          const updated = togglePromptToken(directPosTa ? directPosTa.value : d.pos, tok);
          d.pos = updated;
          if (directPosTa) directPosTa.value = updated;
          syncDirectChipsActive(updated);
        };
      });
    };
    root.querySelectorAll('input[data-quick]').forEach(input => {
      input.oninput = () => {
        const d = getDirectPromptDraft(wf);
        (d.quick ||= {})[input.dataset.quick] = input.value;
      };
    });
    const saveDirectPromptToWf = async () => {
      const updates = {};
      root.querySelectorAll('input[data-quick]').forEach(el => {
        const key = el.dataset.quick;
        if (!Object.hasOwn(getDirectPromptDraft(wf).quick || {},key)) return;
        if (!el.checkValidity() || !Number.isSafeInteger(el.valueAsNumber)) {
          el.focus(); el.reportValidity(); throw new Error('请检查尺寸、采样步数和随机种子');
        }
        updates[key] = el.valueAsNumber;
      });
      const draft = getDirectPromptDraft(wf);
      const nextPos = directPosTa ? directPosTa.value : draft.pos;
      const nextNeg = directNegTa ? directNegTa.value : draft.neg;
      draft.pos = nextPos;
      draft.neg = nextNeg;
      const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ params: { ...updates, positive: nextPos, negative: nextNeg } }),
      });
      replaceWorkflowInCache(res.workflow);
      state.directDraftByWfId.set(wf.id, {
        pos: String(res.workflow.params?.positive ?? nextPos),
        neg: String(res.workflow.params?.negative ?? nextNeg),
        rev: Number(res.workflow.revision || 0),
      });
      return res.workflow;
    };
    if (directPosTa) {
      directPosTa.addEventListener('input', () => {
        const d = getDirectPromptDraft(wf);
        d.pos = directPosTa.value;
        syncDirectChipsActive(directPosTa.value);
      });
      directPosTa.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          $('#cs-run-btn', root)?.click();
        }
      });
    }
    if (directNegTa) {
      directNegTa.addEventListener('input', () => {
        const d = getDirectPromptDraft(wf);
        d.neg = directNegTa.value;
      });
    }
    $('#cs-direct-neg-toggle', root)?.addEventListener('click', () => {
      state.directShowNeg = !state.directShowNeg;
      renderBody();
    });
    bindDirectTagChips(root);
    $('#cs-direct-save-btn', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await saveDirectPromptToWf();
        showToast('已保存到当前工作流', 'ok');
        renderBody();
      } catch (err) {
        if (btn.isConnected) btn.disabled = false;
        showToast(err.message, 'error');
      }
    });

    // Mode 2: Local Ephemeral Polisher
    const polTa = $('#cs-pol-idea', root);
    const polAutoChk = $('#cs-pol-autorun', root);
    const polRunBtn = $('#cs-pol-run-btn', root);
    const refreshPolCharBar = () => {
      const bar = $('#cs-pol-char-bar', root);
      if (!bar) return;
      bar.innerHTML = renderPolisherCharBarInnerHtml(wf, polTa ? polTa.value : state.polisherDraft);
      bindPolCharBarClicks(bar);
      bindCharActions(bar);
    };
    const bindPolCharBarClicks = (scopeRoot) => {
      (scopeRoot || root).querySelectorAll('[data-pol-char-insert]').forEach((btn) => {
        btn.onclick = () => {
          const tok = String(btn.dataset.polCharInsert || '').trim();
          if (!tok) return;
          const cur = polTa ? polTa.value : state.polisherDraft;
          const next = togglePromptToken(cur, tok);
          state.polisherDraft = next;
          if (polTa) {
            polTa.value = next;
            polTa.focus();
          }
          refreshPolCharBar();
        };
      });
    };
    bindPolCharBarClicks($('#cs-pol-char-bar', root));
    const aiTaForBar = $('#cs-ai-prompt', root);
    const refreshAiCharBar = () => {
      const bar = $('#cs-ai-char-bar', root);
      if (!bar) return;
      bar.innerHTML = renderPolisherCharBarInnerHtml(wf, aiTaForBar ? aiTaForBar.value : state.aiPromptDraft);
      bindAiCharBarClicks(bar);
      bindCharActions(bar);
    };
    const bindAiCharBarClicks = (scopeRoot) => {
      (scopeRoot || root).querySelectorAll('[data-pol-char-insert]').forEach((btn) => {
        btn.onclick = () => {
          const tok = String(btn.dataset.polCharInsert || '').trim();
          if (!tok) return;
          const cur = aiTaForBar ? aiTaForBar.value : state.aiPromptDraft;
          const next = togglePromptToken(cur, tok);
          state.aiPromptDraft = next;
          if (aiTaForBar) {
            aiTaForBar.value = next;
            aiTaForBar.focus();
          }
          refreshAiCharBar();
        };
      });
    };
    bindAiCharBarClicks($('#cs-ai-char-bar', root));
    if (aiTaForBar) {
      aiTaForBar.addEventListener('input', () => {
        state.aiPromptDraft = aiTaForBar.value;
        refreshAiCharBar();
      });
    }
    $('#cs-ai-reset-room', root)?.addEventListener('click', async () => {
      const bound = wf ? state.boundRoomByWfId.get(wf.id) : null;
      if (!bound?.id) return;
      try {
        await comfyApi(`/api/collab/rooms/${encodeURIComponent(bound.id)}/assistant-reset`, { method: 'POST', body: '{}' });
        resetAiBridge({ wfId: wf.id });
        showToast('已开启新一轮干净对话', 'ok');
        renderBody();
      } catch (err) {
        showToast(err.message || '重置对话失败', 'error');
      }
    });
    if (polTa) {
      polTa.addEventListener('input', () => {
        state.polisherDraft = polTa.value;
        refreshPolCharBar();
      });
      polTa.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          runLocalPromptPolish(wf, polTa.value, { autoRun: state.polisherAutoRun });
        }
      });
    }
    $('#cs-pol-model', root)?.addEventListener('change', (e) => {
      const val = String(e.target.value || '').trim();
      state.polisherModelPath = val;
      safeStorageSet('agent-chat-comfy-polisher-model', val);
      comfyApi('/api/collab/comfy/config', {
        method: 'PUT',
        body: JSON.stringify({ polisherModelPath: val }),
      }).catch(() => {});
    });
    root.querySelectorAll('[data-pol-device]').forEach((btn) => {
      btn.onclick = () => {
        const dev = btn.dataset.polDevice === 'gpu' ? 'gpu' : 'cpu';
        if (dev === state.polisherDevice) return;
        state.polisherDevice = dev;
        safeStorageSet('agent-chat-comfy-polisher-device', dev);
        if (state.bootstrap?.localExecution) {
          comfyApi('/api/collab/comfy/config', {
            method: 'PUT',
            body: JSON.stringify({ polisherDevice: dev }),
          }).catch(() => {});
        }
        renderBody();
      };
    });
    polAutoChk?.addEventListener('change', () => {
      state.polisherAutoRun = Boolean(polAutoChk.checked);
      safeStorageSet('agent-chat-comfy-polisher-autorun', state.polisherAutoRun ? '1' : '0');
      const span = polRunBtn?.querySelector('span');
      if (span && !state.polisherBusy) span.textContent = state.polisherAutoRun ? '润色并出图' : '仅本地润色';
    });
    $('#cs-pol-ow-neg', root)?.addEventListener('change', (e) => {
      state.polisherOverwriteNeg = Boolean(e.currentTarget.checked);
      safeStorageSet('agent-chat-comfy-polisher-ow-neg', state.polisherOverwriteNeg ? '1' : '0');
    });
    $('#cs-pol-use-cur', root)?.addEventListener('change', (e) => {
      state.polisherUseCurrent = Boolean(e.currentTarget.checked);
      safeStorageSet('agent-chat-comfy-polisher-use-cur', state.polisherUseCurrent ? '1' : '0');
      refreshPolCharBar();
    });
    polRunBtn?.addEventListener('click', () => {
      runLocalPromptPolish(wf, polTa ? polTa.value : state.polisherDraft, { autoRun: state.polisherAutoRun });
    });
    $('#cs-pol-clear-mem', root)?.addEventListener('click', () => {
      if (wf?.id) {
        state.polisherHistoryByWfId.delete(wf.id);
        try {
          const obj = {};
          for (const [k, v] of state.polisherHistoryByWfId.entries()) {
            if (Array.isArray(v) && v.length) obj[k] = v.slice(-12);
          }
          safeStorageSet('agent-chat-comfy-polisher-history-v1', JSON.stringify(obj));
        } catch {}
      }
      showToast('已清空当前工作流的本地多轮润色记忆', 'info');
      renderBody();
    });
    $('#cs-pol-goto-direct', root)?.addEventListener('click', () => {
      state.promptMode = 'direct';
      safeStorageSet('agent-chat-comfy-prompt-mode', 'direct');
      renderBody();
    });
    $('#cs-pol-goto-loras', root)?.addEventListener('click', () => {
      state.rightTab = 'loras';
      try { localStorage.setItem('agent-chat-comfy-right-tab', 'loras'); } catch {}
      renderBody();
    });
    root.querySelectorAll('[data-quick-mount-lora]').forEach((btn) => {
      btn.onclick = async () => {
        const name = String(btn.dataset.quickMountLora || '').trim();
        if (!name || !wf?.id) return;
        const meta = (state.lorasCache || []).find((l) => l.name === name);
        const hint = (state.polisherLastResult?.unmountedLoraHints || []).find((h) => h.name === name);
        const next = [...(wf.loras || []).filter((l) => l.name !== name), {
          name,
          strengthModel: meta?.recommendedStrength ?? 0.75,
          strengthClip: meta?.recommendedStrength ?? 0.75,
          enabled: true,
          aliases: meta?.aliases || hint?.aliases || '',
          triggerWords: meta?.triggerWords || meta?.detectedTriggerWords || hint?.triggerWords || '',
        }];
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
            method: 'POST',
            body: JSON.stringify({ loras: next }),
          });
          replaceWorkflowInCache(res.workflow);
          if (Array.isArray(state.polisherLastResult?.unmountedLoraHints)) {
            state.polisherLastResult.unmountedLoraHints = state.polisherLastResult.unmountedLoraHints.filter((h) => h.name !== name);
          }
          showToast(`已挂载 LoRA：${name}`, 'ok');
          renderBody();
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    });
    $('#cs-pol-dl-toggle', root)?.addEventListener('click', () => {
      state.polisherShowDownloads = !state.polisherShowDownloads;
      renderBody();
    });
    root.querySelectorAll('[data-pol-dl]').forEach((btn) => {
      btn.onclick = () => startPolisherDownload(btn.dataset.polDl);
    });
    root.querySelectorAll('[data-pol-del-file]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        btn.disabled = true;
        const ok = await deletePolisherModel({
          presetId: btn.dataset.polDelId || '',
          filename: btn.dataset.polDelFile || '',
          label: btn.dataset.polDelName || '',
        });
        if (!ok && btn.isConnected) btn.disabled = false;
      };
    });

    // Direct Collab AI Prompt Bridge events
    const aiTa = $('#cs-ai-prompt', root);
    const aiAutoChk = $('#cs-ai-autorun', root);
    const aiSendBtn = $('#cs-ai-send-btn', root);
    if (aiTa) {
      aiTa.addEventListener('input', () => { state.aiPromptDraft = aiTa.value; });
      aiTa.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          sendStudioAiPrompt(wf, aiTa.value, { autoRun: state.aiAutoRun });
        }
      });
    }
    const aiEngineSel = $('#cs-ai-engine', root);
    aiEngineSel?.addEventListener('change', () => {
      state.aiEngine = aiEngineSel.value === 'local' ? 'local' : 'room';
      try { localStorage.setItem('agent-chat-comfy-ai-engine', state.aiEngine); } catch {}
    });
    const aiPermSel = $('#cs-ai-perm', root);
    aiPermSel?.addEventListener('change', async () => {
      const v = aiPermSel.value === 'assist' || aiPermSel.value === 'auto' ? aiPermSel.value : 'observe';
      state.aiPerm = v;
      try { localStorage.setItem('agent-chat-comfy-ai-perm', v); } catch {}
      const rid = String(state.boundRoomByWfId?.get(wf?.id)?.id || state.aiBridge?.roomId || '').trim();
      if (rid) {
        try {
          await comfyApi(`/api/collab/rooms/${encodeURIComponent(rid)}/assistant-settings`, { method: 'POST', body: JSON.stringify({ comfyPermission: v }) });
          showToast(v === 'auto' ? '助手已切到「全自动」：会直接改工作流、出图并自己看图迭代（最多 2 轮）' : v === 'assist' ? '助手已切到「助手」：可以修改工作流，每次改动需你确认' : '助手已切到「观察」：只能看图和读取工作流', v === 'auto' ? 'warn' : 'ok', 5000);
        } catch (err) { showToast(`权限保存失败：${err?.message || err}`, 'error'); }
      } else {
        showToast('已记住权限选择，连接协作室后生效', 'info');
      }
    });
    aiAutoChk?.addEventListener('change', () => {
      state.aiAutoRun = Boolean(aiAutoChk.checked);
      try { localStorage.setItem('agent-chat-comfy-ai-autorun', state.aiAutoRun ? '1' : '0'); } catch {}
      if (aiSendBtn) {
        const lbl = aiSendBtn.querySelector('span');
        if (lbl) lbl.textContent = state.aiAutoRun ? '改词并出图' : '让助手改词';
      }
    });
    aiSendBtn?.addEventListener('click', () => {
      sendStudioAiPrompt(wf, aiTa?.value ?? state.aiPromptDraft, { autoRun: state.aiAutoRun });
    });
    $('#cs-ai-stop-btn', root)?.addEventListener('click', () => stopStudioAiPrompt());
    $('#cs-ai-open-room', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await jumpToWorkflowCollabRoom(wf);
      } catch (err) {
        showToast('打开协作室失败：' + err.message, 'error');
      } finally {
        if (btn.isConnected) btn.disabled = false;
      }
    });
    $('#cs-ai-confirm-btn', root)?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      handleStudioAiComfyAction(wf, 'confirm', btn.dataset.actId, { runAfterConfirm: state.aiAutoRun });
    });
    $('#cs-ai-confirm-run-btn', root)?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      handleStudioAiComfyAction(wf, 'confirm', btn.dataset.actId, { runAfterConfirm: true });
    });
    $('#cs-ai-cancel-btn', root)?.addEventListener('click', (e) => {
      handleStudioAiComfyAction(wf, 'cancel', e.currentTarget.dataset.actId);
    });
    $('#cs-ai-undo-btn', root)?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      handleStudioAiComfyAction(wf, 'undo', btn.dataset.actId);
    });

    const computeMatchedVideoSize = (imgW, imgH, curW = 832, curH = 480) => {
      const iw = Number(imgW);
      const ih = Number(imgH);
      if (!Number.isFinite(iw) || !Number.isFinite(ih) || iw <= 0 || ih <= 0) return null;
      const cw = Math.max(320, Number(curW) || 832);
      const ch = Math.max(320, Number(curH) || 480);
      const imgRatio = Math.max(0.45, Math.min(2.2, iw / ih));
      const curRatio = cw / ch;
      if (Math.abs(imgRatio - curRatio) <= 0.22) return null;
      const area = Math.max(300000, Math.min(921600, cw * ch));
      const round16 = (v) => Math.max(320, Math.min(1280, Math.round(v / 16) * 16));
      return {
        width: round16(Math.sqrt(area * imgRatio)),
        height: round16(Math.sqrt(area / imgRatio)),
      };
    };

    const updateVideoFrameParam = async (targetWf, paramKey, nextVal, toastMsg, imgDims = null) => {
      const nextParams = { [paramKey]: nextVal };
      let finalToast = toastMsg;
      if (paramKey === 'inputImage' && nextVal && targetWf?.mode === 'preset' && imgDims?.width && imgDims?.height) {
        const matched = computeMatchedVideoSize(imgDims.width, imgDims.height, targetWf.params?.width, targetWf.params?.height);
        if (matched) {
          nextParams.width = matched.width;
          nextParams.height = matched.height;
          finalToast = `已绑定首帧并自动适配画幅为 ${matched.width}×${matched.height}（防止裁脸）`;
        }
      }
      const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(targetWf.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ params: nextParams }),
      });
      if (res?.workflow) replaceWorkflowInCache(res.workflow);
      if (finalToast) showToast(finalToast, 'ok');
      renderBody();
    };

    const uploadVideoFrameFile = (targetWf, file, paramKey) => {
      if (!file) return;
      const roleLabel = paramKey === 'endImage' ? '尾帧' : '首帧';
      if (file.size > 20 * 1024 * 1024) {
        showToast(`${roleLabel}图片不能超过 20MB`, 'error');
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const up = await comfyApi('/api/collab/comfy/upload-image', {
            method: 'POST',
            body: JSON.stringify({ dataBase64: String(reader.result || ''), filename: file.name }),
          });
          await updateVideoFrameParam(
            targetWf,
            paramKey,
            up.filename,
            `已上传并绑定${roleLabel}图：${up.filename}`,
            up.width && up.height ? { width: up.width, height: up.height } : null,
          );
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
      reader.readAsDataURL(file);
    };

    const openPickVideoFrameModal = (targetWf, paramKey = 'inputImage') => {
      const roleLabel = paramKey === 'endImage' ? '尾帧目标图 (FLF2V)' : '首帧参考图';
      const imgOutputs = (state.bootstrap?.jobs || [])
        .flatMap((j) => (j.outputs || []).slice().reverse().filter((o) => !outputMatchesDomain(o, true)))
        .slice(0, 24);
      showModal(
        `从生图成品选取${roleLabel}`,
        imgOutputs.length
          ? `<div class="cs-i2v-picker-grid">${imgOutputs.map((o) => `<button type="button" class="cs-i2v-pick-card" data-pick-img="${esc(o.filename)}" data-pick-url="${esc(o.url)}"><div class="cs-i2v-pick-thumb"><span class="cs-muted">载入…</span></div><small>${esc(o.filename)}</small></button>`).join('')}</div>`
          : '<div class="cs-empty-box">暂无生图成品，可点击「传图」上传电脑中的图片。</div>',
        (modal, close) => {
          modal.querySelectorAll('.cs-i2v-pick-card[data-pick-url]').forEach(async (card) => {
            const thumb = card.querySelector('.cs-i2v-pick-thumb');
            const blobUrl = await fetchBlobUrl(card.dataset.pickUrl);
            if (blobUrl && thumb && thumb.isConnected) {
              thumb.innerHTML = `<img src="${esc(blobUrl)}" alt="${esc(card.dataset.pickImg)}">`;
            }
            card.onclick = async () => {
              card.disabled = true;
              try {
                const up = await comfyApi('/api/collab/comfy/upload-image', {
                  method: 'POST',
                  body: JSON.stringify({ sourceOutputFilename: card.dataset.pickImg }),
                });
                close();
                await updateVideoFrameParam(
                  targetWf,
                  paramKey,
                  up.filename,
                  `已更新${roleLabel}`,
                  up.width && up.height ? { width: up.width, height: up.height } : null,
                );
              } catch (err) {
                card.disabled = false;
                showToast(err.message, 'error');
              }
            };
          });
        },
        { wide: true },
      );
    };

    $('#cs-i2v-upload-btn', root)?.addEventListener('click', () => $('#cs-i2v-file-in', root)?.click());
    $('#cs-i2v-file-in', root)?.addEventListener('change', (e) => uploadVideoFrameFile(wf, e.target.files?.[0], 'inputImage'));
    $('#cs-i2v-pick-out-btn', root)?.addEventListener('click', () => openPickVideoFrameModal(wf, 'inputImage'));
    $('#cs-i2v-clear-btn', root)?.addEventListener('click', async () => {
      try {
        await updateVideoFrameParam(wf, 'inputImage', '', '已清除首帧');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    $('#cs-flf-show-btn', root)?.addEventListener('click', () => {
      state.showEndFrameRow = true;
      renderBody();
    });
    $('#cs-flf-upload-btn', root)?.addEventListener('click', () => $('#cs-flf-file-in', root)?.click());
    $('#cs-flf-file-in', root)?.addEventListener('change', (e) => uploadVideoFrameFile(wf, e.target.files?.[0], 'endImage'));
    $('#cs-flf-pick-btn', root)?.addEventListener('click', () => openPickVideoFrameModal(wf, 'endImage'));
    $('#cs-flf-clear-btn', root)?.addEventListener('click', async () => {
      try {
        state.showEndFrameRow = false;
        await updateVideoFrameParam(wf, 'endImage', '', '已清除尾帧目标图');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    $('#cs-jump-director', root)?.addEventListener('click', () => {
      state.rightTab = 'director';
      try { localStorage.setItem('agent-chat-comfy-right-tab', 'director'); } catch {}
      renderBody();
    });

    root.querySelectorAll('[data-vid-speed-preset]').forEach((btn) => {
      btn.onclick = async () => {
        const mode = btn.dataset.vidSpeedPreset;
        const patch = mode === 'l2v4'
          ? { lightx2vEnabled: true, steps: 4, cfg: 1.0, easyCacheEnabled: false }
          : (mode === 'l2v6'
            ? { lightx2vEnabled: true, steps: 6, cfg: 1.0, easyCacheEnabled: false }
            : (mode === 'l2v8'
              ? { lightx2vEnabled: true, steps: 8, cfg: 1.0, easyCacheEnabled: false }
              : { lightx2vEnabled: false, steps: 20, cfg: 3.5 }));
        btn.disabled = true;
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: patch }),
          });
          if (res?.workflow) replaceWorkflowInCache(res.workflow);
          showToast(
            patch.lightx2vEnabled
              ? `已开启 LightX2V ${patch.steps} 步加速（已自动关闭 EasyCache 防止残影）`
              : '已切回原版 20 步标准模式',
            'ok',
          );
          renderBody();
        } catch (err) {
          if (btn.isConnected) btn.disabled = false;
          showToast(err.message || '切换加速模式失败', 'error');
        }
      };
    });
    $('#cs-vid-toggle-easycache', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const curL2v = Boolean(wf.params?.lightx2vEnabled);
      const curSteps = Number(wf.params?.steps || (curL2v ? 6 : 20));
      if (curL2v && curSteps <= 6) {
        showToast('4~6 步 LightX2V 步数已极少，叠加 EasyCache 易产生残影噪点；请切到「8步高清」或「原版20步」再开', 'warn');
        return;
      }
      const next = !Boolean(wf.params?.easyCacheEnabled);
      btn.disabled = true;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: { easyCacheEnabled: next, easyCacheThreshold: Number(wf.params?.easyCacheThreshold) || 0.2 } }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(next ? '已开启 ComfyUI 原生 EasyCache 智能跳步（额外提速 1.4~1.8×）' : '已关闭 EasyCache 智能跳步', 'ok');
        renderBody();
      } catch (err) {
        if (btn.isConnected) btn.disabled = false;
        showToast(err.message || '切换失败', 'error');
      }
    });
    $('#cs-vid-toggle-lowcfg', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const next = !Boolean(wf.params?.lowNoiseCfgOne);
      btn.disabled = true;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: { lowNoiseCfgOne: next } }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(next ? '已开启低噪细化 CFG=1（20 步模式额外提速 1.3×）' : '已关闭低噪 CFG=1', 'ok');
        renderBody();
      } catch (err) {
        if (btn.isConnected) btn.disabled = false;
        showToast(err.message || '切换失败', 'error');
      }
    });
    $('#cs-dir-dl-l2v', root)?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      const pid = btn.dataset.l2vPreset || 'wan22-i2v-a14b-gguf';
      const slots = String(btn.dataset.l2vSlots || '').split(',').filter(Boolean);
      startCatalogDownloads(pid, state.bootstrap?.hardware?.vramTier || 'mid_vram', slots);
    });
    $('#cs-dir-dl-svi', root)?.addEventListener('click', () => {
      startCatalogDownloads('enhancer:wan22-svi2-pro', 'default', []);
    });
    $('#cs-vid-toggle-svi', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const next = !Boolean(wf.params?.sviProEnabled);
      btn.disabled = true;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: { sviProEnabled: next } }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(next ? '已开启 🔒 SVI 2.0 Pro 防崩脸长视频引擎（每段锁定第 1 帧原图 + 潜空间无损接力）' : '已关闭 SVI 2.0 Pro 引擎', 'ok');
        renderBody();
      } catch (err) {
        if (btn.isConnected) btn.disabled = false;
        showToast(err.message || '切换 SVI 2.0 Pro 失败', 'error');
      }
    });
    $('#cs-vid-toggle-fast-upscale', root)?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const next = !Boolean(wf.params?.fastUpscaleRender);
      btn.disabled = true;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: { fastUpscaleRender: next } }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(next ? '已开启 🚀 极速渲染 + 完片自动 2× 超分（384×576 提速 ~2.5×，自动拉回 768×1152）' : '已关闭极速渲染+自动超分', 'ok');
        renderBody();
      } catch (err) {
        if (btn.isConnected) btn.disabled = false;
        showToast(err.message || '切换极速超分模式失败', 'error');
      }
    });

    root.querySelectorAll('[data-director-mode]').forEach((btn) => {
      btn.onclick = () => {
        const nextMode = btn.dataset.directorMode;
        if (!['ai', 'bridge', 'relay'].includes(nextMode) || nextMode === state.directorSubMode) return;
        state.directorSubMode = nextMode;
        safeStorageSet('agent-chat-comfy-director-mode', nextMode);
        renderBody();
      };
    });

    const dirStoryTa = $('#cs-director-story', root);
    if (dirStoryTa) {
      dirStoryTa.addEventListener('input', () => { state.directorStoryDraft = dirStoryTa.value; });
    }
    root.querySelectorAll('[data-dir-kfs]').forEach((btn) => {
      btn.onclick = () => {
        state.directorTargetKeyframes = Math.max(2, Math.min(12, Number(btn.dataset.dirKfs) || 6));
        renderBody();
      };
    });
    root.querySelectorAll('[data-dir-shoot-style]').forEach((btn) => {
      btn.onclick = () => {
        const nextStyle = ['single_take', 'multicam_cut', 'bridge'].includes(btn.dataset.dirShootStyle)
          ? btn.dataset.dirShootStyle
          : 'single_take';
        if (nextStyle === state.directorShootStyle) return;
        state.directorShootStyle = nextStyle;
        safeStorageSet('agent-chat-comfy-dir-shoot-style', nextStyle);
        renderBody();
      };
    });
    $('#cs-dir-clear-anchor', root)?.addEventListener('click', () => {
      state.directorAnchorImage = '';
      renderBody();
    });
    $('#cs-dir-pick-anchor', root)?.addEventListener('click', () => {
      const imgOutputs = (state.bootstrap?.jobs || [])
        .flatMap((j) => (j.outputs || []).slice().reverse().filter((o) => !outputMatchesDomain(o, true)))
        .slice(0, 80);
      showModal(
        '选择一张生图成品作为一镜到底起手图',
        imgOutputs.length
          ? `<div class="cs-muted" style="margin-bottom:8px;font-size:12px;">选定后 AI 导演直接从这张高清图起拍，连续尾帧接力（不再重画起手图，脸和服装 100% 一致）：</div><div class="cs-i2v-picker-grid">${imgOutputs.map((o) => `<button type="button" class="cs-i2v-pick-card" data-dir-anchor-img="${esc(o.filename)}" data-dir-anchor-url="${esc(o.url)}"><div class="cs-i2v-pick-thumb"><span class="cs-muted">载入…</span></div><small>${esc(o.filename)}</small></button>`).join('')}</div>`
          : '<div class="cs-empty-box">暂无生图成品；直接让 AI 导演帮你画 1 张起手图即可。</div>',
        (modal, close) => {
          modal.querySelectorAll('[data-dir-anchor-img]').forEach(async (card) => {
            const thumb = card.querySelector('.cs-i2v-pick-thumb');
            const blobUrl = await fetchBlobUrl(card.dataset.dirAnchorUrl);
            if (blobUrl && thumb?.isConnected) thumb.innerHTML = `<img src="${esc(blobUrl)}" alt="">`;
            card.onclick = () => {
              state.directorAnchorImage = String(card.dataset.dirAnchorImg || '').trim();
              showToast(`已选定起手图：${state.directorAnchorImage}`, 'ok');
              close();
              renderBody();
            };
          });
        },
      );
    });
    root.querySelectorAll('[data-dir-automode]').forEach((btn) => {
      btn.onclick = () => {
        state.directorAutoMode = btn.dataset.dirAutomode === 'keyframes_only' ? 'keyframes_only' : 'full_auto';
        renderBody();
      };
    });
    root.querySelectorAll('[data-dir-toggle]').forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.dirToggle === 'anatomyGuard') {
          state.directorAnatomyGuard = !state.directorAnatomyGuard;
          safeStorageSet('agent-chat-comfy-dir-anatomy-guard', state.directorAnatomyGuard ? '1' : '0');
        } else if (btn.dataset.dirToggle === 'autoRefine') {
          state.directorAutoRefine = !state.directorAutoRefine;
          safeStorageSet('agent-chat-comfy-dir-auto-refine', state.directorAutoRefine ? '1' : '0');
        }
        renderBody();
      };
    });
    root.querySelectorAll('[data-dir-engine]').forEach((btn) => {
      btn.onclick = () => {
        const eng = btn.dataset.dirEngine === 'collab' ? 'collab' : 'local';
        if (eng === state.directorEngine) return;
        state.directorEngine = eng;
        safeStorageSet('agent-chat-comfy-director-engine', eng);
        renderBody();
      };
    });
    $('#cs-ldir-model', root)?.addEventListener('change', (e) => {
      const val = String(e.currentTarget.value || '').trim();
      state.localDirectorModelPath = val;
      safeStorageSet('agent-chat-comfy-local-dir-model', val);
      renderBody();
    });
    root.querySelectorAll('[data-ldir-device]').forEach((btn) => {
      btn.onclick = () => {
        const dev = btn.dataset.ldirDevice === 'gpu' ? 'gpu' : 'cpu';
        state.localDirectorDevice = dev;
        safeStorageSet('agent-chat-comfy-local-dir-device', dev);
        renderBody();
      };
    });
    $('#cs-ldir-clear-mem', root)?.addEventListener('click', () => {
      state.localDirectorHistory = [];
      state.localDirectorPlan = null;
      state.localDirectorError = '';
      showToast('已清空本地 AI 导演的多轮分镜记忆', 'info');
      renderBody();
    });

    const launchLocalDirectorPlan = async (planObj) => {
      const dirCfg = planObj?.directorLongVideo || planObj;
      const effStyle = ['single_take', 'multicam_cut', 'bridge'].includes(dirCfg?.shootingStyle)
        ? dirCfg.shootingStyle
        : (state.directorShootStyle || 'single_take');
      const minKfs = effStyle === 'single_take' ? 1 : 2;
      if (!dirCfg || !Array.isArray(dirCfg.keyframes) || dirCfg.keyframes.length < minKfs) {
        showToast(effStyle === 'single_take' ? '缺少起手图方案，无法开拍' : '分镜方案不足 2 镜，无法开拍', 'error');
        return;
      }
      // If user explicitly picked an existing gallery image as anchor in single_take mode, inject it into shot 1
      const finalKeyframes = dirCfg.keyframes.map((k, idx) => (
        effStyle === 'single_take' && idx === 0 && state.directorAnchorImage && !k.imageFilename && !k.image
          ? { ...k, imageFilename: state.directorAnchorImage }
          : k
      ));
      const postRun = async (confirmStart = false) => comfyApi('/api/collab/comfy/director/run', {
        method: 'POST',
        timeoutMs: 95000,
        body: JSON.stringify({
          directorLongVideo: {
            ...dirCfg,
            keyframes: finalKeyframes,
            shootingStyle: effStyle,
            mode: state.directorAutoMode === 'keyframes_only' ? 'keyframes_only' : 'full_auto',
            length: Math.max(9, Number(wf.params?.length || dirCfg.length || 49)),
            videoWorkflowId: wf.id,
            anatomyGuard: state.directorAnatomyGuard !== false,
            autoRefineKeyframes: Boolean(state.directorAutoRefine),
          },
          ...(confirmStart ? { confirmStartComfy: true } : {}),
        }),
      });
      try {
        let res;
        try {
          res = await postRun(false);
        } catch (err) {
          if (err?.data?.needsStartConfirm) {
            const ok = await askConfirmStartComfy(err.message);
            if (!ok) return;
            res = await postRun(true);
          } else {
            throw err;
          }
        }
        if (res?.directorStarted) {
          if (res.directorRun && state.bootstrap) {
            const prev = Array.isArray(state.bootstrap.directorRuns) ? state.bootstrap.directorRuns : [];
            state.bootstrap.directorRuns = [res.directorRun, ...prev.filter((r) => r.id !== res.directorRun.id)].slice(0, 5);
          }
          const isKfOnly = state.directorAutoMode === 'keyframes_only';
          showToast(
            isKfOnly
              ? (effStyle === 'single_take'
                ? '已开始绘制 1 张起手定妆图，出图后可检查/修关节再一键接力开拍！'
                : `已开始绘制 ${res.keyframeCount || finalKeyframes.length} 张分镜图（锁定同服装与同 Seed），出图会实时显示在下方！`)
              : (effStyle === 'single_take'
                ? `AI 导演已启动「一镜到底尾帧接力」（${(dirCfg.transitions || []).length || state.directorTargetKeyframes} 段连续动作）`
                : (effStyle === 'multicam_cut'
                  ? `AI 导演已启动「多机位硬切剪辑」（${res.keyframeCount || finalKeyframes.length} 镜独立动态拼接）`
                  : `AI 导演已开拍！正在按顺序生成 ${res.keyframeCount || finalKeyframes.length} 张关键帧并自动桥接长视频`)),
            'ok',
          );
          await syncStudioBootstrapQuiet();
          syncDirectorRunPolling();
          const runningJob = pickActiveLiveJob(state.bootstrap?.jobs || []);
          if (runningJob) {
            state.activeJob = runningJob;
            subscribeJobEvents(runningJob.id);
          }
          renderBody();
        }
      } catch (err) {
        if (err?.message !== '已取消启动') showToast(err.message || '启动长视频失败', 'error');
      }
    };

    const runLocalDirector = async ({ autoLaunch = false } = {}) => {
      const story = String(dirStoryTa?.value ?? state.directorStoryDraft ?? '').trim();
      if (!story) {
        showToast('请先输入想要拍摄的剧情描述', 'error');
        return;
      }
      if (state.localDirectorBusy) return;
      state.directorStoryDraft = story;
      state.localDirectorBusy = true;
      state.localDirectorError = '';
      renderBody();
      try {
        const chosenModel = $('#cs-ldir-model', root)?.value || state.localDirectorModelPath || undefined;
        const kfCount = Math.max(2, Math.min(12, Number(state.directorTargetKeyframes) || 6));
        const segLen = Math.max(9, Number(wf.params?.length || 49));
        const shootStyle = ['single_take', 'multicam_cut', 'bridge'].includes(state.directorShootStyle)
          ? state.directorShootStyle
          : 'single_take';
        const res = await comfyApi('/api/collab/comfy/polisher/director', {
          method: 'POST',
          timeoutMs: 400000,
          body: JSON.stringify({
            storyText: story,
            keyframeCount: kfCount,
            length: segLen,
            mode: state.directorAutoMode === 'keyframes_only' ? 'keyframes_only' : 'full_auto',
            shootingStyle: shootStyle,
            ...(shootStyle === 'single_take' && state.directorAnchorImage ? { anchorImageFilename: state.directorAnchorImage } : {}),
            videoWorkflowId: wf.id,
            device: state.localDirectorDevice || 'cpu',
            modelPath: chosenModel,
            history: (state.localDirectorHistory || []).slice(-4),
          }),
        });
        state.localDirectorPlan = res;
        state.localDirectorHistory = [
          ...(state.localDirectorHistory || []),
          { user: story, summary: res.summary || '', directorLongVideo: res.directorLongVideo },
        ].slice(-4);
        state.localDirectorBusy = false;
        showToast(`本地分镜完成 (${((res.elapsedMs || 0) / 1000).toFixed(1)}s)，已秒关进程释放显存`, 'ok');
        renderBody();
        if (autoLaunch) {
          await launchLocalDirectorPlan(res);
        }
      } catch (err) {
        state.localDirectorBusy = false;
        state.localDirectorError = err?.message || '本地 AI 拆镜失败';
        renderBody();
      }
    };

    $('#cs-ldir-plan-btn', root)?.addEventListener('click', () => runLocalDirector({ autoLaunch: false }));
    $('#cs-ldir-run-btn', root)?.addEventListener('click', () => runLocalDirector({ autoLaunch: true }));
    $('#cs-ldir-launch-plan-btn', root)?.addEventListener('click', () => {
      if (state.localDirectorPlan) launchLocalDirectorPlan(state.localDirectorPlan);
    });

    // Hydrate live director keyframe preview wall thumbnails & bind reroll / shoot / bridge actions
    syncDirectorRunPolling();
    root.querySelectorAll('.cs-ldir-shot-card[data-shot-url]').forEach(async (card) => {
      const url = card.dataset.shotUrl;
      const fname = card.dataset.shotName || '';
      if (!url || !fname) return;
      const media = card.querySelector('.cs-ldir-shot-media');
      const blobUrl = await fetchBlobUrl(url);
      if (!blobUrl || !media || !media.isConnected) return;
      media.innerHTML = `<img src="${esc(blobUrl)}" alt="镜 ${esc(card.dataset.shotIdx)}"><span class="cs-zoom-hint">${csIcon('maximize', 10)}</span>`;
      media.onclick = () => {
        openOutputLightbox(blobUrl, {
          filename: fname,
          kind: 'image',
          subtitle: `AI 导演 · 镜 ${card.dataset.shotIdx}`,
          seed: card.dataset.shotSeed ? Number(card.dataset.shotSeed) : null,
          positive: card.dataset.shotPrompt || '',
        });
      };
    });
    root.querySelectorAll('[data-ldir-inpaint-run]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const runId = btn.dataset.ldirInpaintRun;
        const shotIdx = Number(btn.dataset.ldirInpaintShot);
        const run = (state.bootstrap?.directorRuns || []).find((r) => r.id === runId);
        const shot = run?.shots?.find((s) => s.index === shotIdx);
        if (!run || !shot || !shot.filename) return;
        openLocalInpaintModal({
          filename: shot.filename,
          url: shot.url || `/api/collab/comfy/outputs/${encodeURIComponent(shot.filename)}`,
          workflowId: run.imageWorkflowId || '',
          positive: shot.prompt || '',
          negative: shot.negative || '',
          directorRunId: run.id,
          shotIndex: shot.index,
          subtitle: `AI 导演 · 镜 ${shot.index}（修完自动原地替换该分镜）`,
        });
      };
    });
    root.querySelectorAll('[data-ldir-reroll-run]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const runId = btn.dataset.ldirRerollRun;
        const shotIdx = Number(btn.dataset.ldirRerollShot);
        if (!runId || !shotIdx) return;
        btn.disabled = true;
        try {
          const res = await comfyApi('/api/collab/comfy/director/reroll-shot', {
            method: 'POST',
            body: JSON.stringify({ directorRunId: runId, shotIndex: shotIdx }),
          });
          if (res?.directorRun && state.bootstrap) {
            state.bootstrap.directorRuns = (state.bootstrap.directorRuns || []).map((r) => (r.id === res.directorRun.id ? res.directorRun : r));
          }
          showToast(`已重画镜 ${shotIdx}（保持锁定服装与场景锚点，换新随机种子）`, 'ok');
          syncDirectorRunPolling();
          renderBody();
        } catch (err) {
          if (btn.isConnected) btn.disabled = false;
          showToast(err.message || '重画失败', 'error');
        }
      };
    });
    $('#cs-ldir-load-bridge', root)?.addEventListener('click', (e) => {
      const runId = e.currentTarget.dataset.runId;
      const run = (state.bootstrap?.directorRuns || []).find((r) => r.id === runId);
      if (!run) return;
      const done = (run.shots || []).filter((s) => s.status === 'completed' && s.filename);
      if (done.length < 2) { showToast('至少需要 2 张已画完的分镜图', 'warn'); return; }
      state.directorKeyframes = done.map((s) => ({ image: s.filename, url: s.url, hardCut: Boolean(s.hardCut) }));
      state.directorTransitions = done.slice(0, -1).map((_, idx) => String(run.transitions?.[idx]?.prompt || ''));
      state.directorSubMode = 'bridge';
      safeStorageSet('agent-chat-comfy-director-mode', 'bridge');
      showToast(`已把 ${done.length} 张分镜图载入「分镜桥接」，可自由调顺序/硬切后开拍`, 'ok');
      renderBody();
    });
    $('#cs-ldir-shoot-ready', root)?.addEventListener('click', (e) => {
      const runId = e.currentTarget.dataset.runId;
      const run = (state.bootstrap?.directorRuns || []).find((r) => r.id === runId);
      if (!run) return;
      const done = (run.shots || []).filter((s) => s.status === 'completed' && s.filename);
      const runStyle = run.shootingStyle || (done.length === 1 ? 'single_take' : 'bridge');
      if (runStyle === 'single_take' ? done.length < 1 : done.length < 2) {
        showToast(runStyle === 'single_take' ? '请等待起手图生成完成' : '至少需要 2 张已画完的分镜图', 'warn');
        return;
      }
      const trList = Array.isArray(run.transitions) && run.transitions.length
        ? run.transitions.map((t, idx) => ({
            prompt: String(typeof t === 'string' ? t : (t?.prompt || '')),
            hardCut: runStyle === 'multicam_cut' ? true : Boolean(t?.hardCut || done[idx]?.hardCut),
          }))
        : done.slice(0, runStyle === 'multicam_cut' ? done.length : Math.max(1, done.length - 1)).map((_, idx) => ({
            prompt: '',
            hardCut: runStyle === 'multicam_cut' ? true : Boolean(done[idx]?.hardCut),
          }));
      const shootPlan = {
        mode: 'full_auto',
        shootingStyle: runStyle,
        length: Math.max(9, Number(wf.params?.length || run.length || 49)),
        summary: run.summary || '',
        outfitAnchor: run.outfitAnchor || '',
        sceneAnchor: run.sceneAnchor || '',
        keyframes: (runStyle === 'single_take' ? done.slice(0, 1) : done).map((s) => ({
          imageFilename: s.filename,
          prompt: s.prompt,
          hardCut: runStyle === 'multicam_cut' ? true : Boolean(s.hardCut),
        })),
        transitions: trList,
      };
      // Force full_auto for this explicit confirm-to-shoot click
      const prevMode = state.directorAutoMode;
      state.directorAutoMode = 'full_auto';
      launchLocalDirectorPlan(shootPlan).finally(() => { state.directorAutoMode = prevMode; });
    });
    $('#cs-director-send-btn', root)?.addEventListener('click', () => {
      const story = String(dirStoryTa?.value ?? state.directorStoryDraft ?? '').trim();
      if (!story) {
        showToast('请先输入一段想要拍摄的剧情描述', 'error');
        return;
      }
      const kfCount = Math.max(2, Math.min(12, Number(state.directorTargetKeyframes) || 5));
      const segLen = Math.max(9, Number(wf.params?.length || 49));
      const dirMode = state.directorAutoMode === 'keyframes_only' ? 'keyframes_only' : 'full_auto';
      const directorBrief = [
        `请作为长视频分镜导演，为下面的连续剧情拆镜并在回复末尾直接输出一个标准 \`\`\`comfy-action\`\`\` JSON 代码块（必须包含 "directorLongVideo" 字段，不要只给纯文字方案）：`,
        `- 剧情需求：${story}`,
        `- 分镜关键帧数量：${kfCount} 张（对应 ${kfCount - 1} 段首尾帧桥接，单段 ${segLen} 帧）`,
        `- 执行模式：mode="${dirMode}"${dirMode === 'full_auto' ? '（确认后由宿主先用绑定的生图工作流自动生成全部关键帧，再立刻排队用视频工作流首尾帧桥接拼成完整长片）' : '（确认后先生成全部分镜关键帧让我审片，暂不开拍视频）'}`,
        `- 电影连戏铁律（必须严格遵守）：1) 所有关键帧必须明确写死同一套完整服装（上衣/裙装+丝袜+发型配饰，绝不留空让画图模型换装）；2) 所有关键帧锁定同一房间家具与光影方向；3) 相邻两镜必须保持同一体位基座与空间朝向，只做渐进式动作/表情演进（严禁跨镜空间瞬移或姿势重置）；4) 如涉及角色卡 LoRA 请带上对应触发词，transitions[] 写清镜 i→镜 i+1 的连贯物理动作（仅明确切机位时设 hardCut: true）；严禁把生图 LoRA 挂到视频工作流上。`,
      ].join('\n');
      sendStudioAiPrompt(wf, directorBrief, { autoRun: false, rawInstruction: true });
    });

    // Hydrate keyframe thumbnails in [导演长片 -> 分镜桥接]
    root.querySelectorAll('.cs-kf-thumb[data-kf-url]').forEach(async (thumbEl) => {
      const u = thumbEl.dataset.kfUrl;
      if (!u) return;
      const blobUrl = await fetchBlobUrl(u);
      if (blobUrl && thumbEl.isConnected) {
        thumbEl.innerHTML = `<img src="${esc(blobUrl)}" alt="关键帧">`;
      }
    });

    $('#cs-kf-pick-out-btn', root)?.addEventListener('click', () => {
      const imgOutputs = (state.bootstrap?.jobs || [])
        .flatMap((j) => (j.outputs || []).slice().reverse().filter((o) => !outputMatchesDomain(o, true)))
        .slice(0, 36);
      showModal(
        '从生图成品添加关键帧（可连续点选多张）',
        imgOutputs.length
          ? `<div class="cs-muted" style="margin-bottom:8px;font-size:12px;">点击图片即可按顺序加入关键帧序列（当前已选 <b id="cs-kf-modal-cnt">${state.directorKeyframes.length}</b> 张，最多 12 张）：</div><div class="cs-i2v-picker-grid">${imgOutputs.map((o) => `<button type="button" class="cs-i2v-pick-card" data-kf-add-img="${esc(o.filename)}" data-kf-add-url="${esc(o.url)}"><div class="cs-i2v-pick-thumb"><span class="cs-muted">载入…</span></div><small>${esc(o.filename)}</small></button>`).join('')}</div>`
          : '<div class="cs-empty-box">暂无生图成品，请先在生图台生成几张角色分镜图，或点击「+ 上传本地图」。</div>',
        (modal, close) => {
          modal.querySelectorAll('.cs-i2v-pick-card[data-kf-add-url]').forEach(async (card) => {
            const thumb = card.querySelector('.cs-i2v-pick-thumb');
            const blobUrl = await fetchBlobUrl(card.dataset.kfAddUrl);
            if (blobUrl && thumb && thumb.isConnected) {
              thumb.innerHTML = `<img src="${esc(blobUrl)}" alt="${esc(card.dataset.kfAddImg)}">`;
            }
            card.onclick = () => {
              if (state.directorKeyframes.length >= 12) {
                showToast('最多支持 12 张关键帧序列', 'error');
                return;
              }
              state.directorKeyframes.push({
                image: card.dataset.kfAddImg,
                url: card.dataset.kfAddUrl,
                transitionPrompt: '',
                hardCut: false,
              });
              const cntEl = modal.querySelector('#cs-kf-modal-cnt');
              if (cntEl) cntEl.textContent = String(state.directorKeyframes.length);
              card.style.borderColor = '#a888f2';
              showToast(`已加入第 ${state.directorKeyframes.length} 镜`, 'ok');
              renderBody();
            };
          });
        },
        { wide: true },
      );
    });

    $('#cs-kf-upload-btn', root)?.addEventListener('click', () => $('#cs-kf-file-in', root)?.click());
    $('#cs-kf-file-in', root)?.addEventListener('change', async (e) => {
      const files = [...(e.target.files || [])];
      if (!files.length) return;
      for (const file of files) {
        if (state.directorKeyframes.length >= 12) break;
        if (file.size > 20 * 1024 * 1024) {
          showToast(`${file.name} 超过 20MB，已跳过`, 'error');
          continue;
        }
        try {
          const dataUrl = await new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result || ''));
            r.onerror = () => reject(new Error('读取本地图片失败'));
            r.readAsDataURL(file);
          });
          const up = await comfyApi('/api/collab/comfy/upload-image', {
            method: 'POST',
            body: JSON.stringify({ dataBase64: dataUrl, filename: file.name }),
          });
          state.directorKeyframes.push({
            image: up.filename,
            url: '',
            transitionPrompt: '',
            hardCut: false,
          });
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
      renderBody();
    });

    $('#cs-kf-clear-btn', root)?.addEventListener('click', () => {
      state.directorKeyframes = [];
      renderBody();
    });
    root.querySelectorAll('[data-kf-move]').forEach((btn) => {
      btn.onclick = () => {
        const [idxStr, deltaStr] = String(btn.dataset.kfMove || '').split(':');
        const idx = Number(idxStr);
        const target = idx + Number(deltaStr);
        if (target < 0 || target >= state.directorKeyframes.length) return;
        const arr = state.directorKeyframes.slice();
        const tmp = arr[idx];
        arr[idx] = arr[target];
        arr[target] = tmp;
        state.directorKeyframes = arr;
        renderBody();
      };
    });
    root.querySelectorAll('[data-kf-del]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.dataset.kfDel);
        state.directorKeyframes = state.directorKeyframes.filter((_, i) => i !== idx);
        renderBody();
      };
    });
    root.querySelectorAll('.cs-kf-prompt-in[data-kf-prompt-idx]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.kfPromptIdx);
        if (state.directorKeyframes[idx]) state.directorKeyframes[idx].transitionPrompt = inp.value;
      });
    });
    root.querySelectorAll('.cs-kf-hardcut-in[data-kf-cut-idx]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.kfCutIdx);
        if (state.directorKeyframes[idx]) state.directorKeyframes[idx].hardCut = Boolean(chk.checked);
      });
    });
    $('#cs-kf-run-bridge-btn', root)?.addEventListener('click', async () => {
      const kfs = state.directorKeyframes;
      if (kfs.length < 2) {
        showToast('至少需要 2 张关键帧才能执行桥接', 'error');
        return;
      }
      const btn = $('#cs-kf-run-bridge-btn', root);
      if (btn) btn.disabled = true;
      await executeWorkflowRunWithAutoStart(wf, {
        batchCount: 1,
        fastDraft: false,
        overrides: {
          videoKeyframes: kfs.map((k) => ({ image: k.image, hardCut: Boolean(k.hardCut) })),
          videoSegmentPrompts: kfs.slice(0, -1).map((k) => String(k.transitionPrompt || '').trim()),
        },
        onQueued: (res) => {
          state.activeJob = res.job;
          if (state.bootstrap) state.bootstrap.jobs = [res.job, ...(state.bootstrap.jobs || [])];
          subscribeJobEvents(res.job.id);
          showToast(`已启动 ${kfs.length} 镜关键帧首尾桥接长视频任务`, 'ok');
          renderBody();
        },
        onError: (err) => {
          if (btn && btn.isConnected) btn.disabled = false;
          if (err?.message !== '已取消启动') showToast(err.message, 'error');
        },
      });
    });

    $('#cs-l2v-dl-btn', root)?.addEventListener('click', () => {
      const btn = $('#cs-l2v-dl-btn', root);
      const presetId = String(btn?.dataset.l2vPreset || wf.presetId || 'wan22-i2v-a14b-gguf');
      const slots = String(btn?.dataset.l2vSlots || 'loraLightx2vHigh,loraLightx2vLow').split(',').map((s) => s.trim()).filter(Boolean);
      const tier = wf.vramTier || state.bootstrap?.hardware?.vramTier || 'mid_vram';
      if (slots.length) startCatalogDownloads(presetId, tier, slots);
    });

    $('#cs-l2v-toggle-btn', root)?.addEventListener('click', async () => {
      const btn = $('#cs-l2v-toggle-btn', root);
      if (btn) btn.disabled = true;
      try {
        const nextEnabled = !Boolean(wf.params?.lightx2vEnabled);
        const patchParams = nextEnabled
          ? {
            lightx2vEnabled: true,
            lightx2vPrevSteps: Number(wf.params?.steps) > 8 ? Number(wf.params.steps) : (Number(wf.params?.lightx2vPrevSteps) || 20),
            lightx2vPrevCfg: Number(wf.params?.cfg) > 1.5 ? Number(wf.params.cfg) : (Number(wf.params?.lightx2vPrevCfg) || 3.5),
            steps: 6,
            cfg: 1.0,
          }
          : {
            lightx2vEnabled: false,
            steps: Number(wf.params?.lightx2vPrevSteps) || 20,
            cfg: Number(wf.params?.lightx2vPrevCfg) || 3.5,
          };
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ params: patchParams }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        showToast(nextEnabled ? '已开启 LightX2V 极速加速（6 步 · CFG 1.0）' : '已关闭 LightX2V 极速加速并恢复标准步数', 'ok');
        renderBody();
      } catch (err) {
        if (btn) btn.disabled = false;
        showToast(err.message, 'error');
      }
    });

    root.querySelectorAll('.cs-seg-chip[data-vid-len]').forEach((btn) => {
      btn.onclick = async () => {
        const flen = Math.max(9, Math.min(161, Math.round(Number(btn.dataset.vidLen) || 49)));
        btn.disabled = true;
        try {
          await updateVideoFrameParam(wf, 'length', flen, `已切换单段帧数为 ${flen} 帧`);
        } catch (err) {
          btn.disabled = false;
          showToast(err.message, 'error');
        }
      };
    });

    root.querySelectorAll('.cs-seg-chip[data-vid-segments]').forEach((btn) => {
      btn.onclick = async () => {
        const segs = Math.max(1, Math.min(20, Math.round(Number(btn.dataset.vidSegments) || 1)));
        btn.disabled = true;
        try {
          await updateVideoFrameParam(
            wf,
            'videoSegments',
            segs,
            segs > 1 ? `已切换 ${segs} 段尾帧接力长视频模式` : '已切回单镜标准视频模式',
          );
        } catch (err) {
          btn.disabled = false;
          showToast(err.message, 'error');
        }
      };
    });

    const segCustomIn = $('#cs-seg-custom-in', root);
    if (segCustomIn) {
      const applyCustomSegs = async () => {
        const segs = Math.max(1, Math.min(20, Math.round(Number(segCustomIn.value) || 1)));
        segCustomIn.value = String(segs);
        if (segs === Math.max(1, Math.min(20, Math.round(Number(wf.params?.videoSegments) || 1)))) return;
        try {
          await updateVideoFrameParam(
            wf,
            'videoSegments',
            segs,
            segs > 1 ? `已切换 ${segs} 段尾帧接力长视频模式` : '已切回单镜标准视频模式',
          );
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
      segCustomIn.addEventListener('change', applyCustomSegs);
    }

    const collectSegmentPromptsFromDom = () => {
      const inputs = [...root.querySelectorAll('.cs-seg-prompt-in[data-seg-idx]')];
      if (!inputs.length) return Array.isArray(wf.params?.videoSegmentPrompts) ? wf.params.videoSegmentPrompts : [];
      const arr = [];
      for (const el of inputs) {
        const idx = Math.max(0, Math.min(19, Number(el.dataset.segIdx) || 0));
        arr[idx] = String(el.value || '');
      }
      return arr;
    };

    root.querySelectorAll('.cs-seg-prompt-in[data-seg-idx]').forEach((inp) => {
      inp.addEventListener('change', async () => {
        try {
          const arr = collectSegmentPromptsFromDom();
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: { videoSegmentPrompts: arr } }),
          });
          if (res?.workflow) replaceWorkflowInCache(res.workflow);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Direct entry and the advanced panel edit the same draft.
    for (const [id,key] of Object.entries({pos:'positive', neg:'negative', w:'width', h:'height', steps:'steps', seed:'seed'})) {
      const field = $('#cs-p-' + id,root);
      field?.addEventListener('input', () => {
        const draft = getDirectPromptDraft(wf);
        if (id === 'pos' || id === 'neg') draft[id] = field.value;
        else (draft.quick ||= {})[key] = field.value;
      });
    }
    // 2026-12-22 快速画幅（与手机版一致）：点一下同时设宽高并同步到草稿
    root.querySelectorAll('#cs-aspect-presets [data-size]').forEach((chip) => {
      chip.onclick = (e) => {
        e.preventDefault();
        const [w, h] = String(chip.dataset.size || '').split('x').map(Number);
        if (!w || !h) return;
        const wEl = $('#cs-p-w', root); const hEl = $('#cs-p-h', root);
        if (wEl) { wEl.value = String(w); wEl.dispatchEvent(new Event('input', { bubbles: true })); }
        if (hEl) { hEl.value = String(h); hEl.dispatchEvent(new Event('input', { bubbles: true })); }
        root.querySelectorAll('#cs-aspect-presets [data-size]').forEach((x) => x.classList.toggle('active', x === chip));
      };
    });
    const upSelect = $('#cs-p-upscale', root);
    const upSize = $('#cs-p-upscale-size', root);
    const syncUpscaleSize = () => {
      if (!upSize || !upSelect) return;
      const tier = $('#cs-upscale-tier .cs-seg-chip.active', root)?.dataset.tier;
      const tiled = !!tier && !['sdxl','sd15','flux'].includes(wf.loaderFamily);
      upSize.hidden = !upSelect.value || tiled;
      upSelect.options[0].textContent = tiled ? '按画质档位自动选择' : '关闭';
      const help = $('#cs-upscale-help', root);
      if (help) help.textContent = tiled ? '由画质档位决定成品尺寸，所选引擎只放大一次。' : '在保存前放大。无需勾选 HiRes，同时开启会叠加放大，增加显存占用。';
    };
    syncUpscaleSize();
    upSelect?.addEventListener('change', syncUpscaleSize);
    $('#cs-upscale-store', root)?.addEventListener('click', () => {
      state.catalogEnhancerExpanded = true;
      $('#cs-tab-catalog')?.click();
      $('.cs-cat-enh-shelf')?.scrollIntoView({block:'start'});
    });
    const collectParams = () => ({
      ...(upSelect ? (wf.kind === 'video' ? {videoUpscaler:upSelect.value}
        : {imageUpscaler:upSelect.value, imageUpscalerHalf:upSize?.value==='half'}) : {}),
      positive: $('#cs-p-pos', root)?.value ?? '',
      negative: $('#cs-p-neg', root)?.value ?? '',
      ...(wf.mode === 'preset' ? {
        width: Number($('#cs-p-w', root)?.value || 1024),
        height: Number($('#cs-p-h', root)?.value || 1536),
        ...(wf.kind === 'video' ? {
          length: Number($('#cs-p-length', root)?.value || wf.params?.length || 49),
          fps: Number($('#cs-p-fps', root)?.value || wf.params?.fps || 16),
          inputImage: String(wf.params?.inputImage || ''),
          endImage: String(wf.params?.endImage || ''),
          videoSegments: Math.max(1, Math.min(20, Math.round(Number(wf.params?.videoSegments || 1)))),
          videoSegmentPrompts: collectSegmentPromptsFromDom(),
          easyCacheEnabled: Boolean(wf.params?.easyCacheEnabled),
          ...(wf.loaderFamily === 'wan22_moe_video' ? {
            lightx2vEnabled: Boolean(wf.params?.lightx2vEnabled),
            lowNoiseCfgOne: Boolean(wf.params?.lowNoiseCfgOne),
          } : {}),
        } : {}),
        steps: Number($('#cs-p-steps', root)?.value || 12),
        cfg: Number($('#cs-p-cfg', root)?.value || 4.5),
        seed: Number($('#cs-p-seed', root)?.value ?? -1),
        tiledVae: Boolean($('#cs-p-tiled', root)?.checked),
        clipDevice: $('#cs-p-cpuc', root)?.checked ? 'cpu' : 'default',
        hiresEnabled: Boolean($('#cs-p-hires', root)?.checked),
        thirdPassEnabled: Boolean($('#cs-p-thirdpass', root)?.checked),
        easyCacheEnabled: Boolean($('#cs-p-easycache', root)?.checked),
        upscaleTier: String($('#cs-upscale-tier .cs-seg-chip.active', root)?.dataset?.tier || ''),
      } : {}),
    });

    const saveParams = async () => {
      const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ params: collectParams() }),
      });
      replaceWorkflowInCache(res.workflow);
      state.directDraftByWfId.delete(wf.id);
      return res.workflow;
    };

    root.querySelectorAll('#cs-upscale-tier [data-tier]').forEach((chip) => {
      chip.onclick = async (e) => {
        e.preventDefault();
        root.querySelectorAll('#cs-upscale-tier [data-tier]').forEach((x) => x.classList.toggle('active', x === chip));
        const tier = String(chip.dataset.tier || '');
        syncUpscaleSize();
        try {
          await saveParams();
          showToast(tier ? `已切换为 ${tier.toUpperCase()} 超分重绘` : '已切回标准画质（三段精绘）', 'ok');
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    });

    $('#cs-save-params-btn', root)?.addEventListener('click', async () => {
      try {
        await saveParams();
        showToast('参数已保存并重新校验', 'ok');
        renderBody();
      } catch (err) { showToast(err.message, 'error'); }
    });

    $('#cs-raw-node-filter', root)?.addEventListener('input', (ev) => {
      const q = String(ev.target.value || '').trim().toLowerCase();
      root.querySelectorAll('.cs-raw-node-row').forEach((row) => {
        const hay = String(row.dataset.rawHay || '');
        row.style.display = (!q || hay.includes(q)) ? 'flex' : 'none';
      });
    });

    $('#cs-raw-nodes-apply', root)?.addEventListener('click', async () => {
      const patchByNode = new Map();
      root.querySelectorAll('[data-raw-nid][data-raw-key]').forEach((el) => {
        const nid = String(el.dataset.rawNid || '').trim();
        const key = String(el.dataset.rawKey || '').trim();
        const type = el.dataset.rawType;
        if (!nid || !key) return;
        let orig;
        try { orig = JSON.parse(el.dataset.rawOrig || 'null'); } catch { orig = el.dataset.rawOrig; }
        let nextVal;
        if (type === 'boolean') nextVal = Boolean(el.checked);
        else if (type === 'number') {
          const n = Number(el.value);
          if (!Number.isFinite(n)) return;
          nextVal = n;
        } else {
          nextVal = String(el.value ?? '');
        }
        if (nextVal === orig) return;
        if (!patchByNode.has(nid)) patchByNode.set(nid, {});
        patchByNode.get(nid)[key] = nextVal;
      });
      if (!patchByNode.size) {
        showToast('未改动任何节点参数', 'warn');
        return;
      }
      const nodePatches = [...patchByNode.entries()].map(([nodeId, inputs]) => ({ nodeId, inputs }));
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ nodePatches }),
        });
        if (res?.workflow) replaceWorkflowInCache(res.workflow);
        renderBody();
        if (res?.validation?.requiresUserTrust) {
          showToast('节点参数已保存；因修改了外部自定义节点，请点「确认信任」后再运行', 'warn');
        } else {
          showToast('外部节点参数已保存', 'ok');
        }
      } catch (err) {
        showToast(err.message || '保存节点参数失败', 'error');
      }
    });

    $('#cs-adapt-btn', root)?.addEventListener('click', async () => {
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/validate`, {
          method: 'POST',
          body: JSON.stringify({ autoAdapt: true }),
        });
        replaceWorkflowInCache(res.workflow);
        showToast('已按本机显卡与可用内存完成适配', 'ok');
        renderBody();
      } catch (err) { showToast(err.message, 'error'); }
    });

    const tagChipsBtn = $('#cs-tag-chips-toggle', root);
    const tagChipsBox = $('#cs-tag-chips-box', root);
    const posTextarea = $('#cs-p-pos', root);
    renderUserPromptMacrosBar(root);
    if (tagChipsBtn && tagChipsBox && posTextarea) {
      let chipItems = [];
      const parsePromptToChips = (text) => {
        const raw = String(text || '');
        const parts = [];
        let cur = '';
        let depth = 0;
        for (let i = 0; i < raw.length; i += 1) {
          const ch = raw[i];
          if (ch === '(') depth += 1;
          else if (ch === ')' && depth > 0) depth -= 1;
          if ((ch === ',' || ch === '，' || ch === '\n') && depth === 0) {
            if (cur.trim()) parts.push(cur.trim());
            cur = '';
          } else {
            cur += ch;
          }
        }
        if (cur.trim()) parts.push(cur.trim());
        return parts.map((seg) => {
          const m = seg.match(/^\((.+):(\d+(?:\.\d+)?)\)$/);
          if (m) {
            const w = Math.max(0.2, Math.min(2.0, Math.round(Number(m[2]) * 20) / 20));
            return { text: m[1].trim(), weight: Number.isFinite(w) ? w : 1.0, muted: false };
          }
          return { text: seg, weight: 1.0, muted: false };
        });
      };
      const syncChipsToTextarea = () => {
        const out = chipItems
          .filter((c) => !c.muted && c.text)
          .map((c) => (Math.abs(c.weight - 1.0) < 0.01 ? c.text : `(${c.text}:${c.weight.toFixed(2).replace(/0$/, '')})`))
          .join(', ');
        posTextarea.value = out;
        posTextarea.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const renderChips = () => {
        const dedupBtn = '<button type="button" class="cs-link-btn" id="cs-chips-dedup" style="font-size:10.5px;">去重</button>';
        if (!chipItems.length) {
          tagChipsBox.innerHTML = '<div class="cs-muted" style="font-size:11px;text-align:center;padding:4px;">先在上方输入逗号分隔的提示词，即可在此滚轮调权或单击静音</div>';
          return;
        }
        tagChipsBox.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:#9ca3af;">
            <span>滚轮调权重 · 单击词条临时静音/恢复 (${chipItems.filter((c) => !c.muted).length}/${chipItems.length})</span>
            ${dedupBtn}
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:5px;max-height:140px;overflow-y:auto;">
            ${chipItems.map((c, idx) => {
              const isWeighted = Math.abs(c.weight - 1.0) >= 0.01;
              const bg = c.muted ? 'rgba(255,255,255,0.02)' : (isWeighted ? 'rgba(124,147,181,0.18)' : '#23262b');
              const bd = c.muted ? 'rgba(255,255,255,0.06)' : (isWeighted ? 'rgba(124,147,181,0.45)' : 'rgba(255,255,255,0.10)');
              const wStr = isWeighted ? `:${c.weight.toFixed(2).replace(/0$/, '')}` : '';
              return `<span data-chip-idx="${idx}" style="display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:6px;background:${bg};border:1px solid ${bd};font-size:11px;color:${c.muted ? '#6b7280' : '#e5e7eb'};text-decoration:${c.muted ? 'line-through' : 'none'};cursor:pointer;user-select:none;" title="滚轮调权重 / 单击静音">
                <span class="cs-chip-txt">${esc(c.text)}${wStr ? `<b style="color:#9db4d6;margin-left:2px;">${esc(wStr)}</b>` : ''}</span>
                <button type="button" data-chip-del="${idx}" style="border:none;background:none;color:#9ca3af;cursor:pointer;padding:0 1px;font-size:11px;line-height:1;">×</button>
              </span>`;
            }).join('')}
          </div>
        `;
        $('#cs-chips-dedup', tagChipsBox)?.addEventListener('click', () => {
          const seen = new Set();
          chipItems = chipItems.filter((c) => {
            const k = c.text.toLowerCase();
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
          syncChipsToTextarea();
          renderChips();
        });
        tagChipsBox.querySelectorAll('[data-chip-idx]').forEach((el) => {
          const idx = Number(el.dataset.chipIdx);
          el.onclick = (ev) => {
            if (ev.target.closest('[data-chip-del]')) return;
            if (!chipItems[idx]) return;
            chipItems[idx].muted = !chipItems[idx].muted;
            syncChipsToTextarea();
            renderChips();
          };
          el.onwheel = (ev) => {
            ev.preventDefault();
            if (!chipItems[idx]) return;
            const delta = ev.deltaY < 0 ? 0.05 : -0.05;
            chipItems[idx].weight = Math.max(0.2, Math.min(2.0, Math.round((chipItems[idx].weight + delta) * 20) / 20));
            chipItems[idx].muted = false;
            syncChipsToTextarea();
            renderChips();
          };
        });
        tagChipsBox.querySelectorAll('[data-chip-del]').forEach((b) => {
          b.onclick = (ev) => {
            ev.stopPropagation();
            const idx = Number(b.dataset.chipDel);
            chipItems.splice(idx, 1);
            syncChipsToTextarea();
            renderChips();
          };
        });
      };
      tagChipsBtn.onclick = () => {
        const opening = tagChipsBox.hidden;
        tagChipsBox.hidden = !opening;
        tagChipsBtn.textContent = opening ? '收起胶囊' : '胶囊调权';
        if (opening) {
          chipItems = parsePromptToChips(posTextarea.value);
          renderChips();
        }
      };
    }

    $('#cs-run-btn', root)?.addEventListener('click', async () => {
      const btn = $('#cs-run-btn', root);
      btn.disabled = true;
      await executeWorkflowRunWithAutoStart(wf, {
        onBeforeSubmit: async () => {
          if ($('#cs-p-pos', root)) await saveParams();
          else if ($('#cs-direct-pos', root)) await saveDirectPromptToWf();
        },
        onQueued: (res) => {
          state.activeJob = res.job;
          state.bootstrap.jobs = [res.job, ...(state.bootstrap.jobs || [])];
          subscribeJobEvents(res.job.id);
          renderBody();
        },
        onError: (err) => {
          if (btn.isConnected) btn.disabled = false;
          if (err?.message !== '已取消启动') showToast(err.message, 'error');
        },
      });
    });

    const saveLoras = async (nextLoras) => {
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
          method: 'POST',
          body: JSON.stringify({ loras: nextLoras }),
        });
        replaceWorkflowInCache(res.workflow);
        renderBody();
      } catch (err) { showToast(err.message, 'error'); }
    };

    const addLoraToSection = (name, category) => {
      if (!name) return;
      const meta = (state.lorasCache || []).find((l) => l.name === name);
      if (meta && meta.category !== category) {
        meta.category = category;
        comfyApi('/api/collab/comfy/loras/meta', {
          method: 'PATCH',
          body: JSON.stringify({
            loraName: name,
            category,
            aliases: meta.aliases || '',
            triggerWords: meta.triggerWords || meta.detectedTriggerWords || '',
            recommendedStrength: meta.recommendedStrength ?? 0.75,
          }),
        }).catch(() => {});
      }
      const next = [...(wf.loras || []).filter((l) => l.name !== name), {
        name,
        strengthModel: meta?.recommendedStrength ?? 0.75,
        strengthClip: meta?.recommendedStrength ?? 0.75,
        enabled: true,
        category,
        activationMode: category === 'character' ? 'on_mention' : 'always',
        aliases: meta?.aliases || '',
        triggerWords: meta?.triggerWords || meta?.detectedTriggerWords || '',
      }];
      saveLoras(next);
    };

    $('#cs-lora-add-btn', root)?.addEventListener('click', () => {
      const name = $('#cs-lora-picker', root)?.value;
      addLoraToSection(name, 'style');
    });

    $('#cs-char-lora-add-btn', root)?.addEventListener('click', () => {
      const name = $('#cs-char-lora-picker', root)?.value;
      addLoraToSection(name, 'character');
    });

    root.querySelectorAll('[data-quick-add-char]').forEach((b) => {
      b.onclick = () => addLoraToSection(b.dataset.quickAddChar, 'character');
    });

    root.querySelectorAll('[data-lora-set-cat]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.loraSetCat);
        const nextCat = ['character', 'scene'].includes(b.dataset.nextCat) ? b.dataset.nextCat : 'style';
        const next = JSON.parse(JSON.stringify(wf.loras || []));
        const item = next[idx];
        if (!item) return;
        item.category = nextCat;
        item.activationMode = (nextCat === 'character' || nextCat === 'scene') ? 'on_mention' : 'always';
        const cacheItem = (state.lorasCache || []).find((c) => c.name === item.name);
        if (cacheItem) cacheItem.category = nextCat;
        comfyApi('/api/collab/comfy/loras/meta', {
          method: 'PATCH',
          body: JSON.stringify({
            loraName: item.name,
            category: nextCat,
            aliases: item.aliases ?? cacheItem?.aliases ?? '',
            triggerWords: item.triggerWords ?? cacheItem?.triggerWords ?? '',
            recommendedStrength: item.strengthModel ?? 0.75,
          }),
        }).catch(() => {});
        showToast(nextCat === 'character' ? '已移入角色卡专区（仅点名时调用）' : '已移回画风 / 通用 LoRA 区', 'ok');
        saveLoras(next);
      };
    });

    root.querySelectorAll('[data-lora-act-mode]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.loraActMode);
        const next = JSON.parse(JSON.stringify(wf.loras || []));
        const item = next[idx];
        if (!item) return;
        item.activationMode = item.activationMode === 'always' ? 'on_mention' : 'always';
        showToast(item.activationMode === 'always' ? '该角色卡已设为始终固定加载' : '该角色卡已恢复仅点名时调用', 'info');
        saveLoras(next);
      };
    });

    $('#cs-import-lora-btn', root)?.addEventListener('click', () => openImportLoraModal(wf));

    root.querySelectorAll('.cs-lora-item').forEach((row) => {
      const idx = Number(row.dataset.loraIdx);
      const toggle = row.querySelector('.cs-lora-toggle');
      const slider = row.querySelector('.cs-lora-slider');
      const valEl = row.querySelector('.cs-lora-val');
      const aliasIn = row.querySelector('.cs-lora-alias-in');
      const trigIn = row.querySelector('.cs-lora-trig-in');
      const lookIn = row.querySelector('.cs-lora-look-in');
      toggle?.addEventListener('change', () => {
        const next = JSON.parse(JSON.stringify(wf.loras || []));
        if (next[idx]) next[idx].enabled = toggle.checked;
        saveLoras(next);
      });
      const commitRowStrength = (rawVal) => {
        const parsed = Number(rawVal);
        if (!Number.isFinite(parsed)) {
          if (valEl && slider) valEl.value = Number(slider.value).toFixed(2);
          return;
        }
        const v = Math.round(Math.max(-2, Math.min(2, parsed)) * 100) / 100;
        if (slider) slider.value = String(Math.max(-1.5, Math.min(1.8, v)));
        if (valEl) valEl.value = v.toFixed(2);
        const next = JSON.parse(JSON.stringify(wf.loras || []));
        if (next[idx]) {
          next[idx].strengthModel = v;
          next[idx].strengthClip = v;
        }
        saveLoras(next);
      };
      slider?.addEventListener('input', () => {
        if (valEl) valEl.value = Number(slider.value).toFixed(2);
      });
      slider?.addEventListener('change', () => commitRowStrength(slider.value));
      valEl?.addEventListener('input', () => {
        const n = Number(valEl.value);
        if (slider && Number.isFinite(n)) slider.value = String(Math.max(-1.5, Math.min(1.8, n)));
      });
      valEl?.addEventListener('change', () => commitRowStrength(valEl.value));
      valEl?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); valEl.blur(); } });
      const saveLoraMetaFields = () => {
        const next = JSON.parse(JSON.stringify(wf.loras || []));
        const item = next[idx];
        if (!item) return;
        const nextAlias = String(aliasIn?.value || '').trim().slice(0, 200);
        const nextTrig = String(trigIn?.value || '').trim().slice(0, 300);
        item.aliases = nextAlias;
        item.triggerWords = nextTrig;
        const nextLook = String(lookIn?.value || '').trim().slice(0, 1200);
        const cacheItem = (state.lorasCache || []).find((c) => c.name === item.name);
        if (cacheItem) {
          cacheItem.aliases = nextAlias;
          cacheItem.triggerWords = nextTrig || cacheItem.detectedTriggerWords || '';
          if (lookIn) cacheItem.appearance = nextLook;
        }
        comfyApi('/api/collab/comfy/loras/meta', {
          method: 'PATCH',
          body: JSON.stringify({ loraName: item.name, aliases: nextAlias, triggerWords: nextTrig, ...(lookIn ? { appearance: nextLook } : {}) }),
        }).catch(() => {});
        saveLoras(next);
      };
      aliasIn?.addEventListener('change', saveLoraMetaFields);
      trigIn?.addEventListener('change', saveLoraMetaFields);
      lookIn?.addEventListener('change', saveLoraMetaFields);
    });

    root.querySelectorAll('[data-lora-up]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.loraUp);
        const next = [...(wf.loras || [])];
        if (idx > 0) {
          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
          saveLoras(next);
        }
      };
    });
    root.querySelectorAll('[data-lora-down]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.loraDown);
        const next = [...(wf.loras || [])];
        if (idx < next.length - 1) {
          [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
          saveLoras(next);
        }
      };
    });
    root.querySelectorAll('[data-lora-rm]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.loraRm);
        const next = (wf.loras || []).filter((_item, i) => i !== idx);
        saveLoras(next);
      };
    });
    root.querySelectorAll('[data-insert-trigger]').forEach((b) => {
      b.onclick = async () => {
        const trig = String(b.dataset.insertTrigger || '').trim();
        if (!trig) return;
        const ta = $('#cs-p-pos', root);
        if (ta) {
          if (!ta.value.includes(trig)) ta.value = ta.value ? `${trig}, ${ta.value}` : trig;
          showToast('已插入触发词', 'ok');
          return;
        }
        const curPos = String(wf.params?.positive || '');
        const nextPos = curPos.includes(trig) ? curPos : (curPos ? `${trig}, ${curPos}` : trig);
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ params: { positive: nextPos } }),
          });
          replaceWorkflowInCache(res.workflow);
          showToast('已将触发词写入正向提示词', 'ok');
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
    });
  }

  function replaceWorkflowInCache(wf) {
    if (!wf || !state.bootstrap) return;
    const list = state.bootstrap.workflows || [];
    const idx = list.findIndex((x) => x.id === wf.id);
    if (idx >= 0) list[idx] = wf;
    else list.unshift(wf);
    panelState.lastBootAt = 0;
  }

  async function subscribeJobEvents(jobId) {
    closeJobStream();
    const ac = new AbortController();
    state.jobEventSource = ac;
    let reader;
    try {
      let resp;
      if(studioHost)resp=await studioFetch('/api/collab/comfy/jobs/'+encodeURIComponent(jobId)+'/events',{signal:ac.signal,headers:{accept:'text/event-stream'}});
      else if (window.AgentChatCollabBridge?.collabFetch) {
        const out = await window.AgentChatCollabBridge.collabFetch(
          `/api/collab/comfy/jobs/${encodeURIComponent(jobId)}/events`,
          { method: 'GET', headers: { accept: 'text/event-stream' }, signal: ac.signal },
        );
        resp = out?.resp || out;
      } else {
        const target = await resolveApiBase();
        resp = await fetch(`${target.base}/api/collab/comfy/jobs/${encodeURIComponent(jobId)}/events`, {
          headers: target.headers,
          signal: ac.signal,
        });
      }
      if (!resp || !resp.ok || !resp.body) return;
      reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (ac.signal.aborted || state.jobEventSource !== ac || !state.open) return;
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let eventBreak;
        while ((eventBreak = /\r?\n\r?\n/.exec(buf))) {
          const block = buf.slice(0, eventBreak.index);
          buf = buf.slice(eventBreak.index + eventBreak[0].length);
          let evName = 'message';
          let dataLine = '';
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          let payload;
          try { payload = JSON.parse(dataLine); } catch { continue; }
          if (state.jobEventSource !== ac || ac.signal.aborted || !state.open) return;
          if (payload?.job?.id && payload.job.id !== jobId) continue;
          if (payload?.job) {
            state.activeJob = payload.job;
            if (state.bootstrap?.jobs) {
              const jIdx = state.bootstrap.jobs.findIndex((x) => x.id === payload.job.id);
              if (jIdx >= 0) state.bootstrap.jobs[jIdx] = payload.job;
              else state.bootstrap.jobs.unshift(payload.job);
            }
            if (evName === 'job-output' && Array.isArray(payload.newOutputs)) {
              for (const no of payload.newOutputs) {
                if (no?.filename) state.justArrivedNames.add(no.filename);
              }
            }
            if ((evName === 'job-complete' || evName === 'job-error') && payload.job.comicMeta) {
              loadComicState({ silent: false }).catch(() => {});
            }
            refreshLiveView();
            if (evName === 'job-complete' && !state.bootstrap?.health?.online) {
              loadBootstrap(false).catch(() => {});
            }
          } else if (evName === 'job-progress' && state.activeJob) {
            state.activeJob.progress = payload.progress;
            if (Array.isArray(payload.completedNodes)) state.activeJob.completedNodes = payload.completedNodes;
            if (payload.batchCurrent != null) state.activeJob.batchCurrent = payload.batchCurrent;
            if (payload.batchTotal != null) state.activeJob.batchTotal = payload.batchTotal;
            if (payload.videoSegmentCurrent != null) state.activeJob.videoSegmentCurrent = payload.videoSegmentCurrent;
            if (payload.videoSegmentTotal != null) state.activeJob.videoSegmentTotal = payload.videoSegmentTotal;
            if (payload.currentSeed != null) state.activeJob.currentSeed = payload.currentSeed;
            if (payload.attempt != null) state.activeJob.attempt = payload.attempt;
            // Always update node graph & progress box in-place; never rebuild the whole DOM on per-step progress ticks
            syncGraphExecutionState(state.activeJob);
          } else if (evName === 'job-preview' && state.activeJob) {
            state.activeJob.previewDataUrl = payload.previewDataUrl;
            const liveImg = document.querySelector('#cs-graph-nodes .cs-node-media img[data-live-preview="1"]');
            const rawPreview = document.getElementById('cs-prog-preview');
            if (state.canvasMode === 'preview' && state.activeJob.workflowId !== currentWorkflow()?.id) continue;
            const liveStage = document.querySelector('.cs-live-art');
            if (liveStage && !rawPreview) {
              const img = new Image(); img.id = 'cs-prog-preview'; img.alt = '实时预览';
              img.src = payload.previewDataUrl; liveStage.replaceChildren(img);
            }
            if (liveImg || rawPreview || liveStage) {
              if (liveImg) liveImg.src = payload.previewDataUrl;
              if (rawPreview) rawPreview.src = payload.previewDataUrl;
            } else {
              const mediaBox = document.querySelector('#cs-graph-nodes .cs-node[data-group="output"] .cs-node-media');
              if (mediaBox) {
                mediaBox.innerHTML = `<img src="${esc(payload.previewDataUrl)}" data-live-preview="1" alt="实时去噪预览"><span class="cs-node-media-badge is-live">实时预览</span>`;
              } else if (state.studioMode !== 'comic' && state.viewTab === 'workbench' && state.activeJob?.workflowId === currentWorkflow()?.id) {
                refreshLiveView();
              }
            }
          } else if (evName === 'job-degraded' && state.activeJob) {
            state.activeJob.degradationHistory = payload.degradationHistory;
            refreshLiveView();
          }
        }
      }
    } catch { /* aborted or ended */ } finally {
      if (reader) {
        try { reader.cancel().catch(() => {}); } catch {}
        try { reader.releaseLock(); } catch {}
      }
      if (state.jobEventSource === ac) {
        state.jobEventSource = null;
        // EOF can arrive without a terminal event. Reconcile before resubscribing.
        if (state.open && !ac.signal.aborted) syncDirectorRunPolling();
      }
    }
  }

  async function handleFreeVram() {
    try {
      const res = await comfyApi('/api/collab/comfy/free-vram', { method: 'POST', body: '{}' });
      if (res.result?.skipped) showToast(res.result.reason, 'warn');
      else showToast('已发送显存释放请求', 'ok');
      await loadBootstrap(false);
    } catch (err) { showToast(err.message, 'error'); }
  }

  function showModal(title, bodyHtml, onMount, { wide = false, onClose = null } = {}) {
    return showModalContent(`
        <div class="cs-modal-head"><b>${esc(title)}</b><button type="button" class="cs-btn sm icon-only" id="cs-modal-x">${csIcon('x', 13)}</button></div>
        <div class="cs-modal-body">${bodyHtml}</div>`, onMount, { wide, onClose });
  }

  function showModalContent(markup, onMount, { wide = false, onClose = null } = {}) {
    const old = document.getElementById('cs-modal-backdrop');
    if (old) old.querySelector('#cs-modal-x')?.click();
    old?.remove();
    const backdrop = document.createElement('div');
    backdrop.id = 'cs-modal-backdrop';
    backdrop.className = 'cs-modal-backdrop';
    backdrop.innerHTML = `
      <div class="cs-modal ${wide ? 'is-wide' : ''}" role="dialog" aria-modal="true">
        ${markup}
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => { backdrop.remove(); onClose?.(); };
    $('#cs-modal-x', backdrop).onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
    onMount(backdrop, close);
  }

  let activeMonitorPopoverClose = null;

  function toggleHardwareMonitorPopover(anchorBtn, opts = {}) {
    if (typeof activeMonitorPopoverClose === 'function') {
      activeMonitorPopoverClose();
      return;
    }
    let closed = false;
    let pollTimer = null;
    let inFlightAc = null;
    let gpuSignature = '';

    const clampPct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0);
    const tempTone = (t) => (t === null || t === undefined ? 'var(--muted-text, #949494)' : t >= 88 ? '#d96b6b' : t >= 78 ? '#d4a359' : '#46bf72');
    const levelStyle = (lvl) => (
      lvl === 'critical'
        ? { bg: 'rgba(217,107,107,0.14)', bd: 'rgba(217,107,107,0.35)', fg: '#e89595', dot: '#d96b6b' }
        : lvl === 'warm'
          ? { bg: 'rgba(212,163,89,0.14)', bd: 'rgba(212,163,89,0.35)', fg: '#e2be82', dot: '#d4a359' }
          : lvl === 'healthy'
            ? { bg: 'rgba(70,191,114,0.12)', bd: 'rgba(70,191,114,0.3)', fg: '#63d28b', dot: '#46bf72' }
            : { bg: 'rgba(255,255,255,0.06)', bd: 'rgba(255,255,255,0.12)', fg: 'var(--muted-text, #949494)', dot: 'var(--muted-text, #949494)' }
    );

    const pop = document.createElement('div');
    pop.id = 'cs-mon-popover';
    pop.setAttribute('role', 'dialog');
    pop.style.cssText = [
      'position:fixed',
      'z-index:10060',
      'width:312px',
      'max-width:calc(100vw - 20px)',
      'max-height:calc(100vh - 80px)',
      'overflow-y:auto',
      'padding:10px',
      'border-radius:10px',
      'background:var(--panel-bg, #202020)',
      'backdrop-filter:blur(14px)',
      '-webkit-backdrop-filter:blur(14px)',
      'border:1px solid var(--line, rgba(255,255,255,0.10))',
      'box-shadow:0 12px 32px rgba(0,0,0,0.52)',
      'color:var(--text, #ededed)',
      'display:flex',
      'flex-direction:column',
      'gap:8px',
      'opacity:0',
      'transform:translateY(-4px) scale(0.99)',
      'transition:opacity 0.14s ease,transform 0.16s cubic-bezier(.22,1,.36,1)',
    ].join(';');

    const positionPopover = () => {
      const pw = pop.offsetWidth || 312;
      const ph = pop.offsetHeight || 260;
      if (opts && opts.rect) {
        const r = opts.rect;
        const left = Math.max(10, Math.min(window.innerWidth - pw - 10, r.left));
        const top = Math.max(10, Math.min(window.innerHeight - ph - 12, r.bottom - ph));
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;
        pop.style.right = 'auto';
        return;
      }
      const rect = anchorBtn?.getBoundingClientRect?.();
      const top = rect ? Math.min(window.innerHeight - 120, rect.bottom + 6) : 52;
      const right = rect ? Math.max(10, window.innerWidth - rect.right) : 14;
      pop.style.left = 'auto';
      pop.style.top = `${Math.max(8, Math.round(top))}px`;
      pop.style.right = `${Math.round(right)}px`;
    };

    // Ultra-compact native matte graphite skeleton (fits multi-GPU cleanly!)
    pop.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <div style="display:flex;align-items:center;gap:6px;font-weight:600;font-size:12px;">
          <span id="cs-mon-dot" style="width:7px;height:7px;border-radius:50%;background:var(--muted-text, #949494);display:inline-block;transition:background 0.25s ease;"></span>
          <span>硬件监控</span>
          <span id="cs-mon-badge" style="padding:1px 6px;border-radius:99px;font-size:10px;font-weight:500;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.12);color:var(--muted-text, #949494);">采集中</span>
        </div>
        <button type="button" class="cs-btn sm icon-only" id="cs-mon-x" title="关闭" style="width:22px;height:22px;padding:0;">${csIcon('x', 11)}</button>
      </div>
      <div id="cs-mon-reason" class="cs-muted" style="font-size:10.5px;display:none;"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
        <div style="padding:7px 8px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid var(--line, rgba(255,255,255,0.07));">
          <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px;"><span id="cs-mon-cpu-title" class="cs-muted">CPU</span><b id="cs-mon-cpu-txt" style="font-weight:600;">--</b></div>
          <div style="height:4px;border-radius:99px;background:rgba(255,255,255,0.08);overflow:hidden;"><div id="cs-mon-cpu-bar" style="height:100%;width:0%;background:#46bf72;border-radius:99px;transition:width 0.6s cubic-bezier(.22,1,.36,1);"></div></div>
        </div>
        <div style="padding:7px 8px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid var(--line, rgba(255,255,255,0.07));">
          <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:4px;"><span id="cs-mon-ram-sub" class="cs-muted">内存</span><b id="cs-mon-ram-txt" style="font-weight:600;">--</b></div>
          <div style="height:4px;border-radius:99px;background:rgba(255,255,255,0.08);overflow:hidden;"><div id="cs-mon-ram-bar" style="height:100%;width:0%;background:#b5b5b5;border-radius:99px;transition:width 0.6s cubic-bezier(.22,1,.36,1);"></div></div>
        </div>
      </div>
      <div style="padding:6px 8px;border-radius:8px;background:rgba(0,0,0,0.22);border:1px solid var(--line, rgba(255,255,255,0.06));">
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:10px;margin-bottom:3px;color:var(--muted-text, #949494);">
          <span>实时趋势</span>
          <div style="display:flex;gap:6px;">
            <span style="color:#d4a359;">━ 温度</span>
            <span style="color:#9ba3c7;">━ 显存</span>
            <span style="color:#b5b5b5;">━ GPU</span>
            <span style="color:#46bf72;">┄ CPU</span>
          </div>
        </div>
        <svg viewBox="0 0 280 42" style="width:100%;height:42px;display:block;">
          <line x1="2" y1="14" x2="278" y2="14" stroke="rgba(255,255,255,0.05)" stroke-dasharray="2 3"/>
          <line x1="2" y1="28" x2="278" y2="28" stroke="rgba(255,255,255,0.05)" stroke-dasharray="2 3"/>
          <path id="cs-mon-p-vram" d="" fill="none" stroke="#9ba3c7" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>
          <path id="cs-mon-p-util" d="" fill="none" stroke="#b5b5b5" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>
          <path id="cs-mon-p-temp" d="" fill="none" stroke="#d4a359" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>
          <path id="cs-mon-p-cpu" d="" fill="none" stroke="#46bf72" stroke-width="1.2" stroke-dasharray="3 2" stroke-linejoin="round" stroke-linecap="round"/>
        </svg>
      </div>
      <div id="cs-mon-gpus" style="display:flex;flex-direction:column;gap:6px;">
        <div class="cs-muted" style="text-align:center;padding:6px;font-size:11px;">读取显卡中…</div>
      </div>
      <div id="cs-mon-ts" class="cs-muted" style="font-size:10px;text-align:right;opacity:0.75;">1.2s 刷新 · 点外部关闭</div>
    `;

    positionPopover();
    document.body.appendChild(pop);
    requestAnimationFrame(() => {
      if (!closed) {
        pop.style.opacity = '1';
        pop.style.transform = 'translateY(0) scale(1)';
      }
    });

    const onOutsideClick = (e) => {
      if (!pop.contains(e.target) && (!anchorBtn || !anchorBtn.contains(e.target))) close();
    };
    const onKeyDown = (e) => { if (e.key === 'Escape') close(); };
    const onResize = () => positionPopover();

    const close = () => {
      if (closed) return;
      closed = true;
      activeMonitorPopoverClose = null;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      if (inFlightAc) { try { inFlightAc.abort(); } catch {} inFlightAc = null; }
      document.removeEventListener('mousedown', onOutsideClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
      pop.remove();
    };
    activeMonitorPopoverClose = close;
    $('#cs-mon-x', pop).onclick = close;
    document.addEventListener('mousedown', onOutsideClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);

    const makeSparkPath = (pts, getter) => {
      if (!Array.isArray(pts) || pts.length < 2) return '';
      const W = 280; const H = 42; const pad = 3;
      const stepX = (W - pad * 2) / Math.max(1, pts.length - 1);
      const coords = [];
      for (let i = 0; i < pts.length; i += 1) {
        const v = getter(pts[i]);
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        const x = pad + i * stepX;
        const y = H - pad - (Math.max(0, Math.min(100, v)) / 100) * (H - pad * 2);
        coords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
      return coords.length >= 2 ? `M ${coords.join(' L ')}` : '';
    };

    const ensureGpuCards = (gpus) => {
      const box = $('#cs-mon-gpus', pop);
      const sig = Array.isArray(gpus) && gpus.length ? gpus.map((g) => `${g.index}:${g.name}`).join('|') : '__NONE__';
      if (sig === gpuSignature) return;
      gpuSignature = sig;
      if (!Array.isArray(gpus) || !gpus.length) {
        box.innerHTML = '<div class="cs-muted" style="text-align:center;padding:6px;font-size:11px;">未检测到 NVIDIA 显卡</div>';
        return;
      }
      box.innerHTML = gpus.map((g, i) => {
        const shortName = String(g.name || '').replace(/^NVIDIA\s+GeForce\s+/i, '').trim() || g.name;
        return `
        <div data-gpu-card="${i}" style="padding:7px 8px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid var(--line, rgba(255,255,255,0.07));display:flex;flex-direction:column;gap:5px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <div style="font-weight:600;font-size:11.5px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(g.name)}">
              <span style="color:var(--muted-text, #949494);font-size:10.5px;margin-right:3px;">#${Number(g.index || 0)}</span>${esc(shortName)}
            </div>
            <div style="display:flex;align-items:center;gap:5px;font-size:10.5px;flex-shrink:0;">
              <span class="cs-g-temp" style="color:#46bf72;font-weight:600;">--°C</span>
              <span class="cs-g-pwr cs-muted">--W</span>
              <span class="cs-g-fan cs-muted">--</span>
            </div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <div>
              <div style="display:flex;justify-content:space-between;font-size:10px;margin-bottom:2px;"><span class="cs-muted">核心</span><b class="cs-g-util-txt" style="font-weight:600;">--%</b></div>
              <div style="height:4px;border-radius:99px;background:rgba(255,255,255,0.08);overflow:hidden;"><div class="cs-g-util-bar" style="height:100%;width:0%;background:#b5b5b5;border-radius:99px;transition:width 0.6s cubic-bezier(.22,1,.36,1);"></div></div>
            </div>
            <div>
              <div style="display:flex;justify-content:space-between;font-size:10px;margin-bottom:2px;"><span class="cs-muted cs-g-vram-lbl">显存</span><b class="cs-g-vram-txt" style="font-weight:600;">--%</b></div>
              <div style="height:4px;border-radius:99px;background:rgba(255,255,255,0.08);overflow:hidden;"><div class="cs-g-vram-bar" style="height:100%;width:0%;background:#9ba3c7;border-radius:99px;transition:width 0.6s cubic-bezier(.22,1,.36,1);"></div></div>
            </div>
          </div>
        </div>
      `;
      }).join('');
    };

    const patchSnapshot = (snap) => {
      if (closed || !snap) return;
      const hs = levelStyle(snap.health?.level);
      const dot = $('#cs-mon-dot', pop);
      const badge = $('#cs-mon-badge', pop);
      const reasonEl = $('#cs-mon-reason', pop);
      dot.style.background = hs.dot;
      badge.textContent = snap.health?.label || '正常';
      badge.style.background = hs.bg;
      badge.style.borderColor = hs.bd;
      badge.style.color = hs.fg;
      const reasons = Array.isArray(snap.health?.reasons) ? snap.health.reasons : [];
      if (reasons.length) {
        reasonEl.style.display = 'block';
        reasonEl.textContent = reasons.join(' · ');
      } else {
        reasonEl.style.display = 'none';
      }

      const cpuPct = snap.cpu?.utilPct ?? null;
      $('#cs-mon-cpu-title', pop).textContent = `CPU · ${Number(snap.cpu?.cores || 0)}核`;
      $('#cs-mon-cpu-txt', pop).textContent = cpuPct === null ? '采集中' : `${Math.round(cpuPct)}%`;
      $('#cs-mon-cpu-bar', pop).style.width = `${cpuPct === null ? 0 : clampPct(cpuPct)}%`;

      const ramPct = snap.ram?.usedPct ?? null;
      $('#cs-mon-ram-sub', pop).textContent = `内存 ${Number(snap.ram?.usedGB || 0).toFixed(1)}/${Number(snap.ram?.totalGB || 0).toFixed(0)}G`;
      $('#cs-mon-ram-txt', pop).textContent = ramPct === null ? '--' : `${Math.round(ramPct)}%`;
      $('#cs-mon-ram-bar', pop).style.width = `${ramPct === null ? 0 : clampPct(ramPct)}%`;

      const pts = snap.history || [];
      $('#cs-mon-p-temp', pop).setAttribute('d', makeSparkPath(pts, (d) => d.maxGpuTempC));
      $('#cs-mon-p-vram', pop).setAttribute('d', makeSparkPath(pts, (d) => d.totalVramPct));
      $('#cs-mon-p-util', pop).setAttribute('d', makeSparkPath(pts, (d) => d.maxGpuUtilPct));
      $('#cs-mon-p-cpu', pop).setAttribute('d', makeSparkPath(pts, (d) => d.cpuPct));

      const gpus = Array.isArray(snap.gpus) ? snap.gpus : [];
      ensureGpuCards(gpus);
      gpus.forEach((g, i) => {
        const card = pop.querySelector(`[data-gpu-card="${i}"]`);
        if (!card) return;
        const tColor = tempTone(g.tempC);
        const tEl = $('.cs-g-temp', card);
        tEl.textContent = g.tempC !== null ? `${g.tempC}°C` : '--°C';
        tEl.style.color = tColor;
        $('.cs-g-pwr', card).textContent = g.powerDrawW !== null ? `${Math.round(g.powerDrawW)}W` : '--W';
        $('.cs-g-fan', card).textContent = g.fanPct !== null ? `扇${g.fanPct}%` : '--';
        $('.cs-g-util-txt', card).textContent = g.utilPct !== null ? `${g.utilPct}%` : '--';
        $('.cs-g-util-bar', card).style.width = `${clampPct(g.utilPct)}%`;
        const vUsedG = g.memUsedMB !== null ? (g.memUsedMB / 1024).toFixed(1) : '--';
        const vTotG = g.memTotalMB !== null ? (g.memTotalMB / 1024).toFixed(0) : '--';
        $('.cs-g-vram-lbl', card).textContent = `显存 ${vUsedG}/${vTotG}G`;
        $('.cs-g-vram-txt', card).textContent = g.vramPct !== null ? `${Math.round(g.vramPct)}%` : '--';
        $('.cs-g-vram-bar', card).style.width = `${clampPct(g.vramPct)}%`;
      });

      $('#cs-mon-ts', pop).textContent = `${new Date(snap.sampledAt || Date.now()).toLocaleTimeString()} · 1.2s 刷新`;
    };

    const pollOnce = async () => {
      if (closed) return;
      inFlightAc = new AbortController();
      try {
        const res = await comfyApi('/api/collab/comfy/monitor/snapshot', { signal: inFlightAc.signal });
        if (!closed && res?.snapshot) patchSnapshot(res.snapshot);
      } catch (err) {
        if (!closed && err?.name !== 'AbortError') {
          $('#cs-mon-ts', pop).textContent = `读取失败：${err?.message || '未知错误'}`;
        }
      } finally {
        inFlightAc = null;
        if (!closed) {
          pollTimer = setTimeout(pollOnce, 1200);
        }
      }
    };

    pollOnce();
  }

  let activeQueuePopoverClose = null;
  function toggleQueueHudPopover(anchorBtn) {
    if (typeof activeQueuePopoverClose === 'function') {
      activeQueuePopoverClose();
      return;
    }
    let closed = false;
    let pollTimer = null;
    let lastStepSample = null;
    let measuredIps = null;

    const pop = document.createElement('div');
    pop.id = 'cs-queue-popover';
    pop.setAttribute('role', 'dialog');
    pop.style.cssText = [
      'position:fixed',
      'z-index:10060',
      'width:304px',
      'max-width:calc(100vw - 20px)',
      'max-height:calc(100vh - 80px)',
      'overflow-y:auto',
      'padding:10px',
      'border-radius:10px',
      'background:var(--panel-bg, #202020)',
      'backdrop-filter:blur(14px)',
      '-webkit-backdrop-filter:blur(14px)',
      'border:1px solid var(--line, rgba(255,255,255,0.10))',
      'box-shadow:0 12px 32px rgba(0,0,0,0.52)',
      'color:var(--text, #ededed)',
      'display:flex',
      'flex-direction:column',
      'gap:8px',
      'opacity:0',
      'transform:translateY(-4px) scale(0.99)',
      'transition:opacity 0.14s ease, transform 0.14s ease',
    ].join(';');

    pop.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--line, rgba(255,255,255,0.07));">
        <div style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--text, #ededed);">
          <span id="cs-q-dot" style="width:7px;height:7px;border-radius:50%;background:var(--muted-text, #949494);flex-shrink:0;"></span>
          <span>出图队列与测速</span>
          <span id="cs-q-state-pill" style="font-size:10px;padding:1px 6px;border-radius:99px;background:rgba(255,255,255,0.06);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--muted-text, #949494);">待机</span>
        </div>
        <button type="button" id="cs-q-close" style="border:none;background:transparent;color:var(--muted-text, #949494);cursor:pointer;font-size:15px;line-height:1;padding:2px 4px;border-radius:5px;" title="关闭">×</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;">
        <div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));">
          <div style="font-size:10px;color:var(--muted-text, #949494);">进行中</div>
          <div id="cs-q-running" style="font-size:15px;font-weight:600;color:var(--text, #ededed);margin-top:2px;">0</div>
        </div>
        <div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));">
          <div style="font-size:10px;color:var(--muted-text, #949494);">排队中</div>
          <div id="cs-q-queued" style="font-size:15px;font-weight:600;color:var(--text, #ededed);margin-top:2px;">0</div>
        </div>
        <div style="padding:7px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));">
          <div style="font-size:10px;color:var(--muted-text, #949494);">采样测速</div>
          <div id="cs-q-speed" style="font-size:13px;font-weight:600;color:#b5b5b5;margin-top:4px;white-space:nowrap;">--</div>
        </div>
      </div>
      <div id="cs-q-list" style="display:flex;flex-direction:column;gap:5px;max-height:220px;overflow-y:auto;"></div>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding-top:6px;border-top:1px solid var(--line, rgba(255,255,255,0.07));">
        <button type="button" id="cs-q-clear-queued" style="flex:1;padding:5px 8px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:#cbd5e1;font-size:11px;cursor:pointer;">清空排队</button>
        <button type="button" id="cs-q-free-vram" style="flex:1;padding:5px 8px;border-radius:6px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.09));color:#cbd5e1;font-size:11px;cursor:pointer;">释放显存</button>
      </div>
    `;

    document.body.appendChild(pop);
    const positionPopover = () => {
      const rect = anchorBtn?.getBoundingClientRect?.();
      const pw = pop.offsetWidth || 304;
      const left = rect
        ? Math.max(10, Math.min(window.innerWidth - pw - 10, rect.right - pw))
        : Math.max(10, window.innerWidth - pw - 16);
      const top = rect ? Math.min(window.innerHeight - 120, rect.bottom + 6) : 56;
      pop.style.left = `${Math.round(left)}px`;
      pop.style.top = `${Math.round(Math.max(8, top))}px`;
    };
    positionPopover();
    requestAnimationFrame(() => {
      pop.style.opacity = '1';
      pop.style.transform = 'translateY(0) scale(1)';
    });

    const close = () => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearTimeout(pollTimer);
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', positionPopover);
      pop.remove();
      if (activeQueuePopoverClose === close) activeQueuePopoverClose = null;
    };
    const onOutside = (e) => {
      if (!pop.contains(e.target) && !(anchorBtn && anchorBtn.contains(e.target))) close();
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', positionPopover);
    activeQueuePopoverClose = close;

    $('#cs-q-close', pop).onclick = close;
    $('#cs-q-free-vram', pop).onclick = () => { handleFreeVram(); };
    $('#cs-q-clear-queued', pop).onclick = async () => {
      const queued = (state.bootstrap?.jobs || []).filter((j) => j && j.status === 'queued');
      if (!queued.length) { showToast('当前没有排队中的任务', 'info', 2000); return; }
      for (const qj of queued) {
        try { await comfyApi(`/api/collab/comfy/jobs/${encodeURIComponent(qj.id)}/cancel`, { method: 'POST', body: '{}' }); } catch {}
      }
      showToast(`已取消 ${queued.length} 个排队任务`, 'ok', 2200);
      renderQueue();
    };

    const renderQueue = () => {
      if (closed) return;
      const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
      const running = jobs.filter((j) => j && ['running', 'preparing'].includes(j.status));
      const queued = jobs.filter((j) => j && j.status === 'queued');
      const recentDone = jobs.filter((j) => j && ['completed', 'failed', 'cancelled'].includes(j.status)).slice(0, 3);

      const dot = $('#cs-q-dot', pop);
      const pill = $('#cs-q-state-pill', pop);
      if (running.length) {
        dot.style.background = '#46bf72';
        pill.textContent = '出图中';
        pill.style.color = '#63d28b';
        pill.style.borderColor = 'rgba(70,191,114,0.32)';
        pill.style.background = 'rgba(70,191,114,0.12)';
      } else if (queued.length) {
        dot.style.background = '#d4a359';
        pill.textContent = '排队中';
        pill.style.color = '#e2be82';
        pill.style.borderColor = 'rgba(212,163,89,0.32)';
        pill.style.background = 'rgba(212,163,89,0.12)';
      } else {
        dot.style.background = 'var(--muted-text, #949494)';
        pill.textContent = '待机';
        pill.style.color = 'var(--muted-text, #949494)';
        pill.style.borderColor = 'rgba(255,255,255,0.10)';
        pill.style.background = 'rgba(255,255,255,0.06)';
      }

      $('#cs-q-running', pop).textContent = String(running.length);
      $('#cs-q-queued', pop).textContent = String(queued.length);

      let speedText = '待机';
      if (running.length) {
        const j0 = running[0];
        const step = Number(j0.progress?.value ?? j0.progress?.step ?? 0);
        const maxStep = Number(j0.progress?.max ?? j0.progress?.total ?? 0);
        const now = Date.now();
        if (step > 0 && maxStep > 0) {
          if (lastStepSample && lastStepSample.jobId === j0.id && step > lastStepSample.step) {
            const dt = (now - lastStepSample.ts) / 1000;
            if (dt > 0.15) measuredIps = (step - lastStepSample.step) / dt;
          }
          if (!lastStepSample || lastStepSample.jobId !== j0.id || step !== lastStepSample.step) {
            lastStepSample = { jobId: j0.id, step, ts: now };
          }
          speedText = measuredIps ? `${measuredIps.toFixed(2)} it/s` : `${step}/${maxStep}`;
        } else {
          const pct = Math.round(Number(j0.progress?.percent || j0.percent || 0));
          speedText = pct > 0 ? `${pct}%` : '预热中';
        }
      } else {
        lastStepSample = null;
        measuredIps = null;
      }
      $('#cs-q-speed', pop).textContent = speedText;

      const listEl = $('#cs-q-list', pop);
      const display = [...running, ...queued, ...recentDone];
      if (!display.length) {
        listEl.innerHTML = '<div style="padding:14px 8px;text-align:center;font-size:11.5px;color:#6b7280;">暂无出图任务记录</div>';
      } else {
        listEl.innerHTML = display.map((j) => {
          const active = ['running', 'preparing', 'queued'].includes(j.status);
          const pct = Math.max(0, Math.min(100, Math.round(Number(j.progress?.percent || j.percent || 0))));
          const statusColor = j.status === 'running' ? '#46bf72' : j.status === 'queued' ? '#d4a359' : j.status === 'completed' ? '#b5b5b5' : '#d96b6b';
          const statusTxt = j.status === 'running' ? `${pct}%` : j.status === 'queued' ? '排队' : j.status === 'completed' ? '完成' : j.status === 'cancelled' ? '已取消' : '失败';
          return `
            <div style="padding:6px 8px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.06));display:flex;flex-direction:column;gap:4px;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span style="font-size:11.5px;color:var(--text, #ededed);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:170px;" title="${esc(j.workflowName || j.id)}">${esc(j.workflowName || '出图任务')}</span>
                <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
                  <span style="font-size:10.5px;color:${statusColor};font-weight:500;">${esc(statusTxt)}</span>
                  ${active ? `<button type="button" data-q-cancel="${esc(j.id)}" style="border:1px solid rgba(217,107,107,0.35);background:rgba(217,107,107,0.12);color:#e89595;font-size:10px;padding:1px 6px;border-radius:5px;cursor:pointer;">停止</button>` : ''}
                </div>
              </div>
              ${active ? `<div style="height:3px;border-radius:99px;background:rgba(255,255,255,0.08);overflow:hidden;"><div style="height:100%;width:${j.status === 'queued' ? 8 : Math.max(5, pct)}%;background:${statusColor};transition:width 0.3s ease;"></div></div>` : ''}
            </div>
          `;
        }).join('');
        listEl.querySelectorAll('[data-q-cancel]').forEach((b) => {
          b.onclick = async (ev) => {
            ev.stopPropagation();
            const jid = b.dataset.qCancel;
            if (!jid) return;
            b.disabled = true;
            b.textContent = '…';
            try {
              await comfyApi(`/api/collab/comfy/jobs/${encodeURIComponent(jid)}/cancel`, { method: 'POST', body: '{}' });
              showToast('已发送停止指令', 'ok', 1800);
            } catch (err) {
              showToast(err?.message || '停止失败', 'error');
            }
          };
        });
      }
      const badge = $('#cs-queue-badge');
      const totalActive = running.length + queued.length;
      if (badge) {
        badge.textContent = String(totalActive);
        badge.hidden = totalActive === 0;
      }
    };

    const poll = async () => {
      if (closed) return;
      try {
        const res = await comfyApi('/api/collab/comfy/jobs');
        if (!closed && Array.isArray(res?.jobs) && state.bootstrap) {
          state.bootstrap.jobs = res.jobs;
        }
      } catch {}
      if (!closed) {
        renderQueue();
        pollTimer = setTimeout(poll, 1200);
      }
    };
    renderQueue();
    poll();
  }

  async function exportShowcaseCard(filename, jobId = '') {
    try {
      const rec = findOutputRecord(jobId, filename);
      const output = rec?.output || { filename, url: `/api/collab/comfy/outputs/${encodeURIComponent(filename)}` };
      const job = rec?.job || (state.bootstrap?.jobs || []).find((j) => j.id === jobId) || null;
      const wf = (state.bootstrap?.workflows || []).find((w) => w.id === (job?.workflowId || state.selectedWorkflowId)) || null;
      const imgUrl = output.url || `/api/collab/comfy/outputs/${encodeURIComponent(filename)}`;

      showToast('正在渲染参数展示卡…', 'info', 1800);
      const resp = await fetch(imgUrl, { credentials: 'include' });
      if (!resp.ok) throw new Error('无法读取成品图片');
      const blob = await resp.blob();
      const bmpUrl = URL.createObjectURL(blob);
      let img;
      try {
        img = await new Promise((resolve, reject) => {
          const im = new Image();
          im.onload = () => resolve(im);
          im.onerror = () => reject(new Error('图片解码失败'));
          im.src = bmpUrl;
        });
      } finally {
        URL.revokeObjectURL(bmpUrl);
      }

      const W = 1280;
      const H = 760;
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');

      const rrect = (x, y, w, h, r) => {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
      };

      // Matte charcoal backdrop
      ctx.fillStyle = '#161616';
      ctx.fillRect(0, 0, W, H);
      rrect(20, 20, W - 40, H - 40, 18);
      ctx.fillStyle = '#202020';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Left artwork container
      const artX = 44, artY = 44, artW = 680, artH = 672;
      ctx.save();
      rrect(artX, artY, artW, artH, 12);
      ctx.fillStyle = '#161616';
      ctx.fill();
      ctx.clip();
      const scale = Math.min(artW / img.naturalWidth, artH / img.naturalHeight);
      const dw = Math.round(img.naturalWidth * scale);
      const dh = Math.round(img.naturalHeight * scale);
      ctx.drawImage(img, artX + Math.round((artW - dw) / 2), artY + Math.round((artH - dh) / 2), dw, dh);
      ctx.restore();
      rrect(artX, artY, artW, artH, 12);
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // Right info panel
      const rx = 748, rw = 488;
      // Brand pill
      rrect(rx, 48, 210, 28, 14);
      ctx.fillStyle = 'rgba(70,191,114,0.12)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(70,191,114,0.32)';
      ctx.stroke();
      ctx.fillStyle = '#63d28b';
      ctx.font = '600 12px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText('Agent Chat · Creative Studio', rx + 14, 66);

      // Workflow title
      const wfTitle = String(job?.workflowName || wf?.name || 'ComfyUI Artwork');
      ctx.fillStyle = '#ededed';
      ctx.font = '700 24px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(wfTitle.slice(0, 24), rx, 114);

      ctx.fillStyle = '#949494';
      ctx.font = '400 12px "Segoe UI", monospace';
      ctx.fillText(`${filename} · ${img.naturalWidth}×${img.naturalHeight}`, rx, 138);

      // Extract params
      const p = job?.params || wf?.params || {};
      const seedVal = output.seed ?? p.seed ?? 'Random';
      const stepsVal = p.steps ?? '--';
      const cfgVal = p.cfg ?? '--';
      const samplerVal = p.sampler || p.sampler_name || wf?.loaderFamily || 'ComfyUI';
      const positiveTxt = String(output.positive || p.positive || '').trim() || '(未记录正向提示词)';

      const tiles = [
        { k: 'SEED', v: String(seedVal) },
        { k: 'STEPS / CFG', v: `${stepsVal} / ${cfgVal}` },
        { k: 'RESOLUTION', v: `${img.naturalWidth} × ${img.naturalHeight}` },
        { k: 'ENGINE', v: String(samplerVal).slice(0, 18) },
      ];
      tiles.forEach((t, i) => {
        const col = i % 2;
        const row = Math.floor(i / 2);
        const tx = rx + col * 248;
        const ty = 160 + row * 74;
        rrect(tx, ty, 238, 62, 10);
        ctx.fillStyle = '#2b2b2b';
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.07)';
        ctx.stroke();
        ctx.fillStyle = '#949494';
        ctx.font = '600 10px "Segoe UI", sans-serif';
        ctx.fillText(t.k, tx + 14, ty + 22);
        ctx.fillStyle = '#ededed';
        ctx.font = '600 15px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(t.v, tx + 14, ty + 46);
      });

      // Active LoRAs
      const loras = Array.isArray(p.loras) ? p.loras.filter((l) => l && l.name && l.enabled !== false) : [];
      let promptTop = 326;
      if (loras.length) {
        ctx.fillStyle = '#949494';
        ctx.font = '600 11px "Segoe UI", "Microsoft YaHei", sans-serif';
        ctx.fillText(`LORAS (${loras.length})`, rx, 332);
        let px = rx, py = 344;
        loras.slice(0, 4).forEach((l) => {
          const label = `${String(l.name).replace(/\.safetensors$/i, '').slice(0, 22)} (${Number(l.strength ?? 1).toFixed(2)})`;
          ctx.font = '500 11.5px "Segoe UI", sans-serif';
          const tw = Math.min(234, Math.ceil(ctx.measureText(label).width) + 20);
          if (px + tw > rx + rw) { px = rx; py += 32; }
          rrect(px, py, tw, 26, 7);
          ctx.fillStyle = 'rgba(255,255,255,0.14)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,255,255,0.32)';
          ctx.stroke();
          ctx.fillStyle = '#cbd5e1';
          ctx.fillText(label, px + 10, py + 17);
          px += tw + 8;
        });
        promptTop = py + 48;
      }

      // Prompt box
      const boxH = Math.max(140, 680 - promptTop);
      rrect(rx, promptTop, rw, boxH, 10);
      ctx.fillStyle = '#2b2b2b';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.07)';
      ctx.stroke();
      ctx.fillStyle = '#949494';
      ctx.font = '600 11px "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillText('PROMPT', rx + 14, promptTop + 24);

      ctx.fillStyle = '#d1d5db';
      ctx.font = '400 13px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      const maxCharsWidth = rw - 28;
      const lines = [];
      let line = '';
      for (const ch of positiveTxt.replace(/\s+/g, ' ')) {
        const test = line + ch;
        if (ctx.measureText(test).width > maxCharsWidth) {
          lines.push(line);
          line = ch;
        } else {
          line = test;
        }
      }
      if (line) lines.push(line);
      const maxLines = Math.max(3, Math.floor((boxH - 46) / 21));
      lines.slice(0, maxLines).forEach((ln, idx) => {
        const txt = idx === maxLines - 1 && lines.length > maxLines ? `${ln.slice(0, -1)}…` : ln;
        ctx.fillText(txt, rx + 14, promptTop + 48 + idx * 21);
      });

      // Footer stamp
      ctx.fillStyle = '#6b7280';
      ctx.font = '400 11px "Segoe UI", sans-serif';
      ctx.fillText(`Exported ${new Date().toLocaleDateString()} · Local ComfyUI Engine`, rx, 708);

      const outBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!outBlob) throw new Error('生成展示卡失败');
      const dlUrl = URL.createObjectURL(outBlob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `AgentChat_Card_${filename.replace(/\.[^.]+$/, '')}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 3000);
      showToast('参数展示卡已导出', 'ok', 2400);
    } catch (err) {
      showToast(`导出参数卡失败：${err?.message || '未知错误'}`, 'error', 3200);
    }
  }

  let appliedModThemeKeys = [];
  function applyUserModThemeVars() {
    const rootEl = document.documentElement;
    for (const k of appliedModThemeKeys) {
      rootEl.style.removeProperty(k);
    }
    appliedModThemeKeys = [];
    const mods = Array.isArray(state.bootstrap?.userMods?.mods) ? state.bootstrap.userMods.mods : [];
    const allowed = new Set(['--panel-bg', '--panel', '--panel-2', '--text', '--muted-text', '--line', '--accent']);
    for (const mod of mods) {
      if (!mod?.enabled || !mod.themeVars) continue;
      for (const [k, v] of Object.entries(mod.themeVars)) {
        if (!allowed.has(k) || typeof v !== 'string') continue;
        rootEl.style.setProperty(k, v);
        appliedModThemeKeys.push(k);
      }
    }
  }

  function renderUserPromptMacrosBar(root) {
    const bar = $('#cs-user-macros-bar', root);
    if (!bar) return;
    const mods = Array.isArray(state.bootstrap?.userMods?.mods) ? state.bootstrap.userMods.mods : [];
    const macros = [];
    for (const mod of mods) {
      if (!mod?.enabled || !Array.isArray(mod.promptMacros)) continue;
      for (const m of mod.promptMacros) {
        macros.push({ ...m, modName: mod.name });
      }
    }
    if (!macros.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML = `<span class="cs-muted" style="font-size:10.5px;">魔改提词宏：</span>` + macros.slice(0, 12).map((m, idx) => (
      `<button type="button" class="cs-btn sm" data-user-macro-idx="${idx}" title="${esc(`${m.modName} · ${m.mode === 'prepend' ? '前置' : m.mode === 'replace' ? '替换' : '追加'}`)}">${esc(m.label)}</button>`
    )).join('');
    bar.querySelectorAll('[data-user-macro-idx]').forEach((btn) => {
      btn.onclick = () => {
        const m = macros[Number(btn.dataset.userMacroIdx)];
        if (!m) return;
        const posEl = $('#cs-p-pos', root);
        const negEl = $('#cs-p-neg', root);
        const applyField = (el, text) => {
          if (!el || !text) return;
          const cur = el.value.trim();
          if (m.mode === 'replace') el.value = text;
          else if (m.mode === 'prepend') el.value = cur ? `${text}, ${cur}` : text;
          else el.value = cur ? `${cur}, ${text}` : text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        applyField(posEl, m.positive);
        applyField(negEl, m.negative);
        showToast(`已应用提词宏「${m.label}」`, 'ok', 1800);
      };
    });
  }

  function openExtensionsCenterModal() {
    let activeTab = 'plaza';
    let builtinExts = Array.isArray(state.bootstrap?.extensions) ? state.bootstrap.extensions : [];
    let userModsState = state.bootstrap?.userMods || { extensionsDir: '', mods: [], errors: [] };
    let catalogItems = [];
    let showImportBox = false;

    showModalContent(`
      <div class="cs-modal-head">
        <h3>扩展与魔改广场</h3>
        <button type="button" class="cs-btn sm icon-only" id="cs-modal-x">${csIcon('x', 14)}</button>
      </div>
      <div class="cs-modal-body" style="display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="cs-btn sm primary" id="cs-ext-tab-plaza">魔改广场</button>
            <button type="button" class="cs-btn sm" id="cs-ext-tab-mods">已装魔改包 (<span id="cs-ext-mod-cnt">${(userModsState.mods || []).length}</span>)</button>
            <button type="button" class="cs-btn sm" id="cs-ext-tab-builtin">内置扩展</button>
          </div>
          <div style="display:flex;gap:6px;" id="cs-ext-mod-actions">
            <button type="button" class="cs-btn sm" id="cs-ext-import-toggle" title="粘贴群友分享的 .ext.json 文本一键安装">导入分享包</button>
            <button type="button" class="cs-btn sm" id="cs-ext-reload-mods">重新扫描</button>
          </div>
        </div>
        <div id="cs-ext-import-box" hidden style="padding:9px 10px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));display:flex;flex-direction:column;gap:7px;">
          <div style="font-size:11.5px;color:var(--muted-text, #949494);">粘贴任意合法的 <code>.ext.json</code> 声明式魔改包内容，点安装自动校验并立即热生效：</div>
          <textarea id="cs-ext-import-ta" rows="5" placeholder='{"manifestVersion":1,"id":"my-pack","name":"自定义提词包","promptMacros":[...]}' style="width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;background:var(--panel-bg, #202020);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-family:monospace;font-size:11.5px;resize:vertical;"></textarea>
          <div style="display:flex;justify-content:flex-end;gap:6px;">
            <button type="button" class="cs-btn sm" id="cs-ext-import-cancel">取消</button>
            <button type="button" class="cs-btn sm primary" id="cs-ext-import-run">校验并一键安装</button>
          </div>
        </div>
        <div id="cs-ext-dir-bar" style="padding:7px 10px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;">
          <div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-text, #949494);">
            <span>魔改包目录：</span><code id="cs-ext-dir-path" style="color:var(--text, #ededed);">${esc(userModsState.extensionsDir || '加载中…')}</code>
          </div>
          <button type="button" class="cs-btn sm" id="cs-ext-copy-dir" style="flex-shrink:0;">复制路径</button>
        </div>
        <div id="cs-ext-list" style="display:flex;flex-direction:column;gap:7px;max-height:370px;overflow-y:auto;"></div>
      </div>
      <div class="cs-modal-foot" style="justify-content:space-between;">
        <span class="cs-muted" style="font-size:11px;">纯声明式 .ext.json（零任意代码执行），安全支持自定义提词宏、Alt+1 指令与主题变量。</span>
        <button type="button" class="cs-btn sm" id="cs-ext-close">关闭</button>
      </div>
    `, (modal, close) => {
      const dialogBox = $('.cs-modal', modal);
      if (dialogBox) {
        dialogBox.style.width = 'min(760px, 92vw)';
        dialogBox.style.maxWidth = '92vw';
      }
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-ext-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      const tabPlaza = $('#cs-ext-tab-plaza', modal);
      const tabMods = $('#cs-ext-tab-mods', modal);
      const tabBuiltin = $('#cs-ext-tab-builtin', modal);
      const modCntEl = $('#cs-ext-mod-cnt', modal);
      const modActions = $('#cs-ext-mod-actions', modal);
      const importBox = $('#cs-ext-import-box', modal);
      const importTa = $('#cs-ext-import-ta', modal);
      const dirBar = $('#cs-ext-dir-bar', modal);
      const dirPathEl = $('#cs-ext-dir-path', modal);
      const listEl = $('#cs-ext-list', modal);

      const syncModState = (res) => {
        if (!res) return;
        if (Array.isArray(res.mods)) {
          userModsState = { extensionsDir: res.extensionsDir || userModsState.extensionsDir || '', mods: res.mods, errors: res.errors || [] };
          if (state.bootstrap) state.bootstrap.userMods = userModsState;
        }
        if (Array.isArray(res.catalog)) catalogItems = res.catalog;
        applyUserModThemeVars();
      };

      const renderBadges = (m) => {
        const macroCnt = Array.isArray(m.promptMacros) ? m.promptMacros.length : 0;
        const cmdCnt = Array.isArray(m.quickCommands) ? m.quickCommands.length : 0;
        const themeCnt = m.themeVars ? Object.keys(m.themeVars).length : 0;
        return `
          <div style="margin-top:6px;display:flex;gap:5px;flex-wrap:wrap;">
            ${macroCnt ? `<span style="font-size:10.5px;padding:1px 6px;border-radius:5px;background:rgba(70,191,114,0.12);color:#63d28b;border:1px solid rgba(70,191,114,0.28);">提词宏 ×${macroCnt}</span>` : ''}
            ${cmdCnt ? `<span style="font-size:10.5px;padding:1px 6px;border-radius:5px;background:rgba(255,255,255,0.06);color:var(--text, #ededed);border:1px solid var(--line, rgba(255,255,255,0.10));">Alt+1 指令 ×${cmdCnt}</span>` : ''}
            ${themeCnt ? `<span style="font-size:10.5px;padding:1px 6px;border-radius:5px;background:rgba(212,163,89,0.12);color:#e2be82;border:1px solid rgba(212,163,89,0.28);">主题变量 ×${themeCnt}</span>` : ''}
          </div>
        `;
      };

      const render = () => {
        tabPlaza.classList.toggle('primary', activeTab === 'plaza');
        tabMods.classList.toggle('primary', activeTab === 'mods');
        tabBuiltin.classList.toggle('primary', activeTab === 'builtin');
        if (modCntEl) modCntEl.textContent = String((userModsState.mods || []).length);
        modActions.style.display = activeTab === 'builtin' ? 'none' : 'flex';
        dirBar.style.display = activeTab === 'mods' ? 'flex' : 'none';
        importBox.hidden = !showImportBox || activeTab === 'builtin';
        if (dirPathEl) dirPathEl.textContent = userModsState.extensionsDir || '尚未检测到本机目录';

        if (activeTab === 'plaza') {
          if (!catalogItems.length) {
            listEl.innerHTML = '<div style="padding:20px;text-align:center;color:var(--muted-text, #949494);font-size:12px;">正在加载魔改广场…</div>';
            return;
          }
          const installedIds = new Set((userModsState.mods || []).map((m) => m.id));
          listEl.innerHTML = catalogItems.map((item) => {
            const installed = installedIds.has(item.id);
            return `
              <div style="padding:10px 12px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
                <div style="min-width:0;flex:1;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <b style="font-size:13px;color:var(--text, #ededed);">${esc(item.name)}</b>
                    <span style="font-size:10.5px;padding:1px 6px;border-radius:99px;background:rgba(255,255,255,0.06);color:var(--muted-text, #949494);">v${esc(item.version)}</span>
                    <span style="font-size:10.5px;color:var(--muted-text, #949494);">by ${esc(item.author)}</span>
                  </div>
                  <div style="margin-top:4px;font-size:11.5px;color:var(--muted-text, #949494);line-height:1.45;">${esc(item.description || '')}</div>
                  ${renderBadges(item)}
                </div>
                <button type="button" class="cs-btn sm ${installed ? '' : 'primary'}" data-plaza-install="${esc(item.id)}" style="flex-shrink:0;">${installed ? '✓ 已安装（重装）' : '一键安装'}</button>
              </div>
            `;
          }).join('');
          listEl.querySelectorAll('[data-plaza-install]').forEach((b) => {
            b.onclick = async () => {
              const cid = b.dataset.plazaInstall;
              b.disabled = true;
              try {
                const res = await comfyApi('/api/collab/comfy/user-mods/install', { method: 'POST', body: JSON.stringify({ catalogId: cid }) });
                syncModState(res);
                render();
                renderBody();
                showToast(`已安装并启用「${cid}」`, 'ok', 2200);
              } catch (err) {
                showToast(err?.message || '安装失败', 'error');
              } finally {
                b.disabled = false;
              }
            };
          });
        } else if (activeTab === 'mods') {
          const mods = Array.isArray(userModsState.mods) ? userModsState.mods : [];
          const errs = Array.isArray(userModsState.errors) ? userModsState.errors : [];
          const parts = [];
          if (!mods.length && !errs.length) {
            parts.push(`<div style="padding:20px 12px;text-align:center;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));color:var(--muted-text, #949494);font-size:12px;">
              还没有已安装的本机魔改包。切到 <b>「魔改广场」</b> 一键安装官方合集，或点右上角 <b>「导入分享包」</b> 粘贴群友分享的 JSON！
            </div>`);
          }
          mods.forEach((m) => {
            parts.push(`
              <div style="padding:10px 12px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
                <div style="min-width:0;flex:1;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <b style="font-size:13px;color:var(--text, #ededed);">${esc(m.name)}</b>
                    <span style="font-size:10.5px;padding:1px 6px;border-radius:99px;background:rgba(255,255,255,0.06);color:var(--muted-text, #949494);">v${esc(m.version)}</span>
                    <span style="font-size:10.5px;color:var(--muted-text, #949494);">by ${esc(m.author)} · ${esc(m.fileName)}</span>
                  </div>
                  ${m.description ? `<div style="margin-top:4px;font-size:11.5px;color:var(--muted-text, #949494);line-height:1.45;">${esc(m.description)}</div>` : ''}
                  ${renderBadges(m)}
                </div>
                <div style="display:flex;gap:5px;flex-shrink:0;">
                  <button type="button" class="cs-btn sm" data-export-usermod="${esc(m.id)}" title="复制此魔改包 JSON 分享给群友">分享</button>
                  <button type="button" class="cs-btn sm ${m.enabled ? 'primary' : ''}" data-toggle-usermod="${esc(m.id)}" data-next-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '已启用' : '已停用'}</button>
                  <button type="button" class="cs-btn sm" data-uninstall-usermod="${esc(m.id)}" style="color:#e89595;">卸载</button>
                </div>
              </div>
            `);
          });
          errs.forEach((er) => {
            parts.push(`<div style="padding:8px 10px;border-radius:7px;background:rgba(217,107,107,0.10);border:1px solid rgba(217,107,107,0.30);font-size:11.5px;color:#e89595;"><b>${esc(er.fileName)}</b>：${esc(er.error)}</div>`);
          });
          listEl.innerHTML = parts.join('');
          listEl.querySelectorAll('[data-export-usermod]').forEach((b) => {
            b.onclick = async () => {
              const mod = (userModsState.mods || []).find((x) => x.id === b.dataset.exportUsermod);
              if (!mod) return;
              const clean = {
                manifestVersion: 1,
                id: mod.id,
                name: mod.name,
                version: mod.version,
                author: mod.author,
                description: mod.description,
                promptMacros: mod.promptMacros || [],
                quickCommands: mod.quickCommands || [],
                ...(mod.themeVars && Object.keys(mod.themeVars).length ? { themeVars: mod.themeVars } : {}),
              };
              try {
                await navigator.clipboard.writeText(JSON.stringify(clean, null, 2));
                showToast(`已复制「${mod.name}」JSON，可直接发给群友导入`, 'ok', 2400);
              } catch {}
            };
          });
          listEl.querySelectorAll('[data-toggle-usermod]').forEach((b) => {
            b.onclick = async () => {
              const id = b.dataset.toggleUsermod;
              const enabled = b.dataset.nextEnabled === '1';
              b.disabled = true;
              try {
                const res = await comfyApi('/api/collab/comfy/user-mods/toggle', { method: 'POST', body: JSON.stringify({ id, enabled }) });
                syncModState(res);
                render();
                renderBody();
                showToast(enabled ? '魔改包已启用' : '魔改包已停用', 'ok', 1800);
              } catch (err) {
                showToast(err?.message || '切换失败', 'error');
              } finally {
                b.disabled = false;
              }
            };
          });
          listEl.querySelectorAll('[data-uninstall-usermod]').forEach((b) => {
            b.onclick = async () => {
              const id = b.dataset.uninstallUsermod;
              if (!window.confirm(`确定卸载本机魔改包「${id}」吗？`)) return;
              b.disabled = true;
              try {
                const res = await comfyApi('/api/collab/comfy/user-mods/uninstall', { method: 'POST', body: JSON.stringify({ id }) });
                syncModState(res);
                render();
                renderBody();
                showToast(`已卸载「${id}」`, 'ok', 2000);
              } catch (err) {
                showToast(err?.message || '卸载失败', 'error');
              } finally {
                b.disabled = false;
              }
            };
          });
        } else {
          if (!builtinExts.length) {
            listEl.innerHTML = '<div style="padding:18px;text-align:center;color:var(--muted-text, #949494);font-size:12px;">暂无内置扩展</div>';
            return;
          }
          listEl.innerHTML = builtinExts.map((ext) => {
            const on = ext.lifecycleState !== 'disabled' && ext.enabled !== false;
            return `
              <div style="padding:10px 12px;border-radius:8px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));display:flex;align-items:flex-start;justify-content:space-between;gap:12px;">
                <div style="min-width:0;flex:1;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <b style="font-size:13px;color:var(--text, #ededed);">${esc(ext.name || ext.id)}</b>
                    <span style="font-size:10.5px;padding:1px 6px;border-radius:99px;background:rgba(255,255,255,0.06);color:var(--muted-text, #949494);">v${esc(ext.version || '1.0.0')}</span>
                    <span style="font-size:10.5px;color:var(--muted-text, #949494);">${esc(ext.id)}</span>
                  </div>
                  <div style="margin-top:4px;font-size:11.5px;color:var(--muted-text, #949494);line-height:1.45;">${esc(ext.description || '')}</div>
                </div>
                <button type="button" class="cs-btn sm ${on ? 'primary' : ''}" data-toggle-builtin="${esc(ext.id)}" data-next-on="${on ? '0' : '1'}" style="flex-shrink:0;">${on ? '已启用' : '已禁用'}</button>
              </div>
            `;
          }).join('');
          listEl.querySelectorAll('[data-toggle-builtin]').forEach((b) => {
            b.onclick = async () => {
              const id = b.dataset.toggleBuiltin;
              const enabled = b.dataset.nextOn === '1';
              b.disabled = true;
              try {
                const res = await comfyApi(`/api/collab/comfy/extensions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ enabled }) });
                if (Array.isArray(res?.extensions)) {
                  builtinExts = res.extensions;
                  if (state.bootstrap) state.bootstrap.extensions = builtinExts;
                }
                render();
                updateHeaderPills();
                showToast(enabled ? '扩展已启用' : '扩展已禁用', 'ok', 1800);
              } catch (err) {
                showToast(err?.message || '操作失败', 'error');
              } finally {
                b.disabled = false;
              }
            };
          });
        }
      };

      tabPlaza.onclick = () => { activeTab = 'plaza'; render(); };
      tabMods.onclick = () => { activeTab = 'mods'; render(); };
      tabBuiltin.onclick = () => { activeTab = 'builtin'; render(); };
      $('#cs-ext-import-toggle', modal).onclick = () => { showImportBox = !showImportBox; render(); if (showImportBox) importTa?.focus(); };
      $('#cs-ext-import-cancel', modal).onclick = () => { showImportBox = false; render(); };
      $('#cs-ext-import-run', modal).onclick = async () => {
        const rawText = String(importTa?.value || '').trim();
        if (!rawText) { showToast('请先粘贴魔改包 JSON 内容', 'warn', 2000); return; }
        let parsed;
        try { parsed = JSON.parse(rawText); } catch { showToast('JSON 格式有误，请检查括号与引号', 'error', 2400); return; }
        try {
          const res = await comfyApi('/api/collab/comfy/user-mods/install', { method: 'POST', body: JSON.stringify({ pack: parsed }) });
          syncModState(res);
          showImportBox = false;
          if (importTa) importTa.value = '';
          activeTab = 'mods';
          render();
          renderBody();
          showToast(`已导入并启用魔改包「${res.installedId || parsed.id}」`, 'ok', 2400);
        } catch (err) {
          showToast(err?.message || '导入失败', 'error', 2800);
        }
      };
      $('#cs-ext-copy-dir', modal).onclick = async () => {
        if (!userModsState.extensionsDir) return;
        try { await navigator.clipboard.writeText(userModsState.extensionsDir); showToast('已复制魔改包目录路径', 'ok', 1800); } catch {}
      };
      $('#cs-ext-reload-mods', modal).onclick = async () => {
        try {
          const res = await comfyApi('/api/collab/comfy/user-mods/reload', { method: 'POST', body: '{}' });
          syncModState(res);
          render();
          renderBody();
          showToast(`扫描完成：共加载 ${userModsState.mods.length} 个魔改包`, 'ok', 2200);
        } catch (err) {
          showToast(err?.message || '扫描失败', 'error');
        }
      };

      render();
      Promise.all([
        comfyApi('/api/collab/comfy/extensions').catch(() => null),
        comfyApi('/api/collab/comfy/user-mods/catalog').catch(() => null),
      ]).then(([extRes, catRes]) => {
        if (!modal.isConnected) return;
        if (Array.isArray(extRes?.extensions)) {
          builtinExts = extRes.extensions;
          if (state.bootstrap) state.bootstrap.extensions = builtinExts;
        }
        if (catRes) syncModState(catRes);
        render();
      });
    });
  }

  const STARRED_STORAGE_KEY = 'agent-chat-comfy-starred-v1';
  const TRIAGE_STORAGE_KEY = 'agent-chat-comfy-triage-v1';
  function loadStarredSet() {
    try {
      const raw = JSON.parse(localStorage.getItem(STARRED_STORAGE_KEY) || '[]');
      return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }
  function saveStarredSet(set) {
    try { localStorage.setItem(STARRED_STORAGE_KEY, JSON.stringify([...set].slice(0, 1000))); } catch {}
  }
  function loadTriageScores() {
    try {
      const raw = JSON.parse(localStorage.getItem(TRIAGE_STORAGE_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }
  function saveTriageScores(map) {
    try {
      const entries = Object.entries(map).slice(-600);
      localStorage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  }
  // Gallery, compare and scoring must use the same authenticated, epoch-aware
  // queue as the workbench. Object URLs belong to the shared cache.
  async function bindGalleryImage(img, url) {
    const request = Symbol();
    img._galleryRequest = request;
    img.onerror = null;
    img.removeAttribute('src');
    if (!img.dataset.galPreview) img.style.pointerEvents = 'none';
    img.alt = '正在加载…';
    const blob = await fetchBlobUrl(url, img);
    if (!img.isConnected || img._galleryRequest !== request) return;
    const failed = () => {
      if (img._galleryRequest !== request || !img.isConnected) return;
      if (blob && state.objectUrls.get(url) === blob) {
        state.objectUrls.delete(url);
        URL.revokeObjectURL(blob);
      }
      img.onerror = null;
      img.removeAttribute('src');
      img.alt = '图片未载入，点击重试';
      img.style.pointerEvents = 'auto';
      img.dataset.galRetry = '1';
    };
    if (!blob) return failed();
    img.onerror = failed;
    img.alt = img.dataset.galPreview || '成品对比';
    img.src = blob;
  }

  async function scoreImageLocally(url, modal) {
    const objUrl = await fetchBlobUrl(url, modal);
    if (!objUrl || !modal.isConnected) return null;
    const img = new Image();
    img.src = objUrl;
    await img.decode();
    const S = 96;
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, S, S);
    const { data } = ctx.getImageData(0, 0, S, S);
    const luma = new Float32Array(S * S);
    let sumL = 0;
    let sumSat = 0;
    for (let i = 0; i < S * S; i += 1) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      luma[i] = y;
      sumL += y;
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      sumSat += mx > 0 ? (mx - mn) / mx : 0;
    }
    const meanL = sumL / (S * S);
    let varL = 0;
    for (let i = 0; i < S * S; i += 1) {
      const d = luma[i] - meanL;
      varL += d * d;
    }
    const contrastStd = Math.sqrt(varL / (S * S));
    // Laplacian sharpness score
    let lapSum = 0;
    let lapCnt = 0;
    for (let y = 1; y < S - 1; y += 1) {
      for (let x = 1; x < S - 1; x += 1) {
        const idx = y * S + x;
        const lap = Math.abs(4 * luma[idx] - luma[idx - 1] - luma[idx + 1] - luma[idx - S] - luma[idx + S]);
        lapSum += lap;
        lapCnt += 1;
      }
    }
    const sharpMean = lapSum / Math.max(1, lapCnt);
    const satMean = sumSat / (S * S);
    // Exposure penalty for near-black or blown-out frames
    const expoPenalty = (meanL < 22 || meanL > 236) ? 35 : (meanL < 38 || meanL > 220) ? 14 : 0;
    const sharpScore = Math.min(50, (sharpMean / 24) * 50);
    const contrastScore = Math.min(30, (contrastStd / 58) * 30);
    const colorScore = Math.min(20, (satMean / 0.42) * 20);
    return Math.max(5, Math.min(99, Math.round(sharpScore + contrastScore + colorScore - expoPenalty)));
  }

  async function shareOutputToChat(filename, jobId = '') {
    try {
      const rec = findOutputRecord(jobId, filename);
      const output = rec?.output || { filename, url: `/api/collab/comfy/outputs/${encodeURIComponent(filename)}` };
      const job = rec?.job || (state.bootstrap?.jobs || []).find((j) => j.id === jobId) || null;
      const wf = (state.bootstrap?.workflows || []).find((w) => w.id === (job?.workflowId || state.selectedWorkflowId)) || null;
      const imgUrl = output.url || `/api/collab/comfy/outputs/${encodeURIComponent(filename)}`;

      const mediaInput = document.getElementById('media-input');
      const textInput = document.getElementById('text');
      if (!mediaInput || !textInput) {
        showToast('请先进入任意群聊或私聊窗口再分享作品', 'warn', 2600);
        return;
      }

      showToast('正在准备成品与咒语卡片…', 'info', 1600);
      const resp = await fetch(imgUrl, { credentials: 'include' });
      if (!resp.ok) throw new Error('无法读取成品图片');
      const blob = await resp.blob();
      const file = new File([blob], filename, { type: blob.type || 'image/png' });

      const p = job?.params || wf?.params || {};
      const wfName = String(job?.workflowName || wf?.name || 'ComfyUI').trim();
      const seedVal = output.seed ?? p.seed ?? '';
      const stepsVal = p.steps ?? '';
      const cfgVal = p.cfg ?? '';
      const posTxt = String(output.positive || p.positive || '').replace(/\r?\n+/g, ' ').trim().slice(0, 600);
      const negTxt = String(output.negative || p.negative || '').replace(/\r?\n+/g, ' ').trim().slice(0, 260);

      const metaParts = [
        seedVal !== '' ? `Seed: ${seedVal}` : '',
        stepsVal !== '' ? `Steps: ${stepsVal}` : '',
        cfgVal !== '' ? `CFG: ${cfgVal}` : '',
      ].filter(Boolean);
      const lines = [
        `🎨 作品分享 · ${wfName}`,
        metaParts.length ? metaParts.join(' | ') : '',
        posTxt ? `正向: ${posTxt}` : '',
        negTxt ? `负向: ${negTxt}` : '',
      ].filter(Boolean);

      closeStudio({ clearWorkspaceFlag: true });
      setTimeout(() => {
        try {
          const dt = new DataTransfer();
          dt.items.add(file);
          mediaInput.files = dt.files;
          mediaInput.dispatchEvent(new Event('change', { bubbles: true }));
        } catch {}
        textInput.value = lines.join('\n');
        textInput.dispatchEvent(new Event('input', { bubbles: true }));
        textInput.focus();
      }, 120);
    } catch (err) {
      showToast(`发送到聊天失败：${err?.message || '未知错误'}`, 'error', 2800);
    }
  }

  function openMasonryGalleryModal() {
    let observer;
    let page = 0;
    const pageSize = 48;
    const starred = loadStarredSet();
    const scores = loadTriageScores();
    const allItems = [];
    const seen = new Set();
    const wfMap = new Map();
    for (const j of (state.bootstrap?.jobs || [])) {
      if (j.status !== 'completed' || !Array.isArray(j.outputs)) continue;
      if (j.workflowId && j.workflowName) wfMap.set(j.workflowId, j.workflowName);
      for (const o of j.outputs) {
        if (!o?.filename || o.kind === 'video' || seen.has(o.filename)) continue;
        seen.add(o.filename);
        allItems.push({
          filename: o.filename,
          url: `/api/collab/comfy/outputs/${encodeURIComponent(o.filename)}`,
          jobId: j.id,
          wfId: j.workflowId || '',
          wfName: j.workflowName || '未命名工作流',
          seed: o.seed ?? j.params?.seed ?? '',
          positive: String(o.positive || j.params?.positive || ''),
        });
      }
    }

    let filterQ = '';
    let filterWf = '';
    let onlyStarred = false;
    let hideLowScore = false;
    let sortByScore = false;
    let triaging = false;

    showModalContent(`
      <div class="cs-modal-head">
        <h3>瀑布流作品墙 · 自动初筛捞金</h3>
        <button type="button" class="cs-btn sm icon-only" id="cs-modal-x">${csIcon('x', 14)}</button>
      </div>
      <div class="cs-modal-body" style="display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
          <input id="cs-gal-q" type="text" placeholder="按提示词、文件名或 Seed 筛选…" style="flex:1;min-width:160px;padding:6px 10px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-size:12px;outline:none;">
          <select id="cs-gal-wf" style="padding:6px 10px;border-radius:7px;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.10));color:var(--text, #ededed);font-size:12px;">
            <option value="">全部工作流 (${allItems.length})</option>
            ${[...wfMap.entries()].map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('')}
          </select>
          <button type="button" class="cs-btn sm" id="cs-gal-triage" title="本地快速评估清晰度、曝光与色彩对比度，自动把 ≥75 分精品打星标并置顶">⚡ 自动初筛</button>
          <button type="button" class="cs-btn sm" id="cs-gal-sort-score" title="按初筛质量分从高到低排序">按评分</button>
          <button type="button" class="cs-btn sm" id="cs-gal-hide-low" title="折叠隐藏初筛低于 50 分的疑似糊图/过曝图">隐藏低分</button>
          <button type="button" class="cs-btn sm" id="cs-gal-star-filter">★ 星标 (<span id="cs-gal-star-cnt">${starred.size}</span>)</button>
        </div>
        <div id="cs-gal-pages" style="display:flex;gap:8px;align-items:center;justify-content:center">
          <button type="button" class="cs-btn sm" id="cs-gal-prev">上一页</button>
          <span id="cs-gal-page"></span>
          <button type="button" class="cs-btn sm" id="cs-gal-next">下一页</button>
        </div>
        <div id="cs-gal-grid" style="max-height:66vh;overflow-y:auto;padding-right:4px;"></div>
      </div>
      <div class="cs-modal-foot" style="justify-content:space-between;">
        <span id="cs-gal-summary" class="cs-muted" style="font-size:11.5px;">共 ${allItems.length} 张成品</span>
        <button type="button" class="cs-btn sm" id="cs-gal-close">关闭</button>
      </div>
    `, (modal, close) => {
      const dialogBox = $('.cs-modal', modal);
      if (dialogBox) {
        dialogBox.style.width = 'min(1040px, 94vw)';
        dialogBox.style.maxWidth = '94vw';
      }
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-gal-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      const qInput = $('#cs-gal-q', modal);
      const wfSelect = $('#cs-gal-wf', modal);
      const triageBtn = $('#cs-gal-triage', modal);
      const sortScoreBtn = $('#cs-gal-sort-score', modal);
      const hideLowBtn = $('#cs-gal-hide-low', modal);
      const starFilterBtn = $('#cs-gal-star-filter', modal);
      const starCntEl = $('#cs-gal-star-cnt', modal);
      const gridEl = $('#cs-gal-grid', modal);
      const summaryEl = $('#cs-gal-summary', modal);

      const prev = $('#cs-gal-prev', modal);
      const next = $('#cs-gal-next', modal);
      if (window.IntersectionObserver) {
        observer = new IntersectionObserver(entries => {
          for (const {target, isIntersecting} of entries) {
            if (!isIntersecting || !target.isConnected) continue;
            observer.unobserve(target);
            bindGalleryImage(target, target.dataset.galSrc);
          }
        }, {root:gridEl, rootMargin:'300px 0px'});
      }
      prev.onclick = () => { page--; render(); gridEl.scrollTop = 0; };
      next.onclick = () => { page++; render(); gridEl.scrollTop = 0; };
      const render = () => {
        observer?.disconnect();
        starFilterBtn.classList.toggle('primary', onlyStarred);
        sortScoreBtn.classList.toggle('primary', sortByScore);
        hideLowBtn.classList.toggle('primary', hideLowScore);
        if (starCntEl) starCntEl.textContent = String(starred.size);
        const kw = filterQ.trim().toLowerCase();
        let list = allItems.filter((item) => {
          if (onlyStarred && !starred.has(item.filename)) return false;
          if (filterWf && item.wfId !== filterWf) return false;
          if (hideLowScore && typeof scores[item.filename] === 'number' && scores[item.filename] < 50) return false;
          if (kw) {
            const hay = `${item.filename} ${item.wfName} ${item.seed} ${item.positive}`.toLowerCase();
            if (!hay.includes(kw)) return false;
          }
          return true;
        });
        if (sortByScore) {
          list = list.slice().sort((a, b) => (scores[b.filename] ?? -1) - (scores[a.filename] ?? -1));
        }
        const pages = Math.max(1, Math.ceil(list.length / pageSize));
        page = Math.max(0, Math.min(page, pages - 1));
        $('#cs-gal-pages', modal).style.display = pages > 1 ? 'flex' : 'none';
        $('#cs-gal-page', modal).textContent = (page + 1) + ' / ' + pages;
        prev.disabled = page === 0;
        next.disabled = page === pages - 1;
        const scoredCount = allItems.filter((x) => typeof scores[x.filename] === 'number').length;
        if (summaryEl) summaryEl.textContent = `匹配 ${list.length} / ${allItems.length} 张 · 已星标 ${starred.size} 张${scoredCount ? ` · 已初筛 ${scoredCount} 张` : ''}`;
        if (!list.length) {
          gridEl.innerHTML = `<div style="padding:36px 12px;text-align:center;color:var(--muted-text, #949494);font-size:12.5px;">${onlyStarred ? '还没有星标收藏的成品，点击任意图片右上角 ★ 或点「⚡ 自动初筛」即可加入精选。' : '没有符合筛选条件的成品图片。'}</div>`;
          return;
        }
        const cols = window.innerWidth >= 960 ? 4 : window.innerWidth >= 680 ? 3 : 2;
        gridEl.innerHTML = `<div style="column-count:${cols};column-gap:10px;">` + list.slice(page * pageSize, (page + 1) * pageSize).map((item) => {
          const isStar = starred.has(item.filename);
          const sc = scores[item.filename];
          const scBadge = typeof sc === 'number'
            ? `<span style="position:absolute;top:7px;left:7px;z-index:2;padding:2px 6px;border-radius:99px;font-size:10.5px;font-weight:600;background:rgba(20,20,20,0.78);border:1px solid ${sc >= 75 ? 'rgba(70,191,114,0.45)' : sc < 50 ? 'rgba(212,163,89,0.45)' : 'rgba(255,255,255,0.16)'};color:${sc >= 75 ? '#63d28b' : sc < 50 ? '#e2be82' : '#d1d5db'};">${sc}分</span>`
            : '';
          return `
            <div style="break-inside:avoid;margin-bottom:10px;border-radius:9px;overflow:hidden;background:var(--panel, #2b2b2b);border:1px solid var(--line, rgba(255,255,255,0.08));position:relative;">
              ${scBadge}
              <button type="button" data-gal-star="${esc(item.filename)}" title="${isStar ? '取消星标' : '星标精选'}" style="position:absolute;top:7px;right:7px;z-index:2;width:26px;height:26px;border-radius:99px;border:1px solid rgba(255,255,255,0.16);background:rgba(20,20,20,0.72);color:${isStar ? '#e2be82' : '#d1d5db'};font-size:13px;cursor:pointer;display:flex;align-items:center;justify-content:center;">${isStar ? '★' : '☆'}</button>
              <img data-gal-src="${esc(item.url)}" decoding="async" alt="${esc(item.filename)}" data-gal-preview="${esc(item.filename)}" style="width:100%;min-height:140px;display:block;cursor:pointer;background:#161616;">
              <div style="padding:7px 8px;display:flex;flex-direction:column;gap:5px;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--muted-text, #949494);">
                  <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(item.wfName)}</span>
                  ${item.seed !== '' ? `<span style="flex-shrink:0;font-family:monospace;">#${esc(String(item.seed).slice(-6))}</span>` : ''}
                </div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">
                  <button type="button" class="cs-btn sm" data-gal-share="${esc(item.filename)}" data-gal-job="${esc(item.jobId)}" style="flex:1;justify-content:center;font-size:10.5px;padding:3px 6px;">发到聊天</button>
                  <button type="button" class="cs-btn sm" data-gal-card="${esc(item.filename)}" data-gal-job="${esc(item.jobId)}" style="flex:1;justify-content:center;font-size:10.5px;padding:3px 6px;">参数卡</button>
                  <button type="button" class="cs-btn sm" data-gal-cmp="${esc(item.filename)}" style="font-size:10.5px;padding:3px 6px;">对比</button>
                </div>
              </div>
            </div>
          `;
        }).join('') + '</div>';

        gridEl.querySelectorAll('img[data-gal-src]').forEach((imgEl) => {
          if (observer) observer.observe(imgEl);
          else bindGalleryImage(imgEl, imgEl.dataset.galSrc);
        });

        gridEl.querySelectorAll('[data-gal-star]').forEach((b) => {
          b.onclick = (e) => {
            e.stopPropagation();
            const fn = b.dataset.galStar;
            if (!fn) return;
            if (starred.has(fn)) starred.delete(fn);
            else starred.add(fn);
            saveStarredSet(starred);
            render();
          };
        });
        gridEl.querySelectorAll('[data-gal-share]').forEach((b) => {
          b.onclick = (e) => { e.stopPropagation(); close(); shareOutputToChat(b.dataset.galShare, b.dataset.galJob); };
        });
        gridEl.querySelectorAll('[data-gal-card]').forEach((b) => {
          b.onclick = (e) => { e.stopPropagation(); exportShowcaseCard(b.dataset.galCard, b.dataset.galJob); };
        });
        gridEl.querySelectorAll('[data-gal-cmp]').forEach((b) => {
          b.onclick = (e) => { e.stopPropagation(); close(); openImageCompareModal(b.dataset.galCmp); };
        });
        gridEl.querySelectorAll('[data-gal-preview]').forEach((img) => {
          img.onclick = () => {
            if (img.dataset.galRetry) {
              delete img.dataset.galRetry;
              return bindGalleryImage(img, img.dataset.galSrc);
            }
            const fn = img.dataset.galPreview;
            const item = allItems.find((x) => x.filename === fn);
            if (item) { close(); openImageCompareModal(item.filename); }
          };
        });
      };

      triageBtn.onclick = async () => {
        if (triaging) return;
        const targets = allItems.slice(0, 80);
        if (!targets.length) return;
        triaging = true;
        triageBtn.disabled = true;
        let newlyStarred = 0;
        try {
          for (let i = 0; i < targets.length; i += 1) {
            if (!modal.isConnected) break;
            const item = targets[i];
            if (typeof scores[item.filename] !== 'number') {
              triageBtn.textContent = `初筛中 ${i + 1}/${targets.length}`;
              try {
                const sc = await scoreImageLocally(item.url, modal);
                if (typeof sc === 'number') scores[item.filename] = sc;
              } catch {}
            }
            if (scores[item.filename] >= 75 && !starred.has(item.filename)) {
              starred.add(item.filename);
              newlyStarred += 1;
            }
          }
          if (!modal.isConnected) return;
          const scored = targets.filter(item => typeof scores[item.filename] === 'number').length;
          saveTriageScores(scores);
          saveStarredSet(starred);
          sortByScore = true;
          render();
          showToast(`初筛完成：已评分 ${scored}/${targets.length} 张，自动星标 ${newlyStarred} 张高分精品！`, 'ok', 2800);
        } finally {
          triaging = false;
          triageBtn.disabled = false;
          triageBtn.textContent = '⚡ 自动初筛';
        }
      };

      qInput.oninput = () => { page = 0; filterQ = qInput.value; render(); };
      wfSelect.onchange = () => { page = 0; filterWf = wfSelect.value; render(); };
      sortScoreBtn.onclick = () => { sortByScore = !sortByScore; render(); };
      hideLowBtn.onclick = () => { hideLowScore = !hideLowScore; render(); };
      starFilterBtn.onclick = () => { onlyStarred = !onlyStarred; render(); };
      render();
    }, { onClose: () => observer?.disconnect() });
  }

  function openImageCompareModal(currentFilename = '') {
    const allImgs = [];
    const seen = new Set();
    for (const j of (state.bootstrap?.jobs || [])) {
      if (j.status !== 'completed' || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (!o?.filename || o.kind === 'video' || seen.has(o.filename)) continue;
        seen.add(o.filename);
        allImgs.push({
          filename: o.filename,
          url: `/api/collab/comfy/outputs/${encodeURIComponent(o.filename)}`,
          label: `${j.workflowName || '成品'} · ${o.filename}${j.seed ? ` · Seed ${j.seed}` : ''}`,
        });
      }
    }
    if (allImgs.length < 2) {
      showToast('至少需要 2 张已生成的图片成品才能进行双图卷帘对比', 'warn');
      return;
    }
    let rightIdx = Math.max(0, allImgs.findIndex((x) => x.filename === currentFilename));
    let leftIdx = rightIdx === 0 ? 1 : rightIdx - 1;
    let splitPct = 50;
    let zoom = 1;
    const ctrlStyle = 'background:#23262b;color:#e5e7eb;border:1px solid rgba(255,255,255,0.12);border-radius:7px;padding:5px 8px;font-size:11.5px;outline:none;max-width:260px;';

    showModal('双图卷帘对比（Before / After）', `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <span class="cs-muted" style="font-size:11.5px;">左侧：</span>
          <select id="cs-cmp-left" style="${ctrlStyle}">
            ${allImgs.map((img, i) => `<option value="${i}" ${i === leftIdx ? 'selected' : ''} style="background:#23262b;color:#e5e7eb;">${esc(img.label)}</option>`).join('')}
          </select>
          <span class="cs-muted" style="font-size:11.5px;margin-left:4px;">右侧：</span>
          <select id="cs-cmp-right" style="${ctrlStyle}">
            ${allImgs.map((img, i) => `<option value="${i}" ${i === rightIdx ? 'selected' : ''} style="background:#23262b;color:#e5e7eb;">${esc(img.label)}</option>`).join('')}
          </select>
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          <button type="button" class="cs-btn sm primary" data-cmp-zoom="1">1×</button>
          <button type="button" class="cs-btn sm" data-cmp-zoom="2">2×</button>
          <button type="button" class="cs-btn sm" data-cmp-zoom="3">3×</button>
        </div>
      </div>
      <div id="cs-cmp-stage" style="position:relative;width:100%;height:62vh;min-height:360px;background:#141619;border:1px solid rgba(255,255,255,0.09);border-radius:10px;overflow:hidden;user-select:none;cursor:ew-resize;touch-action:none;">
        <img id="cs-cmp-img-r" alt="右侧对比图" draggable="false" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;transform-origin:center center;transition:transform 0.2s ease;pointer-events:none;">
        <img id="cs-cmp-img-l" alt="左侧对比图" draggable="false" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;transform-origin:center center;transition:transform 0.2s ease;clip-path:inset(0 50% 0 0);pointer-events:none;">
        <div id="cs-cmp-line" style="position:absolute;top:0;bottom:0;left:50%;width:2px;background:rgba(255,255,255,0.88);box-shadow:0 0 10px rgba(0,0,0,0.75);pointer-events:none;transform:translateX(-1px);">
          <div style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:30px;height:30px;border-radius:50%;background:rgba(26,28,31,0.92);border:1.5px solid rgba(255,255,255,0.85);color:#f8fafc;display:flex;align-items:center;justify-content:center;font-size:11px;letter-spacing:1px;box-shadow:0 4px 12px rgba(0,0,0,0.5);">◄►</div>
        </div>
        <span style="position:absolute;top:8px;left:10px;padding:2px 8px;border-radius:6px;background:rgba(20,22,26,0.78);border:1px solid rgba(255,255,255,0.1);font-size:11px;color:#e5e7eb;pointer-events:none;">左图 (Before)</span>
        <span style="position:absolute;top:8px;right:10px;padding:2px 8px;border-radius:6px;background:rgba(20,22,26,0.78);border:1px solid rgba(255,255,255,0.1);font-size:11px;color:#e5e7eb;pointer-events:none;">右图 (After)</span>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px;">
        <span class="cs-muted" style="font-size:11.5px;">左右拖动滑块或按 ← / → 键微调对比；支持 2× / 3× 同步放大查细节。</span>
        <button type="button" class="cs-btn sm" id="cs-cmp-close">关闭</button>
      </div>
    `, (modal, origClose) => {
      const dialogBox = $('.cs-modal', modal);
      if (dialogBox) {
        dialogBox.style.width = 'min(940px, 94vw)';
        dialogBox.style.maxWidth = '94vw';
      }
      const stageEl = $('#cs-cmp-stage', modal);
      const imgL = $('#cs-cmp-img-l', modal);
      const imgR = $('#cs-cmp-img-r', modal);
      const lineEl = $('#cs-cmp-line', modal);

      const loadBoth = () => {
        for (const [img, idx] of [[imgL, leftIdx], [imgR, rightIdx]]) {
          const url = allImgs[idx].url;
          const load = () => {
            delete img.dataset.galRetry;
            bindGalleryImage(img, url);
          };
          img.onclick = () => { if (img.dataset.galRetry) load(); };
          load();
        }
      };
      const applySplit = (pct) => {
        splitPct = Math.max(0, Math.min(100, pct));
        imgL.style.clipPath = `inset(0 ${(100 - splitPct).toFixed(2)}% 0 0)`;
        lineEl.style.left = `${splitPct.toFixed(2)}%`;
      };
      const applyZoom = (z) => {
        zoom = z;
        const tf = `scale(${zoom})`;
        imgL.style.transform = tf;
        imgR.style.transform = tf;
        modal.querySelectorAll('[data-cmp-zoom]').forEach((b) => {
          b.classList.toggle('primary', Number(b.dataset.cmpZoom) === zoom);
        });
      };

      let dragging = false;
      const updateFromClientX = (clientX) => {
        const rect = stageEl.getBoundingClientRect();
        if (!rect.width) return;
        applySplit(((clientX - rect.left) / rect.width) * 100);
      };
      stageEl.onpointerdown = (ev) => {
        dragging = true;
        stageEl.setPointerCapture?.(ev.pointerId);
        updateFromClientX(ev.clientX);
      };
      stageEl.onpointermove = (ev) => { if (dragging) updateFromClientX(ev.clientX); };
      stageEl.onpointerup = () => { dragging = false; };
      stageEl.onpointercancel = () => { dragging = false; };

      const onKey = (ev) => {
        if (ev.key === 'ArrowLeft') { ev.preventDefault(); applySplit(splitPct - 2); }
        else if (ev.key === 'ArrowRight') { ev.preventDefault(); applySplit(splitPct + 2); }
      };
      document.addEventListener('keydown', onKey);
      const close = () => {
        document.removeEventListener('keydown', onKey);
        origClose();
      };
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-cmp-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      $('#cs-cmp-left', modal).onchange = (ev) => { leftIdx = Number(ev.target.value) || 0; loadBoth(); };
      $('#cs-cmp-right', modal).onchange = (ev) => { rightIdx = Number(ev.target.value) || 0; loadBoth(); };
      modal.querySelectorAll('[data-cmp-zoom]').forEach((b) => {
        b.onclick = () => applyZoom(Number(b.dataset.cmpZoom) || 1);
      });
      loadBoth();
      applySplit(50);
    }, true);
  }

  function parsePngTextChunks(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== sig[i]) return null;
    }
    const view = new DataView(arrayBuffer);
    const dec = new TextDecoder('utf-8');
    const chunks = {};
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = view.getUint32(offset, false);
      const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
      const dataStart = offset + 8;
      const dataEnd = dataStart + len;
      if (dataEnd > bytes.length) break;
      if (type === 'tEXt' || type === 'iTXt') {
        const slice = bytes.subarray(dataStart, dataEnd);
        const nulIdx = slice.indexOf(0);
        if (nulIdx > 0) {
          const key = dec.decode(slice.subarray(0, nulIdx));
          let val = '';
          if (type === 'tEXt') {
            val = dec.decode(slice.subarray(nulIdx + 1));
          } else {
            // iTXt: keyword \0 compressionFlag(1) compressionMethod(1) langTag \0 translatedKey \0 text
            const compFlag = slice[nulIdx + 1];
            if (compFlag === 0) {
              let p = nulIdx + 3;
              const n1 = slice.indexOf(0, p);
              if (n1 >= 0) {
                const n2 = slice.indexOf(0, n1 + 1);
                if (n2 >= 0) val = dec.decode(slice.subarray(n2 + 1));
              }
            }
          }
          if (key && val) chunks[key] = val;
        }
      }
      offset = dataEnd + 4;
      if (type === 'IEND') break;
    }
    return chunks;
  }

  function extractGenerationMetaFromPngChunks(chunks = {}) {
    const out = { format: '', positive: '', negative: '', model: '', loras: [], seed: '', steps: '', cfg: '', sampler: '', size: '' };
    if (chunks.prompt) {
      try {
        const graph = JSON.parse(chunks.prompt);
        if (graph && typeof graph === 'object') {
          out.format = 'ComfyUI';
          const texts = [];
          const ksamplers = [];
          for (const node of Object.values(graph)) {
            if (!node || typeof node !== 'object') continue;
            const ct = String(node.class_type || '');
            const inp = node.inputs || {};
            if (/CLIPTextEncode/i.test(ct) && typeof inp.text === 'string' && inp.text.trim()) {
              texts.push({ title: String(node._meta?.title || ''), text: inp.text.trim() });
            }
            if (/CheckpointLoader|UNETLoader|DiffusionModelLoader/i.test(ct)) {
              const m = inp.ckpt_name || inp.unet_name || inp.model_name;
              if (typeof m === 'string' && m && !out.model) out.model = m;
            }
            if (/LoraLoader/i.test(ct) && typeof inp.lora_name === 'string' && inp.lora_name) {
              const st = inp.strength_model ?? inp.strength ?? '';
              out.loras.push(`${inp.lora_name}${st !== '' ? ` (${st})` : ''}`);
            }
            if (/KSampler/i.test(ct)) {
              ksamplers.push(inp);
            }
            if (/Empty.*Latent/i.test(ct) && inp.width && inp.height && !out.size) {
              out.size = `${inp.width}×${inp.height}`;
            }
          }
          if (ksamplers.length) {
            // Prefer primary pass KSampler (denoise >= 0.99, highest steps) rather than Hires/3rd-pass refine KSampler
            ksamplers.sort((a, b) => {
              const ad = Number(a.denoise ?? 1) >= 0.99 ? 1 : 0;
              const bd = Number(b.denoise ?? 1) >= 0.99 ? 1 : 0;
              if (bd !== ad) return bd - ad;
              return (Number(b.steps) || 0) - (Number(a.steps) || 0);
            });
            const primary = ksamplers[0];
            if (primary.seed !== undefined && !Array.isArray(primary.seed)) out.seed = String(primary.seed);
            if (primary.steps !== undefined && !Array.isArray(primary.steps)) out.steps = String(primary.steps);
            if (primary.cfg !== undefined && !Array.isArray(primary.cfg)) out.cfg = String(primary.cfg);
            if (typeof primary.sampler_name === 'string') out.sampler = primary.sampler_name;
          }
          const negNode = texts.find((t) => /neg|负向|反向/i.test(t.title) || /worst quality|low quality|bad anatomy/i.test(t.text));
          const posNode = texts.find((t) => t !== negNode);
          if (posNode) out.positive = posNode.text;
          if (negNode) out.negative = negNode.text;
          return out;
        }
      } catch {}
    }
    if (chunks.parameters) {
      out.format = 'A1111 / Civitai';
      const raw = String(chunks.parameters || '');
      const negIdx = raw.indexOf('\nNegative prompt:');
      const stepsIdx = raw.indexOf('\nSteps:');
      if (negIdx >= 0) {
        out.positive = raw.slice(0, negIdx).trim();
        out.negative = raw.slice(negIdx + '\nNegative prompt:'.length, stepsIdx > negIdx ? stepsIdx : undefined).trim();
      } else if (stepsIdx >= 0) {
        out.positive = raw.slice(0, stepsIdx).trim();
      } else {
        out.positive = raw.trim();
      }
      const tail = stepsIdx >= 0 ? raw.slice(stepsIdx) : '';
      const mSeed = tail.match(/Seed:\s*(\d+)/i);
      const mSteps = tail.match(/Steps:\s*(\d+)/i);
      const mCfg = tail.match(/CFG scale:\s*([\d.]+)/i);
      const mSamp = tail.match(/Sampler:\s*([^,\n]+)/i);
      const mSize = tail.match(/Size:\s*(\d+x\d+)/i);
      const mModel = tail.match(/Model:\s*([^,\n]+)/i);
      if (mSeed) out.seed = mSeed[1];
      if (mSteps) out.steps = mSteps[1];
      if (mCfg) out.cfg = mCfg[1];
      if (mSamp) out.sampler = mSamp[1].trim();
      if (mSize) out.size = mSize[1].replace('x', '×');
      if (mModel) out.model = mModel[1].trim();
      return out;
    }
    return out;
  }

  function openPngInfoModal() {
    let parsedMeta = null;
    let previewObjUrl = '';

    showModal('PNG 咒语 / 工作流反查', `
      <div id="cs-png-drop" style="padding:20px;border:1.5px dashed rgba(255,255,255,0.18);border-radius:10px;background:rgba(255,255,255,0.03);text-align:center;cursor:pointer;transition:border-color 0.15s ease;">
        <div style="font-weight:600;font-size:13px;margin-bottom:4px;">拖入任意 ComfyUI / C 站 PNG 原图，或点击选择文件</div>
        <div class="cs-muted" style="font-size:11.5px;">纯本地毫秒级解析，不上传任何图片；自动识别正负向提示词、Seed、步数、CFG、底模与 LoRA</div>
        <input id="cs-png-file" type="file" accept="image/png" hidden>
      </div>
      <div id="cs-png-result" style="margin-top:12px;"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;">
        <button type="button" class="cs-btn sm" id="cs-png-copy" hidden>复制正负向提词</button>
        <button type="button" class="cs-btn sm primary" id="cs-png-apply" hidden>一键填入当前工作流</button>
        <button type="button" class="cs-btn sm" id="cs-png-close">关闭</button>
      </div>
    `, (modal, origClose) => {
      const dialogBox = $('.cs-modal', modal);
      if (dialogBox) {
        dialogBox.style.width = 'min(720px, 92vw)';
        dialogBox.style.maxWidth = '92vw';
      }
      const close = () => {
        if (previewObjUrl) { try { URL.revokeObjectURL(previewObjUrl); } catch {} previewObjUrl = ''; }
        origClose();
      };
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-png-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      const dropEl = $('#cs-png-drop', modal);
      const fileIn = $('#cs-png-file', modal);
      const resEl = $('#cs-png-result', modal);
      const copyBtn = $('#cs-png-copy', modal);
      const applyBtn = $('#cs-png-apply', modal);

      let fileReadToken = 0;
      const handleFile = async (file) => {
        if (!file) return;
        const myToken = ++fileReadToken;
        try {
          const buf = await file.arrayBuffer();
          if (myToken !== fileReadToken || !modal.isConnected) return;
          const chunks = parsePngTextChunks(buf);
          if (!chunks) {
            resEl.innerHTML = '<div class="cs-empty-box" style="padding:14px;color:#e89595;">这不是标准的 PNG 原图（微信/QQ 压缩图或 JPG 不包含内嵌工作流元数据）。</div>';
            copyBtn.hidden = true; applyBtn.hidden = true;
            return;
          }
          parsedMeta = extractGenerationMetaFromPngChunks(chunks);
          if (previewObjUrl) URL.revokeObjectURL(previewObjUrl);
          previewObjUrl = URL.createObjectURL(file);
          if (!parsedMeta.positive && !parsedMeta.negative && !parsedMeta.model) {
            resEl.innerHTML = '<div class="cs-empty-box" style="padding:14px;">这张 PNG 未包含 ComfyUI 或 A1111 生成参数元数据。</div>';
            copyBtn.hidden = true; applyBtn.hidden = true;
            return;
          }
          const pills = [
            parsedMeta.format && `格式: ${parsedMeta.format}`,
            parsedMeta.model && `底模: ${parsedMeta.model}`,
            parsedMeta.size && `尺寸: ${parsedMeta.size}`,
            parsedMeta.steps && `步数: ${parsedMeta.steps}`,
            parsedMeta.cfg && `CFG: ${parsedMeta.cfg}`,
            parsedMeta.seed && `Seed: ${parsedMeta.seed}`,
            parsedMeta.sampler && `采样: ${parsedMeta.sampler}`,
          ].filter(Boolean);
          resEl.innerHTML = `
            <div style="display:flex;gap:12px;align-items:flex-start;">
              <img src="${esc(previewObjUrl)}" alt="preview" style="width:124px;height:160px;object-fit:cover;border-radius:8px;border:1px solid rgba(255,255,255,0.1);flex-shrink:0;background:#141619;">
              <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:8px;">
                <div style="display:flex;flex-wrap:wrap;gap:5px;">
                  ${pills.map((p) => `<span style="padding:2px 7px;border-radius:6px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.09);font-size:11px;color:#e5e7eb;">${esc(p)}</span>`).join('')}
                </div>
                ${parsedMeta.loras.length ? `<div class="cs-muted" style="font-size:11px;line-height:1.4;"><b>LoRA：</b>${esc(parsedMeta.loras.slice(0, 6).join(' · '))}</div>` : ''}
                <div>
                  <div class="cs-muted" style="font-size:11px;margin-bottom:3px;">正向提示词</div>
                  <div style="padding:7px 9px;border-radius:7px;background:#181a1e;border:1px solid rgba(255,255,255,0.08);font-size:11.5px;line-height:1.45;max-height:92px;overflow-y:auto;word-break:break-word;">${esc(parsedMeta.positive || '（无）')}</div>
                </div>
                ${parsedMeta.negative ? `<div>
                  <div class="cs-muted" style="font-size:11px;margin-bottom:3px;">负向提示词</div>
                  <div style="padding:7px 9px;border-radius:7px;background:#181a1e;border:1px solid rgba(255,255,255,0.08);font-size:11px;line-height:1.4;max-height:64px;overflow-y:auto;word-break:break-word;color:#9ca3af;">${esc(parsedMeta.negative)}</div>
                </div>` : ''}
              </div>
            </div>
          `;
          copyBtn.hidden = false;
          applyBtn.hidden = !parsedMeta.positive;
        } catch (err) {
          resEl.innerHTML = `<div class="cs-empty-box" style="padding:14px;color:#e89595;">解析失败：${esc(err?.message || '未知错误')}</div>`;
        }
      };

      dropEl.onclick = () => fileIn.click();
      fileIn.onchange = () => { if (fileIn.files?.[0]) handleFile(fileIn.files[0]); };
      dropEl.ondragover = (ev) => { ev.preventDefault(); dropEl.style.borderColor = '#7c93b5'; };
      dropEl.ondragleave = () => { dropEl.style.borderColor = 'rgba(255,255,255,0.18)'; };
      dropEl.ondrop = (ev) => {
        ev.preventDefault();
        dropEl.style.borderColor = 'rgba(255,255,255,0.18)';
        if (ev.dataTransfer?.files?.[0]) handleFile(ev.dataTransfer.files[0]);
      };

      copyBtn.onclick = async () => {
        if (!parsedMeta) return;
        const txt = parsedMeta.negative
          ? `Positive:\n${parsedMeta.positive}\n\nNegative:\n${parsedMeta.negative}`
          : parsedMeta.positive;
        try { await navigator.clipboard.writeText(txt); showToast('已复制提示词', 'ok', 2000); } catch {}
      };
      applyBtn.onclick = async () => {
        if (!parsedMeta?.positive) return;
        const wf = currentWorkflow();
        if (!wf) { showToast('请先选择一个生图工作流', 'warn'); return; }
        const nextParams = { ...(wf.params || {}), positive: parsedMeta.positive };
        if (parsedMeta.negative) nextParams.negative = parsedMeta.negative;
        if (parsedMeta.size) {
          const m = String(parsedMeta.size).match(/^(\d+)\s*[×xX*]\s*(\d+)$/);
          if (m) {
            const w = Math.max(256, Math.min(2048, Number(m[1])));
            const h = Math.max(256, Math.min(2048, Number(m[2])));
            if (Number.isFinite(w) && Number.isFinite(h)) { nextParams.width = w; nextParams.height = h; }
          }
        }
        if (parsedMeta.steps && Number.isFinite(Number(parsedMeta.steps))) nextParams.steps = Math.max(1, Math.min(80, Math.round(Number(parsedMeta.steps))));
        if (parsedMeta.cfg && Number.isFinite(Number(parsedMeta.cfg))) nextParams.cfg = Math.max(0.5, Math.min(20, Number(parsedMeta.cfg)));
        if (parsedMeta.seed !== '' && parsedMeta.seed !== undefined && Number.isFinite(Number(parsedMeta.seed))) nextParams.seed = Math.round(Number(parsedMeta.seed));
        if (parsedMeta.sampler) nextParams.sampler = String(parsedMeta.sampler).trim();
        wf.params = nextParams;
        state.simplePrompt = '';
        close();
        state.viewTab = 'workbench';
        state.rightTab = 'params';
        renderBody();
        try {
          const saved = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ params: nextParams }),
          });
          if (saved?.workflow) Object.assign(wf, saved.workflow);
          renderBody();
          showToast('已完整替换正负提示词、尺寸与采样参数，可直接出图复刻', 'ok', 3200);
        } catch (err) {
          showToast(`已填入表单，但同步保存失败：${err?.message || err}`, 'warn', 3200);
        }
      };
    }, true);
  }

  function hasStudioCapability(cap) {
    const exts = state.bootstrap?.extensions;
    if (!Array.isArray(exts) || !exts.length) return true;
    return exts.some((e) => e && e.enabled !== false && Array.isArray(e.capabilities) && e.capabilities.includes(cap));
  }

  function openConfigModal() {
    const cfg = state.bootstrap?.config || {};
    const profiles = Array.isArray(cfg.comfyProfiles) ? cfg.comfyProfiles : [];
    const exts = Array.isArray(state.bootstrap?.extensions) ? state.bootstrap.extensions : [];
    const hasNativePicker = typeof window.AgentChatDesktop?.chooseCollabWorkspace === 'function';
    const profilesHtml = hasStudioCapability('multi_comfy_profiles') ? `
      <div style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(139,92,246,0.07);border:1px solid rgba(167,139,250,0.25);">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
          <b style="font-size:12.5px;">ComfyUI 多实例管理（支持整合包 + Desktop 一键切换）</b>
          <button type="button" class="cs-btn sm lavender" id="cs-cfg-save-as-profile" title="将当前下方填写的地址、程序目录、独立模型目录与加速参数保存为一个新实例">+ 另存为新实例</button>
        </div>
        <div id="cs-cfg-profile-list" style="display:flex;flex-direction:column;gap:6px;">
          ${profiles.map((p) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:${p.active ? 'rgba(139,92,246,0.16)' : 'rgba(255,255,255,0.04)'};border:1px solid ${p.active ? 'rgba(167,139,250,0.45)' : 'rgba(255,255,255,0.08)'};font-size:12px;">
              <div style="min-width:0;flex:1;">
                <span style="font-weight:600;">${esc(p.name)}</span>
                ${p.active ? '<span style="margin-left:6px;padding:1px 6px;border-radius:99px;background:rgba(34,197,94,0.2);color:#86efac;font-size:10.5px;">当前使用</span>' : ''}
                <div class="cs-muted" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.comfyUrl)}${p.comfyDir ? ` · ${esc(p.comfyDir)}` : ''}${p.comfyModelsDir ? ` · 模型库：${esc(p.comfyModelsDir)}` : ''}</div>
              </div>
              <div style="display:flex;gap:4px;flex-shrink:0;">
                ${!p.active ? `<button type="button" class="cs-btn sm primary" data-prof-activate="${esc(p.id)}">切换</button>` : ''}
                ${!p.active && profiles.length > 1 ? `<button type="button" class="cs-btn sm" data-prof-del="${esc(p.id)}">删除</button>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';
    const extensionsHtml = exts.length ? `
      <div style="margin-bottom:12px;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.1);">
        <b style="font-size:12.5px;display:block;margin-bottom:8px;">创作台扩展模块</b>
        <div style="display:flex;flex-direction:column;gap:6px;">
          ${exts.map((ext) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.07);font-size:12px;">
              <div style="min-width:0;flex:1;">
                <span style="font-weight:600;">${esc(ext.name)}</span>
                <span class="cs-muted" style="font-size:10.5px;margin-left:6px;">v${esc(ext.version || '1.0.0')}</span>
                <div class="cs-muted" style="font-size:11px;">${esc(ext.description || '')}</div>
              </div>
              <label class="cs-check is-compact" style="font-size:11.5px;flex-shrink:0;">
                <input type="checkbox" data-ext-toggle="${esc(ext.id)}" ${ext.enabled !== false ? 'checked' : ''}>
                <span>${ext.enabled !== false ? '已启用' : '已禁用'}</span>
              </label>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';
    showModal('ComfyUI 连接与路径设置', `
      ${profilesHtml}
      ${extensionsHtml}
      <div class="cs-field">
        <label style="display:flex;justify-content:space-between;align-items:center;">
          <span>创作工作区目录（保存工作流、成品与协作室目录）</span>
          <button type="button" class="cs-link-btn" id="cs-cfg-open-ws">按磁盘新建工作区 →</button>
        </label>
        <div class="cs-input-row">
          <input id="cs-cfg-ws" type="text" value="${esc(cfg.workspaceDir || '')}" placeholder="例如 D:\\AgentChat-ComfyWorkspace">
          ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-cfg-pick-ws">${csIcon('folder', 13)}<span>选择文件夹</span></button>` : ''}
        </div>
      </div>
      <div class="cs-field">
        <label>成品默认下载目录（留空则首次下载时弹窗选择）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-export-dir" type="text" value="${esc(cfg.exportDir || '')}" placeholder="例如 D:\\我的图库\\AgentChat">
          ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-cfg-pick-export">${csIcon('folder', 13)}<span>选择文件夹</span></button>` : ''}
        </div>
      </div>
      <div class="cs-field"><label>ComfyUI 本机地址（仅允许 127.0.0.1 / localhost）</label><input id="cs-cfg-url" type="text" value="${esc(cfg.comfyUrl || 'http://127.0.0.1:8188')}"></div>
      <div class="cs-field">
        <label>ComfyUI 程序安装目录（含 main.py，用于一键启动；留空则仅连接外部已启动实例）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-dir" type="text" value="${esc(cfg.comfyDir || '')}" placeholder="例如 D:\\deepseek\\comfyui">
          ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-cfg-pick-dir">${csIcon('folder', 13)}<span>浏览</span></button>` : ''}
        </div>
      </div>
      <div class="cs-field">
        <label>独立模型目录（选填，ComfyUI-Desktop / 共享模型库专用，与程序目录分离时填这里）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-models-dir" type="text" value="${esc(cfg.comfyModelsDir || '')}" placeholder="例如 D:\\Comfy-Desktop\\ComfyUI-Shared\\models">
          ${hasNativePicker ? `<button type="button" class="cs-btn sm" id="cs-cfg-pick-models-dir">${csIcon('folder', 13)}<span>浏览</span></button>` : ''}
        </div>
      </div>
      <div class="cs-field">
        <label>自定义本地润色 GGUF 模型路径（选填，支持任意已下载的 .gguf 文件）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-pol-model" type="text" value="${esc(cfg.polisherModelPath || '')}" placeholder="例如 D:\\models\\qwen3-4b-q4_k_m.gguf">
          ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'cs-cfg-pol-model', title: '选择本地润色 GGUF 模型文件', filter: 'gguf', label: '选择文件', cls: 'cs-btn sm' }) || ''}
        </div>
      </div>
      <div class="cs-field">
        <label>自定义 llama-server.exe 路径（选填，使用本地 GGUF 润色时若自动探测不到可手动指定）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-pol-llama" type="text" value="${esc(cfg.polisherLlamaPath || '')}" placeholder="例如 D:\\llama.cpp\\llama-server.exe">
          ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'cs-cfg-pol-llama', title: '选择 llama-server.exe', filter: 'exe', label: '选择文件', cls: 'cs-btn sm' }) || ''}
        </div>
      </div>
      <div class="cs-row-2">
        <div class="cs-field"><label>Ollama 本机地址（选填，有 Ollama 无需 llama-server）</label><input id="cs-cfg-pol-ollama-url" type="text" value="${esc(cfg.polisherOllamaUrl || 'http://127.0.0.1:11434')}" placeholder="http://127.0.0.1:11434"></div>
        <div class="cs-field"><label>Ollama 润色模型名（选填）</label><input id="cs-cfg-pol-ollama-model" type="text" value="${esc(cfg.polisherOllamaModel || '')}" placeholder="例如 qwen3:8b"></div>
      </div>
      <div class="cs-field">
        <label>Python 可执行文件路径（留空则自动探测嵌入式/系统 Python）</label>
        <div class="cs-input-row">
          <input id="cs-cfg-py" type="text" value="${esc(cfg.comfyPythonPath || '')}" placeholder="例如 D:\\Program Files\\Python311\\python.exe">
          ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'cs-cfg-py', title: '选择 Python 可执行文件', filter: 'exe', label: '选择文件', cls: 'cs-btn sm' }) || ''}
        </div>
      </div>
      <div class="cs-field">
        <label>Civitai API Key（选填，用于一键下载需要登录或抢先体验的 LoRA；留空保持不变，输入 CLEAR 可清除）</label>
        <input id="cs-cfg-civitai-key" type="password" value="" autocomplete="off" placeholder="${cfg.civitaiApiKeyConfigured ? '已配置 Civitai API Key（留空保持不变）' : '留空可搜索与下载公开 LoRA'}">
      </div>
      <div class="cs-row-2">
        <div class="cs-field">
          <label>模型下载镜像源</label>
          <select id="cs-cfg-mirror">
            <option value="hf-mirror" ${cfg.downloadMirror !== 'huggingface' ? 'selected' : ''}>HF-Mirror 国内加速（默认）</option>
            <option value="huggingface" ${cfg.downloadMirror === 'huggingface' ? 'selected' : ''}>HuggingFace 官方源</option>
          </select>
        </div>
        <div class="cs-field">
          <label>空闲等待超时（秒）</label>
          <input id="cs-cfg-idle-sec" type="number" min="60" max="7200" step="60" value="${Number(cfg.idleTimeoutSec || 600)}">
        </div>
      </div>
      <div class="cs-field">
        <label>空闲自动释放/休眠策略（共享实例默认不干预）</label>
        <select id="cs-cfg-idle-policy">
          <option value="none" ${(!cfg.idlePolicy || cfg.idlePolicy === 'none') ? 'selected' : ''}>不自动释放或停止（兼容外部服务共享）</option>
          <option value="free_vram" ${cfg.idlePolicy === 'free_vram' ? 'selected' : ''}>空闲后自动卸载显存（保留 ComfyUI 温待命）</option>
          <option value="stop_managed" ${cfg.idlePolicy === 'stop_managed' ? 'selected' : ''}>空闲后自动关闭本软件托管启动的 ComfyUI</option>
        </select>
      </div>
      <label class="cs-check"><input type="checkbox" id="cs-cfg-autostart" ${cfg.autoStartComfy === true ? 'checked' : ''}> 离线点击「开始生成」时自动拉起本机 ComfyUI</label>
      <label class="cs-check"><input type="checkbox" id="cs-cfg-autofree" ${cfg.autoFreeVramBeforeRun === true ? 'checked' : ''}> 运行前显存紧张时自动释放空闲缓存（默认关闭，仅独占本机 ComfyUI 时勾选）</label>
      <label class="cs-check"><input type="checkbox" id="cs-cfg-autoreview" ${cfg.autoReviewAfterGenerate !== false ? 'checked' : ''}> 每次出完图自动让模型审图点评（关闭可省额度，需要时手动点「让助手点评」）</label>
      <div class="cs-cfg-accel-box">
        ${(() => {
          const hw = state.bootstrap?.hardware || {};
          const isAmdGpu = gpuBrand(hw) === 'A 卡';
          if (isAmdGpu) return `<div class="cs-muted">${esc(gpuCaption(hw))} · 已跳过 RTX 专用启动参数。使用 AMD 便携包时可先运行 run_amd_gpu.bat，再填写上方本机地址。<a style="color:inherit;text-decoration:underline" href="https://docs.comfy.org/installation/comfyui_portable_windows" target="_blank" rel="noopener noreferrer">官方安装指南</a></div>`;
          return `
            <div class="cs-cfg-accel-title">${csIcon('zap', 13)}<span>ComfyUI 启动硬件加速参数（保存后重启 ComfyUI 生效）</span></div>
            <label class="cs-check"><input type="checkbox" id="cs-cfg-fast-fp16" ${cfg.comfyLaunchFastFp16 === true ? 'checked' : ''}> <b>FP16 快速累加</b>（<code>--fast fp16_accumulation</code> · 部分模型提速 8~15%）</label>
            <div class="cs-muted" style="font-size:11px;line-height:1.5;margin:2px 0 4px 24px;color:var(--airy-danger, #ff9aa5);">⚠ 开启后 <b>Wan2.2 视频生成会报错</b>「cutlass_fp16_linear: K mismatch」而无法出片（2026-12-19 实测）。要用视频生成请保持关闭。</div>
            <label class="cs-check"><input type="checkbox" id="cs-cfg-sage-attn" ${cfg.comfyLaunchSageAttention === true ? 'checked' : ''}> <b>SageAttention 2</b>（<code>--use-sage-attention</code> · RTX 30 / 40 / 50 专属，视频提速 1.5~2.2×）</label>
            <label class="cs-check"><input type="checkbox" id="cs-cfg-fast-fp8" ${cfg.comfyLaunchFastFp8 === true ? 'checked' : ''}> <b>FP8 矩阵加速</b>（<code>--fast fp8_matrix_mult</code> · RTX 40 / 50 专属，提速 15~30%）</label>
          `;
        })()}
      </div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-cfg-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-cfg-save">保存并刷新</button></div>
    `, (modal, close) => {
      $('#cs-cfg-pick-ws', modal)?.addEventListener('click', () => pickFolderInto($('#cs-cfg-ws', modal)));
      $('#cs-cfg-pick-export', modal)?.addEventListener('click', () => pickFolderInto($('#cs-cfg-export-dir', modal)));
      $('#cs-cfg-pick-dir', modal)?.addEventListener('click', () => pickFolderInto($('#cs-cfg-dir', modal)));
      $('#cs-cfg-pick-models-dir', modal)?.addEventListener('click', () => pickFolderInto($('#cs-cfg-models-dir', modal)));
      $('#cs-cfg-open-ws', modal)?.addEventListener('click', () => { close(); openWorkspaceModal(); });
      $('#cs-cfg-cancel', modal).onclick = close;
      modal.querySelectorAll('[data-ext-toggle]').forEach((cb) => {
        cb.onchange = async () => {
          const extId = cb.dataset.extToggle;
          const nextEnabled = cb.checked;
          cb.disabled = true;
          try {
            await comfyApi(`/api/collab/comfy/extensions/${encodeURIComponent(extId)}`, {
              method: 'PUT',
              body: JSON.stringify({ enabled: nextEnabled }),
            });
            showToast(nextEnabled ? '已启用扩展模块' : '已禁用扩展模块', 'ok');
            close();
            await loadBootstrap(true);
            renderBody();
            openConfigModal();
          } catch (err) {
            cb.checked = !nextEnabled;
            cb.disabled = false;
            showToast(err.message || '切换扩展状态失败', 'error');
          }
        };
      });
      $('#cs-cfg-save-as-profile', modal)?.addEventListener('click', async () => {
        const name = window.prompt('给新 ComfyUI 实例起个名字（例如：ComfyUI-Desktop 双卡 / 秋叶整合包）：', '');
        if (!name || !name.trim()) return;
        try {
          await comfyApi('/api/collab/comfy/profiles', {
            method: 'POST',
            body: JSON.stringify({
              name: name.trim(),
              comfyUrl: $('#cs-cfg-url', modal).value,
              comfyDir: $('#cs-cfg-dir', modal).value,
              comfyModelsDir: $('#cs-cfg-models-dir', modal).value,
              comfyPythonPath: $('#cs-cfg-py', modal).value,
              comfyLaunchFastFp16: $('#cs-cfg-fast-fp16', modal)?.checked ?? cfg.comfyLaunchFastFp16 === true,
              comfyLaunchSageAttention: $('#cs-cfg-sage-attn', modal)?.checked ?? cfg.comfyLaunchSageAttention === true,
              comfyLaunchFastFp8: $('#cs-cfg-fast-fp8', modal)?.checked ?? cfg.comfyLaunchFastFp8 === true,
            }),
          });
          showToast(`已保存新实例「${name.trim()}」`, 'ok');
          close();
          await loadBootstrap(true);
          openConfigModal();
        } catch (err) { showToast(err.message || '保存实例失败', 'error'); }
      });
      modal.querySelectorAll('[data-prof-activate]').forEach((b) => {
        b.onclick = async () => {
          b.disabled = true;
          try {
            const res = await comfyApi(`/api/collab/comfy/profiles/${encodeURIComponent(b.dataset.profActivate)}/activate`, {
              method: 'POST',
              body: '{}',
            });
            showToast(`已切换到实例「${res?.profile?.name || ''}」`, 'ok');
            close();
            await loadBootstrap(true);
            renderBody();
          } catch (err) {
            b.disabled = false;
            showToast(err.message || '切换实例失败', 'error', 4200);
          }
        };
      });
      modal.querySelectorAll('[data-prof-del]').forEach((b) => {
        b.onclick = async () => {
          if (!window.confirm('确定删除这个已保存的 ComfyUI 实例配置？（不会删除本地任何文件）')) return;
          b.disabled = true;
          try {
            await comfyApi(`/api/collab/comfy/profiles/${encodeURIComponent(b.dataset.profDel)}`, { method: 'DELETE' });
            showToast('已删除实例', 'ok');
            close();
            await loadBootstrap(true);
            openConfigModal();
          } catch (err) {
            b.disabled = false;
            showToast(err.message || '删除实例失败', 'error');
          }
        };
      });
      $('#cs-cfg-save', modal).onclick = async () => {
        try {
          await comfyApi('/api/collab/comfy/config', {
            method: 'PUT',
            body: JSON.stringify({
              workspaceDir: $('#cs-cfg-ws', modal).value,
              exportDir: $('#cs-cfg-export-dir', modal).value,
              comfyUrl: $('#cs-cfg-url', modal).value,
              comfyDir: $('#cs-cfg-dir', modal).value,
              comfyModelsDir: $('#cs-cfg-models-dir', modal).value,
              polisherModelPath: $('#cs-cfg-pol-model', modal).value,
              polisherLlamaPath: $('#cs-cfg-pol-llama', modal).value,
              polisherOllamaUrl: $('#cs-cfg-pol-ollama-url', modal).value,
              polisherOllamaModel: $('#cs-cfg-pol-ollama-model', modal).value,
              comfyPythonPath: $('#cs-cfg-py', modal).value,
              ...($('#cs-cfg-civitai-key', modal)?.value?.trim() ? { civitaiApiKey: $('#cs-cfg-civitai-key', modal).value.trim() } : {}),
              downloadMirror: $('#cs-cfg-mirror', modal).value,
              idlePolicy: $('#cs-cfg-idle-policy', modal).value,
              idleTimeoutSec: Number($('#cs-cfg-idle-sec', modal).value || 600),
              autoStartComfy: $('#cs-cfg-autostart', modal).checked,
              autoFreeVramBeforeRun: $('#cs-cfg-autofree', modal).checked,
              autoReviewAfterGenerate: $('#cs-cfg-autoreview', modal).checked,
              comfyLaunchFastFp16: $('#cs-cfg-fast-fp16', modal)?.checked ?? cfg.comfyLaunchFastFp16 === true,
              comfyLaunchSageAttention: $('#cs-cfg-sage-attn', modal)?.checked ?? cfg.comfyLaunchSageAttention === true,
              comfyLaunchFastFp8: $('#cs-cfg-fast-fp8', modal)?.checked ?? cfg.comfyLaunchFastFp8 === true,
            }),
          });
          close();
          showToast('配置已保存', 'ok');
          await loadBootstrap(true);
        } catch (err) { showToast(err.message, 'error'); }
      };
    });
  }

  // 复制当前工作流：同一个模型、同一套参数、同一份 LoRA 搭配，各存为一份独立的工作流。
  // 之后在任一份里增删 LoRA 都不会影响另一份。
  function openDuplicateWorkflowModal(wf) {
    if (wf.mode === 'raw') {
      showToast('外部导入的工作流暂不支持复制，请重新导入一份并另起名字', 'warn');
      return;
    }
    const loraCount = (wf.loras || []).length;
    const defaultName = `${wf.name} 副本`.slice(0, 80);
    showModal('复制当前工作流', `
      <p class="cs-muted" style="margin:0;">把「${esc(wf.name)}」的模型、参数和 ${loraCount} 个 LoRA 搭配原样复制成一套新的工作流。之后两套各自独立修改，互不影响。</p>
      <div class="cs-field"><label>新工作流的名称</label><input id="cs-dup-name" type="text" value="${esc(defaultName)}" maxlength="80"></div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-dup-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-dup-submit">复制并切换过去</button></div>
    `, (modal, close) => {
      const input = $('#cs-dup-name', modal);
      input.focus(); input.select();
      input.onkeydown = (e) => { if (e.key === 'Enter') $('#cs-dup-submit', modal).click(); };
      $('#cs-dup-cancel', modal).onclick = close;
      $('#cs-dup-submit', modal).onclick = async () => {
        const name = input.value.trim();
        if (!name) { showToast('请给新工作流起个名字', 'warn'); return; }
        const btn = $('#cs-dup-submit', modal);
        btn.disabled = true; btn.textContent = '复制中…';
        try {
          const res = await comfyApi('/api/collab/comfy/workflows/from-preset', {
            method: 'POST',
            body: JSON.stringify({ presetId: wf.presetId, name, autoAdapt: true }),
          });
          const created = res.workflow;
          const patch = { description: wf.description || '', loras: wf.loras || [], replaceExactSnapshot: true };
          if (wf.params && Object.keys(wf.params).length) patch.params = wf.params;
          if (wf.baseModels && Object.keys(wf.baseModels).length) patch.baseModels = wf.baseModels;
          const res2 = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(created.id)}`, {
            method: 'PATCH',
            body: JSON.stringify(patch),
          });
          const finalWf = res2?.workflow || created;
          state.bootstrap.workflows = [finalWf, ...(state.bootstrap.workflows || []).filter((w) => w.id !== finalWf.id)];
          selectDomainWorkflow(finalWf.id, wfDomain(finalWf));
          state.viewTab = 'workbench';
          safeStorageSet('agent-chat-comfy-visited', '1');
          close();
          showToast(`已复制为「${finalWf.name}」，现在编辑的是这套新工作流`, 'ok');
          updateHeaderPills();
          renderBody();
        } catch (err) {
          btn.disabled = false; btn.textContent = '复制并切换过去';
          showToast(err.message, 'error');
        }
      };
    });
  }

  function openRenameWorkflowModal(id) {
    const wf = (state.bootstrap?.workflows || []).find((w) => w.id === id);
    if (!wf) return;
    showModal('重命名工作流', `
      <div class="cs-field"><label>工作流名称</label><input id="cs-rename-name" type="text" value="${esc(wf.name)}" maxlength="80"></div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-rename-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-rename-submit">保存</button></div>
    `, (modal, close) => {
      const input = $('#cs-rename-name', modal);
      input.focus(); input.select();
      input.onkeydown = (e) => { if (e.key === 'Enter') $('#cs-rename-submit', modal).click(); };
      $('#cs-rename-cancel', modal).onclick = close;
      $('#cs-rename-submit', modal).onclick = async () => {
        const name = input.value.trim();
        if (!name) { showToast('名称不能为空', 'warn'); return; }
        if (name === wf.name) { close(); return; }
        const btn = $('#cs-rename-submit', modal);
        btn.disabled = true;
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name }),
          });
          if (res?.workflow) replaceWorkflowInCache(res.workflow);
          close();
          showToast('已重命名', 'ok');
          updateHeaderPills();
          renderBody();
        } catch (err) {
          btn.disabled = false;
          showToast(err.message, 'error');
        }
      };
    });
  }

  function openImportJsonModal() {
    showModal('导入外部 ComfyUI 工作流 (API Format JSON)', `
      <p class="cs-muted" style="margin:0;">请从 ComfyUI 菜单打开 Dev Mode 后点击 <b>Save (API Format)</b> 导出 JSON 粘贴到下方（或选择 .json 文件）。框架会自动检查安全节点并可按本机显存智能适配。</p>
      <div class="cs-field"><label>工作流名称</label><input id="cs-imp-name" type="text" value="导入外部工作流"></div>
      <div class="cs-field"><label>选择本地 JSON 文件（可选）</label><input id="cs-imp-file" type="file" accept=".json,application/json"></div>
      <div class="cs-field"><label>或粘贴 API JSON 内容</label><textarea id="cs-imp-json" rows="8" placeholder='{"4":{"class_type":"UnetLoaderGGUF",...}}'></textarea></div>
      <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="cs-imp-adapt" checked> 导入时自动按本机显存适配（Tiled VAE / CPU 内存卸载 / Turing GGUF 切换）</label>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-imp-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-imp-submit">导入并校验</button></div>
    `, (modal, close) => {
      $('#cs-imp-cancel', modal).onclick = close;
      $('#cs-imp-file', modal).onchange = async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        $('#cs-imp-json', modal).value = await f.text();
        if (!$('#cs-imp-name', modal).value || $('#cs-imp-name', modal).value === '导入外部工作流') {
          $('#cs-imp-name', modal).value = f.name.replace(/\.json$/i, '');
        }
      };
      $('#cs-imp-submit', modal).onclick = async () => {
        try {
          const res = await comfyApi('/api/collab/comfy/workflows/import-json', {
            method: 'POST',
            body: JSON.stringify({
              name: $('#cs-imp-name', modal).value,
              rawGraph: $('#cs-imp-json', modal).value,
              autoAdapt: $('#cs-imp-adapt', modal).checked,
            }),
          });
          close();
          state.bootstrap.workflows = [res.workflow, ...(state.bootstrap.workflows || [])];
          state.selectedWorkflowId = res.workflow.id;
          safeStorageSet('agent-chat-comfy-last-wf', res.workflow.id);
          safeStorageSet('agent-chat-comfy-visited', '1');
          state.viewTab = 'workbench';
          showToast(res.patches?.length ? `导入成功，已自动适配 ${res.patches.length} 项` : '导入成功', 'ok');
          renderBody();
        } catch (err) { showToast(err.message, 'error'); }
      };
    });
  }

  // ---- 2026-12-22 LoRA 工作流快照：保存 / 回滚（存本地 dataDir，可自由回滚）----
  function openSaveSnapshotModal(wf) {
    showModal('保存 LoRA 工作流快照', `
      <p class="cs-muted" style="margin:0;line-height:1.6;">把「<code>${esc(wf.name)}</code>」当前的 <b>LoRA 链（${(wf.loras || []).length} 个）、提示词与参数、底模选择</b>存为本地快照。快照保存在本机，不受工作流后续修改影响，随时可在「快照回滚」里恢复。每个工作流最多保留 50 份。</p>
      <div class="cs-field" style="margin-top:10px;"><label>快照名称（可选）</label><input id="cs-snap-label" type="text" placeholder="例如：白丝0.7 + 哑光皮肤 调好的版本" maxlength="80"></div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-snap-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-snap-confirm">${csIcon('save', 13)}<span>保存快照</span></button></div>
    `, (modal, close) => {
      $('#cs-snap-cancel', modal).onclick = close;
      $('#cs-snap-confirm', modal).onclick = async () => {
        const btn = $('#cs-snap-confirm', modal); btn.disabled = true;
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/snapshots`, { method: 'POST', body: JSON.stringify({ label: $('#cs-snap-label', modal).value.trim() }) });
          showToast(`已保存快照「${res?.snapshot?.label || ''}」（${res?.snapshot?.loraCount ?? 0} 个 LoRA）`, 'ok');
          close();
        } catch (err) { showToast(`保存快照失败：${err?.message || err}`, 'error'); btn.disabled = false; }
      };
    });
  }

  function openSnapshotListModal(wf) {
    showModal('快照回滚', `
      <p class="cs-muted" style="margin:0;line-height:1.6;">选择一个本地快照恢复到「<code>${esc(wf.name)}</code>」。默认同时恢复 LoRA 链和提示词参数；底模选择需要勾选。</p>
      <div id="cs-snap-list" style="margin-top:10px;max-height:46vh;overflow:auto;">加载中…</div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-snap-close">关闭</button></div>
    `, async (modal, close) => {
      $('#cs-snap-close', modal).onclick = close;
      const list = $('#cs-snap-list', modal);
      let snapshots = [];
      try { snapshots = (await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/snapshots`)).snapshots || []; }
      catch (err) { list.textContent = `加载失败：${err?.message || err}`; return; }
      if (!snapshots.length) { list.innerHTML = '<p class="cs-muted" style="margin:8px 0;">还没有快照。点「保存LoRA工作流」先存一份。</p>'; return; }
      const restoreOne = async (snap, parts) => {
        try {
          const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/snapshots/restore`, { method: 'POST', body: JSON.stringify({ snapshotId: snap.id, parts }) });
          if (state.bootstrap?.workflows) state.bootstrap.workflows = state.bootstrap.workflows.map((w) => (w.id === wf.id ? (res.workflow || w) : w));
          showToast(`已回滚到「${snap.label}」`, 'ok');
          close();
          renderBody?.();
        } catch (err) { showToast(`回滚失败：${err?.message || err}`, 'error'); }
      };
      list.innerHTML = snapshots.map((s) => `
        <div class="cs-snap-row" data-snap="${esc(s.id)}" style="display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border, #333);border-radius:8px;margin:6px 0;">
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.label)}</div>
            <div class="cs-muted" style="font-size:11.5px;margin-top:2px;">${new Date(s.createdAt).toLocaleString('zh-CN', { hour12: false })} · ${s.loraCount} 个 LoRA${s.loaderFamily ? ` · 底模 ${esc(s.loaderFamily)}` : ''}</div>
          </div>
          <button type="button" class="cs-btn sm" data-act="del" title="删除此快照">🗑</button>
          <button type="button" class="cs-btn sm primary" data-act="restore">回滚</button>
        </div>`).join('');
      list.querySelectorAll('[data-act="restore"]').forEach((btn) => btn.onclick = () => {
        const row = btn.closest('[data-snap]'); const snap = snapshots.find((s) => s.id === row.dataset.snap);
        const parts = { loras: true, params: true, baseModels: false };
        if (confirm(`确定回滚到「${snap.label}」？
将恢复该快照的 LoRA 链和提示词参数（底模选择不变）。`)) restoreOne(snap, parts);
      });
      list.querySelectorAll('[data-act="del"]').forEach((btn) => btn.onclick = async () => {
        const row = btn.closest('[data-snap]'); const snap = snapshots.find((s) => s.id === row.dataset.snap);
        if (!confirm(`删除快照「${snap.label}」？此操作不可撤销。`)) return;
        await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/snapshots/delete`, { method: 'POST', body: JSON.stringify({ snapshotId: snap.id }) }).catch(() => {});
        row.remove();
      });
    });
  }

  function openComfyInstallerModal() {
    let pollTimer = null;
    let statusData = null;
    const fmtMb = (bytes) => bytes > 0 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '0 MB';
    const ctrlStyle = 'background:#23262b;color:#e5e7eb;border:1px solid rgba(255,255,255,0.12);border-radius:8px;padding:7px 10px;font-size:12.5px;outline:none;height:34px;box-sizing:border-box;width:100%;';

    showModal('一键下载部署 ComfyUI（官方便携版）', `
      <div style="display:flex;flex-direction:column;gap:12px;">
        <p class="cs-muted" style="margin:0;line-height:1.6;">
          自动拉取 ComfyUI 官方 Windows 便携版（自带独立 Python 与 PyTorch，免配环境），自动解压并关联到本地创作台。建议预留至少 <b>15 GB</b> 磁盘空间。
        </p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <label style="display:flex;flex-direction:column;gap:5px;font-size:12px;">
            <span>显卡版本</span>
            <select id="cs-inst-variant" style="${ctrlStyle}">
              <option value="nvidia" style="background:#23262b;color:#e5e7eb;">NVIDIA 显卡版（CUDA，推荐）</option>
              <option value="cpu" style="background:#23262b;color:#e5e7eb;">CPU 通用版（无 N 卡）</option>
            </select>
          </label>
          <label style="display:flex;flex-direction:column;gap:5px;font-size:12px;">
            <span>下载源</span>
            <select id="cs-inst-mirror" style="${ctrlStyle}">
              <option value="ghproxy" style="background:#23262b;color:#e5e7eb;">国内 GitHub 加速镜像（推荐）</option>
              <option value="github" style="background:#23262b;color:#e5e7eb;">GitHub 官方直连</option>
            </select>
          </label>
        </div>
        <label style="display:flex;flex-direction:column;gap:5px;font-size:12px;">
          <span>安装目录（推荐非 C 盘，自动新建文件夹）</span>
          <div style="display:flex;gap:8px;">
            <input id="cs-inst-dir" type="text" value="D:\\ComfyUI" placeholder="例如 D:\\ComfyUI" style="${ctrlStyle}flex:1;">
            ${typeof window.AgentChatDesktop?.chooseCollabWorkspace === 'function' ? '<button type="button" class="cs-btn sm" id="cs-inst-pick-dir" style="height:34px;flex-shrink:0;">选文件夹</button>' : ''}
          </div>
        </label>
        <div id="cs-inst-progress" style="display:none;padding:12px;border-radius:10px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;font-size:12.5px;">
            <b id="cs-inst-stage">准备中…</b>
            <span id="cs-inst-stat" class="cs-muted" style="font-size:11.5px;"></span>
          </div>
          <div class="cs-bar"><i id="cs-inst-bar" style="width:0%;"></i></div>
          <div id="cs-inst-msg" class="cs-muted" style="margin-top:6px;font-size:11.5px;line-height:1.5;"></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:6px;border-top:1px solid rgba(255,255,255,0.08);">
          <button type="button" class="cs-btn sm danger" id="cs-inst-cancel" style="display:none;">取消部署</button>
          <button type="button" class="cs-btn sm primary" id="cs-inst-start">开始一键部署</button>
          <button type="button" class="cs-btn sm primary" id="cs-inst-launch" style="display:none;">立即启动 ComfyUI</button>
          <button type="button" class="cs-btn sm" id="cs-inst-close">关闭</button>
        </div>
      </div>
    `, (modal, origClose) => {
      const close = () => {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        origClose();
      };
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-inst-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      const dirIn = $('#cs-inst-dir', modal);
      const varSel = $('#cs-inst-variant', modal);
      const mirSel = $('#cs-inst-mirror', modal);
      const progBox = $('#cs-inst-progress', modal);
      const stageEl = $('#cs-inst-stage', modal);
      const statEl = $('#cs-inst-stat', modal);
      const barEl = $('#cs-inst-bar', modal);
      const msgEl = $('#cs-inst-msg', modal);
      const startBtn = $('#cs-inst-start', modal);
      const cancelBtn = $('#cs-inst-cancel', modal);
      const launchBtn = $('#cs-inst-launch', modal);

      $('#cs-inst-pick-dir', modal)?.addEventListener('click', async () => {
        try {
          const picked = await window.AgentChatDesktop.chooseCollabWorkspace();
          if (picked?.ok && picked.path) dirIn.value = picked.path;
        } catch {}
      });

      const renderJob = (job) => {
        if (!job) {
          progBox.style.display = 'none';
          cancelBtn.style.display = 'none';
          launchBtn.style.display = 'none';
          startBtn.style.display = '';
          startBtn.disabled = false;
          return;
        }
        progBox.style.display = '';
        const running = ['resolving', 'downloading', 'extracting', 'configuring'].includes(job.status);
        const stageMap = {
          resolving: '正在解析最新版本…',
          downloading: `下载中 ${job.percent || 0}%`,
          extracting: '正在解压便携包…',
          configuring: '正在关联 ComfyUI 目录…',
          completed: '部署完成 ✓',
          failed: '部署失败',
          cancelled: '已取消',
        };
        stageEl.textContent = stageMap[job.status] || job.status;
        statEl.textContent = job.status === 'downloading'
          ? `${fmtMb(job.bytesDownloaded)} / ${fmtMb(job.totalBytes)}${job.speedBytesPerSec ? ` · ${formatDlBytes(job.speedBytesPerSec)}/s` : ''}`
          : (job.releaseTag || '');
        barEl.style.width = `${job.status === 'completed' ? 100 : (job.percent || 0)}%`;
        msgEl.textContent = job.message || job.error || '';
        msgEl.style.color = job.status === 'failed' ? '#f87171' : '';
        startBtn.style.display = running || job.status === 'completed' ? 'none' : '';
        startBtn.disabled = running;
        cancelBtn.style.display = running ? '' : 'none';
        launchBtn.style.display = job.status === 'completed' ? '' : 'none';
      };

      const refreshStatus = async (initial = false) => {
        try {
          const res = await comfyApi('/api/collab/comfy/installer/status');
          statusData = res;
          if (initial && !res.job) {
            if (res.defaultDir) dirIn.value = res.defaultDir;
            if (res.recommendedVariant) varSel.value = res.recommendedVariant;
          }
          renderJob(res.job);
          if (res.job?.status === 'completed') {
            loadBootstrap(true).catch(() => {});
          }
        } catch (err) {
          if (initial) showToast(err?.message || '读取安装器状态失败', 'error', 3500);
        }
      };

      startBtn.onclick = async () => {
        const installDir = dirIn.value.trim();
        if (!installDir) { showToast('请填写安装目录，例如 D:\\ComfyUI', 'error'); return; }
        startBtn.disabled = true;
        try {
          const res = await comfyApi('/api/collab/comfy/installer/start', {
            method: 'POST',
            body: JSON.stringify({
              installDir,
              variant: varSel.value,
              mirror: mirSel.value,
            }),
          });
          renderJob(res.job);
          showToast('已开始一键下载部署 ComfyUI', 'ok', 2800);
        } catch (err) {
          startBtn.disabled = false;
          showToast(err?.message || '启动部署失败', 'error', 4200);
        }
      };

      cancelBtn.onclick = async () => {
        try {
          const res = await comfyApi('/api/collab/comfy/installer/cancel', { method: 'POST', body: '{}' });
          renderJob(res.job);
          showToast('已取消部署', 'info', 2500);
        } catch (err) {
          showToast(err?.message || '取消失败', 'error');
        }
      };

      launchBtn.onclick = async () => {
        close();
        await loadBootstrap(true);
        handleComfyRuntimeAction();
      };

      refreshStatus(true);
      pollTimer = setInterval(() => {
        if (!modal.isConnected) { clearInterval(pollTimer); pollTimer = null; return; }
        if (statusData?.job && ['resolving', 'downloading', 'extracting', 'configuring'].includes(statusData.job.status)) {
          refreshStatus(false);
        }
      }, 1200);
    }, true);
  }

  function openCivitaiSearchModal() {
    let items = [];
    let nextCursor = '';
    let hasMore = false;
    let loading = false;
    let lastError = '';
    let activeImports = [];
    let pollTimer = null;
    const completedIds = new Set();
    const selectedVersionByModel = new Map();
    const translatedTextCache = new Map();
    const showTranslatedKeys = new Set();
    let civTab = 'search'; // 'search' | 'favorites' | 'downloaded'
    let savedFavorites = [];
    let savedDownloaded = [];
    let detailModelId = '';
    let detailHydrating = false;
    let detailImgIdx = 0;
    let savedListScroll = 0;

    const fmtMb = (bytes) => bytes > 0 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '未知大小';
    const fmtNum = (n) => {
      const v = Number(n) || 0;
      if (v >= 10000) return `${(v / 10000).toFixed(1)}w`;
      if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
      return String(v);
    };

    const ctrlStyle = 'background:var(--airy-surface-subtle,#23262b);color:var(--airy-ink,#e5e7eb);border:1px solid var(--airy-hairline,rgba(255,255,255,0.12));border-radius:8px;padding:7px 10px;font-size:12.5px;outline:none;height:34px;box-sizing:border-box;';
    const optStyle = 'background:var(--airy-surface-solid,#23262b);color:var(--airy-ink,#e5e7eb);';

    showModal('Civitai LoRA 搜索与一键导入', `
      <div id="cs-civ-nav-bar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <div class="cs-dir-chip-group" style="flex-wrap:wrap;">
          <button type="button" class="cs-seg-chip active" data-civ-tab="search" id="cs-civ-tab-search">🔍 市场搜索</button>
          <button type="button" class="cs-seg-chip" data-civ-tab="favorites" id="cs-civ-tab-fav">★ 收藏 (0)</button>
          <button type="button" class="cs-seg-chip" data-civ-tab="downloaded" id="cs-civ-tab-dl">✓ 已下载 (0)</button>
        </div>
        <button type="button" class="cs-btn sm ${state.bootstrap?.config?.civitaiApiKeyConfigured ? '' : 'lavender'}" id="cs-civ-key-toggle" style="height:30px;padding:0 11px;" title="配置 Civitai 账号 API Key，解锁需登录的模型下载">${state.bootstrap?.config?.civitaiApiKeyConfigured ? '✓ C站已配' : '🔑 配置C站'}</button>
      </div>
      <div id="cs-civ-search-bar" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px;">
        <input id="cs-civ-q" type="text" placeholder="搜关键词、#标签、@作者，或直接贴 Civitai 链接 / 模型 ID…" style="${ctrlStyle}flex:1;min-width:220px;">
        <select id="cs-civ-base" style="${ctrlStyle}width:136px;cursor:pointer;">
          <option value="" style="${optStyle}">全部底模</option>
          <option value="Illustrious" style="${optStyle}">Illustrious</option>
          <option value="NoobAI" style="${optStyle}">NoobAI</option>
          <option value="Pony" style="${optStyle}">Pony</option>
          <option value="SDXL 1.0" style="${optStyle}">SDXL 1.0</option>
          <option value="SDXL Turbo" style="${optStyle}">SDXL Turbo</option>
          <option value="Flux.1 D" style="${optStyle}">Flux.1 D</option>
          <option value="Flux.1 S" style="${optStyle}">Flux.1 S</option>
          <option value="Flux.2" style="${optStyle}">Flux.2</option>
          <option value="SD 1.5" style="${optStyle}">SD 1.5</option>
          <option value="Wan Video" style="${optStyle}">Wan Video</option>
          <option value="Qwen" style="${optStyle}">Qwen</option>
          <option value="Anima" style="${optStyle}">Anima</option>
        </select>
        <select id="cs-civ-sort" style="${ctrlStyle}width:112px;cursor:pointer;">
          <option value="Relevance" style="${optStyle}">最相关</option>
          <option value="Most Downloaded" style="${optStyle}" selected>最热下载</option>
          <option value="Highest Rated" style="${optStyle}">最高评分</option>
          <option value="Newest" style="${optStyle}">最新发布</option>
        </select>
        <label class="cs-check is-compact" style="font-size:12px;padding:0 4px;"><input type="checkbox" id="cs-civ-nsfw"><span>含 R18</span></label>
        <button type="button" class="cs-btn sm primary" id="cs-civ-go" style="height:34px;padding:0 16px;">搜索</button>
      </div>
      <div id="cs-civ-key-panel" style="display:none;margin-bottom:10px;padding:10px 12px;border-radius:10px;background:var(--airy-surface-subtle,rgba(124,106,247,0.08));border:1px solid var(--airy-hairline,rgba(124,106,247,0.28));">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div style="font-size:12.5px;font-weight:600;color:var(--airy-ink,#f1f5f9);">一键配置 Civitai 账号密钥（解锁需登录/授权的模型）</div>
          <a href="https://civitai.com/login?returnUrl=%2Fuser%2Faccount%23api-keys" target="_blank" rel="noopener noreferrer" id="cs-civ-open-auth" class="cs-btn sm primary" style="height:28px;display:inline-flex;align-items:center;gap:4px;">去 C 站登录 / 生成密钥 ↗</a>
        </div>
        <div class="cs-muted" style="font-size:11.5px;line-height:1.5;margin-bottom:8px;">① 点右上角按钮在浏览器登录或注册 C 站 → ② 页面最下方 API Keys 点 <b>+ Add API key</b> 并复制 → ③ 切回本窗口自动读取，或直接点「粘贴并保存」立即生效。</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <input id="cs-civ-key-input" type="password" autocomplete="off" placeholder="${state.bootstrap?.config?.civitaiApiKeyConfigured ? '已配置密钥（粘贴新密钥可覆盖）' : '粘贴 C 站 API Key（32 位字母数字）…'}" style="${ctrlStyle}flex:1;min-width:210px;height:32px;">
          <button type="button" class="cs-btn sm lavender" id="cs-civ-key-paste-save" style="height:32px;">粘贴并保存</button>
          <button type="button" class="cs-btn sm primary" id="cs-civ-key-save" style="height:32px;">保存</button>
          <button type="button" class="cs-btn sm" id="cs-civ-key-clear" style="height:32px;${state.bootstrap?.config?.civitaiApiKeyConfigured ? '' : 'display:none;'}">清除</button>
        </div>
      </div>
      <div id="cs-civ-jobs" style="margin-bottom:8px;"></div>
      <div id="cs-civ-list" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));grid-auto-rows:max-content;align-content:start;gap:12px;max-height:58vh;overflow-y:auto;padding:2px 4px 4px 2px;"></div>
      <div id="cs-civ-detail" style="display:none;max-height:66vh;overflow-y:auto;padding:2px 4px 4px 2px;"></div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px;padding-top:10px;border-top:1px solid var(--airy-hairline,rgba(255,255,255,0.08));gap:10px;flex-wrap:wrap;">
        <span class="cs-muted" style="font-size:11.5px;">支持 LORA / LoCon / DoRA 安全 .safetensors、点击预览图可看完整例图与简介。</span>
        <div style="display:flex;gap:8px;flex-shrink:0;">
          <button type="button" class="cs-btn sm" id="cs-civ-more" style="display:none;">加载更多</button>
          <button type="button" class="cs-btn sm" id="cs-civ-close">关闭</button>
        </div>
      </div>
    `, (modal, origClose) => {
      const dialogBox = $('.cs-modal', modal);
      if (dialogBox) {
        dialogBox.style.width = 'min(940px, 94vw)';
        dialogBox.style.maxWidth = '94vw';
      }
      let waitingClipboardAuth = false;
      const onWindowFocusCheckKey = async () => {
        if (!waitingClipboardAuth || !modal.isConnected) return;
        waitingClipboardAuth = false;
        try {
          const clip = String(await navigator.clipboard.readText() || '').trim();
          if (/^[a-f0-9]{32,64}$/i.test(clip)) {
            const keyIn = $('#cs-civ-key-input', modal);
            if (keyIn && !keyIn.value.trim()) {
              keyIn.value = clip;
              keyPanelEl.style.display = 'block';
              showToast('已自动读取你刚复制的 C 站 API Key，点「保存」立即生效', 'ok', 4200);
            }
          }
        } catch {}
      };
      window.addEventListener('focus', onWindowFocusCheckKey);

      const close = () => {
        window.removeEventListener('focus', onWindowFocusCheckKey);
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        origClose();
      };
      $('#cs-modal-x', modal).onclick = close;
      $('#cs-civ-close', modal).onclick = close;
      modal.onclick = (e) => { if (e.target === modal) close(); };

      const searchBarEl = $('#cs-civ-search-bar', modal);
      const keyPanelEl = $('#cs-civ-key-panel', modal);
      const keyToggleBtn = $('#cs-civ-key-toggle', modal);
      const keyInputEl = $('#cs-civ-key-input', modal);
      const keyClearBtn = $('#cs-civ-key-clear', modal);
      const listEl = $('#cs-civ-list', modal);
      const detailEl = $('#cs-civ-detail', modal);
      const jobsEl = $('#cs-civ-jobs', modal);
      const moreBtn = $('#cs-civ-more', modal);

      const syncKeyUi = (configured) => {
        if (state.bootstrap?.config) state.bootstrap.config.civitaiApiKeyConfigured = Boolean(configured);
        if (keyToggleBtn) {
          keyToggleBtn.textContent = configured ? '✓ C站已配' : '🔑 配置C站';
          keyToggleBtn.classList.toggle('lavender', !configured);
        }
        if (keyClearBtn) keyClearBtn.style.display = configured ? '' : 'none';
        if (keyInputEl) {
          keyInputEl.placeholder = configured ? '已配置密钥（粘贴新密钥可覆盖）' : '粘贴 C 站 API Key（32 位字母数字）…';
        }
      };

      const saveCivitaiKey = async (rawKey) => {
        const val = String(rawKey || '').trim();
        if (!val) { showToast('请先粘贴 Civitai API Key', 'error'); return; }
        try {
          const res = await comfyApi('/api/collab/comfy/config', {
            method: 'PUT',
            body: JSON.stringify({ civitaiApiKey: val }),
          });
          if (state.bootstrap && res?.config) state.bootstrap.config = res.config;
          const isCleared = val === 'CLEAR';
          syncKeyUi(!isCleared);
          if (keyInputEl) keyInputEl.value = '';
          if (!isCleared) keyPanelEl.style.display = 'none';
          showToast(isCleared ? '已清除 Civitai API Key' : 'Civitai API Key 已保存生效，现在可直接下载需登录模型！', 'ok', 3600);
        } catch (err) {
          showToast(err?.message || '保存 Civitai API Key 失败', 'error', 4000);
        }
      };

      keyToggleBtn.onclick = () => {
        keyPanelEl.style.display = keyPanelEl.style.display === 'none' ? 'block' : 'none';
        if (keyPanelEl.style.display === 'block') keyInputEl?.focus();
      };
      $('#cs-civ-open-auth', modal).onclick = () => {
        waitingClipboardAuth = true;
        showToast('请在打开的浏览器中登录 C 站并复制 API Key，切回此窗口会自动读取', 'info', 4500);
      };
      $('#cs-civ-key-save', modal).onclick = () => saveCivitaiKey(keyInputEl.value);
      $('#cs-civ-key-paste-save', modal).onclick = async () => {
        let v = String(keyInputEl.value || '').trim();
        if (!v) {
          try { v = String(await navigator.clipboard.readText() || '').trim(); } catch {}
        }
        if (!v) { showToast('剪贴板为空，请先在 C 站复制 API Key 后重试', 'error'); return; }
        keyInputEl.value = v;
        await saveCivitaiKey(v);
      };
      keyClearBtn.onclick = () => saveCivitaiKey('CLEAR');

      const findAnyModelById = (mid) => {
        const id = String(mid || '');
        if (!id) return null;
        return items.find((x) => x.modelId === id)
          || savedFavorites.find((x) => x.modelId === id)
          || savedDownloaded.find((x) => x.modelId === id)
          || null;
      };

      const isModelFavorited = (mid) => savedFavorites.some((x) => x.modelId === String(mid || ''));

      const syncCivTabs = () => {
        const favBtn = $('#cs-civ-tab-fav', modal);
        const dlBtn = $('#cs-civ-tab-dl', modal);
        if (favBtn) favBtn.textContent = `★ 收藏 (${savedFavorites.length})`;
        if (dlBtn) dlBtn.textContent = `✓ 已下载 (${savedDownloaded.length})`;
        modal.querySelectorAll('[data-civ-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.civTab === civTab);
        });
        if (!detailModelId) {
          searchBarEl.style.display = civTab === 'search' ? 'flex' : 'none';
        }
      };

      const refreshSaved = async () => {
        try {
          const res = await comfyApi('/api/collab/comfy/civitai/saved');
          if (Array.isArray(res?.favorites)) savedFavorites = res.favorites;
          if (Array.isArray(res?.downloaded)) savedDownloaded = res.downloaded;
          syncCivTabs();
          if (civTab !== 'search' || detailModelId) {
            renderList();
            if (detailModelId) renderDetail();
          }
        } catch {}
      };

      const toggleFavoriteModel = async (itemObj) => {
        if (!itemObj?.modelId) return;
        try {
          const res = await comfyApi('/api/collab/comfy/civitai/favorite', {
            method: 'POST',
            body: JSON.stringify({ item: itemObj }),
          });
          if (Array.isArray(res?.favorites)) savedFavorites = res.favorites;
          syncCivTabs();
          renderList();
          if (detailModelId) renderDetail();
          showToast(res?.favorited ? `已收藏「${itemObj.name}」` : `已取消收藏「${itemObj.name}」`, 'ok', 2200);
        } catch (err) {
          showToast(err?.message || '收藏操作失败', 'error', 3000);
        }
      };

      const openModelDetail = async (modelId) => {
        savedListScroll = listEl.scrollTop;
        detailModelId = String(modelId || '');
        detailImgIdx = 0;
        const found = findAnyModelById(detailModelId);
        renderDetail();
        if (found && (found.needsHydrate || (!found.description && !(found.images || []).length)) && /^\d+$/.test(detailModelId)) {
          detailHydrating = true;
          renderDetail();
          try {
            const res = await comfyApi(`/api/collab/comfy/civitai/search?q=${encodeURIComponent(detailModelId)}&nsfw=1&limit=1`);
            const fresh = Array.isArray(res?.items) ? res.items[0] : null;
            if (fresh) {
              Object.assign(found, fresh, {
                alreadyInstalled: found.alreadyInstalled || fresh.alreadyInstalled,
                needsHydrate: false,
              });
            }
          } catch {} finally {
            detailHydrating = false;
            if (detailModelId === String(modelId || '')) renderDetail();
          }
        }
      };

      modal.querySelectorAll('[data-civ-tab]').forEach((btn) => {
        btn.onclick = () => {
          civTab = btn.dataset.civTab || 'search';
          detailModelId = '';
          detailHydrating = false;
          renderDetail();
          syncCivTabs();
          renderList();
        };
      });

      const startImportVersion = async (verId, modelId, btnEl) => {
        const item = findAnyModelById(modelId) || items.find((x) => x.versionId === verId) || savedFavorites.find((x) => x.versionId === verId) || savedDownloaded.find((x) => x.versionId === verId);
        if (btnEl) {
          btnEl.disabled = true;
          btnEl.textContent = '准备下载…';
        }
        try {
          await comfyApi('/api/collab/comfy/civitai/import', {
            method: 'POST',
            body: JSON.stringify({
              versionId: verId,
              aliases: item?.name || '',
            }),
          });
          showToast(`已开始下载导入「${item?.name || verId}」`, 'ok', 2800);
          await refreshImports();
        } catch (err) {
          if (btnEl) {
            btnEl.disabled = false;
            btnEl.textContent = '一键下载导入';
          }
          showToast(err.message || '启动导入失败', 'error', 4000);
        }
      };

      const renderDetail = () => {
        const it = detailModelId ? findAnyModelById(detailModelId) : null;
        if (!it) {
          detailModelId = '';
          searchBarEl.style.display = civTab === 'search' ? 'flex' : 'none';
          listEl.style.display = 'grid';
          detailEl.style.display = 'none';
          moreBtn.style.display = (civTab !== 'search' || !hasMore || loading) ? 'none' : '';
          return;
        }
        searchBarEl.style.display = 'none';
        listEl.style.display = 'none';
        detailEl.style.display = 'block';
        moreBtn.style.display = 'none';

        const vers = Array.isArray(it.versions) && it.versions.length ? it.versions : [it];
        const chosenVid = selectedVersionByModel.get(it.modelId) || it.versionId;
        const cur = vers.find((v) => v.versionId === chosenVid) || vers[0];
        const imgs = Array.isArray(cur.images) && cur.images.length
          ? cur.images
          : (cur.previewUrl ? [{ thumbUrl: cur.previewUrl, fullUrl: cur.previewUrl, prompt: '' }] : []);
        if (detailImgIdx >= imgs.length) detailImgIdx = 0;
        const activeImg = imgs[detailImgIdx] || null;
        const runningJob = activeImports.find((j) => j.versionId === cur.versionId && ['downloading', 'verifying'].includes(j.status));
        const doneJob = activeImports.find((j) => j.versionId === cur.versionId && j.status === 'completed');
        const installed = cur.alreadyInstalled || Boolean(doneJob);
        const btnLabel = runningJob ? `下载中 ${runningJob.percent}%` : installed ? '已安装 ✓' : '一键下载导入';
        const allTrigs = (cur.trainedWords || []).join(', ');
        const descBlocks = [
          cur.description ? `【版本说明】\n${cur.description}` : '',
          it.description ? `【模型简介】\n${it.description}` : '',
        ].filter(Boolean).join('\n\n');

        const descKey = `desc:${it.modelId}:${cur.versionId}`;
        const descZh = translatedTextCache.get(descKey) || '';
        const showingDescZh = Boolean(descZh && showTranslatedKeys.has(descKey));
        const imgPromptKey = `imgp:${it.modelId}:${cur.versionId}:${detailImgIdx}`;
        const imgPromptZh = translatedTextCache.get(imgPromptKey) || '';
        const showingImgPromptZh = Boolean(imgPromptZh && showTranslatedKeys.has(imgPromptKey));

        detailEl.innerHTML = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--airy-hairline,rgba(255,255,255,0.08));">
            <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
              <button type="button" class="cs-btn sm" id="cs-civ-back">← 返回列表</button>
              <div style="min-width:0;flex:1;">
                <div style="font-weight:700;font-size:15px;color:var(--airy-ink,#f1f5f9);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(it.name)}">${esc(it.name)}</div>
                <div class="cs-muted" style="font-size:11.5px;display:flex;gap:10px;flex-wrap:wrap;margin-top:2px;">
                  ${it.creator ? `<span>作者 @${esc(it.creator)}</span>` : ''}
                  ${it.downloads ? `<span>下载 ${esc(fmtNum(it.downloads))}</span>` : ''}
                  ${it.likes ? `<span>点赞 ${esc(fmtNum(it.likes))}</span>` : ''}
                </div>
              </div>
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
              <button type="button" class="cs-btn sm ${isModelFavorited(it.modelId) ? 'lavender' : ''}" id="cs-civ-detail-fav" style="height:28px;${isModelFavorited(it.modelId) ? 'color:#fbbf24;border-color:rgba(245,158,11,0.45);' : ''}">${isModelFavorited(it.modelId) ? '★ 已收藏' : '☆ 收藏'}</button>
              <a href="${esc(it.modelUrl)}" target="_blank" rel="noopener noreferrer" class="cs-btn sm" style="height:28px;display:inline-flex;align-items:center;gap:4px;">Civitai 原页 ↗</a>
            </div>
          </div>
          ${detailHydrating ? '<div class="cs-muted" style="font-size:12px;margin-bottom:10px;">正在从 Civitai 补全完整例图与作者简介…</div>' : ''}
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px;align-items:start;">
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="position:relative;min-height:260px;max-height:46vh;border-radius:10px;background:#14161a;border:1px solid var(--airy-hairline,rgba(255,255,255,0.1));display:flex;align-items:center;justify-content:center;overflow:hidden;">
                ${activeImg
                  ? `<img src="${esc(activeImg.fullUrl || activeImg.thumbUrl)}" alt="${esc(it.name)}" referrerpolicy="no-referrer" style="max-width:100%;max-height:46vh;object-fit:contain;display:block;">`
                  : '<span class="cs-muted" style="font-size:12px;">暂无预览图</span>'}
                ${imgs.length > 1 ? `
                  <button type="button" id="cs-civ-prev-img" class="cs-btn sm" style="position:absolute;left:8px;top:50%;transform:translateY(-50%);background:rgba(15,17,22,0.78);color:#fff;border-color:rgba(255,255,255,0.2);padding:4px 9px;">‹</button>
                  <button type="button" id="cs-civ-next-img" class="cs-btn sm" style="position:absolute;right:8px;top:50%;transform:translateY(-50%);background:rgba(15,17,22,0.78);color:#fff;border-color:rgba(255,255,255,0.2);padding:4px 9px;">›</button>
                  <span style="position:absolute;bottom:8px;right:8px;padding:2px 8px;border-radius:999px;background:rgba(15,17,22,0.78);color:#e5e7eb;font-size:11px;">${detailImgIdx + 1} / ${imgs.length}</span>
                ` : ''}
              </div>
              ${imgs.length > 1 ? `
                <div style="display:flex;gap:6px;overflow-x:auto;padding-bottom:2px;">
                  ${imgs.map((im, i) => `
                    <button type="button" data-civ-thumb="${i}" style="padding:0;border:2px solid ${i === detailImgIdx ? 'var(--airy-accent,#7c6af7)' : 'transparent'};border-radius:6px;overflow:hidden;width:54px;height:54px;flex-shrink:0;background:#181a1e;cursor:pointer;">
                      <img src="${esc(im.thumbUrl)}" referrerpolicy="no-referrer" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block;">
                    </button>
                  `).join('')}
                </div>
              ` : ''}
              ${activeImg?.prompt ? `
                <div style="padding:8px 10px;border-radius:8px;background:var(--airy-surface-subtle,rgba(255,255,255,0.04));border:1px solid var(--airy-hairline,rgba(255,255,255,0.08));">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;">
                    <span class="cs-muted" style="font-size:11px;font-weight:600;">该例图提示词${showingImgPromptZh ? '（已汉化）' : ''}</span>
                    <div style="display:flex;gap:5px;">
                      <button type="button" class="cs-btn sm" id="cs-civ-trans-img-prompt" style="height:24px;font-size:11px;padding:0 8px;">${showingImgPromptZh ? '查看原文' : '一键汉化'}</button>
                      <button type="button" class="cs-btn sm" id="cs-civ-copy-img-prompt" style="height:24px;font-size:11px;padding:0 8px;" title="复制原始英文提示词">复制英文</button>
                    </div>
                  </div>
                  <div class="cs-muted" style="font-size:11.5px;line-height:1.45;max-height:74px;overflow-y:auto;word-break:break-word;white-space:pre-wrap;">${esc(showingImgPromptZh ? imgPromptZh : activeImg.prompt)}</div>
                </div>
              ` : ''}
            </div>

            <div style="display:flex;flex-direction:column;gap:10px;">
              ${vers.length > 1 ? `
                <div>
                  <div class="cs-muted" style="font-size:11.5px;margin-bottom:4px;">选择版本（共 ${vers.length} 个）</div>
                  <select id="cs-civ-detail-ver" style="${ctrlStyle}width:100%;cursor:pointer;">
                    ${vers.map((v) => `<option value="${esc(v.versionId)}" ${v.versionId === cur.versionId ? 'selected' : ''} style="${optStyle}">${esc(v.versionName || v.versionId)} · ${esc(v.baseModel || 'LoRA')} · ${esc(fmtMb(v.sizeBytes))}</option>`).join('')}
                  </select>
                </div>
              ` : ''}
              <div style="display:flex;gap:6px;flex-wrap:wrap;font-size:11.5px;">
                <span style="padding:3px 8px;border-radius:6px;background:var(--airy-surface-subtle,rgba(255,255,255,0.06));border:1px solid var(--airy-hairline,rgba(255,255,255,0.1));">底模：${esc(cur.baseModel || cur.family || 'LoRA')}</span>
                <span style="padding:3px 8px;border-radius:6px;background:var(--airy-surface-subtle,rgba(255,255,255,0.06));border:1px solid var(--airy-hairline,rgba(255,255,255,0.1));">大小：${esc(fmtMb(cur.sizeBytes))}</span>
                ${cur.filename ? `<span class="cs-muted" style="padding:3px 8px;border-radius:6px;background:var(--airy-surface-subtle,rgba(255,255,255,0.04));border:1px solid var(--airy-hairline,rgba(255,255,255,0.08));max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(cur.filename)}">${esc(cur.filename)}</span>` : ''}
              </div>

              <div style="padding:9px 10px;border-radius:8px;background:var(--airy-surface-subtle,rgba(255,255,255,0.04));border:1px solid var(--airy-hairline,rgba(255,255,255,0.09));">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
                  <span style="font-size:12px;font-weight:600;">触发词</span>
                  ${allTrigs ? `<button type="button" class="cs-btn sm" id="cs-civ-copy-trig" style="height:24px;font-size:11px;padding:0 8px;">复制触发词</button>` : ''}
                </div>
                <div style="font-size:12px;line-height:1.5;word-break:break-word;color:var(--airy-ink,#e5e7eb);">${allTrigs ? esc(allTrigs) : '<span class="cs-muted">作者未填写固定触发词</span>'}</div>
              </div>

              <button type="button" class="cs-btn ${installed ? '' : 'primary'}" id="cs-civ-detail-import" style="height:36px;width:100%;font-weight:600;" ${installed || runningJob ? 'disabled' : ''}>${esc(btnLabel)}</button>

              ${descBlocks ? `
                <div style="padding:9px 10px;border-radius:8px;background:var(--airy-surface-subtle,rgba(255,255,255,0.03));border:1px solid var(--airy-hairline,rgba(255,255,255,0.08));">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;">
                    <span class="cs-muted" style="font-size:11.5px;font-weight:600;">作者介绍与使用说明${showingDescZh ? '（已汉化）' : ''}</span>
                    <button type="button" class="cs-btn sm ${showingDescZh ? '' : 'lavender'}" id="cs-civ-trans-desc" style="height:24px;font-size:11px;padding:0 9px;" title="免费一键翻译为简体中文（可随时切回原文）">${showingDescZh ? '查看原文' : '一键汉化'}</button>
                  </div>
                  <div style="font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word;max-height:180px;overflow-y:auto;color:var(--airy-ink,#d1d5db);">${esc(showingDescZh ? descZh : descBlocks)}</div>
                </div>
              ` : ''}

              ${Array.isArray(it.tags) && it.tags.length ? `
                <div style="display:flex;gap:5px;flex-wrap:wrap;">
                  ${it.tags.map((t) => `<button type="button" class="cs-btn sm" data-civ-tag="${esc(t)}" style="height:24px;font-size:11px;padding:0 8px;" title="点击按 #${esc(t)} 搜索">#${esc(t)}</button>`).join('')}
                </div>
              ` : ''}
            </div>
          </div>
        `;

        $('#cs-civ-back', detailEl).onclick = () => {
          detailModelId = '';
          detailHydrating = false;
          renderDetail();
          listEl.scrollTop = savedListScroll;
        };
        $('#cs-civ-detail-fav', detailEl)?.addEventListener('click', () => {
          toggleFavoriteModel(it);
        });
        $('#cs-civ-prev-img', detailEl)?.addEventListener('click', () => {
          detailImgIdx = (detailImgIdx - 1 + imgs.length) % imgs.length;
          renderDetail();
        });
        $('#cs-civ-next-img', detailEl)?.addEventListener('click', () => {
          detailImgIdx = (detailImgIdx + 1) % imgs.length;
          renderDetail();
        });
        detailEl.querySelectorAll('[data-civ-thumb]').forEach((tb) => {
          tb.onclick = () => {
            detailImgIdx = Number(tb.dataset.civThumb) || 0;
            renderDetail();
          };
        });
        $('#cs-civ-detail-ver', detailEl)?.addEventListener('change', (ev) => {
          selectedVersionByModel.set(it.modelId, ev.target.value);
          detailImgIdx = 0;
          renderDetail();
          renderList();
        });
        $('#cs-civ-detail-import', detailEl)?.addEventListener('click', (ev) => {
          startImportVersion(cur.versionId, it.modelId, ev.currentTarget);
        });
        $('#cs-civ-copy-trig', detailEl)?.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(allTrigs); showToast('已复制触发词', 'ok'); }
          catch { showToast('复制失败', 'error'); }
        });
        const toggleTranslate = async (key, sourceText, btnEl) => {
          if (showTranslatedKeys.has(key)) {
            showTranslatedKeys.delete(key);
            renderDetail();
            return;
          }
          if (translatedTextCache.has(key)) {
            showTranslatedKeys.add(key);
            renderDetail();
            return;
          }
          if (btnEl) { btnEl.disabled = true; btnEl.textContent = '翻译中…'; }
          try {
            const res = await comfyApi('/api/collab/comfy/civitai/translate', {
              method: 'POST',
              body: JSON.stringify({ text: sourceText }),
            });
            const zh = String(res?.translated || '').trim();
            if (!zh) throw new Error('翻译结果为空');
            translatedTextCache.set(key, zh);
            showTranslatedKeys.add(key);
            renderDetail();
          } catch (err) {
            if (btnEl) { btnEl.disabled = false; btnEl.textContent = '一键汉化'; }
            showToast(err?.message || '翻译失败，请稍后重试', 'error', 3500);
          }
        };
        $('#cs-civ-trans-desc', detailEl)?.addEventListener('click', (ev) => {
          toggleTranslate(descKey, descBlocks, ev.currentTarget);
        });
        $('#cs-civ-trans-img-prompt', detailEl)?.addEventListener('click', (ev) => {
          if (activeImg?.prompt) toggleTranslate(imgPromptKey, activeImg.prompt, ev.currentTarget);
        });
        $('#cs-civ-copy-img-prompt', detailEl)?.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(activeImg.prompt); showToast('已复制该例图提示词', 'ok'); }
          catch { showToast('复制失败', 'error'); }
        });
        detailEl.querySelectorAll('[data-civ-tag]').forEach((tb) => {
          tb.onclick = () => {
            civTab = 'search';
            detailModelId = '';
            detailHydrating = false;
            syncCivTabs();
            renderDetail();
            $('#cs-civ-q', modal).value = `#${tb.dataset.civTag}`;
            doSearch(false);
          };
        });
      };

      const renderJobs = () => {
        const visible = activeImports.filter((j) => ['downloading', 'verifying', 'failed', 'completed'].includes(j.status)).slice(0, 4);
        if (!visible.length) { jobsEl.innerHTML = ''; return; }
        jobsEl.innerHTML = visible.map((j) => {
          const isRunning = j.status === 'downloading' || j.status === 'verifying';
          const speedTag = j.speedBytesPerSec > 0 ? ` · ${formatDlBytes(j.speedBytesPerSec)}/s` : '';
          const segTag = Number(j.segments || 0) > 1 ? ` · ${j.segments}线程` : '';
          const statusTxt = j.status === 'downloading'
            ? `下载中 ${j.percent}% (${fmtMb(j.bytesDownloaded)} / ${fmtMb(j.totalBytes)}${speedTag}${segTag})`
            : j.status === 'verifying'
              ? '校验 SafeTensor 与 SHA-256…'
              : j.status === 'completed'
                ? '已导入到 LoRA 角色库 ✓'
                : `失败：${j.error || '未知错误'}`;
          const needsAuth = j.status === 'failed' && /API Key|登录|401|403/i.test(String(j.error || ''));
          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:8px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);margin-bottom:6px;font-size:12px;">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(j.name)}</div>
              <div class="cs-muted" style="font-size:11.5px;">${esc(statusTxt)}</div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              ${j.status === 'completed' ? `<button type="button" class="cs-btn sm lavender" data-civ-view-newest="1">去最新查看</button>` : ''}
              ${needsAuth ? `<button type="button" class="cs-btn sm lavender" data-civ-open-key="1">去配置 Key</button>` : ''}
              ${j.status === 'failed' && j.versionId ? `<button type="button" class="cs-btn sm" data-civ-retry-ver="${esc(j.versionId)}" data-civ-retry-name="${esc(j.name || '')}">重试</button>` : ''}
              ${isRunning ? `<button type="button" class="cs-btn sm" data-civ-cancel="${esc(j.id)}">取消</button>` : ''}
            </div>
          </div>`;
        }).join('');
        jobsEl.querySelectorAll('[data-civ-view-newest]').forEach((b) => {
          b.onclick = async () => {
            close();
            state.viewTab = 'loras';
            state.loraLibFilter = 'newest';
            state.loraLibFamily = 'all';
            state.loraLibQuery = '';
            try {
              const fresh = await comfyApi('/api/collab/comfy/loras?limit=300');
              if (Array.isArray(fresh?.items)) state.lorasCache = fresh.items;
            } catch {}
            renderBody();
          };
        });
        jobsEl.querySelectorAll('[data-civ-open-key]').forEach((b) => {
          b.onclick = () => {
            keyPanelEl.style.display = 'block';
            keyInputEl?.focus();
          };
        });
        jobsEl.querySelectorAll('[data-civ-retry-ver]').forEach((b) => {
          b.onclick = () => startImportVersion(b.dataset.civRetryVer, '', b);
        });
        jobsEl.querySelectorAll('[data-civ-cancel]').forEach((b) => {
          b.onclick = async () => {
            try {
              await comfyApi(`/api/collab/comfy/civitai/imports/${encodeURIComponent(b.dataset.civCancel)}/cancel`, { method: 'POST', body: '{}' });
              await refreshImports();
            } catch (err) { showToast(err.message, 'error'); }
          };
        });
      };

      const renderList = () => {
        const activeList = civTab === 'favorites'
          ? savedFavorites
          : (civTab === 'downloaded' ? savedDownloaded : items);
        moreBtn.style.display = (detailModelId || civTab !== 'search' || !hasMore || loading) ? 'none' : '';
        if (civTab === 'search' && loading && !items.length) {
          listEl.innerHTML = '<div class="cs-empty-box" style="grid-column:1/-1;padding:28px;">正在搜索 Civitai…</div>';
          return;
        }
        if (civTab === 'search' && lastError && !items.length) {
          listEl.innerHTML = `<div class="cs-empty-box" style="grid-column:1/-1;padding:28px;display:flex;flex-direction:column;align-items:center;gap:10px;">
            <div style="color:#f87171;">${esc(lastError)}</div>
            <button type="button" class="cs-btn sm primary" id="cs-civ-retry">重新搜索</button>
          </div>`;
          $('#cs-civ-retry', listEl)?.addEventListener('click', () => doSearch(false));
          return;
        }
        if (!activeList.length) {
          const emptyMsg = civTab === 'favorites'
            ? '还没有收藏的 Civitai LoRA，在搜索结果里点「☆」即可收藏到这里方便随时回看。'
            : civTab === 'downloaded'
              ? '还没有通过 Civitai 下载过 LoRA，下载后会自动保存在这里，随时可以点图回看例图与汉化简介。'
              : '未找到匹配的 SafeTensor LoRA，可试试英文关键词、#标签，或直接粘贴 Civitai 详情页链接';
          listEl.innerHTML = `<div class="cs-empty-box" style="grid-column:1/-1;padding:28px;">${emptyMsg}</div>`;
          return;
        }
        listEl.innerHTML = activeList.map((it) => {
          const vers = Array.isArray(it.versions) && it.versions.length ? it.versions : [it];
          const chosenVid = selectedVersionByModel.get(it.modelId) || it.versionId;
          const cur = vers.find((v) => v.versionId === chosenVid) || vers[0];
          const runningJob = activeImports.find((j) => j.versionId === cur.versionId && ['downloading', 'verifying'].includes(j.status));
          const doneJob = activeImports.find((j) => j.versionId === cur.versionId && j.status === 'completed');
          const installed = cur.alreadyInstalled || Boolean(doneJob);
          const faved = isModelFavorited(it.modelId);
          const trigStr = (cur.trainedWords || []).slice(0, 4).join(', ');
          const btnLabel = runningJob
            ? `下载中 ${runningJob.percent}%`
            : installed
              ? '已安装 ✓'
              : '一键下载导入';
          return `<div style="display:flex;flex-direction:column;border-radius:10px;overflow:hidden;border:1px solid rgba(255,255,255,0.09);background:#22252a;min-height:268px;">
            <div data-civ-detail="${esc(it.modelId)}" title="点击查看完整例图、简介与全部触发词" style="position:relative;height:164px;flex-shrink:0;background:#181a1e;display:flex;align-items:center;justify-content:center;overflow:hidden;cursor:pointer;">
              ${cur.previewUrl
                ? `<img src="${esc(cur.previewUrl)}" alt="${esc(it.name)}" referrerpolicy="no-referrer" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block;" onerror="this.style.display='none'">`
                : `<span class="cs-muted" style="font-size:12px;">${it.needsHydrate ? '点击加载完整例图与简介' : '无预览图'}</span>`}
              <div style="position:absolute;inset:0;background:linear-gradient(to bottom,rgba(0,0,0,0.35) 0%,transparent 35%,transparent 65%,rgba(0,0,0,0.45) 100%);pointer-events:none;"></div>
              <span style="position:absolute;top:7px;left:7px;padding:2px 7px;border-radius:6px;background:rgba(20,22,26,0.82);border:1px solid rgba(255,255,255,0.12);color:#e5e7eb;font-size:10.5px;font-weight:500;">${esc(cur.baseModel || cur.family || 'LoRA')}</span>
              <span style="position:absolute;top:7px;right:7px;padding:2px 7px;border-radius:6px;background:rgba(20,22,26,0.82);border:1px solid rgba(255,255,255,0.12);color:#cbd5e1;font-size:10.5px;">${esc(fmtMb(cur.sizeBytes))}</span>
              ${Array.isArray(cur.images) && cur.images.length > 1 ? `<span style="position:absolute;bottom:6px;right:7px;padding:1px 6px;border-radius:5px;background:rgba(20,22,26,0.78);color:#e5e7eb;font-size:10px;">${cur.images.length} 图 · 详情</span>` : '<span style="position:absolute;bottom:6px;right:7px;padding:1px 6px;border-radius:5px;background:rgba(20,22,26,0.72);color:#cbd5e1;font-size:10px;">点图看详情</span>'}
            </div>
            <div style="padding:10px;display:flex;flex-direction:column;gap:6px;flex:1;">
              <div data-civ-detail="${esc(it.modelId)}" style="font-weight:600;font-size:12.5px;color:#f1f5f9;line-height:1.35;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:34px;cursor:pointer;" title="${esc(it.name)}（点击查看详情）">${esc(it.name)}</div>
              ${vers.length > 1 ? `
                <select data-civ-ver-model="${esc(it.modelId)}" style="background:#1b1e23;color:#cbd5e1;border:1px solid rgba(255,255,255,0.1);border-radius:6px;padding:3px 6px;font-size:11px;width:100%;outline:none;">
                  ${vers.map((v) => `<option value="${esc(v.versionId)}" ${v.versionId === cur.versionId ? 'selected' : ''} style="background:#1b1e23;color:#e5e7eb;">${esc(v.versionName || v.versionId)} (${esc(v.baseModel || 'LoRA')})</option>`).join('')}
                </select>
              ` : ''}
              <div class="cs-muted" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(trigStr)}">${trigStr ? `触发词：${esc(trigStr)}` : '无固定触发词'}</div>
              <div style="margin-top:auto;display:flex;gap:6px;align-items:center;padding-top:4px;">
                <button type="button" class="cs-btn sm ${installed ? '' : 'primary'}" style="flex:1;height:30px;" data-civ-import="${esc(cur.versionId)}" data-civ-model="${esc(it.modelId)}" ${installed || runningJob ? 'disabled' : ''}>${esc(btnLabel)}</button>
                <button type="button" class="cs-btn sm" style="height:30px;padding:0 9px;${faved ? 'color:#fbbf24;border-color:rgba(245,158,11,0.45);' : ''}" data-civ-fav="${esc(it.modelId)}" title="${faved ? '取消收藏' : '收藏这个 LoRA'}">${faved ? '★' : '☆'}</button>
                <a href="${esc(it.modelUrl)}" target="_blank" rel="noopener noreferrer" class="cs-btn sm" style="height:30px;display:inline-flex;align-items:center;" title="在 Civitai 打开详情页">↗</a>
              </div>
            </div>
          </div>`;
        }).join('');

        listEl.querySelectorAll('[data-civ-detail]').forEach((el) => {
          el.onclick = () => openModelDetail(el.dataset.civDetail);
        });
        listEl.querySelectorAll('[data-civ-fav]').forEach((b) => {
          b.onclick = () => {
            const target = findAnyModelById(b.dataset.civFav);
            if (target) toggleFavoriteModel(target);
          };
        });
        listEl.querySelectorAll('[data-civ-ver-model]').forEach((sel) => {
          sel.onchange = () => {
            selectedVersionByModel.set(sel.dataset.civVerModel, sel.value);
            renderList();
          };
        });
        listEl.querySelectorAll('[data-civ-import]').forEach((b) => {
          b.onclick = () => startImportVersion(b.dataset.civImport, b.dataset.civModel, b);
        });
      };

      const refreshImports = async () => {
        try {
          const res = await comfyApi('/api/collab/comfy/civitai/imports');
          activeImports = Array.isArray(res?.items) ? res.items : [];
          let newlyDone = false;
          for (const j of activeImports) {
            if (j.status === 'completed' && !completedIds.has(j.id)) {
              completedIds.add(j.id);
              newlyDone = true;
            }
          }
          renderJobs();
          renderList();
          if (detailModelId) renderDetail();
          if (newlyDone) {
            showToast('Civitai LoRA 已导入完成！已标为 NEW 并置顶到角色库「最新」', 'ok', 3600);
            refreshSaved();
            comfyApi('/api/collab/comfy/loras?limit=300').then((fresh) => {
              if (Array.isArray(fresh?.items)) state.lorasCache = fresh.items;
              if (state.viewTab === 'loras') renderBody();
            }).catch(() => {});
            loadBootstrap(true).catch(() => {});
          }
        } catch {}
      };

      const doSearch = async (append = false) => {
        if (loading) return;
        loading = true;
        lastError = '';
        if (!append) { items = []; nextCursor = ''; hasMore = false; }
        renderList();
        try {
          const q = $('#cs-civ-q', modal).value.trim();
          const baseModel = $('#cs-civ-base', modal).value;
          const sortEl = $('#cs-civ-sort', modal);
          if (q && !append && !sortEl.dataset.userPicked && sortEl.value === 'Most Downloaded') {
            sortEl.value = 'Relevance';
          }
          const sort = sortEl.value;
          const nsfw = $('#cs-civ-nsfw', modal).checked ? '1' : '0';
          const qs = new URLSearchParams({ q, baseModel, sort, nsfw, limit: '20' });
          if (append && nextCursor) qs.set('cursor', nextCursor);
          const res = await comfyApi(`/api/collab/comfy/civitai/search?${qs.toString()}`);
          const nextItems = Array.isArray(res?.items) ? res.items : [];
          items = append ? [...items, ...nextItems] : nextItems;
          nextCursor = String(res?.nextCursor || '');
          hasMore = Boolean(res?.hasMore && nextCursor);
        } catch (err) {
          lastError = err?.message || '搜索 Civitai 失败，请检查网络连接或稍后重试';
          showToast(lastError, 'error', 4000);
        } finally {
          loading = false;
          renderList();
        }
      };

      $('#cs-civ-go', modal).onclick = () => doSearch(false);
      $('#cs-civ-q', modal).onkeydown = (ev) => { if (ev.key === 'Enter') doSearch(false); };
      $('#cs-civ-base', modal).onchange = () => doSearch(false);
      $('#cs-civ-sort', modal).onchange = (ev) => { ev.currentTarget.dataset.userPicked = '1'; doSearch(false); };
      $('#cs-civ-nsfw', modal).onchange = () => doSearch(false);
      moreBtn.onclick = () => doSearch(true);

      refreshSaved();
      refreshImports();
      doSearch(false);
      pollTimer = setInterval(() => {
        if (!modal.isConnected) { clearInterval(pollTimer); pollTimer = null; return; }
        if (activeImports.some((j) => j.status === 'downloading' || j.status === 'verifying')) {
          refreshImports();
        }
      }, 1500);
    }, true);
  }

  function openImportLoraModal(wf) {
    showModal('安全导入外部 LoRA (.safetensors)', `
      <p class="cs-muted" style="margin:0;">仅支持安全的 <code>.safetensors</code> 文件（会自动校验文件头并复制到 ComfyUI <code>models/loras/agentchat-external/</code> 目录）。大于 64MB 的文件建议直接粘贴本机路径导入。</p>
      <div class="cs-field">
        <label>方式 A：本机 LoRA 文件完整路径（推荐，支持最大 2GB）</label>
        <div class="cs-input-row">
          <input id="cs-lora-path" type="text" placeholder="例如 D:\\Downloads\\my_style.safetensors">
          ${window.AgentChatPickPath?.btnHtml?.({ mode: 'file', target: 'cs-lora-path', title: '选择 LoRA 模型文件 (.safetensors)', filter: 'safetensors', label: '选择文件', cls: 'cs-btn sm' }) || ''}
        </div>
      </div>
      <div class="cs-field"><label>方式 B：或选择文件上传（≤ 64MB）</label><input id="cs-lora-file" type="file" accept=".safetensors"></div>
      <div class="cs-row-2">
        <div class="cs-field"><label>LoRA 分区定位</label><select id="cs-lora-cat"><option value="style">🎨 画风 / 通用 LoRA（每次常驻）</option><option value="scene">🏞️ 场景环境 LoRA（按关键词触发）</option><option value="character">👤 角色卡 LoRA（仅点名时调用）</option></select></div>
        <div class="cs-field"><label>适用底模家族</label><select id="cs-lora-fam"><option value="anima">Anima</option><option value="sdxl">SDXL</option><option value="flux">Flux</option><option value="wan">Wan</option><option value="general">通用</option></select></div>
      </div>
      <div class="cs-row-2">
        <div class="cs-field"><label>推荐权重</label><input id="cs-lora-str" type="number" step="0.05" value="0.75"></div>
        <div class="cs-field"><label>角色名 / 中文别名</label><input id="cs-lora-alias" type="text" placeholder="角色卡必填，例如：椿花, 小椿"></div>
      </div>
      <div class="cs-field"><label>触发词（选填，逗号分隔）</label><input id="cs-lora-trig" type="text" placeholder="例如 chhgirl 或 nono_style"></div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-lora-cancel">取消</button><button type="button" class="cs-btn primary" id="cs-lora-submit">导入并挂载到当前工作流</button></div>
    `, (modal, close) => {
      $('#cs-lora-cancel', modal).onclick = close;
      $('#cs-lora-submit', modal).onclick = async () => {
        const submitBtn = $('#cs-lora-submit', modal);
        submitBtn.disabled = true;
        try {
          const rawCat = $('#cs-lora-cat', modal).value;
          const category = ['character', 'scene'].includes(rawCat) ? rawCat : 'style';
          const payload = {
            category,
            aliases: $('#cs-lora-alias', modal).value.trim(),
            recommendedStrength: Number($('#cs-lora-str', modal).value || 0.75),
            family: $('#cs-lora-fam', modal).value,
            triggerWords: $('#cs-lora-trig', modal).value.trim(),
          };
          const file = $('#cs-lora-file', modal).files?.[0];
          const srcPath = $('#cs-lora-path', modal).value.trim();
          if (file) {
            if (file.size > 64 * 1024 * 1024) throw new Error('文件超过 64MB，请改用上方「方式 A：填本机文件路径」极速导入');
            const ab = await file.arrayBuffer();
            const bytes = new Uint8Array(ab);
            let bin = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
              bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
            }
            payload.filename = file.name;
            payload.dataBase64 = btoa(bin);
          } else if (srcPath) {
            payload.sourcePath = srcPath;
          } else {
            throw new Error('请填写本机文件路径或选择一个 .safetensors 文件');
          }
          const res = await comfyApi('/api/collab/comfy/loras/import', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          const importedName = res.imported?.relativePath;
          const lorasRes = await comfyApi('/api/collab/comfy/loras?limit=300').catch(() => null);
          if (lorasRes?.items) state.lorasCache = lorasRes.items;
          if (wf && importedName) {
            const next = [...(wf.loras || []).filter((l) => l.name !== importedName), {
              name: importedName,
              strengthModel: payload.recommendedStrength,
              strengthClip: payload.recommendedStrength,
              enabled: true,
              category,
              activationMode: category === 'character' ? 'on_mention' : 'always',
              aliases: payload.aliases,
              triggerWords: payload.triggerWords,
            }];
            const up = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/loras`, {
              method: 'POST',
              body: JSON.stringify({ loras: next }),
            });
            replaceWorkflowInCache(up.workflow);
          }
          close();
          showToast(`已安全导入并挂载：${importedName}`, 'ok');
          renderBody();
        } catch (err) {
          submitBtn.disabled = false;
          showToast(err.message, 'error');
        }
      };
    });
  }

  const COMIC_SHOTS = ['远景', '中景', '近景', '特写', '俯拍', '仰拍'];
  const COMIC_BUBBLE_STYLES = [
    { id: 'speech', label: '对话气泡' },
    { id: 'thought', label: '心理独白' },
    { id: 'narration', label: '旁白框' },
  ];

  let comicRead=null,comicRenderPending=false;
  function stopComicPolling() {
    comicRead?.abort();
    comicRead=null;
    comicRenderPending=false;
    if (state.comicPollTimer) {
      clearInterval(state.comicPollTimer);
      state.comicPollTimer = 0;
    }
  }

  function hasActiveComicRender(cs = state.comicState) {
    return (cs?.projects || []).some((p) => (p.panels || []).some((x) => x.status === 'queued' || x.status === 'running'));
  }

  function computeComicSig(cs = state.comicState) {
    return JSON.stringify((cs?.projects || []).map((p) => [
      p.id,
      p.updatedAt,
      (p.panels || []).map((x) => [x.id, x.status, x.outputFilename, x.error, x.seed]),
    ]));
  }

  function currentComicProject() {
    const projs = state.comicState?.projects || [];
    if (!projs.length) return null;
    return projs.find((p) => p.id === state.selectedComicId) || projs[0];
  }

  function syncComicPolling() {
    const active = hasActiveComicRender();
    if (active && state.open && state.studioMode === 'comic' && !state.comicPollTimer) {
      state.comicPollTimer = setInterval(async () => {
        if (!state.open || state.studioMode !== 'comic') {
          stopComicPolling();
          return;
        }
        if(document.hidden||comicRead)return;
        const editing=()=>document.getElementById('workspace-comfy')?.contains(document.activeElement)
          && document.activeElement?.matches('input,textarea,select,[contenteditable="true"]');
        if(comicRenderPending&&!editing()){
          comicRenderPending=false;
          if(!hasActiveComicRender())stopComicPolling();
          renderBody();
          return;
        }
        if(!hasActiveComicRender()){
          if(!comicRenderPending)stopComicPolling();
          return;
        }
        const ctrl=comicRead=new AbortController();
        const timeout=setTimeout(()=>ctrl.abort(),20000);
        const previous=state.comicState;
        try {
          const res=await comfyApi('/api/collab/comfy/comic/state',{signal:ctrl.signal});
          if(ctrl.signal.aborted||comicRead!==ctrl||!state.open||state.studioMode!=='comic'||previous!==state.comicState)return;
          const nextCs={characters:res.characters||[],projects:res.projects||[]};
          const nextSig=computeComicSig(nextCs);
          if(nextSig===state.comicLastSig&&hasActiveComicRender(nextCs))return;
          state.comicLastSig=nextSig;
          state.comicState=nextCs;
          if(editing()){comicRenderPending=true;return;}
          comicRenderPending=false;
          if(!hasActiveComicRender(nextCs))stopComicPolling();
          renderBody();
        } catch {} finally {
          clearTimeout(timeout);
          if(comicRead===ctrl)comicRead=null;
        }
      }, 1800);
    } else if (!active) {
      stopComicPolling();
    }
  }

  async function loadComicState({ silent = false } = {}) {
    if (!state.bootstrap?.localExecution) return null;
    try {
      const res = await comfyApi('/api/collab/comfy/comic/state');
      state.comicState = {
        characters: res.characters || [],
        projects: res.projects || [],
      };
      state.comicLastSig = computeComicSig(state.comicState);
      const projs = state.comicState.projects;
      if (projs.length && !projs.some((p) => p.id === state.selectedComicId)) {
        state.selectedComicId = projs[0].id;
        safeStorageSet('agent-chat-comfy-last-comic', state.selectedComicId);
      }
      updateHeaderPills();
      syncComicPolling();
      if (!silent) renderBody();
      return state.comicState;
    } catch {
      return null;
    }
  }

  async function saveComicProject(projectPayload, { silent = false } = {}) {
    const res = await comfyApi('/api/collab/comfy/comic/projects', {
      method: 'POST',
      body: JSON.stringify(projectPayload),
    });
    state.comicState = {
      characters: res.characters || state.comicState?.characters || [],
      projects: res.projects || state.comicState?.projects || [],
    };
    state.comicLastSig = computeComicSig(state.comicState);
    if (res.project?.id) {
      state.selectedComicId = res.project.id;
      safeStorageSet('agent-chat-comfy-last-comic', res.project.id);
    }
    updateHeaderPills();
    if (!silent) renderBody();
    return res.project;
  }

  function openCharacterModal(existingChar = null, { onSaved = null } = {}) {
    const isEdit = Boolean(existingChar?.id);
    const loras = state.lorasCache || [];
    showModal(
      isEdit ? `编辑角色卡 · ${existingChar.name}` : '新建漫画角色卡',
      `
        ${!isEdit && loras.length ? `
          <div class="cs-field">
            <label>从本机 LoRA 快速填充（可选）</label>
            <select id="cs-cc-from-lora">
              <option value="">-- 手动填写或选已有 LoRA 自动带入 --</option>
              ${loras.map((l) => `<option value="${esc(l.name)}">${esc(l.aliases ? `${l.aliases} (${l.name})` : l.name)}</option>`).join('')}
            </select>
          </div>
        ` : ''}
        <div class="cs-row-2">
          <div class="cs-field"><label>角色名称</label><input type="text" id="cs-cc-name" value="${esc(existingChar?.name || '')}" placeholder="例如：椿花"></div>
          <div class="cs-field"><label>中文别名（拆镜识别）</label><input type="text" id="cs-cc-aliases" value="${esc(existingChar?.aliases || '')}" placeholder="逗号分隔，例如：椿花,春花"></div>
        </div>
        <div class="cs-row-2">
          <div class="cs-field">
            <label>绑定角色 LoRA 文件（可留空）</label>
            <input type="text" id="cs-cc-lora" list="cs-cc-lora-datalist" value="${esc(existingChar?.loraName || '')}" placeholder="如 ch-v3-e8.safetensors">
            <datalist id="cs-cc-lora-datalist">
              ${loras.map((l) => `<option value="${esc(l.name)}"></option>`).join('')}
            </datalist>
          </div>
          <div class="cs-field"><label>LoRA 权重 (0.05 ~ 2.0)</label><input type="number" id="cs-cc-str" step="0.05" min="0.05" max="2" value="${Number(existingChar?.loraStrength || 0.75)}"></div>
        </div>
        <div class="cs-field"><label>LoRA 触发词 (Trigger Words，自动拼在每格最前)</label><input type="text" id="cs-cc-trig" value="${esc(existingChar?.triggerWords || '')}" placeholder="如 chhgirl"></div>
        <div class="cs-field"><label>固定外貌 / 发型 / 服装（整部漫画锁定不变）</label><textarea id="cs-cc-app" rows="3" placeholder="英文最佳，如：long black hair, red eyes, white serafuku school uniform, pleated skirt">${esc(existingChar?.appearance || '')}</textarea></div>
        <div class="cs-field"><label>角色专属负向词（可选）</label><input type="text" id="cs-cc-neg" value="${esc(existingChar?.negative || '')}" placeholder="不想在角色身上出现的元素"></div>
        <div class="cs-modal-foot" style="padding:10px 0 0;border-top:1px solid var(--airy-hairline,rgba(255,255,255,.08));">
          <button type="button" class="cs-btn sm" id="cs-cc-cancel">取消</button>
          <button type="button" class="cs-btn sm primary" id="cs-cc-save">${csIcon('save', 12)}<span>保存角色卡</span></button>
        </div>
      `,
      (modal, close) => {
        $('#cs-cc-cancel', modal).onclick = close;
        $('#cs-cc-from-lora', modal)?.addEventListener('change', (e) => {
          const picked = loras.find((l) => l.name === e.target.value);
          if (!picked) return;
          $('#cs-cc-lora', modal).value = picked.name;
          if (!$('#cs-cc-name', modal).value.trim()) {
            $('#cs-cc-name', modal).value = (picked.aliases ? String(picked.aliases).split(/[,，]/)[0].trim() : '') || picked.name.replace(/\.[^.]+$/, '');
          }
          if (!$('#cs-cc-aliases', modal).value.trim() && picked.aliases) $('#cs-cc-aliases', modal).value = picked.aliases;
          const trig = picked.triggerWords || picked.detectedTriggerWords || '';
          if (trig && !$('#cs-cc-trig', modal).value.trim()) $('#cs-cc-trig', modal).value = trig;
          if (picked.recommendedStrength) $('#cs-cc-str', modal).value = String(picked.recommendedStrength);
        });
        $('#cs-cc-save', modal).onclick = async () => {
          const saveBtn = $('#cs-cc-save', modal);
          const payload = {
            ...(isEdit ? { id: existingChar.id } : {}),
            name: $('#cs-cc-name', modal).value.trim(),
            aliases: $('#cs-cc-aliases', modal).value.trim(),
            loraName: $('#cs-cc-lora', modal).value.trim(),
            loraStrength: Number($('#cs-cc-str', modal).value || 0.75),
            triggerWords: $('#cs-cc-trig', modal).value.trim(),
            appearance: $('#cs-cc-app', modal).value.trim(),
            negative: $('#cs-cc-neg', modal).value.trim(),
          };
          if (!payload.name) {
            showToast('请填写角色名称', 'warn');
            return;
          }
          saveBtn.disabled = true;
          try {
            const res = await comfyApi('/api/collab/comfy/comic/characters', {
              method: 'POST',
              body: JSON.stringify(payload),
            });
            state.comicState = { characters: res.characters || [], projects: res.projects || [] };
            state.comicLastSig = computeComicSig(state.comicState);
            close();
            if (onSaved && res.character) await onSaved(res.character);
            renderBody();
            showToast(`已保存角色卡：${res.character?.name || payload.name}`, 'ok');
          } catch (err) {
            saveBtn.disabled = false;
            showToast(err.message, 'error');
          }
        };
      },
    );
  }

  function wrapCanvasTextLines(ctx, text, maxWidth) {
    const rawLines = String(text || '').split(/\r?\n/);
    const lines = [];
    for (const para of rawLines) {
      let cur = '';
      for (const ch of para) {
        const test = cur + ch;
        if (ctx.measureText(test).width > maxWidth && cur) {
          lines.push(cur);
          cur = ch;
        } else {
          cur = test;
        }
      }
      if (cur) lines.push(cur);
    }
    return lines;
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  async function exportComicCanvasPng(proj) {
    if (!proj || state.comicExporting) return;
    const panels = proj.panels || [];
    if (!panels.some((p) => p.outputUrl)) {
      showToast('当前还没有已生成的分镜图，请先生成至少一格', 'warn');
      return;
    }
    state.comicExporting = true;
    renderBody();
    try {
      const loadedImgs = await Promise.all(panels.map(async (p) => {
        if (!p.outputUrl) return null;
        const blobUrl = await fetchBlobUrl(p.outputUrl);
        if (!blobUrl) return null;
        return new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => resolve(null);
          img.src = blobUrl;
        });
      }));
      const firstValid = loadedImgs.find(Boolean);
      const baseAspect = firstValid && firstValid.naturalWidth > 0 && firstValid.naturalHeight > 0
        ? (firstValid.naturalHeight / firstValid.naturalWidth)
        : 1.25;

      const pad = 28;
      const gap = 20;
      const headerH = proj.title ? 68 : 28;
      const boxes = [];
      let canvasW = 1600;
      let canvasH = 1200;

      if (proj.layout === 'strip_4') {
        canvasW = 1080;
        const innerW = canvasW - pad * 2;
        let curY = headerH;
        for (let i = 0; i < panels.length; i += 1) {
          const im = loadedImgs[i];
          const ratio = im && im.naturalWidth > 0 ? (im.naturalHeight / im.naturalWidth) : baseAspect;
          const h = Math.round(Math.max(420, Math.min(1440, innerW * ratio)));
          boxes.push({ x: pad, y: curY, w: innerW, h });
          curY += h + gap;
        }
        canvasH = curY - gap + pad;
      } else if (proj.layout === 'manga_page') {
        canvasW = 1560;
        const fullW = canvasW - pad * 2;
        const halfW = Math.floor((fullW - gap) / 2);
        let curY = headerH;
        let idx = 0;
        while (idx < panels.length) {
          const remaining = panels.length - idx;
          const isWide = idx === 0 || (remaining === 1) || (remaining === 3 && idx > 0 && false);
          if (isWide) {
            const h = Math.round(Math.max(480, Math.min(820, fullW * 0.56)));
            boxes.push({ x: pad, y: curY, w: fullW, h });
            curY += h + gap;
            idx += 1;
          } else {
            const h = Math.round(Math.max(540, Math.min(920, halfW * baseAspect)));
            boxes.push({ x: pad, y: curY, w: halfW, h });
            boxes.push({ x: pad + halfW + gap, y: curY, w: halfW, h });
            curY += h + gap;
            idx += 2;
          }
        }
        canvasH = curY - gap + pad;
      } else {
        // grid_2x2
        canvasW = 1680;
        const cols = 2;
        const cellW = Math.floor((canvasW - pad * 2 - gap) / cols);
        const cellH = Math.round(Math.max(520, Math.min(1080, cellW * baseAspect)));
        const rows = Math.ceil(panels.length / cols);
        for (let i = 0; i < panels.length; i += 1) {
          const r = Math.floor(i / cols);
          const c = i % cols;
          boxes.push({
            x: pad + c * (cellW + gap),
            y: headerH + r * (cellH + gap),
            w: cellW,
            h: cellH,
          });
        }
        canvasH = headerH + rows * cellH + (rows - 1) * gap + pad;
      }

      const canvas = document.createElement('canvas');
      canvas.width = canvasW;
      canvas.height = canvasH;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = state.comicBwFilter ? '#f8f7f3' : '#ffffff';
      ctx.fillRect(0, 0, canvasW, canvasH);

      if (proj.title) {
        ctx.fillStyle = '#111827';
        ctx.font = 'bold 30px "Microsoft YaHei", "PingFang SC", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(proj.title, canvasW / 2, Math.round(headerH / 2));
      }

      for (let i = 0; i < panels.length; i += 1) {
        const pan = panels[i];
        const box = boxes[i];
        const img = loadedImgs[i];
        if (!box) continue;

        ctx.save();
        ctx.fillStyle = '#1f2937';
        ctx.fillRect(box.x, box.y, box.w, box.h);
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();

        if (img) {
          if (state.comicBwFilter) ctx.filter = 'grayscale(100%) contrast(1.16)';
          const scale = Math.max(box.w / img.naturalWidth, box.h / img.naturalHeight);
          const dw = img.naturalWidth * scale;
          const dh = img.naturalHeight * scale;
          const dx = box.x + (box.w - dw) / 2;
          const dy = box.y + (box.h - dh) / 2;
          ctx.drawImage(img, dx, dy, dw, dh);
          ctx.filter = 'none';
        } else {
          ctx.fillStyle = '#374151';
          ctx.fillRect(box.x, box.y, box.w, box.h);
          ctx.fillStyle = '#d1d5db';
          ctx.font = '24px "Microsoft YaHei", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(`第 ${i + 1} 格未生成`, box.x + box.w / 2, box.y + box.h / 2);
        }

        if (state.comicShowNumbers) {
          ctx.fillStyle = 'rgba(17, 24, 39, 0.84)';
          drawRoundedRectPath(ctx, box.x + 12, box.y + 12, 34, 28, 7);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 16px sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(i + 1), box.x + 29, box.y + 26);
        }

        if (state.comicShowBubbles && String(pan.dialogue || '').trim()) {
          const text = pan.speaker && pan.bubbleStyle !== 'narration'
            ? `${pan.speaker}：${pan.dialogue}`
            : String(pan.dialogue);
          const fontSize = Math.max(20, Math.round(box.w * 0.032));
          ctx.font = `600 ${fontSize}px "Microsoft YaHei", "PingFang SC", sans-serif`;
          const maxTextW = Math.min(Math.round(box.w * 0.68), 480);
          const lines = wrapCanvasTextLines(ctx, text, maxTextW);
          const lineH = Math.round(fontSize * 1.38);
          const textW = Math.max(...lines.map((l) => ctx.measureText(l).width), 80);
          const padX = Math.round(fontSize * 0.8);
          const padY = Math.round(fontSize * 0.55);
          const bw = textW + padX * 2;
          const bh = lines.length * lineH + padY * 2;
          const rawBx = box.x + Math.round(((pan.bubblePos?.x ?? 10) / 100) * box.w);
          const rawBy = box.y + Math.round(((pan.bubblePos?.y ?? 8) / 100) * box.h);
          const bx = Math.max(box.x + 12, Math.min(box.x + box.w - bw - 12, rawBx));
          const by = Math.max(box.y + 12, Math.min(box.y + box.h - bh - 12, rawBy));

          ctx.save();
          if (pan.bubbleStyle === 'narration') {
            ctx.fillStyle = 'rgba(254, 249, 231, 0.96)';
            ctx.strokeStyle = '#111827';
            ctx.lineWidth = 3;
            ctx.fillRect(bx, by, bw, bh);
            ctx.strokeRect(bx, by, bw, bh);
          } else {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
            ctx.strokeStyle = '#111827';
            ctx.lineWidth = 3;
            if (pan.bubbleStyle === 'thought') ctx.setLineDash([7, 5]);
            drawRoundedRectPath(ctx, bx, by, bw, bh, Math.round(fontSize * 0.85));
            ctx.fill();
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.fillStyle = '#111827';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          lines.forEach((l, li) => {
            ctx.fillText(l, bx + padX, by + padY + li * lineH);
          });
          ctx.restore();
        }
        ctx.restore();

        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 4;
        ctx.strokeRect(box.x, box.y, box.w, box.h);
      }

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('生成 PNG 失败');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeTitle = String(proj.title || 'comic').replace(/[\\/:*?"<>|]/g, '_').slice(0, 48);
      a.href = url;
      a.download = `comic-${safeTitle}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 4000);
      showToast('已导出整页高清漫画 PNG', 'ok');
    } catch (err) {
      showToast(`导出漫画失败：${err.message}`, 'error');
    } finally {
      state.comicExporting = false;
      renderBody();
    }
  }

  function collectRecentImageOutputs(limit = 48) {
    const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
    const seen = new Set();
    const list = [];
    for (let i = jobs.length - 1; i >= 0 && list.length < limit; i -= 1) {
      const j = jobs[i];
      if (!j || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (!o || !o.filename || o.kind === 'video' || /\.(mp4|webm|gif)$/i.test(o.filename)) continue;
        if (seen.has(o.filename)) continue;
        seen.add(o.filename);
        list.push({
          filename: o.filename,
          url: o.url || `/api/collab/comfy/outputs/${encodeURIComponent(o.filename)}`,
          positive: String(o.positive || '').trim(),
          seed: o.seed ?? null,
          workflowId: j.workflowId || '',
        });
        if (list.length >= limit) break;
      }
    }
    return list;
  }

  function openComicAnchorPicker(onPick) {
    const imgs = collectRecentImageOutputs(48);
    if (!imgs.length) {
      showToast('生图成品库里还没有图片，请先在「生图创作」生成一张主图', 'warn');
      return;
    }
    showModal('从生图成品选择漫画基准主图', `
      <div class="cs-muted" style="font-size:11.5px;margin-bottom:8px;">选定主图后，本地多模态导演会直接「看图」锁定人物、穿搭与场景来扩写整页漫画剧情。</div>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;max-height:420px;overflow-y:auto;padding:2px;" id="cs-comic-anchor-grid">
        ${imgs.map((im) => `
          <button type="button" class="cs-btn" data-pick-anchor="${esc(im.filename)}" style="padding:3px;flex-direction:column;gap:3px;height:auto;align-items:stretch;overflow:hidden;">
            <div class="cs-anchor-thumb" data-anchor-url="${esc(im.url)}" style="width:100%;aspect-ratio:3/4;background:rgba(255,255,255,0.04);border-radius:6px;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:10px;color:#888;">载入中…</div>
            <span style="font-size:10px;opacity:.75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${im.seed != null ? `Seed ${esc(im.seed)}` : esc(im.filename.slice(-14))}</span>
          </button>
        `).join('')}
      </div>
      <div class="cs-modal-foot"><button type="button" class="cs-btn" id="cs-anchor-cancel">取消</button></div>
    `, (modal, close) => {
      $('#cs-anchor-cancel', modal).onclick = close;
      modal.querySelectorAll('.cs-anchor-thumb[data-anchor-url]').forEach(async (box) => {
        const blob = await fetchBlobUrl(box.dataset.anchorUrl);
        if (blob && box.isConnected) {
          box.innerHTML = `<img src="${esc(blob)}" style="width:100%;height:100%;object-fit:cover;display:block;">`;
        }
      });
      modal.querySelectorAll('[data-pick-anchor]').forEach((btn) => {
        btn.onclick = () => {
          const hit = imgs.find((x) => x.filename === btn.dataset.pickAnchor);
          close();
          if (hit && typeof onPick === 'function') onPick(hit);
        };
      });
    });
  }

  async function sendImageOutputToComic(filename, { wfId = '', positive = '', seed = null } = {}) {
    const cleanFn = String(filename || '').trim();
    if (!cleanFn) return;
    try {
      if (!state.comicState) await loadComicState();
      const imgWfs = (state.bootstrap?.workflows || []).filter((w) => wfDomain(w) === 'image');
      const targetWfId = wfId || imgWfs[0]?.id || '';
      const nextNum = ((state.comicState?.projects || []).length) + 1;
      await saveComicProject({
        title: `主图扩写漫画 #${nextNum}`,
        workflowId: targetWfId,
        layout: 'grid_2x2',
        panelCount: 4,
        stylePrompt: '',
        anchorImageFilename: cleanFn,
        anchorImageUrl: `/api/collab/comfy/outputs/${encodeURIComponent(cleanFn)}`,
        anchorPrompt: String(positive || '').trim(),
        anchorSeed: seed != null && Number.isFinite(Number(seed)) ? Number(seed) : null,
        useAnchorAsPanel1: true,
      }, { silent: true });
      switchStudioMode('comic');
      showToast('已载入生图主图作为漫画基准！可直接写几句方向或留空点「AI 自动拆分镜」看图扩写', 'ok');
    } catch (err) {
      showToast(`跳转漫画创作失败：${err?.message || err}`, 'error');
    }
  }

  function deriveSyncedComicChars(boundWf, manualChars = []) {
    const manuals = Array.isArray(manualChars) ? manualChars.filter(Boolean) : [];
    const manualLoraSet = new Set(manuals.map((c) => String(c?.loraName || '').trim().toLowerCase()).filter(Boolean));
    const synced = [];
    const seen = new Set();
    for (const l of Array.isArray(boundWf?.loras) ? boundWf.loras : []) {
      if (!l || !l.name || l.enabled === false) continue;
      const cat = String(l.category || '').trim().toLowerCase();
      const act = String(l.activationMode || '').trim().toLowerCase();
      if (!(cat === 'character' || (act === 'on_mention' && cat !== 'style'))) continue;
      const key = String(l.name).trim().toLowerCase();
      if (manualLoraSet.has(key) || seen.has(key)) continue;
      seen.add(key);
      const aliases = String(l.aliases || '').split(/[,，/|\n、]+/).map((s) => s.trim()).filter(Boolean);
      const displayName = (aliases[0] || String(l.name).replace(/^.*[\\/]/, '').replace(/\.(safetensors|ckpt|pt|bin)$/i, '')).slice(0, 32);
      synced.push({
        id: `wfchar::${String(l.name).trim()}`,
        name: displayName,
        loraName: String(l.name).trim(),
        loraStrength: Number(l.strengthModel ?? l.strength ?? 0.75),
        triggerWords: String(l.triggerWords || '').trim(),
        aliases: String(l.aliases || '').trim(),
        notes: String(l.notes || '').trim(),
        syncedFromWorkflow: true,
      });
    }
    return { manuals, synced, all: [...manuals, ...synced] };
  }

  function renderComicView(root) {
    const bs = state.bootstrap;
    const cs = state.comicState;
    if (!cs) {
      root.innerHTML = '<div class="cs-empty-box" style="margin:24px;">正在加载漫画角色卡与分镜项目…</div>';
      loadComicState().catch(() => {});
      return;
    }
    const manualChars = Array.isArray(cs.characters) ? cs.characters : [];
    const projs = Array.isArray(cs.projects) ? cs.projects : [];
    const proj = currentComicProject();
    const imgWorkflows = (bs?.workflows || []).filter((w) => wfDomain(w) === 'image');
    const boundWf = proj
      ? (imgWorkflows.find((w) => w.id === proj.workflowId) || imgWorkflows[0] || null)
      : (imgWorkflows[0] || null);
    const { manuals, synced: syncedChars, all: chars } = deriveSyncedComicChars(boundWf, manualChars);
    const wfEnabledLoras = (boundWf?.loras || []).filter((l) => l && l.name && l.enabled !== false);
    const wfStyleLoraCount = wfEnabledLoras.filter((l) => String(l.category || '').toLowerCase() !== 'character' && String(l.activationMode || '').toLowerCase() !== 'on_mention').length;
    const ps = state.polisherStatus;
    const polModels = Array.isArray(ps?.models) ? ps.models : [];
    const chosenPolModel = polModels.some((m) => m.path === state.polisherModelPath)
      ? state.polisherModelPath
      : (ps?.defaultModelPath || polModels[0]?.path || '');
    const polReady = Boolean(ps?.llamaServerFound && chosenPolModel);
  function renderComicSyncCharsHtml(syncedChars, proj, queryRaw) {
    const charQuery = String(queryRaw || '').trim().toLowerCase();
    const filtered = charQuery
      ? syncedChars.filter((c) => `${c.name} ${c.aliases} ${c.triggerWords} ${c.loraName} ${c.notes}`.toLowerCase().includes(charQuery))
      : syncedChars;
    if (!filtered.length) return '<span class="cs-muted" style="font-size:11px;">没有匹配的角色卡</span>';
    return filtered.map((c) => {
      const inProj = proj ? (proj.characterIds || []).includes(c.id) : false;
      return `<button type="button" class="cs-tag-chip ${inProj ? 'is-on' : ''}" data-comic-sync-char="${esc(c.id)}" title="${esc(c.name)}${c.triggerWords ? ` · 触发词: ${c.triggerWords}` : ''} (${esc(c.loraName)} @ ${c.loraStrength})&#10;点击勾选为本话主角；剧情里直接点名也会自动触发">${esc(c.name)}</button>`;
    }).join('');
  }

    const statusTextMap = { idle: '待生图', queued: '排队中', running: '绘制中…', done: '已出图', error: '失败' };
    const statusClsMap = { idle: '', queued: 'warn', running: 'warn', done: 'ok', error: 'danger' };

    const leftPaneHtml = `
      <aside class="cs-pane cs-comic-left">
        <div class="cs-pane-head">
          <span>漫画项目</span>
          <button type="button" class="cs-btn sm primary" id="cs-comic-new-proj">${csIcon('plus', 12)}<span>新建漫画</span></button>
        </div>
        <div class="cs-pane-body">
          <div class="cs-section-h">我的漫画 (${projs.length})</div>
          ${projs.length ? `
            <div class="cs-wf-list">
              ${projs.map((p) => {
                const doneCnt = (p.panels || []).filter((x) => x.outputFilename).length;
                return `
                  <div class="cs-wf-item ${proj && p.id === proj.id ? 'active' : ''}" data-comic-proj-select="${esc(p.id)}">
                    <div class="cs-wf-item-main">
                      <b>${esc(p.title)}</b>
                      <small>${esc(p.layout === 'strip_4' ? '条漫' : (p.layout === 'manga_page' ? '漫画页' : '四格'))} · ${doneCnt}/${(p.panels || []).length} 格</small>
                    </div>
                    <button type="button" class="cs-wf-del" data-comic-proj-del="${esc(p.id)}" title="删除此漫画项目">${csIcon('x', 12)}</button>
                  </div>
                `;
              }).join('')}
            </div>
          ` : '<div class="cs-empty-box" style="padding:12px;">暂无漫画项目，点击「新建漫画」开始故事</div>'}

          <div class="cs-field" style="margin-top:8px;">
            <label>生图工作流</label>
            <select id="cs-comic-wf-sel">
              ${imgWorkflows.length
                ? imgWorkflows.map((w) => `<option value="${esc(w.id)}" ${boundWf && w.id === boundWf.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('')
                : '<option value="">暂无生图工作流，请先到生图创作库创建</option>'}
            </select>
          </div>
          ${boundWf ? `
            <div style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.22);border-radius:8px;padding:7px 9px;font-size:11px;display:flex;flex-direction:column;gap:5px;margin-top:4px;">
              <div style="color:#6ee7b7;font-weight:600;">已自动同步：${wfStyleLoraCount} 画风 LoRA · ${syncedChars.length} 角色 LoRA</div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                <span class="cs-muted" style="font-size:10.5px;">采样参数与负向词直接沿用</span>
                <button type="button" class="cs-link-btn" id="cs-comic-open-lora-lib" style="font-size:10.5px;">管理 LoRA 角色库 →</button>
              </div>
            </div>
          ` : ''}

<details class="cs-read cs-fold" data-read="comic-characters"><summary>角色管理 · ${syncedChars.length + manuals.length}</summary><div class="cs-fold-body">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px;">
            <span class="cs-section-h" style="margin:0;">同步角色卡 (${syncedChars.length})</span>
            <button type="button" class="cs-btn sm" id="cs-comic-new-char" title="可选：创建不依赖生图工作流的自定义漫画角色卡">${csIcon('plus', 10)}<span>自定义</span></button>
          </div>
          ${syncedChars.length ? `
            ${syncedChars.length > 6 ? `<input type="text" id="cs-comic-char-search" value="${esc(state.comicCharSearch || '')}" placeholder="搜索角色名 / 别名 / 鸣潮角色…" style="height:26px;font-size:11px;margin:4px 0 6px;">` : ''}
            <div id="cs-comic-sync-chars" style="display:flex;flex-wrap:wrap;gap:5px;max-height:210px;overflow-y:auto;padding-right:2px;">
              ${renderComicSyncCharsHtml(syncedChars, proj, state.comicCharSearch)}
            </div>

          ` : '<div class="cs-empty-box" style="padding:10px;">当前生图工作流尚未挂载角色 LoRA，可前往「LoRA 角色库」挂载或点上方「自定义」。</div>'}

          ${manuals.length ? `
            <div class="cs-section-h" style="margin-top:10px;">自定义角色卡 (${manuals.length})</div>
            <div class="cs-comic-char-list">
              ${manuals.map((c) => {
                const inProj = proj ? (proj.characterIds || []).includes(c.id) : false;
                return `
                  <div class="cs-comic-char-card ${inProj ? 'is-active' : ''}">
                    <div class="cs-comic-char-top">
                      ${proj ? `<input type="checkbox" class="cs-comic-char-chk" data-comic-char-toggle="${esc(c.id)}" ${inProj ? 'checked' : ''} title="设为本漫画默认出场角色">` : ''}
                      <b title="${esc(c.name)}">${esc(c.name)}</b>
                      ${c.triggerWords ? `<span class="cs-mini-tag is-bound" title="触发词">${esc(c.triggerWords)}</span>` : ''}
                      <button type="button" class="cs-btn sm icon-only" data-comic-char-edit="${esc(c.id)}" title="编辑角色卡">${csIcon('sliders', 11)}</button>
                      <button type="button" class="cs-btn sm icon-only cs-out-del-btn" data-comic-char-del="${esc(c.id)}" title="删除角色卡">${csIcon('trash', 11)}</button>
                    </div>
                    ${c.loraName ? `<div class="cs-muted" style="font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">LoRA: <code>${esc(c.loraName)}</code> (${esc(c.loraStrength)})</div>` : ''}
                    ${c.appearance ? `<div class="cs-muted" style="font-size:10.5px;line-height:1.35;">${esc(c.appearance)}</div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          ` : ''}
</div></details>
        </div>
      </aside>
    `;

    if (!proj) {
      root.innerHTML = `<div class="cs-comic-layout">${leftPaneHtml}<div class="cs-pane" style="grid-column:2 / -1;justify-content:center;align-items:center;"><div class="cs-empty-box" style="max-width:440px;"><b>漫画创作台已同步生图配置</b><p class="cs-muted" style="margin:8px 0 12px;">直接复用你在生图创作中配好的画风 LoRA、角色 LoRA 与参数，只需点「新建漫画」、输入一段中文剧情即可自动拆镜、逐格生成并叠加可拖动气泡导出整页。</p><button type="button" class="cs-btn primary" id="cs-comic-empty-create">${csIcon('plus', 13)}<span>立即创建第一部漫画</span></button></div></div></div>`;
      bindComicEvents(root, null, syncedChars);
      return;
    }

    const panels = Array.isArray(proj.panels) ? proj.panels : [];
    const projChars = (proj.characterIds || []).length
      ? chars.filter((c) => proj.characterIds.includes(c.id))
      : chars.slice(0, 8);
    const quickInsertChars = (projChars.length ? projChars : chars).slice(0, 10);

    const centerPaneHtml = `
      <section class="cs-pane cs-comic-center">
        <div class="cs-pane-head" style="flex-wrap:wrap;gap:6px;">
          <input type="text" id="cs-comic-title" class="cs-comic-title-input" value="${esc(proj.title)}" placeholder="漫画标题…">
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
            <div class="cs-comic-seg" role="group" aria-label="分格版式">
              <button type="button" class="cs-btn sm ${proj.layout === 'grid_2x2' ? 'lavender' : ''}" data-comic-layout="grid_2x2">四格 2×2</button>
              <button type="button" class="cs-btn sm ${proj.layout === 'strip_4' ? 'lavender' : ''}" data-comic-layout="strip_4">竖条漫</button>
              <button type="button" class="cs-btn sm ${proj.layout === 'manga_page' ? 'lavender' : ''}" data-comic-layout="manga_page">日漫页</button>
            </div>
            <select id="cs-comic-cnt-sel" title="分镜格数" style="height:26px;border-radius:7px;padding:0 6px;">
              ${[2, 4, 6, 8].map((n) => `<option value="${n}" ${panels.length === n ? 'selected' : ''}>${n} 格</option>`).join('')}
            </select>
            <button type="button" class="cs-btn sm ${state.comicFastDraft ? 'warn' : ''}" id="cs-comic-draft-toggle" title="试画剧情构图时跳过二阶高清放大提速">${csIcon('zap', 11)}<span>${state.comicFastDraft ? '极速草稿' : '全精度'}</span></button>
            <button type="button" class="cs-btn sm" id="cs-comic-render-missing" ${!boundWf ? 'disabled' : ''} title="只绘制还没有图的分镜格"><span>补齐空缺格</span></button>
            <button type="button" class="cs-btn sm primary" id="cs-comic-render-all" ${!boundWf ? 'disabled' : ''}>${csIcon('play', 12)}<span>一键整页生成</span></button>
          </div>
        </div>
        <div class="cs-pane-body">
          <section class="cs-card-box cs-comic-story-box">
            <div class="cs-card-box-head">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <b>${csIcon('sparkle', 13)}<span>剧情拆镜导演</span></b>
                ${boundWf ? `<span class="cs-pill ok" style="height:19px;padding:0 7px;font-size:10px;">已同步 ${esc(boundWf.name)} 画风</span>` : ''}
              </div>
              <button type="button" class="cs-link-btn" id="cs-comic-neg-toggle">${state.comicShowNeg ? '收起高级覆盖 ▲' : '场景 / 服装 / 画风覆盖 ▼'}</button>
            </div>
            ${proj.anchorImageFilename ? `
              <div style="display:flex;align-items:center;gap:9px;background:rgba(139,92,246,0.09);border:1px solid rgba(139,92,246,0.28);border-radius:8px;padding:6px 8px;margin-top:2px;">
                <div id="cs-comic-anchor-preview" data-anchor-url="${esc(proj.anchorImageUrl || `/api/collab/comfy/outputs/${encodeURIComponent(proj.anchorImageFilename)}`)}" style="width:44px;height:56px;border-radius:6px;overflow:hidden;flex-shrink:0;background:rgba(255,255,255,0.06);display:flex;align-items:center;justify-content:center;font-size:10px;color:#999;">主图</div>
                <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <b style="font-size:11.5px;color:#ddd6fe;">基准主图已锚定</b>
                    <span class="cs-muted" style="font-size:10.5px;">AI 将直接「看图」锁定人物、穿搭与场景扩写剧情</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <label class="cs-check is-compact" style="font-size:11px;"><input type="checkbox" id="cs-comic-anchor-p1" ${proj.useAnchorAsPanel1 ? 'checked' : ''}><span>第 1 格直接用主图（整页仅画第 2~N 格）</span></label>
                    <button type="button" class="cs-btn sm" id="cs-comic-pick-anchor" style="height:21px;padding:0 7px;font-size:10.5px;">换主图</button>
                    <button type="button" class="cs-btn sm" id="cs-comic-clear-anchor" style="height:21px;padding:0 7px;font-size:10.5px;">清空</button>
                  </div>
                </div>
              </div>
            ` : `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:rgba(255,255,255,0.03);border:1px dashed rgba(255,255,255,0.14);border-radius:8px;padding:5px 8px;margin-top:2px;">
              <span class="cs-muted">用主图保持角色和场景一致</span>
                <button type="button" class="cs-btn sm lavender" id="cs-comic-pick-anchor" style="height:22px;padding:0 8px;font-size:10.5px;flex-shrink:0;">${csIcon('image', 11)}<span>从生图成品选主图</span></button>
              </div>
            `}
            ${!state.comicShowNeg && (proj.scenePrompt || proj.outfitPrompt) ? `
              <div class="cs-muted" style="font-size:11px;display:flex;gap:10px;flex-wrap:wrap;padding:2px 0;">
                ${proj.scenePrompt ? `<span><b>场景锁定：</b>${esc(proj.scenePrompt.slice(0, 68))}${proj.scenePrompt.length > 68 ? '…' : ''}</span>` : ''}
                ${proj.outfitPrompt ? `<span><b>服装锁定：</b>${esc(proj.outfitPrompt.slice(0, 68))}${proj.outfitPrompt.length > 68 ? '…' : ''}</span>` : ''}
              </div>
            ` : ''}
            ${state.comicShowNeg ? `
              <div class="cs-row-2">
                <div class="cs-field"><label>当前场景锚点（AI 拆镜自动锁定，可手动改）</label><input type="text" id="cs-comic-scene" value="${esc(proj.scenePrompt || '')}" placeholder="留空由 AI 拆镜自动锁定整页场景"></div>
                <div class="cs-field"><label>统一服装锚点（防各格换衣服，可留空）</label><input type="text" id="cs-comic-outfit" value="${esc(proj.outfitPrompt || '')}" placeholder="留空由 AI 拆镜自动锁定整页服装"></div>
              </div>
              <div class="cs-row-2">
                <div class="cs-field"><label>额外画风覆盖（留空 = 100% 沿用生图画风 LoRA）</label><input type="text" id="cs-comic-style" value="${esc(proj.stylePrompt || '')}" placeholder="留空直接继承生图工作流画风，不冲突"></div>
                <div class="cs-field"><label>负向词覆盖（留空 = 自动沿用工作流负向词）</label><input type="text" id="cs-comic-neg" value="${esc(proj.negativePrompt || '')}" placeholder="留空沿用生图负向词并自动消冲突"></div>
              </div>
            ` : ''}
            ${quickInsertChars.length ? `
              <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:2px;">
                <span class="cs-muted" style="font-size:10.5px;">点名插入：</span>
                ${quickInsertChars.map((c) => `<button type="button" class="cs-tag-chip" data-comic-insert-name="${esc(c.name)}" style="height:20px;font-size:10.5px;padding:0 7px;">+ ${esc(c.name)}</button>`).join('')}
              </div>
            ` : ''}
            <div class="cs-field">
              <label>${proj.anchorImageFilename ? '剧情方向（可选）' : '剧情梗概或逐行对话'}</label>
              <textarea id="cs-comic-story" class="cs-ai-textarea" rows="3" placeholder="${proj.anchorImageFilename ? '例如：她害羞地把脚缩回来，结果发现你在偷看，红着脸嗔怪了一句…（留空则由 AI 自由看图续写）' : '例如：夕阳下的海边步道，椿花拿着冰淇淋高兴地跑过来；不小心拌到石头冰淇淋掉地上；她委屈抬头可怜巴巴看着镜头；最后破涕为笑抢过你手里那支…'}">${esc(proj.storyText)}</textarea>
            </div>
            <div class="cs-comic-sb-bar">
              ${polModels.length ? `
                <select id="cs-comic-pol-model" style="max-width:210px;height:26px;" ${state.comicBusyStoryboard ? 'disabled' : ''}>
                  ${polModels.map((m) => `<option value="${esc(m.path)}" ${m.path === chosenPolModel ? 'selected' : ''}>${esc(m.filename)}</option>`).join('')}
                </select>
                <div class="cs-pol-device-toggle">
                  <button type="button" class="cs-pol-dev-btn ${state.polisherDevice === 'cpu' ? 'active' : ''}" data-pol-device="cpu">CPU</button>
                  <button type="button" class="cs-pol-dev-btn ${state.polisherDevice === 'gpu' ? 'active' : ''}" data-pol-device="gpu">GPU秒关</button>
                </div>
              ` : ''}
              <button type="button" class="cs-btn sm" id="cs-comic-sb-lines" ${state.comicBusyStoryboard ? 'disabled' : ''} title="不调用大模型，直接按换行或标点把剧本拆进各格"><span>按行快拆</span></button>
              <button type="button" class="cs-btn sm lavender" id="cs-comic-sb-ai" ${(!polReady || state.comicBusyStoryboard) ? 'disabled' : ''} title="${polReady ? '由本地小模型将剧情拆解为英文分镜动作与中文对白' : '请先在生图创作→提词下载本地润色模型'}">${csIcon('sparkle', 12)}<span>${state.comicBusyStoryboard ? 'AI 拆镜中…' : 'AI 自动拆分镜'}</span></button>
              <button type="button" class="cs-btn sm primary" id="cs-comic-sb-and-render" ${(!polReady || !boundWf || state.comicBusyStoryboard) ? 'disabled' : ''} title="AI 自动拆完分镜后，立即按顺序把整页漫画画出来">${csIcon('play', 11)}<span>拆镜并画整页</span></button>
            </div>
          </section>

          <div class="cs-comic-panels-grid">
            ${panels.map((pan, idx) => {
              const pChars = Array.isArray(pan.characterIds) ? pan.characterIds : [];
              const panelChipChars = Array.from(new Map([
                ...projChars.map((c) => [c.id, c]),
                ...chars.filter((c) => pChars.includes(c.id)).map((c) => [c.id, c]),
              ]).values()).slice(0, 10);
              const stLabel = statusTextMap[pan.status] || '待生图';
              const stCls = statusClsMap[pan.status] || '';
              return `
                <div class="cs-comic-panel-card" data-comic-panel="${esc(pan.id)}">
                  <div class="cs-comic-panel-head">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="cs-comic-pnum">#${idx + 1}</span>
                      <select class="cs-comic-shot-sel" data-comic-shot="${esc(pan.id)}" title="景别镜头">
                        ${COMIC_SHOTS.map((s) => `<option value="${s}" ${pan.shot === s ? 'selected' : ''}>${s}</option>`).join('')}
                      </select>
                      <span class="cs-pill ${stCls}" style="height:20px;padding:0 7px;font-size:10.5px;">${esc(stLabel)}</span>
                      ${pan.seed != null ? `<code style="font-size:10.5px;opacity:.75;">Seed ${esc(pan.seed)}</code>` : ''}
                    </div>
                    <div style="display:flex;align-items:center;gap:4px;">
                      ${pan.outputFilename ? `<button type="button" class="cs-btn sm" data-comic-inpaint-panel="${esc(pan.id)}" ${!boundWf ? 'disabled' : ''} title="涂抹修复本格手脚/脸部局部细节"><span>修局部</span></button>` : ''}
                      ${pan.outputFilename && pan.seed != null ? `<button type="button" class="cs-btn sm lavender" data-comic-refine-panel="${esc(pan.id)}" ${!boundWf ? 'disabled' : ''} title="保持同 Seed 与构图进行深度高清精绘">${csIcon('sparkle', 11)}<span>精绘</span></button>` : ''}
                      <button type="button" class="cs-btn sm primary" data-comic-render-panel="${esc(pan.id)}" ${!boundWf ? 'disabled' : ''}>${csIcon('play', 11)}<span>${pan.outputFilename ? '重抽' : '生成'}</span></button>
                    </div>
                  </div>
                  ${panelChipChars.length ? `
                    <div class="cs-comic-pchars">
                      <span class="cs-muted" style="font-size:10.5px;">出场：</span>
                      ${panelChipChars.map((ch) => {
                        const on = pChars.includes(ch.id);
                        return `<button type="button" class="cs-tag-chip ${on ? 'is-on' : ''}" data-comic-pchar="${esc(pan.id)}::${esc(ch.id)}">${esc(ch.name)}</button>`;
                      }).join('')}
                    </div>
                  ` : ''}
                  <textarea class="cs-comic-action-ta" data-comic-action="${esc(pan.id)}" rows="2" placeholder="本格动作、表情与镜头描述（英文更佳）…">${esc(pan.actionPrompt || '')}</textarea>
                  <div class="cs-comic-dlg-row">
                    <input type="text" class="cs-comic-spk-in" data-comic-speaker="${esc(pan.id)}" value="${esc(pan.speaker || '')}" placeholder="说话人">
                    <select class="cs-comic-bstyle-sel" data-comic-bstyle="${esc(pan.id)}">
                      ${COMIC_BUBBLE_STYLES.map((bsOpt) => `<option value="${bsOpt.id}" ${pan.bubbleStyle === bsOpt.id ? 'selected' : ''}>${bsOpt.label}</option>`).join('')}
                    </select>
                    <input type="text" class="cs-comic-dlg-in" data-comic-dialogue="${esc(pan.id)}" value="${esc(pan.dialogue || '')}" placeholder="中文对话或旁白文字（前端叠加，不占绘图算力）…">
                  </div>
                  ${pan.error ? `<div style="color:#f87171;font-size:11px;">${esc(pan.error)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </section>
    `;

    const layoutCls = proj.layout === 'strip_4' ? 'is-strip' : (proj.layout === 'manga_page' ? 'is-manga-page' : 'is-grid-2x2');
    const rightPaneHtml = `
      <aside class="cs-pane cs-comic-right">
        <div class="cs-pane-head" style="flex-wrap:wrap;gap:6px;">
          <span>拼页预览</span>
          <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
            <label class="cs-check is-compact"><input type="checkbox" id="cs-comic-show-bubbles" ${state.comicShowBubbles ? 'checked' : ''}><span>气泡</span></label>
            <label class="cs-check is-compact"><input type="checkbox" id="cs-comic-show-nums" ${state.comicShowNumbers ? 'checked' : ''}><span>格号</span></label>
            <label class="cs-check is-compact"><input type="checkbox" id="cs-comic-bw-toggle" ${state.comicBwFilter ? 'checked' : ''}><span>黑白漫</span></label>
            <button type="button" class="cs-btn sm primary" id="cs-comic-export-png" ${state.comicExporting ? 'disabled' : ''}>${csIcon('download', 12)}<span>${state.comicExporting ? '合成中…' : '导出高清 PNG'}</span></button>
          </div>
        </div>
        <div class="cs-pane-body">
          <div class="cs-comic-board-wrap ${state.comicBwFilter ? 'is-bw-ink' : ''}">
            ${proj.title ? `<div class="cs-comic-board-title">${esc(proj.title)}</div>` : ''}
            <div class="cs-comic-board ${layoutCls}" id="cs-comic-board">
              ${panels.map((pan, idx) => {
                const bx = pan.bubblePos?.x ?? (idx % 2 === 0 ? 8 : 52);
                const by = pan.bubblePos?.y ?? 7;
                const dlg = String(pan.dialogue || '').trim();
                const fullDlg = pan.speaker && pan.bubbleStyle !== 'narration' ? `${pan.speaker}：${dlg}` : dlg;
                return `
                  <div class="cs-comic-slot ${proj.layout === 'manga_page' && idx === 0 ? 'is-wide' : ''} ${proj.layout === 'manga_page' && panels.length >= 4 && idx === panels.length - 1 && panels.length % 2 === 0 ? 'is-wide' : ''}" data-comic-slot="${esc(pan.id)}" data-out-url="${esc(pan.outputUrl || '')}" data-out-name="${esc(pan.outputFilename || '')}">
                    <div class="cs-comic-slot-media">
                      ${pan.outputUrl ? '<span class="cs-muted">载入中…</span>' : `<div class="cs-comic-slot-empty"><span>第 ${idx + 1} 格</span><small>${esc(pan.shot || '中景')} · ${esc(statusTextMap[pan.status] || '待生成')}</small></div>`}
                    </div>
                    ${state.comicShowNumbers ? `<span class="cs-comic-slot-num">${idx + 1}</span>` : ''}
                    ${state.comicShowBubbles && dlg ? `
                      <div class="cs-comic-bubble is-${esc(pan.bubbleStyle || 'speech')}" data-comic-bubble="${esc(pan.id)}" style="left:${bx}%;top:${by}%;" title="按住可拖动气泡位置">${esc(fullDlg)}</div>
                    ` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          </div>
          <div class="cs-muted">拖动气泡调整位置，点击画面放大。</div>
        </div>
      </aside>
    `;

    const pane = state.comicPane || 'center';
    root.innerHTML = `<nav class="cs-subnav cs-comic-nav" aria-label="漫画工作区">${[['left','项目与角色'],['center','剧情分镜'],['right','预览导出']].map(([key,title])=>`<button type="button" data-pane="${key}" aria-pressed="${key===pane}">${title}</button>`).join('')}</nav>
      <div class="cs-comic-layout" data-current="${pane}">${leftPaneHtml}${centerPaneHtml}${rightPaneHtml}</div>`;
    root.querySelectorAll('.cs-comic-nav button').forEach(btn=>btn.onclick=()=>{
      state.comicPane=btn.dataset.pane;
      $('.cs-comic-layout',root).dataset.current=state.comicPane;
      root.querySelectorAll('.cs-comic-nav button').forEach(el=>el.setAttribute('aria-pressed',String(el===btn)));
    });
    bindComicEvents(root, proj, syncedChars);
  }

  function bindComicEvents(root, proj, syncedChars = []) {
    const createDefaultProj = async () => {
      const chars = state.comicState?.characters || [];
      const imgWfs = (state.bootstrap?.workflows || []).filter((w) => wfDomain(w) === 'image');
      await saveComicProject({
        title: `短篇漫画 #${((state.comicState?.projects || []).length) + 1}`,
        workflowId: imgWfs[0]?.id || '',
        layout: 'grid_2x2',
        panelCount: 4,
        characterIds: chars.slice(0, 2).map((c) => c.id),
      });
    };
    $('#cs-comic-new-proj', root)?.addEventListener('click', createDefaultProj);
    $('#cs-comic-empty-create', root)?.addEventListener('click', createDefaultProj);
    $('#cs-comic-new-char', root)?.addEventListener('click', () => {
      openCharacterModal(null, {
        onSaved: async (newChar) => {
          if (proj && newChar?.id) {
            const nextIds = Array.from(new Set([...(proj.characterIds || []), newChar.id]));
            await saveComicProject({ id: proj.id, characterIds: nextIds }, { silent: true });
          }
        },
      });
    });

    root.querySelectorAll('[data-comic-proj-select]').forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest('[data-comic-proj-del]')) return;
        state.selectedComicId = el.dataset.comicProjSelect;
        safeStorageSet('agent-chat-comfy-last-comic', state.selectedComicId);
        renderBody();
      };
    });
    root.querySelectorAll('[data-comic-proj-del]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const pid = btn.dataset.comicProjDel;
        try {
          const res = await comfyApi(`/api/collab/comfy/comic/projects/${encodeURIComponent(pid)}`, { method: 'DELETE' });
          state.comicState = { characters: res.characters || [], projects: res.projects || [] };
          if (state.selectedComicId === pid) {
            state.selectedComicId = state.comicState.projects[0]?.id || '';
            safeStorageSet('agent-chat-comfy-last-comic', state.selectedComicId);
          }
          renderBody();
        } catch (err) { showToast(err.message, 'error'); }
      };
    });

    root.querySelectorAll('[data-comic-char-edit]').forEach((btn) => {
      btn.onclick = () => {
        const ch = (state.comicState?.characters || []).find((c) => c.id === btn.dataset.comicCharEdit);
        if (ch) openCharacterModal(ch);
      };
    });
    root.querySelectorAll('[data-comic-char-del]').forEach((btn) => {
      btn.onclick = async () => {
        const cid = btn.dataset.comicCharDel;
        try {
          const res = await comfyApi(`/api/collab/comfy/comic/characters/${encodeURIComponent(cid)}`, { method: 'DELETE' });
          state.comicState = { characters: res.characters || [], projects: res.projects || [] };
          renderBody();
          showToast('已删除角色卡', 'ok');
        } catch (err) { showToast(err.message, 'error'); }
      };
    });

    $('#cs-comic-open-lora-lib', root)?.addEventListener('click', () => {
      switchStudioMode('image');
      state.dismissedOnboarding = true;
      state.viewTab = 'loras';
      updateHeaderPills();
      renderBody();
    });
    const bindSyncCharButtons = (scope) => {
      if (!proj) return;
      scope.querySelectorAll('[data-comic-sync-char]').forEach((btn) => {
        btn.onclick = async () => {
          const cid = btn.dataset.comicSyncChar;
          const set = new Set(proj.characterIds || []);
          if (set.has(cid)) set.delete(cid);
          else set.add(cid);
          await saveComicProject({ ...collectProjDraft(), characterIds: Array.from(set) }).catch((e) => showToast(e.message, 'error'));
        };
      });
    };

    const charSearchEl = $('#cs-comic-char-search', root);
    if (charSearchEl) {
      let comicSearchComposing = false;
      const applyComicCharSearch = () => {
        state.comicCharSearch = charSearchEl.value;
        const box = $('#cs-comic-sync-chars', root);
        if (box) {
          box.innerHTML = renderComicSyncCharsHtml(syncedChars, proj, state.comicCharSearch);
          bindSyncCharButtons(box);
        } else {
          renderBody();
        }
      };
      charSearchEl.addEventListener('compositionstart', () => { comicSearchComposing = true; });
      charSearchEl.addEventListener('compositionend', () => {
        comicSearchComposing = false;
        applyComicCharSearch();
      });
      charSearchEl.addEventListener('input', (e) => {
        if (e.isComposing || comicSearchComposing) return;
        applyComicCharSearch();
      });
    }

    if (!proj) return;

    const collectProjDraft = () => ({
      id: proj.id,
      title: $('#cs-comic-title', root)?.value ?? proj.title,
      workflowId: $('#cs-comic-wf-sel', root)?.value ?? proj.workflowId,
      layout: proj.layout,
      panelCount: Number($('#cs-comic-cnt-sel', root)?.value || proj.panelCount || 4),
      characterIds: proj.characterIds || [],
      stylePrompt: $('#cs-comic-style', root) ? $('#cs-comic-style', root).value : (proj.stylePrompt ?? ''),
      scenePrompt: $('#cs-comic-scene', root) ? $('#cs-comic-scene', root).value : (proj.scenePrompt ?? ''),
      outfitPrompt: $('#cs-comic-outfit', root) ? $('#cs-comic-outfit', root).value : (proj.outfitPrompt ?? ''),
      negativePrompt: $('#cs-comic-neg', root) ? $('#cs-comic-neg', root).value : (proj.negativePrompt ?? ''),
      storyText: $('#cs-comic-story', root)?.value ?? proj.storyText,
      anchorImageFilename: proj.anchorImageFilename || '',
      anchorImageUrl: proj.anchorImageUrl || '',
      anchorPrompt: proj.anchorPrompt || '',
      anchorSeed: proj.anchorSeed ?? null,
      useAnchorAsPanel1: $('#cs-comic-anchor-p1', root) ? Boolean($('#cs-comic-anchor-p1', root).checked) : Boolean(proj.useAnchorAsPanel1),
      panels: proj.panels,
    });

    const ancPrev = $('#cs-comic-anchor-preview', root);
    if (ancPrev && ancPrev.dataset.anchorUrl) {
      fetchBlobUrl(ancPrev.dataset.anchorUrl).then((blob) => {
        if (blob && ancPrev.isConnected) {
          ancPrev.innerHTML = `<img src="${esc(blob)}" style="width:100%;height:100%;object-fit:cover;display:block;">`;
        }
      }).catch(() => {});
    }
    $('#cs-comic-pick-anchor', root)?.addEventListener('click', () => {
      openComicAnchorPicker(async (hit) => {
        try {
          const nextPanels = (proj.panels || []).map((p, idx) => (idx === 0
            ? { ...p, outputFilename: hit.filename, outputUrl: hit.url, seed: hit.seed ?? p.seed, status: 'done' }
            : p));
          await saveComicProject({
            ...collectProjDraft(),
            anchorImageFilename: hit.filename,
            anchorImageUrl: hit.url,
            anchorPrompt: hit.positive || '',
            anchorSeed: hit.seed ?? null,
            useAnchorAsPanel1: true,
            panels: nextPanels,
          });
          showToast('已锚定基准主图并自动填入第 1 格！', 'ok');
        } catch (err) { showToast(err.message, 'error'); }
      });
    });
    $('#cs-comic-clear-anchor', root)?.addEventListener('click', async () => {
      try {
        await saveComicProject({
          ...collectProjDraft(),
          anchorImageFilename: '',
          anchorImageUrl: '',
          anchorPrompt: '',
          anchorSeed: null,
          useAnchorAsPanel1: false,
        });
      } catch (err) { showToast(err.message, 'error'); }
    });
    $('#cs-comic-anchor-p1', root)?.addEventListener('change', (e) => {
      saveComicProject({ ...collectProjDraft(), useAnchorAsPanel1: Boolean(e.currentTarget.checked) }).catch((err) => showToast(err.message, 'error'));
    });

    bindSyncCharButtons(root);
    root.querySelectorAll('[data-comic-insert-name]').forEach((btn) => {
      btn.onclick = () => {
        const name = String(btn.dataset.comicInsertName || '').trim();
        const ta = $('#cs-comic-story', root);
        if (!name || !ta) return;
        const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
        const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : start;
        ta.value = `${ta.value.slice(0, start)}${name}${ta.value.slice(end)}`;
        ta.focus();
        try { ta.setSelectionRange(start + name.length, start + name.length); } catch {}
        proj.storyText = ta.value;
        saveComicProject(collectProjDraft(), { silent: true }).catch(() => {});
      };
    });

    root.querySelectorAll('[data-comic-char-toggle]').forEach((chk) => {
      chk.onchange = async () => {
        const cid = chk.dataset.comicCharToggle;
        const set = new Set(proj.characterIds || []);
        if (chk.checked) set.add(cid);
        else set.delete(cid);
        await saveComicProject({ ...collectProjDraft(), characterIds: Array.from(set) }).catch((e) => showToast(e.message, 'error'));
      };
    });

    $('#cs-comic-wf-sel', root)?.addEventListener('change', (e) => {
      saveComicProject({ ...collectProjDraft(), workflowId: e.target.value }).catch((err) => showToast(err.message, 'error'));
    });
    root.querySelectorAll('[data-comic-layout]').forEach((btn) => {
      btn.onclick = () => {
        const nextLayout = btn.dataset.comicLayout;
        if (nextLayout === proj.layout) return;
        saveComicProject({ ...collectProjDraft(), layout: nextLayout }).catch((err) => showToast(err.message, 'error'));
      };
    });
    $('#cs-comic-cnt-sel', root)?.addEventListener('change', (e) => {
      saveComicProject({ ...collectProjDraft(), panelCount: Number(e.target.value || 4) }).catch((err) => showToast(err.message, 'error'));
    });
    $('#cs-comic-draft-toggle', root)?.addEventListener('click', () => {
      state.comicFastDraft = !state.comicFastDraft;
      safeStorageSet('agent-chat-comfy-comic-fast-draft', state.comicFastDraft ? '1' : '0');
      renderBody();
    });
    $('#cs-comic-neg-toggle', root)?.addEventListener('click', () => {
      state.comicShowNeg = !state.comicShowNeg;
      renderBody();
    });

    for (const selId of ['#cs-comic-title', '#cs-comic-style', '#cs-comic-scene', '#cs-comic-outfit', '#cs-comic-neg', '#cs-comic-story']) {
      $(selId, root)?.addEventListener('change', () => {
        saveComicProject(collectProjDraft(), { silent: true }).catch(() => {});
      });
    }

    $('#cs-comic-pol-model', root)?.addEventListener('change', (e) => {
      state.polisherModelPath = String(e.target.value || '').trim();
      safeStorageSet('agent-chat-comfy-polisher-model', state.polisherModelPath);
    });
    root.querySelectorAll('.cs-comic-sb-bar [data-pol-device]').forEach((btn) => {
      btn.onclick = () => {
        state.polisherDevice = btn.dataset.polDevice === 'gpu' ? 'gpu' : 'cpu';
        safeStorageSet('agent-chat-comfy-polisher-device', state.polisherDevice);
        renderBody();
      };
    });

    const runStoryboard = async (mode, { autoRender = false } = {}) => {
      const draft = collectProjDraft();
      if (!String(draft.storyText || '').trim() && !String(draft.anchorImageFilename || '').trim()) {
        showToast('请先输入一段漫画剧情，或选择一张生图基准主图', 'warn');
        return;
      }
      state.comicBusyStoryboard = true;
      renderBody();
      let okSplit = false;
      try {
        await saveComicProject(draft, { silent: true });
        const res = await comfyApi('/api/collab/comfy/comic/storyboard', {
          method: 'POST',
          timeoutMs: 160000,
          body: JSON.stringify({
            projectId: proj.id,
            storyText: draft.storyText,
            panelCount: draft.panelCount,
            stylePrompt: draft.stylePrompt,
            scenePrompt: draft.scenePrompt,
            outfitPrompt: draft.outfitPrompt,
            anchorImageFilename: draft.anchorImageFilename,
            anchorPrompt: draft.anchorPrompt,
            useAnchorAsPanel1: draft.useAnchorAsPanel1,
            characterIds: draft.characterIds,
            workflowId: draft.workflowId,
            mode,
            device: state.polisherDevice || 'cpu',
            modelPath: state.polisherModelPath || undefined,
          }),
        });
        if (res.project) {
          const list = (state.comicState?.projects || []).slice();
          const idx = list.findIndex((p) => p.id === res.project.id);
          if (idx >= 0) list[idx] = res.project;
          else list.unshift(res.project);
          state.comicState = { characters: state.comicState?.characters || [], projects: list };
          state.comicLastSig = computeComicSig(state.comicState);
        }
        okSplit = true;
        showToast(mode === 'lines' ? '已按行快速拆分到各分镜格' : `AI 拆镜完成 (${res.modelUsed || 'local'})`, 'ok');
      } catch (err) {
        showToast(`拆镜失败：${err.message}`, 'error');
      } finally {
        state.comicBusyStoryboard = false;
        renderBody();
      }
      if (okSplit && autoRender) {
        await triggerComicEndpoint(
          `/api/collab/comfy/comic/projects/${encodeURIComponent(proj.id)}/render-all`,
          { fastDraft: Boolean(state.comicFastDraft), onlyMissing: false },
          'AI 拆镜完成，已自动开始整页绘制！',
        );
      }
    };
    $('#cs-comic-sb-lines', root)?.addEventListener('click', () => runStoryboard('lines'));
    $('#cs-comic-sb-ai', root)?.addEventListener('click', () => runStoryboard('ai'));
    $('#cs-comic-sb-and-render', root)?.addEventListener('click', () => runStoryboard('ai', { autoRender: true }));

    // Per-panel field updates & render buttons
    root.querySelectorAll('[data-comic-shot]').forEach((sel) => {
      sel.onchange = () => {
        const pid = sel.dataset.comicShot;
        const nextPanels = (proj.panels || []).map((p) => (p.id === pid ? { ...p, shot: sel.value } : p));
        proj.panels = nextPanels;
        saveComicProject({ ...collectProjDraft(), panels: nextPanels }, { silent: true }).catch(() => {});
      };
    });
    root.querySelectorAll('[data-comic-pchar]').forEach((btn) => {
      btn.onclick = () => {
        const [pid, cid] = String(btn.dataset.comicPchar || '').split('::');
        const nextPanels = (proj.panels || []).map((p) => {
          if (p.id !== pid) return p;
          const set = new Set(Array.isArray(p.characterIds) ? p.characterIds : []);
          if (set.has(cid)) set.delete(cid);
          else set.add(cid);
          return { ...p, characterIds: Array.from(set) };
        });
        proj.panels = nextPanels;
        saveComicProject({ ...collectProjDraft(), panels: nextPanels }).catch((err) => showToast(err.message, 'error'));
      };
    });
    const bindPanelTextField = (attr, field, updateBoardBubble = false) => {
      root.querySelectorAll(`[${attr}]`).forEach((el) => {
        el.oninput = () => {
          const pid = el.getAttribute(attr);
          const pan = (proj.panels || []).find((p) => p.id === pid);
          if (pan) {
            pan[field] = el.value;
            if (updateBoardBubble) {
              const b = $(`[data-comic-bubble="${CSS.escape(pid)}"]`, root);
              if (b) {
                const txt = String(pan.dialogue || '').trim();
                b.textContent = pan.speaker && pan.bubbleStyle !== 'narration' ? `${pan.speaker}：${txt}` : txt;
                b.hidden = !state.comicShowBubbles || !txt;
              }
            }
          }
        };
        el.onchange = () => {
          saveComicProject(collectProjDraft(), { silent: true }).catch(() => {});
        };
      });
    };
    bindPanelTextField('data-comic-action', 'actionPrompt', false);
    bindPanelTextField('data-comic-speaker', 'speaker', true);
    bindPanelTextField('data-comic-dialogue', 'dialogue', true);
    root.querySelectorAll('[data-comic-bstyle]').forEach((sel) => {
      sel.onchange = () => {
        const pid = sel.dataset.comicBstyle;
        const nextPanels = (proj.panels || []).map((p) => (p.id === pid ? { ...p, bubbleStyle: sel.value } : p));
        proj.panels = nextPanels;
        saveComicProject({ ...collectProjDraft(), panels: nextPanels }).catch(() => {});
      };
    });

    const triggerComicEndpoint = async (url, payload, toastOk) => {
      try {
        await saveComicProject(collectProjDraft(), { silent: true });
        const runCall = async (confirmStart = false) => comfyApi(url, {
          method: 'POST',
          timeoutMs: 95000,
          body: JSON.stringify({ ...payload, ...(confirmStart ? { confirmStartComfy: true } : {}) }),
        });
        let res;
        try {
          res = await runCall(false);
        } catch (err) {
          if (err?.data?.needsStartConfirm) {
            const okStart = await askConfirmStartComfy(err.message);
            if (!okStart) return;
            res = await runCall(true);
          } else {
            throw err;
          }
        }
        if (res.project) {
          const list = (state.comicState?.projects || []).slice();
          const idx = list.findIndex((p) => p.id === res.project.id);
          if (idx >= 0) list[idx] = res.project;
          state.comicState = { characters: state.comicState?.characters || [], projects: list };
          state.comicLastSig = computeComicSig(state.comicState);
        }
        if (res.job?.id) {
          state.activeJob = res.job;
          subscribeJobEvents(res.job.id);
        } else if (Array.isArray(res.jobs) && res.jobs[0]?.id) {
          state.activeJob = res.jobs[0];
          subscribeJobEvents(res.jobs[0].id);
        }
        syncComicPolling();
        showToast(toastOk, 'ok');
        renderBody();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    root.querySelectorAll('[data-comic-inpaint-panel]').forEach((btn) => {
      btn.onclick = () => {
        const pid = btn.dataset.comicInpaintPanel;
        const pan = (proj.panels || []).find((p) => p.id === pid);
        if (!pan || !pan.outputFilename) return;
        openLocalInpaintModal({
          filename: pan.outputFilename,
          url: pan.outputUrl || `/api/collab/comfy/outputs/${encodeURIComponent(pan.outputFilename)}`,
          workflowId: proj.workflowId || '',
          positive: pan.actionPrompt || '',
          negative: proj.negativePrompt || '',
          subtitle: `${proj.title} · 第 ${pan.index || '?'} 格局部精修`,
        });
      };
    });
    root.querySelectorAll('[data-comic-render-panel]').forEach((btn) => {
      btn.onclick = () => triggerComicEndpoint(
        `/api/collab/comfy/comic/projects/${encodeURIComponent(proj.id)}/render-panel`,
        { panelId: btn.dataset.comicRenderPanel, fastDraft: Boolean(state.comicFastDraft) },
        '已将分镜格提交至渲染队列',
      );
    });
    root.querySelectorAll('[data-comic-refine-panel]').forEach((btn) => {
      btn.onclick = () => triggerComicEndpoint(
        `/api/collab/comfy/comic/projects/${encodeURIComponent(proj.id)}/render-panel`,
        { panelId: btn.dataset.comicRefinePanel, refine: true, fastDraft: false },
        '已启动同 Seed 深度高清精绘',
      );
    });
    $('#cs-comic-render-all', root)?.addEventListener('click', () => triggerComicEndpoint(
      `/api/collab/comfy/comic/projects/${encodeURIComponent(proj.id)}/render-all`,
      { fastDraft: Boolean(state.comicFastDraft), onlyMissing: false },
      '已将整页全部分镜格按顺序加入绘制队列',
    ));
    $('#cs-comic-render-missing', root)?.addEventListener('click', () => triggerComicEndpoint(
      `/api/collab/comfy/comic/projects/${encodeURIComponent(proj.id)}/render-all`,
      { fastDraft: Boolean(state.comicFastDraft), onlyMissing: true },
      '已提交未生成分镜格队列',
    ));

    // Hydrate board images & lightbox click
    root.querySelectorAll('.cs-comic-slot[data-out-url]').forEach(async (slotEl) => {
      const url = slotEl.dataset.outUrl;
      const fname = slotEl.dataset.outName || '';
      const pid = slotEl.dataset.comicSlot || '';
      if (!url) return;
      const mediaSlot = slotEl.querySelector('.cs-comic-slot-media');
      const blobUrl = await fetchBlobUrl(url);
      if (!blobUrl || !mediaSlot || !mediaSlot.isConnected) return;
      mediaSlot.innerHTML = `<img src="${esc(blobUrl)}" alt="${esc(fname)}">`;
      mediaSlot.onclick = () => {
        const pan = (proj.panels || []).find((p) => p.id === pid);
        openOutputLightbox(blobUrl, {
          filename: fname,
          kind: 'image',
          subtitle: `${proj.title} · 第 ${pan?.index || '?'} 格`,
          seed: pan?.seed ?? null,
          draftMode: Boolean(pan?.draftMode),
          wfId: proj.workflowId || '',
          positive: pan?.actionPrompt || '',
        });
      };
    });

    // Pointer-draggable comic speech bubbles
    root.querySelectorAll('[data-comic-bubble]').forEach((bubbleEl) => {
      bubbleEl.onpointerdown = (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const pid = bubbleEl.dataset.comicBubble;
        const slotEl = bubbleEl.closest('.cs-comic-slot');
        if (!slotEl) return;
        const rect = slotEl.getBoundingClientRect();
        const bRect = bubbleEl.getBoundingClientRect();
        const offX = e.clientX - bRect.left;
        const offY = e.clientY - bRect.top;
        bubbleEl.classList.add('is-dragging');
        bubbleEl.setPointerCapture?.(e.pointerId);

        const move = (ev) => {
          const maxX = Math.max(8, ((rect.width - bRect.width) / rect.width) * 100);
          const maxY = Math.max(8, ((rect.height - bRect.height) / rect.height) * 100);
          const pctX = Math.round(Math.max(2, Math.min(maxX, ((ev.clientX - offX - rect.left) / rect.width) * 100)));
          const pctY = Math.round(Math.max(2, Math.min(maxY, ((ev.clientY - offY - rect.top) / rect.height) * 100)));
          bubbleEl.style.left = `${pctX}%`;
          bubbleEl.style.top = `${pctY}%`;
          const pan = (proj.panels || []).find((p) => p.id === pid);
          if (pan) pan.bubblePos = { x: pctX, y: pctY };
        };
        const up = () => {
          bubbleEl.classList.remove('is-dragging');
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          saveComicProject(collectProjDraft(), { silent: true }).catch(() => {});
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      };
    });

    $('#cs-comic-show-bubbles', root)?.addEventListener('change', (e) => {
      state.comicShowBubbles = Boolean(e.currentTarget.checked);
      safeStorageSet('agent-chat-comfy-comic-bubbles', state.comicShowBubbles ? '1' : '0');
      renderBody();
    });
    $('#cs-comic-show-nums', root)?.addEventListener('change', (e) => {
      state.comicShowNumbers = Boolean(e.currentTarget.checked);
      renderBody();
    });
    $('#cs-comic-bw-toggle', root)?.addEventListener('change', (e) => {
      state.comicBwFilter = Boolean(e.currentTarget.checked);
      renderBody();
    });
    $('#cs-comic-export-png', root)?.addEventListener('click', () => exportComicCanvasPng(proj));
  }

  function openStudio({ workflowId = '' } = {}) {
    const account = window.ACStudioAccount;
    if (account?.shouldUse?.() || account?.ready?.()) {
      return Promise.resolve(account.open({workflowId}));
    }
    // A partially refreshed WebView may still have the old entry script.
    if (window.AgentChatBridge || /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent)) {
      if (window.confirm('手机版创作台入口还没加载好，重新加载页面后再连接？')) location.reload();
      return Promise.resolve();
    }
    // Repeated navigation taps share only the current open. Closing or changing workflow invalidates it.
    if (openingStudio?.id === workflowId && state.open && openingStudio.epoch === bootstrapEpoch)
      return openingStudio.promise;
    const promise = enterStudio(workflowId);
    const entry = { id: workflowId, epoch: bootstrapEpoch, promise };
    openingStudio = entry;
    const release = () => { if (openingStudio === entry) openingStudio = null; };
    promise.then(release,release);
    return promise;
  }

  async function enterStudio(workflowId) {
    if (!ensureNavAndSection()) return;
    window.AiryShell?.close?.({ silent: true });
    if (window.AgentChatCollab?.isOpen?.()) {
      window.AgentChatCollab.close({ clearWorkspaceFlag: false, immediate: true });
    }
    document.querySelectorAll('.v3-xws:not([hidden])').forEach((el) => { el.hidden = true; });
    document.documentElement.classList.remove('airy-xws', 'airy-drawer-open');
    delete document.documentElement.dataset.xws;
    const conv = document.querySelector('main.conversation');
    if (conv) {
      conv.classList.add('has-workspace');
      conv.querySelectorAll(':scope > section.workspace').forEach((w) => {
        if (w.id !== 'workspace-comfy') w.classList.add('hidden');
      });
    }
    const sec = document.getElementById('workspace-comfy');
    sec?.classList.remove('hidden');
    state.open = true;
    document.documentElement.classList.add('airy-comfy-open', 'airy-ws-full');
    document.querySelectorAll('.list-tab[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === 'comfy'));
    if (window.innerWidth < 760) document.body.classList.add('chat-open');
    window.AiryUI?.syncCompactHome?.();

    if (!sec?.querySelector('.cs-shell')) renderShell();
    if (workflowId) {
      state.selectedWorkflowId = workflowId;
      safeStorageSet('agent-chat-comfy-last-wf', workflowId);
      state.viewTab = 'workbench';
    } else {
      state.studioMode = 'image';
      safeStorageSet('agent-chat-comfy-studio-mode', 'image');
      state.viewTab = 'workbench';
    }
    // A direct link selects its workflow. A normal visit starts in Image and
    // restores the user's last explicit tab only if it is still available.
    await loadBootstrap(false, { preferWorkbench: Boolean(workflowId) });
  }

  function stopDirectorPolling() {
    if (state.directorPollTimer) {
      clearInterval(state.directorPollTimer);
      state.directorPollTimer = 0;
    }
  }

  function directorRunsSignature(runs) {
    if (!Array.isArray(runs) || !runs.length) return '';
    return JSON.stringify(runs.map((r) => ({
      id: r.id,
      status: r.status,
      videoJobId: r.videoJobId || '',
      error: r.error || '',
      shots: (r.shots || []).map((s) => [s.status || '', s.filename || '', s.error || '', s.seed || '']),
    })));
  }

  function syncDirectorRunPolling() {
    const runs = Array.isArray(state.bootstrap?.directorRuns) ? state.bootstrap.directorRuns : [];
    const jobsList = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
    const hasActiveDirector = runs.some((r) => (
      ['running_keyframes', 'running_video'].includes(r.status)
      || (r.shots || []).some((s) => s.status === 'running')
    ));
    const active = hasActiveDirector || (!state.jobEventSource && [state.activeJob, ...jobsList].some((j) => j && ['running', 'queued'].includes(j.status)));
    if (!active || !state.open) {
      stopDirectorPolling();
      return;
    }
    if (state.directorPollTimer) return;
    state._lastDirectorPollSig = directorRunsSignature(runs);
    const timer = state.directorPollTimer = setInterval(async () => {
      if (!state.open) { stopDirectorPolling(); return; }
      if (document.hidden || state._directorBusy) return;
      state._directorBusy = true;
      try {
        const epoch = bootstrapEpoch;
        if (!await syncStudioBootstrapQuiet() || !state.open || epoch !== bootstrapEpoch || timer !== state.directorPollTimer) return;
        const curRuns = Array.isArray(state.bootstrap?.directorRuns) ? state.bootstrap.directorRuns : [];
        const curJobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
        // Keep state.activeJob & SSE stream attached to whichever job is actively running on GPU
        const liveJob = pickActiveLiveJob(curJobs);
        let switchedActiveJob = false;
        if (liveJob) {
          if (state.activeJob?.id !== liveJob.id) {
            state.activeJob = liveJob;
            subscribeJobEvents(liveJob.id);
            switchedActiveJob = true;
          } else {
            state.activeJob = liveJob;
            syncGraphExecutionState(liveJob);
            if (!state.jobEventSource) subscribeJobEvents(liveJob.id);
          }
        } else if (state.activeJob) {
          const finished = curJobs.find(j => j?.id === state.activeJob.id);
          if (finished) state.activeJob = finished;
          else if (['running','queued'].includes(state.activeJob.status)) state.activeJob = null;
        }
        const directorRunning = curRuns.some((r) => (
          ['running_keyframes', 'running_video'].includes(r.status)
          || (r.shots || []).some((s) => s.status === 'running')
        ));
        const stillActive = directorRunning || Boolean(liveJob);
        if (!directorRunning && (!liveJob || state.jobEventSource)) stopDirectorPolling();
        const nextSig = directorRunsSignature(curRuns);
        const changed = nextSig !== state._lastDirectorPollSig;
        state._lastDirectorPollSig = nextSig;
        if ((changed || switchedActiveJob || !stillActive) && state.viewTab === 'workbench') {
          refreshLiveView();
        }
      } catch {} finally { state._directorBusy = false; }
    }, 2500);
  }

  function closeStudio({ clearWorkspaceFlag = true } = {}) {
    graphObserver?.disconnect(); graphObserver = null;
    clearInterval(devicePoll);devicePoll=0;lastActivity='';studioHost=null;hostProbe=null;hostProbeFailedAt=0;document.querySelector('dialog.cs-devices')?.close();
    stopTrainingPoll();trainUi.observer?.disconnect();
    state.open = false;
    openingStudio = null;
    bootstrapEpoch++;
    state.loading = false;
    clearTimeout(pendingStudioFrame);
    pendingStudioFrame = 0;
    clearInterval(state._reviewPollTimer);
    state._reviewPollTimer = 0;
    stopDownloadPolling();
    stopComicPolling();
    stopDirectorPolling();
    closeJobStream();
    closeAiStream();
    invalidateApiBaseCache();
    revokeObjectUrls();
    const rootEl = document.documentElement;
    rootEl.classList.remove('airy-comfy-open');
    if (!rootEl.classList.contains('airy-xws') && !rootEl.classList.contains('airy-collab-open') && !document.body.classList.contains('workspace-open')) {
      rootEl.classList.remove('airy-ws-full');
    }
    const sec = document.getElementById('workspace-comfy');
    sec?.classList.add('hidden');
    document.querySelector('.list-tab[data-view="comfy"]')?.classList.remove('active');
    if (clearWorkspaceFlag) {
      document.querySelector('main.conversation')?.classList.remove('has-workspace');
    }
    window.AiryUI?.syncCompactHome?.();
  }

  const panelState = {
    container: null,
    room: null,
    opts: null,
    loading: false,
    lastBootAt: 0,
    scope: '',
    epoch: 0,
    retryTimer: 0,
    activeJob: null,
    jobEventSource: null,
    // 2026-12-18：面板数据加载失败的原因。之前失败会被静默吞掉，面板只剩一行“未找到绑定工作流”，
    // 看起来像右侧空白且没有重试入口。现在记住错误并在面板上明确提示 + 给重试按钮。
    loadError: '',
  };

  function panelScope(room) {
    return JSON.stringify([room?.id, room?.comfyWorkflowId, getRoomWorkflowIdsList(room)]);
  }

  function panelCurrent(epoch) {
    return panelState.epoch === epoch && panelState.container?.isConnected && panelState.scope === panelScope(panelState.room);
  }

  function unmountCollabPanel() {
    if (!panelState.container && !panelState.jobEventSource) return;
    closePanelJobStream();
    panelState.epoch++;
    Object.assign(panelState, { container:null, room:null, opts:null, scope:'', loading:false, lastBootAt:0,
      activeJob:null, loadError:'' });
  }

  function closePanelJobStream() {
    clearTimeout(panelState.retryTimer);
    panelState.retryTimer = 0;
    if (panelState.jobEventSource) {
      try { panelState.jobEventSource.abort(); } catch {}
      panelState.jobEventSource = null;
    }
  }

  function showPanelToast(msg, kind = 'info') {
    if (typeof panelState.opts?.onToast === 'function') {
      panelState.opts.onToast(msg, kind);
      return;
    }
    showToast(msg, kind);
  }

  function openPanelOutputLightbox(out, blobUrl) {
    const existing = document.getElementById('cs-panel-lightbox');
    if (existing) existing.remove();
    const back = document.createElement('div');
    back.id = 'cs-panel-lightbox';
    back.className = 'cs-modal-backdrop';
    const isVid = out?.kind === 'video' || /\.mp4$|\.webm$/i.test(String(out?.filename || ''));
    back.innerHTML = `
      <div class="cs-modal cs-panel-lightbox-modal" role="dialog" aria-modal="true" style="max-width:760px;">
        <div class="cs-modal-head">
          <h3>${esc(out?.filename || '生成成品预览')}</h3>
          <button type="button" class="cs-btn sm" id="cs-lb-close">✕</button>
        </div>
        <div class="cs-lb-media">
          ${isVid
            ? `<video src="${esc(blobUrl)}" controls autoplay loop style="max-width:100%;max-height:70vh;border-radius:10px;"></video>`
            : `<img src="${esc(blobUrl)}" alt="${esc(out?.filename || '')}" style="max-width:100%;max-height:70vh;border-radius:10px;object-fit:contain;">`}
        </div>
        <div class="cs-modal-foot">
          <button type="button" class="cs-btn sm" id="cs-lb-ask">✨ 让创作助手点评这张图</button>
          <a class="cs-btn sm primary" href="${esc(blobUrl)}" download="${esc(out?.filename || 'output.png')}">下载原图</a>
        </div>
      </div>
    `;
    document.body.appendChild(back);
    const close = () => back.remove();
    $('#cs-lb-close', back).onclick = close;
    back.onclick = (e) => { if (e.target === back) close(); };
    $('#cs-lb-ask', back).onclick = () => {
      close();
      panelState.opts?.onFillPrompt?.(`结合当前工作流参数和刚生成的成品 ${out?.filename || ''}，帮我分析画面还可以怎么优化提示词或参数？`);
    };
  }

  async function subscribePanelJobEvents(jobId) {
    closePanelJobStream();
    const epoch = panelState.epoch;
    const ac = new AbortController();
    panelState.jobEventSource = ac;
    try {
      let resp;
      if(studioHost)resp=await studioFetch('/api/collab/comfy/jobs/'+encodeURIComponent(jobId)+'/events',{signal:ac.signal,headers:{accept:'text/event-stream'}});
      else if (window.AgentChatCollabBridge?.collabFetch) {
        const out = await window.AgentChatCollabBridge.collabFetch(
          `/api/collab/comfy/jobs/${encodeURIComponent(jobId)}/events`,
          { method: 'GET', headers: { accept: 'text/event-stream' }, signal: ac.signal },
        );
        resp = out?.resp || out;
      } else {
        const target = await resolveApiBase();
        resp = await fetch(`${target.base}/api/collab/comfy/jobs/${encodeURIComponent(jobId)}/events`, {
          headers: target.headers,
          signal: ac.signal,
        });
      }
      if (!resp || !resp.ok || !resp.body) return;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done || ac.signal.aborted || !panelCurrent(epoch)) break;
        buf += decoder.decode(value, { stream: true });
        let eventBreak;
        while ((eventBreak = /\r?\n\r?\n/.exec(buf))) {
          const block = buf.slice(0, eventBreak.index);
          buf = buf.slice(eventBreak.index + eventBreak[0].length);
          let evName = 'message';
          let dataLine = '';
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          let payload;
          try { payload = JSON.parse(dataLine); } catch { continue; }
          if (payload.job?.id && payload.job.id !== jobId) continue;
          if (payload.job) {
            panelState.activeJob = payload.job;
          } else if (panelState.activeJob) {
            if (payload.progress) panelState.activeJob.progress = payload.progress;
            if (payload.previewDataUrl) panelState.activeJob.previewDataUrl = payload.previewDataUrl;
            if (payload.attempt) panelState.activeJob.attempt = payload.attempt;
          }
          const terminal = payload.job && ['completed','cancelled','failed'].includes(payload.job.status);
          if (terminal || ['job-complete','job-error','job-cancelled'].includes(evName)) {
            closePanelJobStream();
            if (evName === 'job-complete') showPanelToast('出图完成，正在刷新成品', 'ok');
            else if (payload.job?.error) showPanelToast(payload.job.error, 'error');
            await loadCollabPanelData({ force: true });
            return;
          }
          if (!syncCollabPanelProgressDom(panelState.activeJob)) renderCollabCreativePanel();
        }
      }
    } catch { /* a closed stream will be rechecked below */ }
    finally {
      if (panelState.jobEventSource === ac) {
        closePanelJobStream();
        if (panelCurrent(epoch)) panelState.retryTimer = setTimeout(() => {
          if (panelCurrent(epoch)) loadCollabPanelData({ force: true });
        }, 5000);
      }
    }
  }

  function syncCollabPanelProgressDom(job) {
    const box = panelState.container?.querySelector('.cs-cp-progress');
    if (!box || !job) return false;
    if (!['running', 'queued', 'starting'].includes(job.status)) return false;
    const attempt = Number(job.attempt) || 1;
    const attemptEl = box.querySelector('[data-cp-attempt]');
    if (attempt > 1 && !attemptEl) return false;
    const titleEl = box.querySelector('.cs-cp-prog-top span');
    const pctEl = box.querySelector('.cs-cp-prog-top b');
    const fillEl = box.querySelector('.cs-prog-fill');
    if (!titleEl || !pctEl || !fillEl) return false;
    titleEl.textContent = job.progress?.nodeTitle || '执行中…';
    const pct = Number(job.progress?.percent || 0);
    pctEl.textContent = `${pct}%`;
    fillEl.style.width = `${Number(job.progress?.percent || 5)}%`;
    if (attemptEl && attempt > 1) {
      attemptEl.textContent = `自动防爆显存第 ${attempt}/${job.maxAttempts || 3} 档执行中`;
    }
    if (job.previewDataUrl) {
      let prevImg = box.querySelector('img.cs-cp-live-preview');
      if (!prevImg) {
        prevImg = document.createElement('img');
        prevImg.className = 'cs-cp-live-preview';
        prevImg.alt = '实时采样预览';
        box.appendChild(prevImg);
      }
      if (prevImg.getAttribute('src') !== job.previewDataUrl) {
        prevImg.src = job.previewDataUrl;
      }
    }
    return true;
  }

  function renderCollabCreativePanel() {

  // 2026-12-22：面板只属于创作室；切到普通协作室后不再往检查器里写任何内容

  if (!panelState.container || !panelState.container.isConnected) return;

  if (!(panelState.room && panelState.room.comfyStudioEnabled === true && !panelState.room.isRemote)) return;
    const container = panelState.container;
    const room = panelState.room;
    if (!container || !container.isConnected || !room) return;

    const boot = state.bootstrap;
    const hw = boot?.hardware || {};
    const health = boot?.health || {};
    const workflows = boot?.workflows || [];
    const boundWfIds = getRoomWorkflowIdsList(room);
    const requestedWfId = String(room.comfyWorkflowId || boundWfIds[0] || '').trim();
    // 数据没回来（加载中 / 加载失败）时，不能下“未找到工作流”的结论：名单还是空的，不代表没有。
    const workflowsKnown = Array.isArray(boot?.workflows);
    const boundWorkflowObjs = boundWfIds.map((id) => workflows.find((w) => w.id === id)).filter(Boolean);
    const wf = requestedWfId ? (workflows.find(w => w.id === requestedWfId) || boundWorkflowObjs[0] || null) : null;
    const boundWfId = wf?.id || requestedWfId;
    const epoch = panelState.epoch;
    const gaps = modelGaps(wf, boot);
    const allJobs = boot?.jobs || [];
    const job = panelState.activeJob && boundWfId && panelState.activeJob.workflowId === boundWfId
      ? panelState.activeJob
      : (boundWfId ? allJobs.find((j) => j.workflowId === boundWfId && ['running', 'queued'].includes(j.status)) : null);
    const jobRunning = Boolean(job && ['running', 'queued'].includes(job.status));
    const recentOuts = [];
    const wantVideo = wfDomain(wf) === 'video';
    for (const j of allJobs) {
      if (j.status !== 'completed' || !Array.isArray(j.outputs)) continue;
      for (const o of j.outputs) {
        if (o?.url && outputMatchesDomain(o, wantVideo)) recentOuts.push(o);
        if (recentOuts.length >= 12) break;
      }
      if (recentOuts.length >= 12) break;
    }

    const vramFree = hw.vramFreeKnown === false ? null : hw.vramFreeGB ?? null;
    const vramTotal = Number(hw.vramTotalGB || 0);
    const cpGpuTip = gpuCaption(hw) + ' · 单卡可用 / 总显存';
    const lowFreeWarn = vramTotal > 0 && vramFree !== null && vramFree < Math.max(3, vramTotal * 0.3);
    const val = wf?.lastValidation || null;
    const estGb = val?.vramEstimate?.estimatedTotalGB;
    const loras = Array.isArray(wf?.loras) ? wf.loras : [];
    const p = wf?.params || {};
    const rt = boot?.runtime || {};
    const canAutoStartOffline = Boolean(boot?.localExecution && rt.canStart);
    const wfBlocked = !wf || val?.executable === false || (!health.online && !canAutoStartOffline);

    const readScope=String(room.id||"")+"/"+String(wf?.id||"");
    const quickPrompts = [
      ['润色提示词', '帮我检查并润色当前工作流的正向与负向提示词，让人物表情、光影和质感更细腻'],
      ['查找 LoRA', '看看我本机有哪些可用的 LoRA 和触发词？帮我挑选适合当前底模的挂上'],
      ['适配显存', '检查当前工作流的显存预算，如有爆显存风险帮我开启 Tiled VAE / CLIP CPU 卸载或适配参数'],
      ['准备试跑', '帮我把当前工作流微调到最佳出图参数，并生成确认出图卡'],
    ];

    container.innerHTML = `
      <div class="cs-collab-panel">
        <div class="cs-cp-sec cs-cp-env">
          <div class="cs-cp-row">
            <span class="cs-pill ${lowFreeWarn ? 'warn' : 'ok'}" title="${esc(cpGpuTip)}">
              <span class="cs-dot"></span>
              <span>${esc(hw.gpuName ? gpuCaption(hw).replace('NVIDIA GeForce ', '') : (panelState.loading ? '检测硬件…' : '本机 GPU'))}${vramTotal ? ` · ${vramFree ?? '未知'}/${vramTotal} GB` : ''}</span>
            </span>
            <span class="cs-pill ${health.online ? 'ok' : 'warn'}">
              <span class="cs-dot"></span>
              <span>${health.online ? 'ComfyUI 在线' : 'ComfyUI 离线'}</span>
            </span>
            <button type="button" class="cs-btn sm icon-only" id="cs-cp-refresh" title="刷新硬件与工作流状态" ${panelState.loading ? 'disabled' : ''}>${csIcon('refresh', 12)}</button>
          </div>
        </div>

        ${!wf ? (panelState.loadError ? `
          <div class="cs-cp-sec cs-cp-empty" data-cp-state="error">
            <div class="cs-cp-title">创作面板加载失败</div>
            <p class="cs-cp-muted">${esc(panelState.loadError)}</p>
            <div class="cs-cp-actions">
              <button type="button" class="cs-btn sm lavender" id="cs-cp-retry">${csIcon('refresh', 12)}<span>重试</span></button>
            </div>
          </div>
        ` : (panelState.loading || !workflowsKnown) ? `
          <div class="cs-cp-sec cs-cp-empty" data-cp-state="loading">
            <div class="cs-cp-title">正在读取创作台数据…</div>
            <p class="cs-cp-muted">${boundWfId ? `正在确认绑定的工作流 ${esc(boundWfId)}。` : ''}第一次打开会检测显卡和 ComfyUI，通常需要几秒。</p>
          </div>
        ` : `
          <div class="cs-cp-sec cs-cp-empty" data-cp-state="unbound">
            <div class="cs-cp-title">${boundWfId ? `未找到绑定工作流 (${esc(boundWfId)})` : '当前创作室尚未绑定工作流'}</div>
            <p class="cs-cp-muted">绑定工作流后即可调参、出图。</p>
            <div class="cs-cp-actions">
              <button type="button" class="cs-btn sm lavender" id="cs-cp-bind">${csIcon('sliders', 12)}<span>选择工作流绑定</span></button>
              <button type="button" class="cs-btn sm" id="cs-cp-open-studio">${csIcon('palette', 12)}<span>去创作台新建</span></button>
            </div>
          </div>
        `) : `
          ${boundWorkflowObjs.length > 1 ? `
            <div class="cs-cp-sec" style="padding-bottom:8px;">
              <div class="cs-muted" style="font-size:10.5px;margin-bottom:5px;">切换工作流 · ${boundWorkflowObjs.length}</div>
              <div style="display:flex;flex-wrap:wrap;gap:5px;">
                ${boundWorkflowObjs.map((bw) => `<button type="button" class="cs-btn sm ${bw.id === wf.id ? 'lavender' : ''}" data-cp-switch-wf="${esc(bw.id)}" title="切换此协作室焦点到「${esc(bw.name)}」">${bw.kind === 'video' ? '🎬' : '🎨'} ${esc(bw.name)}</button>`).join('')}
              </div>
            </div>
          ` : ''}
          <div class="cs-cp-sec cs-cp-wf">
            <div class="cs-cp-wf-head">
              <div>
                <div class="cs-cp-title">${esc(wf.name || '未命名工作流')}</div>
                <div class="cs-cp-badges">
                  <span class="cs-tag is-badge">r${Number(wf.revision) || 1}</span>
                  <span class="cs-tag">${esc(wf.loaderFamily || 'custom')}</span>
                  ${estGb != null ? `<span class="cs-tag">~${esc(estGb)} GB</span>` : ''}
                  ${val?.requiresUserTrust ? `<span class="cs-tag is-warn">需在创作台信任节点</span>` : (val && !val.executable ? `<span class="cs-tag is-warn">待完善</span>` : `<span class="cs-tag is-ok">就绪</span>`)}
                </div>
              </div>
              <div class="cs-cp-wf-btns">
                <button type="button" class="cs-btn sm lavender" id="cs-cp-open-graph" title="打开 ComfyUI 节点连线画布">${csIcon('palette', 12)}<span>节点图</span></button>
                <button type="button" class="cs-btn sm" id="cs-cp-bind" title="更换此房间绑定的工作流">切换</button>
              </div>
            </div>

            ${gaps.length ? `<div class="cs-cp-repair cs-repair-actions"><span>有 ${gaps.length} 个模型文件需要检查</span>
              <button type="button" class="cs-btn sm primary" id="cs-cp-repair">去创作台补齐</button></div>`
              : val?.errors?.length ? `<div class="cs-cp-repair">${esc(val.errors[0])} · 点「节点图」查看</div>`
              : !health.online && !canAutoStartOffline ? '<div class="cs-cp-repair">ComfyUI 未连接，请点「节点图」进入创作台配置或启动。</div>' : ''}
            <div class="cs-cp-controls">
              ${jobRunning ? `
                <button type="button" class="cs-btn sm danger" id="cs-cp-cancel">${csIcon('x', 12)}<span>停止出图</span></button>
              ` : `
                <button type="button" class="cs-btn sm primary" id="cs-cp-run" ${wfBlocked ? 'disabled' : ''} title="${!health.online ? (canAutoStartOffline ? 'ComfyUI 当前未运行，点击可自动拉起并出图' : 'ComfyUI 当前未运行，请先启动或配置本机路径') : (val?.requiresUserTrust ? '含未审核自定义节点，请点右上「节点图」在创作台手动确认' : '提交本工作流到本机 GPU 生成')}">${csIcon('play', 12)}<span>开始出图</span></button>
              `}
              <button type="button" class="cs-btn sm" id="cs-cp-adapt" title="自动按本机显存应用 Tiled VAE / CPU 卸载 / GGUF 适配">${csIcon('zap', 12)}<span>显存适配</span></button>
              <button type="button" class="cs-btn sm" id="cs-cp-free" title="向 ComfyUI 释放未在使用的显存模型" ${!health.online ? 'disabled' : ''}>释放显存</button>
            </div>

            ${jobRunning ? `
              <div class="cs-cp-progress">
                <div class="cs-cp-prog-top">
                  <span>${esc(job.progress?.nodeTitle || '执行中…')}</span>
                  <b>${Number(job.progress?.percent || 0)}%</b>
                </div>
                <div class="cs-prog-bar"><div class="cs-prog-fill" style="width:${Number(job.progress?.percent || 5)}%"></div></div>
                ${job.attempt > 1 ? `<div class="cs-cp-muted" data-cp-attempt="1">自动防爆显存第 ${job.attempt}/${job.maxAttempts || 3} 档执行中</div>` : ''}
                ${job.previewDataUrl ? `<img class="cs-cp-live-preview" src="${esc(job.previewDataUrl)}" alt="实时采样预览">` : ''}
              </div>
            ` : ''}

            ${(val && !val.executable && val.errors?.length) ? `
              <div class="cs-hw-warn" style="margin-top:8px;">${csIcon('alert', 13)}<span>${esc(val.errors[0])}</span></div>
            ` : ''}
          </div>

          <div class="cs-cp-sec cs-cp-params">
            <div class="cs-cp-subhead">
              <b>提示词</b>
              <button type="button" class="cs-btn sm" id="cs-cp-opt-prompt">助手润色</button>
            </div>
            <details class="cs-read cs-read-prompt" data-read="prompt">
              <summary><span class="cs-short-prompt">${esc(p.positive || '还没有正向提示词')}</span><span class="cs-full-label">完整提示词</span></summary>
              <div class="cs-cp-prompt-box"><span>正向</span>${esc(p.positive || '未填写')}</div>
              ${p.negative ? `<div class="cs-cp-prompt-box"><span>负向</span>${esc(p.negative)}</div>` : ''}
            </details>
            <details class="cs-read" data-read="sampling">
              <summary>参数 · ${esc(p.width || '–')} × ${esc(p.height || '–')} · ${esc(p.steps ?? '–')} 步</summary>
              <div class="cs-cp-grid-kv">
                <span><b>CFG</b> ${esc(p.cfg ?? '–')}</span>
                <span><b>采样器</b> ${esc(p.sampler || '默认')}</span>
                <span><b>VAE 分块</b> ${p.tiledVae ? '开' : '关'}</span>
                <span><b>CLIP</b> ${esc(p.clipDevice || '默认')}</span>
              </div>
            </details>
          </div>

          <div class="cs-cp-sec cs-cp-loras">
            <div class="cs-cp-subhead">
              <b>LoRA · ${loras.filter(l=>l.enabled!==false).length}/${loras.length} 启用</b>
              <button type="button" class="cs-btn sm" id="cs-cp-ask-lora">助手选配</button>
            </div>
            ${loras.length ? `
              <details class="cs-read" data-read="loras"><summary>查看模型与权重</summary><div class="cs-cp-lora-list">
                ${loras.map((l) => `
                  <div class="cs-cp-lora-row ${l.enabled === false ? 'is-off' : ''}">
                    <span class="cs-cp-lora-name" title="${esc(l.name)}">${esc(l.name)}</span>
                    <span class="cs-tag">${l.enabled === false ? '停用' : Number(l.strengthModel ?? 0.75).toFixed(2)}</span>
                  </div>
                `).join('')}
              </div></details>
            ` : `<div class="cs-cp-muted">暂无 LoRA</div>`}
          </div>

          <div class="cs-cp-sec cs-cp-outs">
            <div class="cs-cp-subhead">
              <b>最近成品 (${recentOuts.length})</b>
              ${(() => {
                const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
                const activeRelay = jobs.filter((j) => j && (j.status === 'running' || j.status === 'queued'));
                const queuedPill = activeRelay.length > 1
                  ? `<span class="cs-cp-review is-running" title="多套提示词正在逐张接力排队出图">⏳ 接力排队中 (${activeRelay.length} 项)</span>`
                  : '';
                // 2026-12-22 工作台显示看图进度：等待出图 → 看图中 → 结论
                const withReview = jobs.filter((j) => j?.review).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                const r = withReview[0]?.review;
                if (!r) return queuedPill;
                const label = r.status === 'waiting_output' ? '⏳ 出图完成后自动看图检查'
                  : r.status === 'running' ? '🔍 正在看图检查…'
                  : r.status === 'done' ? (r.verdict === 'pass' ? '✅ 看图检查通过' : `⚠️ 看图发现 ${(r.issues || []).length || ''} 个问题`)
                  : r.status === 'unavailable' ? '⚪ 看图检查未执行' : '';
                const cls = r.status === 'running' || r.status === 'waiting_output' ? 'is-running' : (r.status === 'done' ? (r.verdict === 'pass' ? 'is-pass' : 'is-issue') : 'is-muted');
                return `${queuedPill}<span class="cs-cp-review ${cls}" title="${esc(r.summary || '')}" data-cs-review-state="${esc(r.status)}">${label}</span>`;
              })()}
              <label class="cs-check" style="margin:0;font-size:11.5px;gap:4px;cursor:pointer;opacity:.9" title="开启后每次出完图自动让模型审图点评；关闭可省额度">
                <input type="checkbox" id="cs-cp-autoreview-chk" ${state.bootstrap?.config?.autoReviewAfterGenerate !== false ? 'checked' : ''}>
                <span>自动审图</span>
              </label>
              ${recentOuts.length ? `<button type="button" class="cs-btn sm" id="cs-cp-ask-out">让助手点评</button>` : ''}
            </div>
            ${recentOuts.length ? `
              <details class="cs-read" data-read="recent-outs">
                <summary>查看成品缩略图（${recentOuts.length} 张）</summary>
                <div class="cs-cp-thumb-grid" style="max-height:340px;overflow-y:auto;margin-top:8px;">
                  ${recentOuts.map((o, idx) => `
                    <button type="button" class="cs-cp-thumb" data-cp-out-idx="${idx}" title="${esc(o.filename)}">
                      ${o.kind === 'video'
                        ? `<span class="cs-cp-thumb-vid">🎬 ${esc(o.filename)}</span>`
                        : `<img data-cp-url="${esc(o.url)}" alt="${esc(o.filename)}">`}
                    </button>
                  `).join('')}
                </div>
              </details>
            ` : `<div class="cs-cp-muted">${health.online ? '生成后在这里查看成品。' : '请先启动 ComfyUI。'}</div>`}
          </div>
        `}

        <div class="cs-cp-sec cs-cp-chips">
          <div class="cs-cp-subhead"><b>快捷指令</b></div>
          <div class="cs-cp-chip-row">
            ${quickPrompts.map(([label, text]) => `<button type="button" class="pa-chip-btn" data-cp-fill="${esc(text)}">${esc(label)}</button>`).join('')}
          </div>
        </div>
      </div>
    `;

    rememberReading(container,readScope);
    $('#cs-cp-refresh', container)?.addEventListener('click', () => loadCollabPanelData({ force: true, rescan:true }));
    $('#cs-cp-retry', container)?.addEventListener('click', () => loadCollabPanelData({ force: true }));
    container.querySelectorAll('[data-cp-switch-wf]').forEach((btn) => {
      btn.onclick = async () => {
        const nextWfId = String(btn.dataset.cpSwitchWf || '').trim();
        if (!nextWfId || !room?.id || nextWfId === String(room.comfyWorkflowId || '')) return;
        btn.disabled = true;
        try {
          const res = await comfyApi(`/api/collab/rooms/${encodeURIComponent(room.id)}`, {
            method: 'PUT',
            body: JSON.stringify({ comfyWorkflowId: nextWfId, addComfyWorkflowId: nextWfId }),
          });
          if (!panelCurrent(epoch)) return;
          if (res?.room) {
            room.comfyWorkflowId = res.room.comfyWorkflowId;
            room.comfyWorkflowIds = res.room.comfyWorkflowIds;
          } else {
            room.comfyWorkflowId = nextWfId;
          }
          closePanelJobStream();
          panelState.epoch++;
          panelState.scope = panelScope(room);
          panelState.room = room;
          panelState.loading = false;
          panelState.activeJob = null;
          showPanelToast('已切换工作流', 'ok');
          loadCollabPanelData({force:true});
        } catch (err) {
          if (btn.isConnected) btn.disabled = false;
          showPanelToast('切换失败：' + err.message, 'error');
        }
      };
    });
    $('#cs-cp-bind', container)?.addEventListener('click', () => panelState.opts?.onOpenBindModal?.());
    $('#cs-cp-open-studio', container)?.addEventListener('click', () => panelState.opts?.onOpenStudio?.(''));
    $('#cs-cp-repair', container)?.addEventListener('click', async () => {
      if (!wf) return;
      await panelState.opts?.onOpenStudio?.(wf.id);
      const selected = currentWorkflow();
      if (state.open && selected?.id === wf.id && modelGaps(selected).length) openModelRepair(selected);
    });
    $('#cs-cp-open-graph', container)?.addEventListener('click', () => panelState.opts?.onOpenStudio?.(wf?.id || ''));
    $('#cs-cp-opt-prompt', container)?.addEventListener('click', () => {
      panelState.opts?.onFillPrompt?.('请结合当前工作流底模和 LoRA，帮我重写并丰富正向与负向提示词，说明改动点');
    });
    $('#cs-cp-ask-lora', container)?.addEventListener('click', () => {
      panelState.opts?.onFillPrompt?.('列出我本机里适合当前工作流的 LoRA，帮我选合适的挂上并把对应触发词写进提示词');
    });
    $('#cs-cp-autoreview-chk', container)?.addEventListener('change', async (e) => {
      const chk = e.currentTarget;
      const nextVal = Boolean(chk.checked);
      chk.disabled = true;
      try {
        await comfyApi('/api/collab/comfy/config', {
          method: 'PUT',
          body: JSON.stringify({ autoReviewAfterGenerate: nextVal }),
        });
        if (state.bootstrap?.config) state.bootstrap.config.autoReviewAfterGenerate = nextVal;
        showToast(nextVal ? '✅ 已开启出图后自动审图' : '已关闭出图后自动审图（可随时点「让助手点评」）', 'ok', 2200);
      } catch (err) {
        chk.checked = !nextVal;
        showToast(`保存失败：${err?.message || err}`, 'error');
      } finally {
        if (chk.isConnected) chk.disabled = false;
      }
    });
    $('#cs-cp-ask-out', container)?.addEventListener('click', () => {
      panelState.opts?.onFillPrompt?.('根据我最近一次的出图记录和当前参数，帮我分析下一步该怎么调步数、CFG 或画幅？');
    });
    container.querySelectorAll('[data-cp-fill]').forEach((btn) => {
      btn.onclick = () => panelState.opts?.onFillPrompt?.(btn.getAttribute('data-cp-fill') || '');
    });

    $('#cs-cp-adapt', container)?.addEventListener('click', async () => {
      if (!wf) return;
      try {
        const res = await comfyApi(`/api/collab/comfy/workflows/${encodeURIComponent(wf.id)}/validate`, {
          method: 'POST',
          body: JSON.stringify({ autoAdapt: true }),
        });
        replaceWorkflowInCache(res.workflow);
        showPanelToast('⚡ 已按本机显卡显存完成适配优化', 'ok');
        renderCollabCreativePanel();
      } catch (err) {
        showPanelToast('显存适配失败：' + err.message, 'error');
      }
    });

    $('#cs-cp-free', container)?.addEventListener('click', async () => {
      try {
        const res = await comfyApi('/api/collab/comfy/free-vram', { method: 'POST', body: '{}' });
        if (state.bootstrap && res?.hardware) state.bootstrap.hardware = res.hardware;
        showPanelToast('🧹 已向 ComfyUI 请求卸载空闲显存', 'ok');
        renderCollabCreativePanel();
      } catch (err) {
        showPanelToast('释放显存失败：' + err.message, 'error');
      }
    });

    $('#cs-cp-run', container)?.addEventListener('click', async () => {
      if (!wf) return;
      await executeWorkflowRunWithAutoStart(wf, {
        onQueued: (res) => {
          if (!panelCurrent(epoch)) return;
          panelState.activeJob = res.job;
          if (state.bootstrap?.jobs) state.bootstrap.jobs.unshift(res.job);
          showPanelToast('▶ 已提交到底卡队列开始出图', 'ok');
          renderCollabCreativePanel();
          if (res.job?.id) subscribePanelJobEvents(res.job.id);
        },
        onError: (err) => {
          if (err?.message !== '已取消启动') showPanelToast('启动出图失败：' + err.message, 'error');
        },
      });
    });

    $('#cs-cp-cancel', container)?.addEventListener('click', async () => {
      if (!job?.id) return;
      try {
        const res = await comfyApi(`/api/collab/comfy/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' });
        if (!panelCurrent(epoch)) return;
        panelState.activeJob = res.job;
        closePanelJobStream();
        showPanelToast('⏹ 已停止本次出图任务', 'warn');
        renderCollabCreativePanel();
      } catch (err) {
        showPanelToast('停止失败：' + err.message, 'error');
      }
    });

    // Hydrate authorized thumbnails lazily
    container.querySelectorAll('img[data-cp-url]').forEach(async (img) => {
      const relUrl = img.getAttribute('data-cp-url') || '';
      if (!relUrl) return;
      const blobUrl = await fetchBlobUrl(relUrl);
      if (blobUrl && img.isConnected) {
        img.src = blobUrl;
      }
    });
    container.querySelectorAll('[data-cp-out-idx]').forEach((btn) => {
      btn.onclick = async () => {
        const idx = Number(btn.getAttribute('data-cp-out-idx'));
        const out = recentOuts[idx];
        if (!out?.url) return;
        const blobUrl = await fetchBlobUrl(out.url);
        if (blobUrl) openPanelOutputLightbox(out, blobUrl);
      };
    });
  }

  async function loadCollabPanelData({ force = false, rescan = false } = {}) {
    const epoch = panelState.epoch;
    if (!panelCurrent(epoch) || panelState.loading) return;
    if (!force && state.bootstrap && (Date.now() - panelState.lastBootAt < 6000)) {
      renderCollabCreativePanel();
      return;
    }
    panelState.loading = true;
    panelState.loadError = '';
    renderCollabCreativePanel();
    try {
      const boot = await comfyApi('/api/collab/comfy/bootstrap' + (rescan ? '?refresh=1' : ''));
      if (!panelCurrent(epoch)) return;
      state.bootstrap = boot;
      panelState.lastBootAt = Date.now();
      const room = panelState.room;
      const ids = getRoomWorkflowIdsList(room);
      const focus = [room.comfyWorkflowId,...ids].find(id => id && boot.workflows?.some(w=>w.id===id));
      const active = (boot.jobs || []).filter(j => focus && j.workflowId === focus && ['running','queued'].includes(j.status));
      const running = active.find(j => j.status === 'running') || active[0];
      if (panelState.activeJob?.id !== running?.id) closePanelJobStream();
      panelState.activeJob = running || null;
      if (running && !panelState.jobEventSource) subscribePanelJobEvents(running.id);
    } catch (err) {
      if (!panelCurrent(epoch)) return;
      // 不再静默：把原因留在面板上，并给重试按钮。
      // 这个函数对调用方保持“永不抛错”的约定（事件回调里有多处不带 await 的调用），所以这里只记录，不往外抛。
      const raw = String(err?.message || '').trim();
      const why = /abort|timeout|超时/i.test(raw) ? '连接创作台超时' : (raw || '创作台暂时没有响应');
      panelState.loadError = `${why}。创作台可能正在启动或暂时离线，稍后点“重试”。`;
    } finally {
      if (panelCurrent(epoch)) {
        panelState.loading = false;
        renderCollabCreativePanel();
      }
    }
  }

  function mountCollabPanel(containerEl, opts = {}) {
    if (!containerEl) return;
    const nextRoom = opts.room || null;
    const scope = panelScope(nextRoom);
    const changed = scope !== panelState.scope || panelState.container !== containerEl;
    if (changed) unmountCollabPanel();
    if (!nextRoom?.comfyStudioEnabled || nextRoom.isRemote) return;
    Object.assign(panelState, {container:containerEl,room:nextRoom,scope,opts});
    renderCollabCreativePanel();
    if (changed || !state.bootstrap || Date.now() - panelState.lastBootAt > 8000) {
      loadCollabPanelData({ force: changed || !state.bootstrap });
    }
  }

  async function refreshCollabPanel(roomId = '') {
    if (!panelState.container || !panelState.container.isConnected) return;
    if (roomId && panelState.room?.id && panelState.room.id !== roomId) return;
    // 2026-12-22：切到非创作室后，检查器 body 仍是同一个 DOM 节点（isConnected 为真），
    // 异步刷新会把创作面板重新写进普通协作室。这里要求面板仍属于当前房间且该房间仍是创作室。
    const cur = panelState.room;
    const stillCreative = Boolean(cur && cur.comfyStudioEnabled === true && !cur.isRemote);
    const inDom = panelState.container.querySelector('.cs-collab-panel');
    if (!stillCreative || !inDom) {
      unmountCollabPanel();
      return;
    }
    await loadCollabPanelData({ force: true });
  }

  window.AgentChatComfyStudio = {
    open: openStudio,
    openWorkflow: (workflowId) => openStudio({ workflowId }),
    close: closeStudio,
    isOpen: () => Boolean(state.open),
    getWorkflows: () => (state.bootstrap?.workflows || []).map((w) => ({ id: w.id, name: w.name, kind: w.kind })),
    openHardwareMonitor: async (anchorOrOpts) => {
      if (anchorOrOpts && (anchorOrOpts instanceof Element || anchorOrOpts.inPlace)) {
        const anchorEl = anchorOrOpts instanceof Element ? anchorOrOpts : (anchorOrOpts.anchor || null);
        toggleHardwareMonitorPopover(anchorEl, anchorOrOpts instanceof Element ? {} : anchorOrOpts);
        return;
      }
      if (!state.open) await openStudio();
      if (!state.open) return;
      setTimeout(() => toggleHardwareMonitorPopover($('#cs-monitor-btn')), 80);
    },
    openCivitaiSearch: async () => {
      if (!state.open) await openStudio();
      if (!state.open) return;
      setTimeout(() => openCivitaiSearchModal(), 80);
    },
    openExtensionsCenter: async () => {
      if (!state.open) await openStudio();
      if (!state.open) return;
      setTimeout(() => openExtensionsCenterModal(), 80);
    },
    openMasonryGallery: async () => {
      if (!state.open) await openStudio();
      if (!state.open) return;
      setTimeout(() => openMasonryGalleryModal(), 80);
    },
    applySharedRecipe: async ({ positive = '', negative = '', seed = '' } = {}) => {
      if (!state.open) await openStudio();
      if (!state.open) return;
      state.viewTab = 'workbench';
      state.rightTab = 'params';
      renderBody();
      setTimeout(() => {
        const posEl = $('#cs-p-pos');
        const negEl = $('#cs-p-neg');
        const seedEl = $('#cs-p-seed');
        if (posEl && positive) {
          posEl.value = positive;
          posEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (negEl && negative) {
          negEl.value = negative;
          negEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (seedEl && seed !== '' && /^\d+$/.test(String(seed).trim())) {
          seedEl.value = String(seed).trim();
          seedEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        showToast('已一键载入同款咒语与参数', 'ok', 2600);
      }, 140);
    },
    quickDrawFromChat: async (rawPrompt = '', { autoRun = true } = {}) => {
      const clean = String(rawPrompt || '').trim();
      if (!clean) return;
      if (!state.open) await openStudio();
      if (!state.open) return;
      state.viewTab = 'workbench';
      state.rightTab = 'params';
      renderBody();
      setTimeout(() => {
        const posEl = $('#cs-p-pos');
        let updated = false;
        if (posEl) {
          posEl.value = clean;
          posEl.dispatchEvent(new Event('input', { bubbles: true }));
          updated = true;
        }
        const runBtn = $('#cs-run-btn');
        const online = Boolean(state.bootstrap?.comfyHealth?.online || state.bootstrap?.health?.online);
        if (autoRun && updated && runBtn && !runBtn.disabled && online) {
          runBtn.click();
          showToast('已从聊天直连本机 ComfyUI 开抽！', 'ok', 2600);
        } else if (updated) {
          showToast('已填入画面描述，点「开始生成」即可出图', 'info', 2600);
        } else {
          showToast('未能定位提示词输入框，请确认当前工作流已就绪', 'warn', 2600);
        }
      }, 160);
    },
    getUserModCommands: () => {
      const mods = Array.isArray(state.bootstrap?.userMods?.mods) ? state.bootstrap.userMods.mods : [];
      const out = [];
      for (const mod of mods) {
        if (!mod?.enabled || !Array.isArray(mod.quickCommands)) continue;
        for (const cmd of mod.quickCommands) {
          out.push({ ...cmd, modId: mod.id, modName: mod.name });
        }
      }
      return out;
    },
    openConfig: async () => {
      if (!state.open) await openStudio();
      if (!state.open) return;
      setTimeout(() => openConfigModal(), 80);
    },
    freeVram: async () => {
      try {
        await comfyApi('/api/collab/comfy/free-vram', { method: 'POST', body: '{}' });
        showToast('已请求 ComfyUI 安全释放空闲显存', 'ok');
      } catch (err) {
        showToast(err?.message || '释放显存失败', 'error');
      }
    },
    getStudioHealthSummary: () => {
      const h = state.bootstrap?.comfyHealth || state.bootstrap?.health || null;
      const hw = state.bootstrap?.hardware || null;
      const gpus = Array.isArray(hw?.gpus) ? hw.gpus : [];
      const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
      const activeJobs = jobs.filter((j) => j && ['queued', 'running', 'preparing'].includes(j.status)).length;
      return {
        loaded: Boolean(state.bootstrap),
        comfyOnline: Boolean(h?.online),
        comfyUrl: h?.baseUrl || h?.url || '',
        gpuCount: gpus.length,
        primaryGpu: gpus[0]?.name || hw?.gpuName || '',
        activeJobs,
      };
    },
    sendPromptToStudio: async (rawText = '') => {
      const clean = String(rawText || '').trim();
      if (!clean) return;
      if (!state.open) await openStudio();
      if (!state.open) return;
      state.viewTab = 'workbench';
      state.rightTab = 'params';
      renderBody();
      setTimeout(() => {
        const ta = $('#cs-p-pos');
        if (ta) {
          ta.value = clean;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.focus();
          showToast('已将选中文本填入创作台正向提示词', 'ok', 2800);
        }
      }, 120);
    },
    getBackgroundTasksSummary: () => {
      const jobs = Array.isArray(state.bootstrap?.jobs) ? state.bootstrap.jobs : [];
      const activeJobs = jobs.filter((j) => j && ['queued', 'running', 'preparing', 'downloading'].includes(j.status));
      const dlTasks = Array.isArray(state.bootstrap?.downloads?.tasks) ? state.bootstrap.downloads.tasks : [];
      const activeDls = dlTasks.filter((t) => t && ['queued', 'downloading', 'verifying'].includes(t.status));
      const activeCount = activeJobs.length + activeDls.length;
      if (!activeCount) return { activeCount: 0, label: '', percent: 0 };
      let pct = 0;
      if (activeJobs.length) {
        const j0 = activeJobs[0];
        pct = Number(j0.progress?.percent || j0.percent || 0);
      } else if (activeDls.length) {
        pct = Number(activeDls[0].percent || 0);
      }
      const label = activeJobs.length
        ? `后台 ${activeCount} 个任务 · 出图中${pct > 0 ? ` ${Math.round(pct)}%` : ''}`
        : `后台 ${activeCount} 个模型下载${pct > 0 ? ` · ${Math.round(pct)}%` : ''}`;
      return { activeCount, label, percent: Math.round(pct) };
    },
    mountCollabPanel,
    unmountCollabPanel,
    refreshCollabPanel,
  };

  function boot() {
    ensureNavAndSection();
    window.dispatchEvent(new Event('comfy-studio-ready'));
    if (!state.mounted) {
      const obs = new MutationObserver(() => {
        if (ensureNavAndSection()) {
          obs.disconnect();
          window.dispatchEvent(new Event('comfy-studio-ready'));
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
