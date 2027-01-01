import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { cardPng } from '../../scripts/fixtures/character-png.mjs';
import { parseCharacterPng, CharacterError, applyRegexScripts } from './character-card.js';
import { createCharacterHub, applyMvuVariableUpdates } from './character-hub.js';
import { createComfyStudioManager } from '../comfy-studio/studio-manager.js';

test('PNG V2 and V3 normalize role fields and strip metadata from avatar',()=>{
  for(const opts of [{version:2},{version:2,extra:[['ccv3','{}']]},{version:3},{version:3,key:'ccv3',extra:[['chara','{}']]}]){
    const {card,avatar}=parseCharacterPng(cardPng(opts));
    assert.equal(card.spec,'chara_card_v'+opts.version);
    assert.ok(['name','description','personality','mes_example','first_mes'].every(k=>Boolean(card[k])));
    assert.equal(card.character_book.entries.length,1);
    assert.ok(card.character_book.entries[0].keys.includes('signal'));
    assert.ok(!avatar.includes('tEXt') && avatar.includes('IDAT'));
  }
});
test('PNG rejects malformed CRC, base64, oversize, unknown formats and ambiguous metadata',()=>{
  const bad=cardPng();bad[18]^=1;
  for(const input of [bad,cardPng().subarray(0,-1),'invalid...',Buffer.alloc(32*1024*1024+1),
    cardPng({version:1}),cardPng({key:'comment'}),cardPng({extra:[['chara','{}']]}),
    cardPng({raw:'invalid'}),cardPng({data:{name:''}}),cardPng({data:{character_book:{entries:{}}}})]){
    assert.throws(()=>parseCharacterPng(input),CharacterError);
  }
});

function fixture(t,options={}) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-characters-'));
  let app=createComfyStudioManager({dataDir,...options});
  const restart=()=>{app.dispose();app=createComfyStudioManager({dataDir});};
  t.after(()=>{app.dispose();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:5});});
  const api=async(action,input,owner='one',headers={})=>{
    const res={setHeader(){}};
    const url=new URL('http://localhost/api/collab/comfy/'+(action.includes('/')?action:'characters/'+action));
    await app.handleRoute({method:input?'POST':'GET',headers},res,url,owner,{
      isLocal:true,body:async()=>input,json:(r,status,payload)=>Object.assign(r,{status,payload})});
    return res;
  };
  return {api,restart};
}
test('local import is idempotent, supports optional lore, blocks other owners and forged scopes',async t=>{
  const {api,restart}=fixture(t);
  const png=cardPng({version:2}).toString('base64');
  assert.equal((await api('import',{png},'one',{'x-forwarded-for':'127.0.0.1'})).status,403);
  const first=await api('import',{png,importLore:false});
  assert.equal(first.status,200);
  const {id,kbId}=first.payload.bot;
  assert.equal(kbId,'');
  const added=await api('import',{png});
  assert.equal(added.status,200);
  const kb=added.payload.bot.kbId;
  assert.ok(kb && added.payload.reused && added.payload.bot.id===id);
  assert.equal((await api('import',{png})).payload.bot.kbId,kb);
  restart();
  assert.equal((await api('overview')).payload.bots.length,1);
  assert.equal((await api('kb/overview')).payload.kbs.length,1);
  assert.equal((await api('kb/overview',null,'two')).payload.kbs.length,0);
  assert.equal((await api('overview',null,'two')).payload.bots.length,0);
  for(const action of ['detail','chat','delete']) assert.equal((await api(action,{id,ownerId:'one'},'two')).status,404);
  assert.equal((await api('detail',{id:'../x'})).status,400);
  assert.equal((await api('kb/delete',{id:kb},'two')).status,403);
  assert.equal((await api('kb/delete',{id:' '+kb+' '},'two')).status,403);
  assert.equal((await api('kb/delete',{id:[kb]},'two')).status,400);
  assert.equal((await api('kb/overview')).payload.kbs.length,1);
  const forged=await api('kb/search',{query:'lighthouse',kbIds:[kb],ownerId:'one'},'two');
  assert.equal(forged.payload.hits.length,0);
  await api('kb/bindings',{targetType:'group',targetId:'g',kbIds:[kb]});
  assert.ok(!(await api('kb/overview')).payload.bindings.groupIds.g?.includes(kb));
  assert.equal((await api('kb/delete',{id:kb})).status,200);
  assert.equal((await api('detail',{id})).payload.bot.kbId,'');
  const rebuilt=(await api('import',{png})).payload.bot;
  assert.ok(rebuilt.id===id && rebuilt.kbId && rebuilt.kbId!==kb);
  assert.equal((await api('delete',{id})).status,200);
  assert.equal((await api('kb/overview')).payload.kbs.length,0);
});
test('private character dialogue uses one real loopback request with matching worldbook and survives restart',async t=>{
  const {api,restart}=fixture(t);
  let valid=false,requests=0;
  // A custom loopback slot must never probe or wake the default Gemma instance.
  const originalFetch=globalThis.fetch;
  let defaultProbes=0;
  t.mock.method(globalThis,'fetch',(input,options)=>{
    if(new URL(input?.url||input).port==='18088'){ defaultProbes++; return Promise.resolve(Response.json({})); }
    return originalFetch(input,options);
  });
  const model=http.createServer(async(req,res)=>{
    requests++;
    let body='';for await(const b of req)body+=b;
    valid=req.url==='/v1/chat/completions' && ['sapphire','telescope example','curious','observatory keeper'].every(x=>body.includes(x)) && !body.includes('discarded');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture-reply'}}]}));
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>model.close());
  const {bot}= (await api('import',{png:cardPng({key:'ccv3'}).toString('base64')})).payload;
  assert.ok(bot.messages[0].content==='星河欢迎你');
  const input={id:bot.id,text:'lighthouse signal',model:'mock'};
  for(const url of ['https://example.org/','http://127.0.0.1@invalid/','http://localhost/api']){
    assert.equal((await api('chat',{...input,endpoint:url})).status,400);
  }
  const chat=await api('chat',{...input,endpoint:'http://127.0.0.1:'+model.address().port+'/v1'});
  assert.equal(chat.status,200);assert.equal(defaultProbes,0);assert.equal(requests,1);assert.ok(valid && chat.payload.hitCount>0);
  restart();
  const result=await api('detail',{id:bot.id});
  assert.ok(result.payload.bot.messages.length===3 && result.payload.bot.messages.at(-1).content==='fixture-reply');
});

test('alternate openings upgrade an existing card without duplicating it and are committed on first successful reply',async t=>{
  const {api,restart}=fixture(t);
  const initial=(await api('import',{png:cardPng().toString('base64')})).payload.bot;
  const png=cardPng({data:{alternate_greetings:['','{{char}}问候{{user}}','{{char}}问候{{user}}']}}).toString('base64');
  const {bot,reused}=(await api('import',{png})).payload;
  assert.ok(reused);assert.equal(bot.id,initial.id);
  assert.deepEqual(bot.greetings,['星河欢迎你','星河问候你']);
  assert.equal(bot.bookName,'星图');assert.equal(bot.bookPreview.length,1);
  let opening;
  const model=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;
    opening=JSON.parse(body).messages.find(m=>m.role==='assistant')?.content;
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'收到'}}]}));
  });
  await new Promise(ok=>model.listen(0,'127.0.0.1',ok));t.after(()=>model.close());
  const input={id:bot.id,text:'你好',endpoint:'http://127.0.0.1:'+model.address().port+'/v1'};
  assert.equal((await api('chat',{...input,greeting:5})).status,400);
  assert.equal((await api('chat',{...input,greeting:1})).status,200);
  assert.equal(opening,'星河问候你');
  assert.equal((await api('chat',{...input,greeting:0})).status,409);
  restart();
  assert.equal((await api('import',{png})).payload.bot.messages[0].content,opening);
  const noBook=(await api('import',{png:cardPng({version:2,data:{first_mes:'',alternate_greetings:['你好']}}).toString('base64'),importLore:false})).payload.bot;
  assert.equal(noBook.messages[0].content,'你好');assert.deepEqual(noBook.bookPreview,[]);
});

