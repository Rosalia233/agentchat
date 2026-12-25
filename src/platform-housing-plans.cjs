const HousingPlans=(()=>{
  const farm=()=>typeof FarmWorld!=='undefined'?FarmWorld:require('./platform-farm-world.cjs');
  const rules=()=>typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs');
  const sizes={coop:{w:6,h:4},barn:{w:7,h:4}};
  const levels=[null,{coins:1800,wood:160,stone:60,days:2,capacity:4},{coins:3600,wood:240,stone:100,days:2,capacity:8},{coins:7200,wood:400,stone:180,days:3,capacity:12}];
  function quote(kind,level){const c=levels[level];if(!c||!sizes[kind])return null;const factor=kind==='barn'?1.5:1;return{...c,coins:Math.round(c.coins*factor),wood:Math.round(c.wood*factor),stone:Math.round(c.stone*factor),hours:c.days*20};}
  function validate(s,kind,x,y,ignoreId){const F=farm(),f=F.normalize(s),size=sizes[kind];if(!size)throw Error('请选择鸡舍或牛棚');const own=f.pens.find(p=>p.id===ignoreId);
    function clear(px,py){const k=F.key(px,py),pen=F.penAt(f,px,py);if(!F.legal(px,py)||F.resource(s,px,py)||f.fields[k]||f.fences[k]||f.torches[k]||pen&&pen!==own||F.machineAt(f,px,py)||f.drying.some(d=>d.x===px&&d.y===py)||F.townRoad(px,py)||(px<=7&&py<=10)||(px>=27&&px<=29&&py<13)||(px===32&&py===10))throw Error('需要清理好的'+size.w+'×'+size.h+'空地，不能压住作物、设施或入口');}
    for(let dy=0;dy<size.h;dy++)for(let dx=0;dx<size.w;dx++)clear(x+dx,y+dy);
    clear(x+Math.floor(size.w/2),y+size.h);return size;
  }
  function move(s,input){if(input.shop!=='carpenter')throw Error('请到木匠处委托搬迁');const F=farm(),f=F.normalize(s),p=f.pens.find(p=>p.id===input.id);if(!p||!sizes[p.kind])throw Error('找不到可搬迁的动物住房');if(f.pens.some(p=>p.readyAt>Date.now()))throw Error('木匠正在施工，完工后再委托搬迁');const size=validate(s,p.kind,input.x,input.y,p.id),dx=input.x-p.x,dy=input.y-p.y;
    for(const d of f.animalDrops||[])if(d.penId===p.id){d.x+=dx*48;d.y+=dy*48;}
    Object.assign(p,{x:input.x,y:input.y,...size,housingVersion:2});for(let dy=0;dy<size.h;dy++)for(let dx=0;dx<size.w;dx++)f.cleared[F.key(p.x+dx,p.y+dy)]=true;
    return '木匠搬好了'+(p.kind==='coop'?'鸡舍':'牛棚')+'，动物和产物都保留在原建筑里。';
  }
  return{sizes,levels,quote,validate,move};
})();
if(typeof module!=='undefined')module.exports=HousingPlans;
