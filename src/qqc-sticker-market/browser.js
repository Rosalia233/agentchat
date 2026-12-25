function mountQqcPresetPlugin(packs) {
  const grid = document.getElementById('emoji-grid');
  if (!grid || typeof state === 'undefined' || typeof uploadFile !== 'function' ||
      typeof sendAttachment !== 'function') return { ok: false, reason: 'loading' };
  if (grid.dataset.qqaStickerPager) return { ok: true, existing: true };
  grid.dataset.qqaStickerPager = '1';
  

  const css = document.createElement('style');
  css.textContent = `
    #emoji-grid .qqa-sticker-tabs{display:flex;flex-wrap:wrap;gap:2px 5px;flex:0 0 auto;margin:0 0 6px;padding:0 0 5px;border-bottom:1px solid rgba(128,140,159,.24)}
    #emoji-grid .qqa-sticker-tabs button{border:0;border-radius:4px;background:transparent;color:inherit;font-size:11px;line-height:17px;min-height:25px;padding:3px 6px;white-space:nowrap;cursor:pointer}
    #emoji-grid .qqa-sticker-tabs button[aria-selected=true]{background:rgba(86,133,220,.17);font-weight:650}
    #emoji-grid .qqa-sticker-tabs button:focus-visible{outline:2px solid #5893f4;outline-offset:0}
    #emoji-grid .qqa-sticker-page[hidden]{display:none!important}
    #emoji-grid .qqa-sticker-paged{touch-action:pan-y;overscroll-behavior-x:contain;scrollbar-gutter:stable}
    #emoji-grid .qqa-sticker-paged img{-webkit-user-drag:none;user-select:none}
    #emoji-grid .qqa-sticker-page .emoji-row{min-width:0}
    #emoji-grid .qqa-sticker-page[data-qqa-role] .emoji-section-title{display:none}
    #emoji-grid .qqa-sticker-page [data-qqa-role-tile]{aspect-ratio:auto;display:grid;grid-template-rows:auto 15px;border:0;color:inherit}
    #emoji-grid .qqa-sticker-page [data-qqa-role-tile] img{aspect-ratio:1}
    #emoji-grid .qqa-sticker-action{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;padding:0 2px;font-size:9.5px;line-height:15px;opacity:.85;text-align:center}
    #emoji-grid .qqa-sticker-pager-hint{margin:3px 0 6px;font-size:10px;line-height:1.25;opacity:.65}
    @media(prefers-reduced-motion:no-preference){
      #emoji-grid .qqa-sticker-page.qqa-enter-next{animation:qqaStickerNext .15s ease-out}
      #emoji-grid .qqa-sticker-page.qqa-enter-prev{animation:qqaStickerPrev .15s ease-out}
    }
    @keyframes qqaStickerNext{from{transform:translateX(12px);opacity:.65}to{transform:translateX(0);opacity:1}}
    @keyframes qqaStickerPrev{from{transform:translateX(-12px);opacity:.65}to{transform:translateX(0);opacity:1}}
  `;
  document.head.append(css);

  let activeKey = null;
  let activeAccount = null;
  let busy = false;
  const showStatus = message => { if (typeof show === 'function') show('status', message); };
  const identity = () => JSON.stringify([state.myId, state.target?.kind, state.target?.id, state.target?.channelId]);

  function roleRow(pack) {
    const row = document.createElement('div');
    row.className = 'emoji-row';
    for (const item of pack.items) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'emoji-tile builtin';
      tile.dataset.qqaRoleTile = String(item.number);
      tile.title = item.action;
      tile.setAttribute('aria-label', item.action);
      const img = document.createElement('img');
      img.alt = tile.title;
      img.loading = 'lazy';
      img.draggable = false;
      const data = item.url || 'data:image/webp;base64,' + item.data;
      img.src = data;
      const name = document.createElement('span');
      name.className = 'qqa-sticker-action';
      name.textContent = item.action;
      tile.append(img, name);
      if (typeof bindStickerHover === 'function') bindStickerHover(tile, data);
      tile.onclick = async () => {
        if (busy) return;
        if (!state.target || state.target.kind === 'none' || state.ws?.readyState !== WebSocket.OPEN) {
          showStatus('请选择已连接的聊天，再发送表情');
          return;
        }
        if (item.url) { sendAttachment({ kind: 'image', url: item.url }); return; }
        const target = identity();
        busy = true;
        tile.disabled = true;
        try {
          const bytes = Uint8Array.from(atob(item.data), c => c.charCodeAt(0));
          const uploaded = await uploadFile(new File([bytes], item.action + '.webp', { type: 'image/webp' }));
          if (target !== identity()) {
            showStatus('聊天已切换，本次未发送表情');
            return;
          }
          if (!uploaded?.url) throw Error('未收到图片地址');
          sendAttachment({ kind: 'image', url: uploaded.url });
        } catch (error) {
          showStatus('发送表情失败：' + (error.message || String(error)));
        } finally {
          busy = false;
          tile.disabled = false;
        }
      };
      row.append(tile);
    }
    return row;
  }

  function decorate() {
    if (state.stickerTab !== 'builtin') return;
    const wrap = grid.querySelector(':scope > .emoji-grid-inner');
    if (!wrap || wrap.dataset.qqaPaged) return;
    wrap.dataset.qqaPaged = '1';
    wrap.classList.add('qqa-sticker-paged');
    if (activeAccount !== state.myId) { activeKey = null; activeAccount = state.myId; }

    const native = Array.from(wrap.querySelectorAll(':scope > .emoji-section-title')).flatMap(title => {
      const row = title.nextElementSibling;
      const name = title.textContent.trim();
      return name && row?.classList.contains('emoji-row') ? [{ key: 'native-' + name, name, title, row }] : [];
    });
    wrap.replaceChildren();
    const existing = grid.querySelector(':scope > .qqa-sticker-tabs');
    if (existing) existing.remove();
    const bar = document.createElement('div');
    bar.className = 'qqa-sticker-tabs';
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '预设表情分组');
    grid.insertBefore(bar, wrap);
    const definitions = packs.map(pack => ({ key: pack.id, name: pack.name, pack })).concat(native);
    const pages = definitions.map((entry, i) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = 'qqa-sticker-tab-' + i;
      button.textContent = entry.name;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', 'qqa-sticker-page-' + i);
      button.onclick = () => select(i);
      const page = document.createElement('section');
      page.id = 'qqa-sticker-page-' + i;
      page.className = 'qqa-sticker-page';
      page.hidden = true;
      page.setAttribute('role', 'tabpanel');
      page.setAttribute('aria-labelledby', button.id);
      if (entry.pack) {
        page.dataset.qqaRole = entry.pack.id;
        // Build these images on first visit so the other pages don't decode off-screen.
      } else {
        page.append(entry.title, entry.row);
      }
      const hint = document.createElement('p');
      hint.className = 'qqa-sticker-pager-hint';
      hint.textContent = '左右滑动翻页 · ' + (i + 1) + ' / ' + definitions.length;
      page.append(hint);
      wrap.append(page);
      bar.append(button);
      return { ...entry, button, page, hint };
    });

    let index = -1;
    function select(next, focus = false) {
      next = Math.min(pages.length - 1, Math.max(0, next));
      if (!pages[next]) return;
      if (next !== index) {
        const prev = index;
        index = next;
        activeKey = pages[index].key;
        for (const [i, item] of pages.entries()) {
          const current = i === index;
          item.button.setAttribute('aria-selected', String(current));
          item.button.tabIndex = current ? 0 : -1;
          item.page.hidden = !current;
          item.page.classList.remove('qqa-enter-next', 'qqa-enter-prev');
          if (current && item.pack && !item.page.querySelector('.emoji-row')) {
            item.hint.before(roleRow(item.pack));
          }
          if (current && prev !== -1) item.page.classList.add(index > prev ? 'qqa-enter-next' : 'qqa-enter-prev');
        }
        wrap.scrollTop = 0;
        document.querySelector('.emoji-preview')?.classList.remove('show');
      }
      if (focus) pages[index].button.focus();
    }

    bar.addEventListener('keydown', event => {
      const choices = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: pages.length - 1 };
      if (!Object.hasOwn(choices, event.key)) return;
      event.preventDefault();
      select(choices[event.key], true);
    });

    let drag = null;
    let suppressClickUntil = 0;
    wrap.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      suppressClickUntil = 0;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
    });
    wrap.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (!drag.horizontal && Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { drag = null; return; }
      if (!drag.horizontal && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        drag.horizontal = true;
        wrap.setPointerCapture(event.pointerId);
      }
    });
    wrap.addEventListener('pointerup', event => {
      if (drag?.id !== event.pointerId) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (drag.horizontal || (Math.abs(dx) >= 42 && Math.abs(dx) > Math.abs(dy) * 1.35)) {
        suppressClickUntil = performance.now() + 350;
        if (Math.abs(dx) >= 42) select(index + (dx < 0 ? 1 : -1));
      }
      drag = null;
    });
    wrap.addEventListener('pointercancel', () => { drag = null; });
    wrap.addEventListener('click', event => {
      if (performance.now() >= suppressClickUntil) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    wrap.addEventListener('dragstart', event => event.preventDefault());

    let wheelDelta = 0, lastWheel = 0, lastFlip = 0;
    wrap.addEventListener('wheel', event => {
      const delta = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX;
      if (!delta || (!event.shiftKey && Math.abs(delta) <= Math.abs(event.deltaY))) return;
      event.preventDefault();
      const now = performance.now();
      if (now - lastWheel > 170 || Math.sign(delta) !== Math.sign(wheelDelta)) wheelDelta = 0;
      lastWheel = now;
      if (now - lastFlip < 330) return;
      wheelDelta += delta;
      if (Math.abs(wheelDelta) >= 48) {
        select(index + Math.sign(wheelDelta));
        lastFlip = now;
        wheelDelta = 0;
      }
    }, { passive: false });
    select(Math.max(0, pages.findIndex(page => page.key === activeKey)));
  }
  const observer = new MutationObserver(decorate);
  observer.observe(grid, { childList: true });
  grid[Symbol.for('qqc.preset.compilation.remove')] = () => {
    observer.disconnect();
    css.remove();
    delete grid.dataset.qqaStickerPager;
    delete grid[Symbol.for('qqc.preset.compilation.remove')];
    if (typeof renderStickers === 'function') renderStickers();
  };
  decorate();
  return { ok: true };
}

