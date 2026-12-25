const WorldControls=(()=>{
  const key='fish-controls-v1';let mode='pointer';try{if(localStorage.getItem(key)==='keyboard')mode='keyboard';}catch{}
  function set(value){mode=value==='keyboard'?'keyboard':'pointer';try{localStorage.setItem(key,mode);}catch{}window.dispatchEvent(new Event('fish-controls-changed'));}
  function keyboard(event){return mode==='keyboard'&&event?.pointerType!=='touch';}
  function ahead(actor,distance=48){const [dx,dy]=({up:[0,-1],down:[0,1],left:[-1,0],right:[1,0]})[actor.dir]||[0,1];return{x:actor.x+dx*distance,y:actor.y+dy*distance};}
  function contains(actor,point,reach=84,radius=46){const front=ahead(actor,48);return Math.hypot(point.x-actor.x,point.y-actor.y)<=reach&&Math.hypot(point.x-front.x,point.y-front.y)<=radius;}
  return{set,keyboard,ahead,contains,get mode(){return mode;}};
})();