test('gallery accepts embedded raster assets once and ignores links, file paths and SVG',()=>{
 const raw=cardPng();
 const uri='data:image/png;base64,'+raw.toString('base64');
 const {gallery}=parseCharacterPng(cardPng({data:{assets:[
  {name:'星河',uri:'embedded://picture.png'},{uri},{uri:'file:///missing'},{uri:'https://example.org/a.png'},
  {uri:'data:image/svg+xml;base64,PHN2Zz4='},{uri:'data:image/png;base64,PHN2Zz4='}
 ]},extra:[['picture.png',raw]]}));
 assert.deepEqual(gallery,[{name:'星河',src:uri}]);
});

test('model preferences persist per character and reject other accounts, unknown slots and non-local addresses',async t=>{
 const {api,restart}=fixture(t);
 const add=async name=>(await api('import',{png:cardPng({data:{name}}).toString('base64')})).payload.bot.id;
 const id=await add('a'),second=await add('b');
 const cfg={id,model:'test-model',endpoint:'http://127.0.0.1:19009/v1'};
 assert.equal((await api('model',cfg,'other')).status,404);
 assert.equal((await api('model',{...cfg,endpoint:'https://example.org'})).status,400);
 assert.equal((await api('model',{...cfg,model:'slot:unknown'})).status,400);
 assert.equal((await api('model',cfg)).status,200);
 restart();
 const saved=(await api('detail',{id})).payload.bot;
 assert.equal(saved.model,'test-model');assert.equal(saved.endpoint,cfg.endpoint);
 assert.equal(saved.messages.length,1);assert.equal((await api('detail',{id:second})).payload.bot.model,'local');
});

test('compact chat omits heavy fields, supports later picture repair and loads only the selected asset',async t=>{
 const {api,restart}=fixture(t);
 const raw=cardPng();
 const png=cardPng({data:{first_mes:'欢迎\\n<img>sea.jpg</img>',description:'x'.repeat(18000),
  assets:[{name:'sky',uri:'__asset:sky.png'}]},extra:[['chara-ext-asset_:sky.png',raw]]}).toString('base64');
 const {bot}=(await api('import',{png,view:'settings'})).payload;
 const id=bot.id;
 assert.ok(!bot.avatar&&!bot.gallery[0].src);
 const small=(await api('detail',{id,view:'chat'})).payload;
 assert.ok(small.bot.compact&&!small.bot.description&&!small.bot.greetings&&!small.bot.avatar);
 assert.equal(small.bot.gallery[0].name,'sky');
 assert.ok(JSON.stringify(small).length<2048);
 const src='data:image/png;base64,'+raw.toString('base64');
 const attach={id,attach:true,name:'sea.jpg',src};
 assert.equal((await api('import',attach,'two')).status,404);
 assert.equal((await api('import',{...attach,name:'../sea.jpg'})).status,400);
 assert.equal((await api('import',{...attach,src:'https://example.org/image.jpg'})).status,400);
 assert.equal((await api('import',attach)).payload.image,2);
 restart();
 const updated=(await api('detail',{id,view:'chat'})).payload.bot;
 assert.equal(updated.gallery[1].name,'sea.jpg');
 assert.equal((await api('detail',{id,view:'image',image:2})).payload.photo.src,src);
 assert.equal((await api('detail',{id,view:'image',image:3})).status,404);
 assert.equal((await api('detail',{id,view:'image',image:1},'two')).status,404);
 const thumb=(await api('avatar',{id,small:true})).payload.avatar;
 assert.equal(Buffer.from(thumb,'base64').readUInt32BE(16),80);
 assert.equal((await api('avatar',{id,small:true})).payload.avatar,thumb);
});

