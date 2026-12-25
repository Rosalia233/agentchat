// Routes always use the same exits as manual walking. Each awaited leg can be cancelled.
function createSceneCommandHandler({garden,quarry,street,forest,park,leaveRoom}){
  return async(command,{signal}={})=>{
    const check=()=>{if(signal?.aborted)throw new DOMException('已取消','AbortError');};
    const stop=()=>{for(const view of [garden.view,quarry.view,street.world,street.interior.view,forest.view])view.stop();if(park.active)park.cancelMove?.();};
    signal?.addEventListener('abort',stop,{once:true});
    const step=async fn=>{check();await fn();check();};
    async function toGarden(){
      if(park.active)await step(()=>park.exit(true,{signal}));
      if(street.interior.active)await step(()=>street.interior.leave());
      if(street.active)await step(()=>street.exitHome());
      if(forest.active&&forest.trail)await step(()=>forest.command({action:'move',kind:'home'}));
      if(forest.active)await step(()=>forest.command({action:'move',kind:'home'}));
      while(quarry.active)await step(()=>quarry.exit());
      if(!garden.active)await step(()=>leaveRoom(signal));
      if(!garden.active)throw Error('没有到达后院');
    }
    try{
      check();
      if(command.action==='move'){
        if(!['home','town','carpenter'].includes(command.kind))throw Error('目的地请选择 home、town 或 carpenter');
        if(command.kind==='home'){
          if(!garden.active&&!quarry.active&&!forest.active&&!street.active&&!street.interior.active&&!park.active)return '已经在房间里';
          await toGarden();await step(()=>garden.exit('room'));return '已沿道路回到房间';
        }
        if(street.interior.active)await step(()=>street.interior.leave());
        if(command.kind==='town'&&street.active)return '已经在小镇里';
        if(street.active)await step(()=>street.exit());
        if(!forest.active){await toGarden();await step(()=>garden.exit('town'));}
        if(command.kind==='carpenter'){
          if(forest.trail)await step(()=>forest.command({action:'move',kind:'home'}));
          await step(()=>forest.command(command));return '已走进木匠屋';
        }
        if(!forest.trail)await step(()=>forest.command({action:'move',kind:'town'}));
        await step(()=>forest.command({action:'move',kind:'town'}));
        if(!street.active)throw Error('没有到达小镇');return '已沿林间小道到达小镇';
      }
      if(['mine','floor'].includes(command.action)){
        if(!quarry.active){await toGarden();await step(()=>garden.exit('quarry'));}
        return await quarry.command(command,{signal});
      }
      if(['axe','pick','scythe','plant','water','harvest','hoe','feed','collect'].includes(command.action)){
        await toGarden();return await garden.command(command,{signal});
      }
      throw Error('暂不支持这个游戏行动');
    }finally{signal?.removeEventListener('abort',stop);}
  };
}
