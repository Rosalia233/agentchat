function createChestUI({parent,life,onOpen}){
  const panel=document.createElement('section');panel.className='game-overlay chest-ui';panel.hidden=true;
  panel.setAttribute('role','dialog');panel.setAttribute('aria-label','收纳箱');
  const style=document.createElement('style');style.textContent=`
    .chest-ui{z-index:35!important;inset:45px 10px auto 10px!important;max-width:580px;max-height:calc(100% - 111px);margin:0 auto;box-sizing:border-box;pointer-events:auto;overscroll-behavior:contain}
    .chest-ui header{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.chest-ui header b{margin-right:auto}
    .chest-ui .chest-grid{display:grid;grid-template-columns:repeat(9,minmax(0,1fr));gap:0;width:100%;margin:7px 0}
    .chest-ui button.chest-slot{position:relative;display:block;aspect-ratio:1;width:100%;min-width:0;height:auto;min-height:0;margin:0;padding:2px;border:3px solid #795d39;border-radius:0;background:#d8b982;box-shadow:inset 3px 3px #a17e49,inset -3px -3px #f2d9a3;color:#4b3a24;touch-action:manipulation}
    .chest-ui .chest-slot canvas{width:100%;height:auto;aspect-ratio:1;display:block;image-rendering:pixelated}.chest-ui .chest-slot small{position:absolute;right:3px;bottom:1px;font:12px Microsoft YaHei;color:#fff5d1;text-shadow:1px 1px #4b3a24,-1px -1px #4b3a24;pointer-events:none}
    .chest-ui .chest-slot.chest-selected{outline:3px solid #fff0bd;outline-offset:-5px}.chest-ui .chest-slot:focus-visible{outline:3px solid #4b693e;outline-offset:-5px}
    .chest-ui p{margin:5px 0;line-height:1.5}.chest-ui button:disabled{opacity:.6}.chest-ui .chest-status{min-height:1.5em}
    @media(max-width:480px){.chest-ui{padding:7px!important;font-size:12px!important}.chest-ui button.chest-slot{border-width:2px;padding:1px}.chest-ui .chest-slot small{font-size:10px;right:1px}.chest-ui header{gap:5px}}
  `;panel.append(style);
  const header=document.createElement('header'),title=document.createElement('b'),sort=document.createElement('button'),closeButton=document.createElement('button');
  title.textContent='收纳箱 · 27格';sort.textContent='整理格子';closeButton.textContent='关闭';sort.className=closeButton.className='pixel-button';header.append(title,sort,closeButton);
  const hint=document.createElement('p');hint.textContent='点背包物品存入，点箱内物品取出；也可以拖放到指定格子。存取不耗游戏时间。';
  const chestGrid=document.createElement('div');chestGrid.className='chest-grid chest-storage';chestGrid.setAttribute('aria-label','箱内物品');
  const bagTitle=document.createElement('b');bagTitle.textContent='背包';const bagGrid=document.createElement('div');bagGrid.className='chest-grid chest-bag';bagGrid.setAttribute('aria-label','背包中可存放的物品');
  const status=document.createElement('p');status.className='chest-status';status.setAttribute('role','status');
  panel.append(header,hint,chestGrid,bagTitle,bagGrid,status);parent.append(panel);
  let id=null,busy=false,organize=false,selected=null,lastFocus=null;
  const state=()=>life.state.garden;
  function current(){return Chests.list(state()).find(v=>v.id===id);}
  function entries(){return GameInventory.entries(state()).filter(e=>Chests.types.has(e.type));}
  function label(v){return GameInventory.entries({[v.type]:{[v.id]:v.quantity}}).find(e=>e.type===v.type&&e.id===v.id)?.name||v.id;}
  function close(){panel.hidden=true;selected=null;lastFocus?.focus?.({preventScroll:true});}
  async function act(input){if(busy||panel.hidden)return;busy=true;render();try{status.textContent=await life.economyAction({tool:'container',chestId:id,...input});if(input.action==='pickup')close();}catch(e){status.textContent=e.message;}finally{busy=false;render();}}
  function deposit(entry,slot){if(!entry||!Chests.types.has(entry.type)||!current())return false;
    const slots=current().slots,available=state()[entry.type]?.[entry.id]||0;
    const room=slot==null?slots.reduce((sum,v)=>sum+(!v?Chests.stackLimit:v.type===entry.type&&v.id===entry.id?Chests.stackLimit-v.quantity:0),0):!slots[slot]?Chests.stackLimit:slots[slot].type===entry.type&&slots[slot].id===entry.id?Chests.stackLimit-slots[slot].quantity:0;
    if(room<1){status.textContent='这一格放不下这种物品，请选空格或相同物品';return true;}
    if(available<1){status.textContent='这件物品已经不在背包中';return true;}
    act({action:'deposit',type:entry.type,itemId:entry.id,quantity:Math.min(available,room),...(slot==null?{}:{slot})});return true;
  }
  function payload(e){try{const raw=e.dataTransfer.getData('application/x-fish-chest');if(raw){const p=JSON.parse(raw);if(p.chestId===id&&Number.isInteger(p.slot))return p;}}catch{}return null;}
  function paint(button,v,name){button.replaceChildren();button.title=v?name+' ×'+v.quantity:'空格';button.setAttribute('aria-label',button.title);if(!v)return;
    const canvas=document.createElement('canvas');canvas.width=canvas.height=48;canvas.getContext('2d').drawImage(ItemRenderer.draw({type:v.type,id:v.id}),0,0);const n=document.createElement('small');n.textContent=v.quantity>1?v.quantity:'';button.append(canvas,n);
  }
  function render(){if(panel.hidden)return;const chest=current();if(!chest){close();return;}Chests.get(state(),id);
    sort.disabled=busy;sort.textContent=organize?'结束整理':'整理格子';sort.setAttribute('aria-pressed',String(organize));
    chestGrid.replaceChildren();for(let i=0;i<Chests.size;i++){const v=chest.slots[i],button=document.createElement('button');button.className='chest-slot';button.dataset.slot=i;button.disabled=busy;button.classList.toggle('chest-selected',selected===i);paint(button,v,v?label(v):'');button.draggable=!!v&&!busy;
      button.onclick=()=>{if(organize){if(selected==null){if(v){selected=i;status.textContent='选择目标格子交换或合并';render();}}else{const from=selected;selected=null;act({action:'move',from,to:i});}}else if(v)act({action:'take',slot:i});};
      button.ondragstart=e=>{e.dataTransfer.setData('application/x-fish-chest',JSON.stringify({chestId:id,slot:i}));e.dataTransfer.effectAllowed='move';};
      button.ondragover=e=>{e.preventDefault();e.dataTransfer.dropEffect='move';};button.ondrop=e=>{e.preventDefault();e.stopPropagation();const p=payload(e);if(p)act({action:'move',from:p.slot,to:i});else deposit(entries().find(v=>v.key===e.dataTransfer.getData('text/plain')),i);};chestGrid.append(button);
    }
    const bag=entries();bagTitle.textContent='背包 · '+bag.length+'种可存放物品';bagGrid.replaceChildren();for(const entry of bag){const button=document.createElement('button');button.className='chest-slot';button.disabled=busy;button.dataset.itemKey=entry.key;paint(button,{...entry,quantity:entry.count},entry.name);button.onclick=()=>deposit(entry);button.draggable=!busy;button.ondragstart=e=>{e.dataTransfer.setData('text/plain',entry.key);e.dataTransfer.effectAllowed='move';};bagGrid.append(button);}
    if(!bag.length){const p=document.createElement('p');p.textContent='背包里暂时没有可存放的物品';bagGrid.append(p);}
  }
  bagGrid.ondragover=e=>e.preventDefault();bagGrid.ondrop=e=>{e.preventDefault();e.stopPropagation();const p=payload(e);if(p)act({action:'take',slot:p.slot});};
  document.addEventListener('fish-inventory-drop',e=>{if(panel.hidden||!panel.contains(e.detail.target))return;const slot=e.detail.target.closest?.('.chest-storage .chest-slot');if(slot&&deposit(e.detail.entry,Number(slot.dataset.slot)))e.detail.handled=true;});
  closeButton.onclick=close;sort.onclick=()=>{organize=!organize;selected=null;status.textContent=organize?'依次点选两个箱内格子，交换或合并物品。':'';render();};
  panel.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close();}});
  window.addEventListener('fish-economy-changed',render);window.addEventListener('fish-item-art-ready',render);
  return{panel,render,close,open(next){if(busy)return;Chests.get(state(),next);id=next;selected=null;organize=false;status.textContent='';lastFocus=document.activeElement;onOpen?.();const host=parent.closest('.garden-panel')?.querySelector('.game-viewport')||parent;host.append(panel);panel.hidden=false;render();closeButton.focus({preventScroll:true});},get opened(){return panel.hidden?null:id;},get busy(){return busy;}};
}