test('community search supports Chinese filters, Character Tavern SSR without /api/, detail preview & safe multi-source import',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-comm-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));
 const fetched=[];
 const ctPng=cardPng({version:3,data:{name:'林小雨',description:'温柔学姐',first_mes:'{{char}}笑着看{{user}}'}});
 const ctHtml=(cards)=>`<html><body>${cards.map(c=>`
  <a href="../character/${c.path}" class="group"><img src="https://ct-cards.storage.character-tavern.com/${c.path}.png?width=400&amp;quality=80&amp;format=auto" alt="${c.name}"/><div class="meta"><h3>${c.name}</h3><p class="mt-0.5">${c.tag}</p><p class="mt-1.5">by ${c.author} · ${c.tok} tokens</p></div></a>
 `).join('')}<a href="../search/cards?page=2">2</a></body></html>`;
 const hub=createCharacterHub({
  dataDir:dir,getKb:()=>null,getMcp:()=>null,getCompute:()=>null,
  fetchImpl:async(url,opts={})=>{
   fetched.push({url:String(url),redirect:opts.redirect});
   const u=new URL(String(url));
   assert.ok(!u.pathname.startsWith('/api/')||u.hostname==='gateway.chub.ai','never call disallowed /api/ path on CT');
   assert.equal(opts.redirect,'error');
   if(u.hostname==='gateway.chub.ai'&&u.pathname==='/search'){
    const s=u.searchParams.get('search')||'';
    const topics=u.searchParams.get('topics')||'';
    if(s==='的')return Response.json({data:{count:2,nodes:[
     {id:'c1',fullPath:'u1/zh-girl',name:'清冷学姐',tagline:'中文原生角色卡',topics:['Original'],starCount:120,nTokens:800},
     {id:'c2',fullPath:'u2/en-only',name:'EnglishCard',tagline:'no cjk here',topics:['Chinese'],starCount:10,nTokens:400},
    ]}});
    if(topics==='Anime')return Response.json({data:{count:1,nodes:[
     {id:'c3',fullPath:'u3/anime-girl',name:'Sakura',tagline:'Anime hero',topics:['Anime'],starCount:90,nTokens:700},
    ]}});
    return Response.json({data:{count:1,nodes:[
     {id:'c4',fullPath:'u4/maid',name:'小梅女仆',tagline:'女仆咖啡厅',topics:['OC'],starCount:45,nTokens:650},
    ]}});
   }
   if(u.hostname==='character-tavern.com'&&u.pathname==='/search/cards'){
    if(u.searchParams.get('query'))assert.equal(u.searchParams.get('sort'),null,'CT sort=popular must not override SSR query');
    if(u.searchParams.get('tags')==='anime'){
     return new Response(ctHtml([{path:'ak/sakura',name:'&quot;樱&quot;',tag:'Anime &amp; Slice of Life',author:'ak',tok:'1,200'}]),{status:200});
    }
    return new Response(ctHtml([
     {path:'leaf/%E5%B0%8F%E9%9B%A8',name:'小雨',tag:'&quot;校园&quot; 中文卡',author:'leaf',tok:'950'},
     {path:'bob/knight',name:'Arthur',tag:'Western Knight',author:'bob',tok:'600'},
    ]),{status:200});
   }
   if(u.hostname==='ct-cards.storage.character-tavern.com'&&u.pathname.endsWith('.png')){
    return new Response(ctPng,{status:200,headers:{'content-type':'image/png'}});
   }
   if(u.hostname==='avatars.charhub.io'&&u.pathname==='/avatars/u1/zh-girl/chara_card_v2.png'){
    return new Response(cardPng({version:2,data:{name:'ChubImported'}}),{status:200,headers:{'content-type':'image/png'}});
   }
   return new Response('not found',{status:404});
  },
 });

 // 1. Chub zh_only keeps strictly CJK cards using default Chinese query
 const chubZhOnly=await hub.searchCommunity({source:'chub',langMode:'zh_only'});
 assert.deepEqual(chubZhOnly.items.map(i=>i.fullPath),['u1/zh-girl']);

 // 2. Chub zh_prefer merges Chinese + Anime and puts Chinese first
 const chubPref=await hub.searchCommunity({source:'chub',langMode:'zh_prefer'});
 assert.deepEqual(chubPref.items.map(i=>i.fullPath),['u1/zh-girl','u3/anime-girl','u2/en-only']);

 // 2b. Non-empty Chinese query stays Chinese without English translation
 const chubMaid=await hub.searchCommunity({source:'chub',langMode:'zh_only',query:'女仆'});
 assert.deepEqual(chubMaid.items.map(i=>i.fullPath),['u4/maid']);

 // 3. Character Tavern SSR search parses entities, CJK slugs, prioritizes CJK + supports zh_only
 const ctPref=await hub.searchCommunity({source:'character-tavern',langMode:'zh_prefer'});
 assert.equal(ctPref.items[0].name,'小雨');
 assert.equal(ctPref.items[0].tagline,'"校园" 中文卡');
 assert.equal(ctPref.items[0].nTokens,950);
 assert.ok(ctPref.items.some(i=>i.fullPath==='ak/sakura'&&i.name==='"樱"'));

 const ctOnly=await hub.searchCommunity({source:'character-tavern',langMode:'zh_only'});
 assert.deepEqual(ctOnly.items.map(i=>i.name),['小雨']);

 // 4. Character Tavern detail loads V3 PNG metadata cleanly
 const detail=await hub.searchCommunity({mode:'detail',source:'character-tavern',fullPath:'leaf/%E5%B0%8F%E9%9B%A8'});
 assert.equal(detail.node.name,'林小雨');
 assert.equal(detail.node.bookCount,1);
 assert.match(detail.node.definition.first_message,/\{\{char\}\}笑着看\{\{user\}\}/);

 // 5. Import accepts Chub & Character Tavern URLs and blocks RisuRealm / untrusted URLs / bad PNG URLs
 const impCt=await hub.importFromChub('one',{communityUrl:'https://character-tavern.com/character/leaf/%E5%B0%8F%E9%9B%A8',importLore:false});
 assert.equal(impCt.bot.name,'林小雨');
 const impChub=await hub.importFromChub('one',{communityUrl:'https://chub.ai/characters/u1/zh-girl',importLore:false});
 assert.equal(impChub.bot.name,'ChubImported');
 await assert.rejects(()=>hub.importFromChub('one',{communityUrl:'https://realm.risuai.net/character/abc'}),CharacterError);
 await assert.rejects(()=>hub.importFromChub('one',{communityUrl:'https://evil.example.com/a/b.png'}),CharacterError);
});

test('PNG supports zTXt and iTXt character chunks and rejects corrupted compressed card chunks',()=>{
  const basePng=cardPng({version:3,key:'ccv3',data:{name:'压缩卡',tags:['二次元','中文'],creator:'测试作者'}});
  const {avatar,card:origCard}=parseCharacterPng(basePng);
  assert.deepEqual(origCard.tags,['二次元','中文']);
  assert.equal(origCard.creator,'测试作者');
  const rawJson=Buffer.from(JSON.stringify({
    spec:'chara_card_v3',spec_version:'3.0',
    data:{name:'压缩卡',description:'desc',personality:'p',scenario:'s',first_mes:'hi',mes_example:'ex',tags:['国风']},
  }),'utf8').toString('base64');
  const crc32=(buf)=>{let c=0xffffffff;for(const b of buf){c^=b;for(let j=0;j<8;j++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);}return (c^0xffffffff)>>>0;};
  const makeChunk=(type,data)=>{
    const t=Buffer.from(type,'latin1');
    const len=Buffer.alloc(4);len.writeUInt32BE(data.length,0);
    const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([t,data])),0);
    return Buffer.concat([len,t,data,crc]);
  };
  const iendStart=avatar.length-12;
  const zPayload=Buffer.concat([Buffer.from('ccv3\0','latin1'),Buffer.from([0]),zlib.deflateSync(Buffer.from(rawJson,'latin1'))]);
  const zPng=Buffer.concat([avatar.subarray(0,iendStart),makeChunk('zTXt',zPayload),avatar.subarray(iendStart)]);
  const zParsed=parseCharacterPng(zPng);
  assert.equal(zParsed.card.name,'压缩卡');
  assert.deepEqual(zParsed.card.tags,['国风']);
  assert.ok(!zParsed.avatar.includes('zTXt'));

  const iPayload=Buffer.concat([Buffer.from('chara\0','latin1'),Buffer.from([1,0,0,0]),zlib.deflateSync(Buffer.from(rawJson,'utf8'))]);
  const iPng=Buffer.concat([avatar.subarray(0,iendStart),makeChunk('iTXt',iPayload),avatar.subarray(iendStart)]);
  assert.equal(parseCharacterPng(iPng).card.name,'压缩卡');

  const badZ=Buffer.concat([avatar.subarray(0,iendStart),makeChunk('zTXt',Buffer.from('chara\0\0badbytes','latin1')),avatar.subarray(iendStart)]);
  assert.throws(()=>parseCharacterPng(badZ),CharacterError);
});

