/**
 * ComfyUI Workflow Compiler, Topological LoRA Injector, Security/VRAM Validator & OOM Adapter
 * (`src/comfy-studio/workflow-engine.js`).
 *
 * Incorporates Stage 1 review safeguards:
 * - Trusted Node Allowlist (`TRUSTED_COMFY_NODE_CLASSES`) + dangerous node blocklist for auto-execution.
 * - Topological upstream shared LoRA injection (handles KSampler, KSamplerAdvanced, SamplerCustom,
 *   SamplerCustomAdvanced -> BasicGuider/CFGGuider/DualCFGGuider, and ModelSampling* chains),
 *   preserving original LoRAs and refusing ambiguous multi-branch graphs.
 * - Universal hardware & VRAM adaptation + deterministic runtime OOM degradation ladder.
 */

import crypto from 'node:crypto';
import { BASE_MODEL_CATALOG, matchCatalogToEnvironment, describeMissingModel } from './base-catalog.js';
import { DEFAULT_WORKFLOW_LOADER_FAMILY } from './lora-manager.js';
import { matchModelInList } from './comfy-client.js';

export const TRUSTED_COMFY_NODE_CLASSES = new Set([
  // Core Loaders
  'CheckpointLoaderSimple',
  'CheckpointLoader',
  'unCLIPCheckpointLoader',
  'UNETLoader',
  'CLIPLoader',
  'DualCLIPLoader',
  'TripleCLIPLoader',
  'VAELoader',
  'LoraLoader',
  'LoraLoaderModelOnly',
  'ControlNetLoader',
  'DiffControlNetLoader',
  'ControlNetApply',
  'ControlNetApplyAdvanced',
  'UpscaleModelLoader',
  'LoadImage',
  'LoadImageMask',
  'CLIPVisionLoader',
  'CLIPVisionEncode',
  'StyleModelLoader',
  'StyleModelApply',
  'GLIGENLoader',
  'HypernetworkLoader',
  // GGUF (ComfyUI-GGUF)
  'UnetLoaderGGUF',
  'UNETLoaderGGUF',
  'CLIPLoaderGGUF',
  'DualCLIPLoaderGGUF',
  'TripleCLIPLoaderGGUF',
  // Conditioning & Guidance
  'CLIPTextEncode',
  'CLIPTextEncodeSDXL',
  'CLIPTextEncodeSDXLRefiner',
  'CLIPTextEncodeFlux',
  'CLIPSetLastLayer',
  'ConditioningCombine',
  'ConditioningConcat',
  'ConditioningSetArea',
  'ConditioningSetAreaPercentage',
  'ConditioningSetMask',
  'ConditioningZeroOut',
  'ConditioningAverage',
  'ConditioningSetTimestepRange',
  'FluxGuidance',
  'ReferenceLatent',
  'InpaintModelConditioning',
  // Object removal (comfyui-inpaint-nodes): LaMa fills the masked area from the surrounding pixels
  'INPAINT_LoadInpaintModel',
  'INPAINT_InpaintWithModel',
  'ImageCompositeMasked',
  'ImageToMask',
  'MaskToImage',
  'GrowMask',
  'FeatherMask',
  'WanImageToVideo',
  'WanFunInpaintToVideo',
  'WanFirstLastFrameToVideo',
  'Wan22ImageToVideoLatent',
  'HunyuanImageToVideo',
  'LTXVConditioning',
  'LTXVImgToVideo',
  'LTXVPreprocess',
  // Latents
  'EmptyLatentImage',
  'EmptySD3LatentImage',
  'EmptyHunyuanLatentVideo',
  // Built-in comfy_extras/nodes_hunyuan.py nodes used by the two 1.5 presets.
  'EmptyHunyuanVideo15Latent',
  'HunyuanVideo15ImageToVideo',
  'EmptyMochiLatentVideo',
  'EmptyLTXVLatentVideo',
  'EmptyWanLatentVideo',
  'LatentUpscale',
  'LatentUpscaleBy',
  'LatentComposite',
  'LatentBlend',
  'LatentCrop',
  'RepeatLatentBatch',
  'LatentFromBatch',
  'SetLatentNoiseMask',
  'VAEEncode',
  'VAEEncodeForInpaint',
  'VAEEncodeTiled',
  // Samplers, Guiders, Schedulers & Model Patchers
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
  'KSamplerSelect',
  'BasicScheduler',
  'KarrasScheduler',
  'ExponentialScheduler',
  'PolyexponentialScheduler',
  'SDTurboScheduler',
  'AlignYourStepsScheduler',
  'BetaSamplingScheduler',
  'LTXVScheduler',
  'SplitSigmas',
  'FlipSigmas',
  'BasicGuider',
  'CFGGuider',
  'DualCFGGuider',
  'DisableNoise',
  'RandomNoise',
  'SamplerDPMPP_2M_SDE',
  'SamplerDPMPP_2S_Ancestral',
  'SamplerEulerAncestral',
  'SamplerLMS',
  'SamplerHeun',
  'ModelSamplingSD3',
  'ModelSamplingFlux',
  'ModelSamplingDiscrete',
  'ModelSamplingContinuousEDM',
  'ModelSamplingContinuousV',
  'ModelSamplingAuraFlow',
  'ModelSamplingLTXV',
  'DifferentialDiffusion',
  'EasyCache',
  'LazyCache',
  'CFGZeroStar',
  'PatchModelAddDownscale',
  'FreeU',
  'FreeU_V2',
  'PerturbedAttentionGuidance',
  'RescaleCFG',
  // IPAdapter (ComfyUI_IPAdapter_plus) & SVI 2.0 Pro (ComfyUI-KJNodes)
  'WanImageToVideoSVIPro',
  'SaveLatent',
  'LoadLatent',
  'IPAdapterUnifiedLoader',
  'IPAdapterUnifiedLoaderFaceID',
  'IPAdapterModelLoader',
  'IPAdapterApply',
  'IPAdapterAdvanced',
  'IPAdapterFaceID',
  'IPAdapterTiled',
  // VAE & Image & Video & Save
  'VAEDecode',
  'VAEDecodeTiled',
  'ImageScale',
  'ImageScaleBy',
  'ImageUpscaleWithModel',
  'SplitImageToTileList',
  'ImageMergeTileList',
  'ImageInvert',
  'ImageBatch',
  'ImageFromBatch',
  'ImagePadForOutpaint',
  'ImageCrop',
  'ImageBlend',
  'ImageCompositeMasked',
  'ImageBlur',
  'ImageSharpen',
  'ImageColorToMask',
  'MaskToImage',
  'ImageToMask',
  'InvertMask',
  'CropMask',
  'GrowMask',
  'FeatherMask',
  'SaveImage',
  'PreviewImage',
  'SaveAnimatedWEBP',
  'SaveAnimatedPNG',
  'SaveWEBM',
  'SaveVideo',
  'CreateVideo',
  'LoadVideo',
  'ConcatenateVideo',
  'GetVideoComponents',
  // VideoHelperSuite safe I/O nodes
  'VHS_VideoCombine',
  'VHS_LoadVideo',
  'VHS_LoadVideoPath',
  'VHS_LoadImages',
  'VHS_SplitImages',
  // Utility
  'Note',
  'PrimitiveNode',
  'Reroute',
]);

export const OUTPUT_NODE_CLASSES = new Set([
  'SaveImage',
  'PreviewImage',
  'SaveAnimatedWEBP',
  'SaveAnimatedPNG',
  'SaveWEBM',
  'SaveVideo',
  'VHS_VideoCombine',
]);

const SAMPLER_CLASSES = new Set([
  'KSampler',
  'KSamplerAdvanced',
  'SamplerCustom',
  'SamplerCustomAdvanced',
]);

const GUIDER_CLASSES = new Set([
  'BasicGuider',
  'CFGGuider',
  'DualCFGGuider',
]);

const DOWNSTREAM_SHAPER_CLASSES = new Set([
  'ModelSamplingSD3',
  'ModelSamplingFlux',
  'ModelSamplingDiscrete',
  'ModelSamplingContinuousEDM',
  'ModelSamplingContinuousV',
  'ModelSamplingAuraFlow',
  'ModelSamplingLTXV',
  'DifferentialDiffusion',
  'EasyCache',
  'LazyCache',
  'CFGZeroStar',
  'PatchModelAddDownscale',
  'FreeU',
  'FreeU_V2',
  'PerturbedAttentionGuidance',
  'RescaleCFG',
  ...GUIDER_CLASSES,
]);

const BASE_MODEL_LOADER_CLASSES = new Set([
  'CheckpointLoaderSimple',
  'CheckpointLoader',
  'unCLIPCheckpointLoader',
  'UNETLoader',
  'UnetLoaderGGUF',
  'UNETLoaderGGUF',
]);

const LORA_LOADER_CLASSES = new Set([
  'LoraLoader',
  'LoraLoaderModelOnly',
]);

const DANGEROUS_NODE_RE = /(?:python|exec|eval|shell|cmd|bash|powershell|subprocess|run_?command|arbitrary|code_?node|http_?request|webhook|download_?file|write_?file|delete_?file|os_?system)/i;

export function isDangerousNodeClass(classType = '') {
  return DANGEROUS_NODE_RE.test(String(classType || '').trim());
}

export function cloneGraph(graph) {
  return JSON.parse(JSON.stringify(graph && typeof graph === 'object' ? graph : {}));
}

function canonicalizeValue(v) {
  if (Array.isArray(v)) return v.map(canonicalizeValue);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonicalizeValue(v[k]);
    return out;
  }
  return v;
}

/**
 * Compute deterministic SHA-256 content fingerprint binding node types, parameters, and links.
 * Any modification to nodes, params, inputs, or wiring produces a new fingerprint, invalidating prior consent.
 */
export function computeWorkflowTrustFingerprint(graph) {
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) return '';
  const canonical = {};
  for (const id of Object.keys(graph).sort()) {
    const n = graph[id];
    if (!n || typeof n !== 'object') continue;
    canonical[id] = {
      class_type: String(n.class_type || ''),
      inputs: canonicalizeValue(n.inputs || {}),
    };
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Strip forged internal AgentChat metadata flags from untrusted imported graphs.
 */
export function sanitizeImportedGraphMeta(rawGraph) {
  const g = cloneGraph(rawGraph);
  for (const node of Object.values(g)) {
    if (node && typeof node === 'object' && node._meta && typeof node._meta === 'object') {
      if ('agentchatManagedLora' in node._meta) delete node._meta.agentchatManagedLora;
    }
  }
  return g;
}

function isLinkTuple(val) {
  return Array.isArray(val) && val.length >= 2 && (typeof val[0] === 'string' || typeof val[0] === 'number') && typeof val[1] === 'number';
}

function allocateNodeId(graph) {
  let max = 0;
  for (const k of Object.keys(graph || {})) {
    const n = Number(k);
    if (Number.isSafeInteger(n) && n < Number.MAX_SAFE_INTEGER && n > max) max = n;
  }
  let candidate = max >= Number.MAX_SAFE_INTEGER - 1 ? 1 : max + 1;
  while (Object.prototype.hasOwnProperty.call(graph, String(candidate))) {
    candidate += 1;
  }
  return String(candidate);
}

function resolveClipType(inventory, preferred = ['lumina2', 'stable_diffusion']) {
  const avail = Array.isArray(inventory?.clipTypes) ? inventory.clipTypes : [];
  if (!avail.length) return preferred[0];
  for (const p of preferred) {
    if (avail.includes(p)) return p;
  }
  return avail[0];
}

function pickLocalModel(inventory, keys, preferredName, fallbackPatterns = []) {
  for (const k of keys) {
    const list = inventory?.[k];
    if (!Array.isArray(list) || !list.length) continue;
    if (preferredName) {
      const hit = matchModelInList(list, preferredName);
      if (hit) return hit;
    }
    for (const pat of fallbackPatterns) {
      const m = list.find((item) => pat.test(item));
      if (m) return m;
    }
  }
  return preferredName || '';
}

function roundToMultiple(n, step = 64, min = 256, max = 2560) {
  const rounded = Math.round((Number(n) || min) / step) * step;
  return Math.max(min, Math.min(max, rounded));
}

/**
 * Inspect topological LoRA injection points on any ComfyUI API graph.
 *
 * Rules (Stage 1 reviewed with 龙妈):
 * - Trace upstream from all samplers (and guiders for `SamplerCustomAdvanced`).
 * - Bypass `ModelSampling*` / `Guider` shapers so LoRAs sit upstream before them.
 * - Trace past any previously AgentChat-managed LoRAs (`_meta.agentchatManagedLora === true`),
 *   keeping original graph LoRAs untouched.
 * - Refuse with `ambiguous: true` if multiple distinct anchors or multiple base loaders are detected.
 */
export function inspectLoraInjectionTarget(graph) {
  if (!graph || typeof graph !== 'object') {
    return { ok: false, ambiguous: true, reason: '工作流图为空或格式无效' };
  }
  const nodeIds = Object.keys(graph);
  const samplerIds = nodeIds.filter((id) => SAMPLER_CLASSES.has(graph[id]?.class_type));
  if (!samplerIds.length) {
    return { ok: false, ambiguous: true, reason: '未在工作流中找到采样器（KSampler / SamplerCustomAdvanced），无法安全定位 LoRA 注入锚点' };
  }

  const baseLoadersInGraph = nodeIds.filter((id) => BASE_MODEL_LOADER_CLASSES.has(graph[id]?.class_type));
  if (baseLoadersInGraph.length > 1) {
    // Check if more than one base loader actually feeds samplers (e.g. SDXL refiner / dual base).
    const activeLoaders = new Set();
    const walkToLoaders = (startId, visited = new Set()) => {
      if (!startId || visited.has(startId) || !graph[startId]) return;
      visited.add(startId);
      const n = graph[startId];
      if (BASE_MODEL_LOADER_CLASSES.has(n.class_type)) {
        activeLoaders.add(startId);
        return;
      }
      for (const v of Object.values(n.inputs || {})) {
        if (isLinkTuple(v)) walkToLoaders(String(v[0]), visited);
      }
    };
    for (const sid of samplerIds) walkToLoaders(sid);
    if (activeLoaders.size > 1) {
      return {
        ok: false,
        ambiguous: true,
        reason: `检测到多基底/多模型加载节点（${[...activeLoaders].join(', ')}），双基底拓扑不支持自动覆盖 LoRA 链，避免误改分枝权重`,
      };
    }
  }

  const anchors = [];
  for (const sid of samplerIds) {
    const samplerNode = graph[sid];
    let entryLink = samplerNode?.inputs?.model;
    if (samplerNode?.class_type === 'SamplerCustomAdvanced') {
      const guiderLink = samplerNode?.inputs?.guider;
      if (!isLinkTuple(guiderLink)) {
        return { ok: false, ambiguous: true, reason: `SamplerCustomAdvanced (#${sid}) 缺少 guider 连线` };
      }
      const guiderNode = graph[String(guiderLink[0])];
      if (!guiderNode || !GUIDER_CLASSES.has(guiderNode.class_type)) {
        return { ok: false, ambiguous: true, reason: `无法识别的 guider 节点 (#${guiderLink[0]})` };
      }
      entryLink = guiderNode.inputs?.model;
    }
    if (!isLinkTuple(entryLink)) {
      return { ok: false, ambiguous: true, reason: `采样器 (#${sid}) 的 model 输入未连接，无法确定 LoRA 位置` };
    }

    // Step 1: walk up through downstream shapers (ModelSampling*, Guiders, FreeU, etc.)
    let curLink = entryLink;
    const seen = new Set();
    while (isLinkTuple(curLink)) {
      const cid = String(curLink[0]);
      if (seen.has(cid)) return { ok: false, ambiguous: true, reason: '工作流存在循环连线' };
      seen.add(cid);
      const node = graph[cid];
      if (!node) return { ok: false, ambiguous: true, reason: `引用了不存在的节点 #${cid}` };
      if (DOWNSTREAM_SHAPER_CLASSES.has(node.class_type)) {
        if (!isLinkTuple(node.inputs?.model)) {
          return { ok: false, ambiguous: true, reason: `节点 ${node.class_type} (#${cid}) 缺少上游 model 连线` };
        }
        curLink = node.inputs.model;
        continue;
      }
      break;
    }

    // Step 2: walk past any previously managed LoRA nodes to find the true immutable upstream anchor
    while (isLinkTuple(curLink)) {
      const cid = String(curLink[0]);
      const node = graph[cid];
      if (node && node._meta?.agentchatManagedLora === true && isLinkTuple(node.inputs?.model)) {
        curLink = node.inputs.model;
        continue;
      }
      break;
    }

    if (!isLinkTuple(curLink)) {
      return { ok: false, ambiguous: true, reason: `采样器 (#${sid}) 上游未连接有效底模链路` };
    }
    anchors.push({ samplerId: sid, anchorNodeId: String(curLink[0]), anchorSlot: Number(curLink[1]) });
  }

  const uniqueKeys = new Set(anchors.map((a) => `${a.anchorNodeId}:${a.anchorSlot}`));
  if (uniqueKeys.size !== 1) {
    return {
      ok: false,
      ambiguous: true,
      reason: `多个采样器追踪到了不同的模型分支（${[...uniqueKeys].join(' vs ')}），为防破坏原图分支已禁止自动插入 LoRA`,
    };
  }

  const anchorNodeId = anchors[0].anchorNodeId;
  const anchorSlot = anchors[0].anchorSlot;
  const anchorNode = graph[anchorNodeId];
  if (!anchorNode) {
    return { ok: false, ambiguous: true, reason: `锚点节点 #${anchorNodeId} 不存在` };
  }

  // Verify anchor chain reaches a single base model loader (passing through original LoRAs if any)
  let baseLoaderId = '';
  let clipAnchor = null;
  let probeId = anchorNodeId;
  const chainVisited = new Set();
  while (probeId && graph[probeId] && !chainVisited.has(probeId)) {
    chainVisited.add(probeId);
    const pNode = graph[probeId];
    if (BASE_MODEL_LOADER_CLASSES.has(pNode.class_type)) {
      baseLoaderId = probeId;
      if (['CheckpointLoaderSimple', 'CheckpointLoader', 'unCLIPCheckpointLoader'].includes(pNode.class_type)) {
        // Anchor itself (if checkpoint or original LoraLoader) provides CLIP at slot 1
        if (anchorNodeId === probeId || anchorNode.class_type === 'LoraLoader') {
          clipAnchor = { nodeId: anchorNodeId, slot: 1 };
        }
      }
      break;
    }
    if (LORA_LOADER_CLASSES.has(pNode.class_type) && isLinkTuple(pNode.inputs?.model)) {
      probeId = String(pNode.inputs.model[0]);
      continue;
    }
    break;
  }

  return {
    ok: true,
    ambiguous: false,
    anchorNodeId,
    anchorSlot,
    baseLoaderId,
    clipAnchor,
    samplerIds,
    supportsClipLora: Boolean(clipAnchor),
  };
}

function isManagedLoraNode(id, node, allowedManagedIds = null) {
  if (!node || node._meta?.agentchatManagedLora !== true) return false;
  if (!LORA_LOADER_CLASSES.has(node.class_type)) return false;
  if (Array.isArray(allowedManagedIds)) return allowedManagedIds.includes(String(id));
  return true;
}

function stripManagedLoraNodes(graph, allowedManagedIds = null) {
  const g = cloneGraph(graph);
  const managedIds = Object.keys(g).filter((id) => isManagedLoraNode(id, g[id], allowedManagedIds));
  if (!managedIds.length) return g;
  const managedSet = new Set(managedIds);

  const resolveUpstream = (link, inputKey) => {
    let cur = link;
    const seen = new Set();
    while (isLinkTuple(cur)) {
      const cid = String(cur[0]);
      if (seen.has(cid)) break;
      seen.add(cid);
      const node = g[cid];
      if (!node || !managedSet.has(cid)) break;
      cur = node.inputs?.[inputKey];
    }
    return cur;
  };

  for (const id of Object.keys(g)) {
    if (managedSet.has(id)) continue;
    const inputs = g[id]?.inputs;
    if (!inputs || typeof inputs !== 'object') continue;
    for (const [k, v] of Object.entries(inputs)) {
      if (!isLinkTuple(v)) continue;
      const targetId = String(v[0]);
      const targetNode = g[targetId];
      if (!targetNode || !managedSet.has(targetId)) continue;
      const upstreamKey = Number(v[1]) === 1 && targetNode.inputs?.clip ? 'clip' : 'model';
      const replacement = resolveUpstream(v, upstreamKey);
      if (isLinkTuple(replacement)) inputs[k] = replacement;
    }
  }
  for (const mid of managedIds) delete g[mid];
  return g;
}

/**
 * Splice or update the managed LoRA stack on any compatible ComfyUI graph.
 */
export function applyLorasToGraph(rawGraph, loras = [], { preferModelOnly = true, managedLoraNodeIds = null } = {}) {
  const cleaned = stripManagedLoraNodes(rawGraph, managedLoraNodeIds);
  const target = inspectLoraInjectionTarget(cleaned);
  if (!target.ok) {
    return { ok: false, ambiguous: target.ambiguous, reason: target.reason, graph: rawGraph, managedLoraNodeIds: [] };
  }

  const activeLoras = (Array.isArray(loras) ? loras : [])
    .filter((l) => l && l.enabled !== false && String(l.name || '').trim())
    .map((l) => ({
      name: String(l.name).trim(),
      strengthModel: Number.isFinite(Number(l.strengthModel ?? l.strength))
        ? Math.max(-2, Math.min(2, Number(l.strengthModel ?? l.strength)))
        : 0.75,
      strengthClip: Number.isFinite(Number(l.strengthClip))
        ? Math.max(-2, Math.min(2, Number(l.strengthClip)))
        : Number.isFinite(Number(l.strengthModel ?? l.strength))
          ? Math.max(-2, Math.min(2, Number(l.strengthModel ?? l.strength)))
          : 0.75,
    }))
    .filter((l) => l.strengthModel !== 0 || l.strengthClip !== 0);

  if (!activeLoras.length) {
    return { ok: true, ambiguous: false, graph: cleaned, managedLoraNodeIds: [], target };
  }

  const useClipLoader = Boolean(!preferModelOnly && target.clipAnchor);
  let curModelLink = [target.anchorNodeId, target.anchorSlot];
  let curClipLink = target.clipAnchor ? [target.clipAnchor.nodeId, target.clipAnchor.slot] : null;
  const managedIds = [];

  for (let i = 0; i < activeLoras.length; i += 1) {
    const lora = activeLoras[i];
    const nid = allocateNodeId(cleaned);
    if (useClipLoader && curClipLink) {
      cleaned[nid] = {
        class_type: 'LoraLoader',
        inputs: {
          model: curModelLink,
          clip: curClipLink,
          lora_name: lora.name,
          strength_model: lora.strengthModel,
          strength_clip: lora.strengthClip,
        },
        _meta: { title: `LoRA #${i + 1}: ${lora.name}`, agentchatManagedLora: true },
      };
      curModelLink = [nid, 0];
      curClipLink = [nid, 1];
    } else {
      cleaned[nid] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: {
          model: curModelLink,
          lora_name: lora.name,
          strength_model: lora.strengthModel,
        },
        _meta: { title: `LoRA #${i + 1}: ${lora.name}`, agentchatManagedLora: true },
      };
      curModelLink = [nid, 0];
    }
    managedIds.push(nid);
  }

  const managedSet = new Set(managedIds);
  for (const id of Object.keys(cleaned)) {
    if (managedSet.has(id)) continue;
    const inputs = cleaned[id]?.inputs;
    if (!inputs || typeof inputs !== 'object') continue;
    for (const [k, v] of Object.entries(inputs)) {
      if (!isLinkTuple(v)) continue;
      if (String(v[0]) === target.anchorNodeId && Number(v[1]) === target.anchorSlot) {
        inputs[k] = [curModelLink[0], curModelLink[1]];
      } else if (useClipLoader && target.clipAnchor && String(v[0]) === target.clipAnchor.nodeId && Number(v[1]) === target.clipAnchor.slot) {
        inputs[k] = [curClipLink[0], curClipLink[1]];
      }
    }
  }

  return {
    ok: true,
    ambiguous: false,
    graph: cleaned,
    managedLoraNodeIds: managedIds,
    target,
  };
}

