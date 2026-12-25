/* Timestamp based growth also advances while the garden is closed. */
const GardenModel = (() => {
  const crops = {
    // 生长时间单位：现实秒。游戏内 1 现实秒 = 1 游戏分钟，1 游戏天 = 1440 秒（现实 24 分钟）。
    // 参考星露谷的节奏（作物要等几天），按这个游戏的时间尺度换算成可玩范围。
    carrot:{name:'胡萝卜',cost:12,minutes:1800,price:6,yield:3,row:0,days:1.5},
    tomato:{name:'番茄',cost:30,minutes:3000,price:15,yield:3,row:1,days:2.5},
    apple:{name:'苹果树',fruit:'苹果',cost:500,minutes:6000,price:14,yield:3,repeat:3000,row:2,tree:true,days:5},
    egg:{name:'鸡蛋',price:10,product:true},milk:{name:'牛奶',price:20,product:true},
    pear:{name:'梨树',fruit:'梨',cost:900,minutes:7200,price:22,yield:3,repeat:3600,row:3,tree:true,days:6}
  };
  // 存档版本（2026-11-05）：作物改成按游戏天生长后，旧存档的时间口径不对了。
// 版本号变了就整份重置，所有人从头开始。
const SAVE_VERSION=2;
function fresh(){return {saveVersion:SAVE_VERSION,version:1,coins:120,earned:0,harvests:0,dayOffset:0,gameEpoch:Date.now(),plots:Array.from({length:6},()=>null),trees:[null,null],inventory:{carrot:0,tomato:0,apple:0,pear:0}};}
  // ── 作物生长（2026-11-05）──────────────────────────────────
  // 生长完全由服务端算：platform-garden.cjs 用 WorldRules 的游戏天，
  // 每次 economy 操作后 settle 全部作物，睡觉会推进游戏时间。
  // 前端只负责显示 progress，不自己算，避免两套时间打架。
  let stateRef = null;
  function setState(s) { stateRef = s; }

  function requiredOf(p) {
    const c = crops[p.kind];
    return p.required || c.minutes || 1800;
  }

  function settle(p) {
    // 服务端已经 settle 过了，前端什么都不做。
    if (!p) return;
    if (!p.progress) p.progress = 0;
  }

  function pestPlan(p) {
    p.pestTriggered = false;
    p.bugs = false;
    const chance = ((Math.imul(Date.now() | 0, 1103515245) >>> 0) % 100);
    p.pestThreshold = chance < 35 ? requiredOf(p) * 0.45 : null;
  }

  function timing(p, dayOffset = 0) {
    if (!p) return null;
    settle(p, Date.now(), dayOffset);
    const required = requiredOf(p);
    const remaining = Math.max(0, (required - p.progress) / (p.fertilized ? 1.25 : 1) / (p.bugs ? 0.5 : 1));
    return {
      total: required,
      remaining,
      wet: p.wetUntil > Date.now(),
      stage: p.progress >= required ? '成熟' : p.progress / required >= 0.65 ? '结果' : '生长',
    };
  }

  function act(state,area,index,tool,kind,now=Date.now(),dayOffset=0){ 
    if(!['plots','trees'].includes(area)||!Number.isInteger(index)||index<0||index>=state[area].length)throw Error('请选择土地');
    const list=state[area];let p=list[index];if(p)settle(p,now,dayOffset);
    if(tool==='plant'){
      if(p)throw Error('这里已经有植物啦');const c=crops[kind];
      if(!Object.hasOwn(crops,kind)||c.product||!!c.tree!==(area==='trees'))throw Error(area==='trees'?'果园请选择果树':'菜地请选择蔬菜');
      if(!(state.seeds?.[kind]>0))throw Error('背包里没有种苗，请先到小卖部作物区购买');
      state.seeds[kind]--;list[index]={kind,progress:0,tick:gameTick(),at:now,wetUntil:0,fertilized:false};pestPlan(list[index]);return '种下了'+c.name+'，记得浇水呀。';
    }
    if(!p)throw Error('这块土地还没种东西');const c=crops[p.kind];
    if(tool==='pest'){if(!p.bugs)throw Error('叶子很健康，暂时没有虫子');p.bugs=false;p.pestTriggered=true;return '给'+c.name+'捉走了小虫子，生长恢复正常。';}
    if(tool==='water'){p.wetUntil=now+600000;return '给'+c.name+'浇了水，泥土湿润了。';}
    if(tool==='fertilize'){if(p.fertilized)throw Error('这轮已经施过肥啦');if(state.coins<4)throw Error('施肥需要 4 token币');state.coins-=4;p.fertilized=true;return '给'+c.name+'施了肥，生长速度提高了。';}
    if(tool==='harvest'){
      if(p.progress<requiredOf(p))throw Error('还没成熟，再等一等、浇浇水吧');
      const amount=c.yield;state.inventory[p.kind]=(state.inventory[p.kind]||0)+amount;state.harvests++;
      if(c.tree){p.progress=0;p.required=c.repeat;p.tick=gameTick();p.at=now;p.fertilized=false;pestPlan(p);}else list[index]=null;
      return '收获了 '+amount+' 个'+(c.fruit||c.name)+'！';
    }
    throw Error('未知工具');
  }
  function day(now){return new Date(now+8*3600000).toISOString().slice(0,10);}
  function sell(state,kind=null,quantity=Infinity,now=Date.now()){
    const seedKind=typeof kind==='string'&&kind.startsWith('seed:')?kind.slice(5):null;if(seedKind&&(!Object.hasOwn(crops,seedKind)||crops[seedKind].product))throw Error('没有这种种子');if(kind&&!seedKind&&!Object.hasOwn(crops,kind))throw Error('没有这种收成');
    if(quantity!==Infinity&&(!Number.isSafeInteger(quantity)||quantity<1))throw Error('出售数量不正确');
    const date=day(now);if(state.saleDay!==date){state.saleDay=date;state.soldToday=0;}
    let budget=Math.max(0,1200-state.soldToday),sum=0;
    const market=seedKind?[[seedKind,{price:Math.floor(crops[seedKind].cost*.5)}]]:Object.entries(crops);const inventory=seedKind?(state.seeds||={}):state.inventory;
    for(const [key,c]of market){if(kind&&!seedKind&&key!==kind)continue;inventory[key] ||= 0;const count=Math.max(0,Math.min(inventory[key]||0,quantity,Math.floor(budget/c.price)));const amount=count*c.price;sum+=amount;budget-=amount;inventory[key]-=count;}
    state.coins+=sum;state.earned+=sum;state.soldToday+=sum;return sum;
  }
  return {crops,fresh,settle,act,sell,timing,SAVE_VERSION,setState};
})();
if(typeof module!=='undefined')module.exports=GardenModel;
