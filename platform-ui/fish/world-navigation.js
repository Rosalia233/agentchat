function createWorldNavigation({width,height,blocked,step=24}){
  const clear=(a,b)=>{const n=Math.ceil(Math.hypot(a.x-b.x,a.y-b.y)/2);for(let i=0;i<=n;i++){const t=n?i/n:0;if(blocked(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t))return false;}return true;};
  function find(x,y,tx,ty){
    const startPoint={x,y},goal={x:Math.max(16,Math.min(width-16,tx)),y:Math.max(16,Math.min(height-16,ty))};if(!blocked(goal.x,goal.y)&&clear(startPoint,goal))return [goal];
    const cols=Math.ceil(width/step),rows=Math.ceil(height/step),cells=new Map();
    function cell(cx,cy){if(cx<0||cy<0||cx>=cols||cy>=rows)return null;const id=cy*cols+cx;if(cells.has(id))return cells.get(id);const p={x:cx*step+step/2,y:cy*step+step/2,cx,cy,id},value=blocked(p.x,p.y)?null:p;cells.set(id,value);return value;}
    let start=-1;const sx=Math.floor(x/step),sy=Math.floor(y/step);
    for(let radius=0;radius<=6&&start<0;radius++){const candidates=[];for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++){if(Math.max(Math.abs(dx),Math.abs(dy))!==radius)continue;const p=cell(sx+dx,sy+dy);if(p)candidates.push(p);}candidates.sort((a,b)=>Math.hypot(a.x-x,a.y-y)-Math.hypot(b.x-x,b.y-y));const candidate=candidates.find(p=>clear(startPoint,p));if(candidate)start=candidate.id;}if(start<0)return [];
    const heap=[],g=new Map([[start,0]]),parents=new Map([[start,-1]]),closed=new Set();let best=start,bestD=Infinity;
    function push(id,f){heap.push({id,f});let i=heap.length-1;while(i){const p=(i-1)>>1;if(heap[p].f<=f)break;[heap[i],heap[p]]=[heap[p],heap[i]];i=p;}}
    function pop(){const first=heap[0],last=heap.pop();if(heap.length){heap[0]=last;let i=0;for(;;){let j=i*2+1;if(j>=heap.length)break;if(j+1<heap.length&&heap[j+1].f<heap[j].f)j++;if(heap[i].f<=heap[j].f)break;[heap[i],heap[j]]=[heap[j],heap[i]];i=j;}}return first.id;}
    push(start,0);while(heap.length){const id=pop();if(closed.has(id))continue;closed.add(id);const p=cells.get(id),dist=Math.hypot(p.x-goal.x,p.y-goal.y);if(dist<bestD){bestD=dist;best=id;}if(dist<step&&clear(p,goal)){best=id;break;}
      for(const [dx,dy]of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]){const q=cell(p.cx+dx,p.cy+dy);if(!q||closed.has(q.id)||!clear(p,q))continue;const next=q.id,score=g.get(id)+Math.hypot(dx,dy);if(score>=(g.get(next)??Infinity))continue;g.set(next,score);parents.set(next,id);push(next,score+Math.hypot(q.x-goal.x,q.y-goal.y)/step);}
    }
    const points=[];for(let id=best;id!==-1;id=parents.get(id))points.push({x:cells.get(id).x,y:cells.get(id).y});points.reverse();if(bestD<step*1.5&&!blocked(goal.x,goal.y)&&clear(points.at(-1),goal))points.push(goal);
    const result=[];let anchor=startPoint;for(let i=0;i<points.length;){let far=i;while(far+1<points.length&&clear(anchor,points[far+1]))far++;result.push(points[far]);anchor=points[far];i=far+1;}return result;
  }
  function escapePoint(x,y,maxRadius=96){if(!blocked(x,y))return{x,y};for(let radius=8;radius<=maxRadius;radius+=8){const options=[];for(let i=0;i<24;i++){const angle=i*Math.PI/12,p={x:x+Math.cos(angle)*radius,y:y+Math.sin(angle)*radius};if(blocked(p.x,p.y))continue;let free=false,valid=true;for(let d=2;d<=radius;d+=2){const b=blocked(x+(p.x-x)*d/radius,y+(p.y-y)*d/radius);if(free&&b){valid=false;break;}if(!b)free=true;}if(valid)options.push(p);}if(options.length)return options[0];}return null;}
  return {find,clear,blocked,width,height,step,escapePoint};
}
if(typeof module!=='undefined')module.exports=createWorldNavigation;
