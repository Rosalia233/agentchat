const Chests=(()=>{
  const F=typeof module!=='undefined'?require('./platform-farm-world.cjs'):FarmWorld;
  const I=typeof module!=='undefined'?require('./platform-inventory.cjs'):GameInventory;
  const R=typeof module!=='undefined'?require('./platform-world-rules.cjs'):WorldRules;
  const size=27,stackLimit=999,maxChests=32;
  const types=new Set(['materials','bars','seeds','inventory','supplies','food','placeables','equipment']);
  const validId=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,48}$/.test(id)&&!['__proto__','constructor','prototype'].includes(id);
  function list(s){const f=F.normalize(s);f.chests||=[];return f.chests;}
  function get(s,id){const chest=list(s).find(v=>v.id===id);if(!chest)throw Error('找不到这个收纳箱');chest.slots||=Array(size).fill(null);if(chest.slots.length!==size)throw Error('收纳箱存档需要检查，物品没有被清除');return chest;}
  function at(s,x,y){return list(s).find(c=>c.x===x&&c.y===y);}
  function count(n){if(!Number.isSafeInteger(n)||n<1)throw Error('请选择正确的物品数量');return n;}
  function checkType(type,id){if(!types.has(type)||!validId(id))throw Error('这种物品不能放入收纳箱');}
  function slotIndex(n){if(!Number.isInteger(n)||n<0||n>=size)throw Error('请选择收纳箱内的格子');return n;}
  function capacity(s,type,id,value){const after={...s,[type]:{...(s[type]||{}),[id]:value}};I.assertCapacity(s,after);}
  function act(s,input,now=Date.now()){
    const f=F.normalize(s);list(s);
    if(input.action==='place'){
      const{x,y}=input,k=F.key(x,y);
      if(!F.legal(x,y)||F.resource(s,x,y)||f.fields[k]||f.fences[k]||f.torches[k]||F.penAt(f,x,y)||F.machineAt(f,x,y)||f.drying.some(d=>d.x===x&&d.y===y))throw Error('找一块清理好的空地放箱子');
      if(F.townRoad(x,y)||(x<=7&&y<=10)||(x>=27&&x<=29&&y<13)||(x===32&&y===10))throw Error('给小路留出通行的位置');
      if(list(s).length>=maxChests)throw Error('这个后院最多放32个收纳箱');
      if(!(s.placeables?.chest>0))throw Error('先制作一个收纳箱，再从背包中选择放置');
      let serial=Number.isSafeInteger(f.chestSerial)?f.chestSerial:0;let id;
      do{id='chest_'+ ++serial;}while(f.chests.some(c=>c.id===id));
      s.placeables.chest--;f.chestSerial=serial;f.cleared[k]=true;f.chests.push({id,x,y,slots:Array(size).fill(null)});
      return '放好了收纳箱，27格可以保存材料和物品。';
    }
    const chest=get(s,input.chestId);
    if(input.action==='pickup'){
      if(chest.slots.some(Boolean))throw Error('箱子里还有物品，先取空再收回');
      const n=(s.placeables?.chest||0)+1;capacity(s,'placeables','chest',n);R.work(s,'axe',now);
      f.chests.splice(f.chests.indexOf(chest),1);s.placeables||={};s.placeables.chest=n;return '收回了空收纳箱，已放入背包。';
    }
    if(input.action==='deposit'){
      const{type,itemId:id}=input;checkType(type,id);const available=s[type]?.[id]||0,n=count(input.quantity??available);
      if(!Number.isSafeInteger(available)||available<n)throw Error('背包里的物品数量不足');
      const slots=chest.slots.map(v=>v?{...v}:null);let left=n;
      const indices=input.slot==null?[...slots.keys()].filter(i=>slots[i]?.type===type&&slots[i]?.id===id).concat([...slots.keys()].filter(i=>!slots[i])):[slotIndex(input.slot)];
      for(const i of indices){const v=slots[i];if(v&&(v.type!==type||v.id!==id))continue;const moved=Math.min(left,stackLimit-(v?.quantity||0));if(moved>0){slots[i]={type,id,quantity:(v?.quantity||0)+moved};left-=moved;}if(!left)break;}
      if(left)throw Error('箱子容纳不下这些物品，先整理格子或分次存入');
      s[type][id]-=n;chest.slots=slots;return '存入了 '+n+' 份物品。';
    }
    if(input.action==='take'){
      const i=slotIndex(input.slot),v=chest.slots[i];if(!v)throw Error('这个格子是空的');checkType(v.type,v.id);
      const n=count(input.quantity??v.quantity);if(n>v.quantity)throw Error('箱子里的物品数量不足');
      const value=(s[v.type]?.[v.id]||0)+n;if(!Number.isSafeInteger(value))throw Error('物品数量过大');capacity(s,v.type,v.id,value);
      s[v.type]||={};s[v.type][v.id]=value;chest.slots[i]=n===v.quantity?null:{...v,quantity:v.quantity-n};return '取出了 '+n+' 份物品。';
    }
    if(input.action==='move'){
      const from=slotIndex(input.from),to=slotIndex(input.to);if(from===to)return '物品还在原来的格子。';const a=chest.slots[from],b=chest.slots[to];if(!a)throw Error('先选择一个有物品的格子');
      if(b&&a.type===b.type&&a.id===b.id){const n=Math.min(a.quantity,stackLimit-b.quantity);if(!n)throw Error('这一格已经放满');chest.slots[to]={...b,quantity:b.quantity+n};chest.slots[from]=a.quantity===n?null:{...a,quantity:a.quantity-n};}
      else{chest.slots[to]=a;chest.slots[from]=b;}return '整理好了收纳箱。';
    }
    throw Error('请选择有效的收纳操作');
  }
  return{size,stackLimit,maxChests,types,list,get,at,act};
})();
if(typeof module!=='undefined')module.exports=Chests;
