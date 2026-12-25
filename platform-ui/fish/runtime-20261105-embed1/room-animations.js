function createRoomAnimations({state,girl,ctx}) {
  const files={
    scythe:{maid:'sprite-scythe-v4.png',knit:'sprite-scythe-v4.png',winter:'sprite-scythe-v4.png'},
    farm:{maid:'sprite-farm-maid-v2.png',knit:'sprite-farm-knit-v2.png',winter:'sprite-farm-winter-v2.png'},
    daily:{maid:'sprite-daily-maid-v2.png',knit:'sprite-daily-knit-v2.png',winter:'sprite-daily-winter-v2.png'},
    walk:{maid:'sprite-walk-maid-v4.png',knit:'sprite-walk-knit-v4.png',winter:'sprite-walk-winter-v4.png'},
    idle:{maid:'sprite-idle.png',knit:'sprite-outfit-knit.png',winter:'sprite-outfit-winter.png'},
    gesture:{maid:'sprite-gesture-maid-v3.png',knit:'sprite-gesture-knit-v3.png',winter:'sprite-gesture-winter-v3.png'},
    softFarm:{maid:'sprite-farm-maid-v3.png',knit:'sprite-farm-knit-v3.png',winter:'sprite-farm-winter-v3.png'},
    hold:{maid:'sprite-hold-maid-v3.png',knit:'sprite-hold-knit-v3.png',winter:'sprite-hold-winter-v3.png'},
    gather:{maid:'sprite-gather-maid-v3.png',knit:'sprite-gather-knit-v3.png',winter:'sprite-gather-winter-v3.png'},
    pest:{maid:'sprite-pest-maid-v2.png',knit:'sprite-pest-knit-v2.png',winter:'sprite-pest-winter-v2.png'}
  };
  const images={};for(const [kind,list]of Object.entries(files)){images[kind]={};for(const outfit of Object.keys(list))images[kind][outfit]=new Image();}
  function warm(kind,outfit=state.outfit||'maid'){
    const img=images[kind][outfit];if(img.complete&&img.naturalWidth)return Promise.resolve(img);
    return new Promise((resolve,reject)=>{img.addEventListener('load',()=>resolve(img),{once:true});img.addEventListener('error',()=>reject(Error('动作素材未能加载，请刷新重试')),{once:true});if(!img.getAttribute('src'))img.src=files[kind][outfit];});
  }
  function frame(context,actor,kind,index,mirror=false){
    const outfit=actor.outfitId||state.outfit||'maid',img=images[kind]?.[outfit],file=files[kind]?.[outfit];if(!img?.complete||!img.naturalWidth){if(img&&!img.getAttribute('src'))warm(kind,outfit).catch(()=>{});return false;}
    const v3=typeof V3_ASSET_FRAMES!=='undefined'?V3_ASSET_FRAMES[file]:null;
    const cols=kind==='scythe'?6:v3?.cols||(kind==='pest'?4:6),rows=kind==='scythe'?6:v3?.rows||(kind==='daily'?6:kind==='pest'?3:8),cw=img.naturalWidth/cols,ch=img.naturalHeight/rows,col=index%cols,row=Math.floor(index/cols);
    const rect=v3?.frames[index]||(typeof ANIMATION_FRAMES!=='undefined'?ANIMATION_FRAMES[file]?.[index]:null);
    const [sx,sy,sw,sh]=rect||[col*cw,row*ch,cw,ch],scale=(actor.renderHeight||170)/ch;
    context.save();context.translate(Math.round(actor.x),Math.round(actor.y));if(mirror)context.scale(-1,1);
    context.drawImage(img,sx,sy,sw,sh,Math.round((sx-col*cw-cw/2)*scale),-Math.round(sh*scale),Math.round(sw*scale),Math.round(sh*scale));context.restore();return true;
  }
  const cycle=(start,fps=12)=>Math.min(11,Math.floor(Math.max(0,performance.now()-start)/1000*fps));
  return {
    images,files,frame,warm,
    preloadAll(){return Promise.all(Object.keys(files).flatMap(kind=>Object.keys(files[kind]).map(outfit=>warm(kind,outfit))));},
    drawWalk(context=ctx,actor=girl){if(!actor.walk||actor.outfit==='pajamas')return false;const direction=({down:0,left:1,right:2,up:3})[actor.dir]||0;return frame(context,actor,'walk',direction*12+Math.floor(performance.now()/83.333)%12);},
    drawIdle(context=ctx,actor=girl){if(actor.outfit==='pajamas')return false;const dir=({down:0,left:1,right:2,up:3})[actor.dir]||0;return frame(context,actor,'idle',dir*4+(performance.now()%4200<130?3:Math.floor(performance.now()/1400)%2));},
    drawGesture(pose,context=ctx,actor=girl,started=girl.poseStarted||0){if(!['wave','pet'].includes(pose))return false;return frame(context,actor,'gesture',(pose==='pet'?12:0)+Math.floor(Math.max(0,performance.now()-started)/90)%12);},
    drawHeld(context,actor,mirror){const direction=mirror?({down:0,left:2,right:1,up:3})[actor.dir]:({down:0,left:1,right:2,up:3})[actor.dir];return frame(context,actor,'hold',(direction||0)*12+(actor.walk?Math.floor(performance.now()/83.333)%12:0),mirror);},
    drawDaily(pose,context=ctx,actor=girl,started=girl.poseStarted||0){const index=({tea:0,snack:1,rice:2})[pose];if(index===undefined)return false;const elapsed=Math.max(0,performance.now()-started)/1000;if(elapsed>=1.5)return frame(context,actor,'idle',0);const n=Math.floor(elapsed*12);return frame(context,actor,'daily',index*12+Math.min(n,11));},
    drawActivity(context,actor){const a=actor.activity;if(!a)return false;if(['pet','wave'].includes(a.kind))return this.drawGesture(a.kind,context,actor,a.started);const n=cycle(a.started,10);let kind='farm',offset=0;if(a.kind==='scythe'){kind='scythe';offset=({maid:0,knit:12,winter:24})[state.outfit||'maid'];}else if(a.kind==='pest')kind='pest';else if(['plant','water','hoe','scythe'].includes(a.kind)){kind='softFarm';offset=a.kind==='water'?12:0;}else if(['axe','pick'].includes(a.kind)){kind='gather';offset=a.kind==='pick'?12:0;}else offset=({fertilize:2,harvest:3})[a.kind]*12;return frame(context,actor,kind,offset+n,!!a.mirror);}

  };
}
