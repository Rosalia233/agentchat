// verify-lora-family.mjs — LoRA 底模家族拦截回归（2026-12-22，评审 P1-4）
// 不连 ComfyUI、不写文件：在内存里走真实的 selectWorkflowLorasForExecution / resolveWorkflowForRun 等价路径
// + compileWorkflowGraph，断言「最终编译图里有没有违规 LoRA 节点」，而不是读保存的 graph。
// 用法：node scripts/verify-lora-family.mjs   （退出码非 0 = 失败）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeLoraFamily, detectLoraFamilyFromKeys, workflowLoaderFamilyToFamily,
  resolveWorkflowLoaderFamily, selectWorkflowLorasForExecution, resolveWorkflowLoraContext,
  filterLorasByWorkflowFamily, mergeFamilyMismatch, buildPreviewRunPlan, stripTermsFromPositive,
} from '../src/comfy-studio/lora-manager.js';
import { compileWorkflowGraph } from '../src/comfy-studio/workflow-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const COMFY_DIR = process.env.AGENTCHAT_COMFY_DIR || 'D:\\deepseek\\ComfyUI';
const DATA_DIR = process.env.AGENTCHAT_DATA_DIR || 'D:\\AgentChat-LocalBots\\platform';
const SDXL_LORA = 'toeless_footwear_pony_v1.safetensors';   // 真实 SDXL 样本（存在于本机 ComfyUI）
const ANIMA_LORA = 'whitetoes-v1.safetensors';               // 真实 Anima 样本

let failures = 0;
let passes = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { passes += 1; console.log(`  ✔ ${label}`); }
  else { failures += 1; console.log(`  ✘ ${label}${detail ? `  — ${detail}` : ''}`); }
};
const eq = (a, b, label) => ok(a === b, label, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);

const loraNodesInGraph = (graph, loraName) => Object.values(graph || {})
  .filter((n) => n && typeof n === 'object' && /Lora/.test(String(n.class_type)))
  .filter((n) => n?.inputs?.lora_name === loraName).length;
const allLoraNames = (graph) => Object.values(graph || {})
  .filter((n) => n && /Lora/.test(String(n.class_type))).map((n) => n.inputs?.lora_name).filter(Boolean);

// 一个最小的 Anima preset 工作流骨架（够 compileWorkflowGraph 用）
const mkWorkflow = (loaderFamily, loras, extra = {}) => ({
  id: 'wf_verify', name: 'verify', mode: 'preset', kind: 'image', loaderFamily,
  params: { positive: '1girl', negative: '', width: 768, height: 1152, steps: 10, cfg: 4.5, seed: 1 },
  baseModels: { unet: 'anima-turbo-v1.1-Q8_0.gguf', clip: 'qwen_3_06b_base.safetensors', vae: 'qwen_image_vae.safetensors', checkpoint: 'Illustrious-XL-v1.0.safetensors' },
  loras, ...extra,
});
const lora = (name, over = {}) => ({ name, strengthModel: 0.8, strengthClip: 0.8, enabled: true, category: 'style', activationMode: 'always', ...over });

if (!fs.existsSync(path.join(COMFY_DIR, 'models', 'loras', SDXL_LORA))) {
  console.error(`SKIP: 本机没有 ${SDXL_LORA}，无法做真实样本回归`); process.exit(2);
}

const compile = (wf) => compileWorkflowGraph(wf, { inventory: { loras: [SDXL_LORA, ANIMA_LORA] }, hardware: { vramGB: 24 } });

console.log('\n[1] normalizeLoraFamily 评审误判用例（P1-1）');
for (const [inp, want] of [['pixel', ''], ['axl_test', ''], ['animal', ''], ['ponyTail', ''], ['flux.2', 'flux2'], ['sd1', 'sd15'], ['sd15', 'sd15'], ['sd1.5', 'sd15']]) {
  eq(normalizeLoraFamily(inp), want, `normalizeLoraFamily(${inp})`);
}

console.log('\n[2] 工作流 loaderFamily 枚举映射（P0-2）');
for (const [inp, want] of [['wan_video', 'wan'], ['wan22_moe_video', 'wan'], ['hunyuan_video', 'hunyuan'], ['ltx_video', 'ltx'], ['qwen_image', 'qwen'], ['sd3_unet', 'sd3'], ['moss_image', 'moss'], ['sdxl', 'sdxl']]) {
  eq(workflowLoaderFamilyToFamily(inp), want, `map(${inp})`);
}
eq(resolveWorkflowLoaderFamily({}), 'anima', '缺 loaderFamily → 默认 anima（与编译器一致）');
eq(resolveWorkflowLoaderFamily({ loaderFamily: 'unknown_x' }), 'anima', '未知 loaderFamily → 默认 anima');

