const TownLayout=(()=>{
  const width=4096,height=3072,plaza={x:2050,y:1480,w:660,h:440};
  const shopDefs=[['smith','鲸湾铁匠铺',[2720,500,460,410]],['quarry','西北采石场',[140,140,300,220]],['clothes','鲸湾服装店',[850,550,430,350]],['furniture','木作家具店',[1750,300,460,310]],['snack','鲸湾小卖部',[900,1900,480,370]],['clinic','小镇医院',[2780,1900,440,330]],['park','东侧公园入口',[3750,1250,310,310]]];
  const housePositions=[[380,660],[580,1120],[180,2420],[900,2520],[1420,2390],[1980,2500],[2520,2570],[3270,2490],[3630,2150],[3460,940],[3480,380],[2560,60],[1260,40]];
  const shops=shopDefs.map(([id,name,rect])=>({id,name,rect,x:rect[0]+rect[2]/2,y:rect[1]+rect[3]+28}));
  for(const shop of shops){const d=WorldDoors.building(shop);if(d)shop.x=Math.round(d.x);}
  RESIDENT_ROSTER.homes.filter(h=>!h.merchant).forEach((h,i)=>{const [x,y]=housePositions[i];shops.push({id:h.id,name:h.name,residential:true,houseStyle:i%3,rect:[x,y,300,265],x:x+150,y:y+293});});
  const curve=(a,b,c,d)=>Array.from({length:25},(_,i)=>{const t=i/24,u=1-t;return[u*u*u*a[0]+3*u*u*t*b[0]+3*u*t*t*c[0]+t*t*t*d[0],u*u*u*a[1]+3*u*u*t*b[1]+3*u*t*t*c[1]+t*t*t*d[1]];});
  const roads=[{points:curve([640,180],[500,1000],[1370,1230],[2050,1480]),width:100},{points:curve([150,2010],[830,1750],[1260,1610],[2050,1480]),width:100},{points:curve([2050,1480],[2790,1310],[3180,1460],[3910,1580]),width:100},{points:curve([2050,1480],[1740,2110],[2360,2240],[2280,2920]),width:95}];
  for(const shop of shops.filter(s=>!['park'].includes(s.id))){const end=[shop.x,shop.y],junction=shop.x<800?[690,1650]:shop.x>3300?[3300,1600]:shop.y<800?[2050,1050]:shop.y>2300?[2200,2440]:[2050,1480];roads.push({points:curve(junction,[junction[0],(junction[1]+end[1])/2],[end[0],end[1]+100],end),width:shop.residential?58:78});}
  const props=[{kind:0,x:2050,y:1380,w:145,h:145},{kind:1,x:1810,y:1580,w:110,h:66},{kind:1,x:2290,y:1590,w:110,h:66},{kind:2,x:1790,y:1300,w:85,h:100},{kind:3,x:1750,y:1700,w:55,h:110},{kind:3,x:2350,y:1700,w:55,h:110},{kind:4,x:1840,y:1740,w:50,h:48},{kind:4,x:2260,y:1730,w:50,h:48},{kind:5,x:1480,y:2275,w:85,h:85}];
  const propBlocked=(x,y)=>props.some(p=>Math.abs(x-p.x)<p.w*.42+10&&y>p.y-p.h*.25-12&&y<p.y+12);
  return{width,height,plaza,shops,roads,props,propBlocked};
})();

