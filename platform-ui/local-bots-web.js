(() => {
  const original=window.fetch.bind(window),key='agent-chat-local-bots-v1';
  // 令牌副本：localStorage 万一被清，sessionStorage / cookie 还能兜一下
  const KEY_SESSION='agent-chat-local-bots-v1-s',KEY_COOKIE='agent-chat-local-bots';
  let binding=null,ownerCache=null,loopbackDeadUntil=0;
  const isMobileUa=/Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent||'');
  function readBinding(){
    const tryParse=(raw)=>{try{const v=JSON.parse(raw||'null');return v&&v.token?{...v,ownerId:String(v.ownerId||''),enabled:v.enabled!==false,remoteBase:String(v.remoteBase||'')}:null;}catch{return null;}};
    let v=tryParse(localStorage.getItem(key));
    if(!v)v=tryParse(sessionStorage.getItem(KEY_SESSION));
    if(!v){try{const m=document.cookie.match(new RegExp('(?:^|; )'+KEY_COOKIE+'=([^;]*)'));if(m)v=tryParse(decodeURIComponent(m[1]));}catch{}}
    return v;
  }
  function writeBinding(v){
    if(!v){try{localStorage.removeItem(key);sessionStorage.removeItem(KEY_SESSION);document.cookie=KEY_COOKIE+'=;path=/;max-age=0;Secure;SameSite=None';}catch{}return;}
    const raw=JSON.stringify(v);
    try{localStorage.setItem(key,raw);}catch{}
    try{sessionStorage.setItem(KEY_SESSION,raw);}catch{}
    try{document.cookie=KEY_COOKIE+'='+encodeURIComponent(raw)+';path=/;max-age=31536000;Secure;SameSite=None';}catch{}
  }
  binding=readBinding();
  let launcherBinding=null;
  const hash=new URLSearchParams(location.hash.slice(1));
  if(hash.has('local-bots')){
    try{
      const incoming=JSON.parse(hash.get('local-bots'));
      if(/^[a-f0-9]{64}$/.test(incoming.token)&&incoming.ownerId){
        // 收到新令牌就自动启用（用户不用再点一次「接入本机 Bot」）
        // 关键：remoteBase 也要带上（2026-11-05）。之前漏了，
        // 启动器传过来的隧道地址在这里被丢掉，登记逻辑就没有公网地址可用。
        binding=launcherBinding={
          token:incoming.token,
          ownerId:String(incoming.ownerId),
          enabled:true,
          remoteBase:String(incoming.remoteBase||'').trim(),
        };
        writeBinding(binding);
        // 记一下配对时间，用于「一次绑定永久有效」提示
        try{localStorage.setItem('agent-chat-local-bots-paired-at',String(Date.now()));}catch{}
      }
    }catch{}
    history.replaceState(null,'',location.pathname+location.search);
  }
  async function owner(){
    if(typeof state!=='undefined')return state.myId||'';
    const token=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token');
    if(!token)return '';
    if(ownerCache?.token===token&&Date.now()-ownerCache.at<5000)return ownerCache.id;
    const r=await original('/api/me',{headers:{authorization:'Bearer '+token},cache:'no-store'}),d=await r.json();
    const id=r.ok?d.user?.id||'':'';ownerCache={token,id,at:Date.now()};return id;
  }
  // Device assistants have their own ID namespace. Route the entire conversation,
  // including SSE and cancellation, through the authenticated per-account service.
  const onComputer=host=>['127.0.0.1','localhost','[::1]'].includes(host);
  const loopback=value=>{try{return onComputer(new URL(value).hostname);}catch{return false;}};
  const isDeviceId=id=>/^ab_pc[a-f0-9]{16}$/.test(id);
  const deviceError=error=>Response.json({error},{status:409});
  const unpack=s=>Uint8Array.from(atob(s||''),ch=>ch.charCodeAt(0));
  function pack(text){
    const bytes=new TextEncoder().encode(text);
    let s='';
    for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(s);
  }
  async function deviceRequest(path,options,provision=false){
    const desktop=window.AgentChatDesktop;
    if(!desktop?.localBotRequest)return deviceError('请用运行模型的电脑打开本机助手');
    const token=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token');
    if(!token)return deviceError('请先登录再使用本机助手');
    const signal=options.signal;
    signal?.throwIfAborted();
    const requestId=crypto.randomUUID();
    let unsubscribe,ended=false,stream;
    const cleanup=()=>{ended=true;unsubscribe?.();signal?.removeEventListener('abort',cancel);};
    function cancel(){
      if(ended)return;
      cleanup();
      desktop.localBotCancel(requestId);
      stream?.error(new DOMException('Aborted','AbortError'));
    }
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      const headers=new Headers(options.headers);
      if(options.body!=null&&typeof options.body!=='string')return deviceError('本机助手只支持发送 JSON 请求');
      const response=await desktop.localBotRequest({requestId,path,token,method:options.method||'GET',
        deviceModel:provision,headers:{'content-type':headers.get('content-type')||'application/json',accept:headers.get('accept')||'*/*'},
        bodyBase64:options.body?pack(options.body):undefined});
      signal?.throwIfAborted();
      if(!response?.ok)return deviceError(response?.error||'本机助手无响应，请重新打开客户端');
      if(response.status===401)return deviceError('本机授权已失效，请重新连接本机助手');
      const init={status:response.status,headers:response.headers};
      if(!response.streamId)return new Response([204,205,304].includes(response.status)?null:unpack(response.bodyBase64),init);
      const id=response.streamId;
      return new Response(new ReadableStream({
        start(controller){
          stream=controller;
          unsubscribe=desktop.onLocalBotStream(msg=>{
            if(ended||msg.id!==id)return;
            if(msg.error||msg.done){
              cleanup();
              if(msg.error)controller.error(new Error(msg.error));else controller.close();
            }else if(msg.chunk)controller.enqueue(unpack(msg.chunk));
          });
          desktop.localBotStreamStart(id);
        },
        cancel(){stream=null;cancel();}
      }),init);
    }catch(e){
      if(signal?.aborted)throw e;
      return deviceError('本机助手服务连接失败，请检查客户端是否仍在运行');
    }finally{if(!stream)cleanup();}
  }
  async function combinedList(input,options){
    const [cloud,local]=await Promise.all([original(input,options),deviceRequest('/api/apibots',options)]);
    if(!cloud.ok||!local.ok)return cloud;
    const data=await local.json();
    const extra=(data.bots||[]).filter(b=>isDeviceId(b.id));
    if(!extra.length)return cloud;
    const listing=await cloud.json(),ids=new Set(extra.map(b=>b.id));
    const headers=new Headers(cloud.headers);
    for(const h of ['content-length','content-encoding','etag'])headers.delete(h);
    return Response.json({...listing,bots:[...extra,...(listing.bots||[]).filter(b=>!ids.has(b.id))]},{headers});
  }
  const routeBotRequest=async(input,options={})=>{
    if(typeof input!=='string')return original(input,options);
    const url=new URL(input,location.href);
    const path=url.pathname;
    if(url.origin===location.origin&&(path==='/api/api-profiles/models'||/^\/api\/apibots(?:\/|$)/.test(path))){
      const method=String(options.method||'GET').toUpperCase();
      const native=!binding?.enabled&&!onComputer(location.hostname);
      const id=path.split('/')[3];
      if(native&&isDeviceId(id))return deviceRequest(path+url.search,options);
      if(native&&window.AgentChatDesktop?.localBotRequest&&path==='/api/apibots'&&method==='GET')
        return combinedList(input,options);
      if((method==='POST'&&(path==='/api/apibots'||path==='/api/api-profiles/models'))||
          (method==='PATCH'&&/^\/api\/apibots\/[^/]+$/.test(path))){
        let data;
        try{data=JSON.parse(options.body);}catch{}
        if(loopback(data?.baseUrl)){
          if(native&&method==='PATCH')return deviceError('这个助手保存在云端，请在 AI 指挥舱点「在本机新建副本」');
          if(!native&&binding?.enabled&&path==='/api/api-profiles/models'){
            input='/api/apibots/local-models';
            url.pathname=input;
          }
          if(native){
            if(!window.AgentChatDesktop?.localBotRequest)return deviceError('本机模型请使用电脑客户端接入，网页无法访问你的电脑');
            const creating=path==='/api/apibots';
            if(creating)data.deviceModel=true;
            return deviceRequest(creating?path:'/api/apibots/local-models',{...options,body:JSON.stringify(data)},true);
          }
          if(path==='/api/apibots'&&method==='POST'&&!data.apiKey&&!data.sourceBotId&&!data.apiProfileId)
            options={...options,body:JSON.stringify({...data,apiKey:'local'})};
        }
      }
    }
    if(!binding?.enabled)return original(input,options);
    // #2（12-07）：心情面板请求 /api/local-mood/*，以前白名单漏了它 → 官网源下 404「读取失败」。
    //   心情接口只在本机服务上存在，和 /api/apibots 一样总是走本机，不受「当前是否在 AI 页」限制。
    if(url.origin!==location.origin||!/^\/(?:api\/(?:apibots|local-mood|external-memory|media|files|stickers)|media|files|stickers)(?:\/|$)/.test(url.pathname))return original(input,options);
    if(!/^\/api\/(?:apibots|local-mood|external-memory)(?:\/|$)/.test(url.pathname)&&(typeof state==='undefined'||!(state.view==='apibots'||state.target?.kind==='apiBot')))return original(input,options);
    if(await owner()!==binding.ownerId)throw Error('请登录与本机迁移数据一致的主人账号，或先切回官网 Bot');
    const headers=new Headers(options.headers||{});headers.set('authorization','Bearer '+binding.token);
    // 地址选择：
    //   · binding.remoteBase 有值（手机/外网）→ 走隧道地址，普通 fetch 即可
    //   · 没有 → 走本机 127.0.0.1，需要 Private Network Access 降级重试
    // 导入会读取这台电脑的目录，桌面端必须直连回环服务，不能绕公网隧道。
    const localImport = url.pathname === '/api/apibots/import-qqa';
    // LOOPBACK-FIRST：桌面客户端和本机服务在同一台机器，走回环比绕公网隧道快 10~15 倍
        // （实测上传 0.24s vs 3.5s）。回环连不上（手机/外网）再回退到隧道地址。
        const tunnelBase = !localImport && binding?.remoteBase ? String(binding.remoteBase).replace(/\/+$/, '') : '';
        const skipLoopback = Boolean(tunnelBase && (isMobileUa || Date.now() < loopbackDeadUntil));
        const bases = skipLoopback ? [tunnelBase] : (tunnelBase ? ['http://127.0.0.1:3322', tunnelBase] : ['http://127.0.0.1:3322']);
    const reqMethod=String(options.method||'GET').toUpperCase();
    const isIdempotentRead=reqMethod==='GET'||reqMethod==='HEAD';
    let r=null,lastErr=null,loopbackFailed=false;
    outer: for(const base of bases){
      const isLoop = base.includes('127.0.0.1') || base.includes('localhost');
      const attempts = isLoop
        ? [
            {credentials:'omit',redirect:'error',targetAddressSpace:'loopback'},
            {credentials:'omit',redirect:'error'},
            {credentials:'omit'}
          ]
        : [{credentials:'omit'}];
      for(const opts2 of attempts){
        const maxTries = (!isLoop && isIdempotentRead) ? 2 : 1;
        for(let t=0; t<maxTries; t++){
          try{
            const resp=await original(base+url.pathname+url.search,{...options,headers,...opts2});
            if(!isLoop && isIdempotentRead && t===0 && (resp.status===502||resp.status===503||resp.status===504)){
              await new Promise(res=>setTimeout(res,1200));
              continue;
            }
            r=resp;
            if(!isLoop && loopbackFailed) loopbackDeadUntil = Date.now() + 300000;
            break outer;
          }catch(e){
            lastErr=e;
            if(e.name==='AbortError')throw e;
            if(!isLoop && isIdempotentRead && t===0 && /Failed to fetch|NetworkError|network\s*error|load failed/i.test(String(e.message||''))){
              await new Promise(res=>setTimeout(res,1200));
              continue;
            }
          }
        }
      }
      if(isLoop) loopbackFailed=true;
    }
    if(!r){
      // 401 之外也可能是本机服务没开：给出可执行的提示
      const hint=(lastErr&&/Failed to fetch|NetworkError|load failed/i.test(String(lastErr.message||'')))
        ?'连接不到本机 Bot。请打开 Agent Chat Windows 客户端，检查本机 Bot 的连接状态。'
        :('连接不到本机 Bot：'+(lastErr?.message||'未知错误'));
      throw Error(hint);
    }
    // 本机授权失效不应让官网账号退出登录。
    if(r.status===401)return new Response(JSON.stringify({error:'本机授权已失效，请回到 Windows 客户端重新连接本机 Bot'}),{status:409,headers:{'content-type':'application/json'}});
    return r;
  };
  window.fetch=routeBotRequest;
  window.AgentChatLocalBots={
    createLocalModel(options){
      const data=JSON.parse(options.body);
      if(options.method!=='POST'||!loopback(data.baseUrl))throw Error('请使用本机算力页显示的模型地址');
      return routeBotRequest('/api/apibots',options);
    },
    enabled:()=>!!binding?.enabled,
    mediaSource:()=>binding?.enabled ? 'http://127.0.0.1:3322' : location.origin,
    /** 设置/读取远程地址（手机通过隧道连电脑时用） */
    remoteBase:()=>binding?.remoteBase||'',
    setRemoteBase:(value)=>{
      if(!binding)return false;
      binding.remoteBase=String(value||'').trim().replace(/\/+$/,'');
      writeBinding(binding);
      return true;
    },
    pairedAt:()=>{try{return Number(localStorage.getItem('agent-chat-local-bots-paired-at')||0)||0;}catch{return 0;}},
    ownerId:()=>binding?.ownerId||''
  };

  /**
   * 绑定后自动把本机 Bot 好友拉出来。
   * 用户不需要再点「接入本机 Bot」，一进页面就能在好友里看到。
   */
  async function autoRevealLocalBots(){
    if(!binding?.enabled)return;
    if(typeof state==='undefined'||!state.myId)return;
    if(String(state.myId)!==String(binding.ownerId))return;   // 不是这个主人，别乱拉
    try{
      if(typeof refreshApiBotContacts==='function')await refreshApiBotContacts();
      if(typeof getApiBotContacts==='function'&&getApiBotContacts().length){
        // 已经同步上了：如果当前停在 API Bot 页，顺手刷一下列表
        if(typeof apiBotState!=='undefined'&&state.view==='apibots'&&typeof renderApiBotPanel==='function')renderApiBotPanel();
      }
    }catch{/* 本机没开就安静失败 */}
  }
  window.__agentChatAutoRevealLocalBots=autoRevealLocalBots;
  function mount(){
    if(location.origin!=='https://agent-chat.top')return;
    const head=document.querySelector('#workspace-apibots .workspace-head');if(!head)return;
    const box=document.createElement('div');box.className='local-bot-connection';box.style.cssText='display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 16px';
    const note=document.createElement('span'),connect=document.createElement('button'),cloud=document.createElement('button');connect.type=cloud.type='button';connect.textContent='接入本机 Bot';cloud.textContent='使用官网 Bot';
    function paint(){
      if(binding?.enabled){
        const at=Number(localStorage.getItem('agent-chat-local-bots-paired-at')||0);
        const when=at?new Date(at).toLocaleDateString('zh-CN'):'';
        note.textContent='本机模式'+(when?'（绑定于 '+when+'）':'')+'：人设、记忆、对话都在你自己的电脑上，不上传服务器';
      }else if(binding){
        note.textContent='现在用的是官网 Bot。点「接入本机 Bot」可以切回你电脑上的 Bot';
      }else{
        note.textContent='官网模式：服务器 Bot 可在手机和电脑使用。本机 QQ Agent 请在 Agent Chat Windows 客户端的 Bot 设置中接入。';
      }
      cloud.hidden=!binding?.enabled;
    }
    async function refresh(){if(typeof apiBotState!=='undefined'){apiBotState.current=null;apiBotState.currentId='';apiBotState.sessionId='';await loadApiBots();renderApiBotPanel();}}
    connect.onclick=async()=>{
      if(!binding){note.textContent='尚未连接本机 Bot。请在 Agent Chat Windows 客户端中登录并接入本机 QQ Agent。';return;}
      if(await owner()!==binding.ownerId){note.textContent='请先登录迁移数据对应的主人账号。';return;}
      connect.disabled=true;binding.enabled=true;writeBinding(binding);
      try{await refresh();paint();window.dispatchEvent(new Event('agentchat-bot-source-changed'));}catch(e){note.textContent=e.message;}finally{connect.disabled=false;}
    };
    cloud.onclick=async()=>{binding.enabled=false;writeBinding(binding);paint();await refresh();window.dispatchEvent(new Event('agentchat-bot-source-changed'));};
    box.append(note,connect,cloud);head.after(box);paint();
  }
  window.addEventListener('storage',e=>{if(e.key===key){binding=readBinding();paint?.();}});
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();

  // ── 自动弹出绑定的 Bot 好友 ─────────────────────────
  // 页面加载完、登录完成后各试一次；本机没开就静默失败，不打扰。
  function scheduleAutoReveal(){
    setTimeout(()=>{autoRevealLocalBots();},400);
    setTimeout(()=>{autoRevealLocalBots();},1500);
    setTimeout(()=>{autoRevealLocalBots();},4000);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',scheduleAutoReveal);else scheduleAutoReveal();
  // 登录完成时（token 变化）再拉一次
  window.addEventListener('agent-chat-login',scheduleAutoReveal);
  window.addEventListener('agentchat-bot-source-changed',()=>setTimeout(()=>autoRevealLocalBots(),300));
  // 兜底：轮询几次，等 state.myId 就绪
  let tries=0;
  const timer=setInterval(()=>{
    tries+=1;
    if(typeof state!=='undefined'&&state.myId&&binding?.enabled){autoRevealLocalBots();clearInterval(timer);}
    if(tries>20)clearInterval(timer);
  },500);


/**
 * 电脑端：把自己的公网地址登记到服务器，手机登录后就能自动找到。
 * 每 2 分钟续一次心跳（服务器 10 分钟没收到就算电脑关了）。
 */
async function registerGatewayToServer() {
  // 手机与从账号同步的网页只读，防止旧缓存每两分钟覆盖电脑的新连接。
  if (!binding?.enabled || isMobileUa || binding.adopted) return;
  if (!onComputer(location.hostname) && binding!==launcherBinding) return;
  if (typeof state === 'undefined' || !state.myId) return;
  if (String(state.myId) !== String(binding.ownerId)) return;

  // 公网地址从哪来（2026-11-05）：
  //   ① binding.remoteBase —— 启动器生成的链接里带的
  //   ② 自己探测 —— 直接问本机服务「你的隧道域名是什么」
  //
  // 之前只认 ①，从旧标签页进来时 binding 里没有 remoteBase，
  // 登记就永远不触发，手机那边一直看不到 Bot。
  const source = binding;
  let remoteBase = source.remoteBase || '';
  if (!remoteBase) {
    try {
      const info = await api('/api/local-bot-status');
      remoteBase = String(info?.tunnel?.url || info?.publicOrigin || '').replace(/\/+$/, '');
    } catch { /* 本机服务没开就下次再试 */ }
  }
  // 普通桌面端也有本机凭据，不能用它抢占转发服务的公网地址。
  if (!remoteBase || source !== binding || String(state.myId) !== String(source.ownerId)) return;

  try {
    await api('/api/account/gateway', {
      method: 'POST',
      body: JSON.stringify({
        url: remoteBase,
        token: binding.token,
        label: '电脑'
      })
    });
    console.log('[gateway] 电脑连接已登记');
  } catch (error) {
    console.warn('[gateway] 登记失败:', error?.message || error, '| remoteBase=' + remoteBase);
  }
}

// 启动时登记一次，之后每 2 分钟续心跳。
// 注意：这段在文件加载时执行，那时 binding 还是 null（要等后面 readBinding）。
// 所以必须用定时器判断，不能直接 if(binding?.enabled)。
setTimeout(() => {
  if (binding?.enabled) registerGatewayToServer();
}, 3500);
setInterval(() => {
  if (binding?.enabled) registerGatewayToServer();
}, 2 * 60 * 1000);


/**
 * 手机端：登录后从服务器读「我的 Bot 跑在哪」。
 * 读到就自动设 remoteBase 并启用本机模式 —— 用户什么都不用做。
 *
 * 注意：只在「本机没有绑定」或「绑定里没有 remoteBase」时才采用，
 * 避免把电脑自己登记的地址覆盖掉自己的 127.0.0.1。
 */
async function adoptGatewayFromServer() {
  if (typeof state === 'undefined' || !state.myId) return false;
  // 电脑端自己不需要（它已经有 127.0.0.1）
  if (!isMobileUa && binding?.enabled && (binding===launcherBinding || !binding.remoteBase)) return false;
  try {
    const data = await api('/api/account/gateway');
    const gw = data?.gateway;
    if (!gw || !gw.url) return false;
    // 用服务器登记的地址 + 令牌建立绑定
    binding = { adopted: true, token: gw.token, ownerId: String(state.myId), enabled: true, remoteBase: String(gw.url).replace(/\/+$/, '') };
    writeBinding(binding);
    try { localStorage.setItem('agent-chat-local-bots-paired-at', String(Date.now())); } catch { /* 忽略 */ }
    await refreshApiBotContacts?.();
    return true;
  } catch { return false; }
}
window.__adoptGatewayFromServer = adoptGatewayFromServer;

/**
 * 把平台登录令牌交给本机服务（2026-11-05）。
 *
 * 为什么需要：本机服务要自己向平台登记网关心跳，但它读不到浏览器的 localStorage。
 * 在这里登录后写一份给本机，本机就能独立心跳 —— 浏览器关了也不影响手机连。
 *
 * 只在本机打开（127.0.0.1 / localhost）时执行，官网页面不做。
 */
async function handSessionToLocalService() {
  if(!binding?.enabled)return false;
  const token=localStorage.getItem('agent-chat-token')||localStorage.getItem('qqa-platform-token')||'';
  if(!/^[A-Za-z0-9_-]{32,256}$/.test(token)||await owner()!==binding.ownerId)return false;
  const base=String(binding.remoteBase||'http://127.0.0.1:3322').replace(/\/+$/,'');
  try {
    const response=await original(base+'/api/local-bots/platform-session',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+binding.token},body:JSON.stringify({token})});
    return response.ok;
  }catch{return false;}
}
window.__handSessionToLocalService = handSessionToLocalService;

