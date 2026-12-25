function createBedRoutine({girl,life,scene,objects,ctx,say,setDialogue}) {
  const pajamas=new Image(),bedding=new Image();pajamas.src='sprite-pajamas-new.png';bedding.src='bedding-atlas-v3.png';
  const frames=[[26,39,327,443],[395,136,373,334],[768,41,384,457],[1152,41,353,457],[26,531,355,429],[404,536,357,440],[797,534,338,449],[1186,534,320,449]];
  const [bedSource,quiltSource,foldSource]=V3_ASSET_FRAMES['bedding-atlas-v3.png'].frames;
  const stages=[['changing',1.0,'换睡衣','换上浅蓝鲸鱼睡衣，戴好软软的睡帽。'],['opening',.9,'掀被子','把被角轻轻掀开，里面还是暖暖的。'],['entering',1.3,'进被窝','扶着床沿，慢慢钻进被窝里。'],['covering',1.0,'盖被子','把被子拉到胸口，认真掖好两边。'],['sleeping',Infinity,'睡觉','呼……晚安，做一个关于海洋的梦。']];
  let phase=-1,time=0,origin=null;
  const status=document.createElement('div');status.className='bed-sequence';status.hidden=true;
  for(const stage of stages){const item=document.createElement('span');item.textContent=stage[2];status.append(item);}
  document.getElementById('life-status').after(status);
  const ready=()=>pajamas.complete&&pajamas.naturalWidth&&bedding.complete&&bedding.naturalWidth;
  const rect=()=>{
    const value=objects.find(o=>o.id==='bed').rect,[x,y,w,h]=value,scale=Math.min(w/bedSource[2],h/bedSource[3]);
    return {x:x+(w-bedSource[2]*scale)/2,y,w:bedSource[2]*scale,h:bedSource[3]*scale};
  };
  function announce(){const stage=stages[phase];status.hidden=false;[...status.children].forEach((node,index)=>node.classList.toggle('active',index===phase));say(stage[3]);setDialogue(stage[3]);}
  function drawFrame(context,index,x,y,height,top=false,alpha=1){
    const [sx,sy,sw,sh]=frames[index],scale=height/sh;context.save();context.globalAlpha*=alpha;
    context.drawImage(pajamas,sx,sy,sw,sh,Math.round(x-sw*scale/2),Math.round(top?y:y-height),Math.round(sw*scale),Math.round(height));context.restore();
  }
  function sleepingFrame(){return 2+Math.floor(performance.now()/1000)%2;}
  const bed={
    get active(){return phase>=0;},get rendering(){return phase>=0&&!!ready()&&scene.ready&&scene.enabled;},
    get phase(){return phase>=0?stages[phase][0]:'idle';},
    get sleeping(){return phase===4;},get inBed(){return phase>=2;},
    get description(){return phase>=0?'正在'+stages[phase][2]:'';},
    get anchor(){if(phase<2)return girl;const b=rect();if(phase===2){const p=Math.min(1,time/stages[2][1]),t=p*p*(3-2*p);return {x:origin.x+(b.x+b.w/2-origin.x)*t,y:origin.y+(b.y+b.h*.65-origin.y)*t};}return {x:b.x+b.w/2,y:b.y+b.h*.1+160};},
    get speechY(){return bed.anchor.y-(phase===2?130:160)-36;},
    start(){
      life.action('pout',.01);girl.target=null;girl.route=[];girl.walk=0;girl.autoPlan=null;girl.idleTime=0;
      if(scene.ready&&!scene.enabled)scene.toggle();origin={x:girl.x,y:girl.y};phase=0;time=0;announce();
    },
    cancel(){phase=-1;time=0;status.hidden=true;},
    update(dt){
      if(phase<0)return;
      if(girl.target||girl.walk>0||girl.lifted){bed.cancel();return;}
      if(girl.held)return;
      if(scene.ready&&!scene.enabled)scene.toggle();
      if(!ready()||!scene.ready)return;
      time+=dt;
      // 睡觉跳过游戏天（2026-11-05）：进入 sleeping 阶段 1.6 秒后自动醒来，
      // 并把这一天算进作物生长（玩家不用真的挂机等几小时）。
      if(phase===4){
        if(!bed.__sleepAt)bed.__sleepAt=performance.now();
        if(performance.now()-bed.__sleepAt>1600){
          bed.__sleepAt=0;
          life.bedWake?.();
          bed.cancel();
          return;
        }
      } else {
        bed.__sleepAt=0;
      }
      if(phase===0&&time>=.35)girl.outfit='pajamas';
      if(time>=stages[phase][1]){time=0;phase++;announce();if(phase===4){life.bedEvent('换上鲸鱼睡衣，掀开被子钻进被窝，盖好被子睡着了。');life.bedSleep?.();}}
      girl.idleTime=0;
    },
    drawBack(context=ctx){if(!bed.rendering)return;const b=rect();context.drawImage(bedding,...bedSource,b.x,b.y,b.w,b.h);},
    drawQuilt(context=ctx){
      if(!bed.rendering)return;
      const b=rect(),open=phase===1?Math.min(1,time/stages[1][1]):phase===2?1:phase===3?1-Math.min(1,time/stages[3][1]):0;
      const width=b.w*.98,x=b.x+(b.w-width)/2,fullY=b.y+b.h*.43,foldY=b.y+b.h*.58;
      context.save();context.globalAlpha=1-open;context.drawImage(bedding,...quiltSource,x,fullY+open*(foldY-fullY)*.5,width,width*quiltSource[3]/quiltSource[2]);
      context.globalAlpha=open;context.drawImage(bedding,...foldSource,x,foldY,width,width*foldSource[3]/foldSource[2]);context.restore();
      // The new bare-bed artwork supplies the real front rail over the quilt.
      context.save();context.beginPath();context.rect(b.x,b.y+b.h*.74,b.w,b.h*.26);context.clip();context.drawImage(bedding,...bedSource,b.x,b.y,b.w,b.h);context.restore();
    },
    draw(context=ctx){
      if(!bed.rendering)return false;
      const b=rect();
      if(phase===0&&time<.35)return false;
      if(phase<2){drawFrame(context,0,origin.x,origin.y,155);return true;}
      if(phase===2){const progress=Math.min(1,time/stages[2][1]),ease=progress*progress*(3-2*progress),x=origin.x+(b.x+b.w/2-origin.x)*ease,y=origin.y+(b.y+b.h*.65-origin.y)*ease,blend=Math.max(0,(progress-.75)/.25);drawFrame(context,1,x,y,130,false,1-blend);if(blend)drawFrame(context,sleepingFrame(),b.x+b.w/2,b.y+b.h*.1,160,true,blend);return true;}
      drawFrame(context,sleepingFrame(),b.x+b.w/2,b.y+b.h*.1,160,true);
      if(phase===4){context.save();context.fillStyle='#d8e8ff';context.globalAlpha=.5+.35*Math.sin(performance.now()/1200);context.font='12px monospace';context.fillText('z z',b.x+b.w*.72,b.y+b.h*.12);context.restore();}
      return true;
    },
    drawPajamas(context,pose){
      if(girl.outfit!=='pajamas'||!pajamas.complete||!pajamas.naturalWidth)return false;
      let frame=0;if(pose==='lift'){const moving=performance.now()<(girl.liftMovingUntil||0)||performance.now()-(girl.liftStarted||0)<1500;frame=moving?4+Math.floor(performance.now()/180)%2:6;}else if(pose==='drop'||pose==='pout')frame=7;
      drawFrame(context,frame,girl.x,girl.y,155);return true;
    }
  };
  return bed;
}
