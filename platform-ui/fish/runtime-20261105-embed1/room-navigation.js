function createRoomNavigator({ floor, blocked }) {
  const step=10;
  const clear=(a,b)=>{const count=Math.ceil(Math.hypot(a.x-b.x,a.y-b.y)/3);for(let i=0;i<=count;i++){const t=count?i/count:0;if(blocked(a.x+(b.x-a.x)*t,a.y+(b.y-a.y)*t))return false;}return true;};
  function find(x,y,tx,ty){
    const cells=[];
    for(let cy=floor.top;cy<=floor.bottom;cy+=step)for(let cx=floor.left;cx<=floor.right;cx+=step)if(!blocked(cx,cy))cells.push({x:cx,y:cy});
    const byKey=new Map(cells.map((c,i)=>[`${c.x},${c.y}`,i]));
    const origin={x,y},available=cells.map((c,i)=>({i,d:Math.hypot(c.x-x,c.y-y)})).sort((a,b)=>a.d-b.d);
    const start=available.find(v=>clear(origin,cells[v.i]))?.i;if(start==null)return [];
    const queue=[start],parent=new Map([[start,-1]]);let best=start,bestScore=Infinity;
    for(let head=0;head<queue.length;head++){
      const id=queue[head],c=cells[id],score=Math.hypot(c.x-tx,c.y-ty);if(score<bestScore){best=id;bestScore=score;}
      for(const [dx,dy]of [[step,0],[-step,0],[0,step],[0,-step]]){const next=byKey.get(`${c.x+dx},${c.y+dy}`);if(next==null||parent.has(next)||!clear(c,cells[next]))continue;parent.set(next,id);queue.push(next);}
    }
    const points=[];for(let id=best;id!==-1;id=parent.get(id))points.push({...cells[id]});points.reverse();
    const goal={x:tx,y:ty};if(!blocked(tx,ty)&&Math.hypot(points.at(-1).x-tx,points.at(-1).y-ty)<=step*1.5&&clear(points.at(-1),goal))points.push(goal);
    return points;
  }
  return {find,clear};
}