/**
 * Build a complete preset workflow record + compiled API graph matched to local hardware & assets.
 */
export function buildPresetWorkflow(presetId, {
  resolvedCatalog = null,
  hardware = null,
  inventory = null,
  name = '',
  overrides = {},
} = {}) {
  const catalog = resolvedCatalog ?? matchCatalogToEnvironment(hardware, inventory, { style: 'all', tier: overrides?.vramTier });
  const item = catalog.items.find((x) => x.id === presetId) || BASE_MODEL_CATALOG.find((x) => x.id === presetId);
  if (!item) throw new Error(`未知工作流预设模板：${presetId}`);

  const tierId = catalog.effectiveTier;
  const tierParams = item.tierParams || item.tiers?.[tierId] || item.tiers?.mid_vram || {};
  const matched = item.matchedModels || {};

  const params = {
    positive: overrides.positive ?? item.defaultPositive ?? '',
    negative: overrides.negative ?? item.defaultNegative ?? '',
    width: roundToMultiple(overrides.width ?? tierParams.width ?? 1024, 64, 256, 2048),
    height: roundToMultiple(overrides.height ?? tierParams.height ?? 1024, 64, 256, 2048),
    steps: Math.max(1, Math.min(80, Math.round(Number(overrides.steps ?? tierParams.steps ?? 20)))),
    cfg: Math.max(0.5, Math.min(20, Number(overrides.cfg ?? tierParams.cfg ?? 4.5))),
    guidance: Number(overrides.guidance ?? tierParams.guidance ?? 3.5),
    sampler: String(overrides.sampler || tierParams.sampler || 'euler'),
    scheduler: String(overrides.scheduler || tierParams.scheduler || 'simple'),
    seed: Number.isFinite(Number(overrides.seed)) ? Math.round(Number(overrides.seed)) : -1,
    hiresEnabled: typeof overrides.hiresEnabled === 'boolean' ? overrides.hiresEnabled : Boolean(tierParams.hiresEnabled),
    hiresScale: Number(overrides.hiresScale ?? tierParams.hiresScale ?? 1.3),
    hiresSteps: Math.max(1, Math.min(30, Math.round(Number(overrides.hiresSteps ?? tierParams.hiresSteps ?? 4)))),
    hiresDenoise: Number(overrides.hiresDenoise ?? 0.2),
    tiledVae: typeof overrides.tiledVae === 'boolean' ? overrides.tiledVae : Boolean(tierParams.tiledVae ?? true),
    clipDevice: String(overrides.clipDevice || tierParams.clipDevice || (hardware?.canCpuOffload && tierId !== 'ultra_vram' ? 'cpu' : 'default')),
    length: Math.max(9, Math.min(241, Math.round(Number(overrides.length ?? tierParams.length ?? 49)))),
    fps: Math.max(8, Math.min(60, Math.round(Number(overrides.fps ?? tierParams.fps ?? 16)))),
    inputImage: String(overrides.inputImage || '').trim(),
    // 智能精修：在原图上重绘的幅度（0.05~1）
    ...(Number.isFinite(Number(overrides.refineDenoise)) ? { refineDenoise: Number(overrides.refineDenoise) } : {}),
    endImage: String(overrides.endImage || '').trim(),
    videoSegments: Math.max(1, Math.min(20, Math.round(Number(overrides.videoSegments ?? 1)) || 1)),
    videoSegmentPrompts: Array.isArray(overrides.videoSegmentPrompts)
      ? overrides.videoSegmentPrompts.slice(0, 20).map((s) => String(s || ''))
      : [],
    ...(typeof overrides.lightx2vEnabled === 'boolean' ? { lightx2vEnabled: overrides.lightx2vEnabled } : {}),
    ...(typeof overrides.sviProEnabled === 'boolean' ? { sviProEnabled: overrides.sviProEnabled } : {}),
    ...(typeof overrides.fastUpscaleRender === 'boolean' ? { fastUpscaleRender: overrides.fastUpscaleRender } : {}),
    ...(typeof overrides.prevLatentFile === 'string' ? { prevLatentFile: overrides.prevLatentFile } : {}),
    ...(typeof overrides.exportTailLatent === 'boolean' ? { exportTailLatent: overrides.exportTailLatent } : {}),
    ...(typeof overrides.easyCacheEnabled === 'boolean' ? { easyCacheEnabled: overrides.easyCacheEnabled } : {}),
    ...(Number.isFinite(Number(overrides.easyCacheThreshold)) ? { easyCacheThreshold: Number(overrides.easyCacheThreshold) } : {}),
    ...(typeof overrides.lowNoiseCfgOne === 'boolean' ? { lowNoiseCfgOne: overrides.lowNoiseCfgOne } : {}),
  };

  const pickRecommended = (slot, fallback = '') => (
    item.assetChecks?.find((a) => a.slot === slot)?.recommendedFilename
    || item.requirements?.find((r) => r.slot === slot)?.recommendedFilename
    || fallback
  );
  const baseModels = {
    checkpoint: String(overrides.checkpoint || matched.checkpoint || pickLocalModel(inventory, ['checkpoints'], pickRecommended('checkpoint'))),
    unet: String(overrides.unet || matched.unet || pickLocalModel(inventory, ['unets', 'diffusionModels'], pickRecommended('unet'))),
    unetHigh: String(overrides.unetHigh || matched.unetHigh || pickLocalModel(inventory, ['unets', 'diffusionModels'], pickRecommended('unetHigh'))),
    unetLow: String(overrides.unetLow || matched.unetLow || pickLocalModel(inventory, ['unets', 'diffusionModels'], pickRecommended('unetLow'))),
    clip: String(overrides.clip || matched.clip || pickLocalModel(inventory, ['clips'], pickRecommended('clip'))),
    clip1: String(overrides.clip1 || matched.clip1 || pickLocalModel(inventory, ['clips'], pickRecommended('clip1', 'clip_l.safetensors'))),
    clip2: String(overrides.clip2 || matched.clip2 || pickLocalModel(inventory, ['clips'], pickRecommended('clip2', 't5xxl_fp8_e4m3fn.safetensors'))),
    vae: String(overrides.vae || matched.vae || pickLocalModel(inventory, ['vaes'], pickRecommended('vae'))),
  };

  const workflow = {
    mode: 'preset',
    presetId: item.id,
    kind: item.kind,
    loaderFamily: item.loaderFamily,
    name: String(name || item.shortName || item.name).trim().slice(0, 80),
    description: item.summary,
    vramTier: tierId,
    baseModels,
    params,
    loras: Array.isArray(overrides.loras) ? overrides.loras : [],
    allowUntrustedNodes: false,
    rawGraph: null,
  };

  const compiled = compileWorkflowGraph(workflow, { inventory, hardware });
  workflow.graph = compiled.graph;
  workflow.managedLoraNodeIds = compiled.managedLoraNodeIds || [];
  return workflow;
}

// Compile the actual selected variant, not a generic list of nodes for the family.
// No model is loaded and no request is sent. A matching node list is not proof of inference.
export function inspectImageCatalog({hardware, inventory, objectInfo, health}, options = {}) {
  const catalog = matchCatalogToEnvironment(hardware, inventory, options);
  const live = health?.online && objectInfo && Object.keys(objectInfo).length > 0;
  const clipType = {qwen_image:'qwen_image', moss_image:'moss_image', flux2:'flux2'};
  for (const item of catalog.items) {
    if (item.kind !== 'image') continue;
    const issues = [];
    let missing = [];
    try {
      const wf = buildPresetWorkflow(item.id, {hardware, inventory, resolvedCatalog:catalog});
      const {workflow} = adaptWorkflowForHardware(wf, hardware, inventory);
      const types = [...new Set(Object.values(workflow.graph).map(n => n.class_type))];
      if (live) {
        missing = types.filter(type => !Object.hasOwn(objectInfo,type));
        if (missing.some(type => /LoaderGGUF$/i.test(type))) issues.push('请在 ComfyUI 管理器安装或启用 ComfyUI-GGUF，再重启并刷新。');
        const other = missing.filter(type => !/LoaderGGUF$/i.test(type));
        if (other.length) issues.push('请更新 ComfyUI 或补齐节点：' + other.join('、'));
        const needed = clipType[item.loaderFamily];
        if (needed && types.includes('CLIPLoader') && inventory?.clipTypes?.length && !inventory.clipTypes.includes(needed)) {
          issues.push('请更新 ComfyUI，文字编码器缺少 ' + needed + ' 类型。');
        }
      } else if (types.some(type => /LoaderGGUF$/i.test(type)) && !inventory?.ggufSupported) {
        issues.push('需 ComfyUI-GGUF 插件，请启动 ComfyUI 后刷新检查。');
      }
    } catch {
      issues.push('无法预检工作流，请刷新创作台后重试。');
    }
    const label = issues.length ? (live ? '需补齐环境' : '需检查插件') :
      item.precisionWarning ? '需确认精度' : live ? '节点齐全' : '节点待检测';
    item.preflight = {label, issues, missing, live:Boolean(live)};
    if (issues.length) {
      item.fitScore = Math.min(35,item.fitScore);
      item.fitLabel = label;
      item.fitLevel = 'tight';
      item.recommendedForTier = false;
      item.fitsBudget = false;
      if (item.installedStatus === 'ready') {
        item.installedStatus = 'partial';
        item.installedLabel = '文件已齐 · 环境待检查';
      }
    } else if (item.installedStatus === 'ready' && (!live || item.precisionWarning)) {
      item.installedLabel = '文件已齐 · ' + label;
    }
  }
  catalog.items.sort((a,b) => b.fitScore - a.fitScore);
  return catalog;
}

function buildDecodeAndSaveNodes(graph, {
  samplesRef,
  vaeRef,
  tiledVae,
  kind,
  fps = 16,
  length = 49,
  exportTailFrame = false,
  prefix = 'agentchat',
  inventory,
}) {
  const decodeId = allocateNodeId(graph);
  graph[decodeId] = tiledVae
    ? {
        class_type: 'VAEDecodeTiled',
        inputs: { samples: samplesRef, vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 },
        _meta: { title: 'VAE 分块解码（省显存）' },
      }
    : {
        class_type: 'VAEDecode',
        inputs: { samples: samplesRef, vae: vaeRef },
        _meta: { title: 'VAE 解码' },
      };

  const available = Array.isArray(inventory?.availableClassTypes) ? inventory.availableClassTypes : null;
  const outId = allocateNodeId(graph);
  if (kind === 'video') {
    const hasVhs = available
      ? available.includes('VHS_VideoCombine')
      : Boolean(inventory?.videoSupported);
    const hasNativeSaveVideo = Boolean(available?.includes('CreateVideo') && available?.includes('SaveVideo'));
    const hasSaveWebm = Boolean(available?.includes('SaveWEBM'));
    if (hasVhs) {
      graph[outId] = {
        class_type: 'VHS_VideoCombine',
        inputs: {
          images: [decodeId, 0],
          frame_rate: fps,
          loop_count: 0,
          filename_prefix: prefix,
          format: 'video/h264-mp4',
          pingpong: false,
          save_output: true,
        },
        _meta: { title: '视频合成输出 (MP4)' },
      };
    } else if (hasNativeSaveVideo) {
      const createVidId = outId;
      graph[createVidId] = {
        class_type: 'CreateVideo',
        inputs: {
          images: [decodeId, 0],
          fps,
        },
        _meta: { title: '封装视频帧序列' },
      };
      const saveVidId = allocateNodeId(graph);
      graph[saveVidId] = {
        class_type: 'SaveVideo',
        inputs: {
          video: [createVidId, 0],
          filename_prefix: prefix,
          format: 'mp4',
          codec: 'h264',
        },
        _meta: { title: '保存原生视频 (MP4)' },
      };
      let tailFrameNodeId = '';
      if (exportTailFrame) {
        const tailSliceId = allocateNodeId(graph);
        graph[tailSliceId] = {
          class_type: 'ImageFromBatch',
          inputs: {
            image: [decodeId, 0],
            batch_index: Math.max(0, (Number(length) || 49) - 1),
            length: 1,
          },
          _meta: { title: '提取分段尾帧' },
        };
        tailFrameNodeId = allocateNodeId(graph);
        graph[tailFrameNodeId] = {
          class_type: 'SaveImage',
          inputs: {
            images: [tailSliceId, 0],
            filename_prefix: `${prefix}_tail`,
          },
          _meta: { title: '输出接力尾帧 (PNG)' },
        };
      }
      return { decodeId, outId: saveVidId, tailFrameNodeId };
    } else if (hasSaveWebm) {
      graph[outId] = {
        class_type: 'SaveWEBM',
        inputs: {
          images: [decodeId, 0],
          filename_prefix: prefix,
          codec: 'vp9',
          fps,
          crf: 24,
        },
        _meta: { title: '保存视频 (WEBM)' },
      };
    } else {
      graph[outId] = {
        class_type: 'SaveAnimatedWEBP',
        inputs: {
          images: [decodeId, 0],
          filename_prefix: prefix,
          fps,
          lossless: false,
          quality: 85,
          method: 'default',
        },
        _meta: { title: '动图/视频输出 (WEBP)' },
      };
    }
  } else {
    graph[outId] = {
      class_type: 'SaveImage',
      inputs: { images: [decodeId, 0], filename_prefix: prefix },
      _meta: { title: '保存成品图像' },
    };
  }

  let tailFrameNodeId = '';
  if (kind === 'video' && exportTailFrame) {
    const tailSliceId = allocateNodeId(graph);
    graph[tailSliceId] = {
      class_type: 'ImageFromBatch',
      inputs: {
        image: [decodeId, 0],
        batch_index: Math.max(0, (Number(length) || 49) - 1),
        length: 1,
      },
      _meta: { title: '提取分段尾帧' },
    };
    tailFrameNodeId = allocateNodeId(graph);
    graph[tailFrameNodeId] = {
      class_type: 'SaveImage',
      inputs: {
        images: [tailSliceId, 0],
        filename_prefix: `${prefix}_tail`,
      },
      _meta: { title: '输出接力尾帧 (PNG)' },
    };
  }
  return { decodeId, outId, tailFrameNodeId };
}

function buildWanConditioningAndLatentNodes(graph, { posNodeRef, negNodeRef, vaeRef, params, isWan22FiveB = false }) {
  const width = params.width || 832;
  const height = params.height || 480;
  const length = params.length || (isWan22FiveB ? 65 : 49);
  if (isWan22FiveB) {
    const inputs = { vae: vaeRef, width, height, length, batch_size: 1 };
    if (params.inputImage) {
      graph['7'] = { class_type: 'LoadImage', inputs: { image: params.inputImage }, _meta: { title: '参考首帧图像' } };
      inputs.start_image = ['7', 0];
    }
    graph['8'] = {
      class_type: 'Wan22ImageToVideoLatent',
      inputs,
      _meta: { title: params.inputImage ? 'Wan 2.2 图生视频潜空间' : 'Wan 2.2 视频潜空间' },
    };
    return { posRef: posNodeRef, negRef: negNodeRef, latentRef: ['8', 0] };
  }

  if (params.endImage) {
    const flfInputs = {
      positive: posNodeRef,
      negative: negNodeRef,
      vae: vaeRef,
      width,
      height,
      length,
      batch_size: 1,
    };
    if (params.inputImage) {
      graph['7a'] = { class_type: 'LoadImage', inputs: { image: params.inputImage }, _meta: { title: '参考首帧图像' } };
      flfInputs.start_image = ['7a', 0];
    }
    graph['7b'] = { class_type: 'LoadImage', inputs: { image: params.endImage }, _meta: { title: '参考尾帧图像' } };
    flfInputs.end_image = ['7b', 0];
    graph['8'] = {
      class_type: 'WanFirstLastFrameToVideo',
      inputs: flfInputs,
      _meta: { title: '首尾帧视频编码 (FLF2V)' },
    };
    return { posRef: ['8', 0], negRef: ['8', 1], latentRef: ['8', 2] };
  }

  if (params.inputImage) {
    graph['7'] = { class_type: 'LoadImage', inputs: { image: params.inputImage }, _meta: { title: '参考首帧图像' } };
    graph['8'] = {
      class_type: 'WanImageToVideo',
      inputs: {
        positive: posNodeRef,
        negative: negNodeRef,
        vae: vaeRef,
        start_image: ['7', 0],
        width,
        height,
        length,
        batch_size: 1,
      },
      _meta: { title: '图生视频编码 (I2V)' },
    };
    return { posRef: ['8', 0], negRef: ['8', 1], latentRef: ['8', 2] };
  }

  graph['8'] = {
    class_type: 'EmptyHunyuanLatentVideo',
    inputs: { width, height, length, batch_size: 1 },
    _meta: { title: '视频潜空间画布' },
  };
  return { posRef: posNodeRef, negRef: negNodeRef, latentRef: ['8', 0] };
}

function resolveSeedValue(seed) {
  const n = Number(seed);
  if (Number.isFinite(n) && n >= 0) return Math.round(n);
  return Math.floor(Math.random() * 2147483647) + 1;
}

/**
 * Compile a structured preset workflow or raw imported graph (applying LoRA chain + overrides).
 */
// Optional pixel-space pass after decoding. Leave the editable source graph intact.
function attachImageUpscaler(graph, params, preset) {
  const name = String(params.imageUpscaler || '').trim();
  if (!name) return;
  if (/[:\x00-\x1f]/.test(name) || name.split(/[\\/]/).some(part => !part || part === '..' || part === '.')) {
    throw new Error('超分模型路径无效，请从本机模型列表重新选择。');
  }
  const nodes = Object.values(graph);
  // Tiered redraw already resizes the decoded image. Reuse that pass instead
  // of appending a second upscale or ignoring the chosen engine.
  if (preset && nodes.some(n => n?.class_type === 'SplitImageToTileList')) {
    const loader = nodes.find(n => n?.class_type === 'UpscaleModelLoader');
    if (!loader) throw new Error('未找到超分模型，请刷新模型目录后重试。');
    loader.inputs.model_name = name;
    loader._meta = { title: '超分模型 (' + name + ')' };
    return;
  }
  const saves = nodes.filter(n => n?.class_type === 'SaveImage');
  if (saves.length !== 1 || !isLinkTuple(saves[0].inputs?.images) || nodes.some(n => n?.class_type === 'ImageUpscaleWithModel')) {
    throw new Error('此工作流已有超分节点或没有唯一的保存节点，请关闭附加超分并在原工作流中设置。');
  }
  const add = (class_type, inputs, title) => {
    const id = allocateNodeId(graph);
    graph[id] = { class_type, inputs, _meta: { title } };
    return [id, 0];
  };
  const model = add('UpscaleModelLoader', { model_name: name }, '加载图片超分引擎');
  const up = add('ImageUpscaleWithModel', { upscale_model: model, image: saves[0].inputs.images }, '图片超分');
  saves[0].inputs.images = params.imageUpscalerHalf === true
    ? add('ImageScaleBy', { image: up, upscale_method: 'lanczos', scale_by: 0.5 }, '缩至模型输出的一半')
    : up;
}

