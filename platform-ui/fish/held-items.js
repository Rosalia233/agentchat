const WorldHeld=(()=>{
  let key=null,pending=false;
  function entry(){const s=window.__whale?.life.state.garden;return s&&GameInventory.entries(s).find(e=>e.key===key)||null;}
  function select(value){key=value?.key||null;}
  function food(e){return e&&(e.type==='food'||e.type==='inventory'&&ItemQuality.parse(e.id).base!=='wheat'&&(!GardenModel.crops[ItemQuality.parse(e.id).base]?.product||ItemQuality.parse(e.id).base==='milk'));}
  document.addEventListener('pointerdown',async e=>{
    if(e.button!==0||!(e.target instanceof HTMLCanvasElement)||e.target.closest('button'))return;
    const item=entry(),w=window.__whale;if(!food(item)||!w)return;
    const canvas=e.target,scene=[w.garden,w.quarry,w.forest,w.street.interior,w.street].find(s=>s.active&&(s.view?.canvas||s.world?.canvas)===canvas);
    let actor=scene?.actor,point=(scene?.view||scene?.world)?.point(e),height=actor?.renderHeight||72;
    if(!actor&&canvas.id==='game'){const r=canvas.getBoundingClientRect();actor=w.girl;point={x:(e.clientX-r.left)*canvas.width/r.width,y:(e.clientY-r.top)*canvas.height/r.height};height=170;}
    if(!actor&&w.park.active&&w.park.panel.contains(canvas)){const me=w.park.peers.get(w.park.self);if(me){actor={x:me.drawX,y:me.drawY};point=w.park.point(e);height=w.park.scene==='park'?72:125;}}
    if(!actor||!point||Math.abs(point.x-actor.x)>height*.45||point.y<actor.y-height||point.y>actor.y+12)return;
    e.preventDefault();e.stopImmediatePropagation();if(pending)return;
    const status=document.getElementById('room-bot-status');if(scene?.busy){status.textContent='先等手上的这一下完成，再吃东西';return;}
    pending=true;try{const text=await w.life.economyAction(item.type==='food'?{tool:'use',itemId:item.id}:{tool:'eat',kind:item.id});w.life.record(text);status.textContent=text;window.fishInventoryHUD?.refresh(true);}catch(error){status.textContent=error.message;}finally{pending=false;}
  },true);
  function draw(){}
  return{select,entry,food,draw,get key(){return key;}};
})();
