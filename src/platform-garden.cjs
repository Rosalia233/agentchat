/* Timestamp based growth also advances while the garden is closed. */
const GardenModel = (() => {
  const R=typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs'),owners=new WeakMap();
  const quality=()=>typeof ItemQuality!=='undefined'?ItemQuality:require('./platform-item-quality.cjs');
  function bind(s){R.ensure(s);for(const p of [...s.plots||[],...s.trees||[]])if(p)owners.set(p,s);return s;}
  const crops = {
    carrot:{name:'胡萝卜',cost:12,seconds:180,price:6,yield:3,row:0},
    tomato:{name:'番茄',cost:30,seconds:420,price:15,yield:3,row:1},
    apple:{name:'苹果树',fruit:'苹果',cost:500,seconds:1800,price:14,yield:3,repeat:1200,row:2,tree:true},
    egg:{name:'鸡蛋',price:20,product:true},milk:{name:'牛奶',price:40,product:true},
    pear:{name:'梨树',fruit:'梨',cost:900,seconds:2400,price:22,yield:3,repeat:1800,row:3,tree:true}
  };
  Object.assign(crops,{
    potato:{"name":"马铃薯","cost":18,"seconds":300,"price":9,"yield":3,"row":0,"atlas":"garden-crops-v5.png"},
    turnip:{"name":"白萝卜","cost":14,"seconds":240,"price":7,"yield":3,"row":1,"atlas":"garden-crops-v5.png"},
    cabbage:{"name":"卷心菜","cost":55,"seconds":720,"price":40,"yield":2,"row":2,"atlas":"garden-crops-v5.png"},
    corn:{"name":"玉米","cost":100,"seconds":900,"price":24,"repeat":480,"yield":2,"row":3,"atlas":"garden-crops-v5.png"},
    strawberry:{"name":"草莓","cost":160,"seconds":1200,"price":38,"repeat":720,"yield":2,"row":4,"atlas":"garden-crops-v5.png"},
    pumpkin:{"name":"南瓜","cost":180,"seconds":1800,"price":260,"yield":1,"row":5,"atlas":"garden-crops-v5.png"},
    eggplant:{"name":"茄子","cost":75,"seconds":960,"price":36,"yield":3,"row":6,"atlas":"garden-crops-v5.png"},
    wheat:{"name":"小麦","cost":25,"seconds":600,"price":9,"yield":4,"row":7,"atlas":"garden-crops-v5.png"},
    blueberry:{"name":"蓝莓","cost":240,"seconds":1500,"price":44,"repeat":900,"yield":3,"row":8,"atlas":"garden-crops-v5.png"},
    peach:{"name":"桃树","fruit":"桃子","cost":1400,"seconds":3000,"price":45,"repeat":1800,"tree":true,"yield":3,"row":9,"atlas":"garden-crops-v5.png"},
    orange:{"name":"橘子树","fruit":"橘子","cost":1800,"seconds":3300,"price":55,"repeat":2100,"tree":true,"yield":3,"row":10,"atlas":"garden-crops-v5.png"},
    bean:{"name":"四季豆","cost":65,"seconds":900,"price":12,"repeat":600,"yield":3,"row":11,"atlas":"garden-crops-v5.png"}
  });

  for(const[id,art]of Object.entries({"carrot": {"atlas": "crops-pixel-252-a.png", "row": 0, "atlasRows": 4}, "tomato": {"atlas": "crops-pixel-252-a.png", "row": 1, "atlasRows": 4}, "apple": {"atlas": "crops-pixel-252-a.png", "row": 2, "atlasRows": 4}, "pear": {"atlas": "crops-pixel-252-a.png", "row": 3, "atlasRows": 4}, "potato": {"atlas": "crops-pixel-252-b.png", "row": 0, "atlasRows": 4}, "turnip": {"atlas": "crops-pixel-252-b.png", "row": 1, "atlasRows": 4}, "cabbage": {"atlas": "crops-pixel-252-b.png", "row": 2, "atlasRows": 4}, "wheat": {"atlas": "crops-pixel-252-b.png", "row": 3, "atlasRows": 4}, "corn": {"atlas": "crops-pixel-252-c.png", "row": 0, "atlasRows": 4}, "strawberry": {"atlas": "crops-pixel-252-c.png", "row": 1, "atlasRows": 4}, "eggplant": {"atlas": "crops-pixel-252-c.png", "row": 2, "atlasRows": 4}, "blueberry": {"atlas": "crops-pixel-252-c.png", "row": 3, "atlasRows": 4}, "pumpkin": {"atlas": "crops-pixel-252-d.png", "row": 0, "atlasRows": 4}, "peach": {"atlas": "crops-pixel-252-d.png", "row": 1, "atlasRows": 4}, "orange": {"atlas": "crops-pixel-252-d.png", "row": 2, "atlasRows": 4}, "bean": {"atlas": "crops-pixel-252-d.png", "row": 3, "atlasRows": 4}}))Object.assign(crops[id],art);
  for(const id of ['carrot','potato','turnip','tomato','eggplant','corn','strawberry','blueberry','bean','wheat','apple','pear','peach','orange']){const c=crops[id];c.harvestOptions=[{quantity:c.yield,weight:70},{quantity:c.yield+1,weight:25},{quantity:c.yield+2,weight:5}];}
  function harvestAmount(kind,roll){const c=crops[kind];if(!c||c.product)throw Error('没有这种可收获作物');if(!c.harvestOptions)return c.yield;if(roll===undefined){const values=new Uint32Array(1);if(globalThis.crypto?.getRandomValues)globalThis.crypto.getRandomValues(values);else values[0]=Math.floor(Math.random()*4294967296);roll=values[0]%100;}if(!Number.isInteger(roll)||roll<0||roll>=100)throw Error('产量抽取值不正确');let cursor=0;for(const option of c.harvestOptions){cursor+=option.weight;if(roll<cursor)return option.quantity;}return c.yield;}
  function yieldText(kind){const c=crops[kind];return c?.harvestOptions?c.harvestOptions[0].quantity+'—'+c.harvestOptions.at(-1).quantity+'个（通常'+c.yield+'个）':(c?.yield||1)+'个';}

  // 生长天数参考星露谷（2026-11-05）：作物要等"好几天"，不是几分钟。
  // 游戏日期随交互推进；睡觉跳到次日。多次收获蔬果初熟后每日健康且有水即可再生。
  const growDays={
    turnip:6, carrot:4, potato:6, cabbage:9, tomato:12, corn:14,
    strawberry:10, pumpkin:13, eggplant:10, wheat:4, blueberry:14, bean:10,
    apple:28, pear:28, peach:28, orange:28
  };
  const repeatDays={tomato:1,corn:1,eggplant:1,strawberry:1,blueberry:1,bean:1,apple:7,pear:7,peach:7,orange:7};
  for(const [id,c]of Object.entries(crops))if(!c.product){c.growDays=growDays[id];c.repeatDays=repeatDays[id]||0;}
  const previousFirstDays={tomato:11,corn:14,eggplant:5,strawberry:8,blueberry:13,bean:10};
  for(const id of Object.keys(previousFirstDays)){crops[id].repeat=1;crops[id].dailyRegrow=true;}
  function fresh(){const now=Date.now();return bind({saveVersion:3,version:2,coins:120,earned:0,harvests:0,gameEpoch:now-6*60000,clock:{version:2,at:now,tick:0},plots:Array.from({length:6},()=>null),trees:[null,null],inventory:{carrot:0,tomato:0,apple:0,pear:0}});}
  function settle(p,now=Date.now(),s=owners.get(p)){
    if(!p||!s)return;owners.set(p,s);const c=crops[p.kind],today=R.time(s,now).day;
    if(p.growthVersion!==2){const fraction=Math.min(1,(p.progress||0)/(p.required||c.seconds));p.required=c.growDays*100;p.progress=fraction*p.required;p.growthVersion=2;p.grownThrough=today-1;p.sownDay=today;p.wateredDay=p.wetUntil>now?today:0;p.pestThreshold=p.pestThreshold==null?null:p.required*.45;}
    if(c.dailyRegrow&&(p.regrowing||p.required<previousFirstDays[p.kind]*100)){p.regrowing=true;p.required=100;p.progress=Math.min(p.progress,100);}
    if(c.tree&&(p.regrowing||p.required<c.growDays*100||p.progress>=p.required))p.mature=true;
    for(let d=Math.max(p.sownDay||1,(p.grownThrough??today-1)+1);d<today&&p.progress<p.required;d++){
      if(c.tree&&p.mature||d===p.wateredDay||R.weather(s,d)==='rain'){let gain=100*(p.fertilized?1.25:1);if(p.bugs)gain*=.5;else if(p.pestThreshold!=null&&!p.pestTriggered&&p.progress+gain>=p.pestThreshold){const before=Math.max(0,p.pestThreshold-p.progress);gain=before+(gain-before)*.5;p.bugs=true;p.pestTriggered=true;}p.progress=Math.min(p.required,p.progress+gain);}
    }
    if(c.tree&&p.progress>=p.required)p.mature=true;
    p.grownThrough=today-1;p.at=now;p.wetUntil=(p.wateredDay===today||R.weather(s,today)==='rain')?R.dayEnd(s,today,now):0;
  }
  function pestPlan(p,now){p.pestTriggered=false;p.bugs=false;const chance=((Math.imul(now|0,1103515245)>>>0)%100);p.pestThreshold=chance<35?(p.required||crops[p.kind].seconds)*.45:null;}
  function timing(p){if(!p)return null;settle(p);const c=crops[p.kind],required=p.required||c.growDays*100,daysRemaining=Math.max(0,Math.ceil((required-p.progress)/(100*(p.fertilized?1.25:1)*(p.bugs?.5:1))));return{total:required,remaining:daysRemaining*R.dayMinutes*R.minuteMs/1000,daysRemaining,wet:c.tree&&p.mature||p.wetUntil>Date.now(),stage:p.progress>=required?'成熟':p.progress/required>=.65?'结果期':p.progress/required>=.3?'生长期':'幼苗期',bugs:!!p.bugs};}
  function act(state,area,index,tool,kind,now=Date.now()){ 
    if(!['plots','trees'].includes(area)||!Number.isInteger(index)||index<0||index>=state[area].length)throw Error('请选择土地');
    bind(state);const list=state[area];let p=list[index];if(p)settle(p,now,state);
    if(tool==='plant'){
      if(p)throw Error('这里已经有植物啦');const c=crops[kind];
      if(!Object.hasOwn(crops,kind)||c.product||!!c.tree!==(area==='trees'))throw Error(area==='trees'?'果园请选择果树':'菜地请选择蔬菜');
      if(!(state.seeds?.[kind]>0))throw Error('背包里没有种苗，请先到小卖部作物区购买');
      state.seeds[kind]--;list[index]={kind,progress:0,required:c.growDays*100,growthVersion:2,sownDay:R.time(state,now).day,grownThrough:R.time(state,now).day-1,wateredDay:0,at:now,wetUntil:0,fertilized:false};owners.set(list[index],state);pestPlan(list[index],now);return '种下了'+c.name+'，记得浇水呀。';
    }
    if(!p)throw Error('这块土地还没种东西');const c=crops[p.kind];
    if(tool==='pest'){if(!p.bugs)throw Error('叶子很健康，暂时没有虫子');p.bugs=false;p.pestTriggered=true;return '给'+c.name+'捉走了小虫子，生长恢复正常。';}
    if(tool==='water'){p.wateredDay=R.time(state,now).day;p.wetUntil=R.dayEnd(state,p.wateredDay,now);return '给'+c.name+'浇了水，泥土湿润了。';}
    if(tool==='fertilize'){if(p.fertilized)throw Error('这轮已经施过肥啦');if(!(state.supplies?.fertilizer>0))throw Error('先到小卖部购买肥料，再手持肥料对作物使用');state.supplies.fertilizer--;p.fertilized=true;return '给'+c.name+'施了肥，生长速度提高了。';}
    if(tool==='harvest'){
      if(p.progress<(p.required||c.seconds))throw Error('还没成熟，再等一等、浇浇水吧');
      const amount=harvestAmount(p.kind);state.inventory[p.kind]=(state.inventory[p.kind]||0)+amount;state.harvests++;
      if(c.tree||c.repeat){p.regrowing=true;p.progress=0;p.required=(c.repeatDays||c.growDays)*100;p.grownThrough=R.time(state,now).day-1;p.sownDay=R.time(state,now).day;p.at=now;p.fertilized=false;pestPlan(p,now);}else list[index]=null;
      return '收获了 '+amount+' 个'+(c.fruit||c.name)+'！';
    }
    throw Error('未知工具');
  }
  function day(now){return new Date(now+8*3600000).toISOString().slice(0,10);}
  function sell(state,kind=null,quantity=Infinity,now=Date.now()){
    const seedKind=typeof kind==='string'&&kind.startsWith('seed:')?kind.slice(5):null;if(seedKind&&(!Object.hasOwn(crops,seedKind)||crops[seedKind].product))throw Error('没有这种种子');if(kind&&!seedKind&&!Object.hasOwn(crops,quality().parse(kind).base))throw Error('没有这种收成');
    if(quantity!==Infinity&&(!Number.isSafeInteger(quantity)||quantity<1))throw Error('出售数量不正确');
    const date=day(now);if(state.saleDay!==date){state.saleDay=date;state.soldToday=0;}
    let budget=Infinity,sum=0;
    const market=seedKind?[[seedKind,{price:Math.floor(crops[seedKind].cost*.5)}]]:Object.entries(crops).concat(Object.keys(state.inventory||{}).filter(id=>!Object.hasOwn(crops,id)&&quality().parse(id).rank&&Object.hasOwn(crops,quality().parse(id).base)).map(id=>[id,{price:quality().price(id,crops[quality().parse(id).base].price)}]));const inventory=seedKind?(state.seeds||={}):state.inventory;
    for(const [key,c]of market){if(kind&&!seedKind&&key!==kind)continue;inventory[key] ||= 0;const count=Math.max(0,Math.min(inventory[key]||0,quantity,Math.floor(budget/c.price)));const amount=count*c.price;sum+=amount;budget-=amount;inventory[key]-=count;}
    state.coins+=sum;state.earned+=sum;state.soldToday+=sum;return sum;
  }
  function eat(s,kind){const base=quality().parse(kind).base;if(!Object.hasOwn(crops,base)||(crops[base].product&&base!=='milk')||base==='wheat'||!(s.inventory[kind]>0))throw Error('背包里没有这种可直接食用的食物');s.inventory[kind]--;return{message:(base==='milk'?'喝了一瓶':'吃了一个')+quality().label(kind,crops[base].fruit||crops[base].name)+'。',effects:{hunger:-18,energy:2},pose:'snack'};}
  return {crops,fresh,bind,settle,act,sell,timing,eat,harvestAmount,yieldText};
})();
if(typeof module!=='undefined')module.exports=GardenModel;
