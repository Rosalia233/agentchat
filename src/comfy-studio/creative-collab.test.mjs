import test from 'node:test';
import assert from 'node:assert/strict';
import { COMFY_ACTION_PROTOCOL, planComfyAction } from './creative-collab.js';

const baseWf = {
  id: 'wf_test',
  name: 'Test Workflow',
  mode: 'template',
  params: { positive: 'old prompt', negative: 'bad hands', width: 1024, height: 1536, steps: 12, cfg: 4.5 },
  loras: [
    { name: 'abby.safetensors', enabled: true, strengthModel: 0.8, strengthClip: 0.8, triggerWords: 'abby' },
    { name: 'luruka.safetensors', enabled: true, strengthModel: 0.8, strengthClip: 0.8, triggerWords: '1uruka' },
    { name: 'whitetoes.safetensors', enabled: true, strengthModel: 0.7, strengthClip: 0.7, triggerWords: '@whitetoes' },
    { name: 'refstyle.safetensors', enabled: true, strengthModel: 0.6, strengthClip: 0.6, triggerWords: 'refstyle' },
  ],
};

const loraMetaList = [
  { name: 'abby.safetensors', category: 'character', triggerWords: 'abby', appearance: 'blue hair, blue eyes, twintails, small horns' },
  { name: 'luruka.safetensors', category: 'character', triggerWords: '1uruka', appearance: 'silver hair, blue eyes, halo, white dress' },
  { name: 'whitetoes.safetensors', category: 'style', triggerWords: '@whitetoes', appearance: 'thick white stockings, smooth feet, white socks' },
  { name: 'refstyle.safetensors', category: 'style', triggerWords: 'refstyle', appearance: 'flat anime shading, cel shading' },
];

const inventory = {
  loras: loraMetaList.map((m) => ({ name: m.name, relPath: m.name })),
};

test('COMFY_ACTION_PROTOCOL is universal and contains no owner-private tokens or duplicate rules', () => {
  assert.doesNotMatch(COMFY_ACTION_PROTOCOL, /\babby\b|afu \(silver Palace\)|\b1uruka\b|厚白丝|3b-old|机主固定偏好/i);
  assert.ok(COMFY_ACTION_PROTOCOL.length < 2200, `protocol too bloated: ${COMFY_ACTION_PROTOCOL.length}`);
});

test('4z autofill only fills category=character triggers and never injects style/texture cards', () => {
  const planStyleOnly = planComfyAction(
    baseWf,
    { params: { positive: '1girl, thick white stockings, smooth feet, white socks, solo' } },
    { inventory, loraMetaList, userText: '画一张白丝女孩' },
  );
  assert.equal(planStyleOnly.patchInput.params.positive.includes('@whitetoes'), false);

  const planCharMissingTrig = planComfyAction(
    baseWf,
    { params: { positive: '1girl, blue hair, small horns, twintails, smiling' } },
    { inventory, loraMetaList, userText: '画一张阿比' },
  );
  assert.match(planCharMissingTrig.runOverrides.positive, /^abby,/i);
  assert.equal(planCharMissingTrig.patchInput.params,undefined);
  assert.equal(planCharMissingTrig.hasRun,true);
});

test('4a multi-character split: does not split char+style, preserves shared traits, and clears empty patchInput.params', () => {
  const single = planComfyAction(
    baseWf,
    { params: { positive: 'abby, blue hair, @whitetoes, thick white stockings' }, runWorkflow: true },
    { inventory, loraMetaList, userText: '来张白丝阿比' },
  );
  assert.equal(Boolean(single.runOverrides?.batchItems), false);
  assert.equal(single.hasMutation, false);
  assert.equal(single.runOverrides.positive,'abby, blue hair, @whitetoes, thick white stockings');
  assert.equal(single.patchInput.params,undefined);

  const split = planComfyAction(
    baseWf,
    { params: { positive: 'abby, blue hair, blue eyes, small horns, 1uruka, silver hair, halo, white dress' }, runWorkflow: true },
    { inventory, loraMetaList, userText: '阿比和璐璐卡各出一张' },
  );
  assert.equal(split.runOverrides?.batchItems?.length, 2);
  const abbyItem = split.runOverrides.batchItems.find((x) => /abby/i.test(x.label));
  const lurukaItem = split.runOverrides.batchItems.find((x) => /luruka/i.test(x.label));
  assert.ok(abbyItem && lurukaItem);
  assert.match(abbyItem.positive, /blue eyes/i, 'shared trait blue eyes must be preserved for abby');
  assert.doesNotMatch(abbyItem.positive, /\b1uruka\b|silver hair|halo/i);
  assert.match(lurukaItem.positive, /blue eyes/i, 'shared trait blue eyes must be preserved for luruka');
  assert.doesNotMatch(lurukaItem.positive, /\babby\b|blue hair|small horns/i);
  assert.equal(split.patchInput.params, undefined);
  assert.equal(split.hasMutation, false);
});

