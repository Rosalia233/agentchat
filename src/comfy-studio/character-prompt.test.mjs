import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createComfyStudioManager } from './studio-manager.js';
import { applyFixedCharacterPrompts, applyFixedCharacterNegative, composeCharacterPromptInjection, listLoras, selectWorkflowLorasForExecution, updateLoraMeta } from './lora-manager.js';
import { planComfyAction } from './creative-collab.js';

test('card prompts persist across workflows, trigger only on selection and leave other metadata intact',async t=>{
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),'ac-role-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true,maxRetries:4}));
  const manager=createComfyStudioManager({dataDir,detectComfyDirFn:()=>'',comfyClientFactory:()=>({})});
  t.after(()=>manager.dispose());
  const name='cards/星光.safetensors';
  const other='B/星光.safetensors';
  const fixedPrompt='blue ribbon, (soft light, warm colors:1.2)，Blue Ribbon\nsky';
  async function patch(value,local=true) {
    let reply;
    await manager.handleRoute({method:'PATCH',headers:{}},{},new URL('http://127.0.0.1/api/collab/comfy/loras/meta'),'user',{
      isLocal:local,body:async()=>({loraName:name,fixedPrompt:value}),json:(_,status,data)=>{reply={status,data};},
    });
    return reply;
  }
  updateLoraMeta({dataDir,loraName:name,category:'character',aliases:'星光',triggerWords:'starlight',appearance:'short hair',family:'sdxl',notes:'保留',recommendedStrength:0.46});
  updateLoraMeta({dataDir,loraName:other,category:'character',aliases:'小雨',triggerWords:'drizzle',fixedPrompt:'raincoat'});
  assert.equal((await patch(fixedPrompt,false)).status,403);
  assert.equal((await patch(fixedPrompt)).status,200);
  updateLoraMeta({dataDir,loraName:name,aliases:'星光, 小星'});
  const list=listLoras({dataDir,inventory:{loras:[name,other]}});
  const card=list.items.find(c=>c.name===name);
  assert.equal(card.fixedPrompt,fixedPrompt);
  assert.equal(card.appearance,'short hair');
  assert.equal(card.notes,'保留');
  assert.equal(card.recommendedStrength,0.46);
  const render=(positive,hint,enabled=true)=>{
    const workflow={loras:[{name,enabled},{name:other}]};
    const sel=selectWorkflowLorasForExecution({workflow,dataDir,promptTexts:[positive,hint]});
    return applyFixedCharacterPrompts(positive,sel.matchedCharacters);
  };
  assert.equal(render('sunset','小星'),'sunset','wrong base model family must not inject');
  updateLoraMeta({dataDir,loraName:name,family:'anima'});
  const expected='(soft light, warm colors:1.2), sky, blue ribbon, sunset';
  assert.equal(render('blue ribbon, sunset','小星'),expected);
  assert.equal(render(expected,'小星'),expected);
  assert.equal(render('sunset','小雨'),'raincoat, sunset');
  assert.equal(render('sunset','小星',false),'sunset');
  assert.equal(render('blue ribbon, sky',''),'blue ribbon, sky');
  assert.throws(()=>updateLoraMeta({dataDir,loraName:name,fixedPrompt:'x'.repeat(4001)}),/4000/);
  assert.equal((await patch('')).data.meta.fixedPrompt,'');
  assert.equal(render('sky','星光'),'sky');
});

test('comfy-action loraMeta plans and applies character fixedPrompt via applyComfyActionWithLock', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ac-role-action-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  const manager = createComfyStudioManager({ dataDir, detectComfyDirFn: () => '', comfyClientFactory: () => ({ health: async () => ({ online: false }) }) });
  t.after(() => manager.dispose());
  const loraName = 'agentchat-external/gratia_sp_anima_v1.safetensors';
  updateLoraMeta({ dataDir, loraName, category: 'character', aliases: '肥兔子, 库拉蒂', triggerWords: 'gratiasp', family: 'anima' });
  const created = await manager.createWorkflowFromPreset('owner1', {
    presetId: 'anima-turbo-gguf',
    name: 'Anima Test',
    loras: [{ name: loraName, enabled: true, strengthModel: 1.0, strengthClip: 1.0 }],
    params: { positive: 'gratiasp, 1girl' },
  });
  const wf = created.workflow || created;
  const planned = planComfyAction(wf, {
    summary: '固定库拉蒂微调词',
    loraMeta: [{ name: 'gratia_sp_anima_v1.safetensors', fixedPrompt: 'huge breasts, white thighhighs', fixedNegative: 'ponytail, see-through' }],
  }, { inventory: { loras: [loraName] }, userText: '帮我把这版固定到库拉蒂角色卡里' });
  assert.equal(planned.hasMutation, true);
  assert.equal(planned.risk, 'low');
  assert.deepEqual(planned.patchInput.loraMetaUpdates, [{ loraName, fixedPrompt: 'huge breasts, white thighhighs', fixedNegative: 'ponytail, see-through' }]);

  const applied = await manager.applyComfyActionWithLock('owner1', wf.id, { patchInput: planned.patchInput });
  assert.equal(applied.ok, true);
  const listed = listLoras({ dataDir, inventory: { loras: [loraName] } });
  assert.equal(listed.items[0].fixedPrompt, 'huge breasts, white thighhighs');
  assert.equal(listed.items[0].fixedNegative, 'ponytail, see-through');

  // Golden order: framing + trigger stay ahead of fixedPrompt and missing appearance
  const composed = composeCharacterPromptInjection('full body, wide shot, gratiasp, standing in palace', {
    missingTriggers: [],
    missingAppearance: ['blue necktie', 'white waist cape'],
    matchedCharacters: [{ triggerWords: 'gratiasp', fixedPrompt: 'huge breasts, white thighhighs', fixedNegative: 'ponytail, see-through' }],
  });
  assert.equal(composed, 'full body, wide shot, gratiasp, huge breasts, white thighhighs, blue necktie, white waist cape, standing in palace');

  const neg = applyFixedCharacterNegative('worst quality, ponytail', [{ fixedNegative: 'ponytail, see-through' }]);
  assert.equal(neg, 'worst quality, ponytail, see-through');

  const clearPlan = planComfyAction(wf, {
    loraMeta: [{ name: loraName, fixedPrompt: '', fixedNegative: '' }],
  }, { inventory: { loras: [loraName] }, userText: '清空库拉蒂固定词' });
  const cleared = await manager.applyComfyActionWithLock('owner1', wf.id, { patchInput: clearPlan.patchInput });
  assert.equal(cleared.ok, true);
  assert.equal(listLoras({ dataDir, inventory: { loras: [loraName] } }).items[0].fixedPrompt, '');
  assert.equal(listLoras({ dataDir, inventory: { loras: [loraName] } }).items[0].fixedNegative, '');
});