test('frontend card parses regex_scripts, prompts, depth_prompt, preserves card id on upgrade, and runs promptOnly regex before model call',async t=>{
  const {api}=fixture(t);
  const basePng=cardPng({version:3,key:'ccv3'}).toString('base64');
  const first=(await api('import',{png:basePng,importLore:false})).payload.bot;

  const frontendPng=cardPng({
    version:3,
    key:'ccv3',
    data:{
      system_prompt:'你是前端卡测试角色 {{char}}，称呼 {{user}}。',
      post_history_instructions:'请在末尾输出 <st>HP:99</st>',
      extensions:{
        depth_prompt:{prompt:'【深度提醒】保持语气柔和，对象={{user}}',depth:0,role:'system'},
        regex_scripts:[
          {
            id:'rx-prompt-strip',
            scriptName:'清理旧状态栏',
            findRegex:'/<st>[\\s\\S]*?<\\/st>/gi',
            replaceString:'',
            trimStrings:[],
            placement:[2],
            disabled:false,
            markdownOnly:false,
            promptOnly:true,
            minDepth:1,
          },
          {
            id:'rx-display-card',
            scriptName:'美化状态栏',
            findRegex:'/<st>([\\s\\S]*?)<\\/st>/gi',
            replaceString:'<div class="st-card">{{char}}状态:$1</div>',
            trimStrings:['<st>','</st>'],
            placement:[2],
            disabled:false,
            markdownOnly:true,
            promptOnly:false,
          },
          {
            id:'rx-broken',
            scriptName:'坏正则容错',
            findRegex:'/[unclosed(/g',
            replaceString:'BAD',
            placement:[2],
            disabled:false,
            markdownOnly:false,
            promptOnly:false,
          },
        ],
      },
    },
  }).toString('base64');

  const upgraded=(await api('import',{png:frontendPng,importLore:false})).payload;
  assert.equal(upgraded.reused,true);
  assert.equal(upgraded.bot.id,first.id);
  assert.equal(upgraded.bot.frontendUi,true);
  // Display regexScripts returned to UI excludes promptOnly scripts
  assert.equal(upgraded.bot.regexScripts.some(r=>r.id==='rx-display-card'),true);
  assert.equal(upgraded.bot.regexScripts.some(r=>r.id==='rx-prompt-strip'),false);

  // Unit-check applyRegexScripts in both display & prompt modes
  const sample='正文内容 <st>HP:80</st>';
  assert.equal(
    applyRegexScripts(sample,upgraded.bot.regexScripts,{placement:2,mode:'display',depth:0,charName:'星河',userName:'旅人'}),
    '正文内容 <div class="st-card">星河状态:HP:80</div>'
  );
  assert.equal(
    applyRegexScripts(sample,[{findRegex:'/<st>[\\s\\S]*?<\\/st>/gi',replaceString:'',placement:[2],promptOnly:true,minDepth:1}],{placement:2,mode:'prompt',depth:1}),
    '正文内容 '
  );
  assert.equal(
    applyRegexScripts(sample,[{findRegex:'/<st>[\\s\\S]*?<\\/st>/gi',replaceString:'',placement:[2],promptOnly:true,minDepth:1}],{placement:2,mode:'prompt',depth:0}),
    sample
  );

  // Toggle frontendUi via model endpoint and verify persistence
  const toggled=await api('model',{id:first.id,frontendUi:false});
  assert.equal(toggled.status,200);
  assert.equal(toggled.payload.frontendUi,false);
  assert.equal((await api('detail',{id:first.id,view:'chat'})).payload.bot.frontendUi,false);

  // Verify chat() sends system_prompt, post_history_instructions, depth_prompt, and strips old <st> via promptOnly regex
  let seenMessages=null;
  const mockModel=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;
    seenMessages=JSON.parse(body).messages;
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'第一轮回复 <st>HP:95</st>'}}]}));
  });
  await new Promise(resolve=>mockModel.listen(0,'127.0.0.1',resolve));
  t.after(()=>mockModel.close());
  const ep='http://127.0.0.1:'+mockModel.address().port+'/v1';

  const turn1=await api('chat',{id:first.id,text:'你好',model:'mock',endpoint:ep});
  assert.equal(turn1.status,200);
  const turn2=await api('chat',{id:first.id,text:'继续',model:'mock',endpoint:ep});
  assert.equal(turn2.status,200);
  assert.ok(Array.isArray(seenMessages)&&seenMessages.length>=4);
  assert.match(seenMessages[0].content,/你是前端卡测试角色 星河/);
  assert.match(seenMessages[0].content,/请在末尾输出 <st>HP:99<\/st>/);
  assert.ok(seenMessages.some(m=>m.role==='system'&&/【深度提醒】保持语气柔和/.test(m.content)));
  const prevAi=seenMessages.find(m=>m.role==='assistant'&&m.content.includes('第一轮回复'));
  assert.ok(prevAi,'previous assistant turn should be in prompt history');
  assert.equal(prevAi.content.includes('<st>HP:95</st>'),false,'promptOnly regex must strip old <st> block before sending to LLM');

  // Verify MVU setVariables persistence, prompt injection, <UpdateVariable> parsing & prototype pollution guard
  const setRes=await api('chat',{id:first.id,setVariables:{hero:{hp:100,gold:10}}});
  assert.equal(setRes.status,200);
  assert.deepEqual(setRes.payload.variables,{hero:{hp:100,gold:10}});

  let seenVarsPrompt='';
  const mvuModel=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;
    seenVarsPrompt=JSON.parse(body).messages.at(-1)?.content||'';
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:"战斗结束。<UpdateVariable>\n_.set('hero.hp', 85)\n_.add('hero.gold', 50)\n_.set('__proto__.polluted', true)\n</UpdateVariable>"}}]}));
  });
  await new Promise(resolve=>mvuModel.listen(0,'127.0.0.1',resolve));
  t.after(()=>mvuModel.close());
  const mvuTurn=await api('chat',{id:first.id,text:'发起攻击',model:'mock',endpoint:'http://127.0.0.1:'+mvuModel.address().port+'/v1'});
  assert.equal(mvuTurn.status,200);
  assert.match(seenVarsPrompt,/当前 MVU 变量状态/);
  assert.match(seenVarsPrompt,/"hp":100/);
  const afterVars=(await api('detail',{id:first.id,view:'chat'})).payload.bot.variables;
  assert.deepEqual(afterVars,{hero:{hp:85,gold:60}});
  assert.deepEqual(mvuTurn.payload.variables,afterVars);
  const sync=(await api('detail',{id:first.id,view:'chat',syncOnly:true})).payload;
  assert.deepEqual(sync.bot.variables,afterVars);
  assert.ok(sync.bot.messages.length);
  assert.ok(!('regexScripts' in sync.bot)&&!('models' in sync));
  const partial=(await api('detail',{id:first.id,view:'chat',syncOnly:true,partialOnly:true})).payload;
  assert.deepEqual(partial.bot,{pending:null});
  const checkSync=async revision=>(await api('detail',{id:first.id,view:'chat',syncOnly:true,revision})).payload.bot;
  const same=await checkSync(sync.bot.revision);
  assert.ok(sync.bot.revision);
  assert.deepEqual(same,{revision:sync.bot.revision,unchanged:true,pending:null});
  t.diagnostic('card sync bytes: '+Buffer.byteLength(JSON.stringify(sync.bot))+' -> '+Buffer.byteLength(JSON.stringify(same)));
  await api('chat',{id:first.id,setVariables:{hero:{hp:76,gold:60}}});
  const updated=await checkSync(same.revision);
  assert.notEqual(updated.revision,same.revision);
  assert.equal(updated.variables.hero.hp,76);
  assert.deepEqual(updated.messages,sync.bot.messages);
  assert.equal(({}).polluted,undefined,'prototype pollution must be blocked');

  // Verify rawGenerate runs against the bot model without mutating chat history
  const msgCountBefore=(await api('detail',{id:first.id,view:'chat'})).payload.bot.messages.length;
  const rawGenRes=await api('chat',{id:first.id,rawGenerate:true,messages:[{role:'system',content:'你是技能树生成器'},{role:'user',content:'为防反剑士生成技能'}],model:'mock',endpoint:'http://127.0.0.1:'+mvuModel.address().port+'/v1'});
  assert.equal(rawGenRes.status,200);
  assert.match(rawGenRes.payload.text,/战斗结束/);
  assert.equal((await api('detail',{id:first.id,view:'chat'})).payload.bot.messages.length,msgCountBefore,'rawGenerate must not mutate chat history');
});