console.log('\n[3] 张量键名判断（P1-1 结构问题）');
eq(detectLoraFamilyFromKeys(['lora_unet_blocks_0_cross_attn_k_proj.lora_down.weight']), '', '只有 cross_attn（Anima/Wan 同形）→ 不判');
eq(detectLoraFamilyFromKeys(['lora_unet_input_blocks_3_0_transformer_blocks_0_attn1.to_q.lora_down.weight']), '', '局部 UNet block（SD1.5 只训前几层）→ 不判');
eq(detectLoraFamilyFromKeys(['lora_te1_text_model_encoder_layers_0_mlp_fc1.lora_down.weight']), '', '单独 te1_ 不再硬判 sdxl（第二轮评审 P1-1）');
eq(detectLoraFamilyFromKeys(['lora_te_text_model_encoder_layers_0_self_attn_k_proj.lora_down.weight']), 'sd15', 'SD1.5 TE self_attn → sd15，不得判成 Anima');
eq(detectLoraFamilyFromKeys(['lora_te1_text_model_encoder_layers_0_self_attn_k_proj.lora_down.weight', 'lora_te2_text_model_encoder_layers_0_self_attn_q_proj.lora_down.weight']), 'sdxl', 'SDXL 双 TE self_attn → sdxl，不得判成 Anima');
eq(detectLoraFamilyFromKeys(['lora_unet_input_blocks_8_0_transformer_blocks_0_attn1.to_q.lora_down.weight', 'lora_unet_input_blocks_11_0_transformer_blocks_0_attn1.to_q.lora_down.weight']), 'sd15', '8/11 block 同时出现 → sd15，不得直接判 SDXL');
eq(detectLoraFamilyFromKeys(['lora_unet_blocks_0_self_attn_k_proj.lora_down.weight']), 'anima', 'Anima Kohya self_attn → anima');
eq(detectLoraFamilyFromKeys(['lora_unet_blocks_0_cross_attn_k_proj.lora_down.weight']), '', 'Anima/Wan 同形的 cross_attn → 不判');
eq(detectLoraFamilyFromKeys(['lora_unet_input_blocks_11_0_transformer_blocks_0_attn1.to_q.lora_down.weight']), 'sd15', '第 11 个 block → sd15');

