/* Shared action clock: only committed interactions advance game minutes. */
const WorldRules=(()=>{
  const minuteMs=1400,dayMinutes=1200,seasons=['春','夏','秋','冬'],weekdays=['一','二','三','四','五','六','日'];
  const clamp=(n,a,b)=>Math.max(a,Math.min(b,Number.isFinite(n)?n:a));
  function hash(a,b){let n=Math.imul(a^0x9e3779b9,b+374761393);n=Math.imul(n^(n>>>13),1274126177);return(n^(n>>>16))>>>0;}
  function ensure(s,now=Date.now()){
    if(!s.clock||![2,3].includes(s.clock.version)){
      const old=Math.max(0,Math.floor((now-(s.gameEpoch||now-6*60000))/1000)),day=Math.floor(old/1440),m=old%1440;
      s.clock={version:2,at:now,tick:day*dayMinutes+clamp(m-360,0,dayMinutes-1)};
    }
    if(!Number.isFinite(s.clock.at)||!Number.isFinite(s.clock.tick))s.clock={version:2,at:now,tick:0};
    if(s.clock.version!==3||s.clock.mode!=='actions'){const rate=Number.isFinite(s.clock.minuteMs)&&s.clock.minuteMs>0?s.clock.minuteMs:700;s.clock.tick=Math.floor(s.clock.tick+Math.max(0,now-s.clock.at)/rate);s.clock.version=3;s.clock.mode='actions';s.clock.minuteMs=minuteMs;s.clock.at=now;}
    return s.clock;
  }
  function ticks(s,now=Date.now()){return ensure(s,now).tick;}
  const actionMinutes={axe:3,pick:4,scythe:1,hoe:3,water:2,plant:2,fertilize:2,pest:2,harvest:2,feed:2,collect:2,pen:3,fence:3,animal:3};
  const leisureMinutes={read:20,carePlant:2,changeOutfit:5,talk:5,enterDoor:1,leaveDoor:1,travel:2,wait10:10,wait30:30,wait60:60};
  function actionCost(input){
    if(input.tool==='sleep')return 0;
    if(input.tool==='time'){if(!Object.hasOwn(leisureMinutes,input.action))throw Error('请选择有效的生活活动');return leisureMinutes[input.action];}
    if(input.tool==='farm')return input.action==='torch'?1:actionMinutes[input.action]||0;
    if(input.tool==='mine')return input.action==='pickupDrop'?0:input.action==='barrel'?3:4;
    if(input.tool==='container')return({place:3,pickup:2})[input.action]||0;
    if(input.tool==='craft')return({chest:5,torch:3,woodFence:5,stoneFence:5,furnace:20,basket:10,milkPail:15}[input.recipe]||0)*(input.quantity||1);
    if(input.tool==='machine')return({place:5,load:1,collect:1,pickup:3,takeOre:1,takeCoal:1})[input.action]||0;
    if(input.tool==='ranch')return input.action==='pickupEgg'?1:input.action==='moveHousing'?30:input.action==='housing'?10:input.action==='dry'?5:0;
    if(input.tool==='upgrade')return 15;
    if(input.tool==='buy'||input.tool==='sell'||input.tool==='sell-material')return 3;
    if(input.tool==='service')return 60;
    if(input.tool==='equip')return ['whale_plush','whale_lamp','hydrangea','blue_pouf'].includes(input.itemId)?3:0;
    if(input.tool==='use')return 0;
    if(input.tool==='eat')return 0;
    return actionMinutes[input.tool]||0;
  }
  function advance(s,minutes,now=Date.now()){if(!Number.isSafeInteger(minutes)||minutes<0||minutes>1200)throw Error('行动耗时不正确');const c=ensure(s,now);c.tick+=minutes;c.at=now;vitals(s,now);return time(s,now);}
  function finishAction(s,input,now=Date.now(),before){if(before&&['sell','sell-material'].includes(input.tool)&&before.coins===s.coins)return 0;const minutes=actionCost(input),day=time(s,now).day;advance(s,minutes,now);if(input.tool!=='sleep'&&minutes&&time(s,now).day>day){s.clock.tick=day*dayMinutes-1;s.pendingPassout={day};}return minutes;}
  function time(s,now=Date.now()){
    const total=ticks(s,now),day=1+Math.floor(total/dayMinutes),minute=360+Math.floor(total%dayMinutes),absoluteHour=Math.floor(minute/60);
    return{day,hour:absoluteHour%24,minute:minute%60,absoluteHour,total,season:seasons[Math.floor((day-1)/28)%4],date:1+(day-1)%28,weekday:weekdays[(day-1)%7],year:1+Math.floor((day-1)/112)};
  }
  function weather(s,day=time(s).day){const n=hash(s.farm?.seed||9371,day)%100;return day===1||n>=42?'sun':n<24?'rain':'cloud';}
  function dayEnd(s,day,now=Date.now()){const c=ensure(s,now);return c.at+(day*dayMinutes-c.tick)*minuteMs;}
  function vitals(s,now=Date.now()){
    const t=ticks(s,now);s.vitals||={energy:80,hunger:25,joy:70,tick:t};const v=s.vitals;
    v.joy=clamp(v.joy,0,100);v.hunger=clamp(v.hunger+Math.min(dayMinutes,Math.max(0,t-(v.tick??t)))*.008,0,100);v.tick=t;
    v.maxEnergy=70+v.joy*.3;v.energy=clamp(v.energy,0,v.maxEnergy);return v;
  }
  function factors(s,now=Date.now()){
    const v=vitals(s,now),a=clamp(v.energy/35,0,1),b=clamp((v.hunger-45)/55,0,1);
    return{walk:.55+.45*a*a*(3-2*a),work:1-.45*b*b*(3-2*b),maxEnergy:v.maxEnergy};
  }
  const costs={axe:1.5,pick:.75,hoe:2,water:1,plant:.3,harvest:.2,fertilize:.3,pest:.3,feed:.3,collect:.3,scythe:0};
  function work(s,kind,now=Date.now(),commit=true){
    const cost=costs[kind]??0,v=vitals(s,now),factor=factors(s,now).work;
    if(cost&&v.energy<cost)throw Error('精力不足，吃点东西或回家休息后再继续');
    if(cost&&now-(v.lastWorkAt||0)<550/factor)throw Error('先等这一下动作完成');
    if(commit){v.energy-=cost;if(cost)v.lastWorkAt=now;}return cost;
  }
  function applyEffects(s,effects,now=Date.now()){const v=vitals(s,now);for(const key of ['energy','hunger','joy'])if(Number.isFinite(effects?.[key]))v[key]+=effects[key];vitals(s,now);return v;}
  function sleep(s,now=Date.now()){
    const t=time(s,now),c=ensure(s,now);c.at=now;c.tick=t.day*dayMinutes;const v=vitals(s,now);v.joy=100;v.hunger=0;v.maxEnergy=100;v.energy=100;v.tick=c.tick;return time(s,now);
  }
  function collapse(s,entries,now=Date.now(),roll=Math.random()){
    if(!s.pendingPassout)return null;
    const eligible=entries.filter(e=>['materials','bars','seeds','inventory','supplies','food','placeables'].includes(e.type)&&e.count>0&&!['basket','milkPail','axe','pick','hoe','water','scythe','pest'].includes(e.id));
    const item=eligible.length?eligible[Math.min(eligible.length-1,Math.floor(Math.max(0,Math.min(.999999,roll))*eligible.length))]:null;
    if(item)s[item.type][item.id]--;
    const day=s.pendingPassout.day;delete s.pendingPassout;sleep(s,now);
    return s.lastPassout={day,id:'passout_'+day,lost:item?{type:item.type,id:item.id,name:item.name,quantity:1}:null};
  }
  return{collapse,minuteMs,dayMinutes,ensure,ticks,time,weather,dayEnd,vitals,factors,work,applyEffects,sleep,costs,hash,advance,finishAction,actionCost,actionMinutes,leisureMinutes};
})();
if(typeof module!=='undefined')module.exports=WorldRules;
