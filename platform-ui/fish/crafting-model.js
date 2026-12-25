const Crafting=(()=>{
  const recipes={
    chest:{name:'收纳箱',type:'placeables',cost:{materials:{wood:20,fiber:2}},quantity:1},
    torch:{name:'火把',type:'placeables',cost:{materials:{wood:2,coal:1}},quantity:2},
    woodFence:{name:'木围栏',type:'placeables',cost:{materials:{wood:2,fiber:1}},quantity:1},
    stoneFence:{name:'石围栏',type:'placeables',cost:{materials:{stone:6}},quantity:1},
    furnace:{name:'熔炉',type:'placeables',cost:{materials:{stone:25,copper:20}},quantity:1},
    basket:{name:'收蛋篮',type:'equipment',cost:{materials:{wood:8,fiber:4}},quantity:1},
    milkPail:{name:'挤奶桶',type:'equipment',cost:{materials:{wood:5},bars:{iron:1}},quantity:1}
  };
  function act(s,{recipe,quantity=1}){
    if(!Object.hasOwn(recipes,recipe)||!Number.isSafeInteger(quantity)||quantity<1||quantity>20)throw Error('制作配方或数量不正确');
    const r=recipes[recipe];if(r.type==='equipment'&&(s.equipment?.[recipe]||quantity!==1))throw Error('工具只需制作一件');
    for(const [group,items]of Object.entries(r.cost))for(const [id,n]of Object.entries(items))if((s[group]?.[id]||0)<n*quantity)throw Error('材料不足，先收集所需材料');
    for(const [group,items]of Object.entries(r.cost))for(const [id,n]of Object.entries(items))s[group][id]-=n*quantity;
    s[r.type]||={};s[r.type][recipe]=(s[r.type][recipe]||0)+r.quantity*quantity;return '制作了'+quantity*r.quantity+'个'+r.name+'，已放入背包。';
  }
  return{recipes,act};
})();
if(typeof module!=='undefined')module.exports=Crafting;