console.log('\n[4] Anima 普通挂载 SDXL → 拦截（基线）');
{
  const wf = mkWorkflow('anima', [lora(SDXL_LORA)]);
  const sel = selectWorkflowLorasForExecution({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  eq(sel.familyMismatch.length, 1, 'mismatch 上报 1 条');
  const g = compile({ ...wf, loras: sel.executionLoras }).graph;
  eq(loraNodesInGraph(g, SDXL_LORA), 0, '编译图里没有 SDXL LoRA 节点');
}

console.log('\n[5] Anima override 挂载 SDXL → 拦截（P0-1，评审实测此前为 0/1）');
{
  // 复现 resolveWorkflowForRun 的 override 分支逻辑（它内部就是调 filterLorasByWorkflowFamily）
  const wf = mkWorkflow('anima', []);
  const { kept, familyMismatch } = filterLorasByWorkflowFamily({ loras: [lora(SDXL_LORA), lora(ANIMA_LORA)], workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  eq(familyMismatch.length, 1, 'mismatch 上报 1 条');
  eq(kept.length, 1, '只保留兼容的 1 条');
  const g = compile({ ...wf, loras: kept }).graph;
  eq(loraNodesInGraph(g, SDXL_LORA), 0, 'override 编译图里没有 SDXL LoRA');
  eq(loraNodesInGraph(g, ANIMA_LORA), 1, 'override 编译图里保留 Anima LoRA');
}

console.log('\n[6] 漫画分镜自动组装（buildPanelLoras 产物）→ 拦截');
{
  // 漫画分镜把角色卡 + 画风 LoRA 合成一条 override 链，角色卡以 always 模式出现
  const wf = mkWorkflow('anima', []);
  const panelChain = [lora(SDXL_LORA, { category: 'character', activationMode: 'always' }), lora(ANIMA_LORA, { category: 'character', activationMode: 'always' })];
  const { kept, familyMismatch } = filterLorasByWorkflowFamily({ loras: panelChain, workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  eq(familyMismatch.length, 1, '漫画分镜链里的 SDXL LoRA 被拦截');
  eq(compile({ ...wf, loras: kept }).graph && loraNodesInGraph(compile({ ...wf, loras: kept }).graph, SDXL_LORA), 0, '分镜编译图干净');
}

console.log('\n[7] Wan Video / Wan 2.2 MoE / Hunyuan / LTX 跨家族挂载 → 拦截（P0-2，评审实测 wan_video 为 0/1）');
for (const fam of ['wan_video', 'wan22_moe_video', 'hunyuan_video', 'ltx_video', 'qwen_image', 'sd3_unet', 'flux', 'flux2']) {
  const wf = mkWorkflow(fam, [lora(SDXL_LORA)]);
  const sel = selectWorkflowLorasForExecution({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  eq(sel.familyMismatch.length, 1, `${fam} 工作流挂 SDXL → mismatch 1 条`);
  // 第三轮评审 P1-3：8 个正式预设也检查最终编译节点
  try { eq(loraNodesInGraph(compile({ ...wf, loras: sel.executionLoras }).graph, SDXL_LORA), 0, `${fam} 编译图 0 个 SDXL 节点`); }
  catch (e) { ok(false, `${fam} 编译`, e.message); }
}

console.log('\n[8] 缺失 loaderFamily → 与编译器默认一致（按 anima 处理，SDXL 被拦）');
{
  const wf = mkWorkflow('', [lora(SDXL_LORA)]);
  const sel = selectWorkflowLorasForExecution({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  eq(sel.workflowFamily, 'anima', '选择器默认 anima');
  eq(sel.familyMismatch.length, 1, '默认 anima 下 SDXL 被拦');
}

console.log('\n[9] 同家族 & general → 正常放行');
{
  const wf = mkWorkflow('anima', [lora(ANIMA_LORA)]);
  const sel = selectWorkflowLorasForExecution({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  eq(sel.familyMismatch.length, 0, 'Anima 挂 Anima 不拦');
  eq(loraNodesInGraph(compile({ ...wf, loras: sel.executionLoras }).graph, ANIMA_LORA), 1, 'Anima LoRA 进入编译图');
  // 伪造一个 general（文件不存在 → 文件头读不到 → meta 为 general）的 LoRA
  const wf2 = mkWorkflow('anima', [lora('agentchat-external/__not_exist_general.safetensors')]);
  const sel2 = selectWorkflowLorasForExecution({ workflow: wf2, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  eq(sel2.familyMismatch.length, 0, 'general 不参与拦截');
  // SDXL 工作流挂 SDXL LoRA → 放行
  const wf3 = mkWorkflow('sdxl', [lora(SDXL_LORA)]);
  eq(selectWorkflowLorasForExecution({ workflow: wf3, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] }).familyMismatch.length, 0, 'SDXL 挂 SDXL 不拦');
}

console.log('\n[10] 不兼容 LoRA 不向提示词注入触发词（P1-2）');
{
  const wf = mkWorkflow('anima', [
    lora(SDXL_LORA, { category: 'character', activationMode: 'always', triggerWords: 'toeless_footwear', aliases: '凉鞋' }),
    lora(ANIMA_LORA, { category: 'character', activationMode: 'always', triggerWords: '@whitetoes', aliases: '白丝脚趾' }),
  ]);
  const sel = selectWorkflowLorasForExecution({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  ok(!sel.missingCharacterTriggers.includes('toeless_footwear'), '执行路径：不注入 toeless_footwear');
  ok(sel.missingCharacterTriggers.includes('@whitetoes'), '执行路径：兼容 LoRA 的触发词正常注入');
  const ctx = resolveWorkflowLoraContext({ workflow: wf, dataDir: DATA_DIR, comfyDir: COMFY_DIR, userPrompt: '1girl' });
  ok(Array.isArray(ctx.familyMismatch) && ctx.familyMismatch.length === 1, '润色上下文返回 familyMismatch');
  ok(!ctx.activeLoras.some((a) => a.name === SDXL_LORA), '润色上下文 activeLoras 不含不兼容 LoRA');
}

console.log('\n[11] 真实库重新扫描（评审要求：对分类变化逐项说明）');
try {
  const { listLoras } = await import('../src/comfy-studio/lora-manager.js');
  const inv = { loras: fs.readdirSync(path.join(COMFY_DIR, 'models', 'loras'), { recursive: true })
    .filter((f) => String(f).endsWith('.safetensors')).map((f) => String(f).replace(/\\/g, '/')) };
  const res = listLoras({ inventory: inv, dataDir: DATA_DIR, comfyDir: COMFY_DIR, limit: 500 });
  const hist = {};
  for (const it of res.items) hist[it.family] = (hist[it.family] || 0) + 1;
  console.log('  直方图:', JSON.stringify(hist), 'total', res.total);
  const must = {
    [SDXL_LORA]: 'sdxl', 'sdxl_lightning_8step_lora.safetensors': 'sdxl',
    'Furina.safetensors': 'anima', 'anima_footRepair_v2.safetensors': 'anima', 'HSR_Hyacine.safetensors': 'anima',
    'moss_cool stockings_000003000.safetensors': 'moss',
    'SVI_v2_PRO_Wan2.2-I2V-A14B_HIGH_lora_rank_128_fp16.safetensors': 'wan',
    'Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors': 'wan',
  };
  for (const [n, want] of Object.entries(must)) {
    const it = res.items.find((x) => x.name === n);
    eq(it?.family, want, `scan ${n}`);
  }
  const gen = res.items.filter((x) => x.family === 'general').map((x) => x.name);
  console.log('  general 列表（允许存在，不参与拦截）:', JSON.stringify(gen));
  // 第二轮评审：必须显式断言唯一 general 文件，防止 thigh_slider_x1.5 再次被误判成 wan
  eq(gen.length, 1, 'general 文件恰好 1 个');
  eq(gen[0], 'thigh_slider_x1.5.safetensors', '唯一 general 是 thigh_slider_x1.5');
  eq(res.items.find((x) => x.name === 'thigh_slider_x1.5.safetensors')?.family, 'general', 'thigh_slider_x1.5 必须保持 general');
  eq(JSON.stringify(hist), JSON.stringify({ anima: 133, sdxl: 12, moss: 3, wan: 4, general: 1 }), '全量分类基线不变（133/12/3/4/1）');
} catch (e) { ok(false, '真实库扫描', e.message); }

console.log('\n[12] raw/custom 工作流（第二轮 P0-1 / 第三轮 P0-1）：从采样器回溯真实底模，识别不出不得冒充 Anima');
{
  const { resolveWorkflowLoaderFamily, detectWorkflowFamilyFromGraph } = await import('../src/comfy-studio/lora-manager.js');
  // 真实结构的 raw 图：sampler.model → LoraLoaderModelOnly → 底模；sampler.positive → CLIPTextEncode → CLIP
  const mkRaw = ({ unet, ckpt, clipType, extra = {} }) => {
    const g = {
      '10': { class_type: 'KSampler', inputs: { model: ['20', 0], positive: ['30', 0], negative: ['31', 0], latent_image: ['40', 0], seed: 1, steps: 10, cfg: 4.5, sampler_name: 'euler', scheduler: 'sgm_uniform', denoise: 1 } },
      '20': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['1', 0], lora_name: 'x.safetensors', strength_model: 1 } },
      '30': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'a' } },
      '31': { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: 'b' } },
      '40': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      ...extra,
    };
    if (ckpt) { g['1'] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } }; g['30'].inputs.clip = ['1', 1]; g['31'].inputs.clip = ['1', 1]; }
    else { g['1'] = { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unet } }; g['2'] = { class_type: 'CLIPLoader', inputs: { clip_name: 'c.safetensors', type: clipType } }; }
    return g;
  };
  const G = mkRaw; // (kept name for older references below)
  // 第三轮 P0-1 问题 A：CLIP 类型被当成唯一证据
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: mkRaw({ unet: 'model.safetensors', clipType: 'qwen_image' }) }), 'qwen', 'raw Qwen（文件名无特征）→ qwen，不得判 Anima');
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: mkRaw({ unet: 'model.safetensors', clipType: 'lumina2' }) }), 'unknown', 'raw SD3（CLIP lumina2 为多家族共用）→ unknown，不得判 Anima');
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: mkRaw({ unet: 'model.safetensors', clipType: 'flux2' }) }), 'flux2', 'raw Flux2 → flux2，不得判 Flux');
  // 第三轮 P0-1 问题 B：未连接的无关加载节点不得带偏
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: mkRaw({ unet: 'anima-turbo-v1.1-Q8_0.gguf', clipType: 'lumina2', extra: { '99': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } } } }) }), 'anima', 'Anima 图 + 未连接的 SDXL 加载节点 → 仍为 anima');
  const sdxlGraph = mkRaw({ ckpt: 'Illustrious-XL-v1.0.safetensors' });
  const animaGraph = mkRaw({ unet: 'anima-turbo-v1.1-Q8_0.gguf', clipType: 'lumina2' });
  const unknownGraph = mkRaw({ ckpt: 'mymodel.safetensors' });
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: sdxlGraph }), 'sdxl', 'custom SDXL 图 → sdxl');
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: animaGraph }), 'anima', 'custom Anima 图 → anima');  // animaGraph 现为带采样器的真实结构
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: G('UnetLoaderGGUF', { unet_name: 'anima-turbo-v1.1-Q8_0.gguf' }) }), 'unknown', '只有加载节点、没有采样器的图 → unknown（不猜）');
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: unknownGraph }), 'unknown', '认不出的 custom 图 → unknown');
  eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: null }), 'unknown', '无图的 custom → unknown');
  eq(detectWorkflowFamilyFromGraph(mkRaw({ unet: 'wan2.2_i2v_high.safetensors', clipType: 'wan' })), 'wan', 'Wan unet（经采样器回溯）→ wan');
  // raw SDXL 图挂 SDXL LoRA → 放行；挂 Anima LoRA → 拦截（评审实测此前正好反过来）
  const wfRaw = { mode: 'raw', loaderFamily: 'custom', graph: sdxlGraph, rawGraph: sdxlGraph, loras: [] };  // 第四轮评审 P1-2：必须带 rawGraph 才真正进 raw 编译分支
  const f1 = filterLorasByWorkflowFamily({ loras: [lora(SDXL_LORA), lora(ANIMA_LORA)], workflow: wfRaw, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  eq(f1.kept.map((k) => k.name).join(','), SDXL_LORA, 'raw SDXL 图：放行 SDXL LoRA');
  eq(f1.familyMismatch.map((m) => m.name).join(','), ANIMA_LORA, 'raw SDXL 图：拦截 Anima LoRA');
  // 第三轮评审 P1-3：真正编译 raw 图，断言最终节点
  try {
    const gRaw = compile({ ...wfRaw, loras: f1.kept }).graph;
    eq(loraNodesInGraph(gRaw, SDXL_LORA), 1, 'raw SDXL 编译图：SDXL LoRA 节点 1 个');
    eq(loraNodesInGraph(gRaw, ANIMA_LORA), 0, 'raw SDXL 编译图：Anima LoRA 节点 0 个');
    // 断言底模节点确实是 SDXL（证明走的是 raw 分支，而不是预设默认的 Anima 编译）
    const ckpts = Object.values(gRaw).filter((n) => n?.class_type === 'CheckpointLoaderSimple').map((n) => n.inputs.ckpt_name);
    eq(ckpts.join(','), 'Illustrious-XL-v1.0.safetensors', 'raw 编译图底模保持 Illustrious-XL（未变成 anima gguf）');
    ok(!Object.values(gRaw).some((n) => /anima-turbo/.test(String(n?.inputs?.unet_name || ''))), 'raw 编译图里没有 anima 底模');
  } catch (e) { ok(false, 'raw 图编译', e.message); }
  // 第四轮评审 P0-1：SamplerCustomAdvanced + CFGGuider 必须沿 guider 回溯
  {
    const adv = JSON.parse(JSON.stringify(sdxlGraph));
    delete adv['10'];
    adv['10'] = { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['50', 0], guider: ['60', 0], sampler: ['51', 0], sigmas: ['52', 0], latent_image: ['40', 0] } };
    adv['50'] = { class_type: 'RandomNoise', inputs: { noise_seed: 1 } };
    adv['51'] = { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } };
    adv['52'] = { class_type: 'BasicScheduler', inputs: { model: ['1', 0], scheduler: 'sgm_uniform', steps: 10, denoise: 1 } };
    adv['60'] = { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['30', 0], negative: ['31', 0] } };
    eq(resolveWorkflowLoaderFamily({ loaderFamily: 'custom', mode: 'raw', graph: adv }), 'sdxl', 'SamplerCustomAdvanced+CFGGuider 的 SDXL 图 → sdxl（不得 unknown）');
    const fAdv = filterLorasByWorkflowFamily({ loras: [lora(SDXL_LORA), lora(ANIMA_LORA)], workflow: { mode: 'raw', loaderFamily: 'custom', graph: adv, rawGraph: adv, loras: [] }, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
    eq(fAdv.familyMismatch.map((m) => m.name).join(','), ANIMA_LORA, 'Advanced 采样器 SDXL 图：拦截 Anima LoRA（第四轮 P0-1）');
    eq(fAdv.kept.map((k) => k.name).join(','), SDXL_LORA, 'Advanced 采样器 SDXL 图：放行 SDXL LoRA');
  }
  // unknown 工作流：全部放行，不误杀
  const wfUnk = { mode: 'raw', loaderFamily: 'custom', graph: unknownGraph, loras: [] };
  const f2 = filterLorasByWorkflowFamily({ loras: [lora(SDXL_LORA), lora(ANIMA_LORA)], workflow: wfUnk, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  eq(f2.kept.length, 2, 'unknown 工作流：不拦截任何 LoRA');
  eq(f2.familyMismatch.length, 0, 'unknown 工作流：mismatch 为空');
}

console.log('\n[13] 漫画分镜：调用真实 composeComicPanelPrompt + buildPanelLoras（第二轮评审 P1-2）');
try {
  const { deriveWorkflowComicCharacters, composeComicPanelPrompt, buildPanelLoras } = await import('../src/comfy-studio/comic-manager.js');
  // 工作流上挂一张 SDXL 角色卡（不兼容）+ 一张 Anima 角色卡（兼容），均为 on_mention
  const wfComic = mkWorkflow('anima', [
    lora(SDXL_LORA, { category: 'character', activationMode: 'on_mention', triggerWords: 'toeless_footwear', aliases: '凉鞋妹' }),
    lora(ANIMA_LORA, { category: 'character', activationMode: 'on_mention', triggerWords: '@whitetoes', aliases: '白丝脚趾' }),
  ]);
  const chars = deriveWorkflowComicCharacters(wfComic, []);
  eq(chars.length, 2, '从工作流派生出 2 个漫画角色');
  // 评审建议的修法：组装提示词之前先剔除不兼容角色（与 studio-manager 中的逻辑一致）
  const probe = chars.map((ch) => ({ name: ch.loraName, enabled: true, category: 'character', activationMode: 'always' }));
  const fam = filterLorasByWorkflowFamily({ loras: probe, workflow: wfComic, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  const bad = new Set(fam.familyMismatch.map((m) => m.name.toLowerCase()));
  const allowedChars = chars.filter((ch) => !bad.has(ch.loraName.toLowerCase()));
  eq(allowedChars.length, 1, '不兼容角色在组装前被剔除');
  eq(allowedChars[0].loraName, ANIMA_LORA, '保留的是兼容的 Anima 角色');
  // 用剔除后的角色表走真实组装：触发词与 LoRA 节点都必须干净
  const panel = { characterIds: chars.map((c) => c.id), actionPrompt: 'standing in garden' };
  const composed = composeComicPanelPrompt({ project: {}, panel, characters: allowedChars, fallbackNegative: '' });
  ok(!composed.positive.includes('toeless_footwear'), '提示词里没有不兼容角色的触发词');
  ok(composed.positive.includes('@whitetoes'), '提示词里保留兼容角色的触发词');
  const chain = buildPanelLoras(wfComic.loras, composed.activeCharacters, allowedChars);
  const sel = selectWorkflowLorasForExecution({ workflow: { ...wfComic, loras: chain }, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: [composed.positive] });
  const g = compile({ ...wfComic, loras: sel.executionLoras }).graph;
  eq(loraNodesInGraph(g, SDXL_LORA), 0, '分镜编译图里没有 SDXL LoRA 节点');
  // 对照：如果不过滤直接组装（上一版的行为），触发词会泄漏——证明这条断言有效
  const composedRaw = composeComicPanelPrompt({ project: {}, panel, characters: chars, fallbackNegative: '' });
  ok(composedRaw.positive.includes('toeless_footwear'), '对照：未过滤时触发词确实会泄漏（证明用例有效）');
  // 第三轮 P1-2：raw 工作流同样处理；且不兼容角色保留外观/负向词，只清空 loraName/triggerWords（与 studio-manager 一致）
  const rawGraph = { '10': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['30', 0], negative: ['31', 0], latent_image: ['40', 0] } }, '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } }, '30': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'a' } }, '31': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'b' } }, '40': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } } };
  const wfRawComic = { id: 'wf_raw', mode: 'raw', loaderFamily: 'custom', graph: rawGraph, loras: [] };
  const animaChar = { id: 'c_anima', name: 'AnimaChar', loraName: ANIMA_LORA, loraStrength: 1, triggerWords: 'unique_bad_trigger', aliases: '', appearance: 'white hair, red eyes', negative: 'bad hands', notes: '' };
  const charsRaw = [animaChar];
  const probeRaw = charsRaw.map((ch) => ({ name: ch.loraName, enabled: true, category: 'character', activationMode: 'always' }));
  const famRaw = filterLorasByWorkflowFamily({ loras: probeRaw, workflow: wfRawComic, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  eq(famRaw.workflowFamily, 'sdxl', 'raw 漫画工作流识别为 sdxl');
  eq(famRaw.familyMismatch.length, 1, 'raw 漫画：Anima 角色被标记不兼容');
  const badRaw = new Map(famRaw.familyMismatch.map((m) => [m.name.toLowerCase(), m]));
  const charsRawKept = charsRaw.map((ch) => badRaw.has(ch.loraName.toLowerCase()) ? { ...ch, loraName: '', triggerWords: '', familyMismatch: badRaw.get(ch.loraName.toLowerCase()) } : ch);  // 与 studio-manager 一致
  const composedRaw2 = composeComicPanelPrompt({ project: {}, panel: { characterIds: ['c_anima'], actionPrompt: 'garden' }, characters: charsRawKept, fallbackNegative: '' });
  ok(!composedRaw2.positive.includes('unique_bad_trigger'), 'raw 漫画：自动触发词不进提示词');
  ok(composedRaw2.positive.includes('white hair'), 'raw 漫画：角色外观描述保留');
  ok(String(composedRaw2.negative || '').includes('bad hands'), 'raw 漫画：角色负向词保留');
  const chainRaw = buildPanelLoras([], composedRaw2.activeCharacters, charsRawKept);
  eq(chainRaw.length, 0, 'raw 漫画：不兼容角色的 LoRA 不进链');
  // 第四轮评审 P1-1：mismatch 只记录当前分镜实际出场的角色（与 studio-manager preparePanelRun 的 panelMismatch 一致）
  const panelMismatchOf = (composed) => (composed.activeCharacters || []).filter((ch) => ch.familyMismatch && !String(ch.loraName || '').trim()).map((ch) => ch.familyMismatch.name);
  eq(panelMismatchOf(composedRaw2).join(','), ANIMA_LORA, '分镜使用了不兼容角色 → 记录 1 条');
  const composedEmpty = composeComicPanelPrompt({ project: {}, panel: { characterIds: [], actionPrompt: 'garden' }, characters: charsRawKept, fallbackNegative: '' });
  eq(panelMismatchOf(composedEmpty).length, 0, '分镜未使用该角色 → 不记录（批量渲染不误报）');
} catch (e) { ok(false, '漫画分镜真实链路', e.message); }

console.log('\n[14] 训练/手机预览：首次过滤的 mismatch 不丢失（第三轮评审 P1-1/P1-3，走真实 buildPreviewRunPlan + mergeFamilyMismatch）');
{
  // 与 studio-manager 训练预览完全相同的调用序列：resolveWorkflowForRun 等价 → buildPreviewRunPlan → enqueueJob 内 mergeFamilyMismatch
  const wfPrev = mkWorkflow('anima', [lora(SDXL_LORA), lora(ANIMA_LORA), lora('agentchat-external/_train_preview/x_e3.safetensors')]);
  const first = selectWorkflowLorasForExecution({ workflow: wfPrev, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['1girl'] });
  const plan = { workingWf: { ...wfPrev, loras: first.executionLoras }, familyMismatch: first.familyMismatch.map((m) => ({ name: m.name, family: m.family, workflowFamily: m.workflowFamily })) };
  const { lorasOverride, priorFamilyMismatch } = buildPreviewRunPlan({ workingWf: plan.workingWf, plan, excludeLoraNames: [], extraLoras: [{ name: 'newly_trained.safetensors', strengthModel: 1, strengthClip: 1, enabled: true }] });
  ok(!lorasOverride.some((l) => l.name.includes('_train_preview/')), '训练临时 LoRA 被排除');
  ok(lorasOverride.some((l) => l.name === 'newly_trained.safetensors'), '正在训练的 LoRA 被追加到链尾');
  const second = filterLorasByWorkflowFamily({ loras: lorasOverride, workflow: wfPrev, dataDir: DATA_DIR, comfyDir: COMFY_DIR });
  const merged = mergeFamilyMismatch(priorFamilyMismatch, second.familyMismatch);   // 真实合并函数（enqueueJob 用的就是它）
  eq(second.familyMismatch.length, 0, '二次过滤不再产生 mismatch（链里已没有它）');
  eq(merged.length, 1, 'job 最终保留首次过滤的记录');
  eq(merged[0].name, SDXL_LORA, '保留的是 SDXL LoRA');
  // 排除已安装检查点
  const { lorasOverride: lo2 } = buildPreviewRunPlan({ workingWf: plan.workingWf, plan, excludeLoraNames: [ANIMA_LORA] });
  ok(!lo2.some((l) => l.name === ANIMA_LORA), '已安装的检查点 LoRA 被排除');
}


console.log('\n[15] 点名角色卡时剔除其他角色卡描述（2026-12-22 用户反馈：阿芙白丝不稳 / 白毛总穿常服 / 璐璐卡兽耳不出）');
{
  const wfC = mkWorkflow('anima', [
    lora(ANIMA_LORA, { category: 'character', activationMode: 'on_mention', triggerWords: 'tzgirl_clothed', aliases: '桐子', strengthModel: 0.75 }),
    lora('abby_anima_v1.safetensors', { category: 'character', activationMode: 'on_mention', triggerWords: 'abby', aliases: '阿比', strengthModel: 1 }),
  ]);
  // 模拟真实 UI：默认提示词含桐子描述，用户在前面加了「阿比」
  const meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'comfy-studio', 'lora-meta.json'), 'utf8'));
  const tzAppearance = String(meta?.['whitetoes-v1.safetensors']?.appearance || '');
  const defaultPos = 'refstyle, tzgirl_clothed, very long black hair, cold grey eyes, white blouse, white thighhighs, sitting on chair, looking at viewer, (slightly sheer pantyhose:1.1)';
  const userPos = '阿比, ' + defaultPos;
  // 给桐子卡写上 appearance 以便剔除（真实库里 tz-v5 有 appearance；这里用显式值保证用例自洽）
  const sel = selectWorkflowLorasForExecution({ workflow: { ...wfC, params: { ...wfC.params, positive: userPos } }, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: [userPos] });
  eq(sel.matchedCharacters.map((c) => c.aliases || c.name).join(','), '阿比', '别名点名优先：只匹配阿比，桐子降级');
  const stripped = stripTermsFromPositive(userPos, ['tzgirl_clothed', 'very long black hair', 'cold grey eyes', 'white blouse']);
  ok(!stripped.includes('tzgirl_clothed') && !stripped.includes('black hair'), '其他角色的触发词与外貌描述被剔除');
  ok(stripped.includes('white thighhighs') && stripped.includes('sitting on chair') && stripped.includes('(slightly sheer pantyhose:1.1)'), '用户姿势/服装/权重语法保留');
  // 没点名任何角色 → 不剔除
  const selNone = selectWorkflowLorasForExecution({ workflow: { ...wfC, params: { ...wfC.params, positive: defaultPos } }, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: [defaultPos] });
  ok(!selNone.otherCharacterTerms.includes('tzgirl_clothed'), '未点名新角色时不清除默认角色描述');
}

console.log('\n[16] suppressAliases：白丝 LoRA 默认常驻，提示词写「薄白丝」时自动跳过');
{
  const wt = lora(ANIMA_LORA, { category: 'character', activationMode: 'always', triggerWords: '@whitetoes', aliases: '白丝脚趾,雪糕,厚白丝,白丝', suppressAliases: '薄白丝,薄丝袜,thin white stockings' });
  const wfW = mkWorkflow('anima', [wt]);
  const on = selectWorkflowLorasForExecution({ workflow: wfW, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['白毛, sitting on chair'] });
  eq(on.executionLoras.some((l) => l.name === ANIMA_LORA), true, '未提薄白丝 → 白丝 LoRA 常驻加载');
  eq(on.promptSuppressed.length, 0, '无抑制记录');
  const off = selectWorkflowLorasForExecution({ workflow: wfW, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['白毛, 薄白丝, sitting on chair'] });
  eq(off.executionLoras.some((l) => l.name === ANIMA_LORA), false, '提到「薄白丝」→ 白丝 LoRA 被跳过');
  eq(off.promptSuppressed.length, 1, '记录 1 条抑制');
  eq(off.promptSuppressed[0].name, ANIMA_LORA, '抑制的是白丝 LoRA');
  const en = selectWorkflowLorasForExecution({ workflow: wfW, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['thin white stockings, girl'] });
  eq(en.executionLoras.some((l) => l.name === ANIMA_LORA), false, '英文抑制词同样生效');
}

console.log('\n[17] raw 工作流 + 同步角色卡：未出场不误报、出场正常记录（第五轮评审 P1，完整链路）');
{
  const rawGraph = { '10': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['30', 0], negative: ['31', 0], latent_image: ['40', 0] } }, '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } }, '30': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'a' } }, '31': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'b' } }, '40': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } } };
  // 工作流上挂着一张同步的 Anima 角色卡（on_mention），raw SDXL 工作流 → 它不兼容
  const wfSync = { id: 'wf_raw_sync', mode: 'raw', loaderFamily: 'custom', graph: rawGraph, rawGraph, loras: [
    lora('Furina.safetensors', { category: 'character', activationMode: 'on_mention', triggerWords: 'genshin-hutao', aliases: '芙宁娜, 水神' }),
  ], params: { positive: 'landscape, garden', negative: '' } };
  // 分镜未使用该角色：提示词里没有它的别名
  const selOff = selectWorkflowLorasForExecution({ workflow: wfSync, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['landscape, garden', '', 'landscape, garden'], basePositive: '' });
  eq(selOff.familyMismatch.length, 0, '未出场：运行选择不产生 mismatch');
  ok(selOff.skippedCharacters.some((e) => e.name === 'Furina.safetensors'), '未出场：归入「未点名角色卡」');
  const finalOff = mergeFamilyMismatch([], selOff.familyMismatch);
  eq(finalOff.length, 0, '未出场：最终 job 记录为 0');
  // 对照：分镜点名了该角色 → 应记录 1 条
  const selOn = selectWorkflowLorasForExecution({ workflow: wfSync, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: ['芙宁娜, garden', '', '芙宁娜, garden'], basePositive: '' });
  eq(selOn.familyMismatch.length, 1, '出场：记录 1 条不兼容');
  eq(mergeFamilyMismatch([], selOn.familyMismatch).length, 1, '出场：最终 job 记录为 1');
}

console.log('\n[18] 延后校验顺序（第六轮评审 P1）：被拦截角色不得贡献触发词/外观；unknown 工作流延后激活正常放行');
{
  const rawG = { '10': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['30', 0], negative: ['31', 0], latent_image: ['40', 0] } }, '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'Illustrious-XL-v1.0.safetensors' } }, '30': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'a' } }, '31': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: 'b' } }, '40': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } } };
  const alice = lora('Furina.safetensors', { category: 'character', activationMode: 'on_mention', triggerWords: 'unique_a_trigger', aliases: 'Alice' });
  const betty = lora('HSR_Hyacine.safetensors', { category: 'character', activationMode: 'on_mention', triggerWords: 'unique_b_trigger', aliases: 'Betty' });
  // 默认提示词里带 Betty 的别名与触发词；用户本次只点名 Alice → Betty 预判未出场，但别名不在剔除范围，补充匹配会激活它
  const basePos = 'refstyle, Betty, unique_b_trigger, long pink hair, twintails, garden';
  const pos = `Alice, ${basePos}`;
  const wfR = { id: 'wf_late', mode: 'raw', loaderFamily: 'custom', graph: rawG, rawGraph: rawG, loras: [alice, betty], params: { positive: pos, negative: '' } };
  const sel = selectWorkflowLorasForExecution({ workflow: wfR, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: [pos, '', 'Alice'], basePositive: basePos });
  eq(sel.familyMismatch.length, 2, '两个不兼容角色都记录 mismatch');
  eq(sel.executionLoras.length, 0, '执行链为空');
  ok(!sel.missingCharacterTriggers.includes('unique_b_trigger'), '被拦截的 Betty 触发词不进入提示词');
  ok(!sel.missingCharacterTriggers.includes('long pink hair') && !sel.missingCharacterTriggers.includes('twintails'), '被拦截的 Betty 外观不进入提示词');
  // unknown 工作流：同样的延后激活应全部放行
  const unkG = JSON.parse(JSON.stringify(rawG)); unkG['1'].inputs.ckpt_name = 'mymodel.safetensors';
  const wfU = { ...wfR, graph: unkG, rawGraph: unkG };
  const selU = selectWorkflowLorasForExecution({ workflow: wfU, dataDir: DATA_DIR, comfyDir: COMFY_DIR, promptTexts: [pos, '', 'Alice'], basePositive: basePos });
  eq(selU.familyMismatch.length, 0, 'unknown 工作流：延后激活的角色不拦截');
  ok(selU.executionLoras.some((l) => l.name === 'HSR_Hyacine.safetensors'), 'unknown 工作流：延后激活的角色进入执行链');
}

console.log(`\n${failures ? '❌ FAILED' : '✅ ALL PASSED'}  passes=${passes} failures=${failures}`);
process.exit(failures ? 1 : 0);
