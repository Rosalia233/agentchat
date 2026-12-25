const HomeLayout=(()=>{
  const cache=new Map();
  const outer=[[70,65,1780,22],[70,65,22,1300],[1828,65,22,1300],[70,1345,800,25],[1050,1345,800,25]];
  const partitions=[[650,65,22,520],[1280,65,22,395],[70,590,215,20],[425,590,430,20],[1030,590,450,20],[1630,590,220,20],[650,710,22,170],[1280,710,22,170],[70,885,790,20],[1060,885,790,20]];
  const hash=text=>[...text].reduce((n,c)=>(Math.imul(n,31)+c.charCodeAt(0))>>>0,7);
  function interpolate(n,from,to){let i=0;while(i<from.length-2&&n>from[i+1])i++;return to[i]+(n-from[i])/(from[i+1]-from[i])*(to[i+1]-to[i]);}
  function make(id,members,merchant){
    const seed=hash(id),variant=seed%3;
    const xs=[[70,740,1370,1850],[70,610,1190,1850],[70,800,1270,1850]][variant].slice();xs[1]+=(seed%3-1)*18;
    const ys=[[65,650,980,1370],[65,560,850,1370],[65,620,920,1370]][variant];
    const X=x=>interpolate(x,[70,650,1280,1850],xs),Y=y=>interpolate(y,[65,590,885,1370],ys);
    const rect=([x,y,w,h])=>[Math.round(X(x)),Math.round(Y(y)),Math.round(X(x+w)-X(x)),Math.round(Y(y+h)-Y(y))];
    const point=([x,y])=>({x:Math.round(X(x)),y:Math.round(Y(y))});
    // Homes open onto a shared sitting room; shops retain a separate public front room.
    const walls=outer.map(r=>[...r]).concat(partitions.filter((_,i)=>merchant||i<8).map(rect));
    const doors=[[285,590,140],[855,590,175],[1480,590,150],...(merchant?[[860,885,200]]:[])].map(([x,y,w])=>[X(x),Y(y),X(x+w)-X(x)]);
    const props=[];const count=Math.max(1,members.length);
    for(let i=0;i<count;i++)props.push({kind:6,rect:rect([132+i*155,145+(i%2)*80,125,230]),solid:true,owner:members[i]});
    const profession=({clothes:9,furniture:10,snack:12,clinic:13,smith:11,carpenter:10})[id];
    for(const [kind,bounds]of [[8,[450,645,130,185]],[1,[730,105,195,235]],[2,[1020,120,190,215]],[3,[820,325,235,130]],[4,[1370,185,195,165]],[5,[1615,115,180,230]],[14,[145,650,285,150]],[3,[1510,670,210,150]],[merchant?0:3,[merchant?760:1070,merchant?960:1010,merchant?400:230,merchant?180:145]],[profession??15,[145,1065,210,210]],[15,[1570,1040,165,220]]])props.push({kind,rect:rect(bounds),solid:true});
    // Low side tables and household storage form small, uneven living corners.
    props.push({kind:3,rect:rect([430,985+(seed%4)*18,145,100]),solid:true});
    if(!merchant)props.push({kind:3,rect:rect([940,675,245,155]),solid:true});
    const points=Object.fromEntries(Object.entries({work:[960,930],bedroom:[600,480],kitchen:[960,355],living:[505,850],workroom:[1420,790]}).map(([k,p])=>[k,point(p)]));
    const beds=members.map((_,i)=>point([194+i*155,425+(i%2)*80]));
    return{id,variant,walls,doors,props,points,beds,members:[...members],merchant,
      pointFor(person,zone){return zone==='bedroom'?beds[Math.max(0,members.indexOf(person.id))]||points.bedroom:points[zone]||points.living;}};
  }
  function get(id){if(!cache.has(id)){const roster=typeof RESIDENT_ROSTER!=='undefined'?RESIDENT_ROSTER:null,home=roster?.homes.find(h=>h.id===id),members=home?.residents||[];cache.set(id,make(id,members,!!home?.merchant));}return cache.get(id);}
  function blocked(layout,x,y){return x<95||x>1825||y<90||y>1340||layout.walls.some(([a,b,w,h])=>x>a-13&&x<a+w+13&&y>b-13&&y<b+h+13)||layout.props.some(p=>{const[a,b,w,h]=p.rect;return x>a-12&&x<a+w+12&&y>b+h*.60-12&&y<b+h+12;});}
  return{make,get,blocked};
})();
if(typeof module!=='undefined')module.exports=HomeLayout;
