// Cut a single atlas cell, discard neighbouring sprite fragments, then render at
// the game's logical pixel resolution. Original generated files stay untouched.
const CropFrames=(()=>{
  const cache=new WeakMap();
  function frame(image,col,row,columns=4,rows=4,tree=false,resolution=0){
    if(!image?.naturalWidth)return null;let frames=cache.get(image);if(!frames){frames=new Map();cache.set(image,frames);}const key=[col,row,columns,rows,tree,resolution].join(':');if(frames.has(key))return frames.get(key);
    const w=Math.floor(image.naturalWidth/columns),h=Math.floor(image.naturalHeight/rows),c=document.createElement('canvas');c.width=w;c.height=h;const g=c.getContext('2d',{willReadFrequently:true});g.drawImage(image,col*w,row*h,w,h,0,0,w,h);const pixels=g.getImageData(0,0,w,h),d=pixels.data,labels=new Int32Array(w*h),queue=new Int32Array(w*h),parts=[];let next=0;
    for(let p=0;p<labels.length;p++){
      if(labels[p]||d[p*4+3]<200)continue;const id=++next;let read=0,count=1;queue[0]=p;labels[p]=id;let x1=w,y1=h,x2=0,y2=0;
      while(read<count){const a=queue[read++],x=a%w,y=Math.floor(a/w);x1=Math.min(x1,x);x2=Math.max(x2,x);y1=Math.min(y1,y);y2=Math.max(y2,y);for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const xx=x+dx,yy=y+dy;if(xx<0||xx>=w||yy<0||yy>=h)continue;const b=yy*w+xx;if(!labels[b]&&d[b*4+3]>=200){labels[b]=id;queue[count++]=b;}}}
      parts.push({id,count,x1,y1,x2,y2});
    }
    parts.sort((a,b)=>b.count-a.count);const main=parts[0],keep=new Set();if(main){keep.add(main.id);const padding=Math.max(2,Math.round(Math.min(w,h)*.025));for(const p of parts.slice(1))if(p.count>=3&&p.x1>=main.x1-padding&&p.x2<=main.x2+padding&&p.y1>=main.y1-padding&&p.y2<=main.y2+padding)keep.add(p.id);}
    for(let p=0;p<labels.length;p++)if(!keep.has(labels[p]))d[p*4+3]=0;else d[p*4+3]=255;g.putImageData(pixels,0,0);
    const out=document.createElement('canvas');out.width=out.height=resolution||(tree?64:32);const og=out.getContext('2d');og.imageSmoothingEnabled=false;og.drawImage(c,0,0,w,h,0,0,out.width,out.height);if(main)out.spriteBounds={x:Math.floor(main.x1/w*out.width),y:Math.floor(main.y1/h*out.height),w:Math.ceil((main.x2-main.x1+1)/w*out.width),h:Math.ceil((main.y2-main.y1+1)/h*out.height)};frames.set(key,out);return out;
  }
  return{frame};
})();
