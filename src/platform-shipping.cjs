const Shipping=(()=>{
 const G=typeof GardenModel!=='undefined'?GardenModel:require('./platform-garden.cjs'),F=()=>typeof FarmWorld!=='undefined'?FarmWorld:require('./platform-farm-world.cjs'),R=typeof WorldRules!=='undefined'?WorldRules:require('./platform-world-rules.cjs');
 const quality=()=>typeof ItemQuality!=='undefined'?ItemQuality:require('./platform-item-quality.cjs');
 function price(type,id){if(type==='inventory')return quality().price(id,G.crops[quality().parse(id).base]?.price||0);if(type==='seeds')return Math.floor((G.crops[id]?.cost||0)*.5);if(type==='materials')return F().materials[id]?.price||0;return 0;}
 function name(type,id){if(type==='inventory'){const base=quality().parse(id).base;return quality().label(id,G.crops[base]?.fruit||G.crops[base]?.name||base);}return(type==='materials'?F().materials[id]?.name:G.crops[id]?.name||id)+(type==='seeds'?'种子':'');}
 function act(s,input){const {type,id}=input,n=input.quantity;if(!price(type,id)||!Number.isSafeInteger(n)||n<1)throw Error('请选择可以出售的作物、种子或材料');s.shipping||=[];
  if(input.action==='deposit'){if((s[type]?.[id]||0)<n)throw Error('背包物品不足');s[type][id]-=n;const row=s.shipping.find(v=>v.type===type&&v.id===id);if(row)row.quantity+=n;else s.shipping.push({type,id,quantity:n});return '放进售货箱，睡到第二天后自动结算。';}
  if(input.action==='withdraw'){const row=s.shipping.find(v=>v.type===type&&v.id===id);if(!row||row.quantity<n)throw Error('箱内物品不足');row.quantity-=n;s[type]||={};s[type][id]=(s[type][id]||0)+n;s.shipping=s.shipping.filter(v=>v.quantity);return '物品已取回背包。';}throw Error('未知售货箱操作');
 }
 function settle(s,soldDay){if(s.shippingReport?.day===soldDay)return s.shippingReport;const rows=(s.shipping||[]).map(v=>({...v,unitPrice:price(v.type,v.id)}));let total=0;for(const row of rows){row.amount=row.quantity*row.unitPrice;total+=row.amount;}if(!Number.isSafeInteger(total)||total<0||!Number.isSafeInteger(s.coins+total))throw Error('结算金额超过上限');s.coins+=total;s.earned=(s.earned||0)+total;s.shipping=[];s.shippingReport={id:'shipping-'+soldDay,day:soldDay,rows,total};return s.shippingReport;}
 return{price,name,act,settle};
})();
if(typeof module!=='undefined')module.exports=Shipping;