export function compileWorkflowGraph(workflow, options = {}) {
  const result = compileBaseGraph(workflow, options);
  if (workflow?.kind === 'image' && workflow.params?.imageUpscaler) {
    attachImageUpscaler(result.graph, workflow.params, workflow.mode !== 'raw');
  }
  return result;
}

function compileBaseGraph(workflow, { inventory = null, hardware = null } = {}) {
  if (workflow?.mode === 'raw' && workflow.rawGraph) {
    const base = cloneGraph(workflow.rawGraph);
    // Apply param overrides onto matched nodes when user or collab agent adjusted common controls on a raw workflow
    const p = workflow.params || {};

    const resolveLinkedNodeId = (link, predicate, maxDepth = 4) => {
      let cur = Array.isArray(link) ? String(link[0]) : '';
      const visited = new Set();
      for (let depth = 0; depth < maxDepth && cur && !visited.has(cur); depth += 1) {
        visited.add(cur);
        const n = base[cur];
        if (!n || typeof n !== 'object') return '';
        if (predicate(n)) return cur;
        const nextLink = n.inputs?.conditioning || n.inputs?.positive || n.inputs?.samples || n.inputs?.latent_image;
        cur = Array.isArray(nextLink) ? String(nextLink[0]) : '';
      }
      return '';
    };

    const isTextEncodeNode = (n) => (
      n && n.inputs && typeof n.inputs === 'object' && typeof n.inputs.text === 'string'
      && (/CLIPTextEncode|TextEncode|StringLiteral/i.test(String(n.class_type || '')))
    );
    const isEmptyLatentNode = (n) => (
      n && n.inputs && typeof n.inputs === 'object' && ('width' in n.inputs) && ('height' in n.inputs)
      && (/Empty.*Latent/i.test(String(n.class_type || '')))
    );

    const posNodeIds = new Set();
    const negNodeIds = new Set();
    const latentNodeIds = new Set();
    const baseSeed = p.seed != null && p.seed !== '' ? resolveSeedValue(p.seed) : null;
    let seedOffset = 0;

    for (const node of Object.values(base)) {
      if (!node || typeof node !== 'object' || !node.inputs || typeof node.inputs !== 'object') continue;
      const ct = String(node.class_type || '');
      const isPrimarySampler = ct === 'KSampler' || ct === 'KSamplerAdvanced' || ct === 'SamplerCustom';

      if (baseSeed !== null) {
        if (ct === 'KSampler') {
          node.inputs.seed = seedOffset === 0 ? baseSeed : ((baseSeed + seedOffset) % 2147483647) || 1;
          seedOffset += 1;
        } else if (['KSamplerAdvanced', 'RandomNoise', 'SamplerCustom'].includes(ct)) {
          if ('noise_seed' in node.inputs || ct === 'RandomNoise') {
            node.inputs.noise_seed = seedOffset === 0 ? baseSeed : ((baseSeed + seedOffset) % 2147483647) || 1;
            seedOffset += 1;
          }
        }
      }

      if (isPrimarySampler) {
        if (p.steps !== undefined && Number.isFinite(Number(p.steps)) && Number(p.steps) > 0 && 'steps' in node.inputs) {
          node.inputs.steps = Math.round(Number(p.steps));
        }
        if (p.cfg != null && p.cfg !== '' && Number.isFinite(Number(p.cfg)) && Number(p.cfg) >= 0 && 'cfg' in node.inputs) {
          node.inputs.cfg = Number(p.cfg);
        }
        if (p.sampler && typeof p.sampler === 'string' && 'sampler_name' in node.inputs) {
          node.inputs.sampler_name = p.sampler.trim();
        }
        if (p.scheduler && typeof p.scheduler === 'string' && 'scheduler' in node.inputs) {
          node.inputs.scheduler = p.scheduler.trim();
        }
        const pid = resolveLinkedNodeId(node.inputs.positive, isTextEncodeNode);
        if (pid) posNodeIds.add(pid);
        const nid = resolveLinkedNodeId(node.inputs.negative, isTextEncodeNode);
        if (nid && !posNodeIds.has(nid)) negNodeIds.add(nid);
        const lid = resolveLinkedNodeId(node.inputs.latent_image, isEmptyLatentNode);
        if (lid) latentNodeIds.add(lid);
      } else if (ct === 'BasicScheduler') {
        if (p.steps !== undefined && Number.isFinite(Number(p.steps)) && Number(p.steps) > 0 && 'steps' in node.inputs) {
          node.inputs.steps = Math.round(Number(p.steps));
        }
        if (p.scheduler && typeof p.scheduler === 'string' && 'scheduler' in node.inputs) {
          node.inputs.scheduler = p.scheduler.trim();
        }
      } else if (ct === 'KSamplerSelect') {
        if (p.sampler && typeof p.sampler === 'string' && 'sampler_name' in node.inputs) {
          node.inputs.sampler_name = p.sampler.trim();
        }
      } else if (ct === 'SamplerCustomAdvanced') {
        const lid = resolveLinkedNodeId(node.inputs.latent_image, isEmptyLatentNode);
        if (lid) latentNodeIds.add(lid);
      } else if (ct === 'BasicGuider') {
        const pid = resolveLinkedNodeId(node.inputs.conditioning, isTextEncodeNode);
        if (pid) posNodeIds.add(pid);
      } else if (ct === 'CFGGuider') {
        if (p.cfg != null && p.cfg !== '' && Number.isFinite(Number(p.cfg)) && Number(p.cfg) >= 0 && 'cfg' in node.inputs) {
          node.inputs.cfg = Number(p.cfg);
        }
        const pid = resolveLinkedNodeId(node.inputs.positive, isTextEncodeNode);
        if (pid) posNodeIds.add(pid);
        const nid = resolveLinkedNodeId(node.inputs.negative, isTextEncodeNode);
        if (nid && !posNodeIds.has(nid)) negNodeIds.add(nid);
      }
    }

    if (typeof p.positive === 'string') {
      for (const pid of posNodeIds) {
        if (base[pid]?.inputs) base[pid].inputs.text = String(p.positive);
      }
    }
    if (typeof p.negative === 'string') {
      for (const nid of negNodeIds) {
        if (!posNodeIds.has(nid) && base[nid]?.inputs) base[nid].inputs.text = String(p.negative);
      }
    }
    if (!latentNodeIds.size) {
      for (const [id, node] of Object.entries(base)) {
        if (isEmptyLatentNode(node)) latentNodeIds.add(id);
      }
    }
    if (p.width !== undefined && Number.isFinite(Number(p.width)) && Number(p.width) > 0) {
      for (const lid of latentNodeIds) {
        if (base[lid]?.inputs) base[lid].inputs.width = Math.round(Number(p.width));
      }
    }
    if (p.height !== undefined && Number.isFinite(Number(p.height)) && Number(p.height) > 0) {
      for (const lid of latentNodeIds) {
        if (base[lid]?.inputs) base[lid].inputs.height = Math.round(Number(p.height));
      }
    }

    const preferModelOnly = true;
    const loraApplied = applyLorasToGraph(base, workflow.loras || [], {
      preferModelOnly,
      managedLoraNodeIds: Array.isArray(workflow.managedLoraNodeIds) ? workflow.managedLoraNodeIds : [],
    });
    return {
      graph: loraApplied.graph,
      managedLoraNodeIds: loraApplied.managedLoraNodeIds || [],
      loraWarning: loraApplied.ok ? '' : loraApplied.reason,
    };
  }

  const p = workflow?.params || {};
  const m = workflow?.baseModels || {};
  // 2026-12-22 评审 P0-2：默认家族与 lora-manager 的家族校验共用同一常量，避免两边默认值漂移。
  // 下游仍按原始 loaderFamily（wan_video / wan22_moe_video …）分支，这里不归一化。
  const family = workflow?.loaderFamily || DEFAULT_WORKFLOW_LOADER_FAMILY;
  const seed = resolveSeedValue(p.seed);
  const g = {};

  if (family === 'sdxl' || family === 'sd15') {
    const isSd15 = family === 'sd15';
    g['1'] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: m.checkpoint || (isSd15 ? 'Counterfeit-V3.0_fix_fp16.safetensors' : 'Illustrious-XL-v1.0.safetensors') }, _meta: { title: isSd15 ? 'SD1.5 超轻底模加载' : 'SDXL 底模加载' } };
    g['2'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: String(p.positive || '') }, _meta: { title: '正向提示词' } };
    g['3'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };
    g['4'] = { class_type: 'EmptyLatentImage', inputs: { width: p.width || (isSd15 ? 512 : 1024), height: p.height || (isSd15 ? 768 : 1344), batch_size: 1 }, _meta: { title: '画布尺寸' } };
    g['5'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
        seed,
        steps: p.steps || (isSd15 ? 24 : 26),
        cfg: p.cfg || (isSd15 ? 7.0 : 5.5),
        sampler_name: p.sampler || 'euler_ancestral',
        scheduler: p.scheduler || 'normal',
        denoise: 1.0,
      },
      _meta: { title: '主采样器' },
    };
    let latentOut = ['5', 0];
    if (p.hiresEnabled) {
      g['6'] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['5', 0], upscale_method: 'bilinear', scale_by: p.hiresScale || (isSd15 ? 1.5 : 1.25) }, _meta: { title: '潜空间放大' } };
      g['7'] = {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['6', 0],
          seed: seed + 1,
          steps: p.hiresSteps || 8,
          cfg: Math.max(2.0, Math.min(5.0, (p.cfg || (isSd15 ? 7.0 : 5.5)) * 0.6)),
          sampler_name: p.sampler || 'euler_ancestral',
          scheduler: 'simple',
          denoise: p.hiresDenoise || (isSd15 ? 0.45 : 0.3),
        },
        _meta: { title: '高清细化采样' },
      };
      latentOut = ['7', 0];
    }
    buildDecodeAndSaveNodes(g, { samplesRef: latentOut, vaeRef: ['1', 2], tiledVae: p.tiledVae !== false, kind: 'image', prefix: isSd15 ? 'agentchat_sd15' : 'agentchat_sdxl', inventory });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: false });
    return { graph: loraRes.graph, managedLoraNodeIds: loraRes.managedLoraNodeIds || [], loraWarning: loraRes.ok ? '' : loraRes.reason };
  }

  if (family === 'flux') {
    const unetName = m.unet || 'flux1-dev-Q5_K_M.gguf';
    const isGguf = /\.gguf$/i.test(unetName);
    g['1'] = isGguf
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: 'Flux GGUF 底模' } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: 'Flux 底模' } };
    g['2'] = {
      class_type: 'DualCLIPLoader',
      inputs: {
        clip_name1: m.clip1 || 'clip_l.safetensors',
        clip_name2: m.clip2 || 't5xxl_fp8_e4m3fn.safetensors',
        type: 'flux',
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: 'Flux 双文本编码器' },
    };
    g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'ae.safetensors' }, _meta: { title: 'Flux VAE' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '正向提示词' } };
    g['5'] = { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: p.guidance || 3.5 }, _meta: { title: 'Flux Guidance' } };
    g['6'] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] }, _meta: { title: '空负向条件' } };
    g['7'] = { class_type: 'EmptySD3LatentImage', inputs: { width: p.width || 1024, height: p.height || 1024, batch_size: 1 }, _meta: { title: '画布尺寸' } };
    g['8'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['5', 0],
        negative: ['6', 0],
        latent_image: ['7', 0],
        seed,
        steps: p.steps || 20,
        cfg: p.cfg || 1.0,
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: 'Flux 采样器' },
    };
    buildDecodeAndSaveNodes(g, { samplesRef: ['8', 0], vaeRef: ['3', 0], tiledVae: p.tiledVae !== false, kind: 'image', prefix: 'agentchat_flux', inventory });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return { graph: loraRes.graph, managedLoraNodeIds: loraRes.managedLoraNodeIds || [], loraWarning: loraRes.ok ? '' : loraRes.reason };
  }

  if (family === 'wan_video') {
    const unetName = m.unet || 'wan2.1-i2v-14b-480p-Q4_K_M.gguf';
    const isGguf = /\.gguf$/i.test(unetName);
    const isWan22FiveB = /wan2\.?2.*vae/i.test(String(m.vae || '')) || workflow?.presetId === 'wan22-ti2v-5b-gguf';
    g['1'] = isGguf
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: 'Wan 视频底模 (GGUF)' } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: 'Wan 视频底模' } };
    g['2'] = {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: m.clip || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        type: resolveClipType(inventory, ['wan']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: 'UMT5 编码器' },
    };
    g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'wan_2.1_vae.safetensors' }, _meta: { title: 'Wan VAE' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频运动描述' } };
    g['5'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };
    g['6'] = { class_type: 'ModelSamplingSD3', inputs: { model: ['1', 0], shift: 8.0 }, _meta: { title: 'Wan 时间步重排' } };
    let wanModelRef = ['6', 0];
    if (p.easyCacheEnabled === true) {
      const ecThresh = Math.round(Math.max(0.05, Math.min(0.6, Number(p.easyCacheThreshold) || 0.2)) * 100) / 100;
      g['6_ec'] = {
        class_type: 'EasyCache',
        inputs: { model: wanModelRef, reuse_threshold: ecThresh, start_percent: 0.15, end_percent: 0.95, verbose: false },
        _meta: { title: `⚡ EasyCache 智能跳步 (${ecThresh})` },
      };
      wanModelRef = ['6_ec', 0];
    }
    const { posRef, negRef, latentRef } = buildWanConditioningAndLatentNodes(g, {
      posNodeRef: ['4', 0],
      negNodeRef: ['5', 0],
      vaeRef: ['3', 0],
      params: p,
      isWan22FiveB,
    });
    g['9'] = {
      class_type: 'KSampler',
      inputs: {
        model: wanModelRef,
        positive: posRef,
        negative: negRef,
        latent_image: latentRef,
        seed,
        steps: p.steps || 8,
        cfg: p.cfg || 1.0,
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: '视频采样器' },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['9', 0],
      vaeRef: ['3', 0],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 16,
      length: p.length || 49,
      exportTailFrame: Boolean(p.exportTailFrame),
      prefix: 'agentchat_wan',
      inventory,
    });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return {
      graph: loraRes.graph,
      managedLoraNodeIds: loraRes.managedLoraNodeIds || [],
      loraWarning: loraRes.ok ? '' : loraRes.reason,
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
    };
  }

  if (family === 'wan22_moe_video') {
    const highName = m.unetHigh || m.unet || 'Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf';
    const lowName = m.unetLow || m.unet || 'Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf';
    const makeUnetNode = (name, title) => (/\.gguf$/i.test(name)
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: name }, _meta: { title } }
      : { class_type: 'UNETLoader', inputs: { unet_name: name, weight_dtype: 'default' }, _meta: { title } });
    g['1a'] = makeUnetNode(highName, 'Wan 2.2 高噪专家 (HighNoise)');
    g['1b'] = makeUnetNode(lowName, 'Wan 2.2 低噪专家 (LowNoise)');
    g['2'] = {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: m.clip || 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        type: resolveClipType(inventory, ['wan']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: 'UMT5 编码器' },
    };
    g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'wan_2.1_vae.safetensors' }, _meta: { title: 'Wan VAE' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频运动描述' } };
    g['5'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };

    // Chain optional LightX2V 4-step accelerator LoRAs + any enabled user LoRAs across both HighNoise and LowNoise branches
    let highModelRef = ['1a', 0];
    let lowModelRef = ['1b', 0];
    const moeLoraIds = [];
    const lightx2vEnabled = Boolean(p.lightx2vEnabled);
    if (lightx2vEnabled) {
      const isT2vMoe = /t2v/i.test(String(workflow?.presetId || '')) || (/t2v/i.test(highName) && !/i2v/i.test(highName));
      const invLoras = Array.isArray(inventory?.loras) ? inventory.loras : [];
      const highPatterns = isT2vMoe
        ? [/wan[_.-]?2[._-]?2.*t2v.*high.*(lightx2v|lightning)/i, /wan[_.-]?2[._-]?2.*t2v.*(lightx2v|lightning).*high/i]
        : [/wan[_.-]?2[._-]?2.*i2v.*high.*(lightx2v|lightning)/i, /wan[_.-]?2[._-]?2.*i2v.*(lightx2v|lightning).*high/i];
      const lowPatterns = isT2vMoe
        ? [/wan[_.-]?2[._-]?2.*t2v.*low.*(lightx2v|lightning)/i, /wan[_.-]?2[._-]?2.*t2v.*(lightx2v|lightning).*low/i]
        : [/wan[_.-]?2[._-]?2.*i2v.*low.*(lightx2v|lightning)/i, /wan[_.-]?2[._-]?2.*i2v.*(lightx2v|lightning).*low/i];
      const matchInvLora = (patterns) => {
        for (const pat of patterns) {
          const hit = invLoras.find((n) => pat.test(String(n)));
          if (hit) return String(hit);
        }
        return '';
      };
      const defaultHighL2v = isT2vMoe
        ? 'Wan2.2-Lightning_T2V-v1.1-A14B-4steps-lora_HIGH_fp16.safetensors'
        : 'Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors';
      const defaultLowL2v = isT2vMoe
        ? 'Wan2.2-Lightning_T2V-v1.1-A14B-4steps-lora_LOW_fp16.safetensors'
        : 'Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors';
      const l2vHighName = String(m.loraLightx2vHigh || '').trim() || matchInvLora(highPatterns) || defaultHighL2v;
      const l2vLowName = String(m.loraLightx2vLow || '').trim() || matchInvLora(lowPatterns) || defaultLowL2v;
      const rawStrength = Number(p.lightx2vStrength);
      const l2vLowStrength = Number.isFinite(rawStrength) && rawStrength > 0 ? Math.max(0.1, Math.min(2.0, rawStrength)) : 1.0;
      const rawHighStrength = Number(p.lightx2vHighStrength);
      // Community consensus for Wan 2.2 I2V anime/character fidelity: HighNoise LightX2V at 0.80 prevents face re-sculpting/melting while LowNoise stays 1.0
      const l2vHighStrength = Number.isFinite(rawHighStrength) && rawHighStrength > 0
        ? Math.max(0.1, Math.min(2.0, rawHighStrength))
        : (Number.isFinite(rawStrength) && rawStrength > 0 ? l2vLowStrength : (isT2vMoe ? 1.0 : 0.8));

      g['1a_l2v'] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: highModelRef, lora_name: l2vHighName, strength_model: l2vHighStrength },
        _meta: { title: `⚡ LightX2V 高噪加速 LoRA (${l2vHighStrength})`, agentchatManagedLora: true },
      };
      highModelRef = ['1a_l2v', 0];
      moeLoraIds.push('1a_l2v');

      g['1b_l2v'] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: lowModelRef, lora_name: l2vLowName, strength_model: l2vLowStrength },
        _meta: { title: `⚡ LightX2V 低噪加速 LoRA (${l2vLowStrength})`, agentchatManagedLora: true },
      };
      lowModelRef = ['1b_l2v', 0];
      moeLoraIds.push('1b_l2v');
    }
    const sviProEnabled = Boolean(p.sviProEnabled);
    if (sviProEnabled) {
      const invLoras = Array.isArray(inventory?.loras) ? inventory.loras : [];
      const sviHighName = (invLoras.includes(m.sviHigh) && m.sviHigh) || invLoras.find((n) => /svi[_.-]?v2[_.-]?pro.*wan2\.?2.*high/i.test(String(n)))
        || 'SVI_v2_PRO_Wan2.2-I2V-A14B_HIGH_lora_rank_128_fp16.safetensors';
      const sviLowName = (invLoras.includes(m.sviLow) && m.sviLow) || invLoras.find((n) => /svi[_.-]?v2[_.-]?pro.*wan2\.?2.*low/i.test(String(n)))
        || 'SVI_v2_PRO_Wan2.2-I2V-A14B_LOW_lora_rank_128_fp16.safetensors';
      g['1a_svi'] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: highModelRef, lora_name: String(sviHighName), strength_model: 1.0 },
        _meta: { title: '🔒 SVI 2.0 Pro 高噪锁脸 LoRA', agentchatManagedLora: true },
      };
      highModelRef = ['1a_svi', 0];
      moeLoraIds.push('1a_svi');

      g['1b_svi'] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: lowModelRef, lora_name: String(sviLowName), strength_model: 1.0 },
        _meta: { title: '🔒 SVI 2.0 Pro 低噪锁脸 LoRA', agentchatManagedLora: true },
      };
      lowModelRef = ['1b_svi', 0];
      moeLoraIds.push('1b_svi');
    }
    let moeLoraSeq = 0;
    for (const lora of Array.isArray(workflow?.loras) ? workflow.loras : []) {
      if (!lora || lora.enabled === false || !lora.name) continue;
      const strength = Number.isFinite(Number(lora.strengthModel)) ? Number(lora.strengthModel) : (Number(lora.strength) || 1.0);
      const hid = `1a_lora_${moeLoraSeq}`;
      g[hid] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: highModelRef, lora_name: String(lora.name), strength_model: strength },
        _meta: { title: `HighNoise LoRA: ${lora.name}`, agentchatManagedLora: true },
      };
      highModelRef = [hid, 0];
      moeLoraIds.push(hid);
      const lid = `1b_lora_${moeLoraSeq}`;
      g[lid] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { model: lowModelRef, lora_name: String(lora.name), strength_model: strength },
        _meta: { title: `LowNoise LoRA: ${lora.name}`, agentchatManagedLora: true },
      };
      lowModelRef = [lid, 0];
      moeLoraIds.push(lid);
      moeLoraSeq += 1;
    }

    g['6a'] = { class_type: 'ModelSamplingSD3', inputs: { model: highModelRef, shift: 5.0 }, _meta: { title: '高噪专家时间步 (Shift 5.0)' } };
    g['6b'] = { class_type: 'ModelSamplingSD3', inputs: { model: lowModelRef, shift: 5.0 }, _meta: { title: '低噪专家时间步 (Shift 5.0)' } };

    const rawStepsNum = Number(p.steps);
    const totalSteps = Math.max(2, Math.round(Number.isFinite(rawStepsNum) && rawStepsNum > 0 ? rawStepsNum : (lightx2vEnabled ? 6 : 20)));
    let highSamplerModelRef = ['6a', 0];
    let lowSamplerModelRef = ['6b', 0];
    // Never stack EasyCache onto 4~6 step LightX2V distilled runs (only 2-3 steps per expert -> skipping steps leaves rings/noise)
    if (p.easyCacheEnabled === true && (!lightx2vEnabled || totalSteps >= 8)) {
      const ecThresh = Math.round(Math.max(0.05, Math.min(0.6, Number(p.easyCacheThreshold) || 0.2)) * 100) / 100;
      g['6a_ec'] = {
        class_type: 'EasyCache',
        inputs: { model: highSamplerModelRef, reuse_threshold: ecThresh, start_percent: 0.15, end_percent: 0.95, verbose: false },
        _meta: { title: `⚡ EasyCache 高噪跳步 (${ecThresh})` },
      };
      g['6b_ec'] = {
        class_type: 'EasyCache',
        inputs: { model: lowSamplerModelRef, reuse_threshold: ecThresh, start_percent: 0.15, end_percent: 0.95, verbose: false },
        _meta: { title: `⚡ EasyCache 低噪跳步 (${ecThresh})` },
      };
      highSamplerModelRef = ['6a_ec', 0];
      lowSamplerModelRef = ['6b_ec', 0];
    }

    const cleanStartImg = String(p.inputImage || '').trim();
    const cleanEndImg = String(p.endImage || '').trim();
    const cleanPrevLatent = String(p.prevLatentFile || '').trim();
    let posRef;
    let negRef;
    let latentRef;
    if (sviProEnabled && cleanStartImg && !cleanEndImg) {
      const alignedW = Math.max(256, Math.round((Number(p.width) || 480) / 16) * 16);
      const alignedH = Math.max(256, Math.round((Number(p.height) || 832) / 16) * 16);
      const alignedLen = Math.max(9, Math.round(((Number(p.length) || 49) - 1) / 4) * 4 + 1);
      g['7'] = {
        class_type: 'LoadImage',
        inputs: { image: cleanStartImg },
        _meta: { title: '🔒 锚点原图 (始终锁第 1 帧人脸)' },
      };
      g['7_sc'] = {
        class_type: 'ImageScale',
        inputs: { image: ['7', 0], upscale_method: 'lanczos', width: alignedW, height: alignedH, crop: 'center' },
        _meta: { title: `锚点画幅对齐 (${alignedW}×${alignedH})` },
      };
      g['7_enc'] = {
        class_type: 'VAEEncode',
        inputs: { pixels: ['7_sc', 0], vae: ['3', 0] },
        _meta: { title: '锚点图潜空间编码' },
      };
      const sviInputs = {
        positive: ['4', 0],
        negative: ['5', 0],
        length: alignedLen,
        anchor_samples: ['7_enc', 0],
        motion_latent_count: Math.max(1, Math.min(5, Math.round(Number(p.sviMotionLatentCount) || 1))),
      };
      if (cleanPrevLatent) {
        g['7_prev'] = {
          class_type: 'LoadLatent',
          inputs: { latent: cleanPrevLatent },
          _meta: { title: '上段尾帧潜空间接力 (无损)' },
        };
        sviInputs.prev_samples = ['7_prev', 0];
      }
      g['8'] = {
        class_type: 'WanImageToVideoSVIPro',
        inputs: sviInputs,
        _meta: { title: cleanPrevLatent ? '🔒 SVI 2.0 Pro 锚点锁脸续拍' : '🔒 SVI 2.0 Pro 锚点锁脸首段' },
      };
      posRef = ['8', 0];
      negRef = ['8', 1];
      latentRef = ['8', 2];
    } else {
      const condOut = buildWanConditioningAndLatentNodes(g, {
        posNodeRef: ['4', 0],
        negNodeRef: ['5', 0],
        vaeRef: ['3', 0],
        params: p,
        isWan22FiveB: false,
      });
      posRef = condOut.posRef;
      negRef = condOut.negRef;
      latentRef = condOut.latentRef;
    }
    // Exact 50% split (2+2 for 4-step, 3+3 for 6-step, 4+4 for 8-step, 10+10 for 20-step) matches LightX2V distillation schedule and prevents structural/face warping
    const splitStep = Math.max(1, Math.min(totalSteps - 1, Math.floor(totalSteps / 2)));
    const rawCfgNum = Number(p.cfg);
    const effCfg = Number.isFinite(rawCfgNum) && rawCfgNum > 0 ? rawCfgNum : (lightx2vEnabled ? 1.0 : 3.5);
    const effLowCfg = (p.lowNoiseCfgOne === true || lightx2vEnabled) ? 1.0 : effCfg;
    const effSampler = p.sampler || 'euler';
    const effScheduler = p.scheduler || 'simple';

    g['9a'] = {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: highSamplerModelRef,
        add_noise: 'enable',
        noise_seed: seed,
        steps: totalSteps,
        cfg: effCfg,
        sampler_name: effSampler,
        scheduler: effScheduler,
        positive: posRef,
        negative: negRef,
        latent_image: latentRef,
        start_at_step: 0,
        end_at_step: splitStep,
        return_with_leftover_noise: 'enable',
      },
      _meta: { title: `高噪专家采样 (0~${splitStep})` },
    };
    g['9b'] = {
      class_type: 'KSamplerAdvanced',
      inputs: {
        model: lowSamplerModelRef,
        add_noise: 'disable',
        noise_seed: seed,
        steps: totalSteps,
        cfg: effLowCfg,
        sampler_name: effSampler,
        scheduler: effScheduler,
        positive: posRef,
        negative: negRef,
        latent_image: ['9a', 0],
        start_at_step: splitStep,
        end_at_step: totalSteps,
        return_with_leftover_noise: 'disable',
      },
      _meta: { title: `低噪专家细化 (${splitStep}~${totalSteps})` },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['9b', 0],
      vaeRef: ['3', 0],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 16,
      length: p.length || 49,
      exportTailFrame: Boolean(p.exportTailFrame) && !sviProEnabled,
      prefix: 'agentchat_wan22_moe',
      inventory,
    });
    let tailLatentNodeId = '';
    if (sviProEnabled && p.exportTailLatent === true) {
      g['10_lat'] = {
        class_type: 'SaveLatent',
        inputs: { samples: ['9b', 0], filename_prefix: 'latents/agentchat_svi' },
        _meta: { title: '保存潜空间供 SVI 下段无损接力' },
      };
      tailLatentNodeId = '10_lat';
    }
    return {
      graph: g,
      managedLoraNodeIds: moeLoraIds,
      loraWarning: '',
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
      tailLatentNodeId,
    };
  }

  if (family === 'ltx_video') {
    g['1'] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: m.checkpoint || 'ltx-video-2b-v0.9.5.safetensors' }, _meta: { title: 'LTX-Video 底模' } };
    g['2'] = {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: m.clip || 't5xxl_fp8_e4m3fn_scaled.safetensors',
        type: resolveClipType(inventory, ['ltxv']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: 'T5 文本编码器' },
    };
    g['3'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频正向提示词' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };
    g['5'] = { class_type: 'LTXVConditioning', inputs: { positive: ['3', 0], negative: ['4', 0], frame_rate: p.fps || 24 }, _meta: { title: 'LTX 帧率条件' } };
    let posRef = ['5', 0];
    let negRef = ['5', 1];
    let latentRef;
    if (p.inputImage) {
      g['6'] = { class_type: 'LoadImage', inputs: { image: p.inputImage }, _meta: { title: '参考首帧图像' } };
      g['6b'] = {
        class_type: 'LTXVImgToVideo',
        inputs: {
          positive: ['5', 0],
          negative: ['5', 1],
          vae: ['1', 2],
          image: ['6', 0],
          width: p.width || 768,
          height: p.height || 512,
          length: p.length || 97,
          batch_size: 1,
          strength: 1.0,
        },
        _meta: { title: 'LTX 图生视频编码 (I2V)' },
      };
      posRef = ['6b', 0];
      negRef = ['6b', 1];
      latentRef = ['6b', 2];
    } else {
      g['6'] = { class_type: 'EmptyLTXVLatentVideo', inputs: { width: p.width || 768, height: p.height || 512, length: p.length || 97, batch_size: 1 }, _meta: { title: '视频潜空间画布' } };
      latentRef = ['6', 0];
    }
    g['7'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: posRef,
        negative: negRef,
        latent_image: latentRef,
        seed,
        steps: p.steps || 25,
        cfg: p.cfg || 3.0,
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: 'LTX 视频采样' },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['7', 0],
      vaeRef: ['1', 2],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 24,
      length: p.length || 97,
      exportTailFrame: Boolean(p.exportTailFrame),
      prefix: 'agentchat_ltx',
      inventory,
    });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return {
      graph: loraRes.graph,
      managedLoraNodeIds: loraRes.managedLoraNodeIds || [],
      loraWarning: loraRes.ok ? '' : loraRes.reason,
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
    };
  }

  if (family === 'hunyuan_video') {
    const unetName = m.unet || 'hunyuan-video-t2v-720p-Q4_K_M.gguf';
    const isGguf = /\.gguf$/i.test(unetName);
    g['1'] = isGguf
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: '混元视频 GGUF 底模' } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: '混元视频底模' } };
    g['2'] = {
      class_type: 'DualCLIPLoader',
      inputs: {
        clip_name1: m.clip1 || 'clip_l.safetensors',
        clip_name2: m.clip2 || 'llava_llama3_fp8_scaled.safetensors',
        type: resolveClipType(inventory, ['hunyuan_video']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: '混元双文本编码器' },
    };
    g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'hunyuan_video_vae_bf16.safetensors' }, _meta: { title: '混元视频 VAE' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频运动描述' } };
    g['5'] = { class_type: 'FluxGuidance', inputs: { conditioning: ['4', 0], guidance: p.guidance || 6.0 }, _meta: { title: '混元引导系数' } };
    g['6'] = { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] }, _meta: { title: '空负向条件' } };
    g['7'] = {
      class_type: 'EmptyHunyuanLatentVideo',
      inputs: { width: p.width || 640, height: p.height || 368, length: p.length || 41, batch_size: 1 },
      _meta: { title: '混元潜空间视频' },
    };
    g['8'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['5', 0],
        negative: ['6', 0],
        latent_image: ['7', 0],
        seed,
        steps: p.steps || 22,
        cfg: p.cfg || 1.0,
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: '混元视频采样' },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['8', 0],
      vaeRef: ['3', 0],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 24,
      length: p.length || 41,
      exportTailFrame: Boolean(p.exportTailFrame),
      prefix: 'agentchat_hunyuan',
      inventory,
    });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return {
      graph: loraRes.graph,
      managedLoraNodeIds: loraRes.managedLoraNodeIds || [],
      loraWarning: loraRes.ok ? '' : loraRes.reason,
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
    };
  }

  if (family === 'hunyuan15_video') {
    const unetName = m.unet || 'hunyuanvideo1.5_480p_i2v_cfg_distilled_fp8_scaled.safetensors';
    const isGguf = /\.gguf$/i.test(unetName);
    g['1'] = isGguf
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: '混元 1.5 GGUF 底模' } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: '混元 1.5 视频底模' } };
    g['2'] = {
      class_type: 'DualCLIPLoader',
      inputs: {
        clip_name1: m.clip1 || 'qwen_2.5_vl_7b_fp8_scaled.safetensors',
        clip_name2: m.clip2 || 'byt5_small_glyphxl_fp16.safetensors',
        type: resolveClipType(inventory, ['hunyuan_video_15', 'hunyuan_video']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: '混元 1.5 双文本编码器 (Qwen2.5-VL + ByT5)' },
    };
    g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'hunyuanvideo15_vae_fp16.safetensors' }, _meta: { title: '混元 1.5 视频 VAE' } };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频正向提示词' } };
    g['5'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };
    let posRef = ['4', 0];
    let negRef = ['5', 0];
    let latentRef;
    if (p.inputImage) {
      g['6'] = { class_type: 'LoadImage', inputs: { image: p.inputImage }, _meta: { title: '参考首帧图像' } };
      g['6b'] = {
        class_type: 'HunyuanVideo15ImageToVideo',
        inputs: {
          positive: ['4', 0],
          negative: ['5', 0],
          vae: ['3', 0],
          start_image: ['6', 0],
          width: p.width || 832,
          height: p.height || 480,
          length: p.length || 65,
          batch_size: 1,
        },
        _meta: { title: '混元 1.5 图生视频编码 (I2V)' },
      };
      posRef = ['6b', 0];
      negRef = ['6b', 1];
      latentRef = ['6b', 2];
    } else {
      g['6'] = {
        class_type: 'EmptyHunyuanVideo15Latent',
        inputs: { width: p.width || 832, height: p.height || 480, length: p.length || 65, batch_size: 1 },
        _meta: { title: '混元 1.5 潜空间视频' },
      };
      latentRef = ['6', 0];
    }
    g['7'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: posRef,
        negative: negRef,
        latent_image: latentRef,
        seed,
        steps: p.steps || 24,
        cfg: p.cfg || 1.0,
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: '混元 1.5 视频采样' },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['7', 0],
      vaeRef: ['3', 0],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 24,
      length: p.length || 65,
      exportTailFrame: Boolean(p.exportTailFrame),
      prefix: 'agentchat_hunyuan15',
      inventory,
    });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return {
      graph: loraRes.graph,
      managedLoraNodeIds: loraRes.managedLoraNodeIds || [],
      loraWarning: loraRes.ok ? '' : loraRes.reason,
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
    };
  }

  if (family === 'minimax_h3_video' || family === 'ltx2_video') {
    const isH3 = family === 'minimax_h3_video';
    const unetName = m.unet || (isH3 ? 'minimax_h3_fl2va_pruned-Q4_K.gguf' : 'ltx-2.5-22b-distilled-transformer-nvfp4.safetensors');
    const isGguf = /\.gguf$/i.test(unetName);
    g['1'] = isGguf
      ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: isH3 ? 'MiniMax H3 GGUF 底模' : 'LTX-2.5 GGUF 底模' } }
      : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: isH3 ? 'MiniMax H3 视频底模' : 'LTX-2.5 视频底模' } };
    g['2'] = {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: m.clip || (isH3 ? 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors' : 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors'),
        type: resolveClipType(inventory, isH3 ? ['minimax_h3', 'qwen_image'] : ['ltxv', 'gemma']),
        device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
      },
      _meta: { title: isH3 ? 'Qwen3-VL 32B 编码器' : 'Gemma4-12B 编码器' },
    };
    g['3'] = {
      class_type: 'VAELoader',
      inputs: { vae_name: m.vae || (isH3 ? 'minimax_h3_video_vae_int8_convrot.safetensors' : 'ltx-2.5-video-vae-bf16.safetensors') },
      _meta: { title: isH3 ? 'MiniMax H3 视频 VAE' : 'LTX-2.5 视频 VAE' },
    };
    g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '视频正向提示词' } };
    g['5'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };
    g['6'] = {
      class_type: isH3 ? 'EmptyHunyuanLatentVideo' : 'EmptyLTXVLatentVideo',
      inputs: { width: p.width || 832, height: p.height || 480, length: p.length || 65, batch_size: 1 },
      _meta: { title: isH3 ? 'MiniMax H3 潜空间画布' : 'LTX-2.5 潜空间画布' },
    };
    g['7'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        seed,
        steps: p.steps || (isH3 ? 24 : 8),
        cfg: p.cfg || (isH3 ? 4.0 : 1.0),
        sampler_name: p.sampler || 'euler',
        scheduler: p.scheduler || 'simple',
        denoise: 1.0,
      },
      _meta: { title: isH3 ? 'MiniMax H3 视频采样' : 'LTX-2.5 视频采样' },
    };
    const decodeInfo = buildDecodeAndSaveNodes(g, {
      samplesRef: ['7', 0],
      vaeRef: ['3', 0],
      tiledVae: p.tiledVae !== false,
      kind: 'video',
      fps: p.fps || 24,
      length: p.length || 65,
      exportTailFrame: Boolean(p.exportTailFrame),
      prefix: isH3 ? 'agentchat_minimax_h3' : 'agentchat_ltx25',
      inventory,
    });
    const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
    return {
      graph: loraRes.graph,
      managedLoraNodeIds: loraRes.managedLoraNodeIds || [],
      loraWarning: loraRes.ok ? '' : loraRes.reason,
      videoOutNodeId: decodeInfo.outId,
      tailFrameNodeId: decodeInfo.tailFrameNodeId || '',
    };
  }

  // Default & Anima / Qwen-Image / Z-Image UNET + CLIPLoader + VAELoader family
  const unetName = m.unet || 'anima-turbo-v1.1-Q8_0.gguf';
  const isGguf = /\.gguf$/i.test(unetName);
  const clipTypePreferred = family === 'qwen_image'
    ? ['qwen_image', 'lumina2', 'stable_diffusion']
    : (family === 'moss_image'
      ? ['moss_image', 'flux2', 'qwen_image', 'lumina2', 'stable_diffusion']
      : (family === 'flux2'
        ? ['flux2', 'qwen_image', 'lumina2', 'stable_diffusion']
        : (family === 'sd3_unet' ? ['lumina2', 'sd3', 'stable_diffusion'] : ['lumina2', 'stable_diffusion'])));

  g['1'] = isGguf
    ? { class_type: 'UnetLoaderGGUF', inputs: { unet_name: unetName }, _meta: { title: 'GGUF 底模加载' } }
    : { class_type: 'UNETLoader', inputs: { unet_name: unetName, weight_dtype: 'default' }, _meta: { title: '扩散底模加载' } };
  g['2'] = {
    class_type: 'CLIPLoader',
    inputs: {
      clip_name: m.clip || 'qwen_3_06b_base.safetensors',
      type: resolveClipType(inventory, clipTypePreferred),
      device: p.clipDevice === 'cpu' ? 'cpu' : 'default',
    },
    _meta: { title: '文本编码器' },
  };
  g['3'] = { class_type: 'VAELoader', inputs: { vae_name: m.vae || 'qwen_image_vae.safetensors' }, _meta: { title: 'VAE 解码器' } };
  g['4'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.positive || '') }, _meta: { title: '正向提示词' } };
  g['5'] = { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: String(p.negative || '') }, _meta: { title: '负向提示词' } };

  // IMG2IMG-REFINE（2026-12-19）：智能精修走这里。传了 inputImage 时不再用空白画布，
  // 而是加载上一张成品 → 按画幅缩放 → 编码进潜空间，主采样器按 refineDenoise 在原图上重绘。
  // 这样构图和人物保留，只修正瑕疵、细化画风。
  const refineSource = String(p.inputImage || '').trim();
  if (refineSource && workflow?.kind === 'image') {
    const refineDenoise = Math.max(0.05, Math.min(1, Number(p.refineDenoise ?? 0.35)));
    g['6'] = { class_type: 'LoadImage', inputs: { image: refineSource }, _meta: { title: '🎨 精修原图' } };
    g['6a'] = {
      class_type: 'ImageScale',
      inputs: { image: ['6', 0], upscale_method: 'lanczos', width: p.width || 1024, height: p.height || 1536, crop: 'center' },
      _meta: { title: '原图对齐画幅' },
    };
    g['6b'] = { class_type: 'VAEEncode', inputs: { pixels: ['6a', 0], vae: ['3', 0] }, _meta: { title: '原图潜空间编码' } };
    g['7'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6b', 0],
        seed,
        steps: p.steps || 12,
        cfg: p.cfg || 4.5,
        sampler_name: p.sampler || 'dpmpp_2m_sde_gpu',
        scheduler: p.scheduler || 'sgm_uniform',
        denoise: refineDenoise,
      },
      _meta: { title: `主采样器（原图重绘 ${refineDenoise.toFixed(2)}）` },
    };
  } else {
    g['6'] = { class_type: 'EmptySD3LatentImage', inputs: { width: p.width || 1024, height: p.height || 1536, batch_size: 1 }, _meta: { title: '潜空间画布' } };
    g['7'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['6', 0],
        seed,
        steps: p.steps || 12,
        cfg: p.cfg || 4.5,
        sampler_name: p.sampler || 'dpmpp_2m_sde_gpu',
        scheduler: p.scheduler || 'sgm_uniform',
        denoise: 1.0,
      },
      _meta: { title: '主采样器' },
    };
  }

  let latentRef = ['7', 0];
  if (p.hiresEnabled) {
    g['8'] = { class_type: 'LatentUpscaleBy', inputs: { samples: ['7', 0], upscale_method: 'bilinear', scale_by: p.hiresScale || 1.3 }, _meta: { title: '潜空间放大' } };
    g['9'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['4', 0],
        negative: ['5', 0],
        latent_image: ['8', 0],
        seed: seed + 1,
        steps: p.hiresSteps || 4,
        cfg: Math.round(Math.max(1.5, Math.min(3.5, Number((p.cfg || 4.5) * 0.45))) * 10) / 10,
        sampler_name: p.sampler || 'dpmpp_2m_sde_gpu',
        scheduler: 'simple',
        denoise: p.hiresDenoise || 0.2,
      },
      _meta: { title: '二阶段细化采样' },
    };
    latentRef = ['9', 0];
  }
  if (p.thirdPassEnabled) {
    const polishSuffix = 'ultra-detailed eyes, sparkling irises, crisp eyelashes, clean fine lineart, intricate clothing details, delicate lace embroidery, refined skin texture, sharp focus';
    const basePos = String(g['4']?.inputs?.text || '').trim();
    g['90'] = {
      class_type: 'CLIPTextEncode',
      inputs: { clip: ['2', 0], text: basePos ? `${basePos}, ${polishSuffix}` : polishSuffix },
      _meta: { title: '三段精绘正向提示词' },
    };
    g['91'] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: ['90', 0],
        negative: ['5', 0],
        latent_image: latentRef,
        seed: seed + 2,
        steps: Math.max(2, Math.min(20, Math.round(Number(p.thirdPassSteps) || 6))),
        cfg: Math.round(Math.max(1.5, Math.min(6.0, Number(p.thirdPassCfg) || 3.2)) * 10) / 10,
        sampler_name: p.sampler || 'euler',
        scheduler: 'simple',
        denoise: Math.max(0.08, Math.min(0.45, Number(p.thirdPassDenoise) || 0.24)),
      },
      _meta: { title: '三段细节精绘采样' },
    };
    latentRef = ['91', 0];
  }

  const upscaleTier = String(p.upscaleTier || '').trim().toLowerCase();
  const tierScaleMap = { '2k': 1.5, '4k': 2.0, '8k': 4.0 };
  const tierScale = tierScaleMap[upscaleTier] || 0;
  if (tierScale > 0) {
    const baseW = p.hiresEnabled ? Math.round(((p.width || 1024) * (p.hiresScale || 1.3)) / 16) * 16 : (p.width || 1024);
    const baseH = p.hiresEnabled ? Math.round(((p.height || 1536) * (p.hiresScale || 1.3)) / 16) * 16 : (p.height || 1536);
    const targetW = Math.max(64, Math.round((baseW * tierScale) / 16) * 16);
    const targetH = Math.max(64, Math.round((baseH * tierScale) / 16) * 16);
    const overlap = 128;
    // Odd-column center-safe tile grid so the overlap band never falls on the vertical centerline (face/chest/brooch)
    const cols = targetW <= 1152 ? 1 : (targetW <= 2688 ? 3 : 5);
    const tileW = Math.min(targetW, Math.ceil((targetW + (cols - 1) * overlap) / cols / 16) * 16);
    const rows = Math.max(1, Math.ceil((targetH - overlap) / (1088 - overlap)));
    const tileH = Math.min(targetH, Math.ceil((targetH + (rows - 1) * overlap) / rows / 16) * 16);

    const decodeId = allocateNodeId(g);
    g[decodeId] = p.tiledVae !== false
      ? { class_type: 'VAEDecodeTiled', inputs: { samples: latentRef, vae: ['3', 0], tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, _meta: { title: 'VAE 分块解码（省显存）' } }
      : { class_type: 'VAEDecode', inputs: { samples: latentRef, vae: ['3', 0] }, _meta: { title: 'VAE 解码' } };

    const upscalers = Array.isArray(inventory?.upscalers) ? inventory.upscalers : [];
    const pickUpscaler = upscalers.find((u) => /animesharp/i.test(u))
      || upscalers.find((u) => /ultrasharp|remacri|esrgan|4x/i.test(u))
      || upscalers[0]
      || '';
    let scaledRef = [decodeId, 0];
    if (pickUpscaler) {
      const upLoadId = allocateNodeId(g);
      g[upLoadId] = { class_type: 'UpscaleModelLoader', inputs: { model_name: pickUpscaler }, _meta: { title: `超分模型 (${pickUpscaler})` } };
      const upRunId = allocateNodeId(g);
      g[upRunId] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: [upLoadId, 0], image: [decodeId, 0] }, _meta: { title: `${upscaleTier.toUpperCase()} 像素超分` } };
      scaledRef = [upRunId, 0];
    }
    const resizeId = allocateNodeId(g);
    g[resizeId] = {
      class_type: 'ImageScale',
      inputs: { image: scaledRef, upscale_method: 'lanczos', width: targetW, height: targetH, crop: 'disabled' },
      _meta: { title: `对齐目标尺寸 (${targetW}x${targetH})` },
    };
    const splitId = allocateNodeId(g);
    g[splitId] = {
      class_type: 'SplitImageToTileList',
      inputs: { image: [resizeId, 0], tile_width: tileW, tile_height: tileH, overlap },
      _meta: { title: `避中轴分块 (${cols}x${rows} · ${tileW}x${tileH})` },
    };
    const encId = allocateNodeId(g);
    g[encId] = { class_type: 'VAEEncode', inputs: { pixels: [splitId, 0], vae: ['3', 0] }, _meta: { title: '分块 VAE 编码' } };
    // Subject-free texture-only prompt for tile refine so sky/background tiles NEVER hallucinate ghost characters
    const tilePosId = allocateNodeId(g);
    g[tilePosId] = {
      class_type: 'CLIPTextEncode',
      inputs: {
        clip: ['2', 0],
        text: 'masterpiece, best quality, highres, anime style, crisp clean lineart, sharp focus, fine details, high contrast, clear lighting and shadows',
      },
      _meta: { title: '分块纯纹理精绘词（防背景鬼影）' },
    };
    const tileDenoise = upscaleTier === '8k' ? 0.18 : 0.26;
    const sampId = allocateNodeId(g);
    g[sampId] = {
      class_type: 'KSampler',
      inputs: {
        model: ['1', 0],
        positive: [tilePosId, 0],
        negative: ['5', 0],
        latent_image: [encId, 0],
        seed: seed + 3,
        steps: 8,
        cfg: 2.8,
        sampler_name: p.sampler || 'euler',
        scheduler: 'simple',
        denoise: tileDenoise,
      },
      _meta: { title: `${upscaleTier.toUpperCase()} 分块高精重绘` },
    };
    const tileDecId = allocateNodeId(g);
    g[tileDecId] = { class_type: 'VAEDecode', inputs: { samples: [sampId, 0], vae: ['3', 0] }, _meta: { title: '分块 VAE 解码' } };
    const mergeId = allocateNodeId(g);
    g[mergeId] = {
      class_type: 'ImageMergeTileList',
      inputs: { image_list: [tileDecId, 0], final_width: targetW, final_height: targetH, overlap },
      _meta: { title: `无缝拼合 ${upscaleTier.toUpperCase()}` },
    };
    const saveId = allocateNodeId(g);
    g[saveId] = {
      class_type: 'SaveImage',
      inputs: { images: [mergeId, 0], filename_prefix: `agentchat_anima_${upscaleTier}` },
      _meta: { title: `输出 ${upscaleTier.toUpperCase()} 成品 (PNG)` },
    };
  } else {
    buildDecodeAndSaveNodes(g, { samplesRef: latentRef, vaeRef: ['3', 0], tiledVae: p.tiledVae !== false, kind: 'image', prefix: 'agentchat_anima', inventory });
  }
  const loraRes = applyLorasToGraph(g, workflow.loras || [], { preferModelOnly: true });
  const finalG = loraRes.graph;
  const availCls = Array.isArray(inventory?.availableClassTypes) ? inventory.availableClassTypes : null;
  const hasEasyCacheNode = !availCls || availCls.includes('EasyCache');
  if (p.easyCacheEnabled && hasEasyCacheNode && finalG['7']?.class_type === 'KSampler' && (Number(p.steps) || 12) >= 10 && Array.isArray(finalG['7'].inputs?.model)) {
    const ecId = allocateNodeId(finalG);
    finalG[ecId] = {
      class_type: 'EasyCache',
      inputs: {
        model: finalG['7'].inputs.model,
        reuse_threshold: 0.15,
        start_percent: 0.25,
        end_percent: 0.9,
        verbose: false,
      },
      _meta: { title: '⚡ EasyCache 无损加速 (0.15)' },
    };
    finalG['7'].inputs.model = [ecId, 0];
  }
  return { graph: finalG, managedLoraNodeIds: loraRes.managedLoraNodeIds || [], loraWarning: loraRes.ok ? '' : loraRes.reason };
}

