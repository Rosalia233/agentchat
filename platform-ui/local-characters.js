// Card text, PNG and dialogue never enter the account-synced bot/contact store.
(function(){
  'use strict';
  const user=()=>typeof state!=='undefined' && state.myId;
  let current;
  function open(file){
    if(current?.dialog.open) {
      if(file)current.load(file);
      return;
    }
    const owner=user();
    const dialog=document.createElement('dialog');
    dialog.id='ac-characters';
    dialog.className='lkb-root';
    dialog.setAttribute('aria-labelledby','ac-card-title');
    dialog.innerHTML=`
      <header class="ac-card-bar"><h2 id="ac-card-title">酒馆角色</h2><button type="button" class="lkb-btn" data-close>关闭</button></header>
      <div class="ac-card-body">
        <section class="ac-card-library">
          <label class="ac-card-drop"><b>选一张角色卡，或拖到这里</b><small>酒馆 PNG · V2 / V3 · 最大 8 MB</small>
            <input aria-label="选择角色卡" type="file" accept="image/png,.png"></label>
          <label><input type="checkbox" data-lore checked> 同时导入世界书，让角色记住背景设定</label>
          <label>本机角色<select class="lkb-input" data-bots aria-label="本机角色"></select></label>
          <small>导入后即可创建助手。角色、资料和对话只保留在这台电脑。</small>
        </section>
        <section class="ac-card-chat" hidden>
          <header class="ac-card-bar"><img width="44" height="44" alt=""><div><strong></strong><div data-book></div></div>
            <button type="button" class="lkb-btn danger" data-delete>删除</button></header>
          <details><summary>角色设定与本机模型</summary>
            <p data-profile></p>
            <label>模型<select class="lkb-input" data-model></select></label>
            <div data-direct><label>本机 OpenAI 接口<input class="lkb-input" data-endpoint placeholder="http://127.0.0.1:18088/v1"></label>
              <label>模型名<input class="lkb-input" data-name maxlength="160"></label></div>
          </details>
          <div data-messages role="log" aria-label="本机对话"></div>
          <form class="ac-card-bar"><input class="lkb-input" aria-label="消息" data-text required maxlength="4000" placeholder="发送给本机角色…" autocomplete="off">
            <button type="submit" class="lkb-btn primary">发送</button></form>
        </section>
      </div><output role="status"></output>`;
    document.body.append(dialog);
    const q=selector=>dialog.querySelector(selector);
    const pick=q('[type=file]'), bots=q('[data-bots]'), model=q('[data-model]'), status=q('output');
    let bot, busy=false;
    const alive=()=>dialog.open && owner && owner===user();
    function check(){
      if(!alive()){if(dialog.open)dialog.close();throw new Error('本机账号已切换');}
    }
    async function call(action,body){
      check();
      const api=window.AgentChatCollabBridge?.privateLocalApi;
      if(!api)throw new Error('本机引擎正在加载，请稍后重试');
      const result=await api('/api/collab/comfy/characters/'+action,body?{method:'POST',body:JSON.stringify(body)}:{});
      check();return result;
    }
    async function run(action){
      if(busy)return;
      busy=true;
      status.textContent='正在处理…';
      const inputs=dialog.querySelectorAll('button:not([data-close]),select,input');
      inputs.forEach(n=>n.disabled=true);
      try{status.textContent=await action()||'';}
      catch(e){status.textContent=window.AgentChatUX?.explain(e,'characters') || e.message || '请检查角色卡和本机模型后重试。';}
      finally {busy=false;inputs.forEach(n=>n.disabled=false);bots.disabled=!bots.options.length;}
    }
    function history(messages) {
      const log=q('[data-messages]');
      log.replaceChildren(...messages.map(m=>{
        const el=document.createElement('div');
        el.dataset.role=m.role;el.textContent=m.content;return el;
      }));
      log.scrollTop=log.scrollHeight;
    }
    function show(item){
      bot=item;
      q('.ac-card-chat').hidden=!bot;
      dialog.classList.toggle('has-bot',!!bot);
      q('[data-text]').value='';
      if(!bot)return;
      bots.value=bot.id;
      q('img').src='data:image/png;base64,'+bot.avatar;
      q('strong').textContent=bot.name;
      q('[data-book]').textContent=bot.spec.endsWith('v3')?'V3':'V2';
      q('[data-book]').textContent+=bot.kbId?' · 世界书 '+bot.bookSize+' 条':' · 未绑定世界书';
      q('[data-profile]').textContent=[bot.description,bot.personality].filter(Boolean).join('\n');
      const fleet=/^(group|pipe):/.test(bot.model);
      model.value=fleet?bot.model:'';
      q('[data-name]').value=fleet?'local':bot.model;
      q('[data-endpoint]').value=bot.endpoint;
      q('[data-direct]').hidden=!!model.value;
      history(bot.messages);
    }
    async function refresh(item){
      const {bots:list,models}=await call('overview');
      bots.replaceChildren(...list.map(b=>new Option(b.name,b.id)));
      model.replaceChildren(new Option('指定本机端点',''),...models.map(m=>new Option(m.name||m.id,m.id)));
      show(item || (list[0] && (await call('detail',{id:list[0].id})).bot));
    }
    const load=f=>run(async()=>{
      if(!f || !/\.png$/i.test(f.name) || f.size>8*1024*1024)throw new Error('请选择 8 MB 内的 PNG 角色卡');
      const png=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result.split(',')[1]);
        reader.onerror=()=>reject(new Error('读卡失败，请重新选择文件'));
        reader.readAsDataURL(f);
      });
      const data=await call('import',{png,importLore:q('[data-lore]').checked});
      await refresh(data.bot);
      return data.reused?'已打开已有角色':'已创建助手。展开「角色设定与本机模型」选模型，再发消息。';
    });
    current={dialog,load};
    q('[data-close]').onclick=close;
    pick.onchange=()=>{const f=pick.files[0];pick.value='';if(f)load(f);};
    bots.onchange=()=>run(async()=>show((await call('detail',{id:bots.value})).bot));
    model.onchange=()=>{q('[data-direct]').hidden=!!model.value;};
    q('[data-delete]').onclick=()=>{
      if(!bot || !confirm('从本机删除此角色、对话和专属世界书？'))return;
      run(async()=>{await call('delete',{id:bot.id});await refresh();return '已删除本机角色';});
    };
    q('form').onsubmit=e=>{
      e.preventDefault();
      const input=q('[data-text]');
      if(!bot || !input.value.trim())return;
      run(async()=>{
        const result=await call('chat',{id:bot.id,text:input.value,model:model.value||q('[data-name]').value.trim()||'local',endpoint:q('[data-endpoint]').value.trim()});
        history(result.messages);input.value='';
        return result.hitCount?'已引用 '+result.hitCount+' 条私密资料':'本机回复完成';
      }).then(()=>{if(alive()&&!input.disabled)input.focus();});
    };
    dialog.showModal();
    const watchdog=setInterval(()=>{if(!alive())close();},500);
    function close(){
      clearInterval(watchdog);
      if(current?.dialog===dialog)current=null;
      if(dialog.open)dialog.close();
      dialog.remove();
    }
    dialog.onclose=close;
    dialog.oncancel=e=>{e.preventDefault();close();};
    if(file)load(file);else run(async()=>{await refresh();});
  }
  document.addEventListener('click',e=>{if(e.target.closest('[data-open-characters]'))open();});
  for(const type of ['dragenter','dragover','drop'])document.addEventListener(type,e=>{
    if(!e.target.closest('#workspace-memory,#workspace-apibots,#ac-characters') ||
        !e.dataTransfer?.types.includes('Files'))return;
    const files=Array.from(e.dataTransfer.files || []);
    const png=Array.from(e.dataTransfer.items || []).some(i=>i.type==='image/png') ||
      files.some(f=>/\.png$/i.test(f.name));
    if(!e.target.closest('#ac-characters') && !png)return;
    e.preventDefault();e.stopPropagation();
    if(type==='drop')open(files.find(f=>/\.png$/i.test(f.name)) || files[0]);
  },true);
})();