test('LoRA intent lock blocks unrequested edits but allows explicit weight adjustments', () => {
  const locked = planComfyAction(
    baseWf,
    { loras: [{ action: 'set_strength', name: 'abby.safetensors', strength: 0.5 }] },
    { inventory, loraMetaList, userText: '把背景改成海边' },
  );
  assert.equal(locked.hasMutation, false);
  assert.ok(locked.ignored.some((x) => x.type === 'lora'));

  const allowed = planComfyAction(
    baseWf,
    { loras: [{ action: 'set_strength', name: 'abby.safetensors', strength: 0.6 }] },
    { inventory, loraMetaList, userText: '把阿比调低到 0.6' },
  );
  assert.equal(allowed.hasMutation, true);
  assert.equal(allowed.patchInput.loras.find((l) => l.name === 'abby.safetensors')?.strengthModel, 0.6);
});

test('4b batchRun autofills missing character trigger on every item when user names character alias', () => {
  const wf = {
    id: 'wf_batch_char',
    name: 'Anima',
    params: { positive: '1uruka, fox ears', negative: '' },
    loras: [
      { name: 'afu.safetensors', enabled: true, strengthModel: 0.8 },
      { name: 'whitetoes.safetensors', enabled: true, strengthModel: 0.8 },
    ],
  };
  const loraMetaList2 = [
    { name: 'afu.safetensors', category: 'character', aliases: '阿芙', triggerWords: 'afu', appearance: 'pink hair, blue eyes, maid dress' },
    { name: 'whitetoes.safetensors', category: 'style', aliases: '白丝', triggerWords: '@whitetoes', appearance: '' },
  ];
  const inv2 = { loras: loraMetaList2.map((m) => ({ name: m.name, relPath: m.name })) };
  const res = planComfyAction(wf, {
    summary: '批量出 2 张阿芙白丝特写',
    batchRun: {
      items: [
        { label: '坐姿翘腿', positive: '@whitetoes, thick white stockings, sitting on chair' },
        { label: '跪坐特写', positive: '@whitetoes, thick white stockings, kneeling on carpet' },
      ],
    },
  }, { inventory: inv2, loraMetaList: loraMetaList2, userText: '来点阿芙的图，我想看白丝特写' });
  assert.equal(res.hasRun, true);
  assert.equal(res.runOverrides.batchItems.length, 2);
  assert.ok(res.runOverrides.batchItems[0].positive.startsWith('afu, '), 'item 0 should prepend afu');
  assert.ok(res.runOverrides.batchItems[1].positive.startsWith('afu, '), 'item 1 should prepend afu');
});

test('named draw removes stale weighted or repeated tags even if only the wrong trigger survived',()=>{
  const metadata=loraMetaList.map(m=>m.name==='abby.safetensors'?{...m,aliases:'阿比'}:m);
  for(const positive of ['(1uruka:1.1), silver hair, blue eyes, halo, halo, smile','abby, (1uruka:1.1), silver hair, blue eyes, smile']){
    const input={params:{positive,negative:'blur'},runWorkflow:true};
    const plan=planComfyAction(baseWf,input,{inventory,loraMetaList:metadata,userText:'画一张阿比'});
    assert.equal(input.params.positive,positive);
    assert.equal(plan.hasMutation,false);
    assert.equal(plan.runOverrides.batchItems,undefined);
    assert.match(plan.runOverrides.positive,/abby.*blue eyes.*smile/);
    assert.doesNotMatch(plan.runOverrides.positive,/halo|silver hair|1uruka|:1\.1/);
    assert.equal(plan.runOverrides.negative,'blur');
  }
});
test('explicit prompt persistence and group draws stay available',()=>{
  const positive='abby, blue eyes';
  const plan=planComfyAction(baseWf,{params:{positive},runWorkflow:true},{inventory,loraMetaList,userText:'画 abby 并保存为默认'});
  assert.equal(plan.patchInput.params.positive,positive);
  assert.equal(plan.hasMutation,true);
  const group=planComfyAction(baseWf,{params:{positive:'abby, 1uruka, smile'},runWorkflow:true},{inventory,loraMetaList,userText:'abby 和朋友同框'});
  assert.equal(group.runOverrides.batchItems,undefined);
  assert.match(group.runOverrides.positive,/abby, 1uruka/);
});
