import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BASE_MODEL_CATALOG, VRAM_TIER_DEFS, describeMissingModel, matchCatalogToEnvironment,
  resolveCatalogDownloadSpecs, COMMUNITY_ENHANCERS, evaluateEnhancersAgainstInventory,
} from './base-catalog.js';
import { buildPresetWorkflow, validateWorkflowGraph } from './workflow-engine.js';
import { buildInventory } from './comfy-client.js';
import { createComfyStudioManager } from './studio-manager.js';

test('every preset and VRAM tier resolves exactly the files requested by its workflow', () => {
  const hardware = { vramTier: 'low_vram' };
  let checked = 0;
  for (const {id: tier} of VRAM_TIER_DEFS) for (const preset of BASE_MODEL_CATALOG) {
    const inventory = { hasDiskScan:true, ggufSupported:true, customNodes:[] };
    const wf = buildPresetWorkflow(preset.id, { hardware, inventory, overrides:{ vramTier:tier } });
    assert.equal(wf.vramTier, tier);
    const missing = validateWorkflowGraph(wf.graph, {inventory}).missingModels;
    const specs = resolveCatalogDownloadSpecs(preset.id,tier);
    for (const m of missing) {
      assert.ok(m.download, preset.id + ' ' + m.file);
      const {presetId, tier: t, slot} = m.download;
      const [spec] = resolveCatalogDownloadSpecs(presetId,t,[slot]);
      assert.equal(spec.filename,m.file);
      assert.equal(spec.sha256,specs.find(x=>x.filename===m.file)?.sha256);
      checked++;
    }
    for (const spec of specs) {
      const key = ({unet:'unets',diffusion_models:'diffusionModels',text_encoders:'clips',clip:'clips',vae:'vaes'})[spec.targetSubdir] || spec.targetSubdir;
      (inventory[key] ??= []).push(spec.filename);
    }
    const card = matchCatalogToEnvironment(hardware, inventory, {tier}).items.find(c=>c.id===preset.id);
    assert.ok(card.assetChecks.every(a=>a.found),preset.id+' '+tier);
    assert.deepEqual(validateWorkflowGraph(wf.graph,{inventory}).missingModels,[]);
  }
  assert.ok(checked>=492);
  const inventory = {};
  for (const entry of COMMUNITY_ENHANCERS) for (const f of entry.files) (inventory[f.inventoryKey] ??= []).push(f.filename);
  assert.ok(evaluateEnhancersAgainstInventory(inventory,hardware).items.every(item=>item.installedStatus==='ready'));
});

test('raw graph missing files are matched by exact filename and loader family only',()=>{
  const name='qwen-image-Q6_K.gguf';
  const graph={
    1:{class_type:'UnetLoaderGGUF',inputs:{unet_name:name}},
    2:{class_type:'DualCLIPLoaderGGUF',inputs:{clip_name1:'clip-A.gguf',clip_name2:['1',0]}},
    3:{class_type:'UpscaleModelLoader',inputs:{model_name:'unknown.pth'}},
    4:{class_type:'ControlNetLoader',inputs:{control_net_name:'guide.safetensors'}},
    5:{class_type:'TripleCLIPLoader',inputs:{clip_name3:'t5-test.safetensors'}},
  };
  const inventory=buildInventory({objectInfo:{
    TripleCLIPLoader:{input:{required:{clip_name3:[['t5-test.safetensors']]}}},
  }});
  const missing=validateWorkflowGraph(graph,{inventory}).missingModels;
  assert.deepEqual(missing.map(m=>m.slot),['unets','clips','upscalers','controlnets']);
  assert.equal(missing[0].download.tier,'high_vram');
  assert.equal(missing[1].download,undefined);
  assert.equal(missing[2].targetDir,'models/upscale_models');
  assert.equal(describeMissingModel('loras',name).download,undefined);
  for(const input of ['../'+name,'user/'+name,'https://invalid/'+name,name+'.bak']) {
    assert.equal(describeMissingModel('unets',input).download,undefined);
  }
});

test('standalone model directory rescan clears stale missing-file reports without editing workflows',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'模型 目录-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:4}));
  const models=path.join(dir,'models');
  await fs.mkdir(path.join(models,'unet'),{recursive:true});
  const manager=createComfyStudioManager({
    dataDir:dir,detectComfyDirFn:()=>'',comfyClientFactory:()=>({health:async()=>({online:false})}),
    hardwareProfiler:async()=>({vramTier:'mid_vram',warnings:[]}),
  });
  t.after(()=>manager.dispose());
  async function call(part,body,local=true){
    let reply;
    await manager.handleRoute({method:part==='config'?'PUT':body?'POST':'GET',headers:{}},{},new URL('http://127.0.0.1/api/collab/comfy/'+part),'one',{
      isLocal:local,body:async()=>body,json:(_,status,data)=>{reply={status,data};},
    });
    return reply;
  }
  assert.equal((await call('config',{comfyModelsDir:models})).status,200);
  const created=await call('workflows/from-preset',{presetId:'qwen-image',overrides:{vramTier:'high_vram'}});
  assert.equal(created.status,201);
  const before=created.data.workflow;
  assert.ok(before.lastValidation.missingModels.some(m=>m.file==='qwen-image-Q6_K.gguf' && m.download));
  assert.equal((await call('downloads',{presetId:'qwen-image',tier:'high_vram',slots:['unet']},false)).status,403);
  for(const spec of resolveCatalogDownloadSpecs('qwen-image','high_vram')){
    const sub=path.join(models,spec.targetSubdir);
    await fs.mkdir(sub,{recursive:true});
    await fs.writeFile(path.join(sub,spec.filename),'only a filename fixture');
  }
  const result=await call('bootstrap?refresh=1');
  assert.equal(result.status,200);
  const after=result.data.workflows.find(w=>w.id===before.id);
  assert.deepEqual(after.lastValidation.missingModels,[]);
  assert.equal(after.revision,before.revision);
  assert.deepEqual(after.params,before.params);
});
