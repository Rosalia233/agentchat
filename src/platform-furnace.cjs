const Furnaces=(()=>{
  const R=typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs'),minutes={copper:30,iron:120,gold:300,diamond:480};
  const farm=()=>typeof FarmWorld!=='undefined'?FarmWorld:require('./platform-farm-world.cjs');
  function list(s){return farm().normalize(s).furnaces||=([]);}
  const footprint=f=>({w:f.w||2,h:f.h||1});
  function at(s,x,y){return list(s).find(f=>x>=f.x&&x<f.x+footprint(f).w&&y>=f.y&&y<f.y+footprint(f).h);}
  function settle(s,now=Date.now()){let changed=false;for(const f of list(s))if(f.job&&R.ticks(s,now)>=f.job.readyTick){f.output={kind:f.job.kind,quantity:1};f.job=null;changed=true;}return changed;}
  function start(s,f,now){if(f.job||f.output||!f.ore||f.ore.quantity<5||f.coal<1)return false;f.ore.quantity-=5;f.coal--;f.job={kind:f.ore.kind,startedTick:R.ticks(s,now),readyTick:R.ticks(s,now)+minutes[f.ore.kind]};if(!f.ore.quantity)f.ore=null;return true;}
  function act(s,input,now=Date.now()){
    settle(s,now);const F=farm(),all=list(s),action=input.action;
    if(action==='place'){
      const{x,y}=input,f=F.normalize(s),k=F.key(x,y);if(!(s.placeables?.furnace>0))throw Error('先制作熔炉，再拿在手上摆放');
      for(let dx=0;dx<2;dx++){const px=x+dx,cell=F.key(px,y);if(!F.legal(px,y)||F.resource(s,px,y)||f.fields[cell]||f.torches[cell]||F.penAt(f,px,y)||f.fences[cell]||f.drying.some(v=>v.x===px&&v.y===y)||F.machineAt(f,px,y))throw Error('熔炉需要横向两格清理好的空地');}
      if(all.length>=32)throw Error('最多摆放32座熔炉');s.placeables.furnace--;all.push({id:'furnace_'+now+'_'+all.length,x,y,w:2,h:1,ore:null,coal:0,job:null,output:null});f.cleared[k]=true;f.cleared[F.key(x+1,y)]=true;return '放好了熔炉，手持矿石或煤点击它装料。';
    }
    if(action==='pickupDrop'){const drops=F.normalize(s).machineDrops||[],i=drops.findIndex(v=>v.id===input.id);if(i<0)throw Error('这份掉落已经被捡走');const d=drops[i];s[d.type]||={};s[d.type][d.kind]=(s[d.type][d.kind]||0)+d.quantity;drops.splice(i,1);return '捡起了地上的物品。';}
    const f=all.find(v=>v.id===input.id);if(!f)throw Error('找不到这座熔炉');
    if(action==='load'){
      const kind=input.kind,quantity=input.quantity??(kind==='coal'?1:5);if(!Number.isSafeInteger(quantity)||quantity<1||quantity>99)throw Error('装料数量不正确');if(!(kind==='coal'||Object.hasOwn(minutes,kind)))throw Error('只能装入原矿或煤');if((s.materials[kind]||0)<quantity)throw Error('背包里的材料不足');
      if(kind==='coal'){if(f.coal+quantity>99)throw Error('燃料格最多放99份煤');f.coal+=quantity;}else{if(f.ore&&f.ore.kind!==kind)throw Error('先取回原料格里的其他矿石');if((f.ore?.quantity||0)+quantity>99)throw Error('原料格最多放99份矿石');f.ore={kind,quantity:(f.ore?.quantity||0)+quantity};}
      s.materials[kind]-=quantity;const lit=start(s,f,now);return lit?'矿石和煤已投入，炉火开始烧炼。':'材料放进了熔炉，烧炼每锭需要5份同类原矿和1份煤。';
    }
    if(action==='collect'){if(!f.output)throw Error(f.job?'还在烧炼，等游戏时间走完再来':'还没有烧好的金属锭');s.bars[f.output.kind]=(s.bars[f.output.kind]||0)+f.output.quantity;f.output=null;start(s,f,now);return '取出了烧好的金属锭。';}
    if(action==='takeOre'||action==='takeCoal'){if(action==='takeOre'){if(!f.ore)throw Error('原料格是空的');s.materials[f.ore.kind]=(s.materials[f.ore.kind]||0)+f.ore.quantity;f.ore=null;}else{s.materials.coal=(s.materials.coal||0)+f.coal;f.coal=0;}return '把未使用的材料收回背包。';}
    if(action==='pickup'){const drops=F.normalize(s).machineDrops||=([]),items=[];if(f.ore)items.push({type:'materials',kind:f.ore.kind,quantity:f.ore.quantity});if(f.coal)items.push({type:'materials',kind:'coal',quantity:f.coal});if(f.output)items.push({type:'bars',kind:f.output.kind,quantity:f.output.quantity});if(f.job){items.push({type:'materials',kind:f.job.kind,quantity:5},{type:'materials',kind:'coal',quantity:1});}for(const [i,item]of items.entries())drops.push({...item,id:f.id+'_drop_'+now+'_'+i,x:(f.x+.5)*48+(i%3-1)*20,y:(f.y+1.3)*48+Math.floor(i/3)*18});all.splice(all.indexOf(f),1);s.placeables||={};s.placeables.furnace=(s.placeables.furnace||0)+1;return items.length?'拆下了熔炉，里面的物品落在地上，点选拾取。':'收起了空熔炉。';}
    throw Error('未知熔炉操作');
  }
  return{minutes,list,settle,act,at,footprint};
})();
if(typeof module!=='undefined')module.exports=Furnaces;
