const WorldProps=(()=>{
  const torch=new Image();torch.src='torch-atlas-v8.png';torch.onload=()=>{if(typeof ItemRenderer!=='undefined')ItemRenderer.clear();window.fishInventoryHUD?.refresh(true);};
  const image=new Image();image.src='crafting-items-v6.png';
  const frames={torch:[200,133,144,432],woodFence:[71,150,347,208],stoneFence:[500,166,336,180],furnace:[942,62,329,351],fertilizer:[1413,127,246,270],basket:[104,529,273,290],milkPail:[541,541,250,272],coal:[981,589,244,191],berry:[1373,519,344,300]};
  image.onload=()=>{if(typeof ItemRenderer!=='undefined')ItemRenderer.clear();window.fishInventoryHUD?.refresh(true);};
  function draw(g,id,x,y,w=48,h=48){if(id==='torch'){if(!torch.naturalWidth)return;const index=Math.floor(performance.now()/140)%4,scale=Math.min(w/144,h/432),dw=Math.round(144*scale),dh=Math.round(432*scale);g.drawImage(torch,200+index*543,133,144,432,Math.round(x-dw/2),Math.round(y-dh),dw,dh);return;}const f=frames[id];if(!f||!image.naturalWidth)return;const scale=Math.min(w/f[2],h/f[3]),dw=Math.round(f[2]*scale),dh=Math.round(f[3]*scale);g.drawImage(image,...f,Math.round(x-dw/2),Math.round(y-dh),dw,dh);}
  const fireCanvas=document.createElement('canvas');fireCanvas.width=24;fireCanvas.height=26;const fg=fireCanvas.getContext('2d');
  function fire(g,x,y,w,h,time=performance.now()/1000){
    fg.clearRect(0,0,24,26);const frame=time*7;
    for(let col=0;col<22;col++){
      const envelope=Math.sin((col+1)/23*Math.PI),wave=Math.sin(frame+col*.6)*2+Math.sin(frame*1.7-col*.9)*1.5,height=Math.round(6+envelope*12+wave);
      for(let row=0;row<height;row++){
        const edge=row/height,n=Math.sin(col*1.6+row*.9-frame*1.2);
        fg.fillStyle=edge>.82?'#bf632f':edge>.56?'#e18b35':edge>.23?'#edb853':'#f1ce7b';
        if(edge>.4&&n>.6)fg.fillStyle='#f0c16a';fg.fillRect(col+1,25-row,1,1);
      }
    }
    g.save();g.imageSmoothingEnabled=false;g.drawImage(fireCanvas,Math.round(x-w/2),Math.round(y-h),Math.round(w),Math.round(h));g.restore();
  }
  function smoke(g,x,y,scale=1,time=performance.now()/1000){g.save();for(let i=0;i<6;i++){const p=(time*.22+i/6)%1,px=Math.round((x+Math.sin(time*.65+i*.7)*7*scale+p*13*scale)/2)*2,py=Math.round((y-p*54*scale)/2)*2,size=Math.max(2,Math.round((4+p*11)*scale/2)*2);g.globalAlpha=Math.sin(p*Math.PI)*.27;g.fillStyle=i%2?'#aaa79c':'#c4c0b2';g.fillRect(px-size/2,py,size,size);g.fillRect(px-size/2-2*scale,py+2*scale,size+4*scale,Math.max(2,size-4*scale));}g.restore();}
  return{draw,image,frames,fire,smoke};
})();
