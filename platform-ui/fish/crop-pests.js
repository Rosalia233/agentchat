const CropPests=(()=>{
  const palette={a:'#374b32',b:'#677b3e',c:'#92a54e',d:'#bdc779',e:'#e1d69b',f:'#ad8551'};
  const body=[
    '................',
    '............a...',
    '...........af...',
    '...aaa.aaa.aada.',
    '..abcdaabcdacdca',
    '.abcdcccdcccddca',
    '.acccbcccbcccaca',
    '..abbbbbbbbbaa..',
    '...aaaaaaaaaa...',
    '................',
    '................'
  ];
  const cache=[];
  function sprite(frame){if(cache[frame])return cache[frame];const c=document.createElement('canvas');c.width=16;c.height=11;const g=c.getContext('2d');
    for(let y=0;y<body.length;y++)for(let x=0;x<body[y].length;x++){const color=palette[body[y][x]];if(color){g.fillStyle=color;g.fillRect(x,y,1,1);}}
    g.fillStyle=palette.a;for(let i=0;i<4;i++){const step=(frame+i)%4;g.fillRect(4+i*2+(step===1?1:0),8+(step===2?1:0),1,1);}
    g.fillStyle=palette.e;g.fillRect(13,4,1,1);g.fillStyle=palette.a;g.fillRect(14,4,1,1);cache[frame]=c;return c;
  }
  function draw(ctx,{x,y,tree=false,stage=0,time=0}){const count=tree||stage>0?2:1,phase=time*2+x*.31+y*.17;
    for(let i=0;i<count;i++){const crawl=Math.sin(phase+i*2)*3,px=Math.round((x+.5)*48+(i?8:-8)+crawl),py=Math.round((y+.78)*48-(tree?64:stage>0?26:18)+(i?9:0));
      ctx.save();ctx.translate(px,py);ctx.scale(i?-1:1,1);ctx.imageSmoothingEnabled=false;
      ctx.globalAlpha=.22;ctx.fillStyle='#263426';ctx.fillRect(-8,4,15,2);ctx.globalAlpha=1;
      ctx.drawImage(sprite(Math.floor(phase*2+i)&3),-8,-7,16,11);ctx.restore();
    }
  }
  return{draw,sprite};
})();