test('short card chats preserve the full wire prefix while lore stays in the live turn',async t=>{
  const {api}=fixture(t),calls=[];
  const model=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;
    calls.push(JSON.parse(body).messages);
    if(calls.length===1){
      const stale=await api('chat',{id:bot.id,abort:true,turnId:'previous'});
      assert.equal(stale.payload.aborted,false);
    }
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'reply-'+calls.length}}]}));
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>model.close());
  const {bot}=(await api('import',{png:cardPng({key:'ccv3'}).toString('base64')})).payload;
  for(let i=0;i<14;i++){
    const result=await api('chat',{id:bot.id,turnId:'current-'+i,model:'mock',text:i===7?'lighthouse signal':'question-'+i,
      endpoint:'http://127.0.0.1:'+model.address().port+'/v1'});
    assert.equal(result.status,200);
  }
  assert.equal(calls.length,14);
  const sync=async expanded=>(await api('detail',{id:bot.id,view:'chat',syncOnly:true,expanded})).payload.bot;
  const compact=await sync(false), expanded=await sync(true);
  assert.equal(compact.messages.length,16);
  assert.equal(compact.more,true);
  assert.deepEqual(expanded.messages,(await api('detail',{id:bot.id,view:'history'})).payload.messages);
  assert.equal(expanded.more,false);
  assert.ok(expanded.messages.some(m=>m.content==='question-0'));
  let full=0;
  for(let i=0;i<calls.length;i++){
    const now=calls[i],prev=calls[i-1];
    assert.equal(now[0].role,'system');
    assert.equal(now[0].content,calls[0][0].content);
    assert.ok(!now.slice(0,-1).some(m=>m.content.includes('sapphire')));
    if(i===7)assert.ok(now.at(-1).content.includes('sapphire'));
    if(prev && prev.every((m,j)=>m.role===now[j]?.role && m.content===now[j]?.content))full++;
  }
  t.diagnostic('fully preserved prior request prefixes: '+full+'/13');
  assert.ok(full>=12);
  assert.ok(calls.at(-1).some(m=>m.content==='question-0'));
});

test('history budget retains recent turns for large cards and caps short histories',async()=>{
  const {characterHistoryStart}=await import('./character-hub.js');
  for(let n=0;n<=64;n++){
    const short=Array.from({length:n},()=>({content:'short'}));
    const long=short.map(()=>({content:'长'.repeat(3000)}));
    const start=characterHistoryStart(short);
    assert.ok(start%4===0 && n-start<=32 && n-start>=Math.min(n,7));
    assert.equal(characterHistoryStart(long),n<=10?0:Math.floor((n-7)/4)*4);
  }
});

test('valid PNG imports without model discovery, failed optional CLI does not break friends',async t=>{
  let calls=0;
  const {api}=fixture(t,{cliBridge:{list(){calls++;throw Error('private diagnostic')}}});
  const png=cardPng().toString('base64');
  const first=await api('import',{png,view:'settings'});
  assert.equal(first.status,200);
  assert.equal(calls,0);
  const ov=await api('overview');
  assert.equal(ov.status,200);
  assert.equal(ov.payload.bots[0].id,first.payload.bot.id);
  assert.equal(calls,1);
  assert.equal((await api('detail',{id:first.payload.bot.id,view:'chat'})).status,200);
  assert.equal((await api('import',{png,view:'settings'})).payload.reused,true);
});
test('角色新会话独立开局，切回、跨会话读档与删除均保持变量归属',async t=>{
  const {hub}=isolatedImport(t);
  const {bot:{id}}=await hub.importPng('one',{png:cardPng({version:3,key:'ccv3'}),importLore:false});
  const chat=body=>hub.chat('one',{id,...body});
  await chat({setVariables:{hero:{hp:88}}});
  const {saved}=await hub.savesOp('one',{id,op:'save',kind:'manual'});
  const {activeSessionId:b,variables}=await chat({sessionAction:'new',expectedSessionId:'s_main'});
  assert.deepEqual(variables,{});
  await assert.rejects(chat({expectedSessionId:'s_main',setVariables:{hp:0}}),e=>e.status===409);
  await assert.rejects(chat({sessionAction:'delete',sessionId:'gone'}),e=>e.status===404);
  await assert.rejects(hub.savesOp('one',{id,op:'load',slotId:saved.id,expectedSessionId:'s_main'}),e=>e.status===409);
  await assert.rejects(chat({rawGenerate:true,sessionAction:'new'}),e=>e.status===400);
  await chat({setVariables:{items:['map']},expectedSessionId:b});
  const restore=await hub.savesOp('one',{id,op:'load',slotId:saved.id});
  assert.equal(restore.bot.activeSessionId,'s_main');
  assert.deepEqual(restore.bot.variables,{hero:{hp:88}});
  assert.deepEqual((await chat({sessionAction:'switch',sessionId:b})).variables,{items:['map']});
  assert.deepEqual((await chat({sessionAction:'delete',sessionId:b})).variables,{hero:{hp:88}});
  assert.deepEqual((await chat({sessionAction:'delete'})).variables,{});
});

