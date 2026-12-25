const WorldWork=(()=>{
  const pause=ms=>new Promise(r=>setTimeout(r,ms));
  async function warmSafe(animations,kind,timeout){let timer;try{await Promise.race([Promise.resolve().then(()=>animations?.warm(kind)),new Promise(resolve=>timer=setTimeout(resolve,timeout))]);}catch(e){console.warn('work-animation-fallback',e.message);}finally{clearTimeout(timer);}}
  async function run({view,life,kind,duration=1350,warm,commit,impact,target,warmTimeout=3000}){
    duration=Number.isFinite(duration)?Math.max(250,Math.min(10000,duration)):1350;
    await warmSafe(life.animations,warm,warmTimeout);const actor=view.actor,a={kind,started:performance.now(),duration,mirror:actor.dir==='right',phase:'prepare',target,resource:target?.resource,index:target?.index};actor.activity=a;const releasePose=setTimeout(()=>{if(actor.activity===a)actor.activity=null;},duration);
    try{await pause(duration*.42);a.phase='impact';const before=new Map(GameInventory.entries(life.state.garden).map(e=>[e.key,e.count]));const result=await commit();a.phase='recover';a.recoveryStarted=performance.now();try{impact?.();
      const drops=GameInventory.entries(life.state.garden).filter(e=>e.count>(before.get(e.key)||0)).map(e=>({...e,count:e.count-(before.get(e.key)||0)}));if(drops.length){view.feedback||=[];view.feedback.push(...drops.map((entry,i)=>({entry,x:actor.x+(i-(drops.length-1)/2)*23,y:actor.y-15,at:performance.now()})));}
      }catch(e){console.warn('work-feedback-fallback',e.message);}await pause(Math.max(0,duration-(performance.now()-a.started)));return result;
    }finally{clearTimeout(releasePose);if(actor.activity===a)actor.activity=null;}
  }
  function frame(a){if(!a.phase)return null;if(a.phase==='prepare')return Math.min(5,Math.floor((performance.now()-a.started)/(a.duration*.42)*6));if(a.phase==='impact')return 5;return Math.min(11,6+Math.floor((performance.now()-a.recoveryStarted)/(a.duration*.58)*6));}
  function draw(ctx,view){if(!view.feedback?.length)return;const now=performance.now();view.feedback=view.feedback.filter(p=>now-p.at<1000);for(const p of view.feedback){const t=(now-p.at)/1000;ctx.save();try{ctx.globalAlpha=1-t;ctx.drawImage(ItemRenderer.draw(p.entry),Math.round(p.x-10),Math.round(p.y-24-Math.sin(t*Math.PI*.7)*22),20,20);}finally{ctx.restore();}}}
  return{run,frame,draw};
})();