export function estimateGraphVramMB(graph, inventory, hardware) {
  let modelMB = 2500;
  let clipMB = 1200;
  let maxPixels = 0;
  let videoFrames = 1;
  let hasTiledVae = false;
  let hasUntiledVae = false;
  let hasCpuClip = false;
  let hasGgufUnet = false;
  let maxGgufUnetDiskMB = 0;
  let loraCount = 0;

  for (const node of Object.values(graph || {})) {
    const cls = String(node?.class_type || '');
    const inp = node?.inputs || {};
    if (cls === 'CheckpointLoaderSimple' || cls === 'CheckpointLoader') {
      const ckpt = String(inp.ckpt_name || '');
      const detail = inventory?.fileDetails?.[`checkpoints:${ckpt}`];
      modelMB = detail?.sizeMB ? Math.round(detail.sizeMB * 1.15) : 6800;
      clipMB = 400; // already included mostly in checkpoint
    } else if (cls === 'UnetLoaderGGUF' || cls === 'UNETLoaderGGUF' || cls === 'UNETLoader') {
      const unet = String(inp.unet_name || '');
      const isGguf = cls === 'UnetLoaderGGUF' || cls === 'UNETLoaderGGUF' || /\.gguf$/i.test(unet);
      if (isGguf) hasGgufUnet = true;
      const detail = inventory?.fileDetails?.[`unets:${unet}`] || inventory?.fileDetails?.[`diffusionModels:${unet}`];
      if (isGguf && detail?.sizeMB) maxGgufUnetDiskMB = Math.max(maxGgufUnetDiskMB, detail.sizeMB);
      let nextModelMB = 2500;
      if (detail?.sizeMB) {
        nextModelMB = Math.round(detail.sizeMB * 1.2);
      } else if (/1\.3b/i.test(unet)) {
        nextModelMB = 2900;
      } else if (/\b5b\b|ti2v[-_]?5b/i.test(unet)) {
        nextModelMB = /q8/i.test(unet) ? 5600 : (/q6/i.test(unet) ? 4500 : 3900);
      } else if (/q3/i.test(unet)) {
        nextModelMB = /14b|wan/i.test(unet) ? 7200 : 2200;
      } else if (/q4/i.test(unet)) {
        nextModelMB = /14b|wan/i.test(unet) ? 8500 : (/flux/i.test(unet) ? 6800 : 2000);
      } else if (/q5/i.test(unet)) {
        nextModelMB = /14b|wan/i.test(unet) ? 10500 : (/flux/i.test(unet) ? 8000 : 2100);
      } else if (/q6/i.test(unet)) {
        nextModelMB = /anima/i.test(unet) ? 1900 : 11800;
      } else if (/q8/i.test(unet)) {
        nextModelMB = /anima/i.test(unet) ? 2400 : 14800;
      } else {
        nextModelMB = /anima/i.test(unet) ? 4300 : 14000;
      }
      if (isGguf && !detail?.sizeMB) maxGgufUnetDiskMB = Math.max(maxGgufUnetDiskMB, nextModelMB);
      modelMB = Math.max(modelMB, nextModelMB);
    } else if (cls === 'CLIPLoader' || cls === 'DualCLIPLoader' || cls === 'CLIPLoaderGGUF' || cls === 'DualCLIPLoaderGGUF') {
      if (String(inp.device || '').toLowerCase() === 'cpu') {
        hasCpuClip = true;
        clipMB = 150;
      } else {
        const cName = `${inp.clip_name || ''} ${inp.clip_name1 || ''} ${inp.clip_name2 || ''}`;
        clipMB = /t5|umt5|7b/i.test(cName) ? 4800 : (/qwen_3_4b/i.test(cName) ? 2600 : 1200);
      }
    } else if (LORA_LOADER_CLASSES.has(cls)) {
      loraCount += 1;
    } else if (cls === 'EmptyLatentImage' || cls === 'EmptySD3LatentImage') {
      const w = Number(inp.width) || 1024;
      const h = Number(inp.height) || 1024;
      maxPixels = Math.max(maxPixels, w * h);
    } else if (cls === 'LatentUpscaleBy') {
      const s = Number(inp.scale_by) || 1.3;
      maxPixels = Math.round((maxPixels || (1024 * 1024)) * s * s);
    } else if ([
      'EmptyHunyuanLatentVideo',
      'EmptyLTXVLatentVideo',
      'EmptyWanLatentVideo',
      'WanImageToVideo',
      'WanFirstLastFrameToVideo',
      'Wan22ImageToVideoLatent',
      'HunyuanImageToVideo',
      'LTXVImgToVideo',
    ].includes(cls)) {
      const w = Number(inp.width) || 832;
      const h = Number(inp.height) || 480;
      maxPixels = Math.max(maxPixels, w * h);
      videoFrames = Math.max(videoFrames, Number(inp.length) || 49);
    } else if (cls === 'VAEDecodeTiled') {
      hasTiledVae = true;
    } else if (cls === 'VAEDecode') {
      hasUntiledVae = true;
    }
  }

  const totalVramMB = Number(hardware?.vramTotalMB || 0);
  const liveFreeMB = Number(hardware?.vramFreeMB || 0);
  const systemRamGB = Number(
    hardware?.ramTotalGB
    || hardware?.systemRamGB
    || (hardware?.ramTotalMB ? hardware.ramTotalMB / 1024 : 0)
    || (hardware?.canCpuOffload ? 32 : 0),
  );

  // ComfyUI automatically streams GGUF UNet blocks from system RAM in LowVRAM mode when CPU CLIP + Tiled VAE + >=24 GB RAM are available.
  const ggufOffloaded = Boolean(
    hasGgufUnet
    && hasCpuClip
    && hasTiledVae
    && totalVramMB > 0
    && systemRamGB >= 24
    && modelMB > totalVramMB * 0.68
    && maxGgufUnetDiskMB <= systemRamGB * 450,
  );
  const effectiveModelMB = ggufOffloaded ? Math.min(modelMB, Math.round(totalVramMB * 0.64)) : modelMB;

  const mp = (maxPixels || (1024 * 1024)) / 1_000_000;
  const activationMB = videoFrames > 1
    ? Math.round(1400 + mp * videoFrames * 45)
    : Math.round(900 + mp * 850);
  const vaePeakMB = hasUntiledVae && !hasTiledVae
    ? (videoFrames > 1 ? 2600 : Math.round(1100 + mp * 900))
    : 550;
  const loraOverheadMB = Math.min(2000, loraCount * 140);
  const estimatedMB = effectiveModelMB + clipMB + activationMB + vaePeakMB + loraOverheadMB;

  let level = 'ok';
  if (totalVramMB > 0) {
    if (estimatedMB > totalVramMB * 0.96) level = 'high_risk';
    else if (estimatedMB > totalVramMB * 0.78 || (liveFreeMB > 0 && estimatedMB > liveFreeMB + 1200)) level = 'tight';
  }

  return {
    estimatedMB,
    estimatedGB: Number((estimatedMB / 1024).toFixed(1)),
    totalVramMB,
    liveFreeMB,
    hasCpuClip,
    hasTiledVae,
    ggufOffloaded,
    level,
  };
}

