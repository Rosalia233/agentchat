const ItemQuality=(()=>{
  const levels=[{id:'normal',name:'普通',multiplier:1},{id:'silver',name:'银星',multiplier:1.25},{id:'gold',name:'金星',multiplier:1.5},{id:'purple',name:'紫星',multiplier:2}];
  function parse(id){const match=/^([a-zA-Z0-9_-]+)__(silver|gold|purple)$/.exec(String(id));return{base:match?match[1]:id,rank:match?levels.findIndex(q=>q.id===match[2]):0};}
  function key(base,rank){if(!Number.isInteger(rank)||rank<0||rank>3)throw Error('物品品质不正确');return rank?base+'__'+levels[rank].id:base;}
  function roll(seed){return seed%10000<8000?0:seed%10000<9500?1:seed%10000<9950?2:3;}
  function price(id,basePrice){return Math.floor(basePrice*levels[parse(id).rank].multiplier);}
  function label(id,name){const q=parse(id);return(q.rank?levels[q.rank].name+' ':'')+(name||q.base);}
  function star(ctx,rank,x=2,y=33,scale=1){if(!rank)return;const colors=[null,['#505957','#b8c6c3','#e5ece1'],['#795b2d','#d6ad55','#f6d987'],['#57475e','#a58eaf','#d6c4d9']][rank],rows=['....a....','...aba...','...aba...','aaabcbaaa','.abcccba.','..bcccb..','..bcccb..','.abb.bba.','.aa...aa.'];for(let yy=0;yy<rows.length;yy++)for(let xx=0;xx<9;xx++){const n='abc'.indexOf(rows[yy][xx]);if(n>=0){ctx.fillStyle=colors[n];ctx.fillRect(x+xx*scale,y+yy*scale,scale,scale);}}}
  return{levels,parse,key,roll,price,label,star};
})();
if(typeof module!=='undefined')module.exports=ItemQuality;
