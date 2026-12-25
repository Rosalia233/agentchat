const GameInventory=(()=>{
  const quality=()=>typeof ItemQuality!=='undefined'?ItemQuality:require('./platform-item-quality.cjs');
  const tools=[['axe','斧头',1],['pick','镐',2],['scythe','镰刀',3],['hoe','锄头',4],['water','浇水壶',5],['pest','除虫剂',6]];
  const icons={wood:8,stone:9,fiber:10,hay:11,freshGrass:12,copper:13,iron:14,gold:15,diamond:16,carrot:24,tomato:25,apple:26,pear:27,egg:28,milk:29,chicken:30,cow:31};
  const labels={chest:'收纳箱',woodTree:'林木',coal:'煤',wood:'木材',stone:'石头',fiber:'纤维',hay:'干草料',freshGrass:'新鲜草料',copper:'铜矿',iron:'铁矿',gold:'金矿',diamond:'钻石',carrot:'胡萝卜',tomato:'番茄',apple:'苹果',pear:'梨',egg:'鸡蛋',milk:'牛奶',chicken:'小鸡',cow:'奶牛'};
  function entries(s){
    const result=tools.filter(([id])=>!s.forge?.upgrades?.some(j=>j.kind===id)).map(([id,name,icon])=>{const tier=s.tools?.[id]||0;return{key:'tool:'+id,id,name:(['axe','pick'].includes(id)?['石','铜','铁','金','钻石'][tier]:'')+name,icon,count:1,type:'tool',tier};});
    for(const type of ['materials','bars','seeds','inventory','supplies','livestock','food','owned','placeables','equipment']){
      for(const [id,value]of Object.entries(s[type]||{})){
        const count=value===true?1:Number(value);if(!Number.isFinite(count)||count<=0)continue;
        let name=({torch:'火把',woodFence:'木围栏',stoneFence:'石围栏',furnace:'熔炉',basket:'收蛋篮',milkPail:'挤奶桶',fertilizer:'基础肥料'})[id]||labels[id]||(typeof GardenModel!=='undefined'?(GardenModel.crops[id]?.fruit||GardenModel.crops[id]?.name):'')||id,icon=icons[id];
        if(type==='bars'){icon=({copper:17,iron:18,gold:19,diamond:20})[id];name=({copper:'铜锭',iron:'铁锭',gold:'金锭',diamond:'钻石晶锭'})[id]||name;}
        if(type==='seeds'){icon=({carrot:7,tomato:21,apple:22,pear:23})[id];name=(typeof GardenModel!=='undefined'&&GardenModel.crops[id]?.tree)?name.replace(/树$/,'')+'树苗':name+'种子';}
        if(typeof StreetEconomy!=='undefined'&&StreetEconomy.catalog[id])name=StreetEconomy.catalog[id].name;
        if(type==='inventory'){const q=quality().parse(id);if(q.rank)name=quality().label(id,labels[q.base]||(typeof GardenModel!=='undefined'?GardenModel.crops[q.base]?.fruit||GardenModel.crops[q.base]?.name:q.base)||q.base);}
        result.push({key:type+':'+id,id,name,icon,count,type});
      }
    }return result;
  }
  function requiredSlots(s){const keys=new Set(entries(s).map(e=>e.key));for(const job of s.forge?.smelts||[])keys.add('bars:'+job.kind);for(const job of s.forge?.upgrades||[])keys.add('tool:'+job.kind);if(s.farm?.drying?.length)keys.add('supplies:hay');return keys.size;}
  function assertCapacity(before,after){const old=requiredSlots(before),next=requiredSlots(after);if(next>36&&next>old)throw Error('背包36格已满，请先出售、使用或存放物品；本次操作未扣费或消耗材料');}
  return{entries,requiredSlots,assertCapacity,tools,icons};
})();
if(typeof module!=='undefined')module.exports=GameInventory;