function detectCycle(graph) {
  const state = new Map(); // 0/undef = unvisited, 1 = visiting, 2 = visited
  const dfs = (id) => {
    state.set(id, 1);
    const inputs = graph[id]?.inputs || {};
    for (const v of Object.values(inputs)) {
      if (!isLinkTuple(v)) continue;
      const src = String(v[0]);
      if (!graph[src]) continue;
      const st = state.get(src) || 0;
      if (st === 1) return true;
      if (st === 0 && dfs(src)) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of Object.keys(graph)) {
    if ((state.get(id) || 0) === 0 && dfs(id)) return true;
  }
  return false;
}

/**
 * Validate graph structure, trusted node allowlist, model existence, and VRAM budget.
 */
export function validateWorkflowGraph(graph, {
  objectInfo = null,
  inventory = null,
  hardware = null,
  allowUntrustedNodes = false,
  trustedGraphHash = '',
} = {}) {
  const errors = [];
  const warnings = [];
  const blockedNodes = [];
  const untrustedNodes = [];
  const missingModels = [];
  const graphFingerprint = computeWorkflowTrustFingerprint(graph);
  const effectiveAllowUntrusted = Boolean(
    allowUntrustedNodes === true
    && trustedGraphHash
    && graphFingerprint
    && trustedGraphHash === graphFingerprint,
  );

  if (!graph || typeof graph !== 'object' || Array.isArray(graph) || !Object.keys(graph).length) {
    return {
      valid: false,
      executable: false,
      errors: ['工作流图为空或格式错误'],
      warnings: [],
      blockedNodes: [],
      untrustedNodes: [],
      missingModels: [],
      vramEstimate: estimateGraphVramMB({}, inventory, hardware),
    };
  }

  let hasOutputNode = false;
  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object' || !node.class_type) {
      errors.push(`节点 #${id} 缺少 class_type`);
      continue;
    }
    const cls = String(node.class_type).trim();
    if (OUTPUT_NODE_CLASSES.has(cls)) hasOutputNode = true;

    if (isDangerousNodeClass(cls)) {
      blockedNodes.push({ id, classType: cls });
    } else if (!TRUSTED_COMFY_NODE_CLASSES.has(cls)) {
      untrustedNodes.push({ id, classType: cls });
    }

    if (objectInfo && !objectInfo[cls]) {
      errors.push(`本机 ComfyUI 未安装节点「${cls}」（节点 #${id}）`);
    }

    const inputs = node.inputs || {};
    for (const [key, val] of Object.entries(inputs)) {
      if (isLinkTuple(val)) {
        const srcId = String(val[0]);
        if (!graph[srcId]) {
          errors.push(`节点 #${id} (${cls}).${key} 引用了不存在的上游节点 #${srcId}`);
        }
      }
    }

    // Check model asset existence if inventory is available
    if (inventory && (inventory.hasLiveObjectInfo || inventory.hasDiskScan)) {
      const check = (slot, name) => {
        // Links such as [nodeId, outputIndex] do not represent missing filenames.
        if (typeof name !== 'string' || !name.trim() || matchModelInList(inventory[slot], name)) return;
        missingModels.push({ nodeId: id, slot, file: name, ...describeMissingModel(slot, name) });
      };
      if (cls === 'CheckpointLoaderSimple' || cls === 'CheckpointLoader') check('checkpoints', inputs.ckpt_name);
      else if (cls === 'UnetLoaderGGUF' || cls === 'UNETLoaderGGUF') check('unets', inputs.unet_name);
      else if (cls === 'UNETLoader') check('diffusionModels', inputs.unet_name);
      else if (cls === 'CLIPLoader' || cls === 'CLIPLoaderGGUF') check('clips', inputs.clip_name);
      else if (/^(Dual|Triple)CLIPLoader(GGUF)?$/.test(cls)) {
        check('clips', inputs.clip_name1);
        check('clips', inputs.clip_name2);
        if (cls.startsWith('Triple')) check('clips', inputs.clip_name3);
      } else if (cls === 'VAELoader' && !['pixel_space', 'pixel_space_rgb'].includes(inputs.vae_name)) check('vaes', inputs.vae_name);
      else if (LORA_LOADER_CLASSES.has(cls)) check('loras', inputs.lora_name);
      else if (cls === 'UpscaleModelLoader') check('upscalers', inputs.model_name);
      else if (cls === 'ControlNetLoader' || cls === 'DiffControlNetLoader') check('controlnets', inputs.control_net_name);
    }

    // Turing architecture warning on fp8 weight_dtype
    if (hardware?.arch && hardware.arch.supportsNativeFp8 === false && String(inputs.weight_dtype || '').toLowerCase().includes('fp8')) {
      warnings.push(`节点 #${id} (${cls}) 配置了 ${inputs.weight_dtype}，但当前显卡（${hardware.gpuName}）不支持原生 FP8，建议改回 default 或切换 GGUF 量化模型。`);
    }
  }

  if (!hasOutputNode) {
    errors.push('工作流缺少合法输出节点（如 SaveImage / PreviewImage / VHS_VideoCombine / SaveAnimatedWEBP）');
  }
  if (detectCycle(graph)) {
    errors.push('工作流连线存在环形依赖');
  }
  if (blockedNodes.length) {
    errors.push(`安全拦截：工作流包含高危代码/命令执行节点（${blockedNodes.map((b) => b.classType).join(', ')}），已禁止运行（不可通过人工信任绕过）`);
  }
  if (untrustedNodes.length && !effectiveAllowUntrusted) {
    warnings.push(`安全门禁：外部工作流包含未在可信白名单中的自定义节点（${untrustedNodes.map((u) => u.classType).join(', ')}），自动执行已被拦截；请先检查节点安全性并由机主确认信任。`);
  }
  if (missingModels.length) {
    errors.push(`本机缺少工作流引用的模型文件：${missingModels.map((m) => `${m.file} (${m.slot})`).join('、')}`);
  }

  const vramEstimate = estimateGraphVramMB(graph, inventory, hardware);
  if (vramEstimate.level === 'high_risk') {
    warnings.push(`显存高风险：预估峰值约 ${vramEstimate.estimatedGB} GB，超过显卡总量 ${(vramEstimate.totalVramMB / 1024).toFixed(1)} GB，建议先适配降档。`);
  } else if (vramEstimate.level === 'tight') {
    warnings.push(`显存较紧张：预估约 ${vramEstimate.estimatedGB} GB（当前可用 ${(vramEstimate.liveFreeMB / 1024).toFixed(1)} GB），建议开启 Tiled VAE 或先释放后台显存。`);
  }

  const requiresUserTrust = untrustedNodes.length > 0 && !effectiveAllowUntrusted;
  return {
    valid: errors.length === 0,
    executable: errors.length === 0 && !requiresUserTrust,
    requiresUserTrust,
    graphFingerprint,
    errors,
    warnings,
    blockedNodes,
    untrustedNodes,
    missingModels,
    vramEstimate,
  };
}

