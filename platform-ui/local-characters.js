// Card text, PNG and dialogue never enter the account-synced bot/contact store.
(function(){
  'use strict';
  const user=()=>typeof state!=='undefined' && state.myId;
  const sessionKey=()=>typeof state!=='undefined' && state.token;
  let current,contactOwner,contactSession,rows=[],revision=0,refreshAt=0,loading,online=false;
  const inFlightChats=new Map();
  function releaseTurn(id,entry){
    if(inFlightChats.get(id)!==entry)return false;
    inFlightChats.delete(id);
    return true;
  }
  function recoveredReply(snapshot,previous,text,session){
    if(!snapshot||snapshot.pending||session&&snapshot.activeSessionId&&session!==snapshot.activeSessionId)return false;
    const rows=snapshot.messages;
    if(!Array.isArray(rows)||rows.at(-2)?.role!=='user'||rows.at(-2).content!==text||rows.at(-1)?.role!=='assistant')return false;
    return rows.length>previous.length||rows.some((m,i)=>{
      const old=previous[previous.length-rows.length+i];
      return m.role!==old?.role||m.content!==old?.content;
    });
  }
  const chubZhCache=new Map();
  const chubDetailCache=new Map();
  const remote=()=>!!window.AgentChatBridge||(!window.AgentChatDesktop&&/Android|iPhone|iPad|Mobile|HarmonyOS/i.test(navigator.userAgent));
  async function request(action,body,retry=true,onStream=null,extSignal=null){
    const opts=body?{method:'POST',body:JSON.stringify(body)}:{};
    if(typeof onStream==='function')opts.onStream=onStream;
    if(extSignal)opts.signal=extSignal;
    else if(action==='chat'&&(body?.rawGenerate||body?.regenerate))opts.signal=AbortSignal.timeout(body.rawGenerate?310000:250000);
    const callRemote = async (canRetry) => {
      const token=state.token;
      if(!token)throw Error('请先登录 AC');
      const timeoutMs=(action==='chat'&&body?.rawGenerate===true)?360000:(action==='chat'?250000:action==='import'?90000:20000);
      const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),timeoutMs);
      const onExtAbort=()=>ctrl.abort();
      if(extSignal){if(extSignal.aborted)ctrl.abort();else extSignal.addEventListener('abort',onExtAbort,{once:true});}
      try{
        const res=await fetch('/studio/characters/'+action,{...opts,signal:ctrl.signal,credentials:'omit',redirect:'error',cache:'no-store',
          headers:{authorization:'Bearer '+token,'content-type':'application/json'}});
        const result=await res.json().catch(()=>null);
        if(token!==state.token)throw Object.assign(Error('请重新登录'),{status:401});
        if(res.ok&&result?.ok)return result;
        // A gateway registration can be briefly absent after reconnect. Never replay a write.
        if(canRetry&&['overview','detail','avatar'].includes(action)&&((res.status===403&&result?.error==='当前账号未连接到已授权的电脑')||res.status===503)){
          await new Promise(ok=>setTimeout(ok,900));
          if(token===state.token&&!document.hidden)return callRemote(false);
        }
        const hint={401:'请重新登录 AC',403:'请用同一账号登录电脑，并在创作台打开同账号访问',404:'请先更新电脑端角色功能，或重新打开角色列表',413:action==='import'?'图片太大，请选择较小的 PNG 原图':'请求内容过长，请精简后重试',503:'请确认电脑已联网且 AC 正在运行'};
        throw Object.assign(Error(hint[res.status]||result?.error||'电脑未响应，请检查电脑上的模型'),{status:res.status});
      }catch(e){
        if(extSignal?.aborted)throw Object.assign(Error('已停止生成'),{aborted:true});
        throw e.status?e:Error('与电脑的连接中断，请确认电脑在线后重新打开角色查看结果');
      }
      finally{clearTimeout(timer);if(extSignal)extSignal.removeEventListener('abort',onExtAbort);}
    };
    if(!remote()){
      const api=window.AgentChatCollabBridge?.privateLocalApi;
      if(!api)throw Error('本机引擎正在加载，请稍后重试');
      try{
        return await api('/api/collab/comfy/characters/'+action,opts);
      }catch(e){
        // 电脑浏览器未绑定本机桥接时，自动回退同账号转发通道，避免直接报错打不开
        if(!window.AgentChatDesktop && state.token && /请连接本机|Failed to fetch|NetworkError/i.test(String(e?.message||''))){
          return callRemote(retry);
        }
        throw e;
      }
    }
    return callRemote(retry);
  }
  let cloudOnlyGlobal=false;
  function redraw(){if(typeof renderConversations==='function'&&['recent','friends'].includes(state.view))renderConversations()}
  async function thumbnail(avatar){
    const img=new Image();
    img.src='data:image/png;base64,'+avatar;
    await img.decode();
    const c=document.createElement('canvas');c.width=c.height=96;
    const side=Math.min(img.width,img.height);
    c.getContext('2d').drawImage(img,(img.width-side)/2,(img.height-side)/2,side,side,0,0,96,96);
    return c.toDataURL();
  }
  const thumbRequests=new Map();
  // Keep a bounded per-session cache, only consulted after an authorized list response.
  const icons=new Map();
  // Short-lived, in-memory previews only. Recheck the account before displaying any live controls.
  const recentChats=new Map();
  function rememberChat(item){
    if(!remote()||!item?.compact||!state.token||!item.id||!Array.isArray(item.messages))return;
    recentChats.delete(item.id);
    if(recentChats.size>=5)recentChats.delete(recentChats.keys().next().value);
    const messages=item.messages.slice(-16);
    if(messages.reduce((n,m)=>n+(m.content?.length||0),0)>65536)return;
    recentChats.set(item.id,{owner:user(),token:state.token,at:Date.now(),
      data:{...item,more:item.more||item.messages.length>16,messages,detailsJob:undefined}});
  }
  let paintPending=false;
  function batchRedraw(){
    if(paintPending)return;
    paintPending=true;
    requestAnimationFrame(()=>{paintPending=false;redraw()});
  }
  function portrait(id,owner,item){
    const key=JSON.stringify([owner,id]);
    if(!item?.avatar&&icons.has(key))return Promise.resolve(icons.get(key));
    if(!thumbRequests.has(key)){
      const gen=contactOwner,session=sessionKey();
      const job=(item?.avatar?thumbnail(item.avatar):request('avatar',{id,small:true}).then(d=>thumbnail(d.avatar)))
        .then(data=>{
          if(gen===contactOwner&&user()===owner&&session===sessionKey()){
            if(icons.size>=48)icons.delete(icons.keys().next().value);
            icons.set(key,data);
          }
          return data;
        }).finally(()=>{if(thumbRequests.get(key)===job)thumbRequests.delete(key)});
      thumbRequests.set(key,job);
    }
    return thumbRequests.get(key);
  }
  function publish(list,owner,item){
    if(owner!==user())return;
    const seq=++revision;
    const prev=new Map((owner===contactOwner?rows:[]).map(b=>[b.id,b]));
    contactOwner=owner;contactSession=sessionKey();online=true;refreshAt=Date.now()+30000;
    rows=list.map(b=>({...b,thumb:prev.get(b.id)?.thumb,preview:prev.get(b.id)?.preview}));
    redraw();
    let cursor=0;
    const queue=rows.filter(b=>!b.thumb);
    async function fill(){
      while(cursor<queue.length && seq===revision && owner===user()){
        const b=queue[cursor++];
        try{
          b.thumb=await portrait(b.id,owner,item?.id===b.id?item:null);
          if(seq===revision&&owner===user())batchRedraw();
        }catch(e){if(e?.status===401||e?.status===403)cursor=queue.length}
      }
    }
    for(let i=0;i<Math.min(3,queue.length);i++)void fill();
  }
  function contacts(){
    const owner=user();
    if(owner!==contactOwner||contactSession!==sessionKey()){
      for(const [id,entry] of inFlightChats){
        if(entry.owner===owner&&entry.session===sessionKey())continue;
        entry.aborted=true;entry.stopMobileStream();entry.ctrl.abort();releaseTurn(id,entry);
      }
      contactSession=sessionKey();online=false;
      contactOwner=owner;revision++;rows=[];refreshAt=0;loading=null;icons.clear();thumbRequests.clear();recentChats.clear();
    }
    if(!owner||!['friends','recent'].includes(state.view))return [];
    if(!loading&&Date.now()>=refreshAt&&!document.hidden){
      const seq=revision;
      refreshAt=Date.now()+30000;
      const job=loading=request('overview').then((res)=>{
        const {bots}=res||{};
        cloudOnlyGlobal=Boolean(res?.cloudOnly);
        if(seq===revision&&Array.isArray(bots))publish(bots,owner);
      }).catch(e=>{
        if(seq!==revision||owner!==user())return;
        if([401,403].includes(e.status)){icons.clear();recentChats.clear();rows=[];revision++;current?.close()}
        else if(!rows.length){
          // 刷新页面时本机桥接（collab-studio）可能晚 200~800ms 就绪，不能锁死 30 秒导致角色卡全消失
          refreshAt=Date.now()+1200;
          setTimeout(()=>{if(seq===revision&&owner===user()&&!rows.length&&!document.hidden)redraw();},1400);
        }
        online=false;redraw();
      }).finally(()=>{if(loading===job)loading=null});
    }
    return rows.map(b=>({kind:'character',id:b.id,name:b.name,avatar:b.thumb||'',latestAt:b.updatedAt||1,online,sub:online?(b.preview||(cloudOnlyGlobal?'☁️ 云端角色 · 关电脑可玩':'酒馆角色 · 私聊')):'电脑暂时离线'}));
  }
  function installCardEntry(){
    const search=document.getElementById('conversation-search');
    if(!search||document.getElementById('ac-role-entry'))return;
    const b=document.createElement('button');
    b.id='ac-role-entry';b.type='button';b.dataset.openCharacters='';
    b.textContent='角色卡';b.title='导入角色卡、选择开场白或开始聊天';
    search.parentNode.classList.add('ac-with-roles');
    search.after(b);
  }
  installCardEntry();
  const stashedDialogs=new Map();
  function destroyAllStashed(){
    for(const entry of stashedDialogs.values()){try{entry.destroy();}catch{}}
    stashedDialogs.clear();
  }
  function reload(){refreshAt=0;redraw()}
  window.addEventListener('agent-chat-login',()=>{destroyAllStashed();recentChats.clear();reload()});
  window.addEventListener('online',reload);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)reload()});
  window.ACCharacterFriends={contacts,open:id=>open(null,id),close:()=>{if(current?.friend)current.close()}};
  queueMicrotask(()=>{if(user())contacts()});
  function open(file,friend){
    if(current?.friend&&current.friend!==friend)current.close();
    if(current?.dialog.open) {
      if(file)current.load(file);
      return;
    }
    const owner=user();
    if(!file&&friend&&stashedDialogs.has(friend)){
      const st=stashedDialogs.get(friend);
      if(st&&st.owner===owner&&st.session===sessionKey()&&st.dialog?.isConnected){
        stashedDialogs.delete(friend);
        st.restore();
        return;
      }
      try{st?.destroy();}catch{}
      stashedDialogs.delete(friend);
    }
    const latestKbCss='/local-kb.css?v=h7e596a58';
    const existingKbCss=document.querySelector('link[data-local-kb-css]');
    if(!existingKbCss){
      const css=document.createElement('link');
      css.rel='stylesheet';css.href=latestKbCss;css.dataset.localKbCss='true';
      document.head.append(css);
    }else if(existingKbCss.getAttribute('href')!==latestKbCss){
      existingKbCss.href=latestKbCss;
    }
    const dialog=document.createElement('dialog');
    dialog.id='ac-characters';
    dialog.className='lkb-root';
    dialog.setAttribute('aria-labelledby','ac-card-title');
    dialog.innerHTML=`
      <header class="ac-card-bar"><h2 id="ac-card-title">酒馆角色</h2><button type="button" class="lkb-btn" data-open-notepad hidden title="随身记事本：牢牢记住装备、盾牌、药剂、掉落物与金币，每轮强注入防遗忘">📒 记事本</button><button type="button" class="lkb-btn" data-open-saves hidden title="手动存档 / 读取进度 / 查看每 5 分钟自动存档">💾 存档</button><button type="button" class="lkb-btn" data-game-fs hidden title="进入全屏游戏模式，模型在后台无感刷新画面">🎮 全屏</button><button type="button" class="lkb-btn" data-settings aria-expanded="false" aria-controls="ac-role-controls" hidden>角色设置 ▾</button><button type="button" class="lkb-btn" data-close>关闭</button></header>
      <div class="ac-card-body">
        <section class="ac-card-library">
          <label class="ac-card-drop"><b>导入角色卡 · PNG / JSON</b><small>点击或拖入 V2 / V3 文件 · PNG 32 MB 内，JSON 24 MB 内</small>
            <input aria-label="选择角色卡" type="file" accept="image/png,.png,application/json,.json"></label>
          <div class="ac-chub-entry" data-chub-entry>
            <button type="button" class="lkb-btn primary" data-open-chub style="width:100%">🌐 社区搜卡（中文原卡 / 二次元）</button>
            <div class="ac-chub-url-row">
              <input class="lkb-input" data-chub-url placeholder="粘贴 Chub / Character Tavern 角色链接…" autocomplete="off">
              <button type="button" class="lkb-btn" data-import-chub-url>导入</button>
            </div>
            <div class="ac-chub-links">
              <a href="https://character-tavern.com/search/cards?query=%E7%9A%84" target="_blank" rel="noopener noreferrer" title="日系二次元 / 中文卡较多，支持站内直搜或贴链接导入">Character Tavern ↗</a>
              <a href="https://chub.ai/characters" target="_blank" rel="noopener noreferrer" title="全球最大角色卡库，支持站内直搜或贴链接导入">Chub.ai ↗</a>
              <a href="https://realm.risuai.net" target="_blank" rel="noopener noreferrer" title="受 Cloudflare 盾保护：请在浏览器下载 PNG 原图后直接拖入上方导入区">RisuRealm (手动拖入) ↗</a>
            </div>
          </div>
          <label><input type="checkbox" data-lore checked> 同时导入世界书，让角色记住背景设定</label>
          <label>本机角色<select class="lkb-input" data-bots aria-label="本机角色"></select></label>
          <small>请用原始 PNG 或 JSON。截图和转发压缩图通常没有角色设定。角色和对话只保存在本机。</small>
        </section>
        <section class="ac-card-chat" hidden>
          <header class="ac-card-bar"><img width="44" height="44" alt=""><div><strong></strong><div data-book></div></div>
            <button type="button" class="lkb-btn danger" data-delete>删除</button></header>
          <div id="ac-role-controls">
          <div class="ac-model-row ac-session-row">
            <label for="ac-role-session">会话</label>
            <select id="ac-role-session" class="lkb-input" data-sessions aria-label="切换历史会话"></select>
            <button type="button" class="lkb-btn primary" data-new-session title="开启独立新会话，可自由选择不同开场白，不覆盖老会话">＋ 新会话</button>
            <button type="button" class="lkb-btn danger" data-del-session title="删除当前会话" hidden>删</button>
          </div>
          <div class="ac-model-row">
            <label for="ac-role-model">模型</label>
            <select id="ac-role-model" class="lkb-input" data-model aria-label="切换角色使用的模型"></select>
            <button type="button" class="lkb-btn" data-model-refresh>刷新</button>
            <button type="button" class="lkb-btn" data-open-vault title="统一管理云端 API / 本机模型方案，一处配置全处复用">🗂 模型库</button>
            <button type="button" class="lkb-btn" data-open-memory title="查看/提炼本角色专属长期记忆（与小柚/桐子/椿花完全隔离）">🧠 记忆</button>
            <button type="button" class="lkb-btn" data-open-gallery title="管理角色图库并一键导入 ComfyUI 创作台成品图">🖼️ 图库</button>
            <button type="button" class="lkb-btn" data-open-doctor title="3 秒一键体检引擎、显卡、本地模型、CLI 与手机中继">🩺 体检</button>
          </div>
          <div class="ac-model-row">
            <label for="ac-role-preset">预设</label>
            <select id="ac-role-preset" class="lkb-input" data-preset aria-label="切换酒馆写作预设"><option value="">不使用酒馆预设</option></select>
            <button type="button" class="lkb-btn" data-open-presets title="导入社区酒馆 Preset JSON 与全局正则脚本">🎛 预设与正则</button>
          </div>
          <div class="ac-model-row" data-cloud-sync-row>
            <label>云端</label>
            <button type="button" class="lkb-btn" data-cloud-sync title="将当前角色卡、聊天记录、变量、存档、记忆与云端 API 配置同步到云端，关掉电脑手机也能玩">☁️ 同步到云端（关电脑可玩）</button>
            <button type="button" class="lkb-btn" data-cloud-pull title="把关电脑期间在手机聊出的最新进度拉回本机">⬇️ 拉回云端进度</button>
          </div>
          <div class="ac-model-row ac-username-row">
            <label for="ac-role-username">称呼</label>
            <input id="ac-role-username" class="lkb-input" data-user-name maxlength="40" placeholder="角色对你的称呼（默认：你，替换 {{user}}）" autocomplete="off">
            <button type="button" class="lkb-btn" data-save-username>保存称呼</button>
          </div>
          <label class="ac-zh-toggle" data-toggle-preview="forceZh"><input type="checkbox" data-force-zh> <span>强制角色用简体中文回复（英文卡也能直接中文聊）</span><span class="ac-preview-pill" data-preview-trigger="forceZh">效果对比</span></label>
          <label class="ac-zh-toggle" data-toggle-preview="storyGuide"><input type="checkbox" data-story-guide checked> <span>开启剧情引导（状态栏下方提示 3 个下一步剧情方向）</span><span class="ac-preview-pill" data-preview-trigger="storyGuide">效果对比</span></label>
          <label class="ac-zh-toggle" data-toggle-preview="frontendUi"><input type="checkbox" data-frontend-ui checked> <span>启用前端卡美化 / 交互面板（关闭后按纯文本显示）</span><span class="ac-preview-pill" data-preview-trigger="frontendUi">效果对比</span></label>
          <label class="ac-zh-toggle"><input type="checkbox" data-auto-save checked> <span>每 5 分钟自动存档（独立自动槽位，不覆盖手动存档）</span></label>
          <label class="ac-zh-toggle"><input type="checkbox" data-scroll-reply-top> <span>回复完自动定位到新正文顶部（适合长文 / 大型前端 RPG 卡）</span></label>
          <details data-config><summary>模型接口设置（OpenAI 兼容 / 本机 / 云端 API）</summary>
            <div class="ac-cfg-body">
              <p class="ac-cfg-remote-hint" data-cfg-remote-hint hidden></p>
              <div data-api-form>
                <label>API 地址（Base URL）<input class="lkb-input" data-cloud-endpoint placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:18088/v1"></label>
                <label>API Key（仅存本机，本机接口可留空）<input class="lkb-input" type="password" data-cloud-key autocomplete="off" placeholder="sk-...（本机接口可留空）"></label>
                <label>模型名<div class="ac-chub-url-row"><input class="lkb-input" data-cloud-model maxlength="160" placeholder="deepseek-chat / gpt-4o-mini / local"><button type="button" class="lkb-btn" data-probe-models title="自动请求该接口的 /models 拉取可用模型列表">🔄 拉取模型</button></div></label>
                <select class="lkb-input" data-probed-models hidden aria-label="选择已拉取的可用模型"></select>
                <button type="button" class="lkb-btn primary" data-save-cloud>保存并使用此接口</button>
              </div>
            </div>
          </details>
          <details data-card-profile><summary>角色设定原文</summary><p data-profile></p></details>
          <details data-card-info><summary>开场白与世界书</summary><div data-preview></div></details>
          <label data-opening hidden>选择开场白<select class="lkb-input" data-greeting></select></label>
          </div><button type="button" class="lkb-btn" data-earlier hidden>查看更早消息</button>
          <div data-messages role="log" aria-label="本机对话"></div>
          <form class="ac-card-bar"><input class="lkb-input" aria-label="消息" data-text required maxlength="64000" placeholder="发送给本机角色…" autocomplete="off">
            <button type="button" class="lkb-btn danger" data-stop-chat hidden>⏹ 停止</button>
            <button type="submit" class="lkb-btn primary" data-send-chat>发送</button></form>
        </section>
      </div><output role="status"></output>`;
    dialog.classList.toggle('card-private',!!friend);
    const pane=document.querySelector('#home main.conversation');
    (friend?pane:document.body).append(dialog);
    const q=selector=>dialog.querySelector(selector);
    const pick=q('[type=file]'), bots=q('[data-bots]'), model=q('[data-model]'), status=q('output');
    let bot, busy=false,queuedFile,choices=[],presetChoices=[],cloudOnlyMode=false,customChanged=false;
    const dialogSession=sessionKey();
    const alive=()=>dialog.open && owner && owner===user() && dialogSession===sessionKey();
    function check(){
      if(!alive()){if(dialog.open)dialog.close();throw new Error('本机账号已切换');}
    }
    async function call(action,body){
      check();
      if(action==='chat' && body.id===bot?.id && !body.abort){
        body={expectedSessionId:sessionOf(bot),...body};
        await flushVariables(body.id);
        check();
      }
      const result=await request(action,body);
      check();return result;
    }
    async function run(action){
      if(busy)return;
      busy=true;
      status.textContent=friend && bot?'正在同步最新消息…':'正在处理…';
      const inputs=dialog.querySelectorAll('button:not([data-close]),select,input');
      inputs.forEach(n=>n.disabled=true);
      try{status.textContent=await action()||'';}
      catch(e){
        const rawMsg = String(e?.message || '').trim();
        status.textContent = rawMsg || '请检查角色卡和模型设置后重试。';
        if(remote()&&[401,403].includes(e.status)){
          q('.ac-card-chat').hidden=true;bot=null;rows=[];recentChats.clear();revision++;redraw();
        }
      }
      finally {
        busy=false;inputs.forEach(n=>n.disabled=false);bots.disabled=!bots.options.length;
        if(queuedFile&&alive()){const f=queuedFile;queuedFile=null;load(f);}
      }
    }
    const lazy=new IntersectionObserver(entries=>{
      for(const entry of entries)if(entry.isIntersecting){
        lazy.unobserve(entry.target);entry.target.loadCardPhoto?.();
      }
    },{rootMargin:'100px'});
    function picture(photo,index){

      const img=document.createElement('img');
      img.alt=photo.name;img.loading='lazy';
      if(!photo.src){
        const target=bot;
        img.className='pending-photo';
        img.loadCardPhoto=async()=>{
          if(!img.isConnected||target!==bot)return;
          try{
            photo.job||=call('detail',{id:target.id,view:'image',image:index});
            const result=await photo.job;
            if(!img.isConnected||bot!==target)return;
            if(!/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(result.photo?.src))throw Error();
            photo.src=result.photo.src;img.src=photo.src;img.className='';
          }catch{photo.job=null;img.alt='配图未加载，点击重试'}
        };
        lazy.observe(img);
      }
      if(/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(photo.src))img.src=photo.src;
      img.onclick=()=>{
        if(!img.hasAttribute('src'))return img.loadCardPhoto?.();
        const view=document.createElement('dialog'),full=img.cloneNode(),back=document.createElement('button');
        view.className='card-lightbox';back.textContent='关闭';full.loading='eager';
        view.append(full,back);dialog.append(view);view.onclick=()=>view.close();view.onclose=()=>view.remove();view.showModal();
      };
      return img;
    }
    function illustration(ref,label){
      const key=ref.trim(),i=bot.gallery?.findIndex(p=>p.name===key)??-1;
      if(i>=0)return picture(bot.gallery[i],i+1);
      const btn=document.createElement('button');
      btn.type='button';btn.className='lkb-btn card-illustration';
      if(/^https:\/\//i.test(key)){
        let url;
        try{url=new URL(key)}catch{return document.createTextNode('配图链接无效')}
        if(url.username||url.password||!url.hostname.includes('.')||/^[\d.]+$|\.local$|\.localhost$/i.test(url.hostname))return document.createTextNode('配图地址不可用');
        btn.textContent='加载配图 · '+url.hostname;
        btn.title='点击后会连接外部图床';
        btn.onclick=()=>{
          const img=picture({name:label||'外部配图',src:url.href});
          img.referrerPolicy='no-referrer';img.crossOrigin='anonymous';
          img.onerror=()=>{btn.textContent='配图加载失败，点击重试';img.replaceWith(btn)};
          btn.replaceWith(img);img.src=url.href;
        };
      }else if(/^[^\\/<>\r\n]{1,180}\.(?:jpg|jpeg|png|webp|gif)$/i.test(key)){
        btn.textContent='补配图 · '+key;
        btn.onclick=()=>{
          const pick=document.createElement('input');pick.type='file';pick.accept='image/png,image/jpeg,image/gif,image/webp';
          const target=bot;
          pick.onchange=()=>{
            const f=pick.files[0];if(!f||target!==bot)return;
            if(f.name!==key&&!confirm('使用所选图片替代「'+key+'」吗？'))return;
            run(async()=>{
              if(f.size>4*1024*1024)throw Error('配图需小于 4 MB');
              const src=await new Promise((ok,no)=>{const reader=new FileReader();reader.onload=()=>ok(reader.result);reader.onerror=no;reader.readAsDataURL(f)});
              const saved=await call('import',{attach:true,id:target.id,name:key,src});
              target.gallery??=[];target.gallery[saved.image-1]={name:key,src};
              btn.replaceWith(picture(target.gallery[saved.image-1],saved.image));
              return '配图已保存，下次自动显示';
            });
          };
          pick.click();
        };
      }else return document.createTextNode('配图缺少可用地址');
      return btn;
    }
    function renderText(el,s){
      const pattern=/<img>\s*([^<>]{1,2048}?)\s*<\/img>|!\[([^\]\r\n]{0,160})\]\((https:\/\/[^\s)]{1,2048})\)|<img\s+[^>]{0,300}?\bsrc=["']([^"']{1,2048})["'][^>]{0,300}>/gi;
      let last=0,count=0;
      for(const m of s.matchAll(pattern)){
        if(++count>32)break;
        el.append(s.slice(last,m.index),illustration(m[1]||m[3]||m[4],m[2]));last=m.index+m[0].length;
      }
      el.append(s.slice(last));
    }
    const ZH_DIRECTIVE='【请全程使用自然流畅的简体中文回复和描写】\n';
    const GUIDE_DIRECTIVE='【回复末尾（状态栏后）请用 <options> 标签给出 3 条下一步剧情方向，以 1. 2. 3. 开头，每条不超过28字】\n';
    const zhTranslations=new Map();
    async function translateGoogleDirect(text){
      const paras=String(text||'').split(/\n{2,}/);
      const chunks=[];
      let cur='';
      for(const p of paras){
        if(cur&&(cur.length+p.length+2)>1400){chunks.push(cur);cur=p;}
        else cur=cur?(cur+'\n\n'+p):p;
      }
      if(cur)chunks.push(cur);
      const out=[];
      for(const c of chunks){
        const r=await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q='+encodeURIComponent(c));
        if(!r.ok)throw new Error('翻译服务暂不可用（HTTP '+r.status+'）');
        const j=await r.json();
        out.push(Array.isArray(j?.[0])?j[0].map(x=>x?.[0]||'').join(''):c);
      }
      return out.join('\n\n').trim();
    }
    async function translateToZh(rawText){
      const userLabel=String(bot?.userName||'').trim()||'你';
      const cleaned=String(rawText||'')
        .replace(/\{\{user\}\}/gi,()=>userLabel)
        .replace(/\{\{char\}\}/gi,()=>bot?.name||'角色');
      try{
        const res=await call('translate',{id:bot.id,text:cleaned});
        if(res?.translated)return {text:res.translated,engine:'model'};
      }catch(e){
        if(!/未知|404|not found/i.test(String(e?.message||'')))throw e;
      }
      const fallback=await translateGoogleDirect(cleaned);
      return {text:fallback,engine:'google'};
    }
    const STAT_LABELS={
      character:'角色',name:'角色',time:'时间',location:'地点',mood:'情绪',emotion:'情绪',
      stats:'数值',affection:'好感度',affection_to_user:'好感度',corruption:'堕落值',corruption_of_user:'堕落值',
      sanity:'理智值',libido:'性欲值',lust:'欲望值',arousal:'兴奋度',trust:'信任度',
      physical_state:'身体状态',clothing:'服装',outfit:'服装',appearance:'外貌',
      thoughts:'内心想法',thought:'内心想法',relationship:'关系',stage:'阶段',status:'状态',
    };
    function prettyStatKey(k){
      const raw=String(k||'').trim();
      const hit=STAT_LABELS[raw.toLowerCase()];
      return hit||raw.replace(/_/g,' ');
    }
    function renderStatusContent(box,inner){
      let parsed=null;
      const firstBrace=inner.indexOf('{'), lastBrace=inner.lastIndexOf('}');
      if(firstBrace>=0&&lastBrace>firstBrace){
        const slice=inner.slice(firstBrace,lastBrace+1);
        const tryParse=(txt)=>{try{return JSON.parse(txt);}catch{return null;}};
        parsed=tryParse(slice);
        if(!parsed){
          // 兼容本地模型输出的中文弯引号 “” 和尾逗号
          const fixed=slice
            .replace(/[\u201c\u201d]/g,'"')
            .replace(/[\u2018\u2019]/g,"'")
            .replace(/,\s*([}\]])/g,'$1');
          parsed=tryParse(fixed);
        }
      }
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){
        const pre=document.createElement('pre');
        pre.textContent=inner;
        box.append(pre);
        return;
      }
      const keys=Object.keys(parsed);
      const root=(keys.length===1&&parsed[keys[0]]&&typeof parsed[keys[0]]==='object'&&!Array.isArray(parsed[keys[0]]))
        ? parsed[keys[0]] : parsed;
      const wrap=document.createElement('div');
      wrap.className='ac-stat-kv';
      const appendEntries=(obj,container)=>{
        for(const [k,v] of Object.entries(obj||{})){
          if(v==null||v==='')continue;
          if(typeof v==='object'&&!Array.isArray(v)){
            const grp=document.createElement('div');
            grp.className='ac-stat-group';
            const hd=document.createElement('div');
            hd.className='ac-stat-group-hd';
            hd.textContent=prettyStatKey(k);
            grp.append(hd);
            appendEntries(v,grp);
            container.append(grp);
            continue;
          }
          const row=document.createElement('div');
          row.className='ac-stat-row';
          const lbl=document.createElement('span');
          lbl.className='ac-stat-k';
          lbl.textContent=prettyStatKey(k);
          const val=document.createElement('span');
          val.className='ac-stat-v';
          if(typeof v==='number'&&v>=0&&v<=100){
            val.innerHTML=`<span class="ac-stat-bar"><i style="width:${Math.round(v)}%"></i></span><b>${v}</b>`;
          }else{
            val.textContent=Array.isArray(v)?v.join('、'):String(v);
          }
          row.append(lbl,val);
          container.append(row);
        }
      };
      appendEntries(root,wrap);
      box.append(wrap);
    }
    const sandboxFrames=new Map();
    // MVU and the native RPG panel both send full snapshots. Drain only the newest
    // pending snapshot per conversation, and release the sync gate on every exit.
    const variableWrites=new Map();
    const sessionOf=b=>b?.activeSessionId||'s_main';
    async function flushVariables(id){
      while(variableWrites.has(id))await variableWrites.get(id).done;
    }
    function queueVariables(next,source){
      const id=bot.id,expectedSessionId=sessionOf(bot);
      const current=variableWrites.get(id);
      if(current&&current.sid!==expectedSessionId)return Promise.reject(Error('正在切换会话，请稍后重试'));
      syncCardVariables(next,source);
      if(current){
        current.next=next;
        return current.done;
      }
      const job={sid:expectedSessionId,next};
      variableWrites.set(id,job);
      job.done=(async()=>{
        try{
          await new Promise(resolve=>setTimeout(resolve,24));
          while(job.next){
            const setVariables=job.next;
            job.next=null;
            if(user()!==owner||sessionKey()!==dialogSession)throw Error('请重新登录');
            try{await request('chat',{id,expectedSessionId,setVariables});}
            catch(e){if(!job.next)throw e;}
          }
        }finally{
          if(variableWrites.get(id)===job)variableWrites.delete(id);
        }
      })();
      return job.done;
    }
    function syncCardVariables(next,source){
      if(!bot||!next||JSON.stringify(bot.variables)===JSON.stringify(next))return;
      bot.variables=next;
      for(const entry of sandboxFrames.values()){
        if(entry===source||entry.botId!==bot.id||entry.session!==sessionOf(bot)||!entry.iframe.isConnected)continue;
        entry.iframe.contentWindow?.postMessage({__acVars:1,data:next},'*');
      }
    }
    let sandboxSeq=0;
    let lastSandboxSendAt=0;
    let gameFs=null;
    let activeRawGenerates=0;
    const statusHtmlCache=new Map();
    function onSandboxMessage(ev){
      const data=ev?.data;
      if(!data||data.__acCard!==1||typeof data.token!=='string')return;
      const entry=sandboxFrames.get(data.token);
      if(!entry||entry.botId!==bot?.id||entry.session!==sessionOf(bot)||!entry.iframe?.isConnected||ev.source!==entry.iframe.contentWindow)return;
      if(data.type==='cacheStatusHtml'){
        const u=String(data.url||'');
        const h=String(data.html||'');
        if(/^https:\/\//i.test(u)&&h.trim()&&h.length<=2097152){
          if(statusHtmlCache.size>=8&&!statusHtmlCache.has(u)){
            const firstKey=statusHtmlCache.keys().next().value;
            if(firstKey)statusHtmlCache.delete(firstKey);
          }
          statusHtmlCache.set(u,h);
        }
        return;
      }
      if(data.type==='resize'){
        if(entry.fullscreen)return;
        const h=Number(data.height);
        if(Number.isFinite(h)&&h>0){
          // 非全屏模式下让卡片完整展开到真实高度（最高 18000px），彻底消除手机端 iframe 嵌套滚动抢手势的问题
          const nextH=Math.max(44,Math.min(18000,Math.ceil(h)))+'px';
          entry.lastInlineHeight=nextH;
          entry.iframe.style.height=nextH;
          if(entry.iframe.style.opacity==='0')entry.iframe.style.opacity='1';
        }
        return;
      }
      if(data.type==='setInput'){
        const val=String(data.text||'').slice(0,64000);
        if(gameFs?.hudForm?.isConnected&&gameFs.hudInput){
          gameFs.hudForm.hidden=false;
          if(gameFs.wrap)gameFs.wrap.classList.remove('no-bottom-dock');
          gameFs.hudInput.value=val;
          gameFs.hudInput.focus();
          status.textContent='已将前端卡选项填入输入框';
          return;
        }
        const inp=q('[data-text]');
        if(inp){
          inp.value=val;
          inp.focus();
          status.textContent='已将前端卡选项填入输入框';
        }
        return;
      }
      if(data.type==='send'){
        const val=String(data.text||'').trim();
        if(val.length>64000){
          status.textContent='这条开局消息超过 64000 字，请精简后再发送，未自动截断。';
          return;
        }
        const now=Date.now();
        if(!val||now-lastSandboxSendAt<800)return;
        lastSandboxSendAt=now;
        sendChatMessage(val);
        return;
      }
      if(data.type==='echo'){
        const val=String(data.text||'').trim().slice(0,200);
        if(val)status.textContent=val;
        return;
      }
      if(data.type==='swipe'){
        const swipeId=Number(data.swipeId);
        if(!bot||!Number.isInteger(swipeId)||swipeId<0||swipeId>256)return;
        run(async()=>{
          const res=await call('chat',{id:bot.id,swipe:swipeId});
          if(Array.isArray(res.messages))bot.messages=res.messages;
          if(res.greetingsCount!=null)bot.greetingsCount=res.greetingsCount;
          if(res.greetingIndex!=null)bot.greetingIndex=res.greetingIndex;
          rememberChat({...bot,messages:bot.messages});
          history(bot.messages);
          return `已切换到场景 ${swipeId+1}`;
        });
        return;
      }
      if(data.type==='setVars'){
        if(!bot||!data.data||typeof data.data!=='object'||Array.isArray(data.data))return;
        const id=bot.id;
        queueVariables(data.data,entry).catch(e=>{
          if(bot?.id===id&&sessionOf(bot)===entry.session)status.textContent=e?.message||'进度未保存，请检查连接后再试。';
        });
        return;
      }
      if(data.type==='cardStorage'){
        if(!bot?.id)return;
        writeCardStorage(bot.id,data.op,data.key,data.value);
        return;
      }
      if(data.type==='rpgPanel'){
        if(!bot)return;
        openRpgStatusDialog(Number(data.tab)||0);
        return;
      }
      if(data.type==='generateRaw'){
        const reqId=String(data.reqId||'');
        if(!bot?.id||!reqId)return;
        const targetWin=entry.iframe.contentWindow;
        activeRawGenerates++;
        status.textContent='✨ 前端卡正在调用模型生成内容…';
        flushVariables(entry.botId).then(()=>{
          check();
          if(entry.botId!==bot?.id||entry.session!==sessionOf(bot)||!entry.iframe.isConnected)throw Error('已切换会话');
          return request('chat',{id:entry.botId,expectedSessionId:entry.session,rawGenerate:true,messages:Array.isArray(data.messages)?data.messages:[]});
        })
          .then(res=>{
            status.textContent='前端卡模型生成完成';
            try{targetWin?.postMessage({__acCardResp:1,reqId,ok:true,text:String(res?.text||'')},'*');}catch{}
          })
          .catch(err=>{
            const msg=String(err?.message||'模型生成失败');
            status.textContent=msg;
            try{targetWin?.postMessage({__acCardResp:1,reqId,ok:false,error:msg},'*');}catch{}
          })
          .finally(()=>{
            activeRawGenerates=Math.max(0,activeRawGenerates-1);
          });
      }
    }
    function readCardStorage(botId){
      if(!botId)return {};
      try{
        const raw=localStorage.getItem('ac_card_store_'+botId);
        const parsed=raw?JSON.parse(raw):null;
        return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{};
      }catch{return {};}
    }
    function writeCardStorage(botId,op,key,value){
      if(!botId)return;
      try{
        const storeKey='ac_card_store_'+botId;
        if(op==='clear'){localStorage.removeItem(storeKey);return;}
        const cur=readCardStorage(botId);
        const k=String(key||'').slice(0,200);
        if(!k)return;
        if(op==='remove'){delete cur[k];}
        else if(op==='set'){cur[k]=String(value??'').slice(0,512000);}
        const serialized=JSON.stringify(cur);
        if(serialized.length<=1024*1024)localStorage.setItem(storeKey,serialized);
      }catch{}
    }
    function openRpgStatusDialog(initialTab=0){
      if(!bot)return;
      const existing=document.getElementById('ac-rpg-status-dialog');
      if(existing)existing.remove();
      const esc=(s)=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      const dlg=document.createElement('dialog');
      dlg.id='ac-rpg-status-dialog';
      dlg.style.cssText='width:min(760px,calc(100vw - 20px));max-height:min(86vh,760px);padding:0;border:1px solid rgba(148,163,184,.28);border-radius:16px;background:var(--bg-panel,#161923);color:var(--text-primary,#f1f5f9);box-shadow:0 24px 64px rgba(0,0,0,.55);overflow:hidden;';
      let curTab=Math.max(0,Math.min(4,Number(initialTab)||0));
      const tabs=[
        {id:0,label:'👤 人物详情'},
        {id:1,label:'✨ 特质与状态'},
        {id:2,label:'👕 装备与背包'},
        {id:3,label:'🌳 技能树'},
        {id:4,label:'📜 任务与羁绊'},
      ];
      const tierCfg={
        '基础':{unlock:1,max:15,sp:10},
        '转职':{unlock:10,max:15,sp:20},
        '进阶':{unlock:20,max:10,sp:30},
        '必杀':{unlock:30,max:7,sp:50},
        '奥义':{unlock:40,max:5,sp:80},
        '觉醒一':{unlock:50,max:3,sp:0},
        '觉醒二':{unlock:85,max:2,sp:0},
        '觉醒三':{unlock:100,max:1,sp:0},
      };
      const persistVars=(nextVars,msg)=>{
        const pending=queueVariables(nextVars,null);
        pending.then(()=>{if(msg)status.textContent=msg;})
          .catch(()=>{status.textContent='保存状态变更失败，请重试';});
      };
      const render=()=>{
        const vars=(bot.variables&&typeof bot.variables==='object')?bot.variables:{};
        const hero=(vars['人物']&&typeof vars['人物']==='object')?vars['人物']:{};
        const world=(vars['世界信息']&&typeof vars['世界信息']==='object')?vars['世界信息']:{};
        const attrs=(hero['属性']&&typeof hero['属性']==='object')?hero['属性']:{};
        const combat=(hero['战斗属性']&&typeof hero['战斗属性']==='object')?hero['战斗属性']:{};
        const lv=Math.max(1,Math.floor(Number(hero['等级'])||1));
        const sp=Number(hero['SP'])||0;
        const hp=Number(hero['当前生命值'])||0;
        const hpMax=Number(hero['生命值上限'])||1;
        const exp=Number(hero['本级经验'])||0;
        const expNeed=Number(hero['升级阈值'])||Math.floor(100*Math.pow(lv,1.5));
        const ac=Number(hero['AC'])||10;
        const loc=typeof world['位置']==='object'
          ? [world['位置']['大陆'],world['位置']['区域'],world['位置']['场所']].filter(Boolean).join(' · ')
          : String(world['位置']||'');
        const timeStr=[world['年历'],world['时间']].filter(Boolean).join(' ');
        let bodyHtml='';
        if(curTab===0){
          const attrKeys=['力量','敏捷','体质','智力','感知','魅力'];
          const attrCards=attrKeys.map(k=>{
            const v=Number(attrs[k])||10;
            const mod=Math.floor((v-10)/2);
            return `<div style="padding:10px;border-radius:10px;background:rgba(148,163,184,.08);border:1px solid rgba(148,163,184,.15);text-align:center;"><div style="font-size:12px;color:#94a3b8;">${esc(k)}</div><div style="font-size:20px;font-weight:700;margin-top:2px;">${v}</div><div style="font-size:11px;color:${mod>=0?'#34d399':'#f87171'};">${mod>=0?'+':''}${mod}</div></div>`;
          }).join('');
          bodyHtml=`
            <div style="display:grid;gap:12px;">
              <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding:12px 14px;border-radius:12px;background:rgba(99,102,241,.10);border:1px solid rgba(99,102,241,.25);">
                <div><b style="font-size:16px;">${esc(hero['名称']||bot.name)}</b> <span style="font-size:12px;color:#a5b4fc;margin-left:6px;">Lv.${lv} ${esc(hero['职业']||'')} · ${esc(hero['种族']||'')}</span></div>
                <div style="font-size:12px;color:#94a3b8;">${esc(timeStr)}${loc?' · '+esc(loc):''}</div>
              </div>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;">
                <div style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,.10);border:1px solid rgba(239,68,68,.22);"><div style="font-size:11px;color:#fca5a5;">生命值 HP</div><b style="font-size:17px;">${hp} / ${hpMax}</b></div>
                <div style="padding:10px 12px;border-radius:10px;background:rgba(245,158,11,.10);border:1px solid rgba(245,158,11,.22);"><div style="font-size:11px;color:#fcd34d;">可用技能点 SP</div><b style="font-size:17px;">${sp}</b></div>
                <div style="padding:10px 12px;border-radius:10px;background:rgba(59,130,246,.10);border:1px solid rgba(59,130,246,.22);"><div style="font-size:11px;color:#93c5fd;">护甲等级 AC</div><b style="font-size:17px;">${ac}</b></div>
                <div style="padding:10px 12px;border-radius:10px;background:rgba(16,185,129,.10);border:1px solid rgba(16,185,129,.22);"><div style="font-size:11px;color:#6ee7b7;">经验 EXP</div><b style="font-size:17px;">${exp} / ${expNeed}</b></div>
              </div>
              <div style="font-size:12px;font-weight:700;color:#94a3b8;margin-top:2px;">六维基础属性</div>
              <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;">${attrCards}</div>
              <div style="font-size:12px;color:#94a3b8;padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.06);">
                暴击率：<b>${Number(combat['暴击率'])||0}%</b> · 暴击伤害：<b>${Number(combat['暴击伤害'])||1.5}x</b> · 物理减伤：<b>${Number(combat['物理减伤'])||0}%</b> · 魔法减伤：<b>${Number(combat['魔法减伤'])||0}%</b> · RP：<b>${Number(hero['RP'])||0}</b>
              </div>
            </div>`;
        }else if(curTab===1){
          const traits=Object.entries(hero['特质']||{});
          const statuses=Object.entries(hero['状态效果']||{});
          const disasters=Object.entries(hero['灾厄']||{});
          const renderList=(items,empty,color)=>items.length?items.map(([k,v])=>{
            const tags=Array.isArray(v?.['标签'])?v['标签'].join(' · '):(v?.['类型']||'');
            const dur=v?.['持续时间']?`（${v['持续时间']}）`:'';
            const desc=v?.['描述']||v?.['特殊影响']||(typeof v==='string'?v:'');
            return `<div style="padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.08);border-left:3px solid ${color};"><div style="font-weight:700;font-size:13px;">${esc(k)} <span style="font-weight:400;font-size:11px;color:#94a3b8;">${esc(tags)}${esc(dur)}</span></div>${desc?`<div style="font-size:12px;color:#cbd5e1;margin-top:4px;line-height:1.5;">${esc(desc)}</div>`:''}</div>`;
          }).join(''):`<div style="font-size:12px;color:#64748b;">${empty}</div>`;
          bodyHtml=`<div style="display:grid;gap:12px;">
            <div style="font-size:12px;font-weight:700;color:#94a3b8;">核心特质（${traits.length}）</div>${renderList(traits,'暂无特质','#818cf8')}
            <div style="font-size:12px;font-weight:700;color:#94a3b8;margin-top:4px;">状态效果（${statuses.length}）</div>${renderList(statuses,'暂无状态效果','#34d399')}
            ${disasters.length?`<div style="font-size:12px;font-weight:700;color:#f87171;margin-top:4px;">灾厄（${disasters.length}）</div>${renderList(disasters,'','#f87171')}`:''}
          </div>`;
        }else if(curTab===2){
          const equips=Object.entries(hero['装备列表']||{});
          const bag=(hero['背包']&&typeof hero['背包']==='object')?hero['背包']:{};
          const coins=Number(bag['通用币']??vars['背包']?.['金钱'])||0;
          const items=Object.entries(bag['道具']||{});
          const equipHtml=equips.length?equips.map(([k,v])=>`
            <div style="padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.08);border:1px solid rgba(148,163,184,.16);">
              <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
                <b style="font-size:13px;">${esc(v?.['名称']||k)}</b>
                <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(99,102,241,.2);color:#c7d2fe;">${esc(v?.['品质']||'普通')} · ${esc(v?.['部位']||v?.['类型']||'装备')}${v?.['装备箱']?'（箱中）':'（已穿戴）'}</span>
              </div>
              ${v?.['效果']?`<div style="font-size:12px;color:#fcd34d;margin-top:4px;">效果：${esc(v['效果'])}</div>`:''}
              ${v?.['描述']?`<div style="font-size:12px;color:#94a3b8;margin-top:3px;line-height:1.45;">${esc(v['描述'])}</div>`:''}
            </div>`).join(''):'<div style="font-size:12px;color:#64748b;">暂无已登记装备</div>';
          const itemHtml=items.length?items.map(([k,v])=>`
            <div style="padding:8px 11px;border-radius:9px;background:rgba(148,163,184,.06);border:1px solid rgba(148,163,184,.12);display:flex;justify-content:space-between;gap:8px;align-items:flex-start;">
              <div><b style="font-size:13px;">${esc(k)}</b> <span style="font-size:11px;color:#94a3b8;">×${Number(v?.['数量'])||1} · ${esc(v?.['类型']||'物品')}</span>${v?.['效果']?`<div style="font-size:11px;color:#cbd5e1;margin-top:2px;">${esc(v['效果'])}</div>`:''}</div>
              <span style="font-size:11px;color:#94a3b8;flex:none;">${esc(v?.['品质']||'普通')}</span>
            </div>`).join(''):'<div style="font-size:12px;color:#64748b;">背包暂无物品</div>';
          bodyHtml=`<div style="display:grid;gap:12px;">
            <div style="padding:10px 12px;border-radius:10px;background:rgba(245,158,11,.10);border:1px solid rgba(245,158,11,.25);font-size:13px;">💰 当前持有货币：<b>${coins}</b></div>
            <div style="font-size:12px;font-weight:700;color:#94a3b8;">已装备 / 装备箱（${equips.length}）</div>${equipHtml}
            <div style="font-size:12px;font-weight:700;color:#94a3b8;margin-top:4px;">背包道具与战利品（${items.length}）</div>${itemHtml}
          </div>`;
        }else if(curTab===3){
          const skillMap=(hero['技能树']&&typeof hero['技能树']==='object'&&hero['技能树']['技能列表'])?hero['技能树']['技能列表']:{};
          const activeSlots=(hero['主动技能槽']&&typeof hero['主动技能槽']==='object')?hero['主动技能槽']:{};
          const entries=Object.entries(skillMap);
          const cards=entries.length?entries.map(([name,sk])=>{
            const tier=String(sk?.['阶位']||'基础');
            const cfg=tierCfg[tier]||{unlock:1,max:15,sp:10};
            const unlockLv=Math.min(Number(sk?.['习得等级'])||cfg.unlock,cfg.unlock);
            const curLv=Number(sk?.['当前等级']??activeSlots[name]?.['技能等级']??(lv>=unlockLv&&tier==='基础'?1:0))||0;
            const unlocked=lv>=unlockLv;
            const spCost=cfg.sp;
            const canUp=unlocked&&curLv<cfg.max&&sp>=spCost;
            const fxObj=(sk?.['特殊效果']&&typeof sk['特殊效果']==='object')?sk['特殊效果']:{};
            const curFx=fxObj[String(Math.max(1,curLv))]||'';
            const nextFx=curLv<cfg.max?(fxObj[String(curLv+1)]||''):'';
            return `<div style="padding:11px 13px;border-radius:11px;background:rgba(148,163,184,.08);border:1px solid ${unlocked?'rgba(99,102,241,.28)':'rgba(148,163,184,.12)'};opacity:${unlocked?1:0.65};">
              <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap;">
                <div><b style="font-size:14px;">${esc(name)}</b> <span style="font-size:11px;padding:2px 7px;border-radius:999px;background:rgba(99,102,241,.18);color:#c7d2fe;">${esc(tier)} · ${esc(sk?.['类型']||'技能')}</span> <span style="font-size:12px;color:#fcd34d;margin-left:4px;">Lv.${curLv}/${cfg.max}</span></div>
                <div>${canUp
                  ? `<button type="button" data-rpg-upgrade="${esc(name)}" data-rpg-cost="${spCost}" data-rpg-next="${curLv+1}" style="padding:5px 11px;border-radius:8px;border:0;background:#6366f1;color:#fff;font-size:12px;font-weight:600;cursor:pointer;">⬆️ 升级${spCost?` (-${spCost} SP)`:''}</button>`
                  : `<span style="font-size:11px;color:#94a3b8;">${!unlocked?`Lv.${unlockLv} 解锁`:(curLv>=cfg.max?'已满级':`需 ${spCost} SP`)}</span>`}</div>
              </div>
              ${sk?.['描述']?`<div style="font-size:12px;color:#cbd5e1;margin-top:5px;">${esc(sk['描述'])}</div>`:''}
              ${curFx?`<div style="font-size:11.5px;color:#6ee7b7;margin-top:4px;">当前效果：${esc(curFx)}</div>`:''}
              ${nextFx&&curLv>0?`<div style="font-size:11.5px;color:#93c5fd;margin-top:2px;">下一级 (Lv.${curLv+1})：${esc(nextFx)}</div>`:''}
            </div>`;
          }).join(''):'<div style="font-size:12px;color:#64748b;">当前角色卡暂无技能树数据</div>';
          bodyHtml=`<div style="display:grid;gap:10px;">
            <div style="padding:10px 12px;border-radius:10px;background:rgba(245,158,11,.10);border:1px solid rgba(245,158,11,.25);font-size:13px;display:flex;justify-content:space-between;align-items:center;">
              <span>⭐ 当前可用技能点：<b>${sp} SP</b>（角色等级 Lv.${lv}）</span>
              <span style="font-size:11px;color:#fcd34d;">点击「升级」将立即扣除 SP 并同步到状态栏</span>
            </div>
            ${cards}
          </div>`;
        }else{
          const quests=Object.entries(vars['任务列表']||{});
          const bonds=Object.entries(vars['羁绊列表']||{});
          const qHtml=quests.length?quests.map(([k,v])=>`
            <div style="padding:10px 12px;border-radius:10px;background:rgba(148,163,184,.08);border:1px solid rgba(148,163,184,.16);">
              <b style="font-size:13px;">${esc(v?.['标题']||k)}</b> ${v?.['委托方']?`<span style="font-size:11px;color:#94a3b8;">· 委托方：${esc(v['委托方'])}</span>`:''}
              ${v?.['简介']?`<div style="font-size:12px;color:#cbd5e1;margin-top:4px;">${esc(v['简介'])}</div>`:''}
              ${v?.['目标']?`<div style="font-size:12px;color:#93c5fd;margin-top:3px;">目标：${esc(v['目标'])}</div>`:''}
              ${v?.['奖励']?`<div style="font-size:12px;color:#fcd34d;margin-top:2px;">奖励：${esc(v['奖励'])}</div>`:''}
            </div>`).join(''):'<div style="font-size:12px;color:#64748b;">当前暂无进行中的任务</div>';
          const bHtml=bonds.length?bonds.map(([k,v])=>`
            <div style="padding:9px 12px;border-radius:10px;background:rgba(148,163,184,.06);border:1px solid rgba(148,163,184,.12);">
              <b style="font-size:13px;">${esc(v?.['名称']||k)}</b> <span style="font-size:11px;color:#f9a8d4;">好感度：${Number(v?.['好感度'])||0}</span> <span style="font-size:11px;color:#94a3b8;">· Lv.${Number(v?.['等级'])||1} ${esc(v?.['种族']||'')}</span>
            </div>`).join(''):'<div style="font-size:12px;color:#64748b;">暂无同伴/羁绊记录</div>';
          bodyHtml=`<div style="display:grid;gap:12px;">
            <div style="font-size:12px;font-weight:700;color:#94a3b8;">进行中的任务（${quests.length}）</div>${qHtml}
            <div style="font-size:12px;font-weight:700;color:#94a3b8;margin-top:4px;">同伴与羁绊（${bonds.length}）</div>${bHtml}
          </div>`;
        }
        dlg.innerHTML=`
          <div style="display:flex;flex-direction:column;max-height:min(86vh,760px);">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-bottom:1px solid rgba(148,163,184,.16);">
              <b style="font-size:15px;">🎮 ${esc(bot.name)} · 角色面板</b>
              <button type="button" data-rpg-close style="padding:5px 12px;border-radius:8px;border:1px solid rgba(148,163,184,.28);background:transparent;color:inherit;cursor:pointer;font-size:12px;">关闭</button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;padding:10px 16px;border-bottom:1px solid rgba(148,163,184,.12);">
              ${tabs.map(t=>`<button type="button" data-rpg-tab="${t.id}" style="padding:6px 11px;border-radius:999px;font-size:12px;cursor:pointer;border:1px solid ${curTab===t.id?'#6366f1':'rgba(148,163,184,.22)'};background:${curTab===t.id?'rgba(99,102,241,.22)':'transparent'};color:${curTab===t.id?'#e0e7ff':'#94a3b8'};font-weight:${curTab===t.id?700:500};">${t.label}</button>`).join('')}
            </div>
            <div style="padding:14px 16px;overflow-y:auto;flex:1;">${bodyHtml}</div>
          </div>`;
        dlg.querySelector('[data-rpg-close]').onclick=()=>dlg.close();
        dlg.querySelectorAll('[data-rpg-tab]').forEach(b=>{
          b.onclick=()=>{curTab=Number(b.dataset.rpgTab)||0;render();};
        });
        dlg.querySelectorAll('[data-rpg-upgrade]').forEach(b=>{
          b.onclick=()=>{
            const skName=b.dataset.rpgUpgrade;
            const cost=Number(b.dataset.rpgCost)||0;
            const nextLv=Number(b.dataset.rpgNext)||1;
            const nextVars=JSON.parse(JSON.stringify(bot.variables||{}));
            const h=nextVars['人物'];
            if(!h||((Number(h['SP'])||0)<cost))return;
            h['SP']=(Number(h['SP'])||0)-cost;
            if(h['技能树']?.['技能列表']?.[skName]){
              h['技能树']['技能列表'][skName]['当前等级']=nextLv;
              const fx=h['技能树']['技能列表'][skName]['特殊效果']?.[String(nextLv)];
              if(h['主动技能槽']?.[skName]){
                h['主动技能槽'][skName]['技能等级']=nextLv;
                if(fx)h['主动技能槽'][skName]['特殊效果']={[String(nextLv)]:fx};
              }
            }
            persistVars(nextVars,`✅ 「${skName}」已升至 Lv.${nextLv}（剩余 ${h['SP']} SP）`);
            render();
          };
        });
      };
      dlg.onclose=()=>dlg.remove();
      document.body.appendChild(dlg);
      render();
      dlg.showModal();
    }
    window.addEventListener('message',onSandboxMessage);
    function escapeCardRegex(s){
      return String(s||'').replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    }
    function compileDisplayRegex(rawPattern,subMode,userName,charName){
      let src=String(rawPattern||'').trim();
      if(!src||src.length>4000)return null;
      if(subMode===1||subMode===2){
        const u=subMode===2?escapeCardRegex(userName):userName;
        const c=subMode===2?escapeCardRegex(charName):charName;
        src=src.replace(/\{\{user\}\}/gi,()=>u).replace(/\{\{char\}\}/gi,()=>c);
      }
      let body=src,flags='g';
      const slashM=/^\/([\s\S]+)\/([a-z]*)$/i.exec(src);
      if(slashM){
        body=slashM[1];
        flags=[...new Set(slashM[2].replace(/[^gimsuy]/g,'').split(''))].join('')||'';
      }
      if(!body||body.length>4000)return null;
      try{return new RegExp(body,flags);}catch{return null;}
    }
    function applyCardDisplayRegex(text,scripts,opts){
      let out=String(text??'');
      if(!out||!Array.isArray(scripts)||!scripts.length)return out;
      if(out.length>200000)out=out.slice(0,200000);
      const placement=opts?.role==='user'?1:2;
      const depth=Number.isFinite(opts?.depth)?Math.max(0,Math.floor(opts.depth)):0;
      const userName=String(opts?.userName||'').trim()||'你';
      const charName=String(opts?.charName||'').trim();
      for(const script of scripts.slice(0,64)){
        if(!script||script.disabled||script.promptOnly)continue;
        if(Array.isArray(script.placement)&&script.placement.length&&!script.placement.includes(placement))continue;
        if(script.minDepth!=null&&depth<script.minDepth)continue;
        if(script.maxDepth!=null&&depth>script.maxDepth)continue;
        const re=compileDisplayRegex(script.findRegex,script.substituteRegex,userName,charName);
        if(!re)continue;
        const trims=Array.isArray(script.trimStrings)?script.trimStrings:[];
        const tpl=String(script.replaceString??'');
        // One imported template can be 512k. Bound cumulative expansion before
        // allocating the result, including repeated matches and captures.
        const limit=1024*1024;
        let hits=0,size=out.length;
        try{
          const next=out.replace(re,(...args)=>{
            if(++hits>500)return args[0];
            let matched=String(args[0]??'');
            for(const t of trims){if(t)matched=matched.split(t).join('');}
            const groups=args.slice(1,-2);
            const rendered=tpl
              .replace(/\{\{match\}\}/gi,()=>matched)
              .replace(/\{\{user\}\}/gi,()=>userName)
              .replace(/\{\{char\}\}/gi,()=>charName)
              .replace(/\$(?:\$|(\d{1,2}))/g,(tok,idx)=>{
                if(tok==='$$')return '$';
                const n=Number(idx)-1;
                return n>=0&&n<groups.length?String(groups[n]??''):'';
              });
            size+=rendered.length-matched.length;
            if(size>limit)throw new RangeError('card display budget');
            return rendered;
          });
          if(next.length<=limit)out=next;
        }catch{}
      }
      return out;
    }
    const RICH_HTML_TAG_RE=/<!doctype\s+html|<html\b|<style\b|<script\b|<(?:div|section|article|table|svg|header|main|form|nav|details|canvas|aside)\b[^>]*>/i;
    const RICH_HTML_END_RE=/<\/(?:html|style|script|div|section|article|table|svg|header|main|form|nav|details|canvas|aside)>/gi;
    function splitFrontendHtmlSegments(text){
      const raw=String(text||'');
      if(!raw)return [{type:'text',content:''}];
      // JavaScript can contain literal Markdown fences. Only a standalone
      // closing line ends a fenced HTML document.
      const fenceRe=/```(?:html|htm|text|txt)?[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gim;
      const chunks=[];
      let last=0;
      for(const m of raw.matchAll(fenceRe)){
        const body=String(m[1]||'').trim();
        if(!RICH_HTML_TAG_RE.test(body))continue;
        if(m.index>last)chunks.push({type:'text',content:raw.slice(last,m.index)});
        chunks.push({type:'html',content:body});
        last=m.index+m[0].length;
      }
      if(last<raw.length)chunks.push({type:'text',content:raw.slice(last)});
      const out=[];
      for(const seg of chunks){
        if(seg.type==='html'){out.push(seg);continue;}
        const t=seg.content;
        const startM=RICH_HTML_TAG_RE.exec(t);
        if(!startM){out.push(seg);continue;}
        let lastEnd=-1;
        RICH_HTML_END_RE.lastIndex=startM.index;
        let em;
        while((em=RICH_HTML_END_RE.exec(t))!==null){lastEnd=em.index+em[0].length;}
        if(lastEnd<=startM.index){out.push(seg);continue;}
        const before=t.slice(0,startM.index).trim();
        const htmlPart=t.slice(startM.index,lastEnd).trim();
        const after=t.slice(lastEnd).trim();
        if(before)out.push({type:'text',content:before});
        // 跳过卡片末尾用于透传槽位的 0px 空壳 div（如 <div data-bbi-relay="" style="...height:0..."></div>），避免渲染成一整块空黑框
        const isEmptyZeroDiv=/^<div\b[^>]*style=["'][^"']*height\s*:\s*0(?:px)?\b[^"']*["'][^>]*>(?:\s*<div\b[^>]*>\s*<\/div>)*\s*<\/div>$/i.test(htmlPart);
        if(htmlPart&&!isEmptyZeroDiv)out.push({type:'html',content:htmlPart});
        if(after)out.push({type:'text',content:after});
      }
      return out.length?out:[{type:'text',content:raw}];
    }
    // Some Tavern pages explicitly read parent.TavernHelper / top.Mvu / parent.document for
    // APIs or input. Map these adapter lookups to the opaque frame's own shimmed APIs without weakening sandbox.
    function bindCardAdapters(html){
      const apis='SillyTavern|ST|TavernHelper|Mvu|toastr|triggerSlash|getVariables|replaceVariables|insertOrAssignVariables|updateVariablesWith|getChatMessages|setChatMessages|setChatMessage|getCurrentMessageId|getLastMessageId|generateRaw|generate|eventOn|eventOnce|eventEmit|eventRemoveListener|waitGlobalInitialized|substitudeMacros|substituteParams|getvar|setvar|innerWidth|innerHeight|addEventListener|removeEventListener|document|localStorage|sessionStorage|rpg_status_bar_openTab|rpg_status_bar_setState|rpg_status_bar_setTheme|rpg_status_bar_setAppearance';
      const reDot=new RegExp('(?:window\\.(?:parent|top)|(?<![.\\w$])(?:parent|top))\\s*\\??\\.\\s*('+apis+')\\b','g');
      const reBracket=new RegExp('(?:window\\.(?:parent|top)|(?<![.\\w$])(?:parent|top))\\s*\\[\\s*([\'"])('+apis+')\\1\\s*\\]','g');
      const reIn=new RegExp('([\'"])('+apis+')\\1\\s+in\\s+(?:window\\.)?(?:parent|top)\\b','g');
      return String(html||'')
        .replace(reDot,'window.$1')
        .replace(reBracket,'window[$1$2$1]')
        .replace(reIn,'$1$2$1 in window')
        .replace(/\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:window\.)?(?:parent|top)(?:\s*\|\|\s*window)?\s*;/g,(m,kw,name)=>{
          if(new RegExp('\\b'+name+'\\s*\\.\\s*postMessage\\b').test(html))return m;
          return `${kw} ${name} = window;`;
        })
        .replace(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:window\.)?(?:parent|top)(?!\s*\.\s*postMessage\b)(?=\s*[;,\)\}\r\n]|$)/g,(m,name)=>{
          if(new RegExp('\\b'+name+'\\s*\\.\\s*postMessage\\b').test(html))return m;
          return `${name} = window`;
        })
        .replace(/(?:window\.(?:parent|top)|(?<![.\w$])(?:parent|top))\s*\?\?\s*window\b/g,'window')
        .replace(/(?:window\.(?:parent|top)|(?<![.\w$])(?:parent|top))\s*\|\|\s*window\b/g,'window');
    }
    function buildSandboxSrcdoc(htmlFragment,token,ctx){
      htmlFragment=bindCardAdapters(htmlFragment);
      const isLight=document.documentElement.dataset.theme==='light'||document.body.classList.contains('light');
      const safeJson=(v)=>JSON.stringify(v).replace(/<\//g,'<\\/');
      const snap=safeJson({
        token,
        messageId:Number.isInteger(ctx?.messageId)?ctx.messageId:0,
        lastMessageId:Number.isInteger(ctx?.lastMessageId)?ctx.lastMessageId:0,
        userName:String(ctx?.userName||'你'),
        charName:String(ctx?.charName||'角色'),
        messageText:String(ctx?.rawText||'').slice(0,128000),
        swipes:Array.isArray(ctx?.swipes)?ctx.swipes.slice(0,64).map(x=>String(x||'').slice(0,128000)):[String(ctx?.rawText||'').slice(0,128000)],
        swipeId:Number.isInteger(ctx?.swipeId)?ctx.swipeId:0,
        variables:(ctx?.variables&&typeof ctx.variables==='object'&&!Array.isArray(ctx.variables))?ctx.variables:{},
        cardStorage:(ctx?.cardStorage&&typeof ctx.cardStorage==='object'&&!Array.isArray(ctx.cardStorage))?ctx.cardStorage:{},
      });
      const cdnHosts='https://cdn.jsdelivr.net https://fastly.jsdelivr.net https://gcore.jsdelivr.net https://testingcf.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com';
      const csp=`default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' ${cdnHosts}; style-src 'unsafe-inline' https:; img-src data: https: blob:; font-src data: https:; media-src data: https: blob:; connect-src ${cdnHosts}; form-action 'none';`;
      const baseCss=isLight
        ? ':root{color-scheme:light;--ac-bg:transparent;--ac-surface:rgba(255,255,255,0.88);--ac-text:#202430;--ac-muted:#5a6275;--ac-border:rgba(32,36,48,0.14);--ac-accent:#6c5ce7;}'
        : ':root{color-scheme:dark;--ac-bg:transparent;--ac-surface:rgba(28,30,38,0.86);--ac-text:#ececf2;--ac-muted:#a4aab8;--ac-border:rgba(255,255,255,0.14);--ac-accent:#9c82f5;}';
      const shim=`<script>(function(){
const C=${snap};
const post=(type,extra)=>{try{window.parent.postMessage(Object.assign({__acCard:1,token:C.token,type},extra||{}),'*');}catch{}};
// Opaque-origin sandbox throws SecurityError on window.localStorage/sessionStorage; polyfill in-memory Storage synced per-card to host (100% isolated from host keys).
(function ensureMemStorage(){
  const makeMem=(persist)=>{
    const store=new Map();
    if(persist&&C.cardStorage&&typeof C.cardStorage==='object'){
      for(const [k,v] of Object.entries(C.cardStorage))store.set(String(k),String(v));
    }
    return {
      get length(){return store.size;},
      key:(i)=>Array.from(store.keys())[i]??null,
      getItem:(k)=>store.has(String(k))?store.get(String(k)):null,
      setItem:(k,v)=>{const ks=String(k),vs=String(v);store.set(ks,vs);if(persist)post('cardStorage',{op:'set',key:ks,value:vs});},
      removeItem:(k)=>{const ks=String(k);store.delete(ks);if(persist)post('cardStorage',{op:'remove',key:ks});},
      clear:()=>{store.clear();if(persist)post('cardStorage',{op:'clear'});},
    };
  };
  for(const name of ['localStorage','sessionStorage']){
    try{void window[name];}
    catch{try{Object.defineProperty(window,name,{value:makeMem(name==='localStorage'),configurable:true,writable:true});}catch{}}
  }
})();
const pendingRaw=new Map();
let rawSeq=0;
function onRawResponse(ev){
  if(ev.source!==window.parent)return;
  const d=ev&&ev.data;
  if(d?.__acVars===1&&d.data&&typeof d.data==='object'){
    statData=clone(d.data);
    window.eventEmit?.('mvu_variable_update_ended',{stat_data:clone(statData)});
    return;
  }
  if(!d||d.__acCardResp!==1||!pendingRaw.has(d.reqId))return;
  const p=pendingRaw.get(d.reqId);
  pendingRaw.delete(d.reqId);
  clearTimeout(p.timer);
  if(d.ok)p.resolve(String(d.text||''));
  else p.reject(new Error(String(d.error||'generateRaw 调用失败')));
}
window.addEventListener('message',onRawResponse);
function normalizeRawMessages(opts){
  if(typeof opts==='string')return [{role:'user',content:opts}];
  const o=opts&&typeof opts==='object'?opts:{};
  const msgs=[];
  if(typeof o.system_prompt==='string'&&o.system_prompt.trim())msgs.push({role:'system',content:o.system_prompt.trim()});
  if(Array.isArray(o.ordered_prompts)&&o.ordered_prompts.length){
    const skip=new Set(['chat_history','world_info_before','world_info_after','persona_description','char_description','char_personality','scenario','dialogue_examples']);
    for(const item of o.ordered_prompts){
      if(typeof item==='string'){
        if(item.trim()&&!skip.has(item.trim()))msgs.push({role:'user',content:item.trim()});
      }else if(item&&typeof item==='object'&&typeof item.content==='string'&&item.content.trim()){
        const r=['system','user','assistant'].includes(item.role)?item.role:'user';
        msgs.push({role:r,content:item.content.trim()});
      }
    }
  }
  if(Array.isArray(o.injects)){
    for(const inj of o.injects){
      if(inj&&typeof inj.content==='string'&&inj.content.trim()){
        const r=['system','user','assistant'].includes(inj.role)?inj.role:'system';
        msgs.push({role:r,content:inj.content.trim()});
      }
    }
  }
  if(typeof o.user_input==='string'&&o.user_input.trim())msgs.push({role:'user',content:o.user_input.trim()});
  if(!msgs.length&&typeof o.prompt==='string'&&o.prompt.trim())msgs.push({role:'user',content:o.prompt.trim()});
  return msgs;
}
window.generateRaw=function(opts){
  const messages=normalizeRawMessages(opts);
  if(!messages.length)return Promise.reject(new Error('generateRaw 缺少提示词'));
  const reqId='raw_'+(++rawSeq)+'_'+Math.random().toString(36).slice(2,8);
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{
      if(pendingRaw.has(reqId)){pendingRaw.delete(reqId);reject(new Error('generateRaw 响应超时'));}
    },320000);
    pendingRaw.set(reqId,{resolve,reject,timer});
    post('generateRaw',{reqId,messages});
  });
};
window.generate=window.generateRaw;
const clone=(v)=>{try{return JSON.parse(JSON.stringify(v??{}));}catch{return {};}};
let statData=clone(C.variables);
const evMap={};
function deepMerge(dst,src){
  if(!src||typeof src!=='object'||Array.isArray(src))return dst;
  for(const k of Object.keys(src)){
    if(k==='__proto__'||k==='constructor'||k==='prototype')continue;
    const sv=src[k];
    if(sv&&typeof sv==='object'&&!Array.isArray(sv)&&dst[k]&&typeof dst[k]==='object'&&!Array.isArray(dst[k])){
      deepMerge(dst[k],sv);
    }else{dst[k]=clone(sv);}
  }
  return dst;
}
function getPath(obj,p,def){
  const parts=String(p||'').split('.').filter(Boolean);
  let cur=obj;
  for(const k of parts){if(cur==null||typeof cur!=='object')return def;cur=cur[k];}
  return cur===undefined?def:cur;
}
function setPath(obj,p,val){
  const parts=String(p||'').split('.').filter(Boolean);
  if(!parts.length)return obj;
  let cur=obj;
  for(let i=0;i<parts.length-1;i++){
    const k=parts[i];
    if(k==='__proto__'||k==='constructor'||k==='prototype')return obj;
    if(!cur[k]||typeof cur[k]!=='object')cur[k]={};
    cur=cur[k];
  }
  const last=parts[parts.length-1];
  if(last!=='__proto__'&&last!=='constructor'&&last!=='prototype')cur[last]=val;
  return obj;
}
function parseSlash(raw){
  const parts=String(raw||'').split(/\\s*\\|\\s*/).map(s=>s.trim()).filter(Boolean);
  let pendingInput='';
  for(const p of parts){
    let m;
    if((m=/^\\/(?:send|sendas)(?:\\s+name=\\S+)?\\s+([\\s\\S]+)$/i.exec(p))){
      post('send',{text:m[1].trim()});pendingInput='';
    }else if((m=/^\\/setinput\\s+([\\s\\S]+)$/i.exec(p))){
      pendingInput=m[1].trim();
      post('setInput',{text:pendingInput});
    }else if(/^\\/(?:trigger|gen|generate)\\b/i.test(p)){
      if(pendingInput){post('send',{text:pendingInput});pendingInput='';}
    }else if((m=/^\\/echo(?:\\s+\\S+=\\S+)*\\s+([\\s\\S]+)$/i.exec(p))){
      post('echo',{text:m[1].trim()});
    }else if((m=/^\\/(?:setswipe|swipes-go)\\s+(\\d+)/i.exec(p))){
      post('swipe',{swipeId:Number(m[1])});
    }
  }
}
window.triggerSlash=async function(cmd){parseSlash(cmd);return '';};
window.getCurrentMessageId=()=>C.messageId;
window.getLastMessageId=()=>C.lastMessageId;
window.substitudeMacros=(s)=>String(s||'').replace(/\\{\\{user\\}\\}/gi,()=>C.userName).replace(/\\{\\{char\\}\\}/gi,()=>C.charName);
window.getChatMessages=function(range,opts){
  const item={message_id:C.messageId,name:C.charName,is_user:false,message:C.messageText,swipe_id:C.swipeId,data:{stat_data:clone(statData)}};
  if(opts&&opts.include_swipe)item.swipes=C.swipes.slice();
  return [item];
};
window.setChatMessage=async function(content,id,opts){
  if(opts&&Number.isInteger(Number(opts.swipe_id))){
    post('swipe',{swipeId:Number(opts.swipe_id)});
  }else if(typeof content==='string'&&content.trim()){
    const idx=C.swipes.indexOf(content);
    if(idx>=0)post('swipe',{swipeId:idx});
  }
  return true;
};
window.setChatMessages=async function(arr,opts){
  if(Array.isArray(arr)&&arr[0]){
    const m=arr[0];
    if(m.data&&m.data.stat_data){statData=clone(m.data.stat_data);post('setVars',{data:statData});}
    if(Number.isInteger(Number(m.swipe_id)))post('swipe',{swipeId:Number(m.swipe_id)});
  }
  return true;
};
const characterVarKey='__ac_tavern_character_vars';
function characterVars(){
  try{
    const v=JSON.parse(window.localStorage.getItem(characterVarKey)||'{}');
    if(v&&typeof v==='object'&&!Array.isArray(v))return v;
  }catch{}
  return {};
}
window.getVariables=opts=>opts?.type==='character'?characterVars():{stat_data:clone(statData)};
window.replaceVariables=(v,opts)=>{
  const value=v&&typeof v==='object'&&!Array.isArray(v)?v:{};
  if(opts?.type==='character'){
    const raw=JSON.stringify(value);
    if(raw.length>512000)throw Error('角色预设过大，请先清理不用的预设。');
    window.localStorage.setItem(characterVarKey,raw);
    return clone(value);
  }
  statData=clone(value.stat_data&&typeof value.stat_data==='object'?value.stat_data:value);
  post('setVars',{data:statData});
  return {stat_data:clone(statData)};
};
window.insertOrAssignVariables=(v,opts)=>{
  if(opts?.type==='character')return window.replaceVariables(deepMerge(characterVars(),v),opts);
  const patch=v&&typeof v==='object'?(v.stat_data&&typeof v.stat_data==='object'?v.stat_data:v):{};
  deepMerge(statData,patch);
  post('setVars',{data:statData});
  return {stat_data:clone(statData)};
};
window.updateVariablesWith=(updater,opts)=>{
  const data=window.getVariables(opts);
  const commit=value=>window.replaceVariables(value??data,opts);
  const result=updater(data);
  return result&&typeof result.then==='function'?result.then(commit):commit(result);
};
window.Mvu={
  getMvuData:()=>({stat_data:clone(statData),initialized_lorebooks:{}}),
  replaceMvuData:async(data)=>{
    const next=data&&typeof data==='object'?(data.stat_data&&typeof data.stat_data==='object'?data.stat_data:data):{};
    statData=clone(next);
    post('setVars',{data:statData});
    return {stat_data:clone(statData)};
  },
  getRecordFromMvuData:(d,p,def)=>getPath(d?.stat_data||d||statData,p,def),
  setRecordInMvuData:(d,p,v)=>{setPath(d?.stat_data||d||statData,p,v);return d;},
  events:{VARIABLE_UPDATE_ENDED:'mvu_variable_update_ended'},
};
window.waitGlobalInitialized=async function(name){
  if(name&&window[name])return window[name];
  return window.Mvu;
};
window.eventOn=(k,fn)=>{if(typeof fn==='function')(evMap[k]=evMap[k]||[]).push(fn);};
window.eventOnce=(k,fn)=>{if(typeof fn==='function'){const w=(...a)=>{evMap[k]=(evMap[k]||[]).filter(x=>x!==w);fn(...a);};(evMap[k]=evMap[k]||[]).push(w);}};
window.eventEmit=(k,...a)=>{(evMap[k]||[]).forEach(fn=>{try{fn(...a);}catch{}});};
window.eventRemoveListener=(k,fn)=>{evMap[k]=(evMap[k]||[]).filter(x=>x!==fn);};
window.toastr={
  success:(s)=>post('echo',{text:String(s||'')}),
  info:(s)=>post('echo',{text:String(s||'')}),
  warning:(s)=>post('echo',{text:String(s||'')}),
  error:(s)=>post('echo',{text:String(s||'')}),
};
if(typeof window._==='undefined'){
  window._={
    get:getPath,set:setPath,cloneDeep:clone,merge:deepMerge,
    has:(o,p)=>getPath(o,p)!==undefined,
    isEmpty:(v)=>v==null||(Array.isArray(v)||typeof v==='string'?v.length===0:(typeof v==='object'?Object.keys(v).length===0:false)),
    isObject:(v)=>v!=null&&typeof v==='object',
    isArray:Array.isArray,
    clamp:(n,lo,hi)=>Math.min(hi,Math.max(lo,Number(n)||0)),
  };
}
window.substituteParams=window.substitudeMacros;
window.getvar=(p,d)=>getPath(statData,String(p||'').replace(/^stat_data\./,''),d);
window.setvar=(p,v)=>{setPath(statData,String(p||'').replace(/^stat_data\./,''),v);post('setVars',{data:statData});};
window.TavernHelper={
  triggerSlash:window.triggerSlash,
  generateRaw:window.generateRaw,
  generate:window.generateRaw,
  getCurrentMessageId:window.getCurrentMessageId,
  getLastMessageId:window.getLastMessageId,
  getChatMessages:window.getChatMessages,
  setChatMessage:window.setChatMessage,
  setChatMessages:window.setChatMessages,
  substitudeMacros:window.substitudeMacros,
  substituteParams:window.substitudeMacros,
  getVariables:window.getVariables,
  updateVariablesWith:window.updateVariablesWith,
  replaceVariables:window.replaceVariables,
  insertOrAssignVariables:window.insertOrAssignVariables,
  eventOn:window.eventOn,
  eventOnce:window.eventOnce,
  eventEmit:window.eventEmit,
  eventRemoveListener:window.eventRemoveListener,
};
const stEventSource={on:window.eventOn,once:window.eventOnce,off:window.eventRemoveListener,removeListener:window.eventRemoveListener,emit:window.eventEmit};
window.ST=window.SillyTavern={
  triggerSlash:window.triggerSlash,
  getContext:()=>({
    name1:C.userName,
    name2:C.charName,
    characterId:0,
    characters:[{name:C.charName}],
    chat:[{mes:C.messageText,swipes:C.swipes.slice(),swipe_id:C.swipeId,variables:[{stat_data:clone(statData)}]}],
    chatMetadata:{variables:clone(statData)},
    eventSource:stEventSource,
    event_types:{MESSAGE_RECEIVED:'message_received',MESSAGE_SENT:'message_sent',CHAT_CHANGED:'chat_changed',GENERATION_ENDED:'generation_ended'},
    substituteParams:window.substitudeMacros,
    extensionSettings:{
      EjsTemplate:{enabled:true},
      'st-chatu8':{enabled:true,startTag:'image###',endTag:'###'},
      variables:{global:clone(statData)},
    },
  }),
};
window.rpg_status_bar_setTheme=()=>{};
window.rpg_status_bar_setAppearance=()=>{};
window.rpg_status_bar_setState=()=>{};
window.rpg_status_bar_openTab=(tabIndex)=>{
  post('rpgPanel',{tab:Number(tabIndex)||0});
  return true;
};
let __acLastRpgTap=0,__acTapPt=null;
const __acTriggerRpgTab=(ev)=>{
  const btn=ev.target&&ev.target.closest?ev.target.closest('.nav-btn[data-tab]'):null;
  if(!btn)return;
  const tab=Number(btn.dataset.tab);
  if(Number.isInteger(tab)&&tab>=0&&tab<=4){
    const now=Date.now();
    if(now-__acLastRpgTap<350)return;
    __acLastRpgTap=now;
    ev.stopImmediatePropagation();
    ev.preventDefault();
    post('rpgPanel',{tab});
  }
};
document.addEventListener('touchstart',(ev)=>{
  const t=ev.touches&&ev.touches[0];
  __acTapPt=t?{x:t.clientX,y:t.clientY}:null;
},true);
document.addEventListener('touchend',(ev)=>{
  const t=ev.changedTouches&&ev.changedTouches[0];
  if(__acTapPt&&t&&Math.hypot(t.clientX-__acTapPt.x,t.clientY-__acTapPt.y)>16)return;
  __acTriggerRpgTab(ev);
},true);
document.addEventListener('click',__acTriggerRpgTab,true);
function attachHeightObserver(){
  let lastH=0,raf=0,growStreak=0;
  function measureContentHeight(){
    const body=document.body;
    if(!body)return 0;
    const root=document.getElementById('ac-sandbox-root');
    if(root){
      const r=root.getBoundingClientRect();
      return Math.ceil(Math.max(root.scrollHeight,r.height));
    }
    const bodyTop=body.getBoundingClientRect().top;
    const vh=window.innerHeight||0;
    let maxBottom=0;
    const scan=(parent,depth)=>{
      for(const el of parent.children){
        const st=getComputedStyle(el);
        if(st.display==='none'||st.visibility==='hidden'||st.position==='fixed')continue;
        const rect=el.getBoundingClientRect();
        if(rect.height<=0)continue;
        const mb=parseFloat(st.marginBottom)||0;
        // 如果某个壳容器被 100vh/100% 撑到和 iframe 视口一样高，就往里量真实子内容，绝不被自身视口高度带跑
        if(depth<2&&vh>0&&Math.abs(rect.height-vh)<=12&&el.children.length){
          scan(el,depth+1);
        }else{
          maxBottom=Math.max(maxBottom,rect.bottom-bodyTop+mb);
        }
      }
    };
    scan(body,0);
    if(maxBottom<=0){
      const appEl=document.getElementById('app');
      maxBottom=appEl?Math.max(appEl.scrollHeight,appEl.getBoundingClientRect().height):body.scrollHeight;
    }
    return Math.ceil(maxBottom);
  }
  function reportHeight(){
    raf=0;
    try{
      const rawH=measureContentHeight();
      if(rawH<=0)return;
      const targetH=rawH+4;
      if(Math.abs(targetH-lastH)<3)return;
      // 防御 100vh 卡片自激循环：若高度仅按小步长连续单调上涨超过 8 次，立刻熔断
      if(lastH>0&&targetH>lastH&&(targetH-lastH)<=32){
        if(++growStreak>8)return;
      }else{
        growStreak=0;
      }
      lastH=targetH;
      post('resize',{height:targetH});
    }catch{}
  }
  function scheduleReport(){if(!raf)raf=requestAnimationFrame(reportHeight);}
  if(typeof ResizeObserver!=='undefined'){
    const ro=new ResizeObserver(scheduleReport);
    const bind=()=>{
      const target=document.getElementById('ac-sandbox-root')||document.getElementById('app')||document.body;
      if(target)ro.observe(target);
      scheduleReport();
    };
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',bind,{once:true});
    else bind();
  }
  window.addEventListener('load',()=>{scheduleReport();setTimeout(reportHeight,200);setTimeout(reportHeight,800);});
  setTimeout(reportHeight,100);
  setTimeout(reportHeight,450);
  setTimeout(reportHeight,1400);
}
// document.open clears listeners even on window. Reconnect after a card
// replaces its loader with a full application, without exposing the host DOM.
function attachCardBridge(){
  window.addEventListener('message',onRawResponse);
  if(!document.body)return;
  if(!document.getElementById('send_textarea')&&!document.getElementById('send_but')){
    const dock=document.createElement('div');
    dock.hidden=true;
    const input=document.createElement('textarea'),btn=document.createElement('button');
    input.id='send_textarea';
    btn.type='button';
    btn.id='send_but';
    btn.onclick=()=>{if(input.value.trim())post('send',{text:input.value});};
    dock.append(input,btn);
    document.body.append(dock);
  }
}
window.__acAttachHeightObserver=()=>{attachCardBridge();window.addEventListener('error',(e)=>{
  const t=e?.target;
  if(t&&t.tagName==='IMG'){
    const src=String(t.getAttribute('src')||'').trim();
    if(!src||!/^(?:https?:|data:|blob:)/i.test(src)){
      t.style.display='none';
      t.alt='';
    }
  }
},true);
attachHeightObserver();};
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',attachCardBridge,{once:true});
else attachCardBridge();
const origOpen=document.open.bind(document);
document.open=function(...args){
  const result=origOpen(...args);
  if(result===document){
    window.addEventListener('message',onRawResponse);
    document.addEventListener('DOMContentLoaded',attachCardBridge,{once:true});
  }
  return result;
};
// Preserve height observer when a card uses document.open() + document.write(fullHtml) + document.close()
const origWrite=document.write.bind(document);
document.write=function(...args){
  const joined=(${bindCardAdapters.toString()})(args.join(''));
  if(/<\\/body>/i.test(joined)){
    return origWrite(joined.replace(/<\\/body>/i,'<script>try{window.__acAttachHeightObserver&&window.__acAttachHeightObserver();}catch{}<\\/script></body>'));
  }
  return origWrite(joined);
};
window.addEventListener('error',(e)=>{
  const t=e?.target;
  if(t&&t.tagName==='IMG'){
    const src=String(t.getAttribute('src')||'').trim();
    if(!src||!/^(?:https?:|data:|blob:)/i.test(src)){
      t.style.display='none';
      t.alt='';
    }
  }
},true);
attachHeightObserver();
})();</script>`;
      // Recognize only a literal jQuery body loader, inside the existing sandbox.
      const loader=/^\s*(?:<body>\s*)?<script>\s*\$\s*\(\s*(['"])body\1\s*\)\.load\(\s*(['"])(https:\/\/[^'"\s<>]+)\2\s*\)\s*;?\s*<\/script>\s*(?:<\/body>)?\s*$/i;
      const statusUrl=loader.exec(htmlFragment)?.[3];
      if(statusUrl){
        let url;
        try{url=new URL(statusUrl);}catch{}
        if(!url||!cdnHosts.split(' ').includes(url.origin))return '<p>该状态栏资源地址不受支持。</p>';
        const cachedPage=statusHtmlCache.get(url.href);
        if(cachedPage){
          htmlFragment=bindCardAdapters(cachedPage);
        }else{
          const mirrors=[url.href];
          if(/\.jsdelivr\.net$/i.test(url.hostname)){
            for(const host of ['fastly.jsdelivr.net','gcore.jsdelivr.net','testingcf.jsdelivr.net','cdn.jsdelivr.net']){
              const alt=`https://${host}${url.pathname}${url.search}`;
              if(!mirrors.includes(alt))mirrors.push(alt);
            }
          }
          htmlFragment=`<p role="status" style="margin:10px 12px;font-size:12.5px;opacity:.85;display:flex;align-items:center;gap:8px;flex-wrap:wrap">正在载入状态栏…</p><script>
        (async function loadStatus(){
          const urls=${safeJson(mirrors)};
          const status=document.querySelector('[role=status]');
          let lastErr=null;
          for(let i=0;i<urls.length;i++){
            if(status&&i>0)status.textContent='主线路超时，正在切换备用线路 ('+(i+1)+'/'+urls.length+')…';
            const control=new AbortController(),timer=setTimeout(()=>control.abort(),12000);
            try{
              const response=await fetch(urls[i],{signal:control.signal,credentials:'omit',redirect:'follow'});
              if(!response.ok)throw Error('HTTP '+response.status);
              const page=await response.text();
              if(!page.trim()||page.length>2097152)throw Error('empty');
              try{window.parent.postMessage({__acCard:1,token:${safeJson(token)},type:'cacheStatusHtml',url:${safeJson(url.href)},html:page},'*');}catch{}
              document.open();document.write(page);document.close();
              return;
            }catch(err){
              lastErr=err;
            }finally{clearTimeout(timer);}
          }
          if(status){
            status.textContent='状态栏加载失败（已自动尝试 '+urls.length+' 条线路），请检查网络。';
            const retry=document.createElement('button');
            retry.textContent='重试';
            retry.style.cssText='padding:3px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.1);color:inherit;cursor:pointer';
            retry.onclick=()=>{status.textContent='正在重新载入状态栏…';loadStatus();};
            status.append(retry);
          }
        })();
        </script>`;
        }
      }
      const hasFullDoc=/<!doctype\s+html|<html\b/i.test(htmlFragment);
      const injectHead=`<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${baseCss}html,body{margin:0;padding:0;height:auto!important;min-height:0!important;background:transparent;color:var(--ac-text);font:13.5px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;overflow-x:hidden;word-break:break-word}*{box-sizing:border-box}img,svg,video,canvas{max-width:100%;height:auto}table{max-width:100%;border-collapse:collapse}button{cursor:pointer}</style>${shim}`;
      if(hasFullDoc){
        if(/<head[^>]*>/i.test(htmlFragment))return htmlFragment.replace(/<head[^>]*>/i,m=>m+injectHead);
        return htmlFragment.replace(/<html[^>]*>/i,m=>m+'<head>'+injectHead+'</head>');
      }
      return `<!DOCTYPE html><html><head>${injectHead}</head><body><div id="ac-sandbox-root">${htmlFragment}</div></body></html>`;
    }
    function createFrontendSandbox(htmlFragment,ctx,opts={}){
      const isFs=Boolean(opts.fullscreen);
      const isAuxPanel=htmlFragment.length<3000 && /(?:System\s*Update|UpdateVariable|<details\b[^>]*>[\s\S]{0,160}Update)/i.test(htmlFragment);
      const wrap=document.createElement('div');
      wrap.className=isFs?'ac-card-sandbox-wrap is-fullscreen':'ac-card-sandbox-wrap';
      wrap.dataset.sandboxKind=isAuxPanel?'aux':'stage';
      wrap.dataset.sandboxLabel=isAuxPanel
        ? '系统更新'
        : (/readingContent|reading-content|正文美化/i.test(htmlFragment)
          ? '正文界面'
          : (/HIT POINTS|状态栏|status-panel|statusBar|属性|技能/i.test(htmlFragment)
            ? '状态面板'
            : (/选择你的角色|build\.html|创世回廊/i.test(htmlFragment)?'开局向导':'交互画面')));
      const token='acsb_'+(++sandboxSeq)+'_'+Math.random().toString(36).slice(2,10);
      const iframe=document.createElement('iframe');
      iframe.className='ac-card-sandbox';
      // 严禁添加 allow-same-origin：确保卡片脚本运行在独立 opaque origin，无法触碰宿主 Cookie/Token/localStorage/DOM
      iframe.setAttribute('sandbox','allow-scripts');
      iframe.setAttribute('referrerpolicy','no-referrer');
      if(!isFs){
        iframe.setAttribute('scrolling','no');
        // 新建非全屏 iframe 先透明等待首次真实高度回传（最多 380ms 兜底显形），消除初始 360px 跳闪
        iframe.style.opacity='0';
        iframe.style.transition='opacity .14s ease';
        setTimeout(()=>{if(iframe.isConnected&&iframe.style.opacity==='0')iframe.style.opacity='1';},380);
      }
      iframe.setAttribute('title',isFs?'角色卡全屏游戏画面':'角色卡交互面板');
      iframe.srcdoc=buildSandboxSrcdoc(htmlFragment,token,{...ctx,cardStorage:readCardStorage(bot?.id)});
      sandboxFrames.set(token,{iframe,fullscreen:isFs,botId:bot?.id,session:sessionOf(bot)});
      if(!isFs && !isAuxPanel){
        const fsBtn=document.createElement('button');
        fsBtn.type='button';
        fsBtn.className='ac-sandbox-fs-btn';
        fsBtn.textContent='⛶ 全屏';
        fsBtn.title='进入全屏游戏模式（保留当前进度，退出不重来）';
        fsBtn.onclick=(e)=>{e.stopPropagation();enterGameFullscreen(wrap);};
        wrap.append(fsBtn);
      }
      wrap.append(iframe);
      wrap.dataset.sandboxToken=token;
      return wrap;
    }
    function listFullscreenStages(){
      const log=q('[data-messages]');
      if(!log)return [];
      return Array.from(log.querySelectorAll('.ac-card-sandbox-wrap[data-sandbox-kind="stage"]')).filter(w=>w.isConnected);
    }
    function labelFullscreenStage(wrap,idx,total){
      const title=(wrap?.dataset?.sandboxLabel||'').trim();
      if(title)return `${idx+1}/${total} · ${title}`;
      return `画面 ${idx+1}/${total}`;
    }
    function syncGameFullscreenPager(){
      if(!gameFs?.hudPager)return;
      const stages=listFullscreenStages();
      const total=stages.length;
      if(total<=1){gameFs.hudPager.hidden=true;return;}
      gameFs.hudPager.hidden=false;
      let curIdx=stages.indexOf(gameFs.wrap);
      if(curIdx<0)curIdx=total-1;
      gameFs.hudPrev.disabled=curIdx<=0;
      gameFs.hudNext.disabled=curIdx>=total-1;
      gameFs.hudSelect.replaceChildren(...stages.map((w,i)=>new Option(labelFullscreenStage(w,i,total),String(i))));
      gameFs.hudSelect.value=String(curIdx);
    }
    function stepGameFullscreen(delta){
      if(!gameFs)return;
      const stages=listFullscreenStages();
      if(stages.length<=1)return;
      const curIdx=Math.max(0,stages.indexOf(gameFs.wrap));
      const nextIdx=Math.max(0,Math.min(stages.length-1,curIdx+delta));
      if(stages[nextIdx]){bindFullscreenWrap(stages[nextIdx]);syncGameFullscreenPager();}
    }
    function pickFullscreenWrap({latestOnly=false}={}){
      const log=q('[data-messages]');
      if(!log)return null;
      const assistants=log.querySelectorAll('[data-role="assistant"]');
      const lastMsg=assistants.length?assistants[assistants.length-1]:null;
      const lastStages=lastMsg?Array.from(lastMsg.querySelectorAll('.ac-card-sandbox-wrap[data-sandbox-kind="stage"]')):[];
      // 同一轮有「正文界面 + 状态面板」多个画面时，优先停在第一张（正文界面），读完点顶部 › 切状态面板
      if(lastStages.length)return lastStages[0];
      if(latestOnly)return null;
      const allStages=Array.from(log.querySelectorAll('.ac-card-sandbox-wrap[data-sandbox-kind="stage"]'));
      return allStages.length?allStages[allStages.length-1]:null;
    }
    let cancelReplyTopPin=null;
    function scrollToLatestReplyTop(){
      if(!bot?.scrollReplyTop)return;
      if(gameFs){
        const firstStage=pickFullscreenWrap({latestOnly:true});
        if(firstStage){bindFullscreenWrap(firstStage);syncGameFullscreenPager();}
        return;
      }
      if(cancelReplyTopPin){cancelReplyTopPin();cancelReplyTopPin=null;}
      const log=q('[data-messages]');
      if(!log)return;
      let stopped=false;
      const timers=[];
      const stop=()=>{
        if(stopped)return;
        stopped=true;
        timers.forEach(t=>clearTimeout(t));
        log.removeEventListener('wheel',stop);
        log.removeEventListener('touchstart',stop);
        log.removeEventListener('pointerdown',stop);
        if(cancelReplyTopPin===stop)cancelReplyTopPin=null;
      };
      cancelReplyTopPin=stop;
      log.addEventListener('wheel',stop,{passive:true,once:true});
      log.addEventListener('touchstart',stop,{passive:true,once:true});
      log.addEventListener('pointerdown',stop,{passive:true,once:true});
      const align=(smooth)=>{
        if(stopped||!log.isConnected)return;
        const assistants=log.querySelectorAll('[data-role="assistant"]');
        const lastEl=assistants.length?assistants[assistants.length-1]:null;
        if(!lastEl)return;
        const delta=lastEl.getBoundingClientRect().top-log.getBoundingClientRect().top;
        const target=Math.max(0,log.scrollTop+delta-8);
        if(Math.abs(target-log.scrollTop)<2)return;
        log.scrollTo({top:target,behavior:smooth?'smooth':'auto'});
      };
      requestAnimationFrame(()=>align(false));
      timers.push(setTimeout(()=>align(true),120));
      timers.push(setTimeout(()=>align(false),500));
      timers.push(setTimeout(()=>align(false),1200));
      timers.push(setTimeout(stop,1800));
    }
    function syncGameFullscreenHud(){
      if(!gameFs?.hudTop?.isConnected)return;
      const busyNow=Boolean(bot&&(inFlightChats.has(bot.id)||bot.pending));
      gameFs.hudStatus.hidden=!busyNow;
      gameFs.hudStop.hidden=!busyNow;
      gameFs.hudSend.disabled=busyNow;
      if(bot?.name)gameFs.hudTitle.textContent='🎮 '+bot.name;
    }
    function bindFullscreenWrap(targetWrap){
      if(!gameFs||!targetWrap?.isConnected)return;
      if(gameFs.wrap===targetWrap)return;
      if(gameFs.wrap?.isConnected){
        gameFs.wrap.classList.remove('is-fullscreen-inplace','no-bottom-dock');
        const oldEntry=sandboxFrames.get(gameFs.activeToken);
        if(oldEntry)oldEntry.fullscreen=false;
      }
      gameFs.wrap=targetWrap;
      gameFs.activeToken=targetWrap.dataset.sandboxToken||'';
      targetWrap.classList.add('is-fullscreen-inplace');
      targetWrap.classList.toggle('no-bottom-dock',Boolean(gameFs.hudForm?.hidden));
      const nextEntry=sandboxFrames.get(gameFs.activeToken);
      if(nextEntry){
        nextEntry.fullscreen=true;
        nextEntry.iframe?.removeAttribute('scrolling');
      }
      syncGameFullscreenPager();
    }
    function syncGameFullscreen(){
      if(!gameFs?.hudTop?.isConnected)return;
      if(!bot||bot.id!==gameFs.activeBotId){exitGameFullscreen();return;}
      syncGameFullscreenHud();
      // 若最新一条助手消息是纯正文剧情（没有主交互面板，仅有折叠的 System Update），自动退出全屏让用户直接读正文
      const lastMsg=q('[data-messages]')?.querySelector('[data-role="assistant"]:last-of-type');
      const latestStage=pickFullscreenWrap({latestOnly:true});
      if(latestStage){
        if(latestStage!==gameFs.wrap)bindFullscreenWrap(latestStage);
        return;
      }
      if(lastMsg&&!lastMsg.contains(gameFs.wrap)){
        exitGameFullscreen();
        status.textContent='已收到正文剧情回复，已自动退出全屏以便阅读';
      }
    }
    function exitGameFullscreen(){
      if(!gameFs)return;
      const {wrap,activeToken,hudTop,hudForm,onKey,needsHistoryRefresh}=gameFs;
      gameFs=null;
      document.body.classList.remove('ac-game-fs-active');
      if(onKey)window.removeEventListener('keydown',onKey,true);
      if(wrap?.isConnected)wrap.classList.remove('is-fullscreen-inplace','no-bottom-dock');
      const entry=sandboxFrames.get(activeToken);
      if(entry){
        entry.fullscreen=false;
        entry.iframe?.setAttribute('scrolling','no');
        if(entry.lastInlineHeight&&entry.iframe)entry.iframe.style.height=entry.lastInlineHeight;
      }
      if(hudTop?.isConnected)hudTop.remove();
      if(hudForm?.isConnected)hudForm.remove();
      if(needsHistoryRefresh&&Array.isArray(bot?.messages))history(bot.messages,{preserveScroll:true});
    }
    function enterGameFullscreen(targetWrap){
      if(!bot)return;
      const chosen=(targetWrap&&targetWrap.isConnected&&targetWrap.dataset.sandboxKind!=='aux')?targetWrap:pickFullscreenWrap();
      if(!chosen){status.textContent='当前消息没有可全屏的主交互面板';return;}
      exitGameFullscreen();
      const mountHost=dialog.classList.contains('card-private')?document.body:dialog;
      const hudTop=document.createElement('div');
      hudTop.className='ac-game-hud-top ac-game-hud-floating';
      hudTop.dataset.gameFsOverlay='1';
      hudTop.innerHTML=`
        <span class="ac-game-title"></span>
        <span class="ac-game-status" data-fs-status hidden>✨ 剧情演算中…</span>
        <div class="ac-game-pager" data-fs-pager hidden>
          <button type="button" class="ac-game-pager-btn" data-fs-prev title="上一页画面 (Alt+←)">‹</button>
          <select class="ac-game-pager-sel" data-fs-select aria-label="切换全屏画面"></select>
          <button type="button" class="ac-game-pager-btn" data-fs-next title="下一页画面 (Alt+→)">›</button>
        </div>
        <div class="ac-game-hud-acts">
          <button type="button" class="ac-game-btn danger" data-fs-stop hidden>⏹ 停止</button>
          <button type="button" class="ac-game-btn" data-fs-saves title="手动存档或读取历史存档">💾 存档</button>
          <button type="button" class="ac-game-btn" data-fs-dock-toggle title="展开/收起底部指令栏">⌨ 指令栏</button>
          <button type="button" class="ac-game-btn primary" data-fs-exit>✕ 退出全屏</button>
        </div>
      `;
      const hudForm=document.createElement('form');
      hudForm.className='ac-game-hud-bottom ac-game-hud-floating';
      hudForm.dataset.fsForm='1';
      hudForm.innerHTML=`
        <input class="lkb-input" data-fs-input maxlength="4000" placeholder="输入行动或台词，回车驱动下一帧…" autocomplete="off">
        <button type="submit" class="lkb-btn primary" data-fs-send>发送</button>
      `;
      const hudTitle=hudTop.querySelector('.ac-game-title');
      const hudStatus=hudTop.querySelector('[data-fs-status]');
      const hudPager=hudTop.querySelector('[data-fs-pager]');
      const hudPrev=hudTop.querySelector('[data-fs-prev]');
      const hudNext=hudTop.querySelector('[data-fs-next]');
      const hudSelect=hudTop.querySelector('[data-fs-select]');
      const hudStop=hudTop.querySelector('[data-fs-stop]');
      const hudDockToggle=hudTop.querySelector('[data-fs-dock-toggle]');
      const hudExit=hudTop.querySelector('[data-fs-exit]');
      const hudInput=hudForm.querySelector('[data-fs-input]');
      const hudSend=hudForm.querySelector('[data-fs-send]');
      const onKey=(e)=>{
        if(e.key==='Escape'){e.preventDefault();e.stopPropagation();exitGameFullscreen();}
        else if(e.altKey&&e.key==='ArrowLeft'){e.preventDefault();stepGameFullscreen(-1);}
        else if(e.altKey&&e.key==='ArrowRight'){e.preventDefault();stepGameFullscreen(1);}
      };
      window.addEventListener('keydown',onKey,true);
      hudPrev.onclick=()=>stepGameFullscreen(-1);
      hudNext.onclick=()=>stepGameFullscreen(1);
      hudSelect.onchange=()=>{
        const stages=listFullscreenStages();
        const idx=Number(hudSelect.value);
        if(stages[idx]){bindFullscreenWrap(stages[idx]);syncGameFullscreenPager();}
      };
      hudExit.onclick=()=>exitGameFullscreen();
      hudTop.querySelector('[data-fs-saves]').onclick=()=>openSavesModal();
      hudDockToggle.onclick=()=>{
        hudForm.hidden=!hudForm.hidden;
        if(gameFs?.wrap)gameFs.wrap.classList.toggle('no-bottom-dock',hudForm.hidden);
        if(!hudForm.hidden)hudInput.focus();
      };
      hudStop.onclick=()=>q('[data-stop-chat]')?.click();
      hudForm.onsubmit=(e)=>{
        e.preventDefault();
        const txt=hudInput.value.trim();
        if(!txt)return;
        hudInput.value='';
        sendChatMessage(txt);
        syncGameFullscreenHud();
      };
      document.body.classList.add('ac-game-fs-active');
      mountHost.append(hudTop,hudForm);
      gameFs={wrap:null,activeToken:'',hudTop,hudTitle,hudStatus,hudPager,hudPrev,hudNext,hudSelect,hudStop,hudForm,hudInput,hudSend,activeBotId:bot.id,onKey,needsHistoryRefresh:false};
      bindFullscreenWrap(chosen);
      syncGameFullscreenHud();
      syncGameFullscreenPager();
    }
    function renderNativeMessageBody(el,text,ctx){
      const blockRe=/<([a-z0-9_]*status[a-z0-9_]*)>([\s\S]*?)<\/\1>/gi;
      let last=0,hit=false;
      for(const m of text.matchAll(blockRe)){
        hit=true;
        const before=text.slice(last,m.index).trim();
        if(before)renderText(el,before+'\n');
        const tag=m[1];
        const inner=String(m[2]||'').replace(/^\s*```[a-z0-9_-]*\s*\r?\n?/i,'').replace(/\r?\n?\s*```\s*$/,'').trim();
        const box=document.createElement('details');
        box.className='ac-status-block';
        // 手机端默认展开最新一条回复的状态栏（历史旧消息保持折叠省屏），桌面端全部展开
        box.open=innerWidth>=720 || Boolean(ctx?.isLast);
        const sum=document.createElement('summary');
        sum.textContent=/mind|hypno|control/i.test(tag)?'🌀 特殊状态栏':'📊 角色状态栏';
        box.append(sum);
        renderStatusContent(box,inner);
        el.append(box);
        last=m.index+m[0].length;
      }
      if(!hit){renderText(el,text);return;}
      const tail=text.slice(last).trim();
      if(tail)renderText(el,'\n'+tail);
    }
    function renderMessageBody(el,s,ctx){
      const userLabel=String(bot?.userName||'').trim()||'你';
      let text=String(s||'')
        .replace(/^【请全程使用自然流畅的简体中文回复和描写】\r?\n?/,'')
        .replace(/^【回复末尾（状态栏后）请用 <options> 标签给出 3 条下一步剧情方向，以 1\. 2\. 3\. 开头，每条不超过28字】\r?\n?/,'')
        .replace(/<(?:options|choices|reply_options|actions)>[\s\S]*?(?:<\/(?:options|choices|reply_options|actions)>|$)/gi,'')
        .replace(/\{\{user\}\}/gi,()=>userLabel)
        .replace(/\{\{char\}\}/gi,()=>bot?.name||'角色')
        .trim();
      const enableFrontend=bot?.frontendUi!==false && !ctx?.pending;
      if(enableFrontend && Array.isArray(bot?.regexScripts) && bot.regexScripts.length){
        text=applyCardDisplayRegex(text,bot.regexScripts,{
          role:ctx?.role||'assistant',
          depth:ctx?.depth??0,
          userName:userLabel,
          charName:bot?.name||'角色',
        });
      }
      if(enableFrontend && ctx?.role!=='user' && RICH_HTML_TAG_RE.test(text)){
        const segs=splitFrontendHtmlSegments(text);
        if(segs.some(seg=>seg.type==='html')){
          for(const seg of segs){
            if(seg.type==='html'){
              const msgSwipes=(ctx?.messageId===0&&Array.isArray(bot?.greetings)&&bot.greetings.length)
                ? bot.greetings
                : (Array.isArray(ctx?.swipes)&&ctx.swipes.length?ctx.swipes:[String(s||'')]);
              const msgSwipeId=ctx?.messageId===0
                ? Math.max(0,msgSwipes.indexOf(String(s||'')))
                : (Number.isInteger(ctx?.swipeId)?ctx.swipeId:0);
              el.append(createFrontendSandbox(seg.content,{
                messageId:ctx?.messageId??0,
                lastMessageId:ctx?.lastMessageId??0,
                userName:userLabel,
                charName:bot?.name||'角色',
                rawText:String(s||''),
                swipes:msgSwipes,
                swipeId:msgSwipeId,
                variables:bot?.variables||{},
              }));
            }else if(seg.content.trim()){
              renderNativeMessageBody(el,seg.content.trim(),ctx);
            }
          }
          return;
        }
      }
      renderNativeMessageBody(el,text,ctx);
    }
    function extractChoiceOptions(s){
      const cleaned=String(s||'')
        .replace(/<([a-z0-9_]*status[a-z0-9_]*)>[\s\S]*?<\/\1>/gi,'')
        .replace(/```[\s\S]*?```/g,'')
        .trim();
      if(!cleaned)return [];
      const tagMatch=/<(?:options|choices|reply_options|actions)>([\s\S]*?)(?:<\/(?:options|choices|reply_options|actions)>|$)/i.exec(cleaned);
      const source=tagMatch?tagMatch[1]:cleaned.split(/\r?\n/).slice(-12).join('\n');
      const lines=source.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
      // 注意：角色扮演中 *动作/内心旁白* 很常见，绝不能把 *...* 斜体行误判成选项！
      const optRe=/^(?:(?:\[|\(|【)?(?:选项\s*)?(?:([1-6])|([A-Fa-f])|([①②③④⑤⑥]))(?:\]|\)|】)?\s*[.、:：)\-\s]\s*|[-•]\s+(?:\[\s*\]\s*)?)(.{2,90})$/;
      let run=[];
      for(let i=lines.length-1;i>=0;i--){
        const line=lines[i];
        if(/^\*[^*]/.test(line)&&/\*$/.test(line))continue;
        const m=optRe.exec(line);
        if(m){
          const body=String(m[4]||'')
            .replace(/\s*[（(](?:推进互动|增加暧昧感|引导探索|自然对话|转换话题|反客为主|剧情转折|柔和回应|主动出击|试探反应|情感升温|推进剧情|日常互动|温和安抚|幽默化解|深入交流)[^）)]{0,8}[）)]\s*$/,'')
            .replace(/^["'「『【\[]|["'」』】\]]$/g,'')
            .trim();
          if(body&&body.length>=2&&body.length<=84&&!/^[-=═─_]+$/.test(body)){
            run.unshift(body);
            continue;
          }
        }
        if(run.length>=2)break;
        if(run.length===0&&/^(?:请选择|你的选择|可选行动|下一步|选项|回复选项|你可以|接下来)[:：？?\s]*$/i.test(line))continue;
        if(run.length>0)break;
      }
      if(run.length<2||run.length>6)return [];
      return [...new Set(run)];
    }
    function syncStopButton(){
      const active=Boolean(bot&&(inFlightChats.has(bot.id)||bot.pending));
      const stopBtn=q('[data-stop-chat]');
      const sendBtn=q('[data-send-chat]');
      if(stopBtn)stopBtn.hidden=!active;
      if(sendBtn)sendBtn.hidden=active;
      syncGameFullscreenHud();
    }
    if(q('[data-stop-chat]'))q('[data-stop-chat]').onclick=()=>{
      if(!bot)return;
      const entry=inFlightChats.get(bot.id);
      if(entry){
        entry.aborted=true;
        entry.stopMobileStream?.();
        try{entry.ctrl?.abort();}catch{}
        inFlightChats.delete(bot.id);
        rememberChat({...bot,messages:entry.baseMessages});
        bot.messages=entry.baseMessages;
        const inp=q('[data-text]');
        if(inp&&!inp.value&&entry.userText)inp.value=entry.userText;
      }
      bot.pending=null;
      request('chat',{id:bot.id,abort:true,turnId:entry?.turnId}).catch(()=>{});
      history(bot.messages||[]);
      syncStopButton();
      status.textContent='已停止生成';
    };
    function sendChatMessage(rawText){
      const input=q('[data-text]');
      const msgText=String(rawText??input?.value??'').trim();
      if(!bot || !msgText)return;
      if(inFlightChats.has(bot.id)){
        status.textContent='上一条消息正在等待回复，可点「⏹ 停止」取消';
        return;
      }
      const targetBot=bot;
      const targetBotId=targetBot.id;
      const targetOwner=owner;
      const targetIsCloud=isCloud(targetBot.model);
      const greeting=q('[data-opening]').hidden?undefined:q('[data-greeting]').selectedIndex;
      const forceZh=Boolean(targetBot.forceZh||q('[data-force-zh]')?.checked);
      const storyGuide=q('[data-story-guide]')?Boolean(q('[data-story-guide]').checked):(targetBot.storyGuide!==false);
      let sendText=msgText;
      if(storyGuide&&!sendText.includes('<options>'))sendText=GUIDE_DIRECTIVE+sendText;
      if(forceZh&&!sendText.startsWith(ZH_DIRECTIVE))sendText=ZH_DIRECTIVE+sendText;
      const baseMessages=Array.isArray(targetBot.messages)?targetBot.messages.slice():[];
      if(greeting!=null&&targetBot.greetings?.[greeting]&&baseMessages.length===1){
        baseMessages[0]={...baseMessages[0],content:targetBot.greetings[greeting]};
      }
      const optimistic=[
        ...baseMessages,
        {role:'user',content:msgText},
        {role:'assistant',content:'正在思考回复…',pending:true},
      ];
      if(input&&rawText==null)input.value='';
      q('[data-opening]').hidden=true;
      status.textContent='已发送，等待角色回复…（可点「⏹ 停止」中止，或自由切换其他会话）';
      history(optimistic);
      rememberChat({...targetBot,messages:optimistic});
      const ctrl=new AbortController();
      let mobileStreamTimer=null;
      const stopMobileStream=()=>{if(mobileStreamTimer){clearInterval(mobileStreamTimer);mobileStreamTimer=null;}};
      const turnId=globalThis.crypto?.randomUUID?.()||Date.now()+'-'+Math.random().toString(36).slice(2);
      const entry={turnId,owner:targetOwner,session:dialogSession,chatSession:targetBot.activeSessionId,userText:msgText,startedAt:Date.now(),partial:'',ctrl,aborted:false,baseMessages,stopMobileStream};
      inFlightChats.set(targetBotId,entry);
      syncStopButton();
      const sameLogin=()=>targetOwner===user()&&dialogSession===sessionKey();
      const currentTurn=()=>!entry.aborted&&sameLogin()&&inFlightChats.get(targetBotId)===entry;
      const isViewing=()=>Boolean(sameLogin()&&current?.dialog?.open&&current.getBot?.()?.id===targetBotId&&
        (!entry.chatSession||current.getBot().activeSessionId===entry.chatSession));
      // 手机端经云端中继非 SSE，每 1.2s 拉取电脑端实时生成的 pending.partial，实现手机端同样 2 秒内边吐字边显示
      if(remote()){
        let pollingPartial=false;
        mobileStreamTimer=setInterval(async()=>{
          if(pollingPartial||!currentTurn()||document.hidden)return;
          pollingPartial=true;
          try{
            const snap=await request('detail',{id:targetBotId,view:'chat',syncOnly:true,partialOnly:true});
            if(!currentTurn())return;
            const part=String(snap?.bot?.pending?.partial||'');
            if(part&&part!==entry.partial){
              entry.partial=part;
              if(isViewing()){
                const log=current.dialog.querySelector('[data-messages]');
                const pendingBubble=log?.querySelector('[data-pending="true"] .ac-msg-body');
                if(pendingBubble){
                  // 流式吐字时不主动强拉滚动条，让用户可以停在开头慢慢往下读
                  pendingBubble.textContent=part;
                }
              }
            }
          }catch{}finally{pollingPartial=false;}
        },1200);
      }
      const runSend=async()=>{
        await flushVariables(targetBotId);
        ctrl.signal.throwIfAborted();
        if(customChanged&&!remote())await saveModel('');
        if(!currentTurn())return;
        const useStream=!remote();
        let lastPaint=0;
        const onDelta=useStream?(delta)=>{
          if(entry.aborted)return;
          entry.partial+=delta;
          const now=Date.now();
          if(now-lastPaint<60)return;
          lastPaint=now;
          if(!isViewing())return;
          const log=current.dialog.querySelector('[data-messages]');
          const pendingBubble=log?.querySelector('[data-pending="true"] .ac-msg-body');
          if(pendingBubble){
            // 流式吐字时不强拉滚动条，方便用户从第一行开始慢慢阅读
            pendingBubble.textContent=entry.partial;
          }
        }:null;
        return await request('chat',{id:targetBotId,expectedSessionId:entry.chatSession||'s_main',turnId,greeting,text:sendText,forceZh,storyGuide,stream:useStream,view:'chat'},true,onDelta,ctrl.signal);
      };
      runSend().then(result=>{
        if(!currentTurn())return;
        releaseTurn(targetBotId,entry);
        const finalMessages=result.delta ? baseMessages.concat(result.messages) : result.messages;
        if(result.delta)while(finalMessages.length>64)finalMessages.splice(0,4);
        const contact=rows.find(b=>b.id===targetBotId);
        if(contact){
          contact.updatedAt=Date.now();
          contact.preview=finalMessages.at(-1)?.content.slice(0,70);
          redraw();
        }
        rememberChat({...targetBot,messages:finalMessages,...(result.variables?{variables:result.variables}:{})});
        if(isViewing()){
          const activeBot=current.getBot();
          if(activeBot){
            if(result.variables)current.syncCardVariables(result.variables);
            activeBot.messages=finalMessages;
            if(result.delta&&activeBot.more)current.dialog.querySelector('[data-earlier]').hidden=false;
          }
          current.renderHistory(finalMessages,{preserveScroll:true});
          current.scrollToLatestReplyTop?.();
          current.syncStop?.();
          const st=current.dialog.querySelector('output');
          if(st)st.textContent=result.stateWarning||(result.hitCount?'已引用 '+result.hitCount+' 条私密资料':(targetIsCloud?'云端回复完成':'本机回复完成'));
        }
      }).catch(async err=>{
        if(!currentTurn()||err?.aborted||ctrl.signal.aborted){
          releaseTurn(targetBotId,entry);
          if(isViewing())current.syncStop?.();
          return;
        }
        // 仅在真正网络断连（无 HTTP 状态码）或手机经中继遇到网关超时/502/503/504 时进入自动同步恢复；
        // 桌面端本机 3323 明确返回 502/504 时代表上游模型已失败结束，不要假装“仍在生成”干等 90 秒！
        const isTransient=!err?.status||(remote()&&[408,502,503,504].includes(err.status));
        if(isTransient){
          if(isViewing()){
            const st=current.dialog.querySelector('output');
            if(st)st.textContent='连接中断，正在检查电脑端生成状态…';
            const pendingBubble=current.dialog.querySelector('[data-pending="true"] .ac-msg-body');
            if(pendingBubble&&!entry.partial)pendingBubble.textContent='正在自动同步回复…';
          }
          const deadline=Date.now()+90000;
          let idlePolls=0;
          while(Date.now()<deadline&&currentTurn()){
            try{
              const fresh=await request('detail',{id:targetBotId,view:'chat',syncOnly:true,expanded:baseMessages.length>14},true,null,ctrl.signal);
              if(!currentTurn())return;
              if(recoveredReply(fresh?.bot,baseMessages,msgText,entry.chatSession)){
                const freshMsgs=fresh.bot.messages;
                releaseTurn(targetBotId,entry);
                const contact=rows.find(b=>b.id===targetBotId);
                if(contact){contact.updatedAt=Date.now();contact.preview=freshMsgs.at(-1)?.content.slice(0,70);redraw();}
                rememberChat({...targetBot,messages:freshMsgs});
                if(isViewing()){
                  const activeBot=current.getBot();
                  if(activeBot){
                    activeBot.messages=freshMsgs;
                    activeBot.more=!!fresh.bot.more;
                    current.dialog.querySelector('[data-earlier]').hidden=!activeBot.more;
                    if(fresh.bot.variables)current.syncCardVariables(fresh.bot.variables);
                  }
                  current.renderHistory(freshMsgs,{preserveScroll:true});
                  current.scrollToLatestReplyTop?.();
                  current.syncStop?.();
                  const st=current.dialog.querySelector('output');
                  if(st)st.textContent='已自动同步最新回复';
                }
                return;
              }
              // 若连续 2 次确认电脑端已经没有正在生成的任务（pending=null），立刻结束等待并把真实报错提示给用户
              if(!fresh?.bot?.pending){
                if(++idlePolls>=2)break;
              }else{
                idlePolls=0;
              }
            }catch{}
            await new Promise(ok=>setTimeout(ok,2500));
          }
          if(!currentTurn())return;
        }
        releaseTurn(targetBotId,entry);
        rememberChat({...targetBot,messages:baseMessages});
        if(isViewing()){
          const activeBot=current.getBot();
          if(activeBot)activeBot.messages=baseMessages;
          current.renderHistory(baseMessages);
          current.syncStop?.();
          const st=current.dialog.querySelector('output');
          if(st)st.textContent=String(err?.message||'').trim()||'回复失败，请检查模型状态后重试';
          const inp=current.dialog.querySelector('[data-text]');
          if(inp&&!inp.value)inp.value=msgText;
        }
      }).finally(()=>{
        releaseTurn(targetBotId,entry);
        stopMobileStream();
        if(isViewing())current.syncStop?.();
        // 生成完成后不再自动 focus 输入框，避免手机端弹出软键盘或桌面端强行跳底打断阅读长文
      });
    }
    const renderedText=new WeakMap();
    function history(messages,opts) {
      // 全屏游玩且后台正在生成回复时，保持当前全屏 iframe 原地存活（零闪烁、不丢失页面内状态），等最终回复落盘后再热切到新帧
      if(gameFs?.hudTop?.isConnected&&Array.isArray(messages)&&messages.some(m=>m?.pending)){
        gameFs.needsHistoryRefresh=true;
        syncGameFullscreenHud();
        return;
      }
      const log=q('[data-messages]');
      const preserveScroll=Boolean(opts?.preserveScroll);
      const prevScrollTop=preserveScroll?log.scrollTop:0;
      const keepFsToken=gameFs?.activeToken||'';
      const msgRenderKey=(m,idx)=>{
        const sw=Array.isArray(m?.swipes)?m.swipes.length:0;
        const swi=Number.isInteger(m?.swipeIndex)?m.swipeIndex:-1;
        const rxCnt=Array.isArray(bot?.regexScripts)?bot.regexScripts.length:0;
        return `${bot?.id||''}|${idx}|${m?.role||''}|${m?.pending?1:0}|${sessionOf(bot)}|${bot?.userName||''}|${bot?.name||''}|${m?.image||0}|${sw}:${swi}|${bot?.frontendUi===false?0:1}|${rxCnt}`;
      };
      // 增量复用未变化的前缀消息节点，绝不销毁重建已有前端卡 iframe 和图片（彻底消除发消息/回复完成时连闪两三下）
      const existingEls=Array.from(log.children);
      let keepCount=0;
      while(
        !opts?.restore&&keepCount<existingEls.length
        && keepCount<messages.length
        && renderedText.get(existingEls[keepCount])===messages[keepCount]?.content
        && existingEls[keepCount].dataset.msgKey===msgRenderKey(messages[keepCount],keepCount)
      ){
        // 若这条旧消息原本不是最后一条但现在退回成最后一条（如撤回/读档），则重建以恢复重刷/撤回按钮
        const nowLast=keepCount===messages.length-1;
        const wasLast=existingEls[keepCount].dataset.wasLast==='1';
        if(nowLast&&!wasLast)break;
        keepCount++;
      }
      // 仅清理被替换/移除的尾部节点及其 sandboxFrames 和图片监听
      for(let i=keepCount;i<existingEls.length;i++){
        const oldEl=existingEls[i];
        for(const p of oldEl.querySelectorAll('.pending-photo'))lazy.unobserve(p);
        for(const w of oldEl.querySelectorAll('.ac-card-sandbox-wrap')){
          const tok=w.dataset.sandboxToken;
          if(tok&&tok!==keepFsToken)sandboxFrames.delete(tok);
        }
        oldEl.remove();
      }
      // 对保留下来的非末尾节点，仅摘掉「仅末条显示」的重刷/撤回/剧情引导控件，不动其 iframe 和图片
      for(let i=0;i<keepCount;i++){
        const keptEl=existingEls[i];
        const nowLast=i===messages.length-1;
        if(!nowLast&&keptEl.dataset.wasLast==='1'){
          keptEl.dataset.wasLast='0';
          for(const lo of keptEl.querySelectorAll('[data-last-only]'))lo.remove();
        }
      }
      const newNodes=[];
      for(let idx=keepCount;idx<messages.length;idx++){
        const m=messages[idx];
        const el=document.createElement('div');
        el.dataset.role=m.role;
        renderedText.set(el,m.content);
        el.dataset.msgKey=msgRenderKey(m,idx);
        el.dataset.wasLast=idx===messages.length-1?'1':'0';
        if(m.pending)el.dataset.pending='true';
        const bodyWrap=document.createElement('div');
        bodyWrap.className='ac-msg-body';
        const trKey=`${bot?.id||''}:${sessionOf(bot)}:${m.content}`;
        let showingZh=!m.pending&&zhTranslations.has(trKey);
        const msgCtx={role:m.role,depth:messages.length-1-idx,messageId:idx,lastMessageId:messages.length-1,isLast:idx===messages.length-1,pending:Boolean(m.pending)};
        renderMessageBody(bodyWrap,showingZh?zhTranslations.get(trKey):m.content,msgCtx);
        el.append(bodyWrap);
        const photo=m.role==='assistant'&&!m.pending&&bot.gallery?.[m.image-1];
        if(photo)el.append(picture(photo,m.image));
        const isLast=idx===messages.length-1;
        if(m.role==='assistant'&&!m.pending){
          const isOpeningOnly=isLast&&messages.length===1&&!bot.more;
          const greetTotal=Number(bot.greetingsCount||bot.greetings?.length||0);
          const greetIdx=bot.greetings?.length?Math.max(0,bot.greetings.indexOf(m.content)):Number(bot.greetingIndex||0);
          const swipes=Array.isArray(m.swipes)?m.swipes:[];
          const swipeIdx=Number.isInteger(m.swipeIndex)?m.swipeIndex:Math.max(0,swipes.length-1);
          const showOpenArrows=isOpeningOnly&&greetTotal>1;
          const showSwipeArrows=isLast&&!isOpeningOnly&&swipes.length>1;
          const actions=document.createElement('div');
          actions.className='ac-msg-actions';
          if(showOpenArrows||showSwipeArrows){
            const total=showOpenArrows?greetTotal:swipes.length;
            const cur=showOpenArrows?greetIdx:swipeIdx;
            const prevBtn=document.createElement('button');
            prevBtn.type='button';prevBtn.className='ac-act-btn';prevBtn.textContent='◀';
            prevBtn.title=showOpenArrows?'上一个开场白':'上一版回复';
            const badge=document.createElement('span');
            badge.className='ac-act-count';badge.textContent=`${cur+1} / ${total}`;
            const nextBtn=document.createElement('button');
            nextBtn.type='button';nextBtn.className='ac-act-btn';nextBtn.textContent='▶';
            nextBtn.title=showOpenArrows?'下一个开场白':'下一版回复';
            const doSwipe=delta=>run(async()=>{
              const targetIdx=((cur+delta)%total+total)%total;
              const res=await call('chat',{id:bot.id,swipe:targetIdx});
              if(Array.isArray(res.messages))bot.messages=res.messages;
              if(res.greetingsCount!=null)bot.greetingsCount=res.greetingsCount;
              if(res.greetingIndex!=null)bot.greetingIndex=res.greetingIndex;
              rememberChat({...bot,messages:bot.messages});
              history(bot.messages);
              return showOpenArrows?`已切换到开场白 ${targetIdx+1}/${total}`:`已切换到第 ${targetIdx+1}/${total} 版回复`;
            });
            prevBtn.onclick=()=>doSwipe(-1);
            nextBtn.onclick=()=>doSwipe(1);
            actions.append(prevBtn,badge,nextBtn);
          }
          const trBtn=document.createElement('button');
          trBtn.type='button';trBtn.className='ac-act-btn';
          trBtn.textContent=showingZh?'查看原文':'🌐 译中文';
          trBtn.title='翻译本条消息为简体中文（优先使用当前选用的模型）';
          trBtn.onclick=async()=>{
            if(zhTranslations.has(trKey)){
              showingZh=!showingZh;
              bodyWrap.replaceChildren();
              renderMessageBody(bodyWrap,showingZh?zhTranslations.get(trKey):m.content,msgCtx);
              trBtn.textContent=showingZh?'查看原文':'查看译文';
              return;
            }
            trBtn.disabled=true;trBtn.textContent='翻译中…';
            try{
              const res=await translateToZh(m.content);
              if(zhTranslations.size>=32)zhTranslations.delete(zhTranslations.keys().next().value);
              zhTranslations.set(trKey,res.text);
              showingZh=true;
              bodyWrap.replaceChildren();
              renderMessageBody(bodyWrap,res.text,msgCtx);
              trBtn.textContent='查看原文';
              status.textContent=res.engine==='model'?'已由当前选用模型翻译为中文':'已翻译为中文（勾选「强制角色用简体中文回复」后新消息将直接由模型输出中文）';
            }catch(err){
              trBtn.textContent='🌐 译中文';
              status.textContent=err?.message||'翻译失败，请稍后重试';
            }finally{
              trBtn.disabled=false;
            }
          };
          actions.append(trBtn);
          if(isLast&&!isOpeningOnly){
            const regenBtn=document.createElement('button');
            regenBtn.type='button';regenBtn.className='ac-act-btn';regenBtn.textContent='↻ 重刷';
            regenBtn.dataset.lastOnly='1';
            regenBtn.title='不满意这条回复？重新生成一版（旧版可点左右箭头切回）';
            regenBtn.onclick=()=>run(async()=>{
              status.textContent='正在重新生成回复…';
              const res=await call('chat',{id:bot.id,regenerate:true});
              if(res.variables)syncCardVariables(res.variables);
              if(Array.isArray(res.messages))bot.messages=res.messages;
              const contact=rows.find(b=>b.id===bot.id);
              if(contact){contact.updatedAt=Date.now();contact.preview=bot.messages.at(-1)?.content.slice(0,70);redraw()}
              rememberChat({...bot,messages:bot.messages});
              history(bot.messages);
              return res.stateWarning||'已重刷一版新回复（可用 ◀ ▶ 切换对比）';
            });
            const undoBtn=document.createElement('button');
            undoBtn.type='button';undoBtn.className='ac-act-btn';undoBtn.textContent='↩ 撤回本轮';
            undoBtn.dataset.lastOnly='1';
            undoBtn.title='删除本轮你发的消息与角色回复';
            undoBtn.onclick=()=>run(async()=>{
              const res=await call('chat',{id:bot.id,undo:true});
              if(Array.isArray(res.messages))bot.messages=res.messages;
              const contact=rows.find(b=>b.id===bot.id);
              if(contact){contact.updatedAt=Date.now();contact.preview=bot.messages.at(-1)?.content.slice(0,70)||'';redraw();}
              rememberChat({...bot,messages:bot.messages});
              history(bot.messages);
              return '已删除本轮对话';
            });
            actions.append(regenBtn,undoBtn);
          }
          if(actions.childElementCount)el.append(actions);

          const opts=isLast?extractChoiceOptions(m.content):[];
          if(opts.length){
            const bar=document.createElement('div');
            bar.className='ac-choice-bar';
            bar.dataset.lastOnly='1';
            const hd=document.createElement('div');
            hd.className='ac-choice-hd';
            hd.textContent='🧭 剧情引导（点击直接推进，点 ✎ 可微调）';
            bar.append(hd);
            opts.forEach((opt,i)=>{
              const wrap=document.createElement('div');
              wrap.className='ac-choice-item';
              const btn=document.createElement('button');
              btn.type='button';btn.className='ac-choice-btn';
              btn.textContent=`${i+1}. ${opt}`;
              btn.title='点击直接发送此选项';
              btn.onclick=()=>sendChatMessage(opt);
              const editBtn=document.createElement('button');
              editBtn.type='button';editBtn.className='ac-choice-edit';
              editBtn.textContent='✎';
              editBtn.title='填入输入框微调后再发';
              editBtn.onclick=()=>{
                const input=q('[data-text]');
                if(input){input.value=opt;input.focus();}
              };
              wrap.append(btn,editBtn);
              bar.append(wrap);
            });
            el.append(bar);
          }
        }
        newNodes.push(el);
      }
      if(newNodes.length)log.append(...newNodes);
      if(preserveScroll){
        log.scrollTop=prevScrollTop;
      }else{
        log.scrollTop=messages.length<=1?0:log.scrollHeight;
      }
      const last=log.lastElementChild?.querySelector('.pending-photo');
      if(last){lazy.unobserve(last);last.loading='eager';void last.loadCardPhoto()}
      const fsHeadBtn=q('[data-game-fs]');
      if(fsHeadBtn){
        const hasCardUi=Boolean(bot&&bot.frontendUi!==false&&(log.querySelector('.ac-card-sandbox-wrap')||(Array.isArray(bot.regexScripts)&&bot.regexScripts.length)));
        fsHeadBtn.hidden=!hasCardUi;
      }
      syncGameFullscreen(messages);
    }
    const managed=id=>/^(group|pipe|slot|engine|cli|vault):/.test(id);
    const isCloud=id=>id==='cloud:custom';
    function syncApiCfgView(){
      const isRem=remote();
      const canEditCloud=!isRem||cloudOnlyMode;
      const hint=q('[data-cfg-remote-hint]');
      const form=q('[data-api-form]');
      if(hint)hint.hidden=!isRem;
      if(form)form.hidden=!canEditCloud;
      if(isRem&&hint){
        if(cloudOnlyMode){
          hint.textContent='☁️ 电脑当前已离线，已自动切换为云端离线畅玩模式。请填写公网 HTTPS OpenAI 兼容接口（如 https://api.deepseek.com/v1）和模型名，保存后即可在手机直接聊天。';
        }else{
          const curLabel=model.selectedOptions[0]?.textContent||bot?.model||'电脑默认模型';
          hint.textContent=`当前使用：${curLabel}。本机接口地址与云端 API Key 仅保存在电脑本机；在电脑端配置保存后，手机端可直接在上方「模型」下拉框切换使用。`;
        }
      }
      const syncRow=q('[data-cloud-sync-row]');
      if(syncRow)syncRow.hidden=isRem;
    }
    function renderPresetMenu(){
      const sel=q('[data-preset]');
      if(!sel)return;
      sel.replaceChildren(new Option('不使用酒馆预设',''),...presetChoices.map(p=>new Option('🎛 '+p.name,p.id)));
      sel.value=(bot?.presetId&&presetChoices.some(p=>p.id===bot.presetId))?bot.presetId:'';
    }
    function renderSessionMenu(){
      const sel=q('[data-sessions]');
      const delBtn=q('[data-del-session]');
      if(!sel||!bot)return;
      const list=Array.isArray(bot.sessions)&&bot.sessions.length
        ? bot.sessions
        : [{id:bot.activeSessionId||'s_main',title:'默认会话',count:bot.messages?.length||0,preview:''}];
      sel.replaceChildren(...list.map(s=>{
        const lbl=`${s.title}${s.preview?` · ${s.preview}`:''} (${s.count}条)`;
        return new Option(lbl,s.id);
      }));
      sel.value=bot.activeSessionId||list[0].id;
      if(delBtn)delBtn.hidden=list.length<=1;
    }
    async function changeSession(sessionAction,sessionId){
      const target=bot,expectedSessionId=sessionOf(target);
      const res=await call('chat',{id:target.id,expectedSessionId,sessionAction,sessionId});
      if(target!==bot)throw Error('角色已切换');
      bot.activeSessionId=res.activeSessionId;
      bot.variables=res.variables||{};
      bot.sessions=res.sessions;
      bot.messages=res.messages||[];
      bot.more=Boolean(res.more);
      bot.greetingsCount=res.greetingsCount;
      bot.greetingIndex=res.greetingIndex;
      q('[data-earlier]').hidden=!bot.more;
      renderSessionMenu();
      rememberChat({...bot,messages:bot.messages});
      history(bot.messages);
      return res;
    }
    if(q('[data-sessions]'))q('[data-sessions]').onchange=()=>{
      if(!bot)return;
      const sid=q('[data-sessions]').value;
      if(!sid||sid===bot.activeSessionId)return;
      run(async()=>{
        await changeSession('switch',sid);
        return '已切换会话';
      });
    };
    if(q('[data-new-session]'))q('[data-new-session]').onclick=()=>{
      if(!bot)return;
      run(async()=>{
        const res=await changeSession('new');
        return res.greetingsCount>1?'已开启新会话，可点消息下方 ◀ ▶ 切换不同开场白':'已开启新会话（原会话已自动保留，随时可切回）';
      });
    };
    if(q('[data-del-session]'))q('[data-del-session]').onclick=()=>{
      if(!bot||!confirm('删除当前这个会话的聊天记录？（其他会话不受影响）'))return;
      run(async()=>{
        await changeSession('delete',bot.activeSessionId);
        return '已删除该会话';
      });
    };
    function modelMenu(){
      const selected=managed(bot.model);
      const usingCloud=isCloud(bot.model);
      const custom=(selected||usingCloud)?bot.custom:bot;
      const label=custom?.model&&custom.model!=='local'?custom.model:'电脑默认模型';
      model.replaceChildren(...choices.map(m=>new Option(m.name||m.id,m.id)));
      if(bot.cloud?.model)model.add(new Option('☁ 云端 · '+bot.cloud.model,'cloud:custom'));
      if(!remote()||cloudOnlyMode)model.add(new Option('⚙ 配置自定义 / 云端 OpenAI 接口…','@cloud'));
      if((!selected&&!usingCloud)||custom)model.add(new Option(label,(selected||usingCloud)?'@custom':''));
      if(selected&&!choices.some(m=>m.id===bot.model))model.add(new Option('原模型已移除，请切换',bot.model));
      model.value=usingCloud?'cloud:custom':(selected?bot.model:'');
      model.title=model.selectedOptions[0]?.textContent||'';
      q('[data-cloud-endpoint]').value=(usingCloud?bot.cloud?.endpoint:(custom?.endpoint||bot.cloud?.endpoint))||'';
      q('[data-cloud-model]').value=(usingCloud?bot.cloud?.model:(custom?.model||bot.cloud?.model))||'';
      q('[data-cloud-key]').value='';
      q('[data-cloud-key]').placeholder=bot.cloud?.hasApiKey?'已保存密钥，留空则沿用':'sk-...（本机接口可留空）';
      q('[data-config]').hidden=false;
      q('[data-config] summary').textContent='模型接口设置（OpenAI 兼容 / 本机 / 云端 API）';
      syncApiCfgView();
      customChanged=false;
    }
    async function saveModel(key){
      const payload=key?{model:key}:{model:q('[data-cloud-model]').value.trim()||'local',endpoint:q('[data-cloud-endpoint]').value.trim()};
      const saved=await call('model',{id:bot.id,...payload});
      Object.assign(bot,{model:saved.model,endpoint:saved.endpoint,custom:saved.custom,cloud:saved.cloud});
      modelMenu();
      renderPresetMenu();
      return '已保存 · '+model.title+'，下条消息生效';
    }
    async function saveCloudModel(){
      const endpoint=q('[data-cloud-endpoint]').value.trim();
      const cloudModel=q('[data-cloud-model]').value.trim();
      const apiKey=q('[data-cloud-key]').value.trim();
      const isLoopback=!endpoint||/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(endpoint);
      if(isLoopback&&!apiKey){
        return await saveModel('');
      }
      const saved=await call('model',{id:bot.id,cloud:true,endpoint,cloudModel,apiKey});
      Object.assign(bot,{model:saved.model,endpoint:saved.endpoint,custom:saved.custom,cloud:saved.cloud});
      modelMenu();
      renderPresetMenu();
      return '已保存接口模型 · '+cloudModel+'，下条消息生效';
    }
    function show(item){
      bot=item;
      q('.ac-card-chat').hidden=!bot;
      dialog.classList.toggle('has-bot',!!bot);
      q('[data-text]').value='';
      if(!bot)return;
      bots.value=bot.id;
      const prior=rows.find(b=>b.id===item.id)?.thumb;
      const icon=q('.ac-card-chat header img')||q('.ac-card-bar img');
      icon.removeAttribute('src');
      if(prior)icon.src=prior;
      else portrait(item.id,owner,item).then(src=>{if(bot===item&&alive())icon.src=src}).catch(()=>{});
      if(friend){
        q('#ac-card-title').textContent=bot.name;
        q('#ac-card-title').before(icon);
        q('[data-settings]').hidden=false;
        q('.ac-card-chat header').hidden=true;
      }
      q('[data-earlier]').hidden=!bot.more;
      if(!bot.userName&&bot.id){
        try{const cachedUn=localStorage.getItem('ac_role_username_'+bot.id);if(cachedUn)bot.userName=cachedUn;}catch{}
      }
      if(!bot.forceZh&&bot.id){
        try{if(localStorage.getItem('ac_role_force_zh_'+bot.id)==='1')bot.forceZh=true;}catch{}
      }
      let sg=bot.storyGuide!==false;
      if(bot.id){
        try{
          const cachedSg=localStorage.getItem('ac_role_story_guide_'+bot.id);
          if(cachedSg==='0')sg=false;
          else if(cachedSg==='1')sg=true;
        }catch{}
      }
      bot.storyGuide=sg;
      let fui=bot.frontendUi!==false;
      if(bot.id){
        try{
          const cachedFui=localStorage.getItem('ac_role_frontend_ui_'+bot.id);
          if(cachedFui==='0')fui=false;
          else if(cachedFui==='1')fui=true;
        }catch{}
      }
      bot.frontendUi=fui;
      const uNameIn=q('[data-user-name]');
      if(uNameIn)uNameIn.value=bot.userName||'';
      const zhIn=q('[data-force-zh]');
      if(zhIn)zhIn.checked=Boolean(bot.forceZh);
      const sgIn=q('[data-story-guide]');
      if(sgIn)sgIn.checked=sg;
      const fuiIn=q('[data-frontend-ui]');
      if(fuiIn)fuiIn.checked=fui;
      let autoSaveOn=true;
      if(bot.id){
        try{if(localStorage.getItem('ac_role_auto_save_'+bot.id)==='0')autoSaveOn=false;}catch{}
      }
      bot.autoSave=autoSaveOn;
      const autoSaveIn=q('[data-auto-save]');
      if(autoSaveIn)autoSaveIn.checked=autoSaveOn;
      let scrollTopOn=Boolean(Array.isArray(bot.regexScripts)&&bot.regexScripts.length);
      if(bot.id){
        try{
          const cachedSt=localStorage.getItem('ac_role_scroll_top_'+bot.id);
          if(cachedSt==='1')scrollTopOn=true;
          else if(cachedSt==='0')scrollTopOn=false;
        }catch{}
      }
      bot.scrollReplyTop=scrollTopOn;
      const scrollTopIn=q('[data-scroll-reply-top]');
      if(scrollTopIn)scrollTopIn.checked=scrollTopOn;
      const savesBtn=q('[data-open-saves]');
      if(savesBtn)savesBtn.hidden=false;
      const npBtn=q('[data-open-notepad]');
      if(npBtn)npBtn.hidden=false;
      renderSessionMenu();
      modelMenu();
      renderPresetMenu();
      const localPending=inFlightChats.get(bot.id);
      const serverPending=bot.pending||null;
      const activePending=(localPending&&localPending.owner===owner)
        ? {userText:localPending.userText,partial:localPending.partial||serverPending?.partial||''}
        : (serverPending?{userText:serverPending.userText||'',partial:serverPending.partial||''}:null);
      if(activePending){
        const disp=[
          ...(bot.messages||[]),
          ...(activePending.userText?[{role:'user',content:activePending.userText}]:[]),
          {role:'assistant',content:activePending.partial||'正在思考回复…',pending:true},
        ];
        history(disp);
        status.textContent='等待角色回复…（后台持续流式生成中）';
      }else{
        history(bot.messages);
      }
      syncStopButton();
      if(!bot.compact)describe();
    }
    function describe(){
      q('strong').textContent=bot.name;
      q('[data-book]').textContent=bot.spec.endsWith('v3')?'V3':'V2';
      const lore=bot.kbId?'世界书 '+bot.bookSize+' 条':bot.availableEntries===0?'卡片无可用世界书':bot.availableEntries?'世界书未导入，勾选后重新导入原图':'未绑定世界书';
      const lines=bot.greetings||[];
      const rxCount=Array.isArray(bot.regexScripts)?bot.regexScripts.length:Number(bot.regexCount||0);
      q('[data-book]').textContent+=' · '+lore+(lines.length?' · '+lines.length+' 条开场白':'')+(rxCount?' · '+rxCount+' 条前端正则':'');
      q('[data-profile]').textContent=[bot.description,bot.personality,bot.scenario].filter(Boolean).join('\n');
      const preview=q('[data-preview]');
      preview.replaceChildren();q('[data-card-info]').open=false;
      function paragraph(title,text){
        const p=document.createElement('p'),b=document.createElement('b');
        b.textContent=title;p.append(b,document.createElement('br'),document.createTextNode(text));preview.append(p);
      }
      lines.forEach((line,i)=>paragraph('开场白 '+(i+1),line));
      if(!lines.length)paragraph('开场白',bot.greetings?'这张卡没有开场白，可以直接发消息。':'请更新本机引擎后查看。');
      if(bot.example)paragraph('示例对话',bot.example);
      paragraph(bot.bookName||'世界书',lore+(bot.kbId?' · 聊天时按内容检索相关设定。以下为导入摘要，最多显示 20 条。':''));
      bot.bookPreview?.forEach((e,i)=>paragraph(e.title||'条目 '+(i+1),e.text));
      if(bot.gallery?.length){
        paragraph('图库 · '+bot.gallery.length+' 张','聊天时可以请角色发图。');
        const grid=document.createElement('div');grid.className='card-gallery';grid.append(...bot.gallery.map((p,i)=>picture(p,i+1)));preview.append(grid);
      }
      q('[data-card-info] summary').textContent='开场白与世界书'+(bot.gallery?.length?' · 图库 '+bot.gallery.length:'');
      const greeting=q('[data-greeting]');
      greeting.replaceChildren(...lines.map((line,i)=>new Option((i+1)+' · '+line.slice(0,26),String(i))));
      greeting.selectedIndex=lines.indexOf(bot.messages[0]?.content);
      q('[data-opening]').hidden=lines.length<2||bot.messages.length!==1||greeting.selectedIndex<0;
      greeting.onchange=()=>history([{role:'assistant',content:lines[greeting.selectedIndex]}]);

    }
    const controls=q('#ac-role-controls'),toggle=q('[data-settings]');
    controls.hidden=!!friend;
    toggle.onclick=()=>{
      controls.hidden=!controls.hidden;
      toggle.setAttribute('aria-expanded',String(!controls.hidden));
      toggle.textContent=controls.hidden?'角色设置 ▾':'收起 ▴';
      if(!controls.hidden&&bot?.compact&&!bot.detailsJob){
        q('[data-profile]').textContent='正在读取角色设定…';
        const target=bot;
        target.detailsJob=call('detail',{id:target.id,view:'settings'}).then(({bot:info})=>{
          if(target!==bot)return;
          for(const key of ['greetings','description','personality','scenario','example','bookPreview','bookName','availableEntries','regexScripts','regexCount','frontendUi'])target[key]=info[key];
          target.compact=false;describe();
        }).catch(()=>{target.detailsJob=null;status.textContent='设置未加载，收起后再试。'});
      }
    };
    q('[data-earlier]').onclick=()=>run(async()=>{
      const log=q('[data-messages]'),old=log.scrollHeight-log.scrollTop;
      bot.messages=(await call('detail',{id:bot.id,view:'history'})).messages;
      bot.more=false;history(bot.messages);log.scrollTop=log.scrollHeight-old;q('[data-earlier]').hidden=true;
    });
    async function refresh(item){
      if(friend&&!item){
        const res=await call('detail',{id:friend,view:'chat'});
        if(Array.isArray(res.presets))presetChoices=res.presets;
        cloudOnlyMode=Boolean(res.cloudOnly);
        const log=q('[data-messages]'),wasReading=bot && log.scrollHeight-log.scrollTop-log.clientHeight>48;
        const top=log.scrollTop;
        choices=res.models||[];rememberChat(res.bot);show(res.bot);
        if(wasReading)log.scrollTop=top;
        return;
      }
      const ovRes=await call('overview');
      const {bots:list,models}=ovRes;
      if(Array.isArray(ovRes.presets))presetChoices=ovRes.presets;
      cloudOnlyMode=Boolean(ovRes.cloudOnly);
      publish(list,owner,item);
      bots.replaceChildren(...list.map(b=>new Option(b.name,b.id)));
      choices=models;
      const id=friend||list[0]?.id;
      show(item || (id && (await call('detail',{id,view:'settings'})).bot));
    }
    function bytesToBase64(bytes){
      return new Promise((resolve,reject)=>{
        const r=new FileReader();
        r.onload=()=>{
          const s=String(r.result||'');
          const i=s.indexOf(',');
          resolve(i>=0?s.slice(i+1):s);
        };
        r.onerror=()=>reject(new Error('读取 PNG 文件失败'));
        r.readAsDataURL(new Blob([bytes],{type:'application/octet-stream'}));
      });
    }
    // Keep the same import/relay, limits, world-book parser and sandbox as PNG cards.
    // JSON exports lack cover art. Supply a local monogram, never fetch avatar URLs.
    async function jsonCardPng(bytes){
      if(bytes.length>24*1024*1024)throw Error('JSON 角色卡超过 24 MB，请精简后再导入。');
      let obj;
      try{obj=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
      catch{throw Error('无法读取 JSON，请从酒馆重新导出 UTF-8 角色卡。');}
      const key=obj?.spec==='chara_card_v3'?'ccv3':obj?.spec==='chara_card_v2'?'chara':'';
      const name=typeof obj?.data?.name==='string'?obj.data.name.trim():'';
      if(!key||!name)throw Error('请选带角色名的 V2 / V3 角色卡。世界书或预设请在对应页面导入。');
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=192;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='#35334c';ctx.fillRect(0,0,192,192);
      ctx.textAlign='center';ctx.textBaseline='middle';ctx.font='600 100px sans-serif';
      ctx.fillStyle='#ebe6ff';ctx.fillText(String.fromCodePoint(name.codePointAt(0)),96,100,166);
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
      if(!blob)throw Error('创建角色头像失败，请换用 PNG 角色卡。');
      const cover=new Uint8Array(await blob.arrayBuffer());
      const head=new TextEncoder().encode('iTXt'+key+'\0\0\0\0\0');
      const chunk=new Uint8Array(8+head.length+bytes.length);
      const view=new DataView(chunk.buffer);
      view.setUint32(0,chunk.length-12);
      chunk.set(head,4);chunk.set(bytes,4+head.length);
      const table=Uint32Array.from({length:256},(_,x)=>{
        for(let i=0;i<8;i++)x=(x>>>1)^((x&1)?0xedb88320:0);
        return x;
      });
      let crc=0xffffffff;
      for(let i=4;i<chunk.length-4;i++){
        crc=table[(crc^chunk[i])&255]^(crc>>>8);
        if(i%1048576===0)await new Promise(resolve=>setTimeout(resolve,0));
      }
      view.setUint32(chunk.length-4,crc^0xffffffff);
      return new Blob([cover.subarray(0,33),chunk,cover.subarray(33)]);
    }
    function dedupePngCardChunks(bytes){
      if(!bytes||bytes.length<33)return bytes;
      const sig=[137,80,78,71,13,10,26,10];
      for(let i=0;i<8;i++)if(bytes[i]!==sig[i])return bytes;
      const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
      const chunks=[];
      let pos=8,lastChara=-1,lastCcv3=-1,charaCnt=0,ccv3Cnt=0,ended=false;
      while(pos+12<=bytes.length&&chunks.length<4096){
        const len=view.getUint32(pos,false);
        const end=pos+12+len;
        if(end>bytes.length)return bytes;
        const type=String.fromCharCode(bytes[pos+4],bytes[pos+5],bytes[pos+6],bytes[pos+7]);
        let key='';
        if((type==='tEXt'||type==='zTXt'||type==='iTXt')&&len>1){
          let sep=-1;
          const maxSep=Math.min(len,80);
          for(let i=0;i<maxSep;i++){if(bytes[pos+8+i]===0){sep=i;break;}}
          if(sep>0){
            let k='';
            for(let i=0;i<sep;i++)k+=String.fromCharCode(bytes[pos+8+i]);
            key=k.toLowerCase();
            if(key==='chara'){lastChara=chunks.length;charaCnt++;}
            else if(key==='ccv3'){lastCcv3=chunks.length;ccv3Cnt++;}
          }
        }
        chunks.push({start:pos,end,key});
        pos=end;
        if(type==='IEND'){ended=true;break;}
      }
      if(!ended)return bytes;
      if(charaCnt<=1&&ccv3Cnt<=1&&pos===bytes.length)return bytes;
      const kept=chunks.filter((c,i)=>(c.key!=='chara'||i===lastChara)&&(c.key!=='ccv3'||i===lastCcv3));
      let total=8;
      for(const c of kept)total+=c.end-c.start;
      const out=new Uint8Array(total);
      out.set(bytes.subarray(0,8),0);
      let off=8;
      for(const c of kept){
        out.set(bytes.subarray(c.start,c.end),off);
        off+=c.end-c.start;
      }
      return out;
    }
    const load=f=>busy?(queuedFile=f):run(async()=>{
      if(!f||!f.size||f.size>32*1024*1024)throw Error('请选择 32 MB 内的 PNG 或 24 MB 内的 JSON 角色卡。');
      status.textContent='正在读取角色卡…';
      // A minimized window or a throttled WebView may stop producing frames.
      await new Promise(resolve=>{
        const frame=requestAnimationFrame(()=>{clearTimeout(timer);resolve()});
        const timer=setTimeout(()=>{cancelAnimationFrame(frame);resolve()},64);
      });
      check();
      const buf=await f.arrayBuffer();
      const bytes=new Uint8Array(buf);
      const isPng=bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71;
      if(!isPng&&!/\.json$/i.test(f.name)&&f.type!=='application/json'&&!/^\s*\{/.test(new TextDecoder().decode(bytes.subarray(0,128)))){
        throw Error('未识别角色卡，请选择 PNG 原图或酒馆导出的 JSON。');
      }
      const png=await bytesToBase64(isPng?dedupePngCardChunks(bytes):await jsonCardPng(bytes));
      status.textContent='正在写入本机角色与世界书索引…';
      const data=await call('import',{png,view:'settings',importLore:q('[data-lore]').checked});
      await refresh(data.bot);
      return data.reused?'已打开已有角色':'已添加到好友。在顶部选择模型即可聊天。';
    });
    current={dialog,load,friend,close,getBot:()=>bot,syncCardVariables,renderHistory:history,syncStop:syncStopButton,scrollToLatestReplyTop};
    q('[data-delete]').hidden=remote()||!!friend;
    if(q('[data-chub-entry]'))q('[data-chub-entry]').hidden=remote();
    if(remote()){
      if(q('[data-api-form]'))q('[data-api-form]').hidden=true;
      q('.ac-card-library small:last-child').textContent='通过同账号连接电脑。请使用原始 PNG 或 JSON，角色和对话保存在电脑。';
    }
    if(q('[data-game-fs]'))q('[data-game-fs]').onclick=()=>enterGameFullscreen();
    q('[data-close]').onclick=()=>{
      // 前端卡在手机端返回主界面时直接保活隐藏，不调用 history.back()，避免 Chromium/WebView 联合会话历史把 document.write iframe 重置回初始状态
      if(friend&&innerWidth<760&&dialog.querySelector('.ac-card-sandbox-wrap')){
        close();
        if(window.history.state?.chatOpen){
          try{window.history.replaceState({chatOpen:false},'');}catch{}
        }
        return;
      }
      if(friend&&innerWidth<760&&window.history.state?.chatOpen)window.history.back();
      else close();
    };
    pick.onchange=()=>{const f=pick.files[0];pick.value='';if(f)load(f);};
    bots.onchange=()=>run(async()=>show((await call('detail',{id:bots.value,view:'settings'})).bot));
    model.onchange=()=>{
      if(model.value==='@edit'||model.value==='@cloud'){
        model.value=isCloud(bot.model)?'cloud:custom':(managed(bot.model)?bot.model:'');
        syncApiCfgView();q('[data-config]').open=true;q('[data-cloud-endpoint]').focus();return;
      }
      run(async()=>{
        try{return await saveModel(model.value)}
        catch(e){modelMenu();throw e}
      });
    };
    if(q('[data-api-form]'))q('[data-api-form]').oninput=()=>{customChanged=true};
    if(q('[data-probe-models]'))q('[data-probe-models]').onclick=async()=>{
      const btn=q('[data-probe-models]');
      const sel=q('[data-probed-models]');
      const ep=(q('[data-cloud-endpoint]')?.value||'').trim();
      const key=(q('[data-cloud-key]')?.value||'').trim();
      if(!ep){status.textContent='请先填写 API 地址（Base URL）再拉取模型列表';q('[data-cloud-endpoint]')?.focus();return;}
      btn.disabled=true;btn.textContent='拉取中…';
      status.textContent='正在从该接口拉取可用模型列表…';
      try{
        const res=await call('model',{id:bot?.id,probeModels:true,endpoint:ep,apiKey:key});
        const list=Array.isArray(res?.models)?res.models:[];
        if(!list.length)throw Error('未拉取到可用模型');
        sel.replaceChildren(new Option(`已拉取 ${list.length} 个可用模型，点击选择…`,''),...list.map(m=>new Option(m,m)));
        const curModel=(q('[data-cloud-model]')?.value||'').trim();
        if(curModel&&list.includes(curModel))sel.value=curModel;
        else if(!curModel&&q('[data-cloud-model]')){q('[data-cloud-model]').value=list[0];sel.value=list[0];customChanged=true;}
        sel.hidden=false;
        status.textContent=`✅ 已拉取 ${list.length} 个可用模型，选择后点「保存并使用此接口」生效`;
      }catch(err){
        status.textContent=err?.message||'拉取模型列表失败，请检查 API 地址和 Key';
      }finally{
        btn.disabled=false;btn.textContent='🔄 拉取模型';
      }
    };
    if(q('[data-probed-models]'))q('[data-probed-models]').onchange=()=>{
      const val=q('[data-probed-models]').value;
      if(!val)return;
      if(q('[data-cloud-model]'))q('[data-cloud-model]').value=val;
      customChanged=true;
      status.textContent=`已选中模型「${val}」，点「保存并使用此接口」即可启用`;
    };
    q('[data-save-cloud]').onclick=()=>run(()=>saveCloudModel());
    const saveUserName=()=>run(async()=>{
      if(!bot)return;
      const nextName=String(q('[data-user-name]')?.value||'').trim().slice(0,40);
      try{
        if(nextName)localStorage.setItem('ac_role_username_'+bot.id,nextName);
        else localStorage.removeItem('ac_role_username_'+bot.id);
      }catch{}
      const saved=await call('model',{id:bot.id,userName:nextName});
      bot.userName=(saved&&typeof saved.userName==='string')?saved.userName:nextName;
      if(Array.isArray(saved.messages))bot.messages=saved.messages;
      rememberChat({...bot,messages:bot.messages});
      history(bot.messages);
      return bot.userName?`已设置称呼为「${bot.userName}」`:'已恢复默认称呼「你」';
    });
    if(q('[data-save-username]'))q('[data-save-username]').onclick=saveUserName;
    if(q('[data-user-name]'))q('[data-user-name]').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();saveUserName();}};
    if(q('[data-force-zh]'))q('[data-force-zh]').onchange=()=>{
      if(!bot)return;
      const checked=Boolean(q('[data-force-zh]').checked);
      bot.forceZh=checked;
      try{
        if(checked)localStorage.setItem('ac_role_force_zh_'+bot.id,'1');
        else localStorage.removeItem('ac_role_force_zh_'+bot.id);
      }catch{}
      call('model',{id:bot.id,forceZh:checked}).catch(()=>{});
      status.textContent=checked?'已开启「强制简体中文回复」，接下来发消息模型会直接用中文扮演':'已关闭强制中文回复';
    };
    if(q('[data-story-guide]'))q('[data-story-guide]').onchange=()=>{
      if(!bot)return;
      const checked=Boolean(q('[data-story-guide]').checked);
      bot.storyGuide=checked;
      try{localStorage.setItem('ac_role_story_guide_'+bot.id,checked?'1':'0');}catch{}
      call('model',{id:bot.id,storyGuide:checked}).catch(()=>{});
      status.textContent=checked?'已开启剧情引导，下轮回复状态栏下方将给出 3 个剧情方向':'已关闭剧情引导';
    };
    if(q('[data-frontend-ui]'))q('[data-frontend-ui]').onchange=()=>{
      if(!bot)return;
      const checked=Boolean(q('[data-frontend-ui]').checked);
      bot.frontendUi=checked;
      try{localStorage.setItem('ac_role_frontend_ui_'+bot.id,checked?'1':'0');}catch{}
      call('model',{id:bot.id,frontendUi:checked}).catch(()=>{});
      if(Array.isArray(bot.messages))history(bot.messages,{preserveScroll:true});
      status.textContent=checked?'已启用前端卡美化 / 交互面板':'已切换为纯文本模式（关闭前端卡美化）';
    };
    if(q('[data-auto-save]'))q('[data-auto-save]').onchange=()=>{
      if(!bot)return;
      const checked=Boolean(q('[data-auto-save]').checked);
      bot.autoSave=checked;
      try{localStorage.setItem('ac_role_auto_save_'+bot.id,checked?'1':'0');}catch{}
      status.textContent=checked?'已开启每 5 分钟自动存档（独立自动槽位，不覆盖手动存档）':'已关闭自动存档，可随时点顶部「💾 存档」手动保存';
    };
    if(q('[data-scroll-reply-top]'))q('[data-scroll-reply-top]').onchange=()=>{
      if(!bot)return;
      const checked=Boolean(q('[data-scroll-reply-top]').checked);
      bot.scrollReplyTop=checked;
      try{localStorage.setItem('ac_role_scroll_top_'+bot.id,checked?'1':'0');}catch{}
      status.textContent=checked?'已开启「回复完自动定位到新正文顶部」，每轮输出完成后将直接带你从头阅读':'已关闭自动定位到新正文顶部';
    };
    function fmtSaveTime(ts){
      const d=new Date(Number(ts)||Date.now());
      const p=n=>String(n).padStart(2,'0');
      return `${d.getMonth()+1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }
    function buildSaveSig(){
      if(!bot?.id)return '';
      const msgs=Array.isArray(bot.messages)?bot.messages:[];
      // HP 95 → 94, a same-length edit, or switching to an identical opening still matters.
      return JSON.stringify([bot.id,sessionOf(bot),msgs.length,msgs.at(-1)?.content,
        msgs.at(-1)?.swipeIndex,bot.variables,readCardStorage(bot.id)]);
    }
    let lastAutoSaveSig='',autoSaving=false;
    async function performAutoSave(){
      if(autoSaving||isStashed||!alive()||!bot?.id||busy||document.hidden||inFlightChats.has(bot.id))return;
      if(bot.autoSave===false||variableWrites.has(bot.id)||bot.pending)return;
      const sig=buildSaveSig();
      if(!sig||sig===lastAutoSaveSig)return;
      autoSaving=true;
      const targetId=bot.id;
      try{
        const expectedSessionId=sessionOf(bot);
        await request('saves',{id:targetId,expectedSessionId,op:'save',kind:'auto',cardStorage:readCardStorage(targetId)});
        if(bot?.id===targetId&&sessionOf(bot)===expectedSessionId){
          lastAutoSaveSig=sig;
          const now=new Date();
          const hh=String(now.getHours()).padStart(2,'0'),mm=String(now.getMinutes()).padStart(2,'0');
          status.textContent=`💾 已自动存档（${hh}:${mm}）`;
        }
      }catch{if(bot?.id===targetId)status.textContent='自动存档失败，请检查连接后手动存档。';}finally{autoSaving=false;}
    }
    function openSavesModal(){
      if(!bot?.id)return;
      const targetId=bot.id;
      document.getElementById('ac-saves-modal')?.remove();
      const modal=document.createElement('dialog');
      modal.id='ac-saves-modal';
      modal.className='lkb-root';
      modal.innerHTML=`
        <header class="ac-card-bar">
          <h3>💾 存档与读档 · ${bot.name.replace(/[<>&]/g,'')}</h3>
          <button type="button" class="lkb-btn" data-saves-close>关闭</button>
        </header>
        <div class="ac-saves-bar">
          <input class="lkb-input" data-save-note maxlength="48" placeholder="输入存档备注（如：进入第二章前 / 捏完人后）…" autocomplete="off">
          <button type="button" class="lkb-btn primary" data-save-now>💾 手动存档</button>
        </div>
        <div class="ac-saves-hint">
          <span class="ac-saves-auto-dot${bot.autoSave===false?' is-off':''}">${bot.autoSave===false?'自动存档已关闭':'每 5 分钟自动存档（独立槽位）'}</span>
          <span data-saves-status>正在读取存档列表…</span>
        </div>
        <div class="ac-saves-list" data-saves-list></div>`;
      const host=gameFs?document.body:dialog;
      host.append(modal);
      const mq=s=>modal.querySelector(s);
      const closeM=()=>{if(modal.open)modal.close();modal.remove();};
      mq('[data-saves-close]').onclick=closeM;
      modal.oncancel=e=>{e.preventDefault();closeM();};
      const renderList=(list)=>{
        const box=mq('[data-saves-list]');
        if(!Array.isArray(list)||!list.length){
          box.innerHTML='<div class="ac-saves-empty">还没有存档，点上方「💾 手动存档」即可保存当前对话、变量与前端卡进度。</div>';
          return;
        }
        box.replaceChildren(...list.map(s=>{
          const item=document.createElement('div');
          item.className='ac-save-item'+(s.kind==='auto'?' is-auto':'');
          const info=document.createElement('div');
          info.className='ac-save-info';
          const titleRow=document.createElement('div');
          titleRow.className='ac-save-head';
          const badge=document.createElement('span');
          badge.className='ac-save-badge'+(s.kind==='auto'?' is-auto':'');
          badge.textContent=s.kind==='auto'?'🕒 自动':'📌 手动';
          const cleanName=String(s.name||'').replace(/^(?:每\s*5\s*分钟)?自动存档\s*[·:：-]?\s*/,'').replace(/^手动存档\s*[·:：-]?\s*/,'').trim()
            || (s.kind==='auto'?'自动备份槽位':`第 ${s.messageCount||0} 条进度`);
          const nameEl=document.createElement('strong');
          nameEl.textContent=cleanName;
          const timeEl=document.createElement('time');
          timeEl.className='ac-save-time';
          timeEl.textContent=fmtSaveTime(s.savedAt);
          titleRow.append(badge,nameEl,timeEl);
          const meta=document.createElement('div');
          meta.className='ac-save-meta';
          meta.textContent=`${s.messageCount||0} 条消息${s.varCount?` · ${s.varCount} 项变量`:''}${s.storageCount?` · ${s.storageCount} 项本地数据`:''}`;
          const prev=document.createElement('div');
          prev.className='ac-save-preview';
          prev.textContent=s.preview||'无剧情预览';
          info.append(titleRow,meta,prev);
          const acts=document.createElement('div');
          acts.className='ac-save-acts';
          const loadBtn=document.createElement('button');
          loadBtn.type='button';loadBtn.className='lkb-btn primary';loadBtn.textContent='读取';
          loadBtn.onclick=async()=>{
            if(!confirm(`确定读取存档「${s.name}」（${fmtSaveTime(s.savedAt)}）吗？当前未保存的进度将被覆盖。`))return;
            loadBtn.disabled=true;loadBtn.textContent='读取中…';
            mq('[data-saves-status]').textContent='正在恢复存档…';
            try{
              // 若正在生成回复，先中止旧生成，防止旧回复晚到污染读档后的时间线
              const pending=inFlightChats.get(targetId);
              if(pending){
                pending.aborted=true;pending.stopMobileStream();pending.ctrl.abort();
                releaseTurn(targetId,pending);
                try{await call('chat',{id:targetId,abort:true,turnId:pending.turnId});}catch{}
              }
              const wasFs=Boolean(gameFs);
              const expectedSessionId=sessionOf(bot);
              await flushVariables(targetId);
              const res=await call('saves',{id:targetId,expectedSessionId,op:'load',slotId:s.id});
              if(res.cardStorage&&typeof res.cardStorage==='object'){
                try{
                  if(Object.keys(res.cardStorage).length)localStorage.setItem('ac_card_store_'+targetId,JSON.stringify(res.cardStorage));
                  else localStorage.removeItem('ac_card_store_'+targetId);
                }catch{}
              }
              if(res.bot&&bot?.id===targetId){
                if(wasFs)exitGameFullscreen();
                bot.messages=Array.isArray(res.bot.messages)?res.bot.messages:[];
                bot.variables=res.bot.variables&&typeof res.bot.variables==='object'?res.bot.variables:{};
                bot.more=Boolean(res.bot.more);
                if(Array.isArray(res.bot.sessions))bot.sessions=res.bot.sessions;
                if(res.bot.activeSessionId)bot.activeSessionId=res.bot.activeSessionId;
                bot.greetingsCount=res.bot.greetingsCount;
                bot.greetingIndex=res.bot.greetingIndex;
                lastSync=null;
                q('[data-earlier]').hidden=!bot.more;
                renderSessionMenu();
                rememberChat({...bot,messages:bot.messages});
                history(bot.messages,{restore:true});
                if(wasFs){
                  const restoredStage=pickFullscreenWrap();
                  if(restoredStage)enterGameFullscreen(restoredStage);
                }
              }
              lastAutoSaveSig=buildSaveSig();
              closeM();
              status.textContent=`✅ 已读档回到「${s.name}」（共 ${bot?.messages?.length||0} 条，后续分支已彻底清空）`;
            }catch(err){
              loadBtn.disabled=false;loadBtn.textContent='读取';
              mq('[data-saves-status]').textContent=err?.message||'读取存档失败';
            }
          };
          const delBtn=document.createElement('button');
          delBtn.type='button';delBtn.className='lkb-btn danger';delBtn.textContent='删';
          delBtn.onclick=async()=>{
            if(!confirm(`删除存档「${s.name}」？`))return;
            delBtn.disabled=true;
            try{
              const res=await call('saves',{id:targetId,op:'delete',slotId:s.id});
              renderList(res.saves||[]);
              mq('[data-saves-status]').textContent='已删除存档';
            }catch(err){
              delBtn.disabled=false;
              mq('[data-saves-status]').textContent=err?.message||'删除失败';
            }
          };
          acts.append(loadBtn,delBtn);
          item.append(info,acts);
          return item;
        }));
      };
      const doManualSave=async()=>{
        const btn=mq('[data-save-now]');
        const note=mq('[data-save-note]').value.trim();
        btn.disabled=true;btn.textContent='保存中…';
        mq('[data-saves-status]').textContent='正在写入存档…';
        try{
          const expectedSessionId=sessionOf(bot);
          await flushVariables(targetId);
          const sig=buildSaveSig();
          const res=await call('saves',{id:targetId,expectedSessionId,op:'save',kind:'manual',name:note,cardStorage:readCardStorage(targetId)});
          mq('[data-save-note]').value='';
          lastAutoSaveSig=sig;
          renderList(res.saves||[]);
          mq('[data-saves-status]').textContent=`✅ 已保存「${res.saved?.name||'手动存档'}」`;
          status.textContent=`💾 已手动存档「${res.saved?.name||'手动存档'}」`;
        }catch(err){
          mq('[data-saves-status]').textContent=err?.message||'存档失败';
        }finally{
          btn.disabled=false;btn.textContent='💾 手动存档';
        }
      };
      mq('[data-save-now]').onclick=doManualSave;
      mq('[data-save-note]').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();doManualSave();}};
      modal.showModal();
      call('saves',{id:targetId,op:'list'}).then(res=>{
        const list=res.saves||[];
        mq('[data-saves-status]').textContent=`共 ${list.length} 个存档（最多保留 1 个自动 + 10 个手动）`;
        renderList(list);
      }).catch(err=>{
        mq('[data-saves-status]').textContent=err?.message||'加载存档列表失败';
      });
    }
    if(q('[data-open-saves]'))q('[data-open-saves]').onclick=openSavesModal;

    // 三个角色开关的悬停 / 点击对比图预览浮层（纯矢量 DOM 模拟真实效果，暗/浅主题自适应）
    const TOGGLE_PREVIEWS={
      forceZh:{
        title:'强制角色用简体中文回复 · 效果对比',
        off:`<div class="ac-pv-bubble"><div class="ac-pv-role">Alice（英文原卡）</div><div class="ac-pv-txt"><em>*She tilts her head softly.*</em><br>"Welcome back, traveler. Did you bring the starlight crystal?"</div></div>`,
        on:`<div class="ac-pv-bubble is-on"><div class="ac-pv-role">Alice（强制简中）</div><div class="ac-pv-txt"><em>*她微微歪头，眼底泛起柔和笑意。*</em><br>「欢迎回来，旅人。星辉水晶带来了吗？」</div></div>`,
        note:'适合导入英文原卡但想全程中文对话的场景；中文原卡无需开启。',
      },
      storyGuide:{
        title:'开启剧情引导 · 效果对比',
        off:`<div class="ac-pv-bubble"><div class="ac-pv-txt">她轻轻合上手中的古书，望向窗外渐暗的天色。</div><div class="ac-pv-stat">📊 状态栏 · 好感 62 · 地点：星象塔</div><div class="ac-pv-empty">（回复到此结束，需自行构思下一句）</div></div>`,
        on:`<div class="ac-pv-bubble is-on"><div class="ac-pv-txt">她轻轻合上手中的古书，望向窗外渐暗的天色。</div><div class="ac-pv-stat">📊 状态栏 · 好感 62 · 地点：星象塔</div><div class="ac-pv-guide"><div class="ac-pv-guide-hd">🧭 下一步剧情方向</div><div class="ac-pv-opt">1. 顺着她的目光询问天色异象</div><div class="ac-pv-opt">2. 借机翻看桌上的星象手记</div><div class="ac-pv-opt">3. 泡一壶热茶缓和沉默的气氛</div></div></div>`,
        note:'会在状态栏下方生成 3 个可点击的剧情方向，卡文时一点即可推进。',
      },
      frontendUi:{
        title:'前端卡美化 / 交互面板 · 效果对比',
        off:`<div class="ac-pv-bubble"><div class="ac-pv-code">&lt;status&gt;<br>HP: 100/100 | MP: 80/100<br>好感度: ★★★☆☆ (68)<br>[探索星图] [赠送礼物]<br>&lt;/status&gt;</div></div>`,
        on:`<div class="ac-pv-panel"><div class="ac-pv-panel-hd"><span>✦ 星界状态面板</span><span class="ac-pv-badge">好感 68</span></div><div class="ac-pv-bar-row"><span>HP</span><div class="ac-pv-bar"><i style="width:100%"></i></div><b>100</b></div><div class="ac-pv-bar-row"><span>MP</span><div class="ac-pv-bar is-mp"><i style="width:80%"></i></div><b>80</b></div><div class="ac-pv-btns"><span>⚔️ 探索星图</span><span>🎁 赠送礼物</span></div></div>`,
        note:'开启后在安全沙箱内渲染卡片自带的 HTML/Vue 游戏界面与状态栏；关闭则回退纯文本。',
      },
    };
    const previewPop=document.createElement('div');
    previewPop.className='ac-toggle-preview-pop';
    previewPop.hidden=true;
    previewPop.setAttribute('role','tooltip');
    dialog.append(previewPop);
    let previewKey='',previewPinned=false,previewHideTimer=null;
    const hideTogglePreview=()=>{
      clearTimeout(previewHideTimer);
      previewKey='';previewPinned=false;
      previewPop.hidden=true;
    };
    const showTogglePreview=(key,anchorEl,pin=false)=>{
      const cfg=TOGGLE_PREVIEWS[key];
      if(!cfg||!anchorEl?.isConnected)return;
      clearTimeout(previewHideTimer);
      previewKey=key;
      if(pin)previewPinned=true;
      previewPop.innerHTML=`
        <div class="ac-pv-title">${cfg.title}</div>
        <div class="ac-pv-grid">
          <div class="ac-pv-col"><div class="ac-pv-tag is-off">关闭效果</div>${cfg.off}</div>
          <div class="ac-pv-col"><div class="ac-pv-tag is-on">开启效果</div>${cfg.on}</div>
        </div>
        <div class="ac-pv-note">${cfg.note}</div>`;
      previewPop.hidden=false;
      const r=anchorEl.getBoundingClientRect();
      const vw=window.innerWidth||1024,vh=window.innerHeight||768;
      const pw=Math.min(480,Math.max(280,vw-24));
      previewPop.style.width=pw+'px';
      const ph=previewPop.offsetHeight||210;
      let left=r.right+12;
      let top=r.top-12;
      if(left+pw>vw-12){
        left=Math.max(12,Math.min(vw-pw-12,r.left));
        top=r.bottom+8;
        if(top+ph>vh-12)top=Math.max(12,r.top-ph-8);
      }else{
        top=Math.max(12,Math.min(vh-ph-12,top));
      }
      previewPop.style.left=Math.round(left)+'px';
      previewPop.style.top=Math.round(top)+'px';
    };
    dialog.querySelectorAll('[data-toggle-preview]').forEach(row=>{
      const key=row.dataset.togglePreview;
      row.addEventListener('mouseenter',()=>{if(!previewPinned)showTogglePreview(key,row,false);});
      row.addEventListener('mouseleave',()=>{
        if(previewPinned)return;
        previewHideTimer=setTimeout(hideTogglePreview,90);
      });
      row.addEventListener('focusin',()=>{if(!previewPinned)showTogglePreview(key,row,false);});
      row.addEventListener('focusout',()=>{if(!previewPinned)hideTogglePreview();});
      const pill=row.querySelector('[data-preview-trigger]');
      if(pill){
        pill.addEventListener('click',e=>{
          e.preventDefault();e.stopPropagation();
          if(previewPinned&&previewKey===key){hideTogglePreview();return;}
          showTogglePreview(key,row,true);
        });
      }
    });
    q('#ac-role-controls')?.addEventListener('scroll',hideTogglePreview,{passive:true});
    dialog.addEventListener('pointerdown',e=>{
      if(!previewPop.hidden&&!e.target.closest('[data-preview-trigger],.ac-toggle-preview-pop'))hideTogglePreview();
    });

    const HAS_CJK=/[\u4e00-\u9fff]/;
    const isCjkCard=(item)=>HAS_CJK.test(String(item?.name||''))||HAS_CJK.test(String(item?.tagline||''));
    function normalizeTwoSeg(raw,allowPct=false){
      const parts=String(raw||'').trim().replace(/^\/+|\/+$/g,'').split('/').filter(Boolean);
      if(parts.length!==2)return '';
      const pat=allowPct?/^[A-Za-z0-9_.-]+(?:%[0-9A-Fa-f]{2}[A-Za-z0-9_.-]*)*$/:/^[A-Za-z0-9_.-]+$/;
      for(const p of parts){
        if(!p||p.includes('..')||!(allowPct?/^[A-Za-z0-9._%-]{1,140}$/.test(p):pat.test(p)))return '';
      }
      return `${parts[0]}/${parts[1]}`;
    }
    function parseCommunityRef(raw,defaultSource='chub'){
      const text=String(raw||'').trim();
      if(!text)return null;
      if(/^https?:\/\//i.test(text)){
        let u;try{u=new URL(text);}catch{return null;}
        const host=u.hostname.toLowerCase();
        const parts=u.pathname.replace(/^\/+|\/+$/g,'').split('/').filter(Boolean);
        if(['chub.ai','www.chub.ai','characterhub.org','www.characterhub.org'].includes(host)){
          const idx=parts[0]==='characters'?1:0;
          if(parts.length-idx<2)return null;
          const fp=normalizeTwoSeg(`${parts[idx]}/${parts[idx+1]}`,false);
          return fp?{source:'chub',fullPath:fp,pngUrl:''}:null;
        }
        if(['character-tavern.com','www.character-tavern.com'].includes(host)){
          const idx=parts[0]==='character'?1:0;
          if(parts.length-idx<2)return null;
          const fp=normalizeTwoSeg(`${parts[idx]}/${parts[idx+1]}`,true);
          return fp?{source:'character-tavern',fullPath:fp,pngUrl:''}:null;
        }
        if(host==='ct-cards.storage.character-tavern.com'&&parts.length===2&&/\.png$/i.test(parts[1])){
          const fp=normalizeTwoSeg(`${parts[0]}/${parts[1].replace(/\.png$/i,'')}`,true);
          return fp?{source:'character-tavern',fullPath:fp,pngUrl:`https://ct-cards.storage.character-tavern.com/${fp}.png`}:null;
        }
        return null;
      }
      const cleaned=text.replace(/^\/+|\/+$/g,'').replace(/^(?:characters|character)\//,'');
      const allowPct=defaultSource==='character-tavern';
      const fp=normalizeTwoSeg(cleaned,allowPct);
      return fp?{source:allowPct?'character-tavern':'chub',fullPath:fp,pngUrl:''}:null;
    }
    async function fetchChubDirectPage({query='',topics='',page=1,sort='download_count',nsfw=false,first=18}={}){
      const safeSort=['download_count','star_count','rating','created_at','last_activity_at'].includes(sort)?sort:'download_count';
      const u=new URL('https://gateway.chub.ai/search');
      u.searchParams.set('namespace','characters');
      u.searchParams.set('first',String(Math.min(24,Math.max(1,Number(first)||18))));
      u.searchParams.set('page',String(Math.max(1,Number(page)||1)));
      u.searchParams.set('sort',safeSort);
      u.searchParams.set('nsfw',nsfw?'true':'false');
      u.searchParams.set('nsfl','false');
      if(query)u.searchParams.set('search',query);
      if(topics)u.searchParams.set('topics',topics);
      const r=await fetch(u.toString(),{headers:{Accept:'application/json'}});
      if(!r.ok)throw new Error(`Chub.ai 返回 ${r.status}`);
      const payload=await r.json().catch(()=>({}));
      const nodes=Array.isArray(payload?.data?.nodes)?payload.data.nodes:[];
      return {
        total:Number(payload?.data?.count||nodes.length)||0,
        items:nodes.map(n=>{
          const fp=String(n.fullPath||'').trim();
          const author=fp.includes('/')?fp.split('/')[0]:'';
          return {
            id:String(n.id||fp),
            source:'chub',
            name:String(n.name||'未命名角色').trim(),
            fullPath:fp,
            author,
            tagline:String(n.tagline||n.description||'').replace(/\s+/g,' ').trim().slice(0,180),
            topics:Array.isArray(n.topics)?n.topics.slice(0,6).map(t=>String(t)):[],
            avatarUrl:String(n.avatar_url||n.max_res_url||(fp?`https://avatars.charhub.io/avatars/${fp}/chara_card_v2.png`:'')),
            pngUrl:fp?`https://avatars.charhub.io/avatars/${fp}/chara_card_v2.png`:'',
            starCount:Number(n.starCount||0)||0,
            nTokens:Number(n.nTokens||0)||0,
            rating:Number(n.rating||0)||0,
            sourceUrl:fp?`https://chub.ai/characters/${fp}`:'https://chub.ai',
          };
        }).filter(x=>x.fullPath),
      };
    }
    const FRONTEND_TOPIC_RE=/^(?:html|css|stscript|scripted|mvu|frontend|ui|gui|hud|status[\s_-]*bar|game[\s_-]*system|regex|interactive[\s_-]*ui|前端|前端卡|状态栏|美化|界面|小游戏|互动面板|变量)$/i;
    const FRONTEND_TEXT_RE=/(?:前端卡|前端美化|前端界面|带前端|含前端|状态栏|互动面板|可视化面板|UI美化|界面美化|仪表盘|MVU|STScript|HTML[\s/]*CSS|HTML界面|HTML状态栏|JS面板|小游戏|三消|战棋|内置游戏|Status\s*Bar|Interactive\s*UI|Game\s*System)/i;
    const isFrontendCardItem=(it)=>{
      if(!it||typeof it!=='object')return false;
      if(it.cardType==='frontend')return true;
      if(Array.isArray(it.topics)&&it.topics.some(t=>FRONTEND_TOPIC_RE.test(String(t||'').trim())))return true;
      return FRONTEND_TEXT_RE.test(`${it.name||''}\n${it.tagline||''}`);
    };
    const tagCardItem=(it)=>({...it,cardType:isFrontendCardItem(it)?'frontend':'text'});
    async function searchChubDirect({query='',page=1,sort='download_count',nsfw=false,limit=18,langMode='zh_prefer',cardType='all'}={}){
      const q=String(query||'').trim();
      const first=Math.min(24,Math.max(1,Number(limit)||18));
      const dedupe=(lists)=>{
        const out=[],seen=new Set();
        for(const arr of lists)for(const raw of arr||[]){
          if(!raw?.fullPath||seen.has(raw.fullPath))continue;
          seen.add(raw.fullPath);
          const it=tagCardItem(raw);
          if(cardType==='text'&&it.cardType==='frontend')continue;
          out.push(it);
        }
        return out;
      };
      if(cardType==='frontend'){
        const split=Math.max(6,Math.min(12,Math.ceil(first*0.6)));
        if(!q){
          const jobs=[
            fetchChubDirectPage({query:'前端',page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})),
            fetchChubDirectPage({query:'状态栏',page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})),
          ];
          if(langMode!=='zh_only'){
            jobs.push(fetchChubDirectPage({topics:'STScript',page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})));
            jobs.push(fetchChubDirectPage({topics:'html',page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})));
          }
          const results=await Promise.all(jobs);
          let items=dedupe(results.map(r=>r.items.map(it=>({...it,cardType:'frontend'}))));
          if(langMode==='zh_only')items=items.filter(isCjkCard);
          else if(langMode==='zh_prefer')items=[...items.filter(isCjkCard),...items.filter(x=>!isCjkCard(x))];
          return{
            total:Math.max(items.length,results.reduce((s,r)=>s+(r.total||0),0)),
            hasMore:results.some(r=>r.items.length>=split),
            items:items.slice(0,first),
          };
        }
        const [qR,feR]=await Promise.all([
          fetchChubDirectPage({query:q,page,sort,nsfw,first}),
          FRONTEND_TEXT_RE.test(q)?Promise.resolve({total:0,items:[]}):fetchChubDirectPage({query:`${q} 前端`,page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})),
        ]);
        let items=dedupe([qR.items.filter(isFrontendCardItem),feR.items.map(it=>({...it,cardType:'frontend'}))]);
        if(langMode==='zh_only')items=items.filter(isCjkCard);
        else if(langMode==='zh_prefer')items=[...items.filter(isCjkCard),...items.filter(x=>!isCjkCard(x))];
        return{total:items.length,hasMore:qR.items.length>=first||feR.items.length>=split,items:items.slice(0,first)};
      }
      if(!q&&langMode==='zh_prefer'){
        const split=Math.max(6,Math.min(12,Math.ceil(first*0.67)));
        const [zhR,animeR]=await Promise.all([
          fetchChubDirectPage({query:'的',page,sort,nsfw,first:split}),
          fetchChubDirectPage({topics:'Anime',page,sort,nsfw,first:split}).catch(()=>({total:0,items:[]})),
        ]);
        const merged=dedupe([zhR.items.filter(isCjkCard),animeR.items,zhR.items]);
        const ranked=[...merged.filter(isCjkCard),...merged.filter(x=>!isCjkCard(x))].slice(0,first);
        return{total:(zhR.total||0)+(animeR.total||0),hasMore:zhR.items.length>=split||animeR.items.length>=split,items:ranked};
      }
      const effQ=(!q&&langMode==='zh_only')?'的':q;
      const res=await fetchChubDirectPage({query:effQ,page,sort,nsfw,first});
      let items=dedupe([res.items]);
      if(langMode==='zh_only')items=items.filter(isCjkCard);
      else if(langMode==='zh_prefer')items=[...items.filter(isCjkCard),...items.filter(x=>!isCjkCard(x))];
      return{
        total:(langMode==='zh_only'||cardType!=='all')&&res.items.length>items.length?items.length:res.total,
        hasMore:res.items.length>=first,
        items,
      };
    }
    async function importCommunityCard(rawInput,importLore){
      const ref=typeof rawInput==='object'&&rawInput?.fullPath
        ? {source:rawInput.source||'chub',fullPath:rawInput.fullPath,pngUrl:rawInput.pngUrl||''}
        : parseCommunityRef(rawInput);
      if(!ref)throw new Error('请输入有效的 Chub.ai 或 Character Tavern 角色链接（例如 https://chub.ai/characters/作者/角色名）');
      const siteLabel=ref.source==='character-tavern'?'Character Tavern':'Chub.ai';
      try{
        return await call('import',{
          communityUrl:typeof rawInput==='string'?rawInput.trim():'',
          chubPath:ref.source==='chub'?ref.fullPath:'',
          source:ref.source,
          fullPath:ref.fullPath,
          pngUrl:ref.pngUrl||'',
          view:'settings',
          importLore,
        });
      }catch(err){
        const m=String(err?.message||'');
        if(!/未知|404|不可用|PNG|原图|未提供|not found/i.test(m))throw err;
      }
      const directPng=ref.source==='character-tavern'
        ? (ref.pngUrl||`https://ct-cards.storage.character-tavern.com/${ref.fullPath}.png`)
        : `https://avatars.charhub.io/avatars/${ref.fullPath}/chara_card_v2.png`;
      const r=await fetch(directPng);
      if(!r.ok)throw new Error(`无法下载 ${siteLabel} 角色卡（HTTP ${r.status}），可点原站手动下载 PNG`);
      const buf=await r.arrayBuffer();
      if(buf.byteLength<64||buf.byteLength>32*1024*1024)throw new Error('角色卡文件超过 32 MB 或大小异常，请从原站手动下载 PNG');
      const bytes=new Uint8Array(buf);
      if(bytes[0]!==0x89||bytes[1]!==0x50||bytes[2]!==0x4e||bytes[3]!==0x47)throw new Error('下载到的不是 PNG 角色卡，请从原站手动下载 V2 PNG');
      const png=bytesToBase64(dedupePngCardChunks(bytes));
      return await call('import',{png,view:'settings',importLore});
    }

    const importByCommunityUrl=(rawUrl)=>run(async()=>{
      const ref=parseCommunityRef(rawUrl);
      const label=ref?.source==='character-tavern'?'Character Tavern':'Chub.ai';
      status.textContent=`正在从 ${label} 下载并导入原卡…`;
      const data=await importCommunityCard(rawUrl,q('[data-lore]').checked);
      await refresh(data.bot);
      return data.reused?'已打开已有角色':`已从 ${label} 导入角色卡，选择模型即可聊天`;
    });
    if(q('[data-import-chub-url]')){
      const doUrlImport=()=>{
        const u=String(q('[data-chub-url]')?.value||'').trim();
        if(!u){status.textContent='请先粘贴 Chub.ai 或 Character Tavern 角色链接';return;}
        importByCommunityUrl(u).then(()=>{if(q('[data-chub-url]'))q('[data-chub-url]').value='';});
      };
      q('[data-import-chub-url]').onclick=doUrlImport;
      q('[data-chub-url]').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();doUrlImport();}};
    }
    function openChubModal(){
      document.getElementById('ac-chub-modal')?.remove();
      const modal=document.createElement('dialog');
      modal.id='ac-chub-modal';
      modal.className='lkb-root ac-chub-modal';
      let autoZh=false,source='chub',langMode='zh_prefer',cardType='all';
      try{
        autoZh=localStorage.getItem('ac_chub_auto_zh')==='1';
        const s=localStorage.getItem('ac_community_src');
        if(s==='character-tavern'||s==='chub')source=s;
        const l=localStorage.getItem('ac_community_lang');
        if(l==='zh_only'||l==='zh_prefer'||l==='all')langMode=l;
        const t=localStorage.getItem('ac_community_card_type');
        if(t==='all'||t==='frontend'||t==='text')cardType=t;
      }catch{}
      modal.innerHTML=`
        <header class="ac-card-bar">
          <h3 data-chub-title>🌐 社区搜卡 · Chub.ai</h3>
          <div class="ac-chub-head-acts">
            <button type="button" class="lkb-btn${autoZh?' primary':''}" data-chub-zh title="自动翻译非中文卡片的标题、简介与开场白">${autoZh?'🌐 译文辅助：开':'🌐 译文辅助'}</button>
            <button type="button" class="lkb-btn" data-chub-close>关闭</button>
          </div>
        </header>
        <div class="ac-chub-toolbar" data-chub-toolbar>
          <select class="lkb-input" data-chub-source aria-label="社区数据源">
            <option value="chub">Chub.ai</option>
            <option value="character-tavern">Character Tavern (日系/中文)</option>
          </select>
          <select class="lkb-input" data-chub-type aria-label="卡片类型">
            <option value="all">全部类型</option>
            <option value="frontend">🎨 前端卡（界面/状态栏）</option>
            <option value="text">📝 文本卡（纯对话）</option>
          </select>
          <select class="lkb-input" data-chub-lang aria-label="语言与审美筛选">
            <option value="zh_prefer">优先中文 / 二次元</option>
            <option value="zh_only">只看中文原卡</option>
            <option value="all">全部语言</option>
          </select>
          <input class="lkb-input" data-chub-q placeholder="搜角色名 / 作品 / 标签（搜中文直出中文原卡）…" autocomplete="off">
          <select class="lkb-input" data-chub-sort>
            <option value="download_count">热门下载</option>
            <option value="star_count">最多收藏</option>
            <option value="rating">最高评分</option>
            <option value="created_at">最新发布</option>
          </select>
          <label class="ac-chub-nsfw"><input type="checkbox" data-chub-nsfw> 显示 NSFW</label>
          <button type="button" class="lkb-btn primary" data-chub-go>搜索</button>
        </div>
        <div class="ac-chub-status" data-chub-status>正在加载社区角色库…</div>
        <div class="ac-chub-grid" data-chub-grid></div>
        <div class="ac-chub-detail" data-chub-detail hidden></div>
        <footer class="ac-chub-foot" data-chub-foot>
          <small>中文词默认直搜中文原卡；切至「全部语言」并开译文辅助时可自动译英搜外文库。RisuRealm / 类脑请在浏览器下载 PNG 原图后拖入。</small>
          <div class="ac-chub-pager">
            <button type="button" class="lkb-btn" data-chub-prev disabled>上一页</button>
            <span data-chub-page>第 1 页</span>
            <button type="button" class="lkb-btn" data-chub-next disabled>下一页</button>
          </div>
        </footer>`;
      document.body.append(modal);
      const mq=s=>modal.querySelector(s);
      const srcSel=mq('[data-chub-source]');
      const typeSel=mq('[data-chub-type]');
      const langSel=mq('[data-chub-lang]');
      srcSel.value=source;
      typeSel.value=cardType;
      langSel.value=langMode;
      const syncSourceUi=()=>{
        source=srcSel.value==='character-tavern'?'character-tavern':'chub';
        cardType=['all','frontend','text'].includes(typeSel.value)?typeSel.value:'all';
        langMode=['zh_only','zh_prefer','all'].includes(langSel.value)?langSel.value:'zh_prefer';
        mq('[data-chub-title]').textContent=source==='character-tavern'
          ? '🌐 社区搜卡 · Character Tavern（日系 / 中文）'
          : '🌐 社区搜卡 · Chub.ai（直连卡库）';
        const nsfwWrap=mq('.ac-chub-nsfw');
        if(nsfwWrap)nsfwWrap.hidden=source==='character-tavern';
      };
      syncSourceUi();
      let page=1,loadingChub=false,currentItems=[],activeDetailItem=null,zhRunToken=0;
      const closeM=()=>{zhRunToken++;if(modal.open)modal.close();modal.remove();};
      mq('[data-chub-close]').onclick=closeM;
      modal.oncancel=e=>{
        e.preventDefault();
        if(activeDetailItem){exitDetail();return;}
        closeM();
      };
      async function googleTrans(text,sl='auto',tl='zh-CN'){
        const r=await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=`+encodeURIComponent(text));
        if(!r.ok)throw new Error('HTTP '+r.status);
        const j=await r.json();
        return Array.isArray(j?.[0])?j[0].map(x=>x?.[0]||'').join(''):text;
      }
      async function ensureZhBatch(rawList){
        const uniq=[...new Set(rawList.map(s=>String(s||'').trim()).filter(s=>s&&!HAS_CJK.test(s)&&!chubZhCache.has(s)&&!/^[\d\s\W]+$/.test(s)))];
        if(!uniq.length)return;
        const SEP=' ||| ';
        const batches=[];
        let cur=[],curLen=0;
        for(const s of uniq){
          const clipped=s.slice(0,900);
          if(cur.length&&(curLen+clipped.length+SEP.length>1200||cur.length>=14)){
            batches.push(cur);cur=[];curLen=0;
          }
          cur.push(s);curLen+=clipped.length+SEP.length;
        }
        if(cur.length)batches.push(cur);
        for(const batch of batches){
          if(!modal.isConnected)return;
          try{
            const joined=batch.map(s=>s.slice(0,900).replace(/\r?\n+/g,' ')).join(SEP);
            const res=await googleTrans(joined,'auto','zh-CN');
            const parts=res.split(/\s*\|\|\|\s*/);
            if(parts.length===batch.length){
              batch.forEach((orig,i)=>chubZhCache.set(orig,(parts[i]||orig).trim()));
            }else{
              await Promise.all(batch.map(async orig=>{
                try{chubZhCache.set(orig,(await googleTrans(orig.slice(0,900),'auto','zh-CN')).trim());}
                catch{chubZhCache.set(orig,orig);}
              }));
            }
          }catch{
            // ignore transient network error
          }
        }
      }
      const tx=s=>{const k=String(s||'').trim();return (autoZh&&k&&!HAS_CJK.test(k)&&chubZhCache.has(k))?chubZhCache.get(k):s;};
      async function doImportItem(item,btn){
        btn.disabled=true;btn.textContent='导入中…';
        try{
          const data=await importCommunityCard(item,q('[data-lore]').checked);
          closeM();
          await refresh(data.bot);
          const siteName=item.source==='character-tavern'?'Character Tavern':'Chub.ai';
          status.textContent=data.reused?'已打开已有角色':`已从 ${siteName} 导入「${item.name}」，选择模型即可聊天`;
        }catch(err){
          btn.disabled=false;btn.textContent='一键导入';
          mq('[data-chub-status]').textContent=err?.message||'导入失败，可点原站手动下载 PNG 拖入';
        }
      }
      function exitDetail(){
        activeDetailItem=null;
        mq('[data-chub-detail]').hidden=true;
        mq('[data-chub-grid]').hidden=false;
        mq('[data-chub-foot]').hidden=false;
        mq('[data-chub-toolbar]').hidden=false;
        renderGrid();
      }
      async function openDetail(item){
        activeDetailItem=item;
        mq('[data-chub-grid]').hidden=true;
        mq('[data-chub-foot]').hidden=true;
        mq('[data-chub-toolbar]').hidden=true;
        const box=mq('[data-chub-detail]');
        box.hidden=false;
        const detailKey=`${item.source||'chub'}:${item.fullPath}`;
        const renderDetailBody=(detailNode)=>{
          if(activeDetailItem!==item||!modal.isConnected)return;
          const coverSrc=detailNode?.max_res_url||detailNode?.avatar_url||item.avatarUrl||'';
          const fullDesc=String(detailNode?.description||'').trim();
          const fullTagline=String(detailNode?.tagline||item.tagline||'').trim();
          const firstMsg=String(detailNode?.definition?.first_message||'').trim();
          const altCount=Array.isArray(detailNode?.definition?.alternate_greetings)?detailNode.definition.alternate_greetings.length:0;
          const topics=Array.isArray(detailNode?.topics)&&detailNode.topics.length?detailNode.topics:(item.topics||[]);
          const ratingTxt=detailNode?.rating?` · ⭐ ${Number(detailNode.rating).toFixed(1)}`:'';
          const bookTxt=detailNode?.bookCount?` · 📚 世界书 ${detailNode.bookCount} 条`:'';
          const starTxt=item.starCount?` · ★${item.starCount}`:'';
          box.innerHTML='';
          const top=document.createElement('div');
          top.className='ac-chub-detail-top';
          const backBtn=document.createElement('button');
          backBtn.type='button';backBtn.className='lkb-btn';backBtn.textContent='← 返回列表';
          backBtn.onclick=exitDetail;
          const topRight=document.createElement('div');
          topRight.className='ac-chub-head-acts';
          const link=document.createElement('a');
          link.className='lkb-btn';link.href=item.sourceUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='查看原站 ↗';
          const impBtn=document.createElement('button');
          impBtn.type='button';impBtn.className='lkb-btn primary';impBtn.textContent='一键导入';
          impBtn.onclick=()=>doImportItem(item,impBtn);
          topRight.append(link,impBtn);
          top.append(backBtn,topRight);

          const body=document.createElement('div');
          body.className='ac-chub-detail-body';
          const left=document.createElement('div');
          left.className='ac-chub-detail-cover';
          if(coverSrc){
            const img=document.createElement('img');
            img.src=coverSrc;img.alt=item.name;img.referrerPolicy='no-referrer';
            left.append(img);
          }
          const right=document.createElement('div');
          right.className='ac-chub-detail-info';
          const h4=document.createElement('h4');h4.textContent=tx(item.name);
          const meta=document.createElement('div');
          meta.className='ac-chub-detail-meta';
          meta.textContent=`@${item.author}${starTxt}${item.nTokens?` · ${item.nTokens} tok`:''}${ratingTxt}${altCount?` · ${altCount+1} 条开场白`:''}${bookTxt}`;
          const tagsEl=document.createElement('div');tagsEl.className='ac-chub-tags';
          topics.slice(0,12).forEach(t=>{const sp=document.createElement('span');sp.textContent=tx(t);tagsEl.append(sp);});
          right.append(h4,meta,tagsEl);
          if(fullTagline){
            const tg=document.createElement('p');tg.className='ac-chub-detail-tagline';tg.textContent=tx(fullTagline);
            right.append(tg);
          }
          if(fullDesc&&fullDesc!==fullTagline){
            const sec=document.createElement('div');sec.className='ac-chub-detail-sec';
            const lb=document.createElement('b');lb.textContent='角色设定 / 作者简介';
            const pre=document.createElement('pre');pre.textContent=tx(fullDesc.slice(0,2200));
            sec.append(lb,pre);
            right.append(sec);
          }
          if(firstMsg){
            const sec=document.createElement('div');sec.className='ac-chub-detail-sec';
            const lb=document.createElement('b');lb.textContent='开场白预览';
            const pre=document.createElement('pre');pre.textContent=tx(firstMsg.slice(0,1200));
            sec.append(lb,pre);
            right.append(sec);
          }
          if(!detailNode){
            const loadingHint=document.createElement('small');
            loadingHint.style.opacity='.7';
            loadingHint.textContent='正在加载完整角色设定与开场白…';
            right.append(loadingHint);
          }
          body.append(left,right);
          box.append(top,body);
        };
        let detailNode=chubDetailCache.get(detailKey)||null;
        renderDetailBody(detailNode);
        if(!detailNode){
          try{
            const res=await call('community',{mode:'detail',source:item.source||'chub',fullPath:item.fullPath,pngUrl:item.pngUrl||''});
            if(res?.node){detailNode=res.node;chubDetailCache.set(detailKey,detailNode);}
          }catch{
            if((item.source||'chub')==='chub'){
              try{
                const r=await fetch(`https://gateway.chub.ai/api/characters/${item.fullPath}?full=true`,{headers:{Accept:'application/json'}});
                if(r.ok){
                  const j=await r.json().catch(()=>null);
                  if(j?.node){detailNode=j.node;chubDetailCache.set(detailKey,detailNode);}
                }
              }catch{}
            }
          }
          if(activeDetailItem===item)renderDetailBody(detailNode||{});
        }
        if(autoZh&&activeDetailItem===item){
          const tok=++zhRunToken;
          const texts=[
            item.name,
            detailNode?.tagline||item.tagline||'',
            String(detailNode?.description||'').slice(0,900),
            String(detailNode?.definition?.first_message||'').slice(0,1200),
            ...((detailNode?.topics||item.topics||[]).slice(0,12)),
          ];
          await ensureZhBatch(texts);
          if(tok===zhRunToken&&activeDetailItem===item)renderDetailBody(detailNode||{});
        }
      }
      function renderGrid(){
        const grid=mq('[data-chub-grid]');
        grid.replaceChildren(...currentItems.map(item=>{
          const card=document.createElement('article');
          card.className='ac-chub-card';
          const imgWrap=document.createElement('div');
          imgWrap.className='ac-chub-cover is-clickable';
          imgWrap.title='点击查看角色卡详情';
          imgWrap.onclick=()=>openDetail(item);
          if(item.avatarUrl){
            const img=document.createElement('img');
            img.src=item.avatarUrl;img.alt=item.name;img.loading='lazy';img.referrerPolicy='no-referrer';
            imgWrap.append(img);
          }
          const info=document.createElement('div');
          info.className='ac-chub-info';
          const title=document.createElement('b');
          title.className='is-clickable';
          title.title='点击查看角色卡详情';
          title.textContent=tx(item.name);
          title.onclick=()=>openDetail(item);
          const meta=document.createElement('small');
          const stars=item.starCount?` · ★${item.starCount}`:'';
          meta.textContent=`@${item.author}${stars}${item.nTokens?` · ${item.nTokens} tok`:''}`;
          const desc=document.createElement('p');desc.textContent=tx(item.tagline||'点击封面查看开场白与设定');
          const tags=document.createElement('div');tags.className='ac-chub-tags';
          const isFe=isFrontendCardItem(item);
          const typeBadge=document.createElement('span');
          typeBadge.className=isFe?'ac-chub-type-fe':'ac-chub-type-text';
          typeBadge.textContent=isFe?'🎨 前端卡':'📝 文本卡';
          tags.append(typeBadge);
          if(isCjkCard(item)){const sp=document.createElement('span');sp.textContent='中文原卡';tags.append(sp);}
          (item.topics||[]).slice(0,4).forEach(t=>{const sp=document.createElement('span');sp.textContent=tx(t);tags.append(sp);});
          const foot=document.createElement('div');foot.className='ac-chub-actions';
          const link=document.createElement('a');
          link.href=item.sourceUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='原站 ↗';
          const impBtn=document.createElement('button');
          impBtn.type='button';impBtn.className='lkb-btn primary';impBtn.textContent='一键导入';
          impBtn.onclick=()=>doImportItem(item,impBtn);
          foot.append(link,impBtn);
          info.append(title,meta,desc,tags,foot);
          card.append(imgWrap,info);
          return card;
        }));
      }
      async function translateCurrentView(){
        if(!autoZh)return;
        const tok=++zhRunToken;
        if(activeDetailItem){
          const item=activeDetailItem;
          const detailNode=chubDetailCache.get(`${item.source||'chub'}:${item.fullPath}`)||{};
          await ensureZhBatch([
            item.name,
            detailNode.tagline||item.tagline||'',
            String(detailNode.description||'').slice(0,900),
            String(detailNode.definition?.first_message||'').slice(0,1200),
            ...((detailNode.topics||item.topics||[]).slice(0,12)),
          ]);
          if(tok===zhRunToken&&activeDetailItem===item)openDetail(item);
          return;
        }
        const texts=[];
        for(const it of currentItems){
          texts.push(it.name);
          if(it.tagline)texts.push(it.tagline);
          for(const t of (it.topics||[]).slice(0,4))texts.push(t);
        }
        await ensureZhBatch(texts);
        if(tok===zhRunToken&&!activeDetailItem)renderGrid();
      }
      mq('[data-chub-zh]').onclick=()=>{
        autoZh=!autoZh;
        try{localStorage.setItem('ac_chub_auto_zh',autoZh?'1':'0');}catch{}
        const btn=mq('[data-chub-zh]');
        btn.classList.toggle('primary',autoZh);
        btn.textContent=autoZh?'🌐 译文辅助：开':'🌐 译文辅助';
        if(autoZh){
          void translateCurrentView();
        }else{
          zhRunToken++;
          if(activeDetailItem)openDetail(activeDetailItem);
          else renderGrid();
        }
      };
      async function search(nextPage=1){
        if(loadingChub)return;
        syncSourceUi();
        loadingChub=true;page=Math.max(1,nextPage);
        if(activeDetailItem)exitDetail();
        const siteName=source==='character-tavern'?'Character Tavern':'Chub.ai';
        mq('[data-chub-status]').textContent=`正在从 ${siteName} 加载角色卡…`;
        mq('[data-chub-go]').disabled=true;
        try{
          let rawQ=mq('[data-chub-q]').value.trim();
          let searchQ=rawQ;
          // 仅在「全部语言」下开启译文辅助时将中文搜索词译成英文；中文/二次元模式保留中文原词直搜
          if(autoZh&&langMode==='all'&&rawQ&&HAS_CJK.test(rawQ)){
            try{searchQ=(await googleTrans(rawQ,'zh-CN','en')).trim()||rawQ;}catch{}
          }
          const params={
            source,
            cardType,
            langMode,
            query:searchQ,
            sort:mq('[data-chub-sort]').value,
            nsfw:mq('[data-chub-nsfw]').checked,
            page,
            limit:18,
          };
          let res;
          try{
            res=await call('community',params);
          }catch(e){
            if(/未知|404|不可用|not found/i.test(String(e?.message||''))){
              if(source==='character-tavern'){
                throw new Error('Character Tavern 搜卡需连接电脑端引擎；也可点上方「Character Tavern ↗」选卡后复制链接导入');
              }
              res=await searchChubDirect(params);
            }else throw e;
          }
          currentItems=Array.isArray(res.items)?res.items:[];
          const qHint=(searchQ&&searchQ!==rawQ)?`（已自动转英文词「${searchQ}」搜索）`:'';
          const typeHint=cardType==='frontend'?' · 🎨 前端卡':(cardType==='text'?' · 📝 文本卡':'');
          const modeHint=langMode==='zh_only'?'（只看中文原卡）':(langMode==='zh_prefer'?'（优先中文 / 二次元）':'');
          mq('[data-chub-status]').textContent=currentItems.length
            ? `${siteName}${typeHint}${modeHint} · 第 ${page} 页共 ${currentItems.length} 张${res.total?`（约 ${res.total} 张匹配）`:''}${qHint}`
            : (cardType==='frontend'
              ? '当前条件下没有匹配到前端卡，试试清空关键词或切到「全部语言」查看 HTML/STScript 前端卡。'
              : (langMode==='zh_only'
                ? '当前页没有搜到带中文简介的原卡，试试搜中文词或切到「优先中文 / 二次元」。'
                : '没有搜到匹配的角色卡，试试换个关键词、切换数据源或开启 NSFW。'));
          mq('[data-chub-page]').textContent=`第 ${page} 页`;
          mq('[data-chub-prev]').disabled=page<=1;
          mq('[data-chub-next]').disabled=res.hasMore===false||(res.hasMore===undefined&&currentItems.length<18);
          renderGrid();
          if(autoZh)void translateCurrentView();
        }catch(err){
          mq('[data-chub-status]').textContent=err?.message||`搜索 ${siteName} 失败，请检查网络或代理`;
        }finally{
          loadingChub=false;mq('[data-chub-go]').disabled=false;
        }
      }
      mq('[data-chub-go]').onclick=()=>search(1);
      mq('[data-chub-q]').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();search(1);}};
      srcSel.onchange=()=>{
        try{localStorage.setItem('ac_community_src',srcSel.value);}catch{}
        syncSourceUi();
        search(1);
      };
      typeSel.onchange=()=>{
        try{localStorage.setItem('ac_community_card_type',typeSel.value);}catch{}
        syncSourceUi();
        search(1);
      };
      langSel.onchange=()=>{
        try{localStorage.setItem('ac_community_lang',langSel.value);}catch{}
        syncSourceUi();
        search(1);
      };
      mq('[data-chub-sort]').onchange=()=>search(1);
      mq('[data-chub-nsfw]').onchange=()=>search(1);
      mq('[data-chub-prev]').onclick=()=>search(page-1);
      mq('[data-chub-next]').onclick=()=>search(page+1);
      modal.showModal();
      void search(1);
    }
    if(q('[data-open-chub]'))q('[data-open-chub]').onclick=openChubModal;
    if(q('[data-open-vault]')){
      q('[data-open-vault]').hidden=remote();
      q('[data-open-vault]').onclick=()=>{
        if(!window.AgentChatModelVault?.open){
          status.textContent='模型库模块尚未加载，请刷新页面后重试';
          return;
        }
        window.AgentChatModelVault.open({
          onChanged:()=>{
            void call('overview').then(r=>{choices=r.models||choices;modelMenu();}).catch(()=>{});
          },
          onSelect:(vaultModelId)=>{
            void run(async()=>{
              const r=await call('overview');
              choices=r.models||choices;
              const saved=await call('model',{id:bot.id,model:vaultModelId});
              Object.assign(bot,{model:saved.model,endpoint:saved.endpoint,custom:saved.custom,cloud:saved.cloud});
              modelMenu();
      renderPresetMenu();
              return '已切换到模型库方案';
            });
          },
        });
      };
    }
    if(q('[data-open-notepad]')){
      q('[data-open-notepad]').onclick=()=>{
        if(!bot)return;
        window.AgentChatCharacterExtras?.openNotepad?.({botId:bot.id,botName:bot.name});
      };
    }
    if(q('[data-open-memory]')){
      q('[data-open-memory]').hidden=false;
      q('[data-open-memory]').onclick=()=>{
        if(!bot)return;
        window.AgentChatCharacterExtras?.openMemory?.({botId:bot.id,botName:bot.name});
      };
    }
    if(q('[data-preset]')){
      q('[data-preset]').onchange=()=>run(async()=>{
        if(!bot)return;
        const presetId=q('[data-preset]').value;
        const saved=await call('model',{id:bot.id,presetId});
        bot.presetId=saved.presetId||'';
        return bot.presetId?'已切换酒馆预设，下轮回复生效':'已取消酒馆预设';
      });
    }
    if(q('[data-open-presets]')){
      q('[data-open-presets]').onclick=()=>{
        window.AgentChatCharacterExtras?.openPresets?.({
          botId:bot?.id||'',
          botName:bot?.name||'当前角色',
          currentPresetId:bot?.presetId||'',
          onSelectPreset:async(nextId)=>{
            if(!bot)return;
            const saved=await call('model',{id:bot.id,presetId:nextId});
            bot.presetId=saved.presetId||'';
            renderPresetMenu();
          },
          onChanged:(res)=>{
            if(Array.isArray(res?.presets)){
              presetChoices=res.presets.map(p=>({id:p.id,name:p.name}));
              renderPresetMenu();
            }
            if(bot?.id){
              void call('detail',{id:bot.id,view:'chat'}).then(d=>{
                if(d?.bot?.regexScripts){
                  bot.regexScripts=d.bot.regexScripts;
                  if(Array.isArray(bot.messages))history(bot.messages,{preserveScroll:true});
                }
              }).catch(()=>{});
            }
          },
        });
      };
    }
    if(q('[data-cloud-sync]')){
      q('[data-cloud-sync]').onclick=()=>run(async()=>{
        if(!bot?.id)return;
        const token=state.token;
        if(!token)throw Error('请先登录 AC 账号');
        status.textContent='正在打包角色卡、进度、存档、记忆与预设同步到云端…';
        const bundle=await call('export-bundle',{id:bot.id});
        const r=await fetch('/api/cloud-characters/sync',{
          method:'POST',credentials:'omit',
          headers:{'Content-Type':'application/json',authorization:'Bearer '+token},
          body:JSON.stringify(bundle),
        });
        const data=await r.json().catch(()=>null);
        if(!r.ok||!data?.ok)throw Error(data?.error||'同步到云端失败');
        return '☁️ 已同步到云端！现在就算关掉电脑，手机打开 agent-chat.top 也能直接继续聊（使用云端 API 模型）';
      });
    }
    if(q('[data-cloud-pull]')){
      q('[data-cloud-pull]').onclick=()=>run(async()=>{
        if(!bot?.id)return;
        const token=state.token;
        if(!token)throw Error('请先登录 AC 账号');
        status.textContent='正在从云端拉取最新进度…';
        const r=await fetch('/api/cloud-characters/pull',{
          method:'POST',credentials:'omit',
          headers:{'Content-Type':'application/json',authorization:'Bearer '+token},
          body:JSON.stringify({id:bot.id}),
        });
        const bundle=await r.json().catch(()=>null);
        if(!r.ok||!bundle?.ok)throw Error(bundle?.error||'云端暂无该角色的同步数据');
        await call('import-bundle',bundle);
        await refresh();
        return '⬇️ 已从云端拉回最新聊天进度、变量与存档！';
      });
    }
    if(q('[data-open-gallery]')){
      q('[data-open-gallery]').hidden=remote();
      q('[data-open-gallery]').onclick=()=>{
        if(!bot)return;
        window.AgentChatCharacterExtras?.openGallery?.({
          botId:bot.id,
          botName:bot.name,
          onChanged:()=>{void call('detail',{id:bot.id,view:'chat'}).then(d=>{if(d?.bot?.gallery)bot.gallery=d.bot.gallery;}).catch(()=>{});},
        });
      };
    }
    if(q('[data-open-doctor]')){
      q('[data-open-doctor]').hidden=remote();
      q('[data-open-doctor]').onclick=()=>window.AgentChatEnvDoctor?.open?.();
    }
    q('[data-model-refresh]').onclick=()=>run(async()=>{
      if(customChanged)return '请先保存当前修改，再刷新模型列表。';
      const result=await call('overview');
      choices=result.models;
      const fresh=result.bots.find(b=>b.id===bot.id);
      if(fresh)Object.assign(bot,{model:fresh.model,endpoint:fresh.endpoint,cloud:fresh.cloud});
      modelMenu();
      renderPresetMenu();
      return choices.length?'已更新模型列表':'可在电脑算力中枢添加模型实例，或在电脑上设置本机接口。';
    });
    q('[data-delete]').onclick=()=>{
      if(!bot || !confirm('从本机删除此角色、对话和专属世界书？'))return;
      run(async()=>{await call('delete',{id:bot.id});await refresh();return '已删除本机角色';});
    };
    q('form').onsubmit=e=>{
      e.preventDefault();
      sendChatMessage();
    };
    if(friend){
      q('#ac-card-title').textContent=rows.find(b=>b.id===friend)?.name||'角色私聊';
      q('[data-close]').textContent='返回';
      if(innerWidth<760){
        document.body.classList.add('chat-open');
        if(!window.history.state?.chatOpen)window.history.pushState({chatOpen:true},'');
      }
      dialog.show();
      const cached=recentChats.get(friend);
      if(cached && remote() && online && cached.owner===owner && cached.token===state.token &&
          Date.now()-cached.at<60000 && rows.some(b=>b.id===friend)){
        show({...cached.data});
      }
    }else dialog.showModal();
    let syncingBg=false,isStashed=false,lastSync=null;
    async function silentSync(){
      if(isStashed||syncingBg||activeRawGenerates>0||!alive()||!bot||busy||document.hidden||inFlightChats.has(bot.id)||variableWrites.has(bot.id))return;
      syncingBg=true;
      const target=bot,targetId=bot.id,before=bot.messages,beforeVars=bot.variables;
      const revision=lastSync?.messages===before&&lastSync?.variables===beforeVars?lastSync.revision:undefined;
      try{
        const res=await request('detail',{id:targetId,view:'chat',syncOnly:true,revision,expanded:before?.length>16});
        if(isStashed||activeRawGenerates>0||!alive()||bot!==target||busy||before!==bot.messages||beforeVars!==bot.variables||
           variableWrites.has(targetId)||inFlightChats.has(targetId))return;
        const snap=res?.bot;
        if(!snap)return;
        const wasPending=bot.pending;
        const remotePending=snap.pending||null;
        const sessionChanged=!!snap.activeSessionId&&snap.activeSessionId!==bot.activeSessionId;
        if(snap.sessions){
          bot.sessions=snap.sessions;
          bot.activeSessionId=snap.activeSessionId;
          if(sessionChanged||document.activeElement!==q('[data-sessions]'))renderSessionMenu();
        }
        if(snap.variables)syncCardVariables(snap.variables);
        const tail=snap.unchanged?before:snap.messages;
        if(!Array.isArray(tail))return;
        // Compare the whole returned window. Edits to earlier rows or equal-length
        // partial replies used to disappear behind the last 64 characters.
        const matches=!sessionChanged&&Array.isArray(before)&&(snap.unchanged||
          ((before.length===tail.length||(snap.more&&before.length>tail.length))&&
           tail.every((m,i)=>{const old=before[before.length-tail.length+i];return old?.content===m.content&&old?.role===m.role&&old?.swipeIndex===m.swipeIndex})));
        const nextMsgs=matches?before:tail;
        lastSync={revision:snap.revision,messages:nextMsgs,variables:bot.variables};
        bot.pending=remotePending;
        syncStopButton();
        if(matches&&wasPending?.startedAt===remotePending?.startedAt&&wasPending?.userText===remotePending?.userText&&
           wasPending?.partial===remotePending?.partial&&!!wasPending===!!remotePending)return;
        const displayMsgs=remotePending
          ? [...nextMsgs,...(remotePending.userText?[{role:'user',content:remotePending.userText}]:[]),
             {role:'assistant',content:remotePending.partial||'正在思考回复…',pending:true}]
          : nextMsgs;
        const onlyPartialGrew=matches&&remotePending&&wasPending&&wasPending.userText===remotePending.userText;
        const log=q('[data-messages]');
        const wasReading=log&&(log.scrollHeight-log.scrollTop-log.clientHeight>64);
        const oldTop=log?log.scrollTop:0;
        bot.messages=nextMsgs;
        if(!matches&&snap.more!=null)bot.more=snap.more;
        q('[data-earlier]').hidden=!bot.more;
        const contact=rows.find(b=>b.id===targetId);
        if(contact){contact.updatedAt=Date.now();contact.preview=(remotePending?.partial||nextMsgs.at(-1)?.content||'').slice(0,70);redraw();}
        rememberChat({...bot,messages:nextMsgs});
        const pendingBubble=onlyPartialGrew?log?.querySelector('[data-pending="true"] .ac-msg-body'):null;
        if(pendingBubble&&remotePending?.partial){
          pendingBubble.textContent=remotePending.partial;
        }else{
          history(displayMsgs,{preserveScroll:true});
          if(!remotePending&&bot.scrollReplyTop)scrollToLatestReplyTop();
          else if(log)log.scrollTop=oldTop;
        }
        if(!remotePending&&status.textContent.includes('生成'))status.textContent='已同步最新回复';
      }catch{}finally{syncingBg=false;}
    }
    const onResumeSync=()=>{if(!document.hidden)void silentSync();};
    document.addEventListener('visibilitychange',onResumeSync);
    window.addEventListener('focus',onResumeSync);
    window.addEventListener('pageshow',onResumeSync);
    window.addEventListener('online',onResumeSync);
    let syncTick=0;
    const syncTimer=setInterval(()=>{
      syncTick++;
      // 若远端正在流式生成（退出重进或另一端在生成），每 1.2s 顺滑拉取增量；空闲时每 3.6s 静默检查一次
      if(bot?.pending||syncTick%3===0)void silentSync();
    },1200);
    const autoSaveTimer=setInterval(()=>{void performAutoSave();},5*60*1000);
    const watchdog=setInterval(()=>{
      if(isStashed){
        if(!owner||owner!==user()||dialogSession!==sessionKey()||!dialog.isConnected)destroy();
        return;
      }
      if(!alive())destroy();
    },500);
    function destroy(){
      hideTogglePreview();
      isStashed=false;
      if(friend&&stashedDialogs.get(friend)?.dialog===dialog)stashedDialogs.delete(friend);
      exitGameFullscreen();
      lazy.disconnect();clearInterval(watchdog);clearInterval(syncTimer);clearInterval(autoSaveTimer);
      sandboxFrames.clear();
      window.removeEventListener('message',onSandboxMessage);
      document.removeEventListener('visibilitychange',onResumeSync);
      window.removeEventListener('focus',onResumeSync);
      window.removeEventListener('pageshow',onResumeSync);
      window.removeEventListener('online',onResumeSync);
      if(friend&&current?.dialog===dialog&&innerWidth<760)document.body.classList.remove('chat-open');
      if(current?.dialog===dialog)current=null;
      if(dialog.open)dialog.close();
      dialog.remove();
    }
    function restore(){
      isStashed=false;
      dialog.id='ac-characters';
      dialog.hidden=false;
      dialog.removeAttribute('data-stashed-card');
      current={dialog,load,friend,close,getBot:()=>bot,syncCardVariables,renderHistory:history,syncStop:syncStopButton,scrollToLatestReplyTop};
      if(innerWidth<760){
        document.body.classList.add('chat-open');
        if(!window.history.state?.chatOpen)window.history.pushState({chatOpen:true},'');
      }
      if(!dialog.open)dialog.show();
      syncStopButton();
      status.textContent='已恢复上次游戏进度';
      void silentSync();
    }
    function close(){
      hideTogglePreview();
      // 私聊模式含前端卡 iframe 时，返回主界面保活隐藏（不销毁 iframe，最多缓存 2 张卡），再次点进来 0ms 续玩不丢进度！
      const canStash=Boolean(friend&&owner&&owner===user()&&dialogSession===sessionKey()&&dialog.isConnected&&dialog.querySelector('.ac-card-sandbox-wrap'));
      if(canStash){
        exitGameFullscreen();
        isStashed=true;
        if(current?.dialog===dialog&&innerWidth<760)document.body.classList.remove('chat-open');
        if(current?.dialog===dialog)current=null;
        dialog.removeAttribute('open');
        dialog.hidden=true;
        dialog.removeAttribute('id');
        dialog.dataset.stashedCard=friend;
        if(stashedDialogs.size>=2){
          const oldestKey=stashedDialogs.keys().next().value;
          if(oldestKey&&oldestKey!==friend){
            try{stashedDialogs.get(oldestKey)?.destroy();}catch{}
            stashedDialogs.delete(oldestKey);
          }
        }
        stashedDialogs.set(friend,{dialog,owner,session:dialogSession,restore,destroy});
        return;
      }
      destroy();
    }
    dialog.onclose=()=>{if(!isStashed)destroy();};
    dialog.oncancel=e=>{e.preventDefault();close();};
    if(file)load(file);else run(async()=>{await refresh();});
  }
  document.addEventListener('click',e=>{
    const btn=e.target.closest('[data-open-characters]');
    if(!btn)return;
    btn.closest('#add-bot-dialog')?.close();
    open();
  });
  for(const type of ['dragenter','dragover','drop'])document.addEventListener(type,e=>{
    if(e.target.closest('#ac-characters.card-private'))return;
    if(!e.target.closest('#workspace-memory,#workspace-apibots,#add-bot-dialog,#ac-characters') ||
        !e.dataTransfer?.types.includes('Files'))return;
    const files=Array.from(e.dataTransfer.files || []);
    const png=Array.from(e.dataTransfer.items || []).some(i=>i.type==='image/png') ||
      files.some(f=>/\.png$/i.test(f.name));
    if(!e.target.closest('#ac-characters') && !png)return;
    e.preventDefault();e.stopPropagation();
    if(type==='drop'){
      e.target.closest('#add-bot-dialog')?.close();
      open(files.find(f=>/\.png$/i.test(f.name)) || files.find(f=>/\.json$/i.test(f.name)) || files[0]);
    }
  },true);
})();
