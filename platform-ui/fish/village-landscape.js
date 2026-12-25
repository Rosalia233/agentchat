const VillageLandscape=(()=>{
  function roadDistance(x,y,points){let distance=Infinity;for(let i=1;i<points.length;i++){const[a,b]=points[i-1],[c,d]=points[i],dx=c-a,dy=d-b,t=Math.max(0,Math.min(1,((x-a)*dx+(y-b)*dy)/(dx*dx+dy*dy||1)));distance=Math.min(distance,Math.hypot(x-a-dx*t,y-b-dy*t));}return distance;}
  function make({width,height,seed,roads=[],buildings=[],lakes=[],forest=false}){
    const objects=[],centers=Array.from({length:18},(_,i)=>({x:70+FarmWorld.hash(seed,i,501)%(width-140),y:70+FarmWorld.hash(seed,i,502)%(height-140),r:140+FarmWorld.hash(seed,i,503)%210})),buckets=new Map();
    const count=Math.ceil(width*height/2100);
    for(let i=0;i<count;i++){
      const n=FarmWorld.hash(seed,i,301),x=70+FarmWorld.hash(seed,i,302)%(width-140),y=80+FarmWorld.hash(seed,i,303)%(height-160);
      const edge=Math.min(x,y,width-x,height-y),grove=Math.max(...centers.map(c=>Math.max(0,1-Math.hypot(x-c.x,y-c.y)/c.r))),density=forest?.16+grove*.82+(edge<160?.16:0):.10+grove*.57;
      if(n%1000>density*1000)continue;
      const type=(n>>>12)%100,kind=type<(forest?71:48)?((n>>>19)%3?'tree':'pine'):type<77?'rock':type<88?'grass':type<96?'flowers':'branch',tree=kind==='tree'||kind==='pine',solid=tree||kind==='rock';
      const margin=tree?33+(n>>>22)%37:20;
      if(roads.some(r=>roadDistance(x,y,r.points)<r.width/2+margin)||buildings.some(([a,b,w,h])=>x>a-50&&x<a+w+50&&y>b-40&&y<b+h+90)||lakes.some(l=>((x-l.x)/(l.w*.56))**2+((y-l.y)/(l.h*.58))**2<1))continue;
      const bx=Math.floor(x/96),by=Math.floor(y/96);let overlap=false;
      if(solid)for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)if((buckets.get((bx+dx)+','+(by+dy))||[]).some(o=>Math.hypot(x-o.x,y-o.y)<(tree?52:40))){overlap=true;break;}
      if(overlap)continue;
      const h=tree?105+(n>>>18)%95:kind==='rock'?28+(n>>>19)%25:kind==='flowers'?22+(n>>>21)%14:24+(n>>>20)%13;
      objects.push({x,y,kind,h,solid});if(solid){const key=bx+','+by;if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push({x,y});}
      if(tree)for(let j=0;j<(n>>>25)%3;j++){const a=FarmWorld.hash(seed,i,j+600),angle=a/4294967296*Math.PI*2,d=20+(a>>>12)%32;objects.push({x:x+Math.cos(angle)*d,y:y+8+Math.sin(angle)*d*.5,kind:a%4?'grass':'flowers',h:18+a%15,solid:false});}
    }
    for(let i=0;i<roads.length;i++){const road=roads[i];for(let j=1;j<road.points.length;j++){const[a,b]=road.points[j-1],[c,d]=road.points[j],dx=c-a,dy=d-b,len=Math.hypot(dx,dy);for(let step=35;step<len;step+=57){const n=FarmWorld.hash(seed+i,j,Math.floor(step));if(n%4)continue;const t=step/len,side=n%2?1:-1,offset=road.width*(.32+(n>>>4)%20/100),x=a+dx*t-dy/(len||1)*offset*side,y=b+dy*t+dx/(len||1)*offset*side;if(buildings.some(([a,b,w,h])=>x>a-25&&x<a+w+25&&y>b-25&&y<b+h+45)||lakes.some(l=>((x-l.x)/(l.w*.56))**2+((y-l.y)/(l.h*.58))**2<1))continue;objects.push({x,y,kind:n%3?'grass':'flowers',h:14+n%12,solid:false});}}}
    return objects;
  }
  function collider(objects,radius=23){const buckets=new Map(),cell=96;for(const o of objects.filter(o=>o.solid)){const key=Math.floor(o.x/cell)+','+Math.floor(o.y/cell);if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push(o);}return(x,y)=>{const a=Math.floor(x/cell),b=Math.floor(y/cell);for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)for(const o of buckets.get((a+dx)+','+(b+dy))||[])if(Math.hypot(x-o.x,y-o.y)<radius)return true;return false;};}
  return{roadDistance,make,collider};
})();
if(typeof module!=='undefined')module.exports=VillageLandscape;
