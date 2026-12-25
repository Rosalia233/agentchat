const StreetEconomy=(()=>{
  const catalog={
    whale_clip:{shop:'clothes',name:'海盐鲸鱼发夹',price:80,type:'accessory',source:4},
    star_brooch:{shop:'clothes',name:'星光胸针',price:120,type:'accessory',source:5},
    whale_plush:{shop:'furniture',name:'鲸鱼抱枕',price:240,type:'furniture',source:0},
    whale_lamp:{shop:'furniture',name:'鲸鱼暖灯',price:480,type:'furniture',source:1},
    hydrangea:{shop:'furniture',name:'蓝绣球花盆',price:180,type:'furniture',source:2},
    blue_pouf:{shop:'furniture',name:'蓝白软凳',price:360,type:'furniture',source:3},
    carrot_seed:{shop:'snack',section:'crops',name:'胡萝卜种子',price:12,type:'seed',crop:'carrot'},
    tomato_seed:{shop:'snack',section:'crops',name:'番茄种子',price:30,type:'seed',crop:'tomato'},
    apple_seed:{shop:'snack',section:'crops',name:'苹果树苗',price:500,type:'seed',crop:'apple'},
    pear_seed:{shop:'snack',section:'crops',name:'梨树苗',price:900,type:'seed',crop:'pear'},
    cookies:{shop:'snack',section:'food',name:'海盐饼干',price:8,type:'food',pose:'snack',effects:{hunger:-20,energy:12,joy:5},source:6},
    rice:{shop:'snack',section:'food',name:'一铁盆大白饭',price:18,type:'food',pose:'rice',effects:{hunger:-55,energy:35},source:7},
    tea:{shop:'snack',section:'food',name:'鲸鱼温茶',price:6,type:'food',pose:'tea',effects:{energy:5,joy:8}},
    bread:{shop:'snack',section:'food',name:'松软面包',price:10,type:'food',pose:'snack',effects:{hunger:-25,energy:14,joy:2},foodFrame:0},
    riceball:{shop:'snack',section:'food',name:'海苔饭团',price:14,type:'food',pose:'snack',effects:{hunger:-35,energy:24,joy:3},foodFrame:1},
    potato_soup:{shop:'snack',section:'food',name:'暖暖土豆汤',price:22,type:'food',pose:'rice',effects:{hunger:-40,energy:40,joy:4},foodFrame:2},
    grilled_fish:{shop:'snack',section:'food',name:'香烤小鱼',price:30,type:'food',pose:'rice',effects:{hunger:-45,energy:55,joy:5},foodFrame:3},
    mushroom_stew:{shop:'snack',section:'food',name:'蘑菇炖菜',price:38,type:'food',pose:'rice',effects:{hunger:-60,energy:65,joy:8},foodFrame:4},
    berry_tart:{shop:'snack',section:'food',name:'浆果小挞',price:24,type:'food',pose:'snack',effects:{hunger:-30,energy:28,joy:12},foodFrame:5},
    clinic:{shop:'clinic',name:'休养护理',price:25,type:'service',effects:{energy:45,joy:10}},
    fertilizer:{shop:'snack',section:'crops',name:'基础肥料',price:4,type:'supply'},
    hay:{shop:'snack',section:'crops',name:'动物饲料',price:4,type:'supply'},
    chicken:{shop:'snack',section:'crops',name:'小鸡',price:80,type:'animal'},
    cow:{shop:'snack',section:'crops',name:'奶牛',price:300,type:'animal'},
    carousel:{disabled:true,shop:'carousel',name:'鲸鱼旋转木马',price:12,type:'service',effects:{joy:15}},
    arcade:{disabled:true,shop:'arcade',name:'星星接接乐',price:8,type:'service',effects:{joy:10}},
    cinema:{disabled:true,shop:'cinema',name:'鲸湾短片放映',price:15,type:'service',effects:{joy:15}}
  };
  const cropDefinitions=typeof GardenModel!=='undefined'?GardenModel.crops:require('./platform-garden.cjs').crops;
  for(const [id,crop]of Object.entries(cropDefinitions))if(!crop.product&&!catalog[id+'_seed'])catalog[id+'_seed']={shop:'snack',section:'crops',name:crop.tree?crop.name.replace(/树$/,'')+'树苗':crop.name+'种子',price:crop.cost,type:'seed',crop:id};
  function act(state,input){
    state.owned ||= {};state.seeds ||= {};state.food ||= {};state.placedFurniture ||= [];
    const item=catalog[input.itemId];if(!Object.hasOwn(catalog,input.itemId)||item.disabled)throw Error('该商品或设施目前未开放');
    if(input.tool==='equip'){
      if(!state.owned[input.itemId])throw Error('还没有拥有这件物品');
      if(item.type==='accessory')state.equippedAccessory=state.equippedAccessory===input.itemId?null:input.itemId;
      else if(item.type==='furniture'){const i=state.placedFurniture.indexOf(input.itemId);if(i>=0)state.placedFurniture.splice(i,1);else state.placedFurniture.push(input.itemId);}else throw Error('这件物品不能装备');
      return {message:'调整了'+item.name+'的使用状态。'};
    }
    if(input.tool==='use'){
      if(item.type!=='food'||!(state.food[input.itemId]>0))throw Error('背包里没有这份食物');state.food[input.itemId]--;return {message:'享用了'+item.name+'。',effects:item.effects,pose:item.pose};
    }
    const n=input.quantity??1;if(!Number.isSafeInteger(n)||n<1||n>99)throw Error('购买数量需为1—99的整数');
    if(item.type==='service'&&input.tool!=='service'||item.type!=='service'&&input.tool!=='buy')throw Error('商品操作不正确');
    if(['accessory','furniture','service'].includes(item.type)&&n!==1)throw Error('这项每次只能购买一份');
    if(['accessory','furniture'].includes(item.type)&&state.owned[input.itemId])throw Error('已经拥有，无需重复购买');
    const cost=item.price*n;if(state.coins<cost)throw Error('token币不够，先卖些收成吧');
    state.coins-=cost;
    if(item.type==='seed')state.seeds[item.crop]=(state.seeds[item.crop]||0)+n;
    if(item.type==='supply'){state.supplies ||= {};state.supplies[input.itemId]=(state.supplies[input.itemId]||0)+n;}
    if(item.type==='animal'){state.livestock ||= {};state.livestock[input.itemId]=(state.livestock[input.itemId]||0)+n;}
    if(item.type==='food')state.food[input.itemId]=(state.food[input.itemId]||0)+n;
    if(['furniture','accessory'].includes(item.type))state.owned[input.itemId]=true;
    return {message:(item.type==='service'?'体验了':'购买了')+item.name+(n>1?' ×'+n:'')+'，花费 '+cost+' token币。',effects:item.type==='service'?item.effects:null};
  }
  return {catalog,act};
})();
if(typeof module!=='undefined')module.exports=StreetEconomy;