test('大卡背包与图鉴超过 256 项可完整保存，拒绝过大或嵌套过深的写入并保留原存档',async t=>{
  const {hub}=isolatedImport(t);
  const {bot:{id}}=await hub.importPng('one',{png:cardPng(),importLore:false});
  const items=Array.from({length:550},(_,i)=>({id:i}));
  const vars={items,index:Object.fromEntries(items.map(({id})=>[id,'item'+id]))};
  const save=setVariables=>hub.chat('one',{id,setVariables});
  assert.deepEqual((await save(vars)).variables,vars);
  await assert.rejects(save({txt:'x'.repeat(270000)}),e=>e.status===400);
  await assert.rejects(save({tree:items.reduce((n)=>({n}),{})}),e=>e.status===400);
  const stored=hub.detail('one',id,{view:'chat'}).bot.variables;
  assert.deepEqual(stored,vars);
  const updated=applyMvuVariableUpdates(stored,'<UpdateVariable><JSONPatch>[{"op":"add","path":"/items/-","value":{"id":550}}]</JSONPatch></UpdateVariable>');
  assert.equal(updated.items.length,551);
  assert.equal(updated.index[549],'item549');
});

test('关闭角色引擎会取消仍在等待的前端卡辅助生成', {timeout:5000},async t=>{
  let begin;
  const started=new Promise(resolve=>{begin=resolve});
  const {hub}=isolatedImport(t,{fetchImpl:async(url,{signal})=>{
    begin(signal);
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  const {bot:{id}}=await hub.importPng('one',{png:cardPng(),importLore:false});
  const turn=hub.chat('one',{id,endpoint:'http://127.0.0.1:43210/v1',model:'test',
    rawGenerate:true,messages:[{role:'user',content:'选择角色'}]});
  const signal=await started;
  hub.dispose();
  assert.equal(signal.aborted,true);
  await assert.rejects(turn);
});

function isolatedImport(t,opts={}){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-card-import-'));
  const hub=createCharacterHub({dataDir,getKb:()=>null,getCompute:()=>null,...opts});
  t.after(()=>{hub.dispose();fs.rmSync(dataDir,{recursive:true,force:true})});
  return {hub,dataDir};
}
test('malformed optional model profiles cannot block import or leak credentials',async t=>{
  const {hub}=isolatedImport(t,{getCompute:()=>({characterSlots:()=>[null,{id:'slot:a',model:42}],listFleetGatewayModels(){throw Error('unavailable')}}),
    cliBridge:{list:()=>({})},modelVault:{list:()=>({profiles:[null,{id:'b',model:'m',apiKey:'hidden-test'}]})}});
  await hub.importPng('one',{png:cardPng(),importLore:false});
  const ov=hub.overview('one');
  assert.deepEqual(ov.models.map(m=>m.id),['slot:a','vault:b']);
  assert.ok(!JSON.stringify(ov).includes('hidden-test'));
});
test('full knowledge storage offers an explicit card-only retry and preserves later lore import',async t=>{
  const {api}=fixture(t);
  const png=cardPng().toString('base64');
  for(let i=0;i<24;i++)assert.equal((await api('kb/create',{name:'test'+i})).status,200);
  const denied=await api('import',{png});
  assert.match(denied.payload.error,/24.*取消勾选/);
  assert.equal((await api('overview')).payload.bots.length,0);
  const first=await api('import',{png,importLore:false});
  assert.equal(first.status,200);
  const [kb]=(await api('kb/overview')).payload.kbs;
  assert.equal((await api('kb/delete',{id:kb.id})).status,200);
  const second=await api('import',{png});
  assert.equal(second.payload.bot.id,first.payload.bot.id);
  assert.ok(second.payload.bot.kbId);
});
test('damaged existing record is preserved, no raw path in diagnostics',async t=>{
  const {hub,dataDir}=isolatedImport(t);
  const input={png:cardPng(),importLore:false};
  const {bot}=await hub.importPng('one',input);
  const root=path.join(dataDir,'local-characters');
  const file=path.join(root,fs.readdirSync(root)[0],bot.id+'.json');
  fs.writeFileSync(file,'{bad');
  await assert.rejects(hub.importPng('one',input),e=>e instanceof CharacterError&&e.message.includes('原对话未覆盖')&&!e.message.includes(root));
  assert.equal(fs.readFileSync(file,'utf8'),'{bad');
});
test('community failed streaming response and oversized PNG return useful public errors',async t=>{
  let large=false;
  const {hub}=isolatedImport(t,{fetchImpl:async()=>large?new Response('x',{headers:{'content-length':String(33*1024*1024)}}):
    new Response(new ReadableStream({start(c){c.error(Error('private diagnostic'))}}))});
  const run=()=>hub.importFromChub('one',{communityUrl:'https://chub.ai/characters/test/card',importLore:false});
  await assert.rejects(run(),e=>e.status===502&&/下载中断/.test(e.message)&&!e.message.includes('private'));
  large=true;
  await assert.rejects(run(),/超过 32 MB/);
  assert.equal(hub.overview('one').bots.length,0);
});

test('ccv3-only card keeps author comments locally but excludes them from outgoing dialogue',async t=>{
  const {api}=fixture(t);
  const model=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    received=JSON.parse(body).messages;
    res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
  });
  let received;
  await new Promise(ok=>model.listen(0,'127.0.0.1',ok));
  t.after(()=>model.close());
  const example='before {{// PRIVATE_NOTE {{user}} hidden\nmore }} after {{char}} {{ //SECOND_NOTE}}';
  const bytes=cardPng({version:3,key:'ccv3',data:{mes_example:example}});
  assert.ok(bytes.includes('ccv3\0')&&!bytes.includes('chara\0'));
  const input={png:bytes.toString('base64'),view:'settings'};
  const {bot}=(await api('import',input)).payload;
  assert.equal(bot.example,example);
  const reply=await api('chat',{id:bot.id,text:'hello',endpoint:'http://127.0.0.1:'+model.address().port+'/v1',model:'mock'});
  assert.equal(reply.status,200);
  assert.match(received[0].content,/before  after 星河/);
  assert.doesNotMatch(JSON.stringify(received),/PRIVATE_NOTE|SECOND_NOTE|hidden|more }}/);
  const again=(await api('import',input)).payload;
  assert.equal(again.reused,true);
  assert.equal(again.bot.id,bot.id);
  assert.equal(again.bot.example,example);
});

