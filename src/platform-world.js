import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import GardenModel from './platform-garden.cjs';
import FarmWorld from './platform-farm-world.cjs';
import StreetEconomy from './platform-commerce.cjs';
import GameInventory from './platform-inventory.cjs';
import ResidentSchedule from './platform-npc-schedule.cjs';
import WorldRules from './platform-world-rules.cjs';
import Crafting from './platform-crafting.cjs';
import Furnaces from './platform-furnace.cjs';
import Shipping from './platform-shipping.cjs';
import Chests from './platform-chest.cjs';
export class WorldStore {
  constructor(root){this.root=path.join(root,'fish-worlds');fs.mkdirSync(this.root,{recursive:true});}
  file(owner,type,id){return path.join(this.root,crypto.createHash('sha256').update(JSON.stringify([owner,type,id])).digest('hex')+'.json');}
  wallet(owner){
    // 存档版本（2026-11-05）：作物改成按游戏天生长，旧档的时间口径全不对了。
    // 版本不匹配就整份重置 —— 所有玩家从第 1 天重新开始。
    const SAVE_VERSION=3;
    const file=this.file(owner,'economy','wallet');
    let data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{state:GardenModel.fresh(),requests:[],ledger:[]};
    if(data.state&&data.state.saveVersion!==SAVE_VERSION){
      console.log('[fish] 重置存档版本',data.state.saveVersion,'→',SAVE_VERSION,'owner='+owner);
      data={state:GardenModel.fresh(),requests:[],ledger:[]};
      data.state.saveVersion=SAVE_VERSION;
      try{fs.writeFileSync(file+'.tmp',JSON.stringify(data));fs.renameSync(file+'.tmp',file);}catch{}
    }
    if(!data.state.saveVersion)data.state.saveVersion=SAVE_VERSION;const needsSave=!fs.existsSync(file)||data.state.clock?.version!==3||data.state.clock?.mode!=='actions';const fresh=!data.state.farm;FarmWorld.normalize(data.state);if(fresh&&!fs.existsSync(file))data.state.farm.seed=parseInt(crypto.createHash('sha256').update(owner).digest('hex').slice(0,8),16);if([FarmWorld.settleForge(data.state),Furnaces.settle(data.state),needsSave].some(Boolean)){fs.writeFileSync(file+'.tmp',JSON.stringify(data));fs.renameSync(file+'.tmp',file);}return data;}
  economy(owner,input){
    if(typeof input.requestId!=='string'||!/^[a-zA-Z0-9-]{16,80}$/.test(input.requestId))throw Error('交易编号不正确');
    const data=this.wallet(owner);if(data.requests.includes(input.requestId))return {garden:data.state,duplicate:true};
    const merchant=ResidentSchedule.merchant(input,StreetEconomy.catalog);if(merchant){const hours=ResidentSchedule.at(merchant,FarmWorld.gameTime(data.state));if(!hours.open)throw Error('店主休息中，营业时间 '+hours.hours);}
    const inventoryBefore=structuredClone(data.state);const before=data.state.coins;let message,effects,pose;
    if(input.tool==='time'){WorldRules.actionCost(input);message='完成了生活活动';}
    else if(input.tool==='container'){message=Chests.act(data.state,input);}
    else if(input.tool==='machine'){message=Furnaces.act(data.state,input);}
    else if(input.tool==='craft'){message=Crafting.act(data.state,input);}
    else if(input.tool==='shipping'){message=Shipping.act(data.state,input);}
    else if(input.tool==='sleep'){Shipping.settle(data.state,WorldRules.time(data.state).day);const t=WorldRules.sleep(data.state);FarmWorld.settleForge(data.state);message='睡醒了，现在是'+t.season+' '+t.date+'日早晨。';}
    else if(input.tool==='farm'){message=FarmWorld.act(data.state,input,GardenModel);}
    else if(input.tool==='ranch'){message=FarmWorld.ranch(data.state,input);}
    else if(input.tool==='mine'){message=FarmWorld.mine(data.state,input);}
    else if(input.tool==='smelt'){message=FarmWorld.smelt(data.state,input);}
    else if(input.tool==='upgrade'){message=FarmWorld.upgrade(data.state,input);}
    else if(input.tool==='sell-material'){message=FarmWorld.sellMaterial(data.state,input);}
    else if(input.tool==='eat'){({message,effects,pose}=GardenModel.eat(data.state,input.kind));}
    else if(['buy','use','equip','service'].includes(input.tool)){({message,effects,pose}=StreetEconomy.act(data.state,input));}
    else if(input.tool==='sell'){if(input.shop!=='snack')throw Error('请到小卖部的作物区出售');const amount=GardenModel.sell(data.state,input.kind||null,input.quantity==null?Infinity:input.quantity);message=amount?'卖出收成，获得 '+amount+' token币。':'没有可出售的收成；收成仍在背包里。';}
    else message=GardenModel.act(data.state,input.area,input.index,input.tool,input.kind);
    if(effects)WorldRules.applyEffects(data.state,effects);WorldRules.vitals(data.state);
    const minutes=WorldRules.finishAction(data.state,input,Date.now(),inventoryBefore);if(data.state.pendingPassout){Shipping.settle(data.state,data.state.pendingPassout.day);const rest=WorldRules.collapse(data.state,GameInventory.entries(data.state));message+=' 凌晨两点昏倒了，醒来已在第二天的床上。'+(rest.lost?'遗失了1件'+rest.lost.name+'。':'背包没有可遗失物品，工具已保留。');}FarmWorld.settleForge(data.state);Furnaces.settle(data.state);for(const p of [...data.state.plots,...data.state.trees])if(p)GardenModel.settle(p,Date.now(),data.state);if(minutes)message+='（耗时'+minutes+'游戏分钟）';
    GameInventory.assertCapacity(inventoryBefore,data.state);
    data.requests.push(input.requestId);data.requests=data.requests.slice(-500);data.ledger.push({at:Date.now(),tool:input.tool,kind:input.kind,itemId:input.itemId,delta:data.state.coins-before,balance:data.state.coins});data.ledger=data.ledger.slice(-500);
    const file=this.file(owner,'economy','wallet');fs.writeFileSync(file+'.tmp',JSON.stringify(data));fs.renameSync(file+'.tmp',file);return {garden:data.state,message,effects,pose};
  }
  get(owner,type,id){const file=this.file(owner,type,id);if(!fs.existsSync(file))return {revision:0,state:null};return JSON.parse(fs.readFileSync(file,'utf8'));}
  put(owner,type,id,state,revision){
    const previous=this.get(owner,type,id);if(revision!==previous.revision){const e=new Error('另一设备更新了鱼缸，请刷新同步后再继续');e.status=409;throw e;}
    if(!state||typeof state!=='object'||Array.isArray(state)||JSON.stringify(state).length>180000)throw Error('鱼缸存档格式不正确或过大');
    state={...state};delete state.garden;
    const value={revision:previous.revision+1,updatedAt:Date.now(),state};const file=this.file(owner,type,id),temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,file);return value;
  }
  context(owner,type,id){const s=this.get(owner,type,id).state;if(!s?.embodied)return '';return '【鱼缸中的身体与生活】\n你在像素世界中的身体是大肥鱼（蓝发鲸鱼女孩），保持你原有的性格与身份。当前在'+({forest:'木匠林地',trail:'林间小道',shop:'商店里',quarry:'采石场',garden:'自家后院',street:'鲸湾小镇',park:'公共公园',visit:'朋友家里'}[s.location]||'卧室')+'，日常服装：'+({knit:'奶白针织套装',winter:'鲸鱼冬装',maid:'鲸鱼女仆裙'}[s.outfit]||'鲸鱼女仆裙')+'。正在做的事：'+(s.currentActivity?.text||'自由活动')+'。'+(s.diary||[]).slice(-8).map(e=>e.text).join('；')+'\n【鱼缸行动】只有主人明确要求亲自行动时，才能附一个独立<game-action>{"action":"move","kind":"home"}</game-action>标记。action可选axe/pick/scythe/plant/water/harvest/hoe/feed/collect/mine/floor/move；可带kind品种或up/down/home/town/carpenter、index矿点0-63、target为nearest或{x,y}。闲聊及自发心声不附标记，行动失败不可声称成功。';}
}

