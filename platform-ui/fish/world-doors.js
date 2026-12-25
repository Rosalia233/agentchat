const WorldDoors=(()=>{
  const image=new Image();image.src='buildings-atlas-v4.png';
  const sources=[[222,260,56,84],[671,258,60,90],[991,267,61,84],[224,666,56,96],[530,662,61,89],[1070,663,53,87]];
  const indices={clothes:0,furniture:1,snack:2,clinic:3,smith:4,carpenter:5},states=new Map(),locks=new Set();
  function building(shop){if(shop.residential){const[x,y,w,h]=shop.rect;return{key:shop.id,source:sources[0],x:x+w/2,y:y+h*.88,w:w*.16,h:h*.26,threshold:{x:shop.x,y:shop.y},inside:{x:x+w/2,y:y+h*.88-8}};}const index=indices[shop.id];if(index===undefined)return null;const source=sources[index],[x,y,w,h]=shop.rect,cw=1292/3,ch=1218/3;return{key:shop.id,source,x:x+(source[0]-index%3*cw+source[2]/2)/cw*w,y:y+(source[1]-Math.floor(index/3)*ch+source[3])/ch*h,w:source[2]/cw*w,h:source[3]/ch*h,threshold:{x:shop.x,y:shop.y},inside:{x:x+(source[0]-index%3*cw+source[2]/2)/cw*w,y:y+(source[1]-Math.floor(index/3)*ch+source[3])/ch*h-8}};}
  function interior(id='interior'){return{key:id,source:sources[0],x:960,y:1370,w:85,h:126,threshold:{x:960,y:1280},inside:{x:960,y:1360},exit:true};}
  function draw(ctx,d){if(!d||!image.naturalWidth)return;const t=states.get(d.key)||0;if(!t)return;ctx.save();ctx.fillStyle='#24251f';ctx.fillRect(Math.round(d.x-d.w/2),Math.round(d.y-d.h),Math.round(d.w),Math.round(d.h));const width=Math.max(4,d.w*Math.cos(t*Math.PI*.46));ctx.drawImage(image,...d.source,Math.round(d.x-d.w/2),Math.round(d.y-d.h),Math.round(width),Math.round(d.h));ctx.restore();}
  function drawInterior(ctx,d){if(!image.naturalWidth)return;ctx.fillStyle='#5c4835';ctx.fillRect(d.x-d.w/2-7,d.y-d.h-7,d.w+14,d.h+7);ctx.drawImage(image,...d.source,d.x-d.w/2,d.y-d.h,d.w,d.h);draw(ctx,d);}
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  function bind(view,gates,onError=()=>{}){
    view.onStep=motion=>{if(view.transitioning||view.crossing||view.actor.activity||!motion.manual)return;const gate=gates.find(g=>g.enabled?.()!==false&&Math.abs(view.actor.x-g.x)<(g.width||42)&&Math.abs(view.actor.y-g.y)<(g.depth||30)&&({up:motion.dy<0,down:motion.dy>0,left:motion.dx<0,right:motion.dx>0})[g.dir]);if(!gate)return;view.clearKeys();view.crossing=true;Promise.resolve().then(gate.enter).catch(onError).finally(()=>view.crossing=false);};
  }
  async function enter(view,d,change){
    if(!d)return;if(view.transitioning)throw Error('正在进出门，请稍等');view.transitioning=true;try{await view.travel(d.threshold.x,d.threshold.y);}catch(e){view.transitioning=false;throw e;}if(!view.active){view.transitioning=false;throw Error('场景已离开');}view.stop();view.clearKeys();const a=view.actor,from={x:a.x,y:a.y};let cancelled=false;
    locks.add(d.key);const previous=view.onMove;view.onMove=()=>{cancelled=true;previous?.();};a.activity={kind:'door',started:performance.now()};a.dir=d.exit?'down':'up';a.walk=1;
    try{for(let i=0;i<=8;i++){if(cancelled)throw Error('已取消进门');states.set(d.key,i/8);await wait(24);}for(let i=0;i<=12;i++){if(cancelled)throw Error('已取消进门');const t=i/12;a.x=from.x+(d.inside.x-from.x)*t;a.y=from.y+(d.inside.y-from.y)*t;a.opacity=1-Math.max(0,t-.5)*1.8;await wait(24);}await RoomTransition.run(async()=>{await change();const life=window.__whale?.life;if(life)await life.economyAction({tool:'time',action:d.exit?'leaveDoor':'enterDoor'});});}
    finally{a.opacity=1;a.walk=0;a.activity=null;view.onMove=previous;view.transitioning=false;states.delete(d.key);locks.delete(d.key);if(cancelled&&view.active){a.x=from.x;a.y=from.y;}}
  }
  return{building,interior,draw,drawInterior,enter,bind,pulse(d,t){if(!d||locks.has(d.key))return;if(t>=1)states.delete(d.key);else states.set(d.key,Math.sin(Math.max(0,t)*Math.PI));},get openness(){return states;}};
})();
