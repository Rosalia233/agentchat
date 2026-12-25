function createAutoPickup({active,ready,actor,state,drops,pickup,notify,now=()=>performance.now()}){
  let pending=null,lastCheck=0,lastHint=-Infinity;const retry=new Map();
  function offset(d){if(pending?.id!==d.id)return{x:0,y:0};const t=Math.min(1,Math.max(0,(now()-pending.at)/220)),ease=t*t*(3-2*t);return{x:(actor.x-d.x)*ease,y:(actor.y-18-d.y)*ease};}
  function update(){
    const at=now();if(pending)return;if(!active()||!ready()||document.visibilityState==='hidden'||at-lastCheck<120)return;lastCheck=at;
    const nearby=drops().filter(d=>Number.isFinite(d.x)&&Number.isFinite(d.y)&&Math.hypot(d.x-actor.x,d.y-actor.y)<=68&&(retry.get(d.id)||0)<=at).sort((a,b)=>Math.hypot(a.x-actor.x,a.y-actor.y)-Math.hypot(b.x-actor.x,b.y-actor.y));
    for(const d of nearby){
      try{const current=state(),preview=structuredClone(current);preview[d.type]||={};preview[d.type][d.kind]=(preview[d.type][d.kind]||0)+d.quantity;GameInventory.assertCapacity(current,preview);}catch{retry.set(d.id,at+10000);if(at-lastHint>10000){lastHint=at;notify('背包已满，掉落物会留在地上，整理后靠近即可拾取。');}continue;}
      const task={id:d.id,at};pending=task;
      setTimeout(async()=>{try{if(!active()||!ready()||Math.hypot(actor.x-d.x,actor.y-d.y)>90||!drops().some(v=>v.id===d.id))return;await pickup(d);}catch(e){retry.set(d.id,now()+10000);if(now()-lastHint>10000){lastHint=now();notify(e.message||'拾取暂未完成，物品会留在地上。');}}finally{if(pending===task)pending=null;}},220);
      break;
    }
    if(retry.size>200){const ids=new Set(drops().map(d=>d.id));for(const id of retry.keys())if(!ids.has(id))retry.delete(id);}
  }
  return{update,offset,get pending(){return!!pending;}};
}
