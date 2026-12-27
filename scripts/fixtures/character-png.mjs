import { crc32, deflateSync } from 'node:zlib';

function chunk(name,data) {
  const payload=Buffer.concat([Buffer.from(name),data]);
  const head=Buffer.alloc(4), tail=Buffer.alloc(4);
  head.writeUInt32BE(data.length); tail.writeUInt32BE(crc32(payload));
  return Buffer.concat([head,payload,tail]);
}
export function cardPng({version=3,key='chara',raw,data={},extra=[]}={}) {
  const json={spec:'chara_card_v'+version,spec_version:version+'.0',data:{
    name:'星河',description:'observatory keeper',personality:'curious',scenario:'night',
    first_mes:'{{char}}欢迎{{user}}',mes_example:'telescope example',
    character_book:{name:'星图',entries:[
      {keys:['lighthouse'],secondary_keys:['signal'],content:'lighthouse signal sapphire',enabled:true},
      {keys:['hidden'],content:'discarded',enabled:false},
    ]},...data,
  }};
  const text=(k,v)=>chunk('tEXt',Buffer.from(k+'\0'+Buffer.from(v).toString('base64')));
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR',Buffer.from([0,0,0,1,0,0,0,1,8,6,0,0,0])),
    text(key,raw??JSON.stringify(json)),...extra.map(([k,v])=>text(k,v)),
    chunk('IDAT',deflateSync(Buffer.from([0,42,81,199,255]))),chunk('IEND',Buffer.alloc(0))]);
}