// 本机打开时，登录后交给本机服务（试几次等登录态就绪）
if (true) {
  [2000, 5000, 10000].forEach((ms) => setTimeout(handSessionToLocalService, ms));
  window.addEventListener('agent-chat-login', () => setTimeout(handSessionToLocalService, 800));
}

// 页面加载后试几次（等登录态就绪）
[1500, 4000, 8000].forEach((ms) => setTimeout(() => { adoptGatewayFromServer(); }, ms));
// 登录事件也触发
window.addEventListener('agent-chat-login', () => setTimeout(adoptGatewayFromServer, 500));
// 手机切回前台时节流刷新一次网关绑定与本机 Bot 列表（15 秒最多一次）
let lastForegroundWakeAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  const now = Date.now();
  if (now - lastForegroundWakeAt < 15000) return;
  lastForegroundWakeAt = now;
  adoptGatewayFromServer().then((ok) => { if (ok) autoRevealLocalBots(); }).catch(() => {});
});

})();

async function startDesktopNativeGroups(){const token=localStorage.getItem("agent-chat-token")||localStorage.getItem("qqa-platform-token");if(token&&window.AgentChatDesktop?.nativeGroupsSession)await window.AgentChatDesktop.nativeGroupsSession(token);}
[2500,7000].forEach(ms=>setTimeout(()=>startDesktopNativeGroups().catch(()=>{}),ms));window.addEventListener("agent-chat-login",()=>startDesktopNativeGroups().catch(()=>{}));