// Real PNG -> hub -> captured OpenAI request; no external model or persistent account.
async function cacheFixture(t,{dynamic=false,rules='',large=false,lore=null}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-prefix-'));
  const calls=[];
  const kb={
    resolveAuthorizedKbIds:()=>['book_test'],createKb:()=>({kb:{id:'book_test'}}),
    addSource(){},reindexKb:async()=>({stats:{chunkCount:1}}),
    searchHybrid:async({query})=>({hits:[query]}),formatRagInjectionBlock:([query])=>'召回'+query
  };
  const hub=createCharacterHub({dataDir:path.join(root,'studio'),getKb:()=>kb,getCompute:()=>null,
    modelVault:{resolve:()=>({endpoint:'https://example.invalid/v1',model:'fixture'})},
    fetchImpl:async(_,opts)=>{
      calls.push(JSON.parse(opts.body));
      const content='回合'+calls.length+'。'+'叙事'.repeat(large?280:100);
      if(calls.length===1)return new Response('data: '+JSON.stringify({choices:[{delta:{content}}]})+'\n\ndata: {"choices":[],"usage":{"prompt_cache_hit_tokens":512,"prompt_cache_miss_tokens":128}}\n\ndata: [DONE]\n',{headers:{'content-type':'text/event-stream'}});
      return Response.json({choices:[{message:{content}}],usage:{prompt_tokens:900,prompt_tokens_details:{cached_tokens:768}}});
    }});
  t.after(()=>{hub.dispose();fs.rmSync(root,{recursive:true,force:true,maxRetries:4})});
  const dir=path.join(root,'local-knowledge','notes','book_test');
  fs.mkdirSync(dir,{recursive:true});
  if(rules)fs.writeFileSync(path.join(dir,'rules.md'),'## [mvu_update]\n'+rules);
  const png=cardPng({data:{system_prompt:dynamic?'实时=<%= lastUserMessage %>':'稳定设定',
    ...(large?{character_book:{entries:(lore??['固定世界甲'+'山'.repeat(1700),'固定世界乙'+'海'.repeat(1700),'本轮剧情专用动态指令<%= lastUserMessage %>']).map(content=>({constant:true,enabled:true,content}))}}:{}),
    post_history_instructions:large?'格式约束':'格式约束'+'条款'.repeat(850)}});
  const {bot}=await hub.importPng('owner',{png,importLore:true});
  const chat=input=>hub.chat('owner',{id:bot.id,model:'vault:test',...input});
  return {chat,calls,memory:input=>hub.memoryOp('owner',{id:bot.id,...input})};
}
function largeCardState(i){
  return {时间:i,角色:{hp:100-i,技能:Array.from({length:17},(_,n)=>'技能'+n+'剑'.repeat(980))},背包:Array.from({length:17},(_,n)=>'道具'+n+'盾'.repeat(990)),金币:20+i};
}
test('cloud card retains live EJS, stable rules, and cache usage from SSE and JSON',async t=>{
  const {chat,calls}=await cacheFixture(t,{dynamic:true});
  const a=await chat({text:'甲'}),b=await chat({text:'乙'});
  const [x,y]=calls.map(c=>c.messages[0].content);
  assert.match(x,/实时=甲/);assert.match(y,/实时=乙/);
  assert.equal(x.replace('实时=甲',''),y.replace('实时=乙',''));
  assert.ok(x.indexOf('格式约束')<x.indexOf('实时=甲'));
  assert.deepEqual(a.cacheUsage,{input:640,cached:512,uncached:128});
  assert.deepEqual(b.cacheUsage,{input:900,cached:768,uncached:132});
  const {characterCacheUsage}=await import('./character-hub.js');
  for(const usage of [null,{}, {prompt_tokens:30},{prompt_tokens:1,prompt_cache_hit_tokens:2}])assert.equal(characterCacheUsage(usage),null);
});
test('static MVU reference stays user-level and stable through rollover without polluting history',async t=>{
  const rules='固定规则'+'字段'.repeat(2400);
  const {chat,calls}=await cacheFixture(t,{rules});
  for(let i=1;i<=36;i++){
    await chat({setVariables:{hp:i}});
    const result=await chat({text:'第'+i+'轮'});
    const {messages,max_tokens,temperature}=calls.at(-1);
    assert.equal(max_tokens,32768);assert.equal(temperature,0.72);
    assert.equal(messages[1].role,'user');
    assert.ok(messages[1].content.startsWith('【状态栏变量更新规范'));
    assert.equal(JSON.stringify(messages).split('固定规则').length,2);
    assert.ok(messages.at(-1).content.includes('"hp":'+i));
    assert.ok(messages.at(-1).content.includes('召回第'+i+'轮'));
    assert.ok(!JSON.stringify(result.messages).includes('固定规则'));
    assert.ok(messages.every((m,k)=>!k||m.role!==messages[k-1].role));
  }
  assert.equal(calls.length,36);
  const raw=[{role:'user',content:'原样'}];
  await chat({rawGenerate:true,messages:raw});
  assert.deepEqual(calls.at(-1).messages,raw);
});
test('dynamic MVU rules stay beside current state',async t=>{
  const {chat,calls}=await cacheFixture(t,{rules:'实时字段'.repeat(350)+'<%= lastUserMessage %>'});
  await chat({setVariables:{hp:9}});
  for(const text of ['甲','乙']){
    await chat({text});
    assert.ok(calls.at(-1).messages.at(-1).content.includes('实时字段'+text));
  }
});

test('ordinary card keeps turns in order with no synthetic rules, including regeneration',async t=>{
  const {chat,calls}=await cacheFixture(t);
  await chat({text:'第一问'});
  await chat({text:'第二问'});
  const result=await chat({regenerate:true});
  assert.deepEqual(calls[1],calls[2]);
  assert.deepEqual(calls[1].messages.map(m=>m.role),['system','user','assistant','user','assistant','user']);
  assert.equal(calls[1].messages[3].content,'第一问');
  assert.equal(calls[1].messages[5].content,'第二问\n召回第二问');
  assert.equal(result.cacheUsage.cached,768);
});

