import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMUNITY_ENHANCERS, communityPatch, evaluateEnhancersAgainstInventory } from './base-catalog.js';
import { compileWorkflowGraph, validateWorkflowGraph } from './workflow-engine.js';

const inventory={loras:[],upscalers:[],hasDiskScan:true};
for(const item of COMMUNITY_ENHANCERS){
  for(const file of item.files)inventory[file.inventoryKey].push('社区/'+file.filename);
}
const {items}=evaluateEnhancersAgainstInventory(inventory,{});
function preset(id){
  const wan=id.startsWith('wan');
  const loaderFamily=id.startsWith('wan22')?'wan22_moe_video':wan?'wan_video':id.startsWith('flux')?'flux':'sdxl';
  return {kind:wan?'video':'image',mode:'preset',loaderFamily,presetId:loaderFamily==='flux'?'flux-gguf':id,
    baseModels:loaderFamily==='wan_video'?{unet:'Wan2.1-I2V-14B-480P.gguf'}:{},
    params:{seed:13,steps:20,inputImage:id.includes('t2v')?'':'first.png'},loras:[]};
}
for(const item of items)test('community graph '+item.id,()=>{
  const wf=preset(item.id);
  const patch=communityPatch(wf,item);
  assert.ok(patch);
  const active={...wf,...patch,params:{...wf.params,...patch.params},baseModels:{...wf.baseModels,...patch.baseModels}};
  const {graph}=compileWorkflowGraph(active,{inventory});
  const nodes=Object.values(graph);
  for(const f of item.fileChecks){
    assert.ok(nodes.some(n=>[n.inputs?.lora_name,n.inputs?.model_name].includes(f.matchedFile)),f.matchedFile);
  }
  assert.equal(communityPatch(wf,{...item,installed:false}),null);
  if(item.category==='upscale'){
    const save=nodes.find(n=>n.class_type==='SaveImage');
    const scale=graph[save.inputs.images[0]];
    assert.equal(scale.inputs.scale_by,0.5);
    assert.equal(graph[scale.inputs.image[0]].class_type,'ImageUpscaleWithModel');
    assert.equal(communityPatch(preset('wan22'),item).params.videoUpscaler,item.fileChecks[0].matchedFile);
    assert.ok(validateWorkflowGraph(graph,{inventory:{...inventory,upscalers:[]}}).missingModels.some(m=>m.slot==='upscalers'));
  }else{
    assert.equal(communityPatch({...wf,mode:'raw'},item),null);
    if(patch.loras)assert.equal(communityPatch(active,item).loras.length,1);
  }
});
test('raw native scale preserves inputs, disabled and invalid selections',()=>{
  const rawGraph={1:{class_type:'LoadImage',inputs:{image:'a.png'}},2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'abc'}}};
  const wf={mode:'raw',kind:'image',rawGraph,params:{imageUpscaler:'4x-UltraSharp.safetensors'}};
  const {graph}=compileWorkflowGraph(wf);
  assert.equal(graph[graph[2].inputs.images[0]].class_type,'ImageUpscaleWithModel');
  assert.deepEqual(rawGraph[2].inputs.images,['1',0]);
  assert.deepEqual(compileWorkflowGraph({...wf,params:{}}).graph,rawGraph);
  assert.throws(()=>compileWorkflowGraph({...wf,rawGraph:graph}),/已有超分/);
  assert.throws(()=>compileWorkflowGraph({...wf,params:{imageUpscaler:'../a'}}),/路径/);
});
test('community guard excludes mismatched families, keeps character and switches acceleration',()=>{
  const get=id=>items.find(e=>e.id===id);
  const wf=preset('sdxl');
  wf.loras=[{name:'my-character',enabled:true}];
  Object.assign(wf,communityPatch(wf,get('sdxl-dmd2-4step')));
  const patch=communityPatch(wf,get('sdxl-hypersd-8step'));
  assert.deepEqual(patch.loras.map(l=>l.enabled),[true,false,true]);
  assert.equal(communityPatch(wf,get('flux-turbo-8step')),null);
  assert.equal(communityPatch(preset('wan22-t2v'),get('wan22-i2v-lightx2v')),null);
  assert.equal(communityPatch(preset('wan22-t2v'),get('wan22-svi2-pro')),null);
});

test('explicit UltraSharp wins over AnimeSharp in tiered redraw without double upscaling',()=>{
  const model='社区/4x-UltraSharp.safetensors';
  for(const tier of ['2k','4k','8k']){
    const wf={...preset('sdxl'),loaderFamily:'anima',params:{upscaleTier:tier,imageUpscaler:model,imageUpscalerHalf:true}};
    const nodes=Object.values(compileWorkflowGraph(wf,{inventory}).graph);
    assert.equal(nodes.filter(n=>n.class_type==='ImageUpscaleWithModel').length,1);
    assert.equal(nodes.find(n=>n.class_type==='UpscaleModelLoader').inputs.model_name,model);
    assert.equal(nodes.some(n=>n.class_type==='ImageScaleBy'),false);
  }
});
