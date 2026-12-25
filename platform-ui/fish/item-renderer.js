// Inventory sprites reuse the approved in-world artwork, including the original axe and pick.
const ItemRenderer=(()=>{
  const images={},cache=new Map();
  for(const file of ['tree-seed-pixel-253.png','seed-packets-pixel-253.png','shipping-bin-252.png','food-atlas-v71.png','tools-extension-v5.png','resources-atlas-v3.png','resources-atlas-v4b.png','garden-crops.png','terrain-atlas-v3.png','shop-props-v3.png','room-props-v3.png']){const image=new Image();image.onload=()=>{cache.clear();window.fishInventoryHUD?.refresh(true);window.dispatchEvent(new Event('fish-item-art-ready'));};image.src=file;images[file]=image;}
  function source(g,file,rect,box=[4,4,40,40]){const img=images[file];if(img?.naturalWidth){const[x,y,w,h]=box,scale=Math.min(w/rect[2],h/rect[3]);g.drawImage(img,...rect,x+(w-rect[2]*scale)/2,y+(h-rect[3]*scale)/2,rect[2]*scale,rect[3]*scale);}}
  function frame(g,file,index,box){const data=V3_ASSET_FRAMES[file];source(g,file,data.frames[index],box);}
  const extensionFrames=[[101, 71, 482, 513], [724, 83, 486, 494], [79, 725, 497, 427], [769, 692, 391, 463]];
  function tool(g,id){
    if(['hoe','scythe','water','pest'].includes(id)){source(g,'tools-extension-v5.png',extensionFrames[({hoe:0,scythe:1,water:2,pest:3})[id]]);return;}
    if(id==='axe'||id==='pick'){frame(g,'resources-atlas-v3.png',id==='axe'?6:7);return;}
    g.fillStyle='#e0ba8e';g.fillRect(15,19,20,20);for(let i=0;i<4;i++)g.fillRect(15+i*5,10+i%2,4,13);g.fillStyle='#a37953';g.fillRect(15,36,20,3);
  }
  function draw(entry){const key=entry.type+':'+entry.id+':'+(entry.tier||0);if(cache.has(key))return cache.get(key);const c=document.createElement('canvas');c.width=c.height=48;const g=c.getContext('2d');g.imageSmoothingEnabled=false;
    const quality=ItemQuality.parse(entry.id);if(quality.rank){g.drawImage(draw({...entry,id:quality.base}),0,0);ItemQuality.star(g,quality.rank,1,29,2);}
    else if(entry.type==='seeds'&&['carrot','tomato','potato','turnip','cabbage','corn','strawberry','pumpkin','eggplant','wheat','blueberry','bean'].includes(entry.id)){
      const i=['carrot','tomato','potato','turnip','cabbage','corn','strawberry','pumpkin','eggplant','wheat','blueberry','bean'].indexOf(entry.id),img=images['seed-packets-pixel-253.png'];
      const sprite=CropFrames.frame(img,i%4,Math.floor(i/4),4,3,false,64);if(sprite){const b=sprite.spriteBounds;if(b){const scale=Math.min(40/b.w,42/b.h);g.drawImage(sprite,b.x,b.y,b.w,b.h,24-b.w*scale/2,24-b.h*scale/2,b.w*scale,b.h*scale);}else g.drawImage(sprite,3,3,42,42);}
    }
    else if(entry.id==='chest'){const img=images['shipping-bin-252.png'];if(img?.naturalWidth){const sprite=CropFrames.frame(img,0,0,2,1,true);if(sprite)g.drawImage(sprite,2,2,44,44);}}
    else if(WorldProps.frames[entry.id])WorldProps.draw(g,entry.id,24,45,42,42);
    else if(entry.type==='tool'||entry.id==='hand')tool(g,entry.id);
    else if(entry.type==='materials'&&['copper','iron','gold','diamond','coal'].includes(entry.id)){
      // Large connected raw-ore facets remain readable in the hotbar.
      const cluster=[
        '....................',
        '.......1111.........',
        '......1455411.......',
        '.....145544321......',
        '....1454433321......',
        '...114443333211.....',
        '..14544333212441....',
        '.1454433322145541...',
        '.14544333221454321..',
        '.14443332214443321..',
        '.14333322145433321..',
        '.12333221454433221..',
        '..123214454433221...',
        '...1124544333221....',
        '....12444333221.....',
        '.....123333221......',
        '......1222221.......',
        '.......11111........',
        '....................',
        '....................'];
      const gem=[
        '....................',
        '......111111........',
        '....1145555411......',
        '...145555444321.....',
        '..1455444433321.....',
        '..1544444333321.....',
        '.154444433333221....',
        '.144444333332221....',
        '.144443333322221....',
        '.144433333222221....',
        '..1433333222221.....',
        '..123333222221......',
        '...1233222221.......',
        '....12222221........',
        '.....122221.........',
        '......1221..........',
        '.......11...........',
        '....................',
        '....................',
        '....................'];
      const palette=({copper:['','#65472f','#8f5633','#be793f','#dfa166','#f4c68b'],iron:['','#605148','#92816d','#b8a58a','#d8c6a7','#eee0c4'],gold:['','#70542d','#ad7f30','#d5a441','#eed06b','#fae9ab'],diamond:['','#315b68','#447e8e','#65a7b5','#91d0d0','#d4efdf'],coal:['','#242a2d','#363d40','#4c5556','#6d7876','#99a49a']})[entry.id];
      const rows=entry.id==='diamond'?gem:cluster;g.save();g.translate(4,5);for(let y=0;y<rows.length;y++)for(let x=0;x<rows[y].length;x++){const digit=rows[y][x];if(digit!=='.'){g.fillStyle=palette[Number(digit)];g.fillRect(x*2,y*2,2,2);}}if(entry.id==='copper'){g.fillStyle='#61866a';for(const[x,y,w,h]of [[5,8,2,1],[6,9,2,2],[11,4,1,2],[13,12,2,1]])g.fillRect(x*2,y*2,w*2,h*2);}g.restore();
    }
    else if(entry.type==='bars'){
      const palette=({copper:['#664331','#a76640','#cb8d5a','#edbb80'],iron:['#454d54','#7a8991','#aab8be','#d7e0da'],gold:['#79572a','#b88c3c','#e0ba5f','#f5dfa0'],diamond:['#365e69','#609baf','#91c8cc','#d5efde']})[entry.id]||['#454d54','#7a8991','#aab8be','#d7e0da'];
      g.save();g.scale(2,2);const shape=(color,points)=>{g.fillStyle=color;g.beginPath();points.forEach(([x,y],i)=>i?g.lineTo(x,y):g.moveTo(x,y));g.closePath();g.fill();};
      shape(palette[0],[[3,12],[6,6],[19,6],[22,12],[22,17],[3,17]]);shape(palette[1],[[4,12],[21,12],[21,16],[4,16]]);shape(palette[2],[[4,11],[7,7],[18,7],[20,11]]);g.fillStyle=palette[3];g.fillRect(7,7,10,1);g.fillRect(5,12,14,1);g.fillStyle=palette[0];g.fillRect(19,13,2,3);g.restore();
    }
    else if(entry.id==='woodTree'){const sprite=CropFrames.frame(images['tree-seed-pixel-253.png'],0,0,1,1,false,64);if(sprite){const b=sprite.spriteBounds;if(b){const scale=Math.min(40/b.w,40/b.h);g.drawImage(sprite,b.x,b.y,b.w,b.h,24-b.w*scale/2,24-b.h*scale/2,b.w*scale,b.h*scale);}}}
    else if(entry.id==='egg'){
      const colors=['#8d7960','#b7a17e','#d6c39c','#ead9b5'];for(let y=0;y<20;y++)for(let x=0;x<15;x++){const width=4.2+y*.19;if(((x-7)/width)**2+((y-10)/9.4)**2>1)continue;g.fillStyle=colors[x<4||y>17?1:x+y<18?3:2];g.fillRect(9+x*2,3+y*2,2,2);}
    }else if(entry.id==='milk'){
      g.save();g.scale(2,2);for(let y=2;y<22;y++){const left=y<6?9:y<8?7:6,right=y<6?15:y<8?17:18;for(let x=left;x<right;x++){g.fillStyle=y<4?'#627a88':x===left||x===right-1?'#8e9a96':x<left+3?'#f3e5c6':y>8?'#d8ceb2':'#b3c4c3';g.fillRect(x,y,1,1);}}g.fillStyle='#6e8490';g.fillRect(7,13,10,5);g.fillStyle='#e5d7b5';g.fillRect(10,14,4,2);g.restore();
    }else if(entry.id==='fiber'){
      g.save();g.translate(24,25);g.strokeStyle='#586440';g.lineWidth=5;for(let i=0;i<4;i++){g.beginPath();g.ellipse(0,i*3,15-i*2,8-i,0,0,Math.PI*2);g.stroke();}g.strokeStyle='#a4aa72';g.lineWidth=2;for(let i=0;i<4;i++){g.beginPath();g.ellipse(-1,i*3-1,15-i*2,8-i,0,Math.PI,Math.PI*2);g.stroke();}g.restore();
    }
    else if(['wood','stone'].includes(entry.id))frame(g,'resources-atlas-v3.png',({wood:5,stone:2,fiber:4})[entry.id]);
    else if(['hay','freshGrass'].includes(entry.id))source(g,'resources-atlas-v4b.png',[entry.id==='hay'?888:0,444,444,443]);
    else if(entry.type==='livestock')frame(g,'terrain-atlas-v3.png',entry.id==='chicken'?9:13);
    else if(entry.type==='food'){const item=StreetEconomy.catalog[entry.id];if(item?.foodFrame!==undefined)source(g,'food-atlas-v71.png',FOOD_FRAMES[item.foodFrame]);else if(item?.source!==undefined)frame(g,'shop-props-v3.png',item.source);else frame(g,'shop-props-v3.png',6);}
    else if(entry.type==='owned'){const item=StreetEconomy.catalog[entry.id];if(item?.source!==undefined)frame(g,'shop-props-v3.png',item.source);}
    else{
      const crop=GardenModel.crops[entry.id];if(crop){const file=crop.atlas||'garden-crops.png',img=images[file]||images['garden-crops.png'],row=crop.atlas?crop.row:crop.row??0;
        if(!images[file]&&crop.atlas){const image=new Image();image.onload=()=>{cache.clear();window.fishInventoryHUD?.refresh(true);window.dispatchEvent(new Event('fish-item-art-ready'));};image.src=file;images[file]=image;}
        if(img?.naturalWidth){const cols=4,rows=crop.atlasRows||(crop.atlas?12:4),frame=CropFrames.frame(img,entry.type==='seeds'?0:3,row,cols,rows,false);if(frame)g.drawImage(frame,...(entry.type==='seeds'?[3,3,42,42]:[3,3,42,42]));}
      }
    }
    if(entry.type==='tool'&&entry.tier){const tint=({1:[173,114,70],2:[153,171,177],3:[194,163,66],4:[116,180,183]})[entry.tier],pixels=g.getImageData(0,0,48,48);for(let i=0;i<pixels.data.length;i+=4){const d=pixels.data,r=d[i],green=d[i+1],b=d[i+2];if(d[i+3]>100&&Math.max(r,green,b)-Math.min(r,green,b)<32&&r>65){const light=(r+green+b)/3/170;d[i]=Math.min(255,tint[0]*light);d[i+1]=Math.min(255,tint[1]*light);d[i+2]=Math.min(255,tint[2]*light);}}g.putImageData(pixels,0,0);}
    cache.set(key,c);return c;
  }
  return{draw,clear(){cache.clear();}};
})();