test('large mixed card keeps the complete current snapshot before rolling history',async t=>{
  const {chat,calls,memory}=await cacheFixture(t,{large:true});
  const note='旅行笔记'.repeat(1000);
  await memory({op:'saveNotepad',notepad:note});
  let common=0,total=0,prev='';
  for(let i=1;i<=8;i++){
    const state=largeCardState(i);
    await chat({setVariables:state});
    const result=await chat({text:'沿路探索'+i});
    const m=calls.at(-1).messages;
    assert.equal(m[1].role,'user');
    assert.ok(m[1].content.includes('固定世界甲'));
    assert.ok(m[1].content.includes(note));
    const json=m[1].content.split('(stat_data)】\n')[1].split('\n')[0];
    assert.deepEqual(JSON.parse(json),state);
    assert.ok(m.at(-1).content.includes('动态指令沿路探索'+i));
    assert.ok(m.at(-1).content.includes('召回沿路探索'+i));
    assert.equal(JSON.stringify(m).split('固定世界甲').length,2);
    assert.ok(!JSON.stringify(result.messages).includes('旅行笔记'));
    const raw=m.map(x=>x.role+' '+x.content).join('\n');
    let n=0;while(n<prev.length&&prev[n]===raw[n])n++;
    common+=n;total+=raw.length;prev=raw;
  }
  assert.ok(common/total>0.65);
  const synced=await memory({op:'syncNotepad'});
  assert.equal(synced.cacheUsage.cached,768);
  const text=calls.at(-1).messages[1].content;
  assert.ok(text.startsWith('【当前变量快照】'));
  assert.ok(text.includes(note)&&text.includes('沿路探索8'));
});
test('state serializer preserves values, array order, and truncated field coverage',async()=>{
  const {orderedStateJson}=await import('./character-hub.js');
  const state={hp:1,skills:['乙','甲',{time:9,items:['b','a']}],memo:'x'.repeat(600),long:'尾'.repeat(3000)};
  const raw=JSON.stringify(state);
  assert.deepEqual(JSON.parse(orderedStateJson(state,48000)),state);
  for(const n of [1,2,7,8,9,255,510,822,1700,3200]){
    const out=orderedStateJson(state,n);
    assert.equal(out.length,n);
    assert.equal(out.split('尾').length,raw.slice(0,n).split('尾').length);
  }
});
test('automatic notebook bursts use latest transcript, manual save cancels queued work',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  const {chat,calls,memory}=await cacheFixture(t);
  await memory({op:'saveNotepad',notepad:'旧记录',autoSyncNotepad:true});
  for(let i=1;i<=3;i++)await chat({text:'装备长剑'+i});
  t.mock.timers.tick(59000);
  assert.equal(calls.length,3);
  t.mock.timers.tick(1000);
  await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,4);
  assert.ok(calls[3].messages[1].content.includes('装备长剑3'));
  await chat({text:'购买金币'});
  await memory({op:'saveNotepad',notepad:'手写',autoSyncNotepad:false});
  t.mock.timers.tick(61000);
  assert.equal(calls.length,5);
  assert.equal((await memory({op:'list'})).notepad,'手写');
  await memory({op:'saveNotepad',notepad:'新的记录',autoSyncNotepad:true});
  for(let i=1;i<=6;i++)await chat({text:'获得物品'+i});
  t.mock.timers.tick(1);
  await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,12);
  assert.ok(calls[11].messages[1].content.includes('获得物品6'));
});

test('frequently edited prefix moves once without reordering arrays or sharing state',async()=>{
  const {orderedStateJson}=await import('./character-hub.js');
  const profile=new Map();
  for(let i=0;i<6;i++){
    const state=largeCardState(i);
    state.背包[0]='第'+i+'件'+state.背包[0];
    const text=orderedStateJson(state,48000,profile);
    assert.deepEqual(JSON.parse(text),state);
    assert.equal(text.indexOf('角色')<text.indexOf('背包'),i>=2);
    assert.ok(orderedStateJson(state,48000,new Map()).startsWith('{"背包"'));
    assert.ok(!JSON.stringify([...profile]).includes('背包'));
  }
});

test('dominant skill catalogue survives volatile siblings, live lore and notebook edits',async t=>{
  const lore=['当轮指令来自玩家输入<%= lastUserMessage %>','常驻甲'+'甲'.repeat(1700),'常驻乙'+'乙'.repeat(1700)];
  const {chat,calls,memory}=await cacheFixture(t,{large:true,lore});
  const skills=Array.from({length:29},(_,k)=>'剑术'+k+'剑'.repeat(995));
  const rates=[];
  let prev;
  for(const [i,v] of [0,1,1,2,3,3,4,5].entries()){
    const note='手记'.repeat(1950)+Math.floor(i/4);
    if(i%4===0)await memory({op:'saveNotepad',notepad:note});
    const state={场所:'村庄'+v,背包:{数量:v,道具:'药'.repeat(2200)},战斗回合:v,
      人物:{生命值:100-v,名字:'甲',技能列表:skills,装备:'甲'.repeat(1400)}};
    await chat({setVariables:state});
    const text='前进'+i;
    await chat({text});
    const m=calls.at(-1).messages;
    const snapshot=m[1].content.split('(stat_data)】\n')[1].split('\n')[0];
    assert.deepEqual(JSON.parse(snapshot),state);
    assert.ok(m.at(-1).content.includes('玩家输入'+text));
    assert.ok(m.at(-1).content.includes('召回'+text));
    assert.ok(m[1].content.includes(note));
    const bytes=Buffer.from(JSON.stringify(m));
    if(prev){
      let n=0;
      while(n<Math.min(prev.length,bytes.length)&&prev[n]===bytes[n])n++;
      rates.push(Math.round(n/bytes.length*1000)/10);
    }
    prev=bytes;
  }
  t.diagnostic('UTF8 prefix % '+JSON.stringify(rates));
  assert.ok(Math.min(...rates)>65);
  for(const {messages:m} of calls){
    assert.ok(m[1].content.includes('常驻甲'));
    assert.equal(JSON.stringify(m).split('常驻乙').length,2);
    assert.ok(m[1].content.indexOf('"人物"')<m[1].content.indexOf('"场所"'));
  }
});

test('conditional worldbook remains intact and live beside the current message',async t=>{
  const lore=['<% if (lastUserMessage === "开门") { %>条件开始','秘密段落'+'暗'.repeat(800)+'<% } %>','尾段规则'+'山'.repeat(600)];
  const {chat,calls}=await cacheFixture(t,{large:true,lore});
  for(const text of ['开门','关门']){
    await chat({text});
    const m=calls.at(-1).messages;
    assert.equal(m.at(-1).content.includes('秘密段落'),text==='开门');
    assert.ok(m.at(-1).content.includes('尾段规则'));
    assert.ok(!JSON.stringify(m.slice(0,-1)).includes('秘密段落'));
  }
});

test('repeated changes at the start of a dominant catalogue still trigger adaptive demotion',async()=>{
  const {orderedStateJson}=await import('./character-hub.js');
  const profile=new Map();
  for(let i=0;i<5;i++){
    const state={库存:'仓'.repeat(3000),人物:{hp:i,技能:[i+'剑'.repeat(9000)]}};
    const text=orderedStateJson(state,48000,profile);
    assert.equal(text.startsWith('{"人物"'),i<2);
    assert.deepEqual(JSON.parse(text),state);
  }
});
