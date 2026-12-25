function createSleepPrompt({root,morning}){
  const dialog=document.createElement('dialog');dialog.className='sleep-prompt';dialog.setAttribute('aria-label','睡到第二天');
  dialog.innerHTML='<h3>睡到第二天吗？</h3><p>睡一晚，第二天早上 06:00 起床。<br>精力与心情补满，饥饿清空。</p><p class="sleep-error" role="status"></p><div><button type="button" class="sleep-cancel">先躺一会儿</button><button type="button" class="sleep-confirm">确定，睡到明早</button></div>';
  const style=document.createElement('style');style.textContent='.sleep-prompt{pointer-events:auto;background:#dfc38d;color:#493b2b;border:4px solid #88683f;border-radius:2px;max-width:min(380px,80vw);padding:18px;font:14px/1.8 Microsoft YaHei;box-shadow:inset 0 0 0 2px #f4dfa9}.sleep-prompt::backdrop{background:#101b2470}.sleep-prompt h3{margin:0}.sleep-prompt .sleep-error{color:#8b3d2b}.sleep-prompt button{margin:4px}';document.head.append(style);root.append(dialog);
  let offered=false,pending=false;const yes=dialog.querySelector('.sleep-confirm'),no=dialog.querySelector('.sleep-cancel');
  function open(){if(!window.__whale?.bed.sleeping||pending)return;dialog.querySelector('.sleep-error').textContent='';if(!dialog.open)dialog.showModal();}
  no.onclick=()=>dialog.close();morning.onclick=open;
  yes.onclick=async()=>{const w=window.__whale;if(pending||!w?.bed.sleeping)return;pending=true;yes.disabled=no.disabled=morning.disabled=true;
    try{yes.textContent='正在准备睡觉…';dialog.querySelector('.sleep-error').textContent='正在确认上一项操作，随后会自动入睡。';await w.life.waitEconomy?.();dialog.querySelector('.sleep-error').textContent='';await RoomTransition.run(async()=>{const text=await w.life.economyAction({tool:'sleep'});w.bed.wake();w.life.action('happy',3);w.life.record(text+' 06:00起床，精力、心情已恢复，饥饿清空。');w.life.save();dialog.close();});showShippingReport(w.life.state.garden.shippingReport);}
    catch(e){dialog.querySelector('.sleep-error').textContent=e.message;}
    finally{pending=false;yes.textContent='确定，睡到明早';yes.disabled=no.disabled=morning.disabled=false;}
  };
  dialog.addEventListener('cancel',e=>{if(pending)e.preventDefault();});
  document.addEventListener('keydown',e=>{if(dialog.open&&['w','a','s','d','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();e.stopImmediatePropagation();}},true);
  return{dialog,open,update(){const sleeping=!!window.__whale?.bed.sleeping;if(!sleeping){offered=false;if(dialog.open&&!pending)dialog.close();}else if(!offered){offered=true;open();}}};
}
