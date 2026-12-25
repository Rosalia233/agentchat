function createWorldEcology({width,height,seed,blocked,objects=[],roads=[]}){
  const atlas=new Image();atlas.src='woodland-wildlife-v6.png';const animals=[];let time=0;
  for(let i=0;i<12;i++){const n=WorldRules.hash(seed,i+1);for(let j=0;j<60;j++){const x=100+WorldRules.hash(n,j+1)%(width-200),y=150+WorldRules.hash(n,j+101)%(height-300);if(blocked(x,y))continue;animals.push({x,y,startX:x,startY:y,target:null,kind:i%3,next:i*.7,dir:1,id:i});break;}}
  const shrubs=objects.filter(o=>['grass','flowers'].includes(o.kind)&&WorldRules.hash(seed,Math.floor(o.x+o.y))%5===0);
  function update(dt,actor){time+=dt;for(const a of animals){const close=actor&&Math.hypot(a.x-actor.x,a.y-actor.y)<95;if(time>a.next&&!a.target){const n=WorldRules.hash(seed+a.id,Math.floor(time/2)),angle=close?Math.atan2(a.y-actor.y,a.x-actor.x):n/4294967296*Math.PI*2,d=close?150:35+n%70,point={x:a.x+Math.cos(angle)*d,y:a.y+Math.sin(angle)*d};if(point.x>60&&point.y>100&&point.x<width-60&&point.y<height-60&&!blocked(point.x,point.y))a.target=point;a.next=time+2+n%6;}
    if(a.target){const dx=a.target.x-a.x,dy=a.target.y-a.y,d=Math.hypot(dx,dy),step=(close?125:55)*dt,x=a.x+dx/(d||1)*Math.min(d,step),y=a.y+dy/(d||1)*Math.min(d,step);a.dir=dx<0?-1:1;if(!blocked(x,y)){a.x=x;a.y=y;}else a.target=null;if(d<step)a.target=null;}
  }}
  function layers(view){return[...shrubs.filter(o=>view.visible(o.x,o.y,50)).map(o=>({y:o.y,draw(){WorldProps.draw(view.ctx,'berry',o.x,o.y,35,36);}})),...animals.filter(a=>view.visible(a.x,a.y,40)).map(a=>({y:a.y,draw(){if(!atlas.naturalWidth)return;const frame=a.target?1+Math.floor(time*10)%3:0,cw=atlas.naturalWidth/4,ch=atlas.naturalHeight/3,h=46,w=h*cw/ch,hop=a.target&&a.kind<2?Math.sin(time*10*Math.PI)*2:0;view.ctx.save();view.ctx.translate(Math.round(a.x),Math.round(a.y-hop));view.ctx.scale(a.dir,1);view.ctx.drawImage(atlas,frame*cw,a.kind*ch,cw,ch,-w/2,-h,w,h);view.ctx.restore();}}))];}
  return{update,layers,animals,shrubs};
}
