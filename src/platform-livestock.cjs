const Livestock=(()=>{
  const farm=()=>typeof FarmWorld!=='undefined'?FarmWorld:require('./platform-farm-world.cjs');
  const rules=()=>typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs');
  const quality=()=>typeof ItemQuality!=='undefined'?ItemQuality:require('./platform-item-quality.cjs');
  const inventory=()=>typeof GameInventory!=='undefined'?GameInventory:require('./platform-inventory.cjs');
  function settle(s,now=Date.now()){const F=farm(),R=rules(),f=F.normalize(s),day=R.time(s,now).day;f.animalDrops||=[];let changed=false;
    for(const a of f.animals){if(!a.fed)continue;if(!Number.isInteger(a.feedDay)){a.feedDay=Number.isFinite(a.readyTick)?Math.floor(a.readyTick/R.dayMinutes):a.readyAt&&a.readyAt<=now?Math.max(0,day-1):day;changed=true;}
      if(a.feedDay>=day||a.producedForDay>=a.feedDay)continue;const pen=f.pens.find(p=>p.id===a.penId);if(!pen)continue;
      const seed=[...a.id].reduce((n,c)=>R.hash(n,c.charCodeAt(0)),f.seed),rank=quality().roll(R.hash(seed,a.feedDay)),itemId=quality().key(a.kind==='chicken'?'egg':'milk',rank);
      if(a.kind==='chicken'){const id='egg_'+a.id+'_'+a.feedDay;if(!f.animalDrops.some(d=>d.id===id)){const i=f.animals.filter(p=>p.penId===a.penId).indexOf(a);f.animalDrops.push({id,penId:pen.id,itemId,quantity:1,x:(pen.x+.7+i%4)*48+(a.feedDay%3-1)*8,y:(pen.y+pen.h+.65+Math.floor(i/4)*.45)*48});}}
      else a.milkReady={day,rank,itemId};a.producedForDay=a.feedDay;a.fed=false;a.readyAt=0;delete a.readyTick;changed=true;
    }return changed;
  }
  function pickup(s,id){const f=farm().normalize(s),drops=f.animalDrops||=[],i=drops.findIndex(d=>d.id===id);if(i<0)throw Error('这个鸡蛋已经被捡走');const d=drops[i],count=(s.inventory[d.itemId]||0)+d.quantity;inventory().assertCapacity(s,{...s,inventory:{...s.inventory,[d.itemId]:count}});s.inventory[d.itemId]=count;drops.splice(i,1);return '捡起了'+quality().label(d.itemId,'鸡蛋')+'，已放入背包。';}
  function milk(s,animals,now=Date.now()){const day=rules().time(s,now).day,ready=animals.filter(a=>a.kind==='cow'&&a.milkReady&&(a.milkedDay||0)<day);if(!ready.length)throw Error('今天还没有可以挤取的牛奶，请每天喂食并在次日来看看');const next={...s.inventory};for(const a of ready)next[a.milkReady.itemId]=(next[a.milkReady.itemId]||0)+1;inventory().assertCapacity(s,{...s,inventory:next});s.inventory=next;for(const a of ready){a.milkedDay=day;a.milkReady=null;}return '挤好了'+ready.length+'瓶牛奶，品质标在奶瓶上，可以存放或出售。';}
  return{settle,pickup,milk};
})();
if(typeof module!=='undefined')module.exports=Livestock;
