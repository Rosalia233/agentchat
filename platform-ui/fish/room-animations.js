function createRoomAnimations({state,girl,ctx}) {
  const outfits=['maid','knit','winter'],files={},images={},shared=new Map(),loading=new WeakMap(),cleanFrames=new WeakMap();
  for(const kind of ['idle','walk','daily','gesture','hold','farm','softFarm','gather','scythe','pest']){
    files[kind]={};images[kind]={};
    for(const outfit of outfits){
      const sheet=kind==='idle'?'directions':['farm','softFarm','gather','scythe','pest'].includes(kind)?'farm':'life';
      files[kind][outfit]='玩家新像素-v7/player-'+(sheet==='directions'?outfit+'-directions':sheet+'-'+outfit)+'-v7.png';
      const file=files[kind][outfit];if(!shared.has(file))shared.set(file,new Image());images[kind][outfit]=shared.get(file);
    }
  }
  function warm(kind,outfit=state.outfit||'maid'){
    if(!images[kind])return Promise.resolve(null);
    outfit=outfits.includes(outfit)?outfit:'maid';const img=images[kind][outfit];
    if(img.complete&&img.naturalWidth)return img.decode().then(()=>img);
    if(loading.has(img))return loading.get(img);
    const task=new Promise((resolve,reject)=>{const timer=setTimeout(()=>bad(),15000);const done=()=>{clearTimeout(timer);img.removeEventListener('load',ok);img.removeEventListener('error',bad);loading.delete(img);};const ok=()=>{done();img.decode().then(()=>resolve(img),reject);},bad=()=>{done();img.removeAttribute('src');reject(Error('像素动作加载失败，请重试'));};img.addEventListener('load',ok,{once:true});img.addEventListener('error',bad,{once:true});img.src=files[kind][outfit];});loading.set(img,task);return task;
  }
  function sprite(kind,outfit,index){const img=images[kind]?.[outfit],meta=PLAYER_V7_FRAMES[files[kind]?.[outfit]],rect=meta?.frames[index];if(!img?.naturalWidth||!rect)return null;let cache=cleanFrames.get(img);if(!cache){cache=new Map();cleanFrames.set(img,cache);}if(cache.has(index))return cache.get(index);const[sx,sy,w,h]=rect,c=document.createElement('canvas');c.width=w;c.height=h;const g=c.getContext('2d');g.drawImage(img,sx,sy,w,h,0,0,w,h);const data=g.getImageData(0,0,w,h),a=data.data,n=w*h,seen=new Uint8Array(n),queue=new Int32Array(n);let head=0,tail=0;
    const background=i=>a[i*4+3]<24||(a[i*4]<55&&a[i*4+2]>150&&a[i*4+2]>a[i*4+1]*1.6);const push=i=>{if(i>=0&&i<n&&!seen[i]&&background(i)){seen[i]=1;queue[tail++]=i;}};for(let x=0;x<w;x++){push(x);push((h-1)*w+x);}for(let y=0;y<h;y++){push(y*w);push(y*w+w-1);}while(head<tail){const i=queue[head++];a[i*4+3]=0;const x=i%w;if(x)push(i-1);if(x<w-1)push(i+1);push(i-w);push(i+w);}
    seen.fill(0);const groups=[];for(let i=0;i<n;i++){if(seen[i]||a[i*4+3]<24)continue;head=0;tail=0;queue[tail++]=i;seen[i]=1;const pixels=[],box=[w,h,0,0];while(head<tail){const q=queue[head++],x=q%w,y=Math.floor(q/w);pixels.push(q);box[0]=Math.min(box[0],x);box[1]=Math.min(box[1],y);box[2]=Math.max(box[2],x);box[3]=Math.max(box[3],y);for(const k of [x?q-1:-1,x<w-1?q+1:-1,q-w,q+w])if(k>=0&&k<n&&!seen[k]&&a[k*4+3]>=24){seen[k]=1;queue[tail++]=k;}}groups.push({pixels,box});}groups.sort((a,b)=>b.pixels.length-a.pixels.length);const main=groups[0];if(main)for(const part of groups.slice(1)){const near=part.box[2]>=main.box[0]-4&&part.box[0]<=main.box[2]+4&&part.box[3]>=main.box[1]-4&&part.box[1]<=main.box[3]+4;if(part.pixels.length<main.pixels.length*.08&&(!near||part.pixels.length<8))for(const i of part.pixels)a[i*4+3]=0;}g.putImageData(data,0,0);if(main?.pixels.length)cache.set(index,c);return c;
  }

  function frame(context,actor,kind,index,mirror=false){
    const outfit=outfits.includes(actor.outfitId)?actor.outfitId:outfits.includes(state.outfit)?state.outfit:'maid';
    const img=images[kind]?.[outfit],file=files[kind]?.[outfit],meta=typeof PLAYER_V7_FRAMES!=='undefined'?PLAYER_V7_FRAMES[file]:null;
    if(!img?.naturalWidth||!meta){if(img&&!img.getAttribute('src'))warm(kind,outfit).catch(()=>{});return false;}
    const rect=meta.frames[index];if(!rect)return false;
    const [sx,sy,sw,sh]=rect,cw=img.naturalWidth/meta.cols,cx=(index%meta.cols+.5)*cw;
    const heights=meta.frames.slice(0,meta.cols).map(r=>r[3]).sort((a,b)=>a-b),reference=heights[Math.floor(heights.length/2)];
    const scale=(actor.renderHeight||165)/reference;
    context.save();context.imageSmoothingEnabled=false;context.globalAlpha*=actor.opacity??1;context.translate(Math.round(actor.x),Math.round(actor.y));
    if(mirror)context.scale(-1,1);
    context.drawImage(sprite(kind,outfit,index),0,0,sw,sh,Math.round((sx-cx)*scale),-Math.round(sh*scale),Math.round(sw*scale),Math.round(sh*scale));context.restore();
    return true;
  }
  const direction=actor=>({down:0,left:1,up:2,right:3})[actor.dir]||0;
  const age=started=>Math.max(0,performance.now()-(started||0));
  const api={
    files,images,warm,frame,sprite,
    preloadAll(){return Promise.all(outfits.flatMap(o=>['idle','walk','farm'].map(k=>warm(k,o))));},
    drawWalk(context=ctx,actor=girl){if(!actor.walk||actor.outfit==='pajamas')return false;const n=actor.stride===undefined?Math.floor(performance.now()/110):Math.floor(actor.stride*.65);return frame(context,actor,'walk',direction(actor)*6+n%6);},
    drawIdle(context=ctx,actor=girl){if(actor.outfit==='pajamas')return false;return frame(context,actor,'idle',direction(actor));},
    drawGesture(pose,context=ctx,actor=girl,started=girl.poseStarted){if(pose==='pet'){const t=Math.min(1,age(started)/1600),press=Math.sin(t*Math.PI);context.save();context.translate(actor.x,actor.y);context.scale(1+press*.02,1-press*.018);const drawn=frame(context,{...actor,x:0,y:0},'gesture',28);context.restore();return drawn;}if(pose==='wave')return frame(context,actor,'gesture',46+Math.floor(age(started)/180)%2);return false;},
    drawHeld(context,actor,mirror){return frame(context,actor,'hold',direction(actor)*6+(actor.walk?Math.floor(performance.now()/110)%6:0),mirror);},
    drawDaily(pose,context=ctx,actor=girl,started=girl.poseStarted){const start=({tea:30,snack:33,rice:36})[pose];if(start===undefined)return false;const t=age(started);return t>=1500?api.drawIdle(context,actor):frame(context,actor,'daily',start+Math.min(2,Math.floor(t/500)));},
    drawPose(pose,context=ctx,actor=girl){
      if(!pose||actor.walk||actor.target)return false;
      if(api.drawGesture(pose,context,actor)||api.drawDaily(pose,context,actor))return true;
      if(pose==='water')return frame(context,actor,'farm',6+Math.floor(age(actor.poseStarted)/220)%6);
      let n=({happy:24,shy:25,surprised:26,pout:27,drop:45})[pose];
      if(pose==='lift'){const moving=performance.now()<(actor.liftMovingUntil||0)||age(actor.liftStarted)<1500;n=moving?42+Math.floor(performance.now()/180)%2:44;}
      if(pose==='read'||pose.startsWith('sit'))n=39+Math.floor(performance.now()/1000)%3;
      return n===undefined?api.drawIdle(context,actor):frame(context,actor,'gesture',n);
    },
    drawActivity(context,actor){const a=actor.activity;if(!a)return false;if(api.drawGesture(a.kind,context,actor,a.started)||api.drawDaily(a.kind,context,actor,a.started))return true;
      const row=({plant:0,water:1,hoe:2,axe:3,pick:4,scythe:5,fertilize:6,harvest:7,pest:8})[a.kind];if(row===undefined)return false;
      const n=(typeof WorldWork!=='undefined'?WorldWork.frame(a):null)??Math.min(11,Math.floor(age(a.started)/(a.duration||1350)*12));
      return frame(context,actor,'farm',row*6+Math.min(5,Math.floor(n/2)),!!a.mirror);
    }
  };return api;
}
