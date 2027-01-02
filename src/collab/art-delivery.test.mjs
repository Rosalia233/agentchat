import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { registerHooks } from 'node:module';
import { captureArt, checkArt, readReviewImages, artOnly, routeArtReviews } from './art-delivery.js';
import { createCheckpointManager } from '../platform-collab-hermes.js';
import { evaluateCollabTests, decideCollabReviewMode } from '../platform-collab.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'art-test-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  return dir;
}

test('only new image bytes count and review rechecks digest, type and path', async t => {
  const root = await temp(t);
  const task = { files:['one.png','metadata.json','verify_image.py'] };
  const file = path.join(root,'one.png');
  const before = await captureArt(root, task);
  await fs.writeFile(file,'broken');
  assert.deepEqual((await checkArt(root,before)).invalid,['one.png']);
  await fs.writeFile(file,png);
  const result = await checkArt(root,before);
  assert.deepEqual(result.fresh,['one.png']);
  assert.deepEqual((await checkArt(root,await captureArt(root,task))).fresh,[]);
  task.artHashes = result.hashes;
  task.changedFiles = task.files;
  assert.equal(artOnly([task]),true);
  assert.equal(evaluateCollabTests([task]).status,'not-required');
  assert.equal(decideCollabReviewMode({mode:'orchestrated',taskOutputs:[{task}]}).reason,'image-task-no-probe');
  assert.equal(artOnly([task],['node --test']),false);
  assert.equal(artOnly([{...task,changedFiles:['src/app.js']}]),false);
  assert.equal(artOnly([{...task,artHashes:{}}]),false);
  assert.equal((await readReviewImages(root,[task],1024))[0].data,png.toString('base64'));
  await assert.rejects(readReviewImages(root,[task],8));
  await fs.link(file,path.join(root,'copy.png'));
  await assert.rejects(readReviewImages(root,[task],1024));
  await fs.unlink(path.join(root,'copy.png'));
  await fs.writeFile(file,'gone');
  await assert.rejects(readReviewImages(root,[task],1024));
  assert.equal((await captureArt(root,{files:['../one.png']})).get('../one.png'),false);
});

test('independent image review never assigned to writer or code-only acceptance', () => {
  const w = {assigneeId:'p',files:['one.png']};
  const r = {readOnly:true,title:'对照验收',assigneeId:'p'};
  const pool = [{id:'p'},{id:'r',name:'审查官'}];
  routeArtReviews([w,r],pool);
  assert.equal(r.assigneeId,'r');
  const code = {readOnly:true,title:'验收接口'};
  routeArtReviews([code],pool);
  assert.equal(code.artReview,undefined);
  code.files = ['server.js'];
  routeArtReviews([w,code],pool);
  assert.equal(code.artReview,undefined);
  const noSeat = {readOnly:true,title:'审图'};
  routeArtReviews([w,noSeat],[]);
  assert.equal(noSeat.artReview,true);
  assert.equal(noSeat.assigneeId,undefined);
});

test('planning checkpoint preserves only opted-in anchors and valid index', async t => {
  const dir = await temp(t);
  const root = path.join(dir,'ws');
  await fs.mkdir(path.join(root,'assets/anchors'),{recursive:true});
  const manager = createCheckpointManager(path.join(dir,'collab'));
  const room = { id:'test', workspaceDir:root };
  const base = await manager.captureWorkspaceBaselineAsync(room,'a',root);
  for (const [file,bytes] of Object.entries({'assets/anchors/a.png':png,'refs.index.json':'{"a":1}','bad.js':'oops','assets/anchors/fake.png':'bad'})) {
    await fs.writeFile(path.join(root,file),bytes);
  }
  await manager.commitWorkspaceDiffToCheckpoint(room,'a',root,base,{revertUnauthorized:true,planAssets:true});
  assert.deepEqual(await fs.readFile(path.join(root,'assets/anchors/a.png')),png);
  await fs.access(path.join(root,'refs.index.json'));
  for(const f of ['bad.js','assets/anchors/fake.png']) await assert.rejects(fs.access(path.join(root,f)));
  const second = await manager.captureWorkspaceBaselineAsync(room,'b',root);
  await fs.writeFile(path.join(root,'assets/anchors/b.png'),png);
  await manager.commitWorkspaceDiffToCheckpoint(room,'b',root,second,{revertUnauthorized:true});
  await assert.rejects(fs.access(path.join(root,'assets/anchors/b.png')));
});