/**
 * Adapt a workflow (preset or imported raw ComfyUI API JSON) to current GPU hardware & local models.
 */
export function adaptWorkflowForHardware(workflow, hardware = null, inventory = null) {
  const next = JSON.parse(JSON.stringify(workflow || {}));
  const patches = [];
  const tierId = hardware?.vramTier || 'mid_vram';
  const isTightVram = ['low_vram', 'mid_vram', 'cpu_or_unknown'].includes(tierId);
  const canCpuOffload = Boolean(hardware?.canCpuOffload || Number(hardware?.ramTotalMB) >= 24576);
  const turingOrNoFp8 = Boolean(hardware?.arch && hardware.arch.supportsNativeFp8 === false);

  if (next.mode === 'preset' && next.params) {
    if (isTightVram && !next.params.tiledVae) {
      next.params.tiledVae = true;
      patches.push('已自动开启 VAEDecodeTiled 分块解码以降低显存峰值');
    }
    if (canCpuOffload && ['flux', 'qwen_image', 'wan_video', 'wan22_moe_video', 'ltx_video', 'ltx2_video', 'hunyuan15_video', 'minimax_h3_video', 'sd3_unet'].includes(next.loaderFamily) && next.params.clipDevice !== 'cpu') {
      next.params.clipDevice = 'cpu';
      patches.push('利用充足系统内存将重型文本编码器（CLIP/T5/UMT5）卸载至 CPU，释放显卡显存');
    }
    if (tierId === 'low_vram' && next.params.width * next.params.height > 1024 * 1280) {
      next.params.width = roundToMultiple(next.params.width * 0.8, 64, 512, 1280);
      next.params.height = roundToMultiple(next.params.height * 0.8, 64, 512, 1280);
      next.params.hiresEnabled = false;
      patches.push('8G 档位已将分辨率回调并关闭二次放大防止 OOM');
    }
    const compiled = compileWorkflowGraph(next, { inventory, hardware });
    next.graph = compiled.graph;
    next.managedLoraNodeIds = compiled.managedLoraNodeIds || [];
    return { workflow: next, patches };
  }

  // Raw imported ComfyUI API graph adaptation
  const g = cloneGraph(next.rawGraph || next.graph || {});
  for (const [id, node] of Object.entries(g)) {
    if (!node || typeof node !== 'object') continue;
    const inp = node.inputs || {};
    if (isTightVram && node.class_type === 'VAEDecode') {
      node.class_type = 'VAEDecodeTiled';
      node.inputs = {
        samples: inp.samples,
        vae: inp.vae,
        tile_size: 512,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      };
      patches.push(`节点 #${id}: VAEDecode → VAEDecodeTiled (512px 分块解码)`);
    }
    if (turingOrNoFp8 && typeof inp.weight_dtype === 'string' && /fp8/i.test(inp.weight_dtype)) {
      inp.weight_dtype = 'default';
      patches.push(`节点 #${id}: 检测到 Turing 显卡，将 weight_dtype 从 fp8 改为 default`);
    }
    if (canCpuOffload && ['CLIPLoader', 'DualCLIPLoader', 'CLIPLoaderGGUF', 'DualCLIPLoaderGGUF'].includes(node.class_type) && inp.device !== 'cpu') {
      const cName = `${inp.clip_name || ''} ${inp.clip_name1 || ''} ${inp.clip_name2 || ''}`;
      if (isTightVram && (/t5|umt5|7b|4b|qwen/i.test(cName) || tierId === 'low_vram')) {
        inp.device = 'cpu';
        patches.push(`节点 #${id}: ${node.class_type} device → cpu（内存卸载）`);
      }
    }
    if (isTightVram && node.class_type === 'UNETLoader' && inventory?.ggufSupported && inventory?.unets?.length) {
      const curUnet = String(inp.unet_name || '').toLowerCase();
      if (/anima/.test(curUnet)) {
        const ggufTarget = tierId === 'low_vram'
          ? (matchModelInList(inventory.unets, 'anima-turbo-v1.1-Q6_K.gguf') || inventory.unets.find((u) => /anima.*q6/i.test(u)))
          : (matchModelInList(inventory.unets, 'anima-turbo-v1.1-Q8_0.gguf') || inventory.unets.find((u) => /anima.*q8/i.test(u)));
        if (ggufTarget) {
          node.class_type = 'UnetLoaderGGUF';
          node.inputs = { unet_name: ggufTarget };
          patches.push(`节点 #${id}: 自动将 FP16 底模切换为本机 GGUF 量化版 ${ggufTarget}`);
        }
      }
    }
    if (node.class_type === 'CLIPLoader' && inventory?.clipTypes?.length && inp.type && !inventory.clipTypes.includes(inp.type)) {
      const nextType = resolveClipType(inventory, ['lumina2', 'stable_diffusion']);
      inp.type = nextType;
      patches.push(`节点 #${id}: CLIPLoader type 适配为本机支持的 ${nextType}`);
    }
  }

  next.rawGraph = g;
  const compiled = compileWorkflowGraph(next, { inventory, hardware });
  next.graph = compiled.graph;
  next.managedLoraNodeIds = compiled.managedLoraNodeIds || [];
  return { workflow: next, patches };
}

/**
 * Deterministic runtime OOM degradation ladder (applied on CUDA OOM error, max 2 retries).
 * Returns `{ applied: boolean, stepLabel: string, graph }`.
 */
export function applyOomDegradationStep(rawGraph, attemptIndex = 1) {
  const g = cloneGraph(rawGraph);
  const actions = [];

  if (attemptIndex <= 1) {
    // Step 1: force VAEDecodeTiled + offload CLIP to CPU
    for (const [id, node] of Object.entries(g)) {
      if (node?.class_type === 'VAEDecode') {
        node.class_type = 'VAEDecodeTiled';
        node.inputs = {
          samples: node.inputs?.samples,
          vae: node.inputs?.vae,
          tile_size: 512,
          overlap: 64,
          temporal_size: 64,
          temporal_overlap: 8,
        };
        actions.push(`#${id} 切换 Tiled VAE`);
      } else if (['CLIPLoader', 'DualCLIPLoader'].includes(node?.class_type) && node.inputs?.device !== 'cpu') {
        node.inputs.device = 'cpu';
        actions.push(`#${id} CLIP 卸载到 CPU`);
      }
    }
    if (actions.length) return { applied: true, stepLabel: actions.join(' + '), graph: g };
  }

  // Step 2: bypass HiRes Fix (LatentUpscaleBy -> 2nd KSampler) if present & scale latent down by 0.8x (64-aligned)
  for (const [id, node] of Object.entries(g)) {
    if (!node || typeof node !== 'object') continue;
    if ((node.class_type === 'VAEDecode' || node.class_type === 'VAEDecodeTiled') && isLinkTuple(node.inputs?.samples)) {
      const prevSamplerId = String(node.inputs.samples[0]);
      const prevSampler = g[prevSamplerId];
      if (prevSampler && SAMPLER_CLASSES.has(prevSampler.class_type) && isLinkTuple(prevSampler.inputs?.latent_image)) {
        const upscalerId = String(prevSampler.inputs.latent_image[0]);
        const upscaler = g[upscalerId];
        if (upscaler && (upscaler.class_type === 'LatentUpscaleBy' || upscaler.class_type === 'LatentUpscale') && isLinkTuple(upscaler.inputs?.samples)) {
          node.inputs.samples = upscaler.inputs.samples;
          delete g[prevSamplerId];
          delete g[upscalerId];
          actions.push(`跳过二阶段 HiRes 放大 (#${upscalerId}, #${prevSamplerId})`);
        }
      }
    }
  }
  for (const [id, node] of Object.entries(g)) {
    if (['EmptyLatentImage', 'EmptySD3LatentImage'].includes(node?.class_type) && node.inputs) {
      const w = Number(node.inputs.width) || 1024;
      const h = Number(node.inputs.height) || 1024;
      const nw = roundToMultiple(w * 0.8, 64, 512, 2048);
      const nh = roundToMultiple(h * 0.8, 64, 512, 2048);
      if (nw < w || nh < h) {
        node.inputs.width = nw;
        node.inputs.height = nh;
        actions.push(`#${id} 分辨率降至 ${nw}×${nh}`);
      }
    } else if ([
      'EmptyHunyuanLatentVideo',
      'EmptyLTXVLatentVideo',
      'EmptyWanLatentVideo',
      'WanImageToVideo',
      'WanFirstLastFrameToVideo',
      'Wan22ImageToVideoLatent',
      'HunyuanImageToVideo',
      'LTXVImgToVideo',
    ].includes(node?.class_type) && node.inputs) {
      const len = Number(node.inputs.length) || 49;
      if (len > 33) {
        const nextLen = Math.max(25, Math.round(len * 0.65 / 4) * 4 + 1);
        node.inputs.length = nextLen;
        actions.push(`#${id} 视频帧数降至 ${nextLen}`);
        for (const sub of Object.values(g)) {
          if (sub?.class_type === 'ImageFromBatch' && sub.inputs) {
            sub.inputs.batch_index = Math.max(0, nextLen - 1);
          }
        }
      }
    }
  }
  return {
    applied: actions.length > 0,
    stepLabel: actions.join(' + ') || '无法继续降档',
    graph: g,
  };
}

/**
 * Summarize a ComfyUI API graph into human-friendly stage cards for the Creation Studio UI.
 */
export function summarizeGraphStages(graph) {
  if (!graph || typeof graph !== 'object') return [];
  const stages = [];
  for (const [id, node] of Object.entries(graph)) {
    if (!node || typeof node !== 'object') continue;
    const cls = String(node.class_type || '');
    const inp = node.inputs || {};
    let group = 'other';
    let summary = cls;
    if (BASE_MODEL_LOADER_CLASSES.has(cls) || /CLIPLoader|VAELoader/.test(cls)) {
      group = 'loader';
      const dualClip = (inp.clip_name1 || inp.clip_name2)
        ? [inp.clip_name1, inp.clip_name2].filter(Boolean).join(' + ')
        : '';
      summary = inp.unet_name || inp.ckpt_name || inp.clip_name || dualClip || inp.vae_name || cls;
    } else if (LORA_LOADER_CLASSES.has(cls)) {
      group = 'lora';
      summary = `${inp.lora_name || ''} (权重 ${inp.strength_model ?? 1})`;
    } else if (cls === 'CLIPTextEncode' || cls === 'FluxGuidance' || /WanImageToVideo|WanFirstLastFrameToVideo|LTXVConditioning|LTXVImgToVideo|HunyuanImageToVideo/.test(cls)) {
      group = 'conditioning';
      summary = cls === 'CLIPTextEncode' ? String(inp.text || '').slice(0, 72) || '(空提示词)' : cls;
    } else if (/Empty.*Latent|LatentUpscale|Wan22ImageToVideoLatent/.test(cls)) {
      group = 'latent';
      summary = inp.width && inp.height ? `${inp.width}×${inp.height}${inp.length ? ` · ${inp.length}帧` : ''}` : (inp.scale_by ? `放大 ×${inp.scale_by}` : cls);
    } else if (SAMPLER_CLASSES.has(cls) || GUIDER_CLASSES.has(cls) || /ModelSampling/.test(cls)) {
      group = 'sampler';
      const cfgDisp = inp.cfg != null && Number.isFinite(Number(inp.cfg))
        ? Math.round(Number(inp.cfg) * 10) / 10
        : (inp.cfg ?? '?');
      summary = (cls === 'KSampler' || cls === 'KSamplerAdvanced')
        ? `${inp.steps || '?'}步 · CFG ${cfgDisp} · ${inp.sampler_name || ''}`
        : cls;
    } else if (/VAEDecode|Save|Preview|VHS_VideoCombine|CreateVideo|ImageFromBatch/.test(cls)) {
      group = 'output';
      summary = cls === 'VAEDecodeTiled' ? 'Tiled 分块解码' : cls;
    }
    stages.push({
      id,
      classType: cls,
      title: node._meta?.title || cls,
      group,
      summary,
      managedLora: Boolean(node._meta?.agentchatManagedLora),
    });
  }
  return stages;
}

/**
 * Build a lightweight ComfyUI video 2x super-resolution graph using 100% built-in core nodes
 * (LoadVideo -> GetVideoComponents -> UpscaleModelLoader -> ImageUpscaleWithModel -> ImageScaleBy 0.5 -> CreateVideo -> SaveVideo).
 */
export function buildVideoUpscaleGraph({
  videoFile,
  upscalerName = '4x-AnimeSharp.safetensors',
  scaleBy = 0.5,
  prefix = 'agentchat_vid_hd',
} = {}) {
  const cleanFile = String(videoFile || '').trim();
  const cleanUpscaler = String(upscalerName || '').trim() || '4x-AnimeSharp.safetensors';
  const effScale = Number.isFinite(Number(scaleBy)) ? Math.max(0.25, Math.min(1.0, Number(scaleBy))) : 0.5;
  const g = {
    '1': {
      class_type: 'LoadVideo',
      inputs: { file: cleanFile },
      _meta: { title: '载入待精绘视频' },
    },
    '2': {
      class_type: 'GetVideoComponents',
      inputs: { video: ['1', 0] },
      _meta: { title: '拆分视频帧与帧率' },
    },
    '3': {
      class_type: 'UpscaleModelLoader',
      inputs: { model_name: cleanUpscaler },
      _meta: { title: `加载超分模型 (${cleanUpscaler})` },
    },
    '4': {
      class_type: 'ImageUpscaleWithModel',
      inputs: { upscale_model: ['3', 0], image: ['2', 0] },
      _meta: { title: 'AI 逐帧高清超分去糊' },
    },
  };
  let finalImagesRef = ['4', 0];
  if (effScale < 0.99) {
    g['5'] = {
      class_type: 'ImageScaleBy',
      inputs: { image: ['4', 0], upscale_method: 'lanczos', scale_by: effScale },
      _meta: { title: 'Lanczos 精控 2× 输出分辨率' },
    };
    finalImagesRef = ['5', 0];
  }
  g['6'] = {
    class_type: 'CreateVideo',
    inputs: { images: finalImagesRef, fps: ['2', 2] },
    _meta: { title: '合成高清视频流' },
  };
  g['7'] = {
    class_type: 'SaveVideo',
    inputs: { video: ['6', 0], filename_prefix: prefix, format: 'mp4', codec: 'h264' },
    _meta: { title: '保存高清精绘 MP4' },
  };
  return g;
}

export const ANATOMY_GUARD_NEGATIVE_TAGS = [
  'twisted limbs',
  'unnatural joints',
  'awkward anatomy',
  'dislocated knees',
  'bent ankles',
  'malformed feet',
  'extra toes',
  'fused toes',
  'mutated hands',
  'extra fingers',
  // 2026-12-22 用户要求：手指/脚趾「别多别少」——补充缺指、粘连、六指等保护词
  'missing fingers',
  'fused fingers',
  'six fingers',
  'four fingers',
  'deformed hands',
  'bad hands',
  'missing toes',
  'extra digits',
  'six toes',
  'deformed toes',
  'extra legs',
  'bad proportions',
];

export const VIDEO_ANATOMY_GUARD_NEGATIVE_TAGS = [
  'twisted limbs',
  'morphing joints',
  'rubbery legs',
  'unnatural knee bending',
  'broken anatomy',
  'extra toes',
  'missing toes',
  'fused toes',
  'extra fingers',
  'missing fingers',
  'fused fingers',
  'distorted feet',
  'malformed hands',
];

export function appendAnatomyGuardTags(existingNegative = '', { isVideo = false } = {}) {
  const base = String(existingNegative || '').trim();
  const lower = base.toLowerCase();
  const pool = isVideo ? VIDEO_ANATOMY_GUARD_NEGATIVE_TAGS : ANATOMY_GUARD_NEGATIVE_TAGS;
  const missing = pool.filter((tag) => !lower.includes(tag.toLowerCase()));
  if (!missing.length) return base;
  return base ? `${base}, ${missing.join(', ')}` : missing.join(', ');
}

/**
 * Object removal ("擦除多余的东西") without any prompt.
 *
 * The old path asked the diffusion model to PAINT a background from a few words, so it invented a carpet
 * that never matched the surroundings (fuzzy blobs, wrong colours, stray text). LaMa instead reads the pixels
 * AROUND the hole and continues them, so it needs no description and no LoRA.
 *
 * LaMa works at 256px. Feeding the whole 1024x1536 picture shrinks a shoe to ~60px and the fill turns to
 * mush, so the graph crops a box around the painted area, runs LaMa on that crop only, and pastes it back:
 *
 *   LoadImage, LoadImage(mask) -> ImageToMask -> GrowMask -> FeatherMask
 *   crop (same box) of image and of mask -> INPAINT_InpaintWithModel
 *   crop of the ORIGINAL -> take filled pixels under the mask   (1)
 *   original image      -> take (1) under the mask              (2)  -> SaveImage
 *
 * (1)+(2) mean only pixels the user painted are replaced; every other pixel is copied through untouched.
 */
export function buildObjectRemovalGraph({
  imageFile,
  maskFile,
  modelFile = 'big-lama.pt',
  crop = null,
  maskGrow = 10,
  feather = 8,
  seed = 0,
  prefix = 'agentchat_erase',
} = {}) {
  if (!imageFile || !maskFile) throw new Error('擦除需要原图和涂抹区域');
  const g = {};
  let n = 0;
  const add = (class_type, inputs, title) => {
    n += 1;
    g[String(n)] = { class_type, inputs, ...(title ? { _meta: { title } } : {}) };
    return [String(n), 0];
  };

  const image = add('LoadImage', { image: imageFile }, '原图');
  const maskImage = add('LoadImage', { image: maskFile }, '涂抹区域');
  const maskRaw = add('ImageToMask', { image: maskImage, channel: 'red' }, '涂抹区域');
  const maskGrown = add('GrowMask', { mask: maskRaw, expand: maskGrow, tapered_corners: true }, '涂抹区域外扩');
  const maskSoft = add('FeatherMask', { mask: maskGrown, left: feather, top: feather, right: feather, bottom: feather }, '边缘柔化');

  const box = normalizeRemovalCrop(crop);
  let workImage = image;
  let workMask = maskSoft;
  let baseCrop = null;
  if (box) {
    const { x, y, width, height } = box;
    workImage = add('ImageCrop', { image, x, y, width, height }, '裁出涂抹处附近');
    // ImageCrop works on images only: convert the mask to an image, crop it, convert it back.
    const maskAsImage = add('MaskToImage', { mask: maskSoft }, '涂抹区域（转图片）');
    const maskCroppedImg = add('ImageCrop', { image: maskAsImage, x, y, width, height }, '同一位置的涂抹区域');
    workMask = add('ImageToMask', { image: maskCroppedImg, channel: 'red' }, '涂抹区域（转回蒙版）');
    baseCrop = add('ImageCrop', { image, x, y, width, height }, '同位置的原图');
  }

  const lama = add('INPAINT_LoadInpaintModel', { model_name: modelFile }, '载入去除模型');
  const filled = add('INPAINT_InpaintWithModel', { inpaint_model: lama, image: workImage, mask: workMask, seed }, '按周围画面填补');

  let finalImage = filled;
  if (box) {
    const patched = add('ImageCompositeMasked', {
      destination: baseCrop,
      source: filled,
      x: 0,
      y: 0,
      resize_source: false,
      mask: workMask,
    }, '只在涂抹处采用填补结果');
    finalImage = add('ImageCompositeMasked', {
      destination: image,
      source: patched,
      x: box.x,
      y: box.y,
      resize_source: false,
      mask: workMask,
    }, '贴回原图');
  }

  add('SaveImage', { images: finalImage, filename_prefix: prefix }, '保存');
  return g;
}

/**
 * Object removal over SEVERAL boxes in one ComfyUI prompt. Each box is cropped, filled by LaMa and pasted back;
 * the next box continues from the previous result, so wide-spread strokes are still handled at full detail.
 * `boxes` = [{x,y,width,height}, ...] in source pixels; empty/omitted = one pass over the whole image.
 */
