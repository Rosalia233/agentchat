function createRoomScene({ctx,objects}) {
  const images={background:new Image(),furniture:new Image(),props:new Image()};
  images.background.src='room-background-v3.png';images.furniture.src='furniture-atlas-v3.png';images.props.src='room-props-v3.png';
  const originalStands=new Map(objects.map(o=>[o.id,[...o.stand]]));
  const originalRects=new Map(objects.map(o=>[o.id,[...o.rect]]));
  let enabled=localStorage.getItem('whale-room-layered')!=='0';
  // Source bounds measured from the alpha of the newly drawn atlas, never from room.png.
  const sources=V3_ASSET_FRAMES['furniture-atlas-v3.png'].frames;
  const definitions=[
    {id:'bed',source:0,box:[20,95,195,300],split:.43,solid:true},
    {id:'desk',source:1,box:[350,65,290,260],split:.64,solid:true},
    {id:'shelf',source:2,box:[615,30,75,310],split:.15,solid:true},
    {id:'wardrobe',source:3,box:[575,315,110,240],split:.12,solid:true},
    {id:'tea',source:4,box:[80,445,160,175],split:.57,solid:true},
    {id:'stool',source:5,box:[440,240,85,70],split:.35,solid:true},
    {id:'plant-l',source:6,box:[10,325,90,120],split:0,solid:true,decor:true},
    {id:'plant-r',source:7,box:[590,545,105,125],split:0,solid:true,decor:true},
    {id:'cushion-l',source:8,box:[20,540,90,90],split:.65},
    {id:'cushion-r',source:8,box:[210,540,90,90],split:.65},
    {id:'nightstand',atlas:'props',bounds:V3_ASSET_FRAMES['room-props-v3.png'].frames[0],box:[210,130,65,110],split:0,solid:true},
    {id:'drinks',atlas:'props',bounds:V3_ASSET_FRAMES['room-props-v3.png'].frames[1],box:[15,415,60,115],split:0,solid:true}
  ];
  function fitted(def){const source=def.bounds||sources[def.source],scale=Math.min(def.box[2]/source[2],def.box[3]/source[3]);const w=source[2]*scale,h=source[3]*scale;return {...def,source,rect:[Math.round(def.box[0]+(def.box[2]-w)/2),def.box[1],Math.round(w),Math.round(h)]};}
  const items=definitions.map(fitted).sort((a,b)=>(a.rect[1]+a.rect[3])-(b.rect[1]+b.rect[3]));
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
    context.clip();context.drawImage(images[item.atlas||'furniture'],...item.source,x,y,w,h);context.restore();
  }
  const state={
    hideBed:false,
    get ready(){return ready();},get failed(){return loadFailed;},get enabled(){return enabled;},
    get obstacles(){return items.filter(i=>i.solid).map(i=>i.rect);},
    get layers(){return ['background','furnitureBack','character','furnitureFront','foreground'];},
    get items(){return items;},
    setPropsSources(value){state.propSources=value;},propSources:V3_ASSET_FRAMES['room-props-v3.png'].frames,
    toggle(){enabled=!enabled;localStorage.setItem('whale-room-layered',enabled?'1':'0');updateRects();return enabled;},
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