(() => {
  const grid=document.getElementById('emoji-grid');
  const root='/api/market/stickers';
  const remove=Symbol.for('qqc.preset.compilation.remove');
  const header=()=>({authorization:'Bearer '+state.token});
  let owner='',signature='',pending=null,last=0,hiddenNative=new Set();
  const manager=make('button','管理表情');
  manager.type='button';manager.hidden=true;
  manager.onclick=()=>void manage();
  document.querySelector('#emoji-panel header #close-emoji')?.before(manager);
  window.filterQqcNativeStickers=list=>owner===state.myId?list.filter(x=>!hiddenNative.has(x.url)):list;
  async function refresh(force=false){
    if(!grid||!state?.myId||(!force&&state.stickerTab!=='builtin'))return;
    if(pending){if(force){await pending;return refresh(true);}return;}
    if(!force&&Date.now()-last<4000)return;
    const account=state.myId;last=Date.now();
    if(owner&&owner!==account){grid[remove]?.();owner='';signature='';hiddenNative=new Set();}
    pending=api('/api/stickers/installed-market-packs',{cache:'no-store'}).then(d=>{
      if(account!==state.myId)return;
      const packs=d.packs||[], hidden=d.hiddenNative||[];
      const next=JSON.stringify([packs.map(p=>[p.id,p.items.map(i=>i.number)]),hidden.slice().sort()]);
      manager.hidden=state.stickerTab!=='builtin';
      if(owner===account&&next===signature&&(!packs.length||grid.dataset.qqaStickerPager))return;
      const detach=grid[remove];
      owner=account;signature=next;hiddenNative=new Set(hidden);
      if(detach)detach();else if(state.stickerTab==='builtin')renderStickers();
      if(packs.length){
        const counts=new Map();
        for(const p of packs)counts.set(p.name,1+(counts.get(p.name)||0));
        for(const p of packs)if(counts.get(p.name)>1)p.name=p.name+' · '+p.title;
        mountQqcPresetPlugin(packs);
      }
    }).catch(()=>{manager.hidden=true;}).finally(()=>{pending=null;});
    await pending;
  }
  window.refreshQqcPresetCompilation=()=>refresh(true);
  if(grid){
    new MutationObserver(()=>{
      if(state.stickerTab!=='builtin')manager.hidden=true;
      else if(owner&&owner===state.myId)manager.hidden=false;
      if(owner&&owner!==state?.myId){grid[remove]?.();owner='';signature='';hiddenNative=new Set();last=0;manager.hidden=true;}
      void refresh();
    }).observe(grid,{childList:true});
    document.getElementById('emoji-button')?.addEventListener('click',()=>{void refresh(true);});
    grid.addEventListener('click',e=>{if(e.target.closest('button')?.textContent==='预设表情')void refresh(true);});
  }
  function make(tag,text){const e=document.createElement(tag);if(text)e.textContent=text;return e;}
  const button=(text,fn)=>{const b=make('button',text);b.type='button';b.onclick=fn;return b;};
  function dialog(title){
    const d=make('dialog'),container=make('div'),line=make('p');
    // 2026-11-13：弹窗样式重做（原来没边框没间距，卡片挤在一起）
    d.style.cssText='width:min(640px,92vw);max-height:82vh;overflow:auto;padding:0;border:0;border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.28);background:#fff';
    const head=make('div');
    head.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid #e7ecf3;position:sticky;top:0;background:#fff;z-index:1';
    const h=make('h3',title);
    h.style.cssText='margin:0;font-size:17px;color:#1d2733';
    const closeBtn=button('关闭',()=>d.close());
    closeBtn.style.cssText='padding:6px 14px;border-radius:8px;border:1px solid #d8e0ea;background:#f5f7fa;color:#5a6675;font-size:13px;cursor:pointer';
    head.append(h,closeBtn);
    line.className='hint';line.setAttribute('role','status');
    line.style.cssText='padding:12px 20px 0;margin:0;font-size:13px;color:#7a8697';
    container.style.cssText='padding:0 20px 20px';
    container.append(line);
    d.append(head,container);document.body.append(d);d.addEventListener('close',()=>d.remove(),{once:true});d.showModal();
    return {d,container,line};
  }
  async function manage(){
    const {container,line}=dialog('管理表情');
    const content=make('div');container.append(content);
    const account=state.myId;
    async function change(data){
      if(account!==state.myId)throw Error('账号已切换，请重新打开');
      await api('/api/stickers/installed-market-packs/manage',{method:'POST',body:JSON.stringify(data)});
      await refresh(true);
    }
    function section(label,items,params){
      const box=make('details'),head=make('summary',label),list=make('div');
      list.style.cssText='display:flex;flex-wrap:wrap;gap:8px';
      box.append(head,list);content.append(box);
      box.addEventListener('toggle',()=>{
        if(!box.open||list.dataset.loaded)return;list.dataset.loaded='1';
        for(const item of items){
          const tile=make('div'),img=make('img'),name=make('div',item.action);
          tile.style.cssText='width:96px;overflow-wrap:anywhere';img.width=img.height=56;img.alt=item.action;img.loading='lazy';img.src=item.url;
          const b=button(item.hidden?'恢复':'移除',async()=>{
            b.disabled=true;
            try{await change({...params,...(params.source==='builtin'?{url:item.url}:{index:item.index}),op:item.hidden?'restore':'hide'});
              item.hidden=!item.hidden;b.textContent=item.hidden?'恢复':'移除';line.textContent=item.hidden?'已从自己的预设表情移除。':'已恢复到自己的预设表情。';
            }catch(e){line.textContent=e.message;}finally{b.disabled=false;}
          });
          b.setAttribute('aria-label',(item.hidden?'恢复 ':'移除 ')+item.action);
          b.addEventListener('click',()=>setTimeout(()=>b.setAttribute('aria-label',b.textContent+' '+item.action),600));
          tile.append(img,name,b);list.append(tile);
        }
      });
      return box;
    }
    async function load(){
      line.textContent='正在读取…';content.replaceChildren();
      const [d,b]=await Promise.all([api('/api/stickers/installed-market-packs?manage=1'),api('/api/stickers/builtin')]);
      const hidden=new Set(d.hiddenNative);
      for(const group of b.packs||[]){
        const items=(b.stickers||[]).filter(i=>i.pack===group.id).map(i=>({url:i.url,action:i.name,hidden:hidden.has(i.url)}));
        if(items.length)section('原装 · '+group.name,items,{source:'builtin'});
      }
      // 2026-11-13：按「包」聚合 —— 同一个 key 的多个分组合成一个块，
      // 标题只写一次，右侧给「删除这套表情」按钮。
      const byKey=new Map();
      for(const group of d.packs||[]){
        if(!byKey.has(group.key)) byKey.set(group.key,{title:group.title,key:group.key,groups:[]});
        byKey.get(group.key).groups.push(group);
      }
      for(const pack of byKey.values()){
        const wrap=make('details');
        wrap.style.cssText='margin:10px 0;border:1px solid #e5eaf2;border-radius:10px;padding:8px 12px';
        const head=make('summary');
        head.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;list-style:revert';
        const name=make('b',pack.title);
        const del=button('删除这套表情',async()=>{
          if(!confirm(`从自己的预设表情里移除「${pack.title}」？\n\n只影响你自己，以后想用可以再从市场下载。`))return;
          del.disabled=true;
          try{
            await change({source:'market',key:pack.key,op:'remove-pack'});
            await load();
            line.textContent='已删除：'+pack.title;
          }catch(e){line.textContent=e.message;del.disabled=false;}
        });
        del.style.cssText='padding:4px 12px;border-radius:7px;border:1px solid #f0c6c6;background:#fff5f5;color:#c0392b;font-size:12px;cursor:pointer;flex:0 0 auto';
        del.onclick=(e)=>{e.preventDefault();e.stopPropagation();};
        del.addEventListener('click',(e)=>{e.preventDefault();e.stopPropagation();});
        head.append(name,del);
        wrap.append(head);
        // 每个分组的图片
        for(const group of pack.groups){
          const sub=make('details');
          sub.style.cssText='margin:6px 0 6px 6px';
          const subHead=make('summary',group.name+' · '+group.items.length+' 张');
          subHead.style.cssText='cursor:pointer;font-size:13px;color:#5a6675';
          const grid=make('div');
          grid.style.cssText='display:flex;flex-wrap:wrap;gap:8px;margin-top:8px';
          sub.append(subHead,grid);
          sub.addEventListener('toggle',()=>{
            if(!sub.open||grid.dataset.loaded)return;
            grid.dataset.loaded='1';
            for(const item of group.items){
              const tile=make('div'),img=make('img'),label=make('div',item.action);
              tile.style.cssText='width:88px;overflow-wrap:anywhere;text-align:center;font-size:12px';
              img.width=img.height=52;img.alt=item.action;img.loading='lazy';img.src=item.url;
              tile.append(img,label);
              grid.append(tile);
            }
          });
          wrap.append(sub);
        }
        content.append(wrap);
      }
      line.textContent='删除只影响你自己的预设表情，可以随时从市场重新下载。';
    }
    try{await load();}catch(e){line.textContent=e.message;}
  }
  function upload(){
    const {d,container,line}=dialog('表情包投稿');
    const form=make('form'),title=make('input'),note=make('textarea'),file=make('input'),template=make('a','下载投稿模板');
    title.maxLength=60;note.maxLength=300;file.type='file';file.accept='.zip,application/zip';file.required=true;
    template.href='/qqa-sticker-template.zip';template.download='QQC-表情包投稿模板.zip';
    function label(name,input){const l=make('label',name);l.style.display='block';l.append(input);return l;}
    const submit=make('button','提交审核');submit.type='submit';submit.className='primary';
    form.append(label('标题（可读取包内 pack.json）',title),label('简介',note),label('表情包 ZIP',file),
      make('p','最多 30 MB、640 张静态 PNG、JPG 或 WebP。未写 pack.json 时，用文件夹作分组、文件名作动作名。'),template,submit);
    form.onsubmit=async e=>{
      e.preventDefault();const zip=file.files[0];if(!zip)return;
      if(zip.size>30*1024*1024){line.textContent='ZIP 不能超过 30 MB';return;}
      submit.disabled=true;line.textContent='正在上传并校验图片…';
      try{
        const q=new URLSearchParams({title:title.value,note:note.value});
        const response=await fetch(root+'?'+q,{method:'POST',headers:{...header(),'content-type':'application/zip'},body:zip});
        const result=await response.json();if(!response.ok)throw Error(result.error||'投稿失败');
        d.close();marketStatus('已提交审核，可在「我的表情投稿」查看进度。');
      }catch(e){line.textContent=e.message;submit.disabled=false;}
    };
    container.append(form);
  }
  const statusName={pending:'待审核',approved:'已上架',rejected:'未通过',delisted:'已下架'};
  async function preview(section,item){
    for(const group of item.groups||[]){
      const panel=make('details'),list=make('div');
      list.style.cssText='display:flex;flex-wrap:wrap;gap:8px';
      panel.append(make('summary',group.name+' · '+group.items.length+' 张'),list);section.append(panel);
      panel.addEventListener('toggle',async()=>{
        if(!panel.open||list.dataset.loaded)return;
        list.dataset.loaded='1';
        for(const x of group.items){
          if(!panel.isConnected)break;
          const figure=make('div'),img=make('img');img.width=img.height=64;img.alt=x.action;
          figure.append(img,make('div',x.action));list.append(figure);
          try{
            const res=await fetch(`${root}/${item.key}/preview/${x.index}`,{headers:header(),cache:'no-store'});
            if(!res.ok)throw Error();const src=URL.createObjectURL(await res.blob());
            img.onload=img.onerror=()=>URL.revokeObjectURL(src);img.src=src;
          }catch{img.alt=x.action+'（预览读取失败）';}
        }
      });
    }
  }
  async function works(review,showAll){
    const {container,line}=dialog(review?'审核表情包':'我的表情投稿');
    // 2026-11-13：管理员审核面板加「待审核 / 全部」切换
    if(review){
      const bar=make('div');
      bar.style.cssText='display:flex;gap:8px;margin:10px 0 0';
      const mk=(text,active,fn)=>{
        const b=button(text,fn);
        b.style.cssText='padding:6px 14px;border-radius:8px;font-size:13px;cursor:pointer;border:1px solid '+(active?'#3974d8':'#d8e0ea')+';background:'+(active?'#3974d8':'#fff')+';color:'+(active?'#fff':'#5a6675');
        return b;
      };
      bar.append(mk('待审核',!showAll,()=>{container.closest('dialog')?.remove();works(true,false);}));
      bar.append(mk('全部',!!showAll,()=>{container.closest('dialog')?.remove();works(true,true);}));
      container.append(bar);
    }
    line.textContent='正在读取…';
    try{
      const qs=review?(showAll?'/review?all=1':'/review'):'?mine=1';
      const data=await api(root+qs);
      // 待审核为空但全部有内容时给个提示
      line.textContent=data.items.length?'':(review&&!showAll?'没有待审核的表情包。切到「全部」可以看到已上架的。':'没有表情包。');
      for(const item of data.items){
        const section=make('section');section.className='market-card';
        section.style.cssText='margin:14px 0;padding:14px 16px;border:1px solid #e5eaf2;border-radius:12px;background:#fbfcfe';
        section.append(make('h4',item.title),make('p',`${item.author} · ${item.count} 张 · ${statusName[item.reviewStatus]||item.reviewStatus}`),make('p',item.note));
        if(item.reason)section.append(make('p','审核说明：'+item.reason));
        await preview(section,item);
        if(review){
          // 2026-11-13：管理员按当前状态显示对应操作
          const reason=make('input');reason.placeholder='理由（驳回/下架时必填，通过可留空）';reason.maxLength=200;
          const actions=[];
          const apply=async(status,okText)=>{
            if(status!=='approved'&&!reason.value.trim()){line.textContent='请填写理由';return;}
            for(const b of actions)b.disabled=true;
            try{
              await api(`${root}/${item.key}/review`,{method:'POST',body:JSON.stringify({status,reason:reason.value})});
              section.remove();
              line.textContent=okText;
              void renderMarket('stickers');
            }catch(e){line.textContent=e.message;for(const b of actions)b.disabled=false;}
          };
          if(item.reviewStatus==='pending'){
            actions.push(button('通过并上架',()=>apply('approved','已通过，市场已上架。')));
            actions.push(button('驳回',()=>apply('rejected','已驳回，作者可查看理由。')));
          } else if(item.reviewStatus==='approved'){
            actions.push(button('下架',()=>apply('delisted','已下架，市场里不再显示。')));
          } else if(item.reviewStatus==='delisted'){
            actions.push(button('重新上架',()=>apply('approved','已重新上架。')));
          } else if(item.reviewStatus==='rejected'){
            actions.push(button('重新上架',()=>apply('approved','已重新上架。')));
          }
          if(actions.length) section.append(reason,...actions);
          else section.append(make('p','（这个状态没有可执行的操作）'));
        } else {
          // 2026-11-13：作者自己的作品管理
          const apply=async(status,label)=>{
            const say={delisted:'已下架，市场里不再显示。',approved:'已重新上架。'}[status]||'操作完成。';
            for(const b of actions)b.disabled=true;
            try{
              await api(`${root}/${item.key}/owner`,{method:'POST',body:JSON.stringify({status})});
              line.textContent=say;
              section.remove();
              void renderMarket('stickers');
            }catch(e){line.textContent=e.message;for(const b of actions)b.disabled=false;}
          };
          const actions=[];
          if(item.reviewStatus==='approved') actions.push(button('下架',()=>apply('delisted')));
          if(item.reviewStatus==='delisted') actions.push(button('重新上架',()=>apply('approved')));
          if(item.reviewStatus==='pending') actions.push(button('撤回投稿',async()=>{
            for(const b of actions)b.disabled=true;
            try{await api(`${root}/${item.key}/owner`,{method:'POST',body:JSON.stringify({status:'delisted'})});}
            catch(e){/* pending 不能走 owner，用 review 撤回 */}
            line.textContent='已撤回投稿。';section.remove();void renderMarket('stickers');
          }));
          if(actions.length) section.append(...actions);
        }
        container.append(section);
      }
    }catch(e){line.textContent=e.message;}
  }
  let toolbar;
  window.configureQqcStickerMarket=(data)=>{
    toolbar?.remove();toolbar=null;
    if(!data?.enabled)return;
    const list=document.getElementById('market-list');if(!list)return;
    toolbar=make('div');toolbar.className='market-card-head';
    // 2026-11-13：把「我的表情投稿」改成「我的作品」，和市场的「我的作品」叫法统一
    toolbar.append(button('投稿表情包',upload),button('我的作品',()=>works(false)));
    if(data.canReview)toolbar.append(button('审核表情包',()=>works(true,false)));
    list.before(toolbar);
  };
})();