export function buildMultiRegionRemovalGraph({
  imageFile,
  maskFile,
  boxes = [],
  modelFile = 'big-lama.pt',
  maskGrow = 12,
  feather = 6,
  seed = 0,
  prefix = 'agentchat_erase',
} = {}) {
  if (!imageFile || !maskFile) throw new Error('擦除需要原图和涂抹区域');
  const g = {};
  let n = 0;
  const add = (class_type, inputs, title) => {
    n += 1;
    g[String(n)] = { class_type, inputs, ...(title ? { _meta: { title } } : {}) };
    return [String(n), 0];
  };

  const image = add('LoadImage', { image: imageFile }, '原图');
  const maskImage = add('LoadImage', { image: maskFile }, '涂抹区域');
  const maskRaw = add('ImageToMask', { image: maskImage, channel: 'red' }, '涂抹区域');

  // LaMa is resized to 256px, so an 8px soft edge becomes a ~4px grey ramp: the model can't tell which
  // pixels to replace and only clears part of the object. It gets a HARD mask, grown a little so a
  // slightly-too-small stroke still covers the whole object...
  const maskHard = add('GrowMask', { mask: maskRaw, expand: maskGrow, tapered_corners: true }, '涂抹区域外扩（硬边）');
  // ...while the paste-back uses a feathered mask so the join with the untouched picture is invisible.
  const maskSoft = add('FeatherMask', { mask: maskHard, left: feather, top: feather, right: feather, bottom: feather }, '边缘柔化（仅用于贴回）');
  const hardAsImage = add('MaskToImage', { mask: maskHard }, '硬边涂抹区域（转图片）');
  const softAsImage = add('MaskToImage', { mask: maskSoft }, '柔边涂抹区域（转图片）');

  // The caller already clamped each box to the image; normalising again here (without the image size)
  // would undo that clamp and push the crop outside the picture.
  const useBoxes = (Array.isArray(boxes) ? boxes : [])
    .filter((b) => b && Number(b.width) > 0 && Number(b.height) > 0 && Number(b.x) >= 0 && Number(b.y) >= 0)
    .map((b) => ({ x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }));

  const lama = add('INPAINT_LoadInpaintModel', { model_name: modelFile }, '载入去除模型');
  let current = image; // the picture as it is after the regions handled so far
  const workBoxes = useBoxes.length ? useBoxes : [null]; // null = one pass over the whole image

  workBoxes.forEach((box, idx) => {
    const tag = box ? `区域${idx + 1}：` : '';
    if (!box) {
      const filled = add('INPAINT_InpaintWithModel', { inpaint_model: lama, image, mask: maskHard, seed }, tag + '按周围画面填补');
      current = add('ImageCompositeMasked', { destination: current, source: filled, x: 0, y: 0, resize_source: false, mask: maskSoft }, tag + '只在涂抹处采用');
      return;
    }
    const { x, y, width, height } = box;
    const tile = add('ImageCrop', { image: current, x, y, width, height }, tag + '裁出');
    const hardImg = add('ImageCrop', { image: hardAsImage, x, y, width, height }, tag + '硬边涂抹区域');
    const tileHard = add('ImageToMask', { image: hardImg, channel: 'red' }, tag + '涂抹区域');
    const filled = add('INPAINT_InpaintWithModel', { inpaint_model: lama, image: tile, mask: tileHard, seed }, tag + '按周围画面填补');
    // the paste-back uses the soft mask so the seam does not show
    const softImg = add('ImageCrop', { image: softAsImage, x, y, width, height }, tag + '柔边涂抹区域');
    const tileSoft = add('ImageToMask', { image: softImg, channel: 'red' }, tag + '柔边涂抹区域');
    const patched = add('ImageCompositeMasked', { destination: tile, source: filled, x: 0, y: 0, resize_source: false, mask: tileSoft }, tag + '只在涂抹处采用');
    current = add('ImageCompositeMasked', { destination: current, source: patched, x, y, resize_source: false, mask: tileSoft }, tag + '贴回原图');
  });

  add('SaveImage', { images: current, filename_prefix: prefix }, '保存');
  return g;
}

export function buildImageTiledUpscaleFromCompiled(compiledGraph, {
  imageFile,
  srcWidth = 1080,
  srcHeight = 1584,
  tier = '4k',
  upscalerName = '',
  seed = null,
  prefix = 'agentchat_upscale',
} = {}) {
  const cleanImg = String(imageFile || '').trim();
  if (!cleanImg) throw new Error('成品超分缺少原图文件名');
  const cleanTier = ['2k', '4k', '8k'].includes(String(tier || '').toLowerCase()) ? String(tier).toLowerCase() : '4k';
  const scaleMap = { '2k': 1.5, '4k': 2.0, '8k': 4.0 };
  const scale = scaleMap[cleanTier];
  const baseW = Math.max(256, Number(srcWidth) || 1080);
  const baseH = Math.max(256, Number(srcHeight) || 1584);
  const rawW = baseW * scale;
  const rawH = baseH * scale;
  const clampRatio = Math.min(1, 8192 / Math.max(rawW, rawH));
  const targetW = Math.max(64, Math.round((rawW * clampRatio) / 16) * 16);
  const targetH = Math.max(64, Math.round((rawH * clampRatio) / 16) * 16);
  const overlap = 128;
  const cols = targetW <= 1152 ? 1 : (targetW <= 2688 ? 3 : 5);
  const tileW = Math.min(targetW, Math.ceil((targetW + (cols - 1) * overlap) / cols / 16) * 16);
  const rows = Math.max(1, Math.ceil((targetH - overlap) / (1088 - overlap)));
  const tileH = Math.min(targetH, Math.ceil((targetH + (rows - 1) * overlap) / rows / 16) * 16);

  const src = cloneGraph(compiledGraph || {});
  const g = {};
  const keepTypes = new Set([
    'UNETLoader', 'UnetLoaderGGUF', 'UNETLoaderGGUF', 'CheckpointLoaderSimple',
    'CLIPLoader', 'CLIPLoaderGGUF', 'DualCLIPLoader', 'DualCLIPLoaderGGUF', 'VAELoader',
    'LoraLoader', 'LoraLoaderModelOnly', 'ModelSamplingAuraFlow', 'ModelSamplingSD3', 'PatchModelAddDownscale',
  ]);
  for (const [nid, node] of Object.entries(src)) {
    if (keepTypes.has(node?.class_type)) g[nid] = node;
  }
  const isFluxFill = Object.values(g).some((n) => (
    /UNETLoader|UnetLoaderGGUF|UNETLoaderGGUF/i.test(String(n?.class_type || ''))
    && /flux.*fill|fill.*flux/i.test(String(n?.inputs?.unet_name || ''))
  ));

  let modelRef = null;
  let clipRef = null;
  let vaeRef = null;
  let negText = 'worst quality, low quality, blurry, watermark, signature, text, bad anatomy';
  for (const node of Object.values(src)) {
    if (node?.class_type === 'KSampler' && Array.isArray(node.inputs?.model)) {
      let ref = node.inputs.model;
      let guard = 0;
      while (Array.isArray(ref) && !g[String(ref[0])] && guard++ < 16) {
        const upstream = src[String(ref[0])];
        if (upstream && Array.isArray(upstream.inputs?.model)) {
          ref = upstream.inputs.model;
        } else {
          ref = null;
          break;
        }
      }
      if (Array.isArray(ref) && g[String(ref[0])]) {
        modelRef = ref;
      }
      if (Array.isArray(node.inputs?.negative)) {
        const negNode = src[String(node.inputs.negative[0])];
        if (negNode?.class_type === 'CLIPTextEncode' && typeof negNode.inputs?.text === 'string') {
          negText = negNode.inputs.text;
        }
      }
    }
    if ((node?.class_type === 'VAEDecode' || node?.class_type === 'VAEDecodeTiled') && Array.isArray(node.inputs?.vae)) {
      vaeRef = node.inputs.vae;
    }
    if (node?.class_type === 'CLIPTextEncode' && Array.isArray(node.inputs?.clip)) {
      clipRef = node.inputs.clip;
    }
  }
  if (!modelRef) {
    const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple' || n.class_type === 'UNETLoader' || n.class_type === 'UnetLoaderGGUF');
    if (ckpt) modelRef = [ckpt[0], 0];
  }
  if (!clipRef) {
    const cl = Object.entries(g).find(([, n]) => n.class_type === 'CLIPLoader' || n.class_type === 'CLIPLoaderGGUF' || n.class_type === 'DualCLIPLoader' || n.class_type === 'DualCLIPLoaderGGUF');
    if (cl) clipRef = [cl[0], 0];
    else {
      const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple');
      if (ckpt) clipRef = [ckpt[0], 1];
    }
  }
  if (!vaeRef) {
    const vl = Object.entries(g).find(([, n]) => n.class_type === 'VAELoader');
    if (vl) vaeRef = [vl[0], 0];
    else {
      const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple');
      if (ckpt) vaeRef = [ckpt[0], 2];
    }
  }
  if (!modelRef || !clipRef || !vaeRef) {
    throw new Error('当前工作流缺少可用的底模/CLIP/VAE 链路，无法执行成品超分重绘');
  }

  const add = (class_type, inputs, title) => {
    const id = allocateNodeId(g);
    g[id] = { class_type, inputs, _meta: { title } };
    return id;
  };

  const loadId = add('LoadImage', { image: cleanImg }, '载入待超分成品图');
  let scaledRef = [loadId, 0];
  const cleanUp = String(upscalerName || '').trim();
  if (cleanUp) {
    const upLoadId = add('UpscaleModelLoader', { model_name: cleanUp }, `超分模型 (${cleanUp})`);
    const upRunId = add('ImageUpscaleWithModel', { upscale_model: [upLoadId, 0], image: [loadId, 0] }, `${cleanTier.toUpperCase()} 像素超分`);
    scaledRef = [upRunId, 0];
  }
  const resizeId = add('ImageScale', { image: scaledRef, upscale_method: 'lanczos', width: targetW, height: targetH, crop: 'disabled' }, `对齐 ${cleanTier.toUpperCase()} (${targetW}×${targetH})`);
  const splitId = add('SplitImageToTileList', { image: [resizeId, 0], tile_width: tileW, tile_height: tileH, overlap }, `避中轴分块 (${cols}×${rows})`);
  const encId = add('VAEEncode', { pixels: [splitId, 0], vae: vaeRef }, '分块 VAE 编码');
  const posId = add('CLIPTextEncode', {
    clip: clipRef,
    text: 'masterpiece, best quality, highres, anime style, crisp clean lineart, sharp focus, fine details, high contrast, clear lighting and shadows',
  }, '分块纯纹理精绘词（防鬼影）');
  const negId = add('CLIPTextEncode', { clip: clipRef, text: negText }, '负向保护词');
  const effSeed = Number.isFinite(Number(seed)) && Number(seed) >= 0 ? Math.floor(Number(seed)) : Math.floor(Math.random() * 2147483647);
  const denoise = cleanTier === '8k' ? 0.18 : 0.26;
  const sampId = add('KSampler', {
    model: modelRef,
    positive: [posId, 0],
    negative: [negId, 0],
    latent_image: [encId, 0],
    seed: effSeed,
    steps: 8,
    cfg: 2.8,
    sampler_name: 'euler',
    scheduler: 'simple',
    denoise,
  }, `${cleanTier.toUpperCase()} 分块高精重绘`);
  const decId = add('VAEDecode', { samples: [sampId, 0], vae: vaeRef }, '分块 VAE 解码');
  const mergeId = add('ImageMergeTileList', { image_list: [decId, 0], final_width: targetW, final_height: targetH, overlap }, `无缝拼合 ${cleanTier.toUpperCase()}`);
  add('SaveImage', { images: [mergeId, 0], filename_prefix: `${prefix}_${cleanTier}` }, `输出 ${cleanTier.toUpperCase()} 成品 (PNG)`);

  const sx = Math.round(Math.max(tileW * 0.25, tileW - overlap));
  const sy = Math.round(Math.max(tileH * 0.25, tileH - overlap));
  let realCols = 0;
  for (let x = 0; x < targetW; x += sx) { realCols++; if (x + tileW >= targetW) break; }
  let realRows = 0;
  for (let y = 0; y < targetH; y += sy) { realRows++; if (y + tileH >= targetH) break; }
  return { graph: g, targetW, targetH, tileTotal: Math.max(1, realCols * realRows), tileSamplerId: sampId, seed: effSeed, tier: cleanTier };
}

/**
 * 2-Pass seamless wide outpaint (e.g. 16:9 -> ~21:9 cinema wide) from an existing output image:
 *   Pass 1: ImagePadForOutpaint (128px feathering) + DifferentialDiffusion + SetLatentNoiseMask (18 steps, denoise 1.0)
 *   Pass 2: Clean full-canvas VAEDecodeTiled -> VAEEncodeTiled -> KSampler (8 steps, denoise 0.22) to erase any seam or color shift.
 */
