function createRoomWardrobe({girl,life,ctx,say}) {
  const outfits=[{id:'maid',name:'鲸鱼女仆裙',file:'sprite-idle.png'},{id:'knit',name:'奶白针织套装',file:'sprite-outfit-knit.png'},{id:'winter',name:'鲸鱼冬装',file:'sprite-outfit-winter.png'}];
  const images=new Map();for(const o of outfits){const img=new Image();img.src=o.file;images.set(o.id,img);}
  const dialog=document.createElement('dialog');dialog.className='world-dialog';dialog.innerHTML='<h3>大肥鱼的衣橱</h3><p>今天穿哪一套去生活？</p><div class="outfit-options"></div><button type="button" class="close-dialog">关上衣橱</button>';
  document.body.append(dialog);dialog.querySelector('.close-dialog').onclick=()=>dialog.close();
  dialog.addEventListener('click',e=>{if(e.target===dialog)dialog.close();});
  for(const o of outfits){const b=document.createElement('button');b.type='button';b.className='outfit-card';const preview=document.createElement('canvas');preview.width=128;preview.height=150;const img=images.get(o.id);const render=()=>{const c=preview.getContext('2d');c.imageSmoothingEnabled=false;if(o.id==='maid')c.drawImage(img,0,0,img.width/4,img.height/4,8,0,112,150);else{const [x,y,w,h]=WARDROBE_FRAMES[o.id][0],scale=Math.min(116/w,145/h);c.drawImage(img,x,y,w,h,(128-w*scale)/2,147-h*scale,w*scale,h*scale);}};img.addEventListener('load',render);if(img.complete&&img.naturalWidth)render();b.append(preview,document.createTextNode(o.name));b.dataset.outfit=o.id;b.onclick=()=>{if(!img.complete||!img.naturalWidth){say('衣服还在整理，请稍等一下。');return;}life.bedRoutine?.cancel();girl.outfit='day';life.state.outfit=o.id;life.animations?.warm('walk').catch(()=>{});life.animations?.warm('daily').catch(()=>{});girl.target=null;girl.route=[];girl.walk=0;life.action('happy',2);life.record('在衣橱换上了'+o.name+'。');life.save();say('换好'+o.name+'啦！');dialog.close();};dialog.querySelector('.outfit-options').append(b);}
  function draw(context=ctx,actor=girl,pose=life.pose){
    if(life.animations?.drawWalk(context,actor))return true;if(!pose&&life.animations?.drawIdle(context,actor))return true;
    const id=life.state.outfit||'maid',img=images.get(id);if(id==='maid'||actor.outfit==='pajamas'||!img?.complete||!img.naturalWidth)return false;
    let row=({down:0,left:1,right:2,up:3})[actor.dir]||0,col=actor.walk>0?1+Math.floor(actor.frameIndex||0)%2:actor.idleFrame===3?3:0;
    if(pose&&!actor.walk){if(pose==='lift'){row=5;col=performance.now()-(actor.liftStarted||0)<1500||performance.now()<(actor.liftMovingUntil||0)?Math.floor(performance.now()/180)%2:2;}else if(pose==='drop'||pose==='pout'){row=5;col=3;}else if(pose.startsWith('sit')||pose.startsWith('sleep')){row=4;col=2;}else {row=4;col=pose==='read'?3:pose==='shy'?1:0;}}
    const rect=WARDROBE_FRAMES[id][row*4+col],scale=168/256,bob=actor.walk>0?Math.sin(performance.now()/100)*2:Math.sin(performance.now()/900)*.7;
    const [sx,sy,sw,sh]=rect;
    context.drawImage(img,sx,sy,sw,sh,Math.round(actor.x+(sx-col*256-128)*scale),Math.round(actor.y-sh*scale+bob),Math.round(sw*scale),Math.round(sh*scale));return true;
  }
  return {open(){dialog.showModal();},draw,outfits,images,dialog};
}
