// A read-only viewer with its own navigation and request lifetime.
(() => {
  let panel, current, tab = 'sessions', revision = 0, brainDispose = null;
  const standalone = location.pathname === '/bot-inspector.html';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  async function request(route) {
    const token = localStorage.getItem('agent-chat-token') || localStorage.getItem('qqa-platform-token') || '';
    const response = await fetch(route, {headers:{authorization:`Bearer ${token}`},cache:'no-store'});
    const data = await response.json().catch(() => ({error:'读取失败，请稍后刷新'}));
    if (!response.ok) throw Error(data.error || '读取失败');
    return data;
  }
  function close() { brainDispose?.(); brainDispose = null; revision++; panel?.remove(); panel = null; document.body.classList.remove('bot-data-open'); }
  window.openBotDataPanel = (kind, id, name = 'Bot') => {
    close(); current = {kind, id, name}; tab = 'sessions';
    panel = document.createElement('aside'); panel.className = 'bot-inspector'; panel.setAttribute('aria-label','Bot 数据面板');
    panel.innerHTML = `<header><h2>${escape(name)} · 详情面板</h2>${standalone ? '' : '<button type="button" data-pop>独立窗口</button>'}<button type="button" data-close aria-label="关闭详情面板">×</button></header><nav>${[['persona','人设'],['sessions','会话板'],['memory','记忆星网'],['skills','技能'],['capabilities','能力'],['plugins','插件']].map(([key,label])=>`<button type="button" data-tab="${key}">${label}</button>`).join('')}<button type="button" data-refresh>刷新</button></nav><div class="bot-inspector-content" aria-live="polite"></div>`;
    document.body.append(panel); if (!standalone) document.body.classList.add('bot-data-open');
    panel.querySelector('[data-close]').onclick = standalone ? () => window.close() : close;
    if (!standalone) panel.querySelector('[data-pop]').onclick = () => {
      const query = new URLSearchParams(current);
      const popup = window.open('/bot-inspector.html?' + query, '_blank', 'popup,width=520,height=800');
      if (!popup) { const p=document.createElement('p');p.textContent='独立窗口被浏览器拦截，请允许弹窗后重试。';panel.querySelector('header').after(p); }
    };
    panel.querySelector('[data-refresh]').onclick = render;
    panel.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;render();});
    render();
  };
  async function render() {
    const run = ++revision, bot = {...current}, view = tab, body = panel.querySelector('.bot-inspector-content');
    panel.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('active',b.dataset.tab===view));
    brainDispose?.(); brainDispose = null;
    body.textContent = '正在读取…';
    const base = '/api/apibots/' + encodeURIComponent(bot.id);
    const valid = () => run === revision && body.isConnected;
    try {
      if (view === 'persona') {
        const data=await request(bot.kind==='api'?base:'/api/memory/'+encodeURIComponent(bot.id));if(!valid())return;
        const text=bot.kind==='api'?data.bot?.systemPrompt:data.persona;body.replaceChildren();const p=document.createElement('p');p.style.whiteSpace='pre-wrap';p.textContent=text||'尚未同步人设。';body.append(p);
      } else if (view === 'capabilities' || view === 'plugins') {
        if(bot.kind!=='api'){body.textContent='此联系人尚未同步能力清单。迁移完成后，请从通用 API Bot 列表打开她的详情。';return;}
        const data=await request(base+'/capabilities');if(!valid())return;
        body.innerHTML=view==='plugins'?((data.plugins||[]).map(p=>`<article><b>${escape(p.name)} · ${escape(p.version)}</b><p>${escape(p.adapter==='native'?(p.enabled?'原生适配已启用':'已停用'):'已保留源码，执行器待适配')}</p><p>${escape(p.description)}</p></article>`).join('')||'<p>没有安装插件。</p>'):((data.capabilities||[]).map(c=>`<article><b>${escape(c.label)}</b><p>${escape(c.status)}</p></article>`).join('')||'<p>没有已接入的能力。</p>');
      } else if (view === 'sessions') {
        const data = await request(bot.kind==='api' ? base+'/sessions' : '/api/history?'+new URLSearchParams({chat:'bot:'+bot.id,limit:'60'}));
        if (!valid()) return;
        body.replaceChildren();
        if (bot.kind==='api') {
          const select=document.createElement('select'), log=document.createElement('div'); select.setAttribute('aria-label','选择查看的会话');
          for(const s of data.sessions||[])select.add(new Option(`${s.title || '会话'} · ${s.messages} 条`,s.id));
          body.append(select,log); let selection=0;
          select.onchange=async()=>{const seq=++selection;log.textContent='正在读取会话…';try{const result=await request(base+'/sessions/'+encodeURIComponent(select.value));if(valid()&&seq===selection)paintMessages(log,result.session?.messages||[],bot.name);}catch(e){if(valid()&&seq===selection)log.textContent=e.message;}};
          if(select.options.length)select.onchange();else log.textContent='还没有会话，先和她聊几句。';
        } else {
          const log=document.createElement('div');body.append(log);paintMessages(log,data.messages||[],bot.name);
          let oldest=data.messages?.[0], more=data.hasMore;
          const previous=document.createElement('button');previous.textContent='加载更早消息';previous.hidden=!more;body.prepend(previous);
          previous.onclick=async()=>{previous.disabled=true;try{const older=await request('/api/history?'+new URLSearchParams({chat:'bot:'+bot.id,limit:'60',before:String(oldest?.ts||0),beforeId:oldest?.id||''}));if(!valid())return;const block=document.createElement('div');paintMessages(block,older.messages||[],bot.name);log.prepend(block);oldest=older.messages?.[0]||oldest;previous.hidden=!older.hasMore;}catch(e){if(valid()){const p=document.createElement('p');p.textContent=e.message;body.append(p);}}finally{previous.disabled=false;}};
        }
      } else if (view === 'memory') {
        if (bot.kind === 'api' && window.openMemoryWorkspace) {
          const data = await request(base);
          if (!valid()) return;
          await window.openMemoryWorkspace(body, data.bot);
          return;
        }

        const [data, skillData, directory] = await Promise.all([
          request(bot.kind === 'api' ? base + '/memory' : '/api/memory/' + encodeURIComponent(bot.id)),
          bot.kind === 'api' ? request(base + '/skills') : Promise.resolve({skills: []}),
          readAgentChatDirectory(request)
        ]);
        if (!valid()) return;
        brainDispose = createApiBotBrainView(body, buildApiBotBrainModel(data.entries || [], skillData.skills || [], directory));
      } else {
        if(bot.kind==='api') {
          const data=await request(base+'/skills');if(!valid())return;
          body.innerHTML='<article><b>平台功能</b><p>文字对话、历史会话、持久记忆注入、选用技能提示词。</p></article><article><b>可执行工具</b><p>当前 API Bot 未接入工具调用执行器。下面的技能是已配置的提示词模板。</p></article>'+((data.skills||[]).map(s=>`<article><b>${escape(s.name)}</b><p>${escape(s.description)}</p><p>${escape(s.prompt)}</p><small>成功使用 ${Number(s.uses)||0} 次</small></article>`).join('')||'<p>还没有配置技能。</p>');
        } else {
          await request('/api/memory/'+encodeURIComponent(bot.id));if(!valid())return;
          body.innerHTML='<article><b>本地 Bot</b><p>会话板展示平台保存的私聊记录，记忆星网展示连接器已同步的记忆。</p></article><article><b>工具与技能</b><p>当前连接器尚未同步工具和技能清单，暂时无法判断她在本地掌握了哪些能力。</p></article>';
        }
      }
    } catch(error) {if(valid())body.textContent=error.message;}
  }
  function paintMessages(log,messages,name) {
    log.innerHTML=messages.length?messages.map(m=>`<article><small>${escape(m.role==='user'||m.fromMe?'我':m.senderName||name)}</small><p>${escape(m.content??m.text??'')}</p>${m.attachment?'<small>含附件</small>':''}</article>`).join(''):'这个会话还没有消息。';
  }
  window.addEventListener('storage',e=>{if(e.key==='agent-chat-token'||e.key==='qqa-platform-token')close();});
  if(standalone){const p=new URLSearchParams(location.search);if(['api','local'].includes(p.get('kind'))&&p.get('id'))window.openBotDataPanel(p.get('kind'),p.get('id'),p.get('name')||'Bot');}
})();
