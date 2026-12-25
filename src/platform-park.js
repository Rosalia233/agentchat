import crypto from 'node:crypto';
import createNavigation from './platform-world-navigation.cjs';
import RoomLayout from './platform-room-layout.cjs';

export class ParkService{
  constructor({accounts,getBot,getHouse}){this.accounts=accounts;this.getBot=getBot;this.getHouse=getHouse;this.players=new Map();this.invites=new Map();this.last=Date.now();this.houseLayoutCache=new Map();this.timer=setInterval(()=>this.tick(),100);this.timer.unref();}
  send(item,data){if(item.socket.readyState===1)item.socket.send(JSON.stringify({type:'fish-park',...data}));}
  fail(item,error){this.send(item,{event:'error',error});}
  scene(p){return p.home?'house:'+p.home:'park';}
  blocked(home,x,y){if(home){let cached=this.houseLayoutCache.get(home);if(!cached||Date.now()-cached.at>1000){cached={at:Date.now(),placed:this.getHouse(home)?.placed||[]};this.houseLayoutCache.set(home,cached);}return RoomLayout.blocked(x,y,cached.placed);}return x<85||y<100||x>2219||y>1628||[[180,140,470,400],[970,650,360,260]].some(([a,b,w,h])=>x>a&&x<a+w&&y>b&&y<b+h);}
  navigation(p){return createNavigation({width:p.home?696:2304,height:p.home?708:1728,step:p.home?16:32,blocked:(x,y)=>this.blocked(p.home,x,y)||(p.partner&&p.controller===p.item.userId&&this.blocked(p.home,x+(p.mirror?-52:52),y))});}
  packet(p,viewer){return {id:p.item.userId,publicId:p.publicId,ownerName:p.ownerName,name:p.name,outfit:p.outfit,x:p.x,y:p.y,dir:p.dir,walking:!!p.moving,home:p.home||'',partner:p.partner||'',controller:p.controller||'',mirror:!!p.mirror,action:p.action&&p.action.until>Date.now()?p.action:null,speech:p.speech&&p.speech.until>Date.now()?p.speech:null,friend:p.item.userId!==viewer.item.userId&&this.accounts.canPrivate(viewer.item.userId,p.item.userId)};}
  snapshot(viewer){const peers=[...this.players.values()].filter(p=>this.scene(p)===this.scene(viewer));this.send(viewer.item,{event:'state',self:viewer.item.userId,scene:this.scene(viewer),players:peers.map(p=>this.packet(p,viewer)),house:viewer.home?this.getHouse(viewer.home):null,at:Date.now()});}
  release(p){const partner=this.players.get(p.partner);for(const who of [p,partner].filter(Boolean)){who.partner='';who.controller='';who.mirror=false;who.route=[];who.travel=null;}}
  toPark(p){if(p.partner)this.release(p);p.home='';p.x=1152+(Number.parseInt(crypto.createHash('sha1').update(p.item.userId).digest('hex').slice(0,4),16)%5-2)*64;p.y=1450;p.route=[];p.dir='up';}
  disconnect(item){const p=this.players.get(item.userId);if(!p||p.item!==item)return;this.release(p);this.players.delete(item.userId);this.houseLayoutCache.delete(item.userId);for(const other of this.players.values())if(other.home===item.userId){this.toPark(other);this.send(other.item,{event:'notice',text:'主人离开了，两人安全回到公园。'});}for(const [id,v]of this.invites)if(v.from===item.userId||v.to===item.userId)this.invites.delete(id);}
  async handle(item,input){
    if(item.role!=='user')throw Error('仅登录玩家可进入公园');
    if(input.action==='join'){
      const bot=this.getBot(item.userId,input.botType,input.botId);if(!bot)throw Error('先绑定一个属于自己的Bot');
      const old=this.players.get(item.userId);if(old&&old.item!==item){this.send(old.item,{event:'replaced',text:'另一窗口进入了公园，本窗口已退出联机。'});this.disconnect(old.item);}
      if(this.players.size>=24&&!old)throw Error('这个测试广场已经满了，请稍后再来');const account=this.accounts.accounts.find(a=>a.id===item.userId);
      const p={item,name:String(bot.name||'大肥鱼').slice(0,40),publicId:account.publicId,ownerName:account.displayName||account.publicId,outfit:['maid','knit','winter'].includes(input.outfit)?input.outfit:'maid',home:'',route:[],dir:'up',rates:{}};this.players.set(item.userId,p);this.toPark(p);this.snapshot(p);return;
    }
    const p=this.players.get(item.userId);if(!p||p.item!==item)throw Error('请先进入公园');const now=Date.now(),action=String(input.action||'');
    if(action==='leave'){this.disconnect(item);return;}
    const delay=action==='move'?80:action==='chat'?500:250;if(now-(p.rates[action]||0)<delay)throw Error('操作太快，稍等一下');p.rates[action]=now;
    if(action==='move'){
      if(p.controller&&p.controller!==item.userId)throw Error('现在由牵手伙伴带路，你可以随时松手');if(!Number.isFinite(input.x)||!Number.isFinite(input.y))throw Error('移动坐标不正确');p.travel=null;p.route=this.navigation(p).find(p.x,p.y,input.x,input.y);return;
    }
    if(action==='release'){this.release(p);return;}
    if(action==='return'){const home=p.home;if(home===item.userId)for(const other of this.players.values())if(other.home===home)this.toPark(other);this.toPark(p);return;}
    if(action==='gesture'){if(!['wave','pet','read','tea','snack','rice'].includes(input.kind))throw Error('未知动作');p.action={kind:input.kind,until:now+2200,started:now};return;}
    if(action==='chat'){
      const text=String(input.text||'').trim().slice(0,500);if(!text)return;const peers=[...this.players.values()].filter(other=>this.scene(other)===this.scene(p)&&Math.hypot(p.x-other.x,p.y-other.y)<=260);p.speech={text,until:now+9000};for(const other of peers)this.send(other.item,{event:'chat',from:item.userId,name:p.name,text,at:now});return;
    }
    if(action==='answer'){
      const invite=this.invites.get(input.id);if(!invite||invite.to!==item.userId||invite.until<now)throw Error('邀请已过期');this.invites.delete(input.id);const from=this.players.get(invite.from);if(!from||this.scene(from)!==this.scene(p))throw Error('对方已经离开');if(!input.accept){if(invite.kind==='friend')await this.accounts.rejectFriend(item.userId,from.item.userId);this.send(from.item,{event:'notice',text:p.name+'暂时不方便。'});return;}
      if(invite.kind==='friend'){await this.accounts.acceptFriend(item.userId,from.item.userId);this.send(from.item,{event:'notice',text:'已经和'+p.name+'成为好友。'});return;}
      if(Math.hypot(from.x-p.x,from.y-p.y)>190)throw Error('靠近一些再接受邀请');
      if(invite.kind==='hold'){if(!this.accounts.canPrivate(from.item.userId,item.userId))throw Error('先成为好友，再申请牵手');if(p.partner||from.partner)throw Error('请先松开原来的伙伴');from.partner=item.userId;p.partner=from.item.userId;from.controller=from.item.userId;p.controller=from.item.userId;const side=this.blocked(from.home,from.x+52,from.y)?-52:52;if(this.blocked(from.home,from.x+side,from.y)){this.release(from);throw Error('这里太窄了，换一块空地再牵手吧');}from.mirror=side<0;p.mirror=side>0;from.route=[];p.route=[];return;}
      if(invite.kind==='visit-invite'){if(from.home||p.home)throw Error('先回公园再切换拜访');if(from.partner!==item.userId||from.controller!==from.item.userId||p.controller!==from.item.userId||!this.accounts.canPrivate(from.item.userId,item.userId))throw Error('需要由仍在牵手的好友带你回家');from.travel={home:from.item.userId,guestId:item.userId};from.route=this.navigation(from).find(from.x,from.y,1152,1580);p.route=[];this.send(from.item,{event:'notice',text:'牵着伙伴走到公园出口，再一起回家；改道会取消。'});this.send(p.item,{event:'notice',text:'正和伙伴一起走向公园出口。'});return;}
    }
    const other=this.players.get(String(input.target||''));if(!other||other===p||this.scene(other)!==this.scene(p))throw Error('对方不在附近');if(Math.hypot(p.x-other.x,p.y-other.y)>190)throw Error('请先靠近对方');
    if(action==='invite'){
      const kind=String(input.kind||'');if(!['hold','friend','visit-invite'].includes(kind))throw Error('邀请类型不正确');
      if(kind==='hold'&&!this.accounts.canPrivate(item.userId,other.item.userId))throw Error('先成为好友，再申请牵手');if(kind==='hold'&&(p.partner||other.partner))throw Error('请先松开原来的伙伴');if(kind==='friend'){if(this.accounts.canPrivate(item.userId,other.item.userId))throw Error('已经是好友了');await this.accounts.requestFriend(item.userId,other.publicId);}
      if(kind==='visit-invite'&&(p.home||other.home||p.partner!==other.item.userId||p.controller!==item.userId||!this.accounts.canPrivate(item.userId,other.item.userId)))throw Error('先和好友牵手，再由带路方邀请一起回自己家');
      if([...this.invites.values()].some(v=>v.from===item.userId&&v.to===other.item.userId&&v.until>now))throw Error('已有邀请等待对方确认');const id=crypto.randomUUID(),invite={id,kind,from:item.userId,to:other.item.userId,until:now+60000};this.invites.set(id,invite);this.send(other.item,{event:'invite',invite:{...invite,name:p.name,ownerName:p.ownerName}});this.send(item,{event:'notice',text:'邀请已送达，等待对方确认。'});return;
    }
    throw Error('不支持的公园操作');
  }
  tick(){const now=Date.now(),dt=Math.min(.2,(now-this.last)/1000);this.last=now;for(const p of this.players.values())p.moving=false;for(const p of this.players.values()){
      if(p.partner&&p.controller!==p.item.userId)continue;const target=p.route[0];if(target){const dx=target.x-p.x,dy=target.y-p.y,d=Math.hypot(dx,dy),step=150*dt;p.dir=Math.abs(dx)>Math.abs(dy)?dx>0?'right':'left':dy>0?'down':'up';p.moving=true;if(d<=step){p.x=target.x;p.y=target.y;p.route.shift();}else{p.x+=dx/d*step;p.y+=dy/d*step;}}
      if(p.travel&&!p.route.length){const t=p.travel,guest=this.players.get(t.guestId);p.travel=null;if(guest&&guest.partner===p.item.userId&&p.partner===t.guestId&&Math.hypot(p.x-1152,p.y-1580)<24){p.home=guest.home=t.home;p.x=315;guest.x=p.mirror?263:367;p.y=guest.y=625;guest.route=[];}}
      const follower=this.players.get(p.partner);if(follower){const side=p.mirror?-52:52;if(this.blocked(p.home,p.x+side,p.y)){p.route=[];continue;}const tx=p.x+side,ty=p.y,fx=tx-follower.x,fy=ty-follower.y,fd=Math.hypot(fx,fy),fs=Math.min(fd,210*dt);if(fd>1){const nx=follower.x+fx/fd*fs,ny=follower.y+fy/fd*fs;if(!this.blocked(p.home,nx,ny)){follower.x=nx;follower.y=ny;follower.moving=true;}}follower.dir=p.dir;follower.mirror=side>0;p.mirror=side<0;}
    }
    for(const [id,invite]of this.invites)if(invite.until<now)this.invites.delete(id);
    if(!this.lastBroadcast||now-this.lastBroadcast>=180){this.lastBroadcast=now;for(const p of this.players.values())if(p.item.socket.readyState===1)this.snapshot(p);else this.disconnect(p.item);}
  }
}