test('owner and co-commander queue, rollback, storage failures, real writer and reviewer attempts', async t => {
  // Simulate just the busy state, without launching a model or binding a port.
  const hook = registerHooks({load(url,ctx,next) {
    const result = next(url,ctx);
    if (!url.endsWith('platform-collab.js?busy-test')) return result;
    return {...result,source:result.source.toString().replace('const activeRuns = new Map();',
      'const activeRuns = globalThis.testBusyRuns = new Map(); globalThis.testRestore = restoreGuidanceAttachments; globalThis.testAttempt = runSingleMemberAttempt;').replace('const executeMember = createEphemeralExecutor(', 'const executeMember = (...a) => globalThis.fakeArtModel(...a); const unusedExecutor = createEphemeralExecutor(')};
  }});
  const { createCollabRoutes } = await import('../platform-collab.js?busy-test').finally(()=>hook.deregister());
  const dataDir = await temp(t);
  const route = createCollabRoutes({dataDir,apiBots:{list:()=>[],get:()=>null},isLocal:true,
    json:(res,status,val)=>Object.assign(res,{status,val}),body:async req=>req.payload});
  t.after(()=>{delete globalThis.testBusyRuns;delete globalThis.testRestore;delete globalThis.testAttempt;delete globalThis.fakeArtModel;});
  async function post(url,payload,uid='host_1') {
    const res = {};
    await route({method:'POST',url,payload,headers:{host:'127.0.0.1'},socket:{remoteAddress:'127.0.0.1'}},res,new URL(url,'http://127.0.0.1'),{id:uid,displayName:uid});
    return res;
  }
  const create = await post('/api/collab/rooms',{name:'art',workspaceDir:dataDir,permissionMode:'workspace'});
  assert.equal(create.status,201);
  const id = create.val.room.id;
  globalThis.testBusyRuns.set(id,{runId:'busy',startedAt:Date.now()});
  const url = '/api/collab/rooms/'+id+'/run';
  assert.equal((await post(url,{prompt:'/rollback'})).status,409);
  const res = await post(url,{prompt:'next',attachments:[{name:'a.png',data:png.toString('base64')}]});
  assert.equal(res.status,202,res.val?.error);
  assert.equal(res.val.queueItem.role,'owner');
  assert.equal(res.val.queueItem.attachments[0].buffer,undefined);
  assert.deepEqual(globalThis.testRestore(res.val.queueItem.attachments)[0].buffer,png);
  const rooms = JSON.parse(await fs.readFile(path.join(dataDir,'collab/rooms.json'),'utf8'));
  assert.equal(rooms.find(r => r.id === id).commandQueue[0].attachments[0].id,res.val.queueItem.attachments[0].id);
  const cancel = await post('/api/collab/rooms/'+id+'/queue',{op:'cancel',queueId:res.val.queueItem.id});
  assert.equal(cancel.status,200);
  assert.throws(() => globalThis.testRestore(res.val.queueItem.attachments));
  const add = await post('/api/collab/rooms/'+id+'/collaborators',{userId:'friend_2',displayName:'Co',dailyRunLimit:5});
  assert.equal(add.status,200);
  const payload = {prompt:'ref',attachments:[{name:'ref.png',data:png.toString('base64')}]};
  const testRoom = route._testHooks.getRooms().find(r => r.id === id);
  testRoom.members = [{id:'agy',kind:'agy-cli',enabled:true,name:'AGY'}];
  assert.equal((await post(url,payload,'friend_2')).status,403);
  testRoom.members = [{id:'a',kind:'http-openai',enabled:true,name:'A'}];
  const queued = await post(url,payload,'friend_2');
  assert.equal(queued.status,202,queued.val?.error);
  assert.equal(queued.val.queueItem.role,'co-commander');
  assert.deepEqual(globalThis.testRestore(queued.val.queueItem.attachments)[0].buffer,png);
  assert.equal((await post('/api/collab/rooms/'+id+'/queue',{op:'cancel',queueId:queued.val.queueItem.id},'friend_2')).status,200);
  const sync = (await import('node:fs')).default;
  const original = sync.writeFileSync;
  const folder = path.join(dataDir,'collab/attachments');
  const prior = await fs.readdir(folder);
  try {
    sync.writeFileSync = function(file,...args) {
      if (String(file).startsWith(path.join(dataDir,'collab','rooms.json.'))) throw new Error('test full disk');
      return original.call(this,file,...args);
    };
    assert.equal((await post(url,payload)).status,500);
    assert.deepEqual(await fs.readdir(folder),prior);
  } finally { sync.writeFileSync = original; }
  globalThis.testBusyRuns.clear();

  const ws = path.join(dataDir,'review');
  await fs.mkdir(ws);
  const writer = {id:'draw',assigneeId:'author',files:['one.png']};
  const before = await captureArt(ws,writer);
  await fs.writeFile(path.join(ws,'one.png'),png);
  writer.artHashes = (await checkArt(ws,before)).hashes;
  const args = {
    room:{id,workspaceDir:ws,tasks:[writer],permissionMode:'workspace',members:[],messages:[]},
    task:{id:'check',title:'审图',readOnly:true,artReview:true,isReviewTask:true},
    member:{id:'reviewer',role:'reviewer',kind:'http-openai',supportsImages:true},
    userPrompt:{fixedBlocks:['原验收标准'],optionalBlocks:[{text:'执行台账'}]},
    runId:'review',systemPrompt:'review',signal:new AbortController().signal,
    taskMsg:{},delta:{update(){},updateMeta(){}},allowTools:false
  };
  let calls = 0;
  globalThis.fakeArtModel = async (room,member,sys,user,opts) => {
    calls++;
    assert.equal(user.fixedBlocks[0],'原验收标准');
    assert.match(user.fixedBlocks.at(-1),/one\.png/);
    assert.deepEqual(user.optionalBlocks,args.userPrompt.optionalBlocks);
    assert.equal(opts.permissionModeOverride,'readonly');
    assert.equal(opts.allowTools,false);
    assert.deepEqual(opts.attachmentsOverride[0].buffer,png);
    return {text:'VERDICT: PASS'};
  };
  await globalThis.testAttempt(args);
  await assert.rejects(globalThis.testAttempt({...args,member:{...args.member,id:'author'}}),/独立审查席/);
  await fs.unlink(path.join(ws,'one.png'));
  await assert.rejects(globalThis.testAttempt(args),/成品已变化/);
  assert.equal(calls,1);

  const writeArgs = {...args,allowTools:true,member:{id:'author',kind:'http-openai',role:'worker'},
    task:{id:'generate',title:'生成图',files:['out.png'],assigneeId:'author'}};
  globalThis.fakeArtModel = async () => ({text:'图片已完成'});
  await assert.rejects(globalThis.testAttempt(writeArgs),e => e.collabDeliveryGateCode === 'missing_image_artifact');
  globalThis.fakeArtModel = async () => {
    await fs.writeFile(path.join(ws,'out.png'),png);
    return {text:'已生成 out.png',toolCalls:1};
  };
  await globalThis.testAttempt(writeArgs);
  assert.ok(writeArgs.task.changedFiles.includes('out.png'));
  assert.equal(writeArgs.task.artAuthorId,'author');
  await assert.rejects(globalThis.testAttempt(writeArgs),e => e.collabDeliveryGateCode === 'missing_image_artifact');
});
