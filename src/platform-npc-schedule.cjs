const ResidentSchedule=(()=>{
  const hours={clothes:[9,18],furniture:[8,18],snack:[8,20],clinic:[8,18],smith:[9,17],carpenter:[8,17]};
  function at(id,clock){const h=clock.hour+clock.minute/60,[start,end]=hours[id]||[8,18];if(h>=start&&h<end)return{open:true,zone:'work',text:'正在前台营业',hours:start+':00—'+end+':00'};return{open:false,zone:h<6||h>=22?'bedroom':h<8||h>=18&&h<20?'kitchen':h>=20?'living':'workroom',text:h<6||h>=22?'正在卧室休息':'正在家里自由活动',hours:start+':00—'+end+':00'};}
  function merchant(input,catalog){if(['buy','service'].includes(input.tool))return catalog[input.itemId]?.shop;if(['upgrade','smelt'].includes(input.tool))return 'smith';if(['sell','sell-material'].includes(input.tool))return 'snack';if(input.tool==='ranch'&&input.action==='housing')return 'carpenter';return null;}
  return{hours,at,merchant};
})();
if(typeof module!=='undefined')module.exports=ResidentSchedule;
