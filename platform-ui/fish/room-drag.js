function createRoomDrag({canvas,girl,life,point,hitGirl,onTap,navigator,pet,land,say}) {
  const holdMs=450,slop=12;
  let press=null,timer=null,dragging=false;
  function clearTimer(){if(timer!==null){clearTimeout(timer);timer=null;}}
  function clamp(value,min,max){return Math.max(min,Math.min(max,value));}
  function move(event){
    if(!press||event.pointerId!==press.id)return;
    const p=point(event);press.last=p;
    if(!dragging){
      if(Math.hypot(event.clientX-press.clientX,event.clientY-press.clientY)>slop){press.moved=true;clearTimer();}
      return;
    }
    girl.x=clamp(p.x+press.offsetX,65,631);
    girl.y=clamp(p.y+press.offsetY,165,690);
    girl.liftMovingUntil=performance.now()+350;
    canvas.style.cursor='grabbing';event.preventDefault();
  }
  function lift(){
    if(!press||!press.character||press.moved)return;
    dragging=true;girl.lifted=true;girl.liftStarted=performance.now();
    girl.x=press.visual.x;girl.y=press.visual.y;
    life.action('lift',3600);canvas.style.cursor='grabbing';
    say('呜哇……轻一点呀！');
    try{window.navigator.vibrate?.(20);}catch{/* 平台可能不支持震动 */}
  }
  function down(event){
    if(press||event.button>0||event.isPrimary===false)return;
    const p=point(event),character=hitGirl(p.x,p.y),visual={...life.anchor};
    press={id:event.pointerId,character,start:p,last:p,at:performance.now(),clientX:event.clientX,clientY:event.clientY,moved:false,ground:{x:girl.x,y:girl.y},visual,offsetX:visual.x-p.x,offsetY:visual.y-p.y};
    if(character){
      girl.held=true;girl.target=null;girl.route=[];girl.pending=null;girl.autoPlan=null;girl.walk=0;girl.idleTime=0;
      timer=setTimeout(lift,holdMs);
    }
    try{canvas.setPointerCapture(event.pointerId);}catch{/* 合成事件没有活动的系统指针 */}
    event.preventDefault();
  }
  function finish(event,cancel=false){
    if(!press||event.pointerId!==press.id)return;
    clearTimer();const previous=press,wasDragging=dragging;
    press=null;dragging=false;girl.held=false;girl.lifted=false;girl.idleTime=0;canvas.style.cursor='grab';
    try{if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);}catch{/* 指针已释放 */}
    if(wasDragging){
      const desired=cancel?previous.ground:{x:girl.x,y:girl.y};
      const path=navigator.find(previous.ground.x,previous.ground.y,desired.x,desired.y);
      const target=path.at(-1)||previous.ground;girl.x=target.x;girl.y=target.y;girl.target=null;girl.route=[];
      life.action('drop',3);if(!cancel)life.carried();land(girl.x,girl.y);
      const line=cancel?'好啦，回到原来的地方。':performance.now()-previous.at>4000?'终于放我下来啦……再摸摸头就原谅你。':'脚踩到地板啦。下次轻轻抱我就好。';
      say(line);return;
    }
    if(cancel||previous.moved)return;
    if(previous.character)pet();else onTap(previous.last.x,previous.last.y,event);
  }
  canvas.addEventListener('fish-pinch-start',()=>{if(press)finish({pointerId:press.id},true);});
  canvas.addEventListener('pointerdown',down);
  canvas.addEventListener('pointermove',move);
  canvas.addEventListener('pointerup',event=>finish(event));
  canvas.addEventListener('pointercancel',event=>finish(event,true));
  canvas.addEventListener('lostpointercapture',event=>finish(event,true));
  canvas.addEventListener('contextmenu',event=>event.preventDefault());
  window.addEventListener('blur',()=>{if(press)finish({pointerId:press.id},true);});
  return {
    get active(){return !!press;},get dragging(){return dragging;},
    drawIndicator(context){
      if(!press?.character||dragging||press.moved)return;
      const progress=Math.min(1,(performance.now()-press.at)/holdMs);
      context.save();context.strokeStyle='#d8e8ff';context.lineWidth=3;
      context.beginPath();context.arc(press.last.x,press.last.y,14,-Math.PI/2,-Math.PI/2+Math.PI*2*progress);context.stroke();context.restore();
    }
  };
}
