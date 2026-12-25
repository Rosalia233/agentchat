function createRoomScene({ctx,objects}) {
  const images={background:new Image(),furniture:new Image(),props:new Image(),bedding:new Image()};
  images.background.src='room-background-v3.png';images.furniture.src='furniture-atlas-v3.png';images.props.src='room-props-v3.png';images.bedding.src='bedding-atlas-v3.png';
  const originalStands=new Map(objects.map(o=>[o.id,[...o.stand]]));
  const originalRects=new Map(objects.map(o=>[o.id,[...o.rect]]));
  let enabled=true;localStorage.setItem('whale-room-layered','1');
  // Source bounds measured from the alpha of the newly drawn atlas, never from room.png.
  const sources=V3_ASSET_FRAMES['furniture-atlas-v3.png'].frames;
  const definitions=RoomLayout.definitions;
  const fitted=RoomLayout.fitted;
  const items=definitions.map(fitted).sort((a,b)=>(a.rect[1]+a.rect[3])-(b.rect[1]+b.rect[3]));
  const solidRects=items.filter(i=>i.solid).map(i=>i.rect);
  let loadFailed=false;
  const ready=()=>!loadFailed&&Object.values(images).every(i=>i.complete&&i.naturalWidth);
  function updateRects(){
    for(const obj of objects){const item=items.find(n=>n.id===obj.id);obj.rect=enabled&&ready()&&item?[...item.rect]:[...originalRects.get(obj.id)];if(obj.id==='bed')obj.stand=[obj.rect[0]+obj.rect[2]+35,obj.rect[1]+obj.rect[3]*.63];else obj.stand=[...originalStands.get(obj.id)];}
  }
  for(const image of Object.values(images)){image.onload=updateRects;image.onerror=()=>{loadFailed=true;};}
  function drawItem(context,item,part){
    const [x,y,w,h]=item.rect,split=Math.round(y+h*item.split);
    context.save();context.beginPath();
    if(part==='back')context.rect(x,y,w,Math.max(0,split-y));
    else context.rect(x,split,w,Math.max(0,y+h-split));
    context.clip();if(item.id==='bed'){state.drawBedBase(context,{x,y,w,h});state.drawBedQuilt(context,{x,y,w,h},0);}else context.drawImage(images[item.atlas||'furniture'],...item.source,x,y,w,h);context.restore();
  }
  const state={
    hideBed:false,
    drawBedBase(context,b){context.drawImage(images.bedding,...V3_ASSET_FRAMES['bedding-atlas-v3.png'].frames[0],b.x,b.y,b.w,b.h);},
    drawBedQuilt(context,b,open=0){
      const [,quilt,fold]=V3_ASSET_FRAMES['bedding-atlas-v3.png'].frames,x=b.x+b.w*.02,w=b.w*.96;
      context.save();context.globalAlpha*=1-open;context.drawImage(images.bedding,...quilt,x,b.y+b.h*(.34+.12*open),w,b.h*.48);context.restore();
      if(open){context.save();context.globalAlpha*=open;context.drawImage(images.bedding,...fold,x,b.y+b.h*.58,w,b.h*.24);context.restore();}
      context.save();context.beginPath();context.rect(b.x,b.y+b.h*.80,b.w,b.h*.20);context.clip();state.drawBedBase(context,b);context.restore();
    },
    get ready(){return ready();},get failed(){return loadFailed;},get enabled(){return enabled;},
    get obstacles(){return solidRects;},
    get layers(){return ['background','furnitureBack','character','furnitureFront','foreground'];},
    get items(){return items;},
    setPropsSources(value){state.propSources=value;},propSources:V3_ASSET_FRAMES['room-props-v3.png'].frames,
    toggle(){enabled=true;updateRects();return true;},
    drawProp(context,index,box){const source=state.propSources[index];if(!source)return;const scale=Math.min(box[2]/source[2],box[3]/source[3]);const w=source[2]*scale,h=source[3]*scale;context.drawImage(images.props,...source,box[0]+(box[2]-w)/2,box[1],w,h);},
    drawBackground(context=ctx){context.drawImage(images.background,0,0,696,708);state.drawProp(context,2,[18,490,290,155]);},
    drawBack(context=ctx){for(const item of items)if(!(state.hideBed&&item.id==='bed'))drawItem(context,item,'back');},
    drawBeforeCharacter(actor,context=ctx){for(const item of items){if(state.hideBed&&item.id==='bed')continue;const force=actor.furniture===item.id||(actor.furniture==='desk'&&item.id==='stool');if(!force&&actor.y>item.rect[1]+item.rect[3])drawItem(context,item,'front');}},
    drawAfterCharacter(actor,context=ctx){for(const item of items){if(state.hideBed&&item.id==='bed')continue;const force=actor.furniture===item.id||(actor.furniture==='desk'&&item.id==='stool');if(force||actor.y<=item.rect[1]+item.rect[3])drawItem(context,item,'front');}},
    drawWithCharacters(context,characters){const layers=items.map(item=>({y:item.rect[1]+item.rect[3],draw(){drawItem(context,item,'back');drawItem(context,item,'front');}}));layers.push(...characters);layers.sort((a,b)=>a.y-b.y).forEach(l=>l.draw());},
    exportLayers(){
      const hidden=state.hideBed;state.hideBed=false;
      const result={};for(const name of ['background','furnitureBack','furnitureFront','foreground']){
        const canvas=document.createElement('canvas');canvas.width=696;canvas.height=708;const context=canvas.getContext('2d');context.imageSmoothingEnabled=false;
        if(name==='background')state.drawBackground(context);
        else if(name==='furnitureBack')state.drawBack(context);
        else for(const item of items.filter(i=>name==='foreground'?i.decor:!i.decor))drawItem(context,item,'front');
        result[name]=canvas.toDataURL('image/png');
      }state.hideBed=hidden;return result;
    }
  };
  updateRects();return state;
}