export function buildImageWideOutpaintFromCompiled(compiledGraph, {
  imageFile,
  srcWidth = 1344,
  srcHeight = 768,
  aspectRatio = 'auto',
  prompt = '',
  negative = '',
  hasDifferentialDiffusion = true,
  seed = null,
  prefix = 'agentchat_wide',
} = {}) {
  const cleanImg = String(imageFile || '').trim();
  if (!cleanImg) throw new Error('扩宽幅缺少原图文件名');
  const rawW = Math.max(256, Number(srcWidth) || 1344);
  const rawH = Math.max(256, Number(srcHeight) || 768);
  const ratioMap = { '16:9': 16 / 9, '21:9': 21 / 9, '3:2': 3 / 2, '4:3': 4 / 3, '1:1': 1 };
  const desiredRatio = ratioMap[String(aspectRatio || '').trim()] || 0;
  const computeOutpaintGeometry = (maxSrcEdge, maxOutW, maxOutH) => {
    let preScale = Math.min(1, maxSrcEdge / Math.max(rawW, rawH));
    let bw = Math.max(256, Math.round((rawW * preScale) / 16) * 16);
    let bh = Math.max(256, Math.round((rawH * preScale) / 16) * 16);
    let px = Math.max(192, Math.min(448, Math.round((bw * 0.28) / 16) * 16));
    let py = Math.max(32, Math.min(96, Math.round((bh * 0.06) / 16) * 16));
    if (desiredRatio > 0) {
      const curRatio = bw / bh;
      if (desiredRatio >= curRatio) {
        // Expand horizontally to hit desiredRatio (with slight vertical breathing room)
        py = Math.max(16, Math.min(64, Math.round((bh * 0.04) / 16) * 16));
        const th = bh + py * 2;
        const tw = Math.max(bw + 128, Math.round((th * desiredRatio) / 16) * 16);
        px = Math.max(64, Math.round(((tw - bw) / 2) / 16) * 16);
      } else {
        // Expand vertically to hit desiredRatio
        px = Math.max(16, Math.min(64, Math.round((bw * 0.04) / 16) * 16));
        const tw = bw + px * 2;
        const th = Math.max(bh + 128, Math.round((tw / desiredRatio) / 16) * 16);
        py = Math.max(64, Math.round(((th - bh) / 2) / 16) * 16);
      }
      // If total expanded canvas exceeds VRAM-safe ceiling, shrink source & pads proportionally
      const outW = bw + px * 2;
      const outH = bh + py * 2;
      const capScale = Math.min(1, maxOutW / outW, maxOutH / outH);
      if (capScale < 0.999) {
        preScale *= capScale;
        bw = Math.max(256, Math.round((bw * capScale) / 16) * 16);
        bh = Math.max(256, Math.round((bh * capScale) / 16) * 16);
        px = Math.max(48, Math.round((px * capScale) / 16) * 16);
        py = Math.max(16, Math.round((py * capScale) / 16) * 16);
      }
    }
    return { preScale, baseW: bw, baseH: bh, padX: px, padY: py, targetW: bw + px * 2, targetH: bh + py * 2 };
  };
  const { preScale, baseW, baseH, padX, padY, targetW, targetH } = computeOutpaintGeometry(1600, 2432, 1664);
  const feathering = Math.min(128, Math.max(48, Math.round(Math.min(padX, baseW * 0.25) / 16) * 16));

  const src = cloneGraph(compiledGraph || {});
  const g = {};
  const keepTypes = new Set([
    'UNETLoader', 'UnetLoaderGGUF', 'UNETLoaderGGUF', 'CheckpointLoaderSimple',
    'CLIPLoader', 'CLIPLoaderGGUF', 'DualCLIPLoader', 'DualCLIPLoaderGGUF', 'VAELoader',
    'LoraLoader', 'LoraLoaderModelOnly', 'ModelSamplingAuraFlow', 'ModelSamplingSD3', 'PatchModelAddDownscale',
  ]);
  for (const [nid, node] of Object.entries(src)) {
    if (keepTypes.has(node?.class_type)) g[nid] = node;
  }
  const isFluxFill = Object.values(g).some((n) => (
    /UNETLoader|UnetLoaderGGUF|UNETLoaderGGUF/i.test(String(n?.class_type || ''))
    && /flux.*fill|fill.*flux/i.test(String(n?.inputs?.unet_name || ''))
  ));

  let modelRef = null;
  let clipRef = null;
  let vaeRef = null;
  let samplerName = 'er_sde';
  let scheduler = 'simple';
  let negText = String(negative || '').trim() || 'worst quality, low quality, blurry, seam, border, frame, color shift, hard edge, extra person, duplicate, text, watermark';
  let srcPosText = String(prompt || '').trim();
  for (const node of Object.values(src)) {
    if (node?.class_type === 'KSampler' && Array.isArray(node.inputs?.model)) {
      let ref = node.inputs.model;
      let guard = 0;
      while (Array.isArray(ref) && !g[String(ref[0])] && guard++ < 16) {
        const upstream = src[String(ref[0])];
        if (upstream && Array.isArray(upstream.inputs?.model)) ref = upstream.inputs.model;
        else { ref = null; break; }
      }
      if (Array.isArray(ref) && g[String(ref[0])]) modelRef = ref;
      if (typeof node.inputs?.sampler_name === 'string') samplerName = node.inputs.sampler_name;
      if (typeof node.inputs?.scheduler === 'string') scheduler = node.inputs.scheduler;
      if (!srcPosText && Array.isArray(node.inputs?.positive)) {
        const pNode = src[String(node.inputs.positive[0])];
        if (pNode?.class_type === 'CLIPTextEncode' && typeof pNode.inputs?.text === 'string') srcPosText = pNode.inputs.text;
      }
      if (!negative && Array.isArray(node.inputs?.negative)) {
        const nNode = src[String(node.inputs.negative[0])];
        if (nNode?.class_type === 'CLIPTextEncode' && typeof nNode.inputs?.text === 'string') {
          negText = `${nNode.inputs.text}, seam, border, frame, split screen, color shift, hard edge`;
        }
      }
    }
    if ((node?.class_type === 'VAEDecode' || node?.class_type === 'VAEDecodeTiled') && Array.isArray(node.inputs?.vae)) vaeRef = node.inputs.vae;
    if (node?.class_type === 'CLIPTextEncode' && Array.isArray(node.inputs?.clip)) clipRef = node.inputs.clip;
  }
  if (!modelRef) {
    const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple' || n.class_type === 'UNETLoader' || n.class_type === 'UnetLoaderGGUF');
    if (ckpt) modelRef = [ckpt[0], 0];
  }
  if (!clipRef) {
    const cl = Object.entries(g).find(([, n]) => n.class_type === 'CLIPLoader' || n.class_type === 'CLIPLoaderGGUF' || n.class_type === 'DualCLIPLoader' || n.class_type === 'DualCLIPLoaderGGUF');
    if (cl) clipRef = [cl[0], 0];
    else {
      const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple');
      if (ckpt) clipRef = [ckpt[0], 1];
    }
  }
  if (!vaeRef) {
    const vl = Object.entries(g).find(([, n]) => n.class_type === 'VAELoader');
    if (vl) vaeRef = [vl[0], 0];
    else {
      const ckpt = Object.entries(g).find(([, n]) => n.class_type === 'CheckpointLoaderSimple');
      if (ckpt) vaeRef = [ckpt[0], 2];
    }
  }
  if (!modelRef || !clipRef || !vaeRef) {
    throw new Error('当前工作流缺少可用的底模/CLIP/VAE 链路，无法执行无缝扩宽幅');
  }

  const add = (class_type, inputs, title) => {
    const id = allocateNodeId(g);
    g[id] = { class_type, inputs, _meta: { title } };
    return id;
  };

  let pass1ModelRef = modelRef;
  if (hasDifferentialDiffusion) {
    const ddId = add('DifferentialDiffusion', { model: modelRef }, '无缝渐变过渡 (DifferentialDiffusion)');
    pass1ModelRef = [ddId, 0];
  }

  const loadId = add('LoadImage', { image: cleanImg }, '载入原图');
  let srcRef = [loadId, 0];
  if (preScale < 0.999) {
    const preId = add('ImageScale', { image: [loadId, 0], upscale_method: 'lanczos', width: baseW, height: baseH, crop: 'disabled' }, `显存安全预缩放 (${baseW}×${baseH})`);
    srcRef = [preId, 0];
  }
  const effSeed = Number.isFinite(Number(seed)) && Number(seed) >= 0 ? Math.floor(Number(seed)) : Math.floor(Math.random() * 2147483647);

  if (isFluxFill) {
    // Official FLUX.1-Fill-dev 384-channel InpaintModelConditioning + FluxGuidance(30.0) outpaint graph:
    // - Cap working canvas to <=1792x1280 for 3-4x faster execution (~2-3 min on 11GB GPUs)
    // - Use binary mask (feathering=0) WITHOUT DifferentialDiffusion so grey pad never leaks as hazy fog!
    const fg = computeOutpaintGeometry(1152, 1792, 1280);
    const { preScale: fluxPreScale, baseW: fBaseW, baseH: fBaseH, padX: fPadX, padY: fPadY, targetW: fTargetW, targetH: fTargetH } = fg;
    let fluxSrcRef = [loadId, 0];
    if (fluxPreScale < 0.999) {
      const fPreId = add('ImageScale', { image: [loadId, 0], upscale_method: 'lanczos', width: fBaseW, height: fBaseH, crop: 'disabled' }, `FLUX Fill 提速预缩放 (${fBaseW}×${fBaseH})`);
      fluxSrcRef = [fPreId, 0];
    }
    const padId = add('ImagePadForOutpaint', { image: fluxSrcRef, left: fPadX, top: fPadY, right: fPadX, bottom: fPadY, feathering: 0 }, `FLUX Fill 清晰无雾扩展 (${fTargetW}×${fTargetH})`);
    const maskGrowId = add('GrowMask', { mask: [padId, 1], expand: 8, tapered_corners: true }, '微幅内侵自然衔接');
    const fluxPosText = srcPosText
      ? `crisp high contrast anime background scenery, sharp focus, vivid clear colors, no haze, no fog, no extra people or faces in margins, seamless wide angle environment extension matching center lighting and artstyle, ${srcPosText}`
      : 'crisp high contrast anime background scenery extension only, empty surrounding environment, no people, no faces, no characters in the extended left and right areas, sharp focus, vivid clear colors, no haze, seamlessly continuing the background architecture, sky, lighting and atmosphere of the center image';
    const fPosId = add('CLIPTextEncode', { clip: clipRef, text: fluxPosText }, 'FLUX Fill 场景延展词');
    const fGuidId = add('FluxGuidance', { conditioning: [fPosId, 0], guidance: 30.0 }, 'FluxGuidance (30.0)');
    const fNegId = add('CLIPTextEncode', { clip: clipRef, text: '' }, '空负向 (FLUX Fill 标准)');
    const imcId = add('InpaintModelConditioning', {
      positive: [fGuidId, 0],
      negative: [fNegId, 0],
      vae: vaeRef,
      pixels: [padId, 0],
      mask: [maskGrowId, 0],
      noise_mask: true,
    }, 'FLUX Fill 384通道原图条件融合');
    const sampId = add('KSampler', {
      model: modelRef,
      positive: [imcId, 0],
      negative: [imcId, 1],
      latent_image: [imcId, 2],
      seed: effSeed,
      steps: 18,
      cfg: 1.0,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1.0,
    }, 'FLUX.1-Fill 专业清晰扩图 (18步)');
    const decId = add('VAEDecodeTiled', { samples: [sampId, 0], vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, 'VAE 解码');
    add('SaveImage', { images: [decId, 0], filename_prefix: `${prefix}_fluxfill` }, `输出 FLUX Fill 宽幅 (${fTargetW}×${fTargetH})`);
    return { graph: g, targetW: fTargetW, targetH: fTargetH, padX: fPadX, padY: fPadY, pass1SamplerId: sampId, pass2SamplerId: '', seed: effSeed, isFluxFill: true };
  }

  const outpaintPos = srcPosText
    ? `extreme wide shot, seamless continuous background extension, ${srcPosText}`
    : 'extreme wide shot, seamless continuous anime background scenery, consistent lighting and atmosphere, natural horizon';
  const posId = add('CLIPTextEncode', { clip: clipRef, text: outpaintPos }, '扩宽幅正向词');
  const negId = add('CLIPTextEncode', { clip: clipRef, text: negText }, '扩宽幅防拼缝负向词');
  const padId = add('ImagePadForOutpaint', { image: srcRef, left: padX, top: padY, right: padX, bottom: padY, feathering: Math.min(160, Math.max(96, feathering)) }, `四周羽化扩展 (${targetW}×${targetH})`);
  const maskGrowId = add('GrowMask', { mask: [padId, 1], expand: 16, tapered_corners: true }, '边界内侵消除硬缝');
  const enc1Id = add('VAEEncodeTiled', { pixels: [padId, 0], vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, '扩图 VAE 编码');
  const maskId = add('SetLatentNoiseMask', { samples: [enc1Id, 0], mask: [maskGrowId, 0] }, '锁定原图主体区域');
  const samp1Id = add('KSampler', {
    model: pass1ModelRef,
    positive: [posId, 0],
    negative: [negId, 0],
    latent_image: [maskId, 0],
    seed: effSeed,
    steps: 20,
    cfg: 3.5,
    sampler_name: samplerName,
    scheduler,
    denoise: 1.0,
  }, '一阶 · 无缝扩宽幅重绘');
  const dec1Id = add('VAEDecodeTiled', { samples: [samp1Id, 0], vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, '一阶解码');
  const enc2Id = add('VAEEncodeTiled', { pixels: [dec1Id, 0], vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, '二阶全图融合编码');
  const samp2Id = add('KSampler', {
    model: modelRef,
    positive: [posId, 0],
    negative: [negId, 0],
    latent_image: [enc2Id, 0],
    seed: (effSeed + 1) % 2147483647,
    steps: 10,
    cfg: 3.0,
    sampler_name: samplerName,
    scheduler,
    denoise: 0.27,
  }, '二阶 · 全图去色差无缝融合');
  const dec2Id = add('VAEDecodeTiled', { samples: [samp2Id, 0], vae: vaeRef, tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 }, '最终解码');
  add('SaveImage', { images: [dec2Id, 0], filename_prefix: `${prefix}_wide` }, `输出无缝宽幅 (${targetW}×${targetH})`);

  return { graph: g, targetW, targetH, padX, padY, pass1SamplerId: samp1Id, pass2SamplerId: samp2Id, seed: effSeed };
}

/**
 * Turn a painted region into the box LaMa should work on. LaMa resizes whatever it gets to 256x256, so:
 *  - the box is SQUARE (a wide strip would squash the object horizontally and lose detail),
 *  - centred on the painted region,
 *  - the margin is added to the shorter side so a long stroke never makes the box balloon,
 *  - clamped inside the image.
 */
export function normalizeRemovalCrop(crop, imageWidth = 0, imageHeight = 0, { minSize = 256, margin = 0.25 } = {}) {
  if (!crop || typeof crop !== 'object') return null;
  const w = Math.round(Number(crop.width));
  const h = Math.round(Number(crop.height));
  const x = Math.round(Number(crop.x));
  const y = Math.round(Number(crop.y));
  if (!(w > 0) || !(h > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  // margin is applied to the SHORTER side only: the box must contain the stroke, and only the free space
  // around it grows, so a long stroke never makes the box (and the object inside it) balloon.
  const side = Math.max(minSize, Math.round(Math.max(w, h) + Math.min(w, h) * margin));
  const cx = x + w / 2;
  const cy = y + h / 2;
  let size = side;
  let left = Math.round(cx - size / 2);
  let top = Math.round(cy - size / 2);
  if (imageWidth > 0 && imageHeight > 0) {
    size = Math.min(size, imageWidth, imageHeight);
    left = Math.max(0, Math.min(imageWidth - size, left));
    top = Math.max(0, Math.min(imageHeight - size, top));
  }
  return { x: Math.round(left), y: Math.round(top), width: size, height: size };
}

/**
 * Transform any compiled image workflow graph (Anima, SDXL, Illustrious, Flux, Qwen-Image, raw KSampler)
 * into a zero-plugin Differential Diffusion local inpaint graph using 100% built-in ComfyUI core nodes:
 *   LoadImage (source) -> VAEEncode(Tiled) -> SetLatentNoiseMask -> KSampler (w/ DifferentialDiffusion) -> VAEDecode -> ImageCompositeMasked -> SaveImage
 */
export function buildInpaintGraphFromCompiled(compiledGraph, {
  imageFile,
  maskFile,
  denoise = 0.62,
  maskGrow = 8,
  eraseOldStructure = null,
  cropRegion = null,
  seed = null,
  tiledVae = true,
  prefix = 'agentchat_inpaint',
} = {}) {
  const cleanImg = String(imageFile || '').trim();
  const cleanMask = String(maskFile || '').trim();
  if (!cleanImg || !cleanMask) {
    throw new Error('局部修复缺少原图或遮罩文件名');
  }
  const g = cloneGraph(compiledGraph);
  const existingNums = Object.keys(g)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n));
  let maxId = existingNums.length ? Math.max(...existingNums) : 100;
  const allocId = () => {
    maxId += 1;
    return String(maxId);
  };

  // Locate VAE ref (from VAEDecode/VAEDecodeTiled, VAELoader, or CheckpointLoaderSimple)
  let vaeRef = null;
  let decodeNodeId = '';
  let saveNodeId = '';
  for (const [id, node] of Object.entries(g)) {
    if (!node || typeof node !== 'object') continue;
    const cls = String(node.class_type || '');
    if ((cls === 'VAEDecode' || cls === 'VAEDecodeTiled') && Array.isArray(node.inputs?.vae)) {
      vaeRef = node.inputs.vae;
      decodeNodeId = id;
    }
    if (cls === 'SaveImage' || cls === 'PreviewImage') {
      saveNodeId = id;
    }
  }
  if (!vaeRef) {
    for (const [id, node] of Object.entries(g)) {
      if (!node || typeof node !== 'object') continue;
      if (node.class_type === 'VAELoader') { vaeRef = [id, 0]; break; }
      if (node.class_type === 'CheckpointLoaderSimple') { vaeRef = [id, 2]; break; }
    }
  }
  if (!vaeRef) {
    throw new Error('当前生图工作流未找到 VAE 节点，无法执行局部修复');
  }

  // Locate primary sampler (preferring the KSampler fed by EmptyLatentImage / EmptySD3LatentImage)
  let samplerId = '';
  let emptyLatentId = '';
  for (const [id, node] of Object.entries(g)) {
    if (!node || typeof node !== 'object') continue;
    if (node.class_type === 'KSampler' || node.class_type === 'KSamplerAdvanced') {
      const latRef = node.inputs?.latent_image;
      const srcNode = Array.isArray(latRef) ? g[String(latRef[0])] : null;
      if (srcNode && (srcNode.class_type === 'EmptyLatentImage' || srcNode.class_type === 'EmptySD3LatentImage')) {
        samplerId = id;
        emptyLatentId = String(latRef[0]);
        break;
      }
      if (!samplerId) samplerId = id;
    }
  }
  if (!samplerId) {
    throw new Error('当前生图工作流未找到 KSampler 节点，暂不支持局部涂抹修复');
  }
  const samplerNode = g[samplerId];
  const origModelRef = samplerNode.inputs?.model;
  if (!Array.isArray(origModelRef)) {
    throw new Error('主采样器缺少 MODEL 连线，无法执行局部修复');
  }

  const effDenoise = Math.round(Math.max(0.25, Math.min(1.0, Number(denoise) || 0.62)) * 100) / 100;
  const effGrow = Math.max(0, Math.min(48, Math.round(Number(maskGrow) || 0)));
  const shouldErase = eraseOldStructure === null ? effDenoise >= 0.92 : Boolean(eraseOldStructure);

  const loadOrigId = allocId();
  g[loadOrigId] = {
    class_type: 'LoadImage',
    inputs: { image: cleanImg },
    _meta: { title: '载入待修原图' },
  };

  const loadMaskId = allocId();
  g[loadMaskId] = {
    class_type: 'LoadImage',
    inputs: { image: cleanMask },
    _meta: { title: '载入局部修复遮罩' },
  };

  const imgToMaskId = allocId();
  g[imgToMaskId] = {
    class_type: 'ImageToMask',
    inputs: { image: [loadMaskId, 0], channel: 'red' },
    _meta: { title: '提取羽化修复遮罩' },
  };

  let finalMaskRef = [imgToMaskId, 0];
  if (effGrow > 0) {
    const growId = allocId();
    g[growId] = {
      class_type: 'GrowMask',
      inputs: { mask: [imgToMaskId, 0], expand: effGrow, tapered_corners: true },
      _meta: { title: `遮罩外扩 +${effGrow}px` },
    };
    finalMaskRef = [growId, 0];
  }

  // Optional Crop-and-Stitch mode: crop a context window around the tight circled joint
  // (including surrounding intact body parts for anatomical reference), upscale to optimal
  // sampling resolution (~1024px), inpaint ONLY inside the tight mask, then stitch back cleanly!
  const validCrop = (
    cropRegion
    && Number.isFinite(Number(cropRegion.width)) && Number(cropRegion.width) >= 64
    && Number.isFinite(Number(cropRegion.height)) && Number(cropRegion.height) >= 64
  ) ? {
    x: Math.max(0, Math.round(Number(cropRegion.x) || 0)),
    y: Math.max(0, Math.round(Number(cropRegion.y) || 0)),
    width: Math.round(Number(cropRegion.width)),
    height: Math.round(Number(cropRegion.height)),
    targetWidth: Math.max(256, Math.min(1280, Math.round((Number(cropRegion.targetWidth) || Number(cropRegion.width)) / 16) * 16)),
    targetHeight: Math.max(256, Math.min(1280, Math.round((Number(cropRegion.targetHeight) || Number(cropRegion.height)) / 16) * 16)),
  } : null;

  let workingImgRef = [loadOrigId, 0];
  let workingMaskRef = finalMaskRef;
  let stitchMaskRef = finalMaskRef;
  if (validCrop) {
    const cropImgId = allocId();
    g[cropImgId] = {
      class_type: 'ImageCrop',
      inputs: {
        image: [loadOrigId, 0],
        x: validCrop.x,
        y: validCrop.y,
        width: validCrop.width,
        height: validCrop.height,
      },
      _meta: { title: '裁切局部与周边身体参照区' },
    };
    const cropMaskId = allocId();
    g[cropMaskId] = {
      class_type: 'CropMask',
      inputs: {
        mask: finalMaskRef,
        x: validCrop.x,
        y: validCrop.y,
        width: validCrop.width,
        height: validCrop.height,
      },
      _meta: { title: '同步裁切局部遮罩' },
    };
    stitchMaskRef = [cropMaskId, 0];

    if (validCrop.targetWidth !== validCrop.width || validCrop.targetHeight !== validCrop.height) {
      const scaleImgId = allocId();
      g[scaleImgId] = {
        class_type: 'ImageScale',
        inputs: {
          image: [cropImgId, 0],
          upscale_method: 'lanczos',
          width: validCrop.targetWidth,
          height: validCrop.targetHeight,
          crop: 'disabled',
        },
        _meta: { title: `局部高清放大至 ${validCrop.targetWidth}×${validCrop.targetHeight}` },
      };
      const maskToImgId = allocId();
      g[maskToImgId] = {
        class_type: 'MaskToImage',
        inputs: { mask: [cropMaskId, 0] },
        _meta: { title: '遮罩转图像以便同步缩放' },
      };
      const scaleMaskImgId = allocId();
      g[scaleMaskImgId] = {
        class_type: 'ImageScale',
        inputs: {
          image: [maskToImgId, 0],
          upscale_method: 'bilinear',
          width: validCrop.targetWidth,
          height: validCrop.targetHeight,
          crop: 'disabled',
        },
        _meta: { title: '同步放大修复遮罩' },
      };
      const scaledMaskId = allocId();
      g[scaledMaskId] = {
        class_type: 'ImageToMask',
        inputs: { image: [scaleMaskImgId, 0], channel: 'red' },
        _meta: { title: '恢复高清修复遮罩' },
      };
      workingImgRef = [scaleImgId, 0];
      workingMaskRef = [scaledMaskId, 0];
    } else {
      workingImgRef = [cropImgId, 0];
      workingMaskRef = [cropMaskId, 0];
    }
  }

  // When fixing twisted joints / anatomy (denoise >= 0.72), wipe the distorted silhouette inside the mask
  // with heavy ambient blur before VAE encode so Flow-Matching / Turbo models (Anima/Flux) draw a brand-new
  // natural limb instead of clinging to the old twisted outline!
  let encodeSrcRef = workingImgRef;
  if (shouldErase) {
    const blurId = allocId();
    g[blurId] = {
      class_type: 'ImageBlur',
      inputs: { image: workingImgRef, blur_radius: 15, sigma: 5.0 },
      _meta: { title: '柔和弱化旧结构（保留光影色温）' },
    };
    const wipeCompId = allocId();
    g[wipeCompId] = {
      class_type: 'ImageCompositeMasked',
      inputs: {
        destination: workingImgRef,
        source: [blurId, 0],
        x: 0,
        y: 0,
        resize_source: false,
        mask: workingMaskRef,
      },
      _meta: { title: '清空涂抹区旧结构' },
    };
    encodeSrcRef = [wipeCompId, 0];
  }

  const vaeEncId = allocId();
  g[vaeEncId] = tiledVae
    ? {
        class_type: 'VAEEncodeTiled',
        inputs: {
          pixels: encodeSrcRef,
          vae: vaeRef,
          tile_size: 512,
          overlap: 64,
          temporal_size: 64,
          temporal_overlap: 8,
        },
        _meta: { title: '原图分块 VAE 编码' },
      }
    : {
        class_type: 'VAEEncode',
        inputs: { pixels: encodeSrcRef, vae: vaeRef },
        _meta: { title: '原图 VAE 编码' },
      };

  const noiseMaskId = allocId();
  g[noiseMaskId] = {
    class_type: 'SetLatentNoiseMask',
    inputs: { samples: [vaeEncId, 0], mask: workingMaskRef },
    _meta: { title: '锁定局部重绘区域' },
  };

  // Always wrap with DifferentialDiffusion so feathered mask edges blend smoothly into surrounding
  // skin/fabric/lighting without hard seams or disconnected anatomy blobs on Flow-Matching models!
  const diffId = allocId();
  g[diffId] = {
    class_type: 'DifferentialDiffusion',
    inputs: { model: origModelRef, strength: 1.0 },
    _meta: { title: '差分扩散细腻融合' },
  };
  samplerNode.inputs.model = [diffId, 0];
  samplerNode.inputs.latent_image = [noiseMaskId, 0];
  if (samplerNode.class_type === 'KSampler') {
    samplerNode.inputs.denoise = effDenoise;
    if (effDenoise >= 0.5) {
      samplerNode.inputs.steps = Math.max(14, Number(samplerNode.inputs.steps) || 12);
    }
    if (seed != null && Number.isFinite(Number(seed)) && Number(seed) >= 0) {
      samplerNode.inputs.seed = Math.round(Number(seed));
    }
  } else if (samplerNode.class_type === 'KSamplerAdvanced') {
    if (seed != null && Number.isFinite(Number(seed)) && Number(seed) >= 0) {
      samplerNode.inputs.noise_seed = Math.round(Number(seed));
    }
  }

  // Pixel-exact composite: outside the mask stays 100% original image without VAE drift!
  const attachStitchComposite = (decodedRef) => {
    let pasteSrcRef = decodedRef;
    if (validCrop && (validCrop.targetWidth !== validCrop.width || validCrop.targetHeight !== validCrop.height)) {
      const downId = allocId();
      g[downId] = {
        class_type: 'ImageScale',
        inputs: {
          image: decodedRef,
          upscale_method: 'lanczos',
          width: validCrop.width,
          height: validCrop.height,
          crop: 'disabled',
        },
        _meta: { title: '还原局部尺寸准备无缝回贴' },
      };
      pasteSrcRef = [downId, 0];
    }
    const compId = allocId();
    g[compId] = {
      class_type: 'ImageCompositeMasked',
      inputs: {
        destination: [loadOrigId, 0],
        source: pasteSrcRef,
        x: validCrop ? validCrop.x : 0,
        y: validCrop ? validCrop.y : 0,
        resize_source: !validCrop,
        mask: stitchMaskRef,
      },
      _meta: { title: validCrop ? '局部精准回贴融合' : '原图无损回贴融合' },
    };
    return [compId, 0];
  };

  if (saveNodeId && g[saveNodeId]?.inputs?.images) {
    const decodedRef = g[saveNodeId].inputs.images;
    g[saveNodeId].inputs.images = attachStitchComposite(decodedRef);
    if (g[saveNodeId].class_type === 'SaveImage') {
      g[saveNodeId].inputs.filename_prefix = prefix;
    }
  } else if (decodeNodeId) {
    const compRef = attachStitchComposite([decodeNodeId, 0]);
    const newSaveId = allocId();
    g[newSaveId] = {
      class_type: 'SaveImage',
      inputs: { images: compRef, filename_prefix: prefix },
      _meta: { title: '保存局部修复成品' },
    };
  }

  // Drop orphan EmptyLatent node if nothing else references it
  if (emptyLatentId) {
    const stillUsed = Object.entries(g).some(([id, node]) => {
      if (id === emptyLatentId || !node?.inputs) return false;
      return Object.values(node.inputs).some((v) => Array.isArray(v) && String(v[0]) === emptyLatentId);
    });
    if (!stillUsed) delete g[emptyLatentId];
  }

  return g;
}
