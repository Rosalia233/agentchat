const FarmWorld=(()=>{
  const R=typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs');
  const garden=()=>typeof GardenModel!=='undefined'?GardenModel:require('./platform-garden.cjs');
  const layout=typeof QuarryLayout!=='undefined'?QuarryLayout:require('./platform-quarry-layout.cjs');
  const normalized=new WeakSet();
  const W=2304,H=1728,T=48,key=(x,y)=>x+','+y;
  const townRoadPoints=Array.from({length:25},(_,i)=>{const t=i/24,u=1-t;return[u*u*u*1344+3*u*u*t*1400+3*u*t*t*1900+t*t*t*2232,u*u*u*600+3*u*u*t*900+3*u*t*t*780+t*t*t*900];});
  function townRoad(x,y){const px=(x+.5)*48,py=(y+.5)*48;if(px<1280||py<540||py>980)return false;return townRoadPoints.slice(1).some(([bx,by],i)=>{const[ax,ay]=townRoadPoints[i],dx=bx-ax,dy=by-ay,t=Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/(dx*dx+dy*dy)));return Math.hypot(px-ax-dx*t,py-ay-dy*t)<58;});}
  const materials={wood:{name:'木材',price:1},stone:{name:'石头',price:1},fiber:{name:'纤维',price:1},coal:{name:'煤',price:2},copper:{name:'铜矿',price:3},iron:{name:'铁矿',price:7},gold:{name:'金矿',price:16},diamond:{name:'钻石',price:60}};
  const tiers=[{name:'石',power:1,coins:0,cost:{},hours:0},{name:'铜',power:2,coins:1000,cost:{copper:5},hours:2},{name:'铁',power:3,coins:2500,cost:{iron:5},hours:6},{name:'金',power:5,coins:6000,cost:{gold:5},hours:12},{name:'钻石',power:8,coins:15000,cost:{diamond:5},hours:24}];
  const barNames={copper:'铜锭',iron:'铁锭',gold:'金锭',diamond:'钻石晶锭'},smeltSeconds={copper:30,iron:60,gold:120,diamond:180};
  const durability={tree:12,rock:10,grass:1,branch:2,coal:9,bigTree:36,bigRock:48,copper:14,iron:18,gold:24,diamond:32};
  const minimum={bigTree:1,bigRock:2,iron:1,gold:2,diamond:3};
  function gathering(s){s.bars||={copper:0,iron:0,gold:0,diamond:0};s.forge||={smelts:[],upgrades:[]};s.gameEpoch||=Date.now();s.materials||={};for(const id of Object.keys(materials))s.materials[id]||=0;s.tools||={axe:0,pick:0};for(const id of ['axe','pick'])if(!Number.isInteger(s.tools[id])||s.tools[id]<0||s.tools[id]>4)s.tools[id]=0;return s.tools;}
  const day=now=>new Date(now+28800000).toISOString().slice(0,10);
  function quarry(s,now=Date.now()){gathering(s);s.quarry||={unlocked:1,day:String(R.time(s,now).day),floors:{}};if(s.quarry.day!==String(R.time(s,now).day)){s.quarry.day=String(R.time(s,now).day);s.quarry.floors={};}return s.quarry;}
  function ore(s,floor,index){if(!Number.isInteger(floor)||floor<1||floor>30||!Number.isInteger(index)||index<0||index>=layout.nodes(s,floor).length)return null;
    const n=hash(normalize(s).seed+floor*991,index,floor)%10000,coal=4+Math.min(6,floor*.2),copper=2+Math.min(8,floor*.8),iron=floor>10?Math.min(18,(floor-10)*.8):0,gold=floor>20?(floor-20)*.45:0,diamond=floor>=28?(floor-27)*.3:0;let total=0;
    for(const [id,chance]of [['coal',coal],['copper',copper],['iron',iron],['gold',gold],['diamond',diamond]]){total+=chance*100;if(n<total)return index<6&&['iron','gold','diamond'].includes(id)?'rock':id;}return 'rock';
  }
  function quarryFloor(s,floor,now=Date.now()){const q=quarry(s,now);if(!Number.isInteger(floor)||floor<1||floor>30||floor>q.unlocked)throw Error('先在上一层找到向下的梯子');const f=q.floors[floor]||=( {hits:{},cleared:{}} );if(floor>=30)delete f.ladder;if(floor<30&&!f.ladder&&Object.keys(f.cleared).length>=6){const index=Number(Object.keys(f.cleared)[0]),point=layout.nodes(s,floor)[index];f.ladder={...point,index};q.unlocked=Math.max(q.unlocked,Math.min(30,floor+1));}return f;}
  function jobTime(s,j,now){if(j.readyTick===undefined)j.readyTick=R.ticks(s,now)+Math.max(0,(j.readyAt||now)-now)/1000;j.readyAt=now+(j.readyTick-R.ticks(s,now))*R.minuteMs;return j.readyTick<=R.ticks(s,now);}
  function settleForge(s,now=Date.now()){gathering(s);let changed=settleHusbandry(s,now);for(const j of s.forge.smelts.filter(j=>jobTime(s,j,now))){s.bars[j.kind]=(s.bars[j.kind]||0)+j.quantity;changed=true;}s.forge.smelts=s.forge.smelts.filter(j=>!jobTime(s,j,now));for(const j of s.forge.upgrades.filter(j=>jobTime(s,j,now))){s.tools[j.kind]=Math.max(s.tools[j.kind],j.level);changed=true;}s.forge.upgrades=s.forge.upgrades.filter(j=>!jobTime(s,j,now));return changed;}
  function gameTime(s,now=Date.now()){return R.time(s,now);}
  function smelt(){throw Error('请在后院摆放熔炉，投入矿石和煤烧炼');}
  function upgrade(s,input,now=Date.now()){settleForge(s,now);const id=input.kind;if(!['axe','pick'].includes(id))throw Error('请选择斧头或镐子');const level=s.tools[id]+1,t=tiers[level];if(!t)throw Error('工具已经升到钻石级');if(input.shop!=='smith')throw Error('请到铁匠铺升级工具');if(s.forge.upgrades.length)throw Error('铁匠正在打造一件工具，完成后再交下一件');if(s.coins<t.coins)throw Error('升级需要 '+t.coins+' token币');for(const [k,n]of Object.entries(t.cost))if((s.bars[k]||0)<n)throw Error('升级需要 '+n+' 份'+barNames[k]+'，先把矿物熔炼成锭');s.coins-=t.coins;for(const [k,n]of Object.entries(t.cost))s.bars[k]-=n;s.forge.upgrades.push({kind:id,level,readyTick:R.ticks(s,now)+t.hours*60,readyAt:now+t.hours*60*R.minuteMs});return '铁匠收下'+t.coins+'币和对应锭，开始打造'+t.name+(id==='axe'?'斧':'镐')+'；'+t.hours+'游戏小时后完成，时间随行动推进，期间此工具暂时交给铁匠。';}
  const dropRanges={tree:[4,6],bigTree:[14,18],branch:[1,2],rock:[3,5],bigRock:[18,22],coal:[2,4],copper:[2,4],iron:[2,4],gold:[2,4],diamond:[2,3],grass:[2,2]};
  function roll100(){const a=new Uint32Array(1);if(globalThis.crypto?.getRandomValues)globalThis.crypto.getRandomValues(a);else a[0]=Math.floor(Math.random()*4294967296);return a[0]%100;}
  function dropAmount(kind,roll=roll100()){const [lo,hi]=dropRanges[kind]||[2,2];if(!Number.isInteger(roll)||roll<0||roll>=100)throw Error('掉落抽取值不正确');return lo+Math.min(hi-lo,roll<70?0:roll<95?1:hi-lo);}
  function treeGrowth(s,x,y){const t=normalize(s).plantedTrees[key(x,y)];return t?Math.max(0,Math.min(1,(R.time(s).day-t.day)/7)):1;}
  function strike(s,hits,cleared,k,r,action,now,position){settleForge(s,now);if(s.forge.upgrades.some(j=>j.kind===action))throw Error('这件工具正在铁匠铺打造，完成后才能使用');const needed=['tree','bigTree','branch'].includes(r)?'axe':['rock','bigRock','copper','iron','gold','diamond','coal'].includes(r)?'pick':'scythe';if(action!==needed)throw Error('请使用'+(needed==='axe'?'斧头':needed==='pick'?'镐子':'镰刀')+'采集');const level=s.tools[needed]||0;if(level<(minimum[r]||0))throw Error('这里需要'+tiers[minimum[r]].name+'级或更高工具');if(now-(s.lastStrike||0)<750)throw Error('等这一下挥完再继续采集');R.work(s,action,now);s.lastStrike=now;hits[k]=(hits[k]||0)+(needed==='scythe'?1:tiers[level].power);const hp=durability[r];if(hits[k]<hp)return '采集中 · '+hits[k]+'/'+hp+'，'+tiers[level].name+'工具还需约 '+Math.ceil((hp-hits[k])/tiers[level].power)+' 下。';const material=['tree','bigTree','branch'].includes(r)?'wood':['rock','bigRock'].includes(r)?'stone':r==='grass'?'fiber':r,n=dropAmount(r);dropLoot(s,position,'materials',material,n);if(r==='grass')dropLoot(s,position,'supplies','freshGrass',3);let seedText='';if(['tree','bigTree'].includes(r)&&roll100()<35){dropLoot(s,position,'seeds','woodTree',1);seedText='，还找到1颗林木种子';}if(s.farm?.plantedTrees?.[k])delete s.farm.plantedTrees[k];cleared[k]=true;delete hits[k];return '采集了 '+n+' 份'+materials[material].name+(r==='grass'?'和3份新鲜草料':'')+seedText+'，掉在地上，走近点击拾取。';}
  function dropLoot(s,p,type,kind,quantity){
    if(!p)throw Error('缺少掉落位置');const f=normalize(s),drops=p.floor?(quarryFloor(s,p.floor).drops||=[]):(f.machineDrops||=[]);
    f.nextLootId=(f.nextLootId||0)+1;const id='gather_'+f.nextLootId,angle=hash(f.seed,f.nextLootId,quantity)%628/100;
    drops.push({id,type,kind,quantity,x:p.x+Math.cos(angle)*14,y:p.y+Math.sin(angle)*10});
  }
  function pickupLoot(s,drops,id){const i=drops.findIndex(d=>d.id===id);if(i<0)throw Error('这份物品已经被捡走');const d=drops[i];s[d.type]||={};s[d.type][d.kind]=(s[d.type][d.kind]||0)+d.quantity;drops.splice(i,1);return '捡起了地上的物品。';}
  function mine(s,input,now=Date.now()){
    const floor=input.floor,f=quarryFloor(s,floor,now),i=input.index;if(input.action==='pickupDrop')return pickupLoot(s,f.drops||=[],input.id);
    if(input.action==='barrel'){
      settleForge(s,now);if(s.forge.upgrades.some(j=>j.kind==='axe'))throw Error('斧头正在铁匠铺打造');
      const points=layout.barrels(s,floor);if(!Number.isInteger(i)||i<0||i>=points.length)throw Error('请选择有效木桶');f.barrels||={};if(f.barrels[i])throw Error('这个木桶已经打破');
      if(now-(s.lastStrike||0)<750)throw Error('等这一下挥完');R.work(s,'axe',now);s.lastStrike=now;const loot=layout.barrelLoot(s,floor,i);dropLoot(s,{...points[i],floor},'materials','wood',loot.wood);if(loot.food)dropLoot(s,{...points[i],floor},'inventory',loot.food,1);f.barrels[i]=true;return '打破旧木桶，地上掉下'+loot.wood+'份木材'+(loot.food?'和1个'+(loot.food==='potato'?'马铃薯':'胡萝卜'):'')+'。';
    }
    if(!Number.isInteger(i)||i<0||i>=layout.nodes(s,floor).length)throw Error('请选择有效矿点');if(f.cleared[i])throw Error('这个矿点今天已经采完，明天会刷新');
    let result=strike(s,f.hits,f.cleared,i,ore(s,floor,i),'pick',now,{...layout.nodes(s,floor)[i],floor});
    if(floor<30&&f.cleared[i]&&!f.ladder&&layout.ladderRoll(s,floor,i,Object.keys(f.cleared).length)){
      const point=layout.nodes(s,floor)[i];f.ladder={...point,index:i};s.quarry.unlocked=Math.max(s.quarry.unlocked,Math.min(30,floor+1));result+=' 矿石下露出了通往下层的木梯。';
    }return result;
  }

  function sellMaterial(s,input,now=Date.now()){gathering(s);if(input.shop!=='snack')throw Error('请到小卖部出售材料');const m=materials[input.kind],n=input.quantity;if(!Object.hasOwn(materials,input.kind)||!Number.isSafeInteger(n)||n<1)throw Error('出售材料数量不正确');const date=day(now);if(s.saleDay!==date){s.saleDay=date;s.soldToday=0;}const count=Math.max(0,Math.min(n,s.materials[input.kind])),amount=count*m.price;s.materials[input.kind]-=count;s.coins+=amount;s.earned=(s.earned||0)+amount;s.soldToday+=amount;return '出售了 '+count+' 份'+m.name+'，获得 '+amount+' token币。';}
  function legal(x,y){return Number.isInteger(x)&&Number.isInteger(y)&&x>=2&&x<46&&y>=5&&y<33&&!(x<=11&&y>=23&&y<=31)&&!(x>=20&&x<=33&&y<=9)&&!(x>=42&&y>=17&&y<=21);}
  function hash(seed,x,y){let n=(seed^Math.imul(x+31,374761393)^Math.imul(y+17,668265263))>>>0;n=Math.imul(n^(n>>>13),1274126177);return(n^(n>>>16))>>>0;}
  function normalize(s){if(normalized.has(s))return s.farm;garden().bind(s);
    gathering(s);
    s.materials||={wood:0,stone:0,fiber:0};s.supplies||={hay:0};s.supplies.freshGrass||=0;s.livestock||={chicken:0,cow:0};
    if(!s.farm){s.farm={version:3,seed:9371,cleared:{},hits:{},fields:{},pens:[],animals:[]};for(const [area,list]of [['plots',s.plots||[]],['trees',s.trees||[]]])for(let i=0;i<list.length;i++)if(list[i]){const x=area==='plots'?15+i%8:33+i*3,y=area==='plots'?12+Math.floor(i/8):14;s.farm.fields[key(x,y)]={tilled:true,crop:{area,index:i}};s.farm.cleared[key(x,y)]=true;}}
    s.farm.plantedTrees||={};s.farm.torches||={};s.farm.furnaces||=[];s.farm.drying||=[];s.farm.fences||={};for(const p of s.farm.pens){if(!p.kind){const kinds=new Set(s.farm.animals.filter(a=>a.penId===p.id).map(a=>a.kind));p.kind=kinds.size>1?'legacy':kinds.has('cow')?'barn':'coop';p.level=1;p.capacity=Math.max(4,s.farm.animals.filter(a=>a.penId===p.id).length);p.readyAt=0;}}
    const used=new Set();for(const field of Object.values(s.farm.fields)){const ref=field.crop;if(ref&&!s[ref.area]?.[ref.index])field.crop=null;else if(ref)used.add(ref.area+':'+ref.index);}
    for(const [area,list]of [['plots',s.plots||[]],['trees',s.trees||[]]])for(let i=0;i<list.length;i++)if(list[i]&&!used.has(area+':'+i)){for(let y=12;y<22;y++){let placed=false;for(let x=15;x<38;x++){const k=key(x,y);if(!s.farm.fields[k]&&!penAt(s.farm,x,y)){s.farm.fields[k]={tilled:true,crop:{area,index:i}};s.farm.cleared[k]=true;placed=true;break;}}if(placed)break;}}
    normalized.add(s);return s.farm;
  }
  const penAt=(f,x,y)=>f.pens.find(p=>x>=p.x&&x<p.x+p.w&&y>=p.y&&y<p.y+p.h);
  const machineAt=(f,x,y)=>f.furnaces.find(v=>x>=v.x&&x<v.x+(v.w||2)&&y>=v.y&&y<v.y+(v.h||1))||f.chests?.find(c=>c.x===x&&c.y===y);
  function resource(s,x,y){const f=normalize(s),k=key(x,y);if(f.plantedTrees[k])return 'tree';if(!legal(x,y)||(x===32&&y===10)||townRoad(x,y)||f.torches[k]||machineAt(f,x,y)||f.cleared[k]||f.fields[k]||penAt(f,x,y)||(x>=27&&x<=29&&y<13)||(x<=7&&y<=10)||(x>=42&&y>=17&&y<=21))return null;const n=hash(f.seed,x,y)%100;return n<3?'bigTree':n<18?'tree':n<21?'bigRock':n<31?'rock':n<53?'grass':n<60?'branch':null;}
  function cropAt(s,x,y){const ref=normalize(s).fields[key(x,y)]?.crop;return ref?s[ref.area]?.[ref.index]:null;}
  function actUnsafe(s,input,G,now=Date.now()){
    settleHusbandry(s,now);const f=normalize(s),{action,x,y}=input,k=key(x,y);if(!legal(x,y))throw Error('这里是房屋、池塘或边界，换一块空地吧');
    if(machineAt(f,x,y))throw Error('这里摆着箱子或熔炉，请先打开或收回');
    const r=resource(s,x,y),pen=penAt(f,x,y),field=f.fields[k];
    if(f.torches[k]){if(action!=='axe')throw Error('这里放着火把，用斧头可以收回');R.work(s,'axe',now);delete f.torches[k];s.placeables||={};s.placeables.torch=(s.placeables.torch||0)+1;return '收起了火把。';}
    if(action==='torch'){if(field||pen||f.fences[k]||f.drying.some(d=>d.x===x&&d.y===y)||r)throw Error('火把需要清理好的空地');if(!(s.placeables?.torch>0))throw Error('先制作火把，再从快捷栏拿取');if(Object.keys(f.torches).length>=128)throw Error('后院最多放128支火把');s.placeables.torch--;f.torches[k]=true;f.cleared[k]=true;return '放好了火把，夜晚会照亮附近。';}
    if(action==='pick'&&field?.tilled){
      if(cropAt(s,x,y))throw Error('这块地上还种着作物，先收获后再用镐恢复土地');
      R.work(s,'pick',now);delete f.fields[k];delete f.hits[k];f.cleared[k]=true;return '用镐把耕地恢复成了普通土地。';
    }
    if(action==='plant'&&input.kind==='woodTree'){
      if(r||field||pen||f.fences[k]||townRoad(x,y)||f.drying.some(d=>d.x===x&&d.y===y))throw Error('林木种子要种在清理好的普通空地');
      if(!(s.seeds?.woodTree>0))throw Error('背包里没有林木种子');
      if(Object.keys(f.plantedTrees).length>=128)throw Error('后院最多培育128棵林木');
      s.seeds.woodTree--;f.plantedTrees[k]={day:R.time(s,now).day};f.cleared[k]=true;return '种下林木种子，7个游戏日后长成可采伐的树，不需要耕地或浇水。';
    }
    if(f.plantedTrees[k]&&treeGrowth(s,x,y)<1){
      if(action!=='axe')throw Error('小树还在生长，7个游戏日后可以采伐');R.work(s,'axe',now);delete f.plantedTrees[k];s.seeds.woodTree=(s.seeds.woodTree||0)+1;return '挖起小树，收回1颗林木种子。';
    }
    if(['axe','pick','scythe'].includes(action)){
      if(f.fences[k]){const stone=f.fences[k]==='stone';if(action!==(stone?'pick':'axe'))throw Error('木围栏用斧、石围栏用镐拆除');delete f.fences[k];s.materials[stone?'stone':'wood']+=stone?3:1;return '拆掉了围栏，回收了部分材料。';}if(!r)throw Error('这里没有需要采集的东西');return strike(s,f.hits,f.cleared,k,r,action,now,{x:(x+.5)*48,y:(y+.8)*48});
    }
    if(r)throw Error('先清理这块地上的小树、石头或杂草');
    if(['pen','fence'].includes(action)){
      if(field||pen||f.fences[k]||f.drying.some(d=>d.x===x&&d.y===y))throw Error('请选空地放围栏');const stone=input.kind==='stone',id=stone?'stoneFence':'woodFence';if(!(s.placeables?.[id]>0))throw Error('先在制作页做出围栏，再拿到手上放置');s.placeables[id]--;f.fences[k]=stone?'stone':'wood';f.cleared[k]=true;return '放好了'+(stone?'石':'木')+'围栏，动物住房需找木匠建造。';
    }
    if(action==='animal'){
      const kind=input.kind;if(!pen)throw Error('请点木匠建造的牲畜棚');if(pen.readyAt>now)throw Error('牲畜棚还在施工');if(pen.kind!=='legacy'&&pen.kind!==(input.kind==='chicken'?'coop':'barn'))throw Error('小鸡住鸡舍，奶牛住牛棚');if(!['chicken','cow'].includes(kind)||!(s.livestock[kind]>0))throw Error('先去小卖部作物区购买这种动物');if(f.animals.filter(a=>a.penId===pen.id).length>=pen.capacity)throw Error('牲畜棚已住满，去木匠处升级');s.livestock[kind]--;f.animals.push({id:'animal_'+now+'_'+f.animals.length,penId:pen.id,kind,readyAt:0,fed:false});return '把'+(kind==='chicken'?'小鸡':'奶牛')+'安置在围栏里。';
    }
    if(['feed','collect'].includes(action)){
      if(!pen)throw Error('请点动物围栏');let animals=f.animals.filter(a=>a.penId===pen.id&&(action!=='collect'||a.kind===(input.kind==='milkPail'?'cow':'chicken')));if(input.animalId){animals=animals.filter(a=>a.id===input.animalId);if(!animals.length)throw Error('这只动物不在当前围栏里或类型不匹配');}if(action==='collect'&&!(s.equipment?.[input.kind]>0))throw Error('先制作并手持收蛋篮或挤奶桶');if(!animals.length)throw Error('围栏里还没有动物');
      if(action==='feed'){const hungry=animals.filter(a=>!a.fed);if(!hungry.length)throw Error(input.animalId?'这只动物已经吃饱了':'动物已经吃饱了');if((s.supplies.hay||0)<hungry.length)throw Error('需要 '+hungry.length+' 份饲料，请去小卖部补充');s.supplies.hay-=hungry.length;for(const a of hungry){a.fed=true;a.feedDay=R.time(s,now).day;a.readyTick=a.feedDay*R.dayMinutes;a.readyAt=R.dayEnd(s,a.feedDay,now);}return input.animalId?'喂饱了这只'+(hungry[0].kind==='chicken'?'小鸡':'奶牛')+'，明天可以收取产物。':'喂饱了 '+hungry.length+' 只动物，明天可以收取蛋奶。';}
      if(input.kind!=='milkPail')throw Error('鸡蛋已经产在地上，直接点鸡蛋拾取就好');return livestock().milk(s,animals,now);
    }
    if(f.fences[k]||f.drying.some(d=>d.x===x&&d.y===y))throw Error('这里有围栏或正在处理的草料');
    if(pen)throw Error('这里是围栏，请选择喂食、安置动物或收取产物');
    if(action==='hoe'){if(cropAt(s,x,y))throw Error('这里正在种植物');if(field?.tilled)throw Error('这里已经耕好啦');if(Object.keys(f.fields).length>=256)throw Error('测试版最多整理256块地');f.fields[k]={tilled:true,crop:null};f.cleared[k]=true;return '用石锄翻好了这块地，相邻耕地会连成一片。';}
    if(action==='water'&&field?.tilled){field.wateredDay=R.time(s,now).day;const p=cropAt(s,x,y);if(p)return G.act(s,field.crop.area,field.crop.index,'water',null,now);return '浇湿了这块耕地，今天不再需要重复浇水。';}
    if(action==='plant'){
      const c=G.crops[input.kind];if(!c||c.product)throw Error('请选择种子或树苗');if(cropAt(s,x,y))throw Error('这里已经有植物');if(!c.tree&&!field?.tilled)throw Error('先拿石锄耕地');if(c.tree&&!field){f.fields[k]={tilled:false,crop:null};f.cleared[k]=true;}const area=c.tree?'trees':'plots',list=s[area];let index=list.findIndex(p=>p===null);if(index<0){if(list.length>=(c.tree?32:256))throw Error('本次测试种植数量已达上限');index=list.length;list.push(null);}const text=G.act(s,area,index,'plant',input.kind,now);f.fields[k].crop={area,index};list[index].wateredDay=f.fields[k].wateredDay||0;G.settle(list[index],now,s);return text;
    }
    if(!field?.crop||!cropAt(s,x,y))throw Error('这里还没有植物');const ref=field.crop,text=G.act(s,ref.area,ref.index,action,input.kind,now);if(!s[ref.area][ref.index])field.crop=null;return text;
  }
  function act(s,input,G,now=Date.now()){const work=!['axe','pick','scythe'].includes(input.action);if(work)R.work(s,input.action,now,false);const text=actUnsafe(s,input,G,now);if(work)R.work(s,input.action,now);return text;}
  const housing=[null,{coins:1800,wood:160,stone:60,hours:40,days:2,capacity:4},{coins:3600,wood:240,stone:100,hours:40,days:2,capacity:8},{coins:7200,wood:400,stone:180,hours:60,days:3,capacity:12}];
  const livestock=()=>typeof Livestock!=='undefined'?Livestock:require('./platform-livestock.cjs');
  const housingPlans=()=>typeof HousingPlans!=='undefined'?HousingPlans:require('./platform-housing-plans.cjs');
  function settleDrying(s,d,now){
    const tick=R.ticks(s,now);if(d.method!=='sun')return jobTime(s,d,now);
    if(d.remaining===undefined){d.remaining=Math.max(0,(d.readyTick??(tick+Math.max(0,(d.readyAt||now)-now)/R.minuteMs))-tick);d.lastTick=tick;}
    let cursor=d.lastTick,remaining=d.remaining;
    while(cursor<tick&&remaining>0){const day=1+Math.floor(cursor/R.dayMinutes),end=Math.min(tick,day*R.dayMinutes);if(R.weather(s,day)!=='rain')remaining=Math.max(0,remaining-(end-cursor));cursor=end;}
    d.remaining=remaining;d.lastTick=tick;d.readyTick=tick+remaining;d.readyAt=now+remaining*R.minuteMs;return remaining<=0;
  }
  function settleHusbandry(s,now=Date.now()){const f=normalize(s);let changed=livestock().settle(s,now);const complete=new Set(f.drying.filter(d=>settleDrying(s,d,now)));for(const d of complete){s.supplies.hay=(s.supplies.hay||0)+d.quantity;changed=true;}f.drying=f.drying.filter(d=>!complete.has(d));for(const p of f.pens)if(p.readyAt&&jobTime(s,p,now)){p.level=p.nextLevel;p.capacity=housing[p.level].capacity;p.readyAt=0;delete p.readyTick;delete p.nextLevel;changed=true;}for(const a of f.animals)if(a.fed&&a.readyAt)jobTime(s,a,now);return changed;}

  function ranch(s,input,now=Date.now()){settleHusbandry(s,now);const f=normalize(s),action=input.action;if(action==='pickupEgg')return livestock().pickup(s,input.id);if(action==='moveHousing')return housingPlans().move(s,input);
    if(action==='dry'){const n=input.quantity,x=input.x,y=input.y;if(!Number.isSafeInteger(n)||n<1||n>20||(s.supplies.freshGrass||0)<n)throw Error('每批选择1—20份已有鲜草');const oven=input.method==='oven';if(!oven&&R.weather(s,R.time(s,now).day)==='rain')throw Error('雨天不能铺草晾晒，可以留到晴天或使用烘干方式');if(!['sun','oven'].includes(input.method))throw Error('请选择晾晒或烘干');if(!legal(x,y)||resource(s,x,y)||f.fields[key(x,y)]||f.torches[key(x,y)]||penAt(f,x,y)||f.fences[key(x,y)]||machineAt(f,x,y)||f.drying.some(d=>d.x===x&&d.y===y))throw Error('找一块清理过的空地放草料');if(f.drying.length>=16)throw Error('最多同时处理16批草料');const fuel=Math.ceil(n/5);if(oven&&s.materials.wood<fuel)throw Error('烘干每5份需1木材燃料');s.supplies.freshGrass-=n;if(oven)s.materials.wood-=fuel;f.drying.push({x,y,quantity:n,method:input.method,...(!oven?{remaining:240,lastTick:R.ticks(s,now)}:{}),readyTick:R.ticks(s,now)+(oven?60:240),readyAt:now+(oven?60:240)*R.minuteMs});f.cleared[key(x,y)]=true;return oven?'开始烘干，1游戏小时后得到干草料。':'铺好了鲜草，4游戏小时后晒成干草料。';}
    if(action==='housing'){if(input.shop!=='carpenter')throw Error('牲畜棚需要找木匠建造');if(f.pens.some(p=>p.readyAt>now))throw Error('木匠正在施工，完工后再委托');let p=input.id?f.pens.find(p=>p.id===input.id):null;if(input.id&&!p)throw Error('找不到这座牲畜棚');if(p?.kind==='legacy')throw Error('旧混合动物住房保留使用，新建专用住房后可再安置新动物');const level=p?p.level+1:1,c=housingPlans().quote(p?.kind||input.kind,level);if(!c)throw Error('已是大型牲畜棚');if(!p)housingPlans().validate(s,input.kind,input.x,input.y);if(s.coins<c.coins||s.materials.wood<c.wood||s.materials.stone<c.stone)throw Error('需要'+c.coins+'币、'+c.wood+'木材、'+c.stone+'石头');s.coins-=c.coins;s.materials.wood-=c.wood;s.materials.stone-=c.stone;if(!p){p={id:'housing_'+now+'_'+f.pens.length,x:input.x,y:input.y,...housingPlans().sizes[input.kind],housingVersion:2,kind:input.kind,level:0,capacity:0};f.pens.push(p);}p.nextLevel=level;p.readyTick=(R.time(s,now).day-1+c.days)*R.dayMinutes;p.readyAt=now+(p.readyTick-R.ticks(s,now))*R.minuteMs;return '木匠开始建造'+['','小型','中型','大型'][level]+(p.kind==='coop'?'鸡舍':'牛棚')+'，'+c.days+'游戏日后完工。';}
    throw Error('未知养殖操作');
  }
  return{dropRanges,dropAmount,treeGrowth,W,H,T,townRoadPoints,townRoad,cols:48,rows:36,key,legal,hash,normalize,resource,cropAt,penAt,machineAt,act,materials,tiers,durability,minimum,gathering,quarry,quarryFloor,ore,mine,upgrade,sellMaterial,barNames,smeltSeconds,smelt,settleForge,gameTime,housing,ranch,settleHusbandry,layout};
})();
if(typeof module!=='undefined')module.exports=FarmWorld;

