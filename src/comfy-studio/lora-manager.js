/**
 * Safe LoRA Discovery, Metadata & External `.safetensors` Importer (`src/comfy-studio/lora-manager.js`).
 *
 * Security guarantees:
 * - Only `.safetensors` files are permitted (blocks arbitrary `.pt`/`.ckpt` pickle payloads).
 * - Verifies safetensors 8-byte LE uint64 header length and valid JSON header object.
 * - Strictly blocks path traversal, null bytes, and symlink escapes outside `models/loras`.
 * - Atomic temp-file write + rename.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveModelSearchRoots, resolvePrimaryModelsRoot } from './comfy-client.js';

const MAX_LOCAL_LORA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const MAX_UPLOAD_LORA_BYTES = 256 * 1024 * 1024; // 256 MiB
const MAX_HEADER_BYTES = 64n * 1024n * 1024n; // 64 MiB
const MAX_TRIGGER_HEADER_BYTES = 2n * 1024n * 1024n; // 2 MiB
const MAX_INSPECT_CACHE_ENTRIES = 500;
// Only cache compact extracted `{ family, triggers }` metadata instead of full multi-MB parsed safetensors header ASTs.
const LORA_INSPECT_CACHE = new Map();

/** 底模家族的展示名（导入面板 / 跳过提示用）。 */
export const LORA_FAMILY_LABELS = {
  anima: 'Anima',
  sdxl: 'SDXL（Illustrious / NoobAI / Animagine / Pony）',
  sd15: 'SD 1.5',
  flux: 'Flux.1',
  flux2: 'Flux.2 Klein',
  moss: 'Moss',
  wan: 'Wan 视频',
  ltx: 'LTX 视频',
  qwen: 'Qwen-Image',
  sd3: 'SD3',
  general: '未识别',
};

/**
 * 读取 .safetensors 的 JSON 文件头（只读前 8 字节长度 + 头部，不加载权重）。
 * 超过 2 MiB 或损坏时返回 null（不常驻整份大 JSON AST）。
 */
export function readSafetensorsHeaderJson(filePath = '') {
  const rawPath = String(filePath || '').trim();
  if (!rawPath) return null;
  let st;
  try {
    st = fs.statSync(rawPath);
    if (!st.isFile() || st.size < 16) return null;
  } catch {
    return null;
  }

  let out = null;
  let fd = null;
  try {
    fd = fs.openSync(rawPath, 'r');
    const lenBuf = Buffer.alloc(8);
    if (fs.readSync(fd, lenBuf, 0, 8, 0) === 8) {
      const headerLen = lenBuf.readBigUInt64LE(0);
      if (headerLen >= 2n && headerLen <= MAX_TRIGGER_HEADER_BYTES && 8n + headerLen <= BigInt(st.size)) {
        const headerBuf = Buffer.alloc(Number(headerLen));
        let offset = 0;
        while (offset < headerBuf.length) {
          const n = fs.readSync(fd, headerBuf, offset, headerBuf.length - offset, 8 + offset);
          if (n <= 0) break;
          offset += n;
        }
        if (offset === headerBuf.length) {
          const parsed = JSON.parse(headerBuf.toString('utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out = parsed;
        }
      }
    }
  } catch {
    out = null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return out;
}

/**
 * 工作流底模家族（2026-12-22，评审 P0-2）。
 * base-catalog.js 里实际出现的 loaderFamily 共 12 个，这里用显式枚举一一映射，
 * 不再用模糊正则——之前 `\bwan\b` 在 `wan_video` 上因为下划线属于单词字符而不匹配，整个 Wan 系都不受保护。
 * 同一张表也定义「工作流缺 loaderFamily 时的默认值」，选择器和编译器必须共用同一条默认规则。
 */
export const WORKFLOW_LOADER_FAMILY_MAP = Object.freeze({
  anima: 'anima',
  sdxl: 'sdxl',
  sd15: 'sd15',
  flux: 'flux',
  flux2: 'flux2',
  moss_image: 'moss',
  wan_video: 'wan',
  wan22_moe_video: 'wan',
  hunyuan_video: 'hunyuan',
  hunyuan15_video: 'hunyuan',
  ltx_video: 'ltx',
  ltx2_video: 'ltx',
  minimax_h3_video: 'minimax_h3',
  qwen_image: 'qwen',
  sd3_unet: 'sd3',
});
export const DEFAULT_WORKFLOW_LOADER_FAMILY = 'anima';

/** 把工作流的 loaderFamily 归一成家族 id；未知值返回 ''（调用方再套默认值）。 */
export function workflowLoaderFamilyToFamily(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (Object.prototype.hasOwnProperty.call(WORKFLOW_LOADER_FAMILY_MAP, s)) return WORKFLOW_LOADER_FAMILY_MAP[s];
  return normalizeLoraFamily(s);
}

/** 工作流的实际家族：显式 loaderFamily > 默认值。与 workflow-engine.js 的 `|| 'anima'` 保持一致。 */
export function resolveWorkflowLoaderFamily(workflow = null) {
  const explicit = workflowLoaderFamilyToFamily(workflow?.loaderFamily || '');
  if (explicit) return explicit;
  // 2026-12-22 第二轮评审 P0-1：外部导入的工作流 loaderFamily='custom'、mode='raw'，用的是导入的原始图，
  // 不能套预设的默认 Anima——否则导入的 SDXL 图会把 SDXL LoRA 误拦、把 Anima LoRA 放进去。
  // 对这类工作流改为扫描图里真实的底模加载节点，按模型文件名识别；识别不出返回 'unknown'（不拦截任何 LoRA）。
  if (String(workflow?.loaderFamily || '').toLowerCase() === 'custom' || String(workflow?.mode || '') === 'raw') {
    return detectWorkflowFamilyFromGraph(workflow?.graph || workflow?.rawGraph || null) || 'unknown';
  }
  // 正式预设缺 loaderFamily：与编译器默认一致
  return DEFAULT_WORKFLOW_LOADER_FAMILY;
}

/**
 * CLIP 类型 → 家族。只收录「该家族独有」的类型；多家族共用的（lumina2 / stable_diffusion）不在此表，
 * 单独出现时不能作为硬证据（第三轮评审 P0-1 问题 A：qwen_image / lumina2 曾被一律判成 Anima，flux2 被 /flux/ 吃掉）。
 */
const CLIP_TYPE_FAMILY_MAP = Object.freeze({
  qwen_image: 'qwen', flux2: 'flux2', flux: 'flux', wan: 'wan', wan2: 'wan', hunyuan_video: 'hunyuan', hunyuan: 'hunyuan',
  ltxv: 'ltx', ltx: 'ltx', stable_sdxl: 'sdxl', sdxl: 'sdxl', sd3: 'sd3', moss_image: 'moss', anima: 'anima',
});
const BASE_LOADER_RE = /^(CheckpointLoaderSimple|CheckpointLoader|unCLIPCheckpointLoader|UNETLoader|UnetLoaderGGUF|UNETLoaderGGUF|UnetLoader|CLIPLoader|DualCLIPLoader|CLIPLoaderGGUF|DualCLIPLoaderGGUF)$/;
const SAMPLER_RE = /^(KSampler|KSamplerAdvanced|SamplerCustom|SamplerCustomAdvanced)$/;
const isLinkTuple = (v) => Array.isArray(v) && v.length >= 2 && (typeof v[0] === 'string' || typeof v[0] === 'number');

/**
 * 从 raw 工作流图识别家族（第三轮评审 P0-1 问题 B 的修法）。
 * 不再扫描全部加载节点拼接判断——那会被一个**未连接**的无关加载节点带偏。
 * 改为从采样器出发，沿 model / clip 连线**回溯到真正生效的**基底加载节点，再按：
 *   ① 该节点的模型文件名（逐个判断，不拼接）  ② 该节点独有的 CLIP 类型
 * 收集证据；多个有效候选互相冲突时返回 ''（调用方映射为 unknown，不拦截）。
 */
export function detectWorkflowFamilyFromGraph(graph = null) {
  if (!graph || typeof graph !== 'object') return '';
  const samplers = Object.entries(graph).filter(([, n]) => n && SAMPLER_RE.test(String(n.class_type || '')));
  if (!samplers.length) return '';
  const loaderIds = new Set();
  const clipProviderIds = new Set();
  const walkModel = (link, seen) => {
    while (isLinkTuple(link)) {
      const id = String(link[0]);
      if (seen.has(id) || !graph[id]) return;
      seen.add(id);
      const n = graph[id];
      if (BASE_LOADER_RE.test(String(n.class_type || ''))) { loaderIds.add(id); return; }
      link = n.inputs?.model;                       // LoraLoader / ModelSampling* / Guider 等都把 model 往上传
    }
  };
  const walkClip = (link, seen) => {
    while (isLinkTuple(link)) {
      const id = String(link[0]);
      if (seen.has(id) || !graph[id]) return;
      seen.add(id);
      const n = graph[id];
      const cls = String(n.class_type || '');
      if (/^(CheckpointLoaderSimple|CheckpointLoader|unCLIPCheckpointLoader|CLIPLoader|DualCLIPLoader|CLIPLoaderGGUF|DualCLIPLoaderGGUF)$/.test(cls)) { clipProviderIds.add(id); return; }
      link = n.inputs?.clip;                         // CLIPTextEncode / CLIPSetLastLayer 等
    }
  };
  // 与 workflow-engine.inspectLoraInjectionTarget 保持同一套入口规则：
  // SamplerCustomAdvanced 的 model / positive / negative 都挂在 guider（BasicGuider / CFGGuider / DualCFGGuider）上，
  // 直接读采样器自身的 inputs 会漏掉整条链（第四轮评审 P0-1）。
  const GUIDER_RE = /^(BasicGuider|CFGGuider|DualCFGGuider|CGGuidance|BasicSchedulerGuider)$/;
  const entries = [];
  for (const [, s] of samplers) {
    if (String(s.class_type) === 'SamplerCustomAdvanced') {
      const g = isLinkTuple(s.inputs?.guider) ? graph[String(s.inputs.guider[0])] : null;
      if (!g) continue;
      entries.push({ model: g.inputs?.model, positive: g.inputs?.positive, negative: g.inputs?.negative });
      continue;
    }
    entries.push({ model: s.inputs?.model, positive: s.inputs?.positive, negative: s.inputs?.negative });
  }
  for (const e of entries) {
    walkModel(e.model, new Set());
    walkClip(e.positive, new Set());
    walkClip(e.negative, new Set());
  }
  const families = new Set();
  for (const id of loaderIds) {
    const n = graph[id]; const inp = n.inputs || {};
    const f = normalizeLoraFamily(String(inp.ckpt_name || inp.unet_name || ''));
    if (f && f !== 'general') families.add(f);
  }
  for (const id of new Set([...loaderIds, ...clipProviderIds])) {
    const t = String(graph[id]?.inputs?.type || '').trim().toLowerCase();
    if (t && CLIP_TYPE_FAMILY_MAP[t]) families.add(CLIP_TYPE_FAMILY_MAP[t]);
  }
  if (families.size === 1) return [...families][0];
  return '';                                        // 无证据或证据冲突 → 未知
}
/**
 * LoRA 侧的家族归一（文件名 / 元数据文本用）。与工作流侧的枚举表分开维护。
 * 2026-12-22 评审 P1-1：所有词都加了边界，避免 `animal`→anima、`axl_test`→sdxl、`ponyTail`→sdxl、`flux.2`→flux 这类误杀。
 * 认不出来返回 ''；明确的 'general' 原样返回。
 */
function compileFamilyWords(...words) {
  return words.map((w) => new RegExp(`(^|[^a-z0-9])(?:${w})([^a-z0-9]|$)`));
}

const FAMILY_WORD_REGEX_RULES = [
  ['sdxl', compileFamilyWords('pony', 'illustrious', 'noobai', 'noob', 'animagine', 'sdxl', 'sd[-_. ]?xl', 'xl')],
  ['sd15', compileFamilyWords('sd[-_. ]?1(?:[-_. ]?5)?', 'sd15', 'sdv1', 'stable-diffusion-v1')],
  ['anima', compileFamilyWords('anima')],
  ['flux2', compileFamilyWords('flux[-_. ]?2', 'klein')],
  ['flux', compileFamilyWords('flux')],
  ['moss', compileFamilyWords('moss')],
  ['wan', compileFamilyWords('wan(?:2(?:[._-]?[12])?|[-_. ]?[12])?', 'lightx2v', 'causvid')],
  ['hunyuan', compileFamilyWords('hunyuan')],
  ['ltx', compileFamilyWords('ltx')],
  ['qwen', compileFamilyWords('qwen')],
  ['sd3', compileFamilyWords('sd3', 'stable-diffusion-3')],
];

export function normalizeLoraFamily(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'general') return 'general';
  // Precompiled word-boundary matchers prevent per-call RegExp allocation while keeping exact boundaries.
  for (const [family, matchers] of FAMILY_WORD_REGEX_RULES) {
    if (matchers.some((re) => re.test(s))) return family;
  }
  return '';
}

/**
 * 从张量键名判断家族（高置信度证据，可用于硬拦截）。
 * 规则只认「有区分度」的结构：
 *   · Anima / Wan 都是 DiT，靠命名风格区分：Anima 用 k_proj/v_proj 且有 adaln_modulation；Wan 用单字母 q/k/v/o 且有 after_attn_norm / ffn。
 *     只有 cross_attn 的 Kohya 键名（两边同形）不足以判断，返回 ''。
 *   · SDXL：双文本编码器 te1_/te2_ 同时出现，或 UNet 出现第 8/9 个 input block（SD1.5 没有第 9 个）。
 *   · SD1.5：单文本编码器 te_text_model_encoder_ 或 UNet 出现第 10/11 个 block。局部训练只含前几个 block 的 SD1.5 LoRA 判不出来 → ''（不误杀）。
 *   · SD 系证据收集后统一裁决：sd15 与 sdxl 证据同时成立才算冲突 → ''；只有一方成立即采用。
 */
export function detectLoraFamilyFromKeys(keys = []) {
  const has = (re) => keys.some((k) => re.test(k));
  // ---- Anima / Wan：只看扩散模型模块（lora_unet_blocks_* / diffusion_model.blocks.*），不看文本编码器 ----
  // 第二轮评审 P1-1：`lora_te_text_model_encoder_layers_0_self_attn_k_proj` 这类 TE 键也会命中 self_attn_k_proj，必须限定前缀。
  // 同时兼容 Kohya（lora_unet_blocks_0_self_attn_k_proj）与原生（diffusion_model.blocks.0.self_attn.k_proj）两种分隔风格
  if (has(/^lora_unet_blocks_\d+_self_attn_[kqv]_proj(?:\.|$)/) || has(/^diffusion_model\.blocks\.\d+\.self_attn\.[kqv]_proj(?:\.|$)/)) return 'anima';
  if (has(/^diffusion_model\.blocks\.\d+\.cross_attn\.[qkv]_proj\./)) return 'anima';
  if (has(/adaln_modulation/)) return 'anima';
  if (has(new RegExp(`^(?:lora_)?unet_blocks_\\d+_(?:after_attn_norm|ffn_|self_attn_[qkvo](?:\\.|$))`))
      || has(/^diffusion_model\.blocks\.\d+\.(after_attn_norm|ffn\.|self_attn\.[qkvo]\.)/)
      || has(/^diffusion_model\.blocks\.\d+\.cross_attn\.[qkvo]\.(lora_[AB]|linear)/)) return 'wan';
  if (has(/^(lora_)?unet_double_blocks_|^diffusion_model\.double_blocks\./)) return 'flux';
  if (has(/^diffusion_model\.layers\.\d+\.proj\./)) return 'moss';
  if (has(/^(lora_)?transformer_blocks_/)) return has(/txt/) ? 'qwen' : 'flux2';
  // ---- SD 系：收集完整结构证据后统一裁决，冲突时降级为未知（第二轮评审 P1-1）----
  const hasTe1 = has(/^(lora_)?te1_/);
  const hasTe2 = has(/^(lora_)?te2_/);
  const hasSingleTe = has(/^(lora_)?te_text_model_encoder_/);
  const inputBlocks = new Set();
  for (const k of keys) { const m = /^(?:lora_)?unet_input_blocks_(\d+)_/.exec(k); if (m) inputBlocks.add(Number(m[1])); }
  const evidence = [];
  if (hasTe1 && hasTe2) evidence.push('sdxl');
  if (hasSingleTe && !hasTe1 && !hasTe2) evidence.push('sd15');
  if ([...inputBlocks].some((b) => b >= 10)) evidence.push('sd15');   // 第 10/11 个 block 只可能是 SD1.5
  if (inputBlocks.has(9)) evidence.push('sdxl');                       // 第 9 个 input block 只出现在 SDXL
  // 评审用例：8 与 11 同时出现不是冲突（SD1.5 也有 block 8），按 block≥10 判 sd15；真正的冲突是 sd15 与 sdxl 证据同时成立。
  const uniq = [...new Set(evidence)];
  if (uniq.length === 1) return uniq[0];
  if (uniq.length > 1) return '';                           // 证据冲突（如 8 与 11 同时出现）→ 不判
  return '';
}

function detectLoraFamilyFromHeaderObject(header) {
  if (!header || typeof header !== 'object') return '';
  const meta = header.__metadata__ && typeof header.__metadata__ === 'object' ? header.__metadata__ : {};

  // 先单独看 ss_base_model_version：它最可靠。不能和 architecture 拼在一起判——
  // 实测有 Anima LoRA（Furina.safetensors）被训练器错写成 stable-diffusion-v1/lora，拼起来会被带偏成 SD1.5。
  const fromBase = normalizeLoraFamily(meta.ss_base_model_version || '');
  if (fromBase) return fromBase === 'general' ? '' : fromBase;
  const fromArch = normalizeLoraFamily([meta.modelspec_architecture, meta['modelspec.architecture']].filter(Boolean).join(' '));
  if (fromArch) return fromArch === 'general' ? '' : fromArch;

  const keys = Object.keys(header).filter((k) => k !== '__metadata__');
  const fromKeys = detectLoraFamilyFromKeys(keys);
  if (fromKeys) return fromKeys;

  const byName = normalizeLoraFamily([
    meta.name, meta.ss_output_name, meta.modelspec_title, meta['modelspec.title'],
  ].filter(Boolean).join(' '));
  if (byName && byName !== 'general') return byName;
  return '';
}

function extractTriggersFromHeaderObject(parsed) {
  try {
    const meta = parsed && typeof parsed === 'object' ? parsed.__metadata__ : null;
    if (!meta || typeof meta !== 'object') return '';

    if (typeof meta['modelspec.trigger_phrase'] === 'string' && meta['modelspec.trigger_phrase'].trim()) {
      return meta['modelspec.trigger_phrase'].trim().slice(0, 200);
    }

    const tagFreq = parseMetaJsonField(meta.ss_tag_frequency);
    if (tagFreq) {
      const concepts = [];
      const tagMap = new Map(); // lowerTag -> { tag, count }
      for (const [folderKey, inner] of Object.entries(tagFreq)) {
        const concept = String(folderKey || '').replace(/^\d+_/, '').trim();
        if (concept && !GENERIC_LORA_DIRS.has(concept.toLowerCase()) && !concepts.includes(concept)) {
          concepts.push(concept);
        }
        if (inner && typeof inner === 'object') {
          for (const [rawTag, rawCnt] of Object.entries(inner)) {
            const tag = String(rawTag || '').trim();
            if (!tag) continue;
            const lower = tag.toLowerCase();
            if (GENERIC_LORA_TAGS.has(lower)) continue;
            const cnt = Number(rawCnt) || 0;
            const prev = tagMap.get(lower);
            if (prev) prev.count += cnt;
            else tagMap.set(lower, { tag, count: cnt });
          }
        }
      }

      const conceptMatched = [];
      for (const concept of concepts) {
        const matched = tagMap.get(concept.toLowerCase());
        if (matched && !conceptMatched.includes(matched.tag)) {
          conceptMatched.push(matched.tag);
        }
      }
      if (conceptMatched.length) {
        return conceptMatched.slice(0, 3).join(', ');
      }
      const uniqueTags = [...tagMap.values()].sort((a, b) => b.count - a.count);
      if (uniqueTags.length > 0 && uniqueTags.length <= 5) {
        return uniqueTags.slice(0, 2).map((t) => t.tag).join(', ');
      }
      if (uniqueTags.length > 5) {
        const maxCnt = uniqueTags[0].count || 0;
        const weakGeneric = new Set([
          'white background', 'simple background', 'transparent background', 'grey background', 'black background',
          'standing', 'sitting', 'lying', 'walking', 'running', 'looking at viewer', 'looking away',
          'smile', 'smiling', 'open mouth', 'closed mouth', 'closed eyes', 'blush', 'portrait',
          'upper body', 'lower body', 'full body', 'cowboy shot', 'close-up', 'from side', 'from behind',
          'outdoors', 'indoors', 'day', 'night', 'sky', 'cloud', 'clouds', 'holding', 'hands',
        ]);
        const outBase = String(meta.ss_output_name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
        const core = uniqueTags.filter((t) => {
          const low = t.tag.toLowerCase();
          if (weakGeneric.has(low)) return false;
          return maxCnt > 0 && t.count >= Math.max(2, Math.ceil(maxCnt * 0.82));
        });
        if (core.length) {
          core.sort((a, b) => {
            const aHit = outBase && outBase.includes(a.tag.toLowerCase().replace(/[^a-z0-9]+/g, '')) ? 1 : 0;
            const bHit = outBase && outBase.includes(b.tag.toLowerCase().replace(/[^a-z0-9]+/g, '')) ? 1 : 0;
            if (aHit !== bHit) return bHit - aHit;
            return b.count - a.count;
          });
          return core.slice(0, 4).map((t) => t.tag).join(', ');
        }
      }
    }

    const datasetDirs = parseMetaJsonField(meta.ss_dataset_dirs);
    if (datasetDirs) {
      const dirTokens = [];
      for (const folderKey of Object.keys(datasetDirs)) {
        const concept = String(folderKey || '').replace(/^\d+_/, '').trim();
        if (concept && !GENERIC_LORA_DIRS.has(concept.toLowerCase()) && !dirTokens.includes(concept)) {
          dirTokens.push(concept);
        }
      }
      if (dirTokens.length) return dirTokens.slice(0, 3).join(', ');
    }

    return '';
  } catch {
    return '';
  }
}

function inspectSafetensorsMeta(filePath = '') {
  const rawPath = String(filePath || '').trim();
  if (!rawPath) return { family: '', triggers: '' };
  let st;
  try {
    st = fs.statSync(rawPath);
    if (!st.isFile() || st.size < 16) return { family: '', triggers: '' };
  } catch {
    return { family: '', triggers: '' };
  }
  const cacheKey = `${rawPath}|${st.mtimeMs}|${st.size}`;
  if (LORA_INSPECT_CACHE.has(cacheKey)) {
    return LORA_INSPECT_CACHE.get(cacheKey);
  }
  const header = readSafetensorsHeaderJson(rawPath);
  const meta = {
    family: header ? detectLoraFamilyFromHeaderObject(header) : '',
    triggers: header ? extractTriggersFromHeaderObject(header) : '',
  };
  if (LORA_INSPECT_CACHE.size >= MAX_INSPECT_CACHE_ENTRIES) {
    const oldestKey = LORA_INSPECT_CACHE.keys().next().value;
    if (oldestKey !== undefined) LORA_INSPECT_CACHE.delete(oldestKey);
  }
  LORA_INSPECT_CACHE.set(cacheKey, meta);
  return meta;
}

/**
 * 从 LoRA 文件内容判断它训练自哪个底模家族（2026-12-21，2026-12-22 按评审改为置信度分层）。
 * 顺序：① 训练器写的 ss_base_model_version（最可靠）→ ② modelspec.architecture → ③ 张量键名结构
 * → ④ 文件头里的模型名 / 输出名（最弱，仅在前面都没结论时使用）。
 * 把张量结构提到标题之前：标题里的普通单词（如 "animal"）不应覆盖更可靠的架构证据。
 */
export function detectLoraFamilyFromHeader(filePath = '') {
  return inspectSafetensorsMeta(filePath).family;
}

/** 兜底：仅凭文件名猜（文件头读不到时使用；弱证据）。 */
function inferLoraFamily(name) {
  const lower = String(name || '').toLowerCase();
  const normalized = normalizeLoraFamily(lower);
  if (normalized && normalized !== 'general') return normalized;
  return 'general';
}

/** 综合：文件头 > 元数据 > 文件名。 */
export function resolveLoraFamily({ filePath = '', metaFamily = '', name = '' } = {}) {
  const fromHeader = filePath ? detectLoraFamilyFromHeader(filePath) : '';
  if (fromHeader) return fromHeader;
  const fromMeta = normalizeLoraFamily(metaFamily);
  if (fromMeta && fromMeta !== 'general') return fromMeta;
  return inferLoraFamily(name);
}

/**
 * 家族兼容性过滤（2026-12-22，评审 P0-1 / P1-2）。
 * 这是**唯一**的拦截入口：运行选择器、lorasOverride 分支、漫画分镜、润色上下文都调它，保证不会有一条路径绕过。
 * 只做家族过滤，不做角色匹配、不改权重和顺序。`general`（未识别）不参与拦截，避免误杀。
 * 返回 `{ kept, familyMismatch, workflowFamily }`。
 */
export function filterLorasByWorkflowFamily({ loras = [], workflow = null, dataDir = '', comfyDir = '', extraModelsDir = '', searchRoots = null, metaMap: passedMetaMap = null } = {}) {
  const workflowFamily = resolveWorkflowLoaderFamily(workflow);
  const metaMap = passedMetaMap || (dataDir ? readLoraMetaMap(dataDir) : {});
  const sharedRoots = Array.isArray(searchRoots)
    ? searchRoots
    : ((comfyDir || extraModelsDir) ? resolveModelSearchRoots({ comfyDir, comfyModelsDir: extraModelsDir }) : null);
  const kept = [];
  const familyMismatch = [];
  // 工作流家族未知（无法识别的自定义图）：不拦截任何 LoRA，宁可不拦也不能误杀。
  if (workflowFamily === 'unknown' || !workflowFamily) {
    for (const l of Array.isArray(loras) ? loras : []) {
      if (!l || l.enabled === false) continue;
      const name = normalizeRelPosix(l.name);
      if (name) kept.push({ ...l, name, family: resolveLoraFamily({ filePath: (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '', metaFamily: (metaMap[name] || {}).family, name }) });
    }
    return { kept, familyMismatch, workflowFamily };
  }
  for (const l of Array.isArray(loras) ? loras : []) {
    if (!l || l.enabled === false) continue;
    const name = normalizeRelPosix(l.name);
    if (!name) continue;
    const meta = metaMap[name] || {};
    const absPath = (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '';
    const family = resolveLoraFamily({ filePath: absPath, metaFamily: meta.family, name });
    if (family && family !== 'general' && family !== workflowFamily) {
      familyMismatch.push({ name, family, workflowFamily, aliases: String(l.aliases || meta.aliases || '').trim(), triggerWords: String(l.triggerWords || meta.triggerWords || '').trim() });
      continue;
    }
    kept.push({ ...l, name, family });
  }
  return { kept, familyMismatch, workflowFamily };
}

/**
 * 合并多次过滤产生的 familyMismatch（按 name|family|workflowFamily 去重），保留首次过滤的记录。
 * 第三轮评审 P1-3：生产代码（studio-manager 的 enqueueJob）与回归脚本共用这一个实现，测试不再复制合并逻辑。
 */
export function mergeFamilyMismatch(prior, current) {
  const out = [];
  const seen = new Set();
  for (const m of [...(Array.isArray(prior) ? prior : []), ...(Array.isArray(current) ? current : [])]) {
    if (!m || !m.name) continue;
    const key = `${String(m.name).toLowerCase()}|${m.family}|${m.workflowFamily}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/**
 * 训练预览 / 手机端预览的运行计划构造（第三轮评审 P1-1 / P1-3）。
 * 之前训练预览只取 workingWf，首次过滤剔除的 LoRA 到 enqueueJob 二次过滤时已不在链里，job 的跳过记录就丢了。
 * 这个函数把「过滤掉已安装检查点 / 训练临时 LoRA → 组装 lorasOverride → 带上首次 mismatch」固化下来，
 * 由 studio-manager 的预览回调与回归脚本共同调用。
 */
export function buildPreviewRunPlan({ workingWf = null, plan = null, excludeLoraNames = [], extraLoras = [] } = {}) {
  const exclude = new Set((excludeLoraNames || []).map((n) => String(n || '').toLowerCase()).filter(Boolean));
  const loras = (Array.isArray(workingWf?.loras) ? workingWf.loras : [])
    .filter((l) => l && l.enabled !== false && !String(l.name || '').includes('_train_preview/') && !exclude.has(String(l.name || '').toLowerCase()))
    .map((l) => ({ ...l }));
  for (const x of Array.isArray(extraLoras) ? extraLoras : []) if (x && x.name) loras.push({ ...x });
  return {
    lorasOverride: loras,
    priorFamilyMismatch: Array.isArray(plan?.familyMismatch) ? plan.familyMismatch : [],
  };
}
const GENERIC_LORA_TAGS = new Set([
  '1girl', '1boy', '2girls', 'solo', 'masterpiece', 'best quality', 'high quality',
  'highres', 'absurdres', 'newest', 'very aesthetic', 'amazing quality',
  'resized', 'cropped', 'raw', 'clean', 'caption', 'concept', 'training',
]);
const GENERIC_LORA_DIRS = new Set([
  'img', 'images', 'train', 'dataset', 'data', 'reg', '1girl', '1boy', 'solo',
  'resized', 'cropped', 'output', 'outputs', 'input', 'inputs', 'caption', 'captions',
  'raw', 'clean', 'final', 'style', 'lora', 'all', 'misc', 'default', 'concept',
  'processed', 'filtered', 'training', 'images_resized',
]);

/**
 * 抑制词匹配（2026-12-22）：按逗号/顿号/斜杠等分隔后，每个短语必须**整体**出现在提示词里（大小写不敏感）。
 * 不能复用 tokenizeMatcherTerms 的别名模式——它会把含空格的英文别名按空格拆成单个词，
 * 导致 "thin white stockings" 里的 "white" 误命中默认提示词的 "white stockings"。
 */
export function promptMatchesSuppressAlias(promptTexts = [], suppressAliases = '') {
  const text = (Array.isArray(promptTexts) ? promptTexts : [promptTexts])
    .map((t) => String(t || '')).join('\n').toLowerCase();
  if (!text.trim()) return false;
  for (const seg of String(suppressAliases || '').split(/[,，、/|;；\n]+/)) {
    const term = seg.trim().toLowerCase();
    if (term && text.includes(term)) return true;
  }
  return false;
}

/**
 * 丝袜保护负向（2026-12-22 用户反馈：璐璐卡穿黑丝但脚丫画成裸足）。
 * 默认提示词里的 "detailed toes / pedicured nails / admiring nails" 会把脚趾往裸露方向推；
 * 当最终提示词里确实有丝袜时，追加这些负向词把脚留在丝袜里。没有丝袜时不加，避免压掉正常的光腿。
 */
export const STOCKING_RE = /(白丝|黑丝|丝袜|连裤袜|过膝袜|大腿袜|pantyhose|stockings?|thighhighs|tights|knee\s+socks)/i;
export function stockingsGuardNegative(positive = '') {
  return STOCKING_RE.test(String(positive || ''))
    ? 'barefoot, nude feet, naked feet, exposed toes, open toe, toeless'
    : '';
}

function normalizeRelPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

function parseMetaJsonField(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  if (typeof val !== 'string') return null;
  try {
    const parsed = JSON.parse(val);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveLoraFilePath(comfyDir = '', relName = '', { extraModelsDir = '', searchRoots = null } = {}) {
  const rootRaw = String(comfyDir || '').trim();
  const extraRaw = String(extraModelsDir || '').trim();
  const norm = normalizeRelPosix(relName);
  if ((!rootRaw && !extraRaw) || !norm || norm.includes('\0') || norm.includes(':')) return '';
  const segs = norm.split('/').filter(Boolean);
  if (!segs.length || segs.some((s) => s === '.' || s === '..')) return '';
  const roots = Array.isArray(searchRoots)
    ? searchRoots
    : resolveModelSearchRoots({ comfyDir: rootRaw, comfyModelsDir: extraRaw });
  for (const root of roots) {
    const lorasDir = path.join(root.modelsDir, 'loras');
    const full = path.join(lorasDir, ...segs);
    const rel = path.relative(lorasDir, full);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    try {
      if (!fs.existsSync(lorasDir) || !fs.existsSync(full)) continue;
      const lorasReal = fs.realpathSync(lorasDir);
      const fullReal = fs.realpathSync(full);
      const realRel = path.relative(lorasReal, fullReal);
      if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) continue;
      const st = fs.statSync(fullReal);
      if (st.isFile()) return fullReal;
    } catch {
      continue;
    }
  }
  return '';
}

/**
 * Bounded header-only extraction of LoRA trigger words from `.safetensors` `__metadata__`.
 */
export function extractSafetensorsTriggers(filePath = '') {
  return inspectSafetensorsMeta(filePath).triggers;
}

export function sanitizeLoraFilename(rawName = '') {
  const raw = String(rawName || '').trim();
  if (!raw || raw.includes('\0') || raw.includes('/') || raw.includes('\\') || raw.includes('..')) {
    throw new Error('LoRA 文件名包含非法路径字符');
  }
  if (!/\.safetensors$/i.test(raw)) {
    throw new Error('安全限制：外部导入 LoRA 仅支持 .safetensors 格式');
  }
  const clean = raw.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
  if (!clean || clean === '.safetensors' || clean.length > 160) {
    throw new Error('LoRA 文件名无效或过长');
  }
  return clean;
}

export function sanitizeLoraSubdir(rawSubdir = 'agentchat-external') {
  const norm = normalizeRelPosix(rawSubdir || 'agentchat-external');
  if (!norm) return '';
  if (norm.includes('\0') || norm.includes(':')) {
    throw new Error('LoRA 子目录名无效');
  }
  const segs = norm.split('/').filter(Boolean);
  for (const s of segs) {
    if (s === '.' || s === '..' || /[\x00-\x1f\x7f<>:"|?*]/.test(s)) {
      throw new Error('LoRA 子目录不允许包含上级跳转或非法字符');
    }
  }
  return segs.join('/');
}

function validateSafetensorsHeaderAndBounds(parsed, headerLen, totalFileSize) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('safetensors 文件头结构无效');
  }
  const dataBase = 8n + BigInt(headerLen);
  const fileTotal = BigInt(totalFileSize);
  let tensorCount = 0;
  for (const [key, val] of Object.entries(parsed)) {
    if (key === '__metadata__') continue;
    if (!val || typeof val !== 'object' || !Array.isArray(val.data_offsets) || val.data_offsets.length !== 2) {
      throw new Error(`safetensors 张量元数据无效：${key}`);
    }
    const [rawStart, rawEnd] = val.data_offsets;
    if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd) || rawStart < 0 || rawEnd < rawStart) {
      throw new Error(`safetensors 张量偏移非法：${key}`);
    }
    if (dataBase + BigInt(rawEnd) > fileTotal) {
      throw new Error(`safetensors 文件截断或张量偏移越界：${key}`);
    }
    tensorCount += 1;
  }
  if (tensorCount === 0) {
    throw new Error('safetensors 文件不包含任何有效张量权重');
  }
  return parsed;
}

/**
 * Validate a safetensors header from an in-memory Buffer.
 */
export function validateSafetensorsBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) {
    throw new Error('文件内容过小，不是有效的 .safetensors 文件');
  }
  const headerLen = buf.readBigUInt64LE(0);
  if (headerLen < 2n || headerLen > MAX_HEADER_BYTES || 8n + headerLen > BigInt(buf.length)) {
    throw new Error('无效的 safetensors 文件头长度');
  }
  const headerSlice = buf.subarray(8, 8 + Number(headerLen)).toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(headerSlice);
  } catch {
    throw new Error('safetensors 文件头不是合法 JSON');
  }
  return validateSafetensorsHeaderAndBounds(parsed, headerLen, buf.length);
}

/**
 * Validate a safetensors file on disk by reading only its header slice (never loading 1GB+ tensors into RAM).
 */
export function validateSafetensorsFile(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error('目标路径不是普通文件');
  if (st.size < 10) throw new Error('文件内容过小，不是有效的 .safetensors 文件');
  if (st.size > MAX_LOCAL_LORA_BYTES) throw new Error('LoRA 文件超过 2GB 体积限制');

  const fd = fs.openSync(filePath, 'r');
  try {
    const lenBuf = Buffer.alloc(8);
    const readLen = fs.readSync(fd, lenBuf, 0, 8, 0);
    if (readLen !== 8) throw new Error('无法读取 safetensors 文件头');
    const headerLen = lenBuf.readBigUInt64LE(0);
    if (headerLen < 2n || headerLen > MAX_HEADER_BYTES || 8n + headerLen > BigInt(st.size)) {
      throw new Error('无效的 safetensors 文件头长度');
    }
    const headerBuf = Buffer.alloc(Number(headerLen));
    let total = 0;
    while (total < headerBuf.length) {
      const n = fs.readSync(fd, headerBuf, total, headerBuf.length - total, 8 + total);
      if (n <= 0) break;
      total += n;
    }
    if (total !== headerBuf.length) throw new Error('读取 safetensors 文件头不完整');
    let parsed;
    try {
      parsed = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new Error('safetensors 文件头不是合法 JSON');
    }
    validateSafetensorsHeaderAndBounds(parsed, headerLen, st.size);
    return { size: st.size, header: parsed };
  } finally {
    fs.closeSync(fd);
  }
}

function metaFilePath(dataDir) {
  return dataDir ? path.join(dataDir, 'comfy-studio', 'lora-meta.json') : '';
}

const LORA_META_CACHE = new Map();
const MAX_LORA_META_CACHE_ENTRIES = 16;

function cloneLoraMetaMap(map) {
  const out = {};
  for (const [k, v] of Object.entries(map || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : v;
  }
  return out;
}

export function readLoraMetaMap(dataDir = '') {
  const file = metaFilePath(dataDir);
  if (!file) return {};
  let st;
  try {
    st = fs.statSync(file);
    if (!st.isFile()) return {};
  } catch {
    LORA_META_CACHE.delete(file);
    return {};
  }
  const hit = LORA_META_CACHE.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return cloneLoraMetaMap(hit.data);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    if (LORA_META_CACHE.size >= MAX_LORA_META_CACHE_ENTRIES) {
      const oldest = LORA_META_CACHE.keys().next().value;
      if (oldest !== undefined) LORA_META_CACHE.delete(oldest);
    }
    LORA_META_CACHE.set(file, { mtimeMs: st.mtimeMs, size: st.size, data });
    return cloneLoraMetaMap(data);
  } catch {
    return {};
  }
}

function writeLoraMetaMap(dataDir, map) {
  const file = metaFilePath(dataDir);
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try {
      const st = fs.statSync(file);
      LORA_META_CACHE.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: cloneLoraMetaMap(map) });
    } catch {
      LORA_META_CACHE.delete(file);
    }
  } catch (err) {
    LORA_META_CACHE.delete(file);
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

const STYLE_HINT_RE = /(?:^|[\s_\-/])(?:style|slider|detail|details|light|lighting|color|lineart|turbo|lcm|lightning|distill|causvid|lightx2v|upscale|fix|hand|quality|aesthetic|vace|control|lora)(?:$|[\s_\-/.0-9])/i;
const CHAR_DIR_RE = /(?:^|\/)(?:characters?|char|oc|persona|actors?|角色|角色卡)(?:\/|$)/i;

export function normalizeLoraCategory(raw = '') {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'character' || v === 'char' || v === '角色' || v === '角色卡') return 'character';
  if (v === 'scene' || v === 'env' || v === 'environment' || v === 'background' || v === 'bg' || v === '场景' || v === '环境' || v === '场景卡' || v === '场景环境卡') return 'scene';
  if (v === 'style' || v === 'general' || v === '画风' || v === '通用') return 'style';
  return '';
}

export function inferLoraCategory(name = '', meta = {}) {
  const explicit = normalizeLoraCategory(meta?.category);
  if (explicit) return explicit;
  const normName = normalizeRelPosix(name);
  if (CHAR_DIR_RE.test(normName)) return 'character';
  const aliasStr = String(meta?.aliases || '').trim();
  if (aliasStr && !STYLE_HINT_RE.test(normName)) return 'character';
  return 'style';
}

export function normalizeLoraActivationMode(raw = '', category = 'style') {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'always' || v === 'pinned' || v === 'lock') return 'always';
  if (v === 'on_mention' || v === 'mention' || v === 'auto') return 'on_mention';
  return (category === 'character' || category === 'scene') ? 'on_mention' : 'always';
}

function escapeRegExp(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeMatcherTerms(raw = '', { isAlias = false } = {}) {
  const splitter = isAlias ? /[,，、/|;\n]+/ : /[,，\n]+/;
  const out = [];
  for (const seg of String(raw || '').split(splitter)) {
    const t = seg.trim();
    if (!t) continue;
    // 含空格的英文别名保留为整条短语（匹配时整词组比较），不再拆成单个词
    if (isAlias && /[\s]/.test(t) && !/[^\x00-\x7f]/.test(t)) {
      out.push(t.replace(/\s+/g, ' '));
    } else if (isAlias && /[\s]/.test(t)) {
      for (const sub of t.split(/\s+/)) {
        const s = sub.trim();
        if (s) out.push(s);
      }
    } else {
      out.push(t);
    }
  }
  return out;
}

function textMatchesTerm(textLower = '', term = '', { isAlias = false } = {}) {
  const clean = String(term || '').trim();
  if (!clean || !textLower) return false;
  const tokLower = clean.toLowerCase();
  const hasNonAscii = /[^\x00-\x7f]/.test(tokLower);
  if (!hasNonAscii && tokLower.length <= 3) {
    if (tokLower.length < 2) return false;
    const re = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(tokLower)}(?:$|[^a-z0-9_])`, 'i');
    return re.test(textLower);
  }
  if (hasNonAscii && tokLower.length < 2 && !isAlias) return false;
  return textLower.includes(tokLower);
}

/** "心(单卡)" -> "心", "花火(HSR)" -> "花火": a bracketed note is dropped; if nothing but the note remains, the term is dropped. */
function stripAliasNotes(term = '') {
  const t = String(term || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  return t;
}

function isSingleCjkAlias(term = '') {
  const t = stripAliasNotes(term);
  return t.length === 1 && /[^\x00-\x7f]/.test(t);
}

/**
 * Determine whether any supplied prompt text specifies this LoRA's character name/alias or trigger token.
 * Trigger words and multi-character aliases match directly. A bare single-character Chinese alias
 * ("心", "椿") is the weakest signal and is ignored here; use `selectMentionedCharacters` when several
 * cards are evaluated together so a longer alias elsewhere wins over it.
 */
export function doesPromptMatchLora(entry = {}, ...promptTexts) {
  const combined = promptTexts
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  if (!combined) return false;

  for (const trig of tokenizeMatcherTerms(entry?.triggerWords, { isAlias: false })) {
    if (textMatchesTerm(combined, trig, { isAlias: false })) return true;
  }
  // 2026-12-22：含空格的英文别名按整个词组匹配。此前 tokenizeMatcherTerms 会把 "white stockings" 拆成
  // "white" / "stockings"，导致 "white blouse" 也能命中白丝 LoRA。
  for (const seg of String(entry?.aliases || '').split(/[,，、/|;；\n]+/)) {
    const phrase = seg.trim();
    if (phrase && /\s/.test(phrase) && !/[^\x00-\x7f]/.test(phrase)) {
      if (combined.includes(phrase.toLowerCase())) return true;
    }
  }
  for (const raw of tokenizeMatcherTerms(entry?.aliases, { isAlias: true })) {
    const alias = stripAliasNotes(raw);
    if (alias && !isSingleCjkAlias(alias) && textMatchesTerm(combined, alias, { isAlias: true })) return true;
  }
  return false;
}

export function explainLoraMatchReason(entry = {}, promptTexts = []) {
  if (entry?.activationMode === 'always') return '常驻(always)';
  const combined = (Array.isArray(promptTexts) ? promptTexts : [promptTexts])
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
  if (!combined) return '点名命中';
  for (const trig of tokenizeMatcherTerms(entry?.triggerWords, { isAlias: false })) {
    if (textMatchesTerm(combined, trig, { isAlias: false })) return `命中触发词「${trig}」`;
  }
  for (const seg of String(entry?.aliases || '').split(/[,，、/|;；\n]+/)) {
    const phrase = seg.trim();
    if (phrase && /\s/.test(phrase) && !/[^\x00-\x7f]/.test(phrase) && combined.includes(phrase.toLowerCase())) {
      return `命中英文别名「${phrase}」`;
    }
  }
  for (const raw of tokenizeMatcherTerms(entry?.aliases, { isAlias: true })) {
    const alias = stripAliasNotes(raw);
    if (alias && textMatchesTerm(combined, alias, { isAlias: true })) return `命中别名「${alias}」`;
  }
  return '外观词兜底命中';
}

/**
 * Pick which of several character cards a prompt names. Trigger words and multi-character aliases
 * decide first. Only when NO card is matched that way do bare single-character aliases count,
 * and then only for cards that are dedicated to ONE character (a roster pack listing dozens of
 * names must not be fired by one shared character). So "椿花" names 椿花's own card without also
 * firing a pack that merely lists "椿", while "心穿礼服" still finds 心's own card.
 */
// 常见含「心」的日常中文双字词：防止「背心/小心/核心/重心/放心/开心」等普通词误触发单字角色别名「心」。
const COMMON_XIN_COMPOUNDS_RE = /(?:背心|小心|开心|放心|担心|核心|中心|安心|爱心|耐心|专心|细心|贴心|诚心|真心|狠心|伤心|关心|留心|顺心|省心|随心|舒心|甜心|动心|分心|用心|居心|良心|内心|重心|心理|心态|心情|心意|心里|心中|心跳|心动|心脏|掌心|手心|脚心|眉心|点心|空心|实心|偏心|操心|费心|粗心|灰心|寒心|黑心|红心|同心|齐心|全心|一心|花心|变心|走心|上心|交心|谈心|知心|暖心|揪心|痛心|恶心|善心|野心|雄心|决心|信心|恒心|童心|私心|热心|好心|虚心|忠心|苦心|痴心|多心|疑心|戒心|死心|甘心|忍心|违心|初心|本心)/g;

/**
 * Extract a clean Latin character stem from a LoRA filename by stripping folder paths,
 * `.safetensors`, and trailing version/epoch/base-model noise (e.g. `agentchat-external/xiaoxingchen-_4.safetensors` -> `xiaoxingchen`).
 */
const GENERIC_LORA_STEMS = new Set([
  'style', 'detail', 'anime', 'character', 'lora', 'model', 'girl', 'boy',
  'test', 'pack', 'master', 'quality', 'face', 'hand', 'eye', 'hair',
  'cloth', 'dress', 'nsfw', 'sfw', 'enhancer', 'tweaker', 'slider',
]);

export function extractCleanLoraStem(loraName = '') {
  const base = path.posix.basename(normalizeRelPosix(loraName)).replace(/\.safetensors$/i, '');
  let stem = base.replace(/[-_.]+$/g, '');
  let prev = '';
  while (stem !== prev) {
    prev = stem;
    stem = stem
      .replace(/(?:[-_.]+(?:v\d+(?:\.\d+)?(?:e\d+)?|e\d+|ep\d+|epoch\d+|step\d+|anima|sdxl|xl|il|illustrious|pony|flux|wan|lora|v\d+e\d+|\d{1,3})|v\d+e\d+)$/i, '')
      .replace(/[-_.]+$/g, '');
  }
  const clean = stem.toLowerCase();
  if (clean.length < 4 || !/[a-z]{3}/i.test(clean) || GENERIC_LORA_STEMS.has(clean)) return '';
  return clean;
}

/** Normalize Chinese pinyin nasal endings (`ing->in`, `eng->en`, `ang->an`, `ong->on`) for Latin terms >= 6 chars. */
export function normalizePinyinFuzzy(term = '') {
  const s = String(term || '').trim().toLowerCase();
  if (!s || s.length < 6 || /[^a-z0-9_-]/.test(s)) return s;
  return s.replace(/([aeio])ng/g, '$1n');
}

export function selectMentionedCharacters(entries = [], ...promptTexts) {
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  const strong = list.filter((e) => doesPromptMatchLora(e, ...promptTexts));
  if (strong.length === 1) return strong;
  if (strong.length > 1) {
    // A franchise in a dedicated trigger ("name (series)") does not independently name a roster.
    const isPack = e => {
      const aliases = tokenizeMatcherTerms(e.aliases, { isAlias: true });
      return aliases.length >= ROSTER_MIN_TERMS || aliases.some(isRosterLabel);
    };
    const dedicated = strong.filter(e => !isPack(e)).flatMap(e => tokenizeMatcherTerms(e.triggerWords))
      .filter(t => /[（(][^()（）]+[）)]/.test(t));
    if (!dedicated.length) return strong;
    let remaining = promptTexts.join('\n');
    for (const t of dedicated) remaining = remaining.replace(new RegExp(escapeRegExp(t), 'gi'), ' ');
    return strong.filter(e => !isPack(e) || doesPromptMatchLora(e, remaining));
  }
  const combined = promptTexts.map((t) => String(t || '').trim()).filter(Boolean).join('\n').toLowerCase();
  if (!combined) return [];

  // Tier 1.5: filename-stem fallback when triggerWords / multi-char aliases did not match
  const stemCandidates = list
    .map((e) => ({ e, stem: extractCleanLoraStem(e?.name || '') }))
    .filter((x) => x.stem);
  const stemExact = stemCandidates
    .filter((x) => textMatchesTerm(combined, x.stem, { isAlias: false }))
    .map((x) => x.e);
  if (stemExact.length) return stemExact;

  const promptWords = (combined.match(/[a-z][a-z0-9_-]{5,}/g) || []).map((w) => normalizePinyinFuzzy(w));
  if (promptWords.length) {
    const fuzzyMatches = stemCandidates
      .filter((x) => x.stem.length >= 6 && promptWords.includes(normalizePinyinFuzzy(x.stem)))
      .map((x) => x.e);
    if (fuzzyMatches.length === 1) return fuzzyMatches;
  }

  // Tier 2: bare single-char CJK aliases (weakest signal, compound-filtered for 心)
  const scrubbedForSingle = combined.replace(COMMON_XIN_COMPOUNDS_RE, ' ');
  return list.filter((e) => {
    const terms = tokenizeMatcherTerms(e?.aliases, { isAlias: true }).map((a) => stripAliasNotes(a)).filter(Boolean);
    const singles = terms.filter((a) => isSingleCjkAlias(a));
    if (!singles.length) return false;
    // Roster packs (many names on one card, or an explicit "全角色" label) must not be fired by one shared character.
    if (terms.some((a) => isRosterLabel(a)) || terms.length >= ROSTER_MIN_TERMS) return false;
    return singles.some((a) => textMatchesTerm(a === '心' ? scrubbedForSingle : combined, a, { isAlias: true }));
  });
}

/** Packs list many names; a dedicated card has only a few aliases for its one character. */
const ROSTER_MIN_TERMS = 6;

/** Pack-level labels such as "鸣潮全角色" name no single character. */
function isRosterLabel(term = '') {
  return /全角色|全员|合集|所有角色|大礼包|pack|all\b/i.test(String(term || ''));
}

export function updateLoraMeta({
  dataDir = '',
  loraName = '',
  triggerWords = undefined,
  aliases = undefined,
  category = undefined,
  recommendedStrength = undefined,
  family = undefined,
  notes = undefined,
  fixedPrompt = undefined,
  fixedNegative = undefined,
  appearance = undefined,
  source = '',
  suppressAliases = undefined,
  isNew = undefined,
  importedAt = undefined,
} = {}) {
  const key = normalizeRelPosix(loraName);
  if (!key) throw new Error('缺少 LoRA 名称');
  const map = readLoraMetaMap(dataDir);
  const prev = map[key] || {};
  if (fixedPrompt !== undefined && (typeof fixedPrompt !== 'string' || fixedPrompt.length > 4000)) {
    throw new Error('固定提示词最多可保存 4000 个字符，请精简后重试');
  }
  if (fixedNegative !== undefined && (typeof fixedNegative !== 'string' || fixedNegative.length > 4000)) {
    throw new Error('固定负向词最多可保存 4000 个字符，请精简后重试');
  }
  const nextStrength = Number(recommendedStrength ?? prev.recommendedStrength ?? 0.7);
  const explicitCat = category !== undefined ? normalizeLoraCategory(category) : normalizeLoraCategory(prev.category);
  const nextImportedAt = Number.isFinite(Number(importedAt)) && Number(importedAt) > 0
    ? Number(importedAt)
    : Number(prev.importedAt || 0);
  const nextIsNew = isNew !== undefined ? Boolean(isNew) : false;
  const entry = {
    ...prev,
    name: key,
    triggerWords: String(triggerWords ?? prev.triggerWords ?? '').trim().slice(0, 800),
    aliases: String(aliases ?? prev.aliases ?? '').trim().slice(0, 1600),
    ...(explicitCat ? { category: explicitCat } : {}),
    recommendedStrength: Number.isFinite(nextStrength)
      ? Math.max(-2, Math.min(2, Number(nextStrength.toFixed(2))))
      : (prev.recommendedStrength ?? 0.7),
    family: String(family ?? prev.family ?? '').trim().slice(0, 60),
    notes: String(notes ?? prev.notes ?? '').trim().slice(0, 4000),
    fixedPrompt: String(fixedPrompt ?? prev.fixedPrompt ?? '').trim(),
    fixedNegative: String(fixedNegative ?? prev.fixedNegative ?? '').trim(),
    appearance: String(appearance ?? prev.appearance ?? '').trim().slice(0, 1200),
    // 反向别名：提示词命中这些词时跳过该 LoRA（如白丝 LoRA 遇到「薄白丝」）
    suppressAliases: String(suppressAliases ?? prev.suppressAliases ?? '').trim().slice(0, 800),
    source: String(source || prev.source || 'local'),
    isNew: nextIsNew,
    ...(nextImportedAt ? { importedAt: nextImportedAt } : {}),
    updatedAt: Date.now(),
  };
  map[key] = entry;
  writeLoraMetaMap(dataDir, map);
  return entry;
}

/**
 * DELETE-LORA（2026-12-19）：删除创作台 LoRA 库里的一个 LoRA。
 * 安全设计：
 *  · 只能删 `agentchat-external/` 子目录下的文件 —— 那是创作台自己导入/训练出来的，
 *    用户手动放进 ComfyUI 的模型目录（base-catalog 里的官方模型）碰不到。
 *  · 文件不直接销毁，先挪进 `<dataDir>/comfy-studio/lora-trash/<时间戳>/`，误删可以手动找回；
 *    元数据一并备份到那里。回收目录必须放在 ComfyUI 的 models/loras 之外 ——
 *    ComfyUI 会递归扫描 models/loras，放在里面的话删掉的 LoRA 换个路径又会出现在列表里。
 *  · 传 `mountedNames`（当前挂在工作流上的 LoRA 名）时拒绝删除，要先卸载。
 */
export function deleteLora({ dataDir = '', comfyDir = '', extraModelsDir = '', loraName = '', mountedNames = [] } = {}) {
  const key = normalizeRelPosix(loraName);
  if (!key) throw new Error('缺少 LoRA 名称');
  const norm = key.replace(/\\/g, '/');
  if (norm.split('/').includes('..') || path.isAbsolute(norm)) throw new Error('LoRA 路径不合法');
  const segs = norm.split('/');
  if (segs.length < 2 || segs[0] !== 'agentchat-external') {
    throw new Error('只能删除创作台导入或训练出来的 LoRA（agentchat-external 目录），不能删除 ComfyUI 自带模型');
  }
  if ((mountedNames || []).some((n) => normalizeRelPosix(n) === key)) {
    throw new Error('这个 LoRA 还挂在工作流上，请先卸载再删除');
  }
  const sharedRoots = (comfyDir || extraModelsDir) ? resolveModelSearchRoots({ comfyDir, comfyModelsDir: extraModelsDir }) : null;
  const abs = resolveLoraFilePath(comfyDir, key, { extraModelsDir, searchRoots: sharedRoots });
  if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('找不到这个 LoRA 文件');
  if (!dataDir) throw new Error('缺少数据目录，无法安全删除');
  const map = readLoraMetaMap(dataDir);
  const meta = map[key] || null;
  // 挪进回收目录（不覆盖旧的）。回收目录在 ComfyUI 扫描范围之外。
  const trashRoot = path.join(dataDir, 'comfy-studio', 'lora-trash');
  const trashDir = path.join(trashRoot, `${Date.now()}_${path.basename(abs).replace(/[^\w.-]+/g, '_').slice(0, 80)}`);
  fs.mkdirSync(trashDir, { recursive: true });
  const trashFile = path.join(trashDir, path.basename(abs));
  try {
    fs.renameSync(abs, trashFile);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      fs.copyFileSync(abs, trashFile);
      fs.unlinkSync(abs);
    } else {
      throw err;
    }
  }
  if (meta) fs.writeFileSync(path.join(trashDir, 'meta.json'), JSON.stringify(meta, null, 2));
  delete map[key];
  writeLoraMetaMap(dataDir, map);
  return { name: key, trashDir, hadMeta: Boolean(meta) };
}


/**
 * List & filter available LoRAs merged with local metadata and bounded safetensors triggers.
 */
export function listLoras({
  inventory = null,
  dataDir = '',
  comfyDir = '',
  extraModelsDir = '',
  query = '',
  family = '',
  category = '',
  limit = 200,
} = {}) {
  const metaMap = readLoraMetaMap(dataDir);
  const sharedRoots = (comfyDir || extraModelsDir) ? resolveModelSearchRoots({ comfyDir, comfyModelsDir: extraModelsDir }) : null;
  const names = Array.isArray(inventory?.loras) ? inventory.loras : [];
  const q = String(query || '').trim().toLowerCase();
  const fam = String(family || '').trim().toLowerCase();
  const catFilter = normalizeLoraCategory(category);
  const maxItems = limit === Infinity ? names.length : Math.max(1, Math.min(500, Number(limit) || 200));

  const items = [];
  for (const rawName of names) {
    const name = normalizeRelPosix(rawName);
    if (!name) continue;
    const meta = metaMap[name] || {};
    const absPath = (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '';
    const inferredFamily = resolveLoraFamily({ filePath: absPath, metaFamily: meta.family, name });
    if (fam && fam !== 'all' && inferredFamily.toLowerCase() !== fam) continue;
    const inferredCategory = inferLoraCategory(name, meta);
    if (catFilter && inferredCategory !== catFilter) continue;
    const detectedTriggerWords = absPath ? extractSafetensorsTriggers(absPath) : '';
    const effectiveTriggerWords = String(meta.triggerWords || detectedTriggerWords || '').trim();
    const aliases = String(meta.aliases || '').trim();
    if (q) {
      const hay = `${name} ${effectiveTriggerWords} ${detectedTriggerWords} ${aliases} ${meta.notes || ''} ${inferredFamily} ${inferredCategory}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const detail = inventory?.fileDetails?.[`loras:${name}`] || null;
    items.push({
      name,
      basename: path.posix.basename(name),
      subdir: path.posix.dirname(name) === '.' ? '' : path.posix.dirname(name),
      sizeMB: detail?.sizeMB ?? null,
      family: inferredFamily,
      category: inferredCategory,
      triggerWords: effectiveTriggerWords,
      detectedTriggerWords,
      aliases,
      suppressAliases: meta.suppressAliases || '',
      recommendedStrength: meta.recommendedStrength ?? 0.7,
      fixedPrompt: meta.fixedPrompt || '',
      fixedNegative: meta.fixedNegative || '',
      appearance: meta.appearance || '',
      notes: meta.notes || '',
      source: meta.source || (name.startsWith('agentchat-external/') ? 'external' : 'local'),
      isNew: Boolean(meta.isNew),
      importedAt: Number(meta.importedAt || 0),
      updatedAt: Number(meta.updatedAt || 0),
    });
  }

  // Prefer recently imported external LoRAs first when no query, then alphabetical.
  items.sort((a, b) => {
    const impDiff = (b.importedAt || 0) - (a.importedAt || 0);
    if (impDiff !== 0) return impDiff;
    return a.name.localeCompare(b.name);
  });

  return {
    total: items.length,
    items: items.slice(0, maxItems),
  };
}

/**
 * Resolve which workflow LoRAs should actually be loaded for a run/compile:
 * - Style / general LoRAs (`category !== 'character'`) are always loaded when enabled.
 * - Character LoRAs (`category === 'character'`) default to `activationMode === 'on_mention'`
 *   and are ONLY loaded when one of `promptTexts` specifies their alias or trigger token
 *   (unless `activationMode === 'always'`).
 */
/**
 * 计算「被点名」的 on_mention 角色卡集合（2026-12-22 第五轮评审 P1 抽成共用函数）：
 *   1. 用户本次输入（promptHint + 比默认提示词多出来的段）点名优先；没点名则退回全文匹配；
 *   2. 别名点名优先于裸触发词（默认提示词里残留的触发词不再把别的角色拉进来）。
 * 选择器的「预判」和「最终匹配」都用它，保证前后一致。
 */
function resolveMentionedCharacterSet(onMention = [], promptTexts = [], userAddedText = '') {
  if (!onMention.length) return new Set();
  // 1. 优先看用户输入中的强匹配（触发词或多字别名），避免单字别名压过明确角色触发词。
  const userStrong = onMention.filter((e) => doesPromptMatchLora(e, String(promptTexts?.[1] || ''), userAddedText));
  let picked = userStrong.length
    ? selectMentionedCharacters(onMention, String(promptTexts?.[1] || ''), userAddedText)
    : [];
  // 2. 用户输入无强匹配时，再看全文的强匹配（例如 positive 里已明确写了 gratiasp）。
  if (!picked.length) {
    const allStrong = onMention.filter((e) => doesPromptMatchLora(e, ...promptTexts));
    if (allStrong.length) picked = selectMentionedCharacters(onMention, ...promptTexts);
  }
  // 3. 只有全文没有任何强匹配时，才允许退回单字中文别名（如「心穿礼服」）。
  if (!picked.length) {
    const userSingle = selectMentionedCharacters(onMention, String(promptTexts?.[1] || ''), userAddedText);
    picked = userSingle.length ? userSingle : selectMentionedCharacters(onMention, ...promptTexts);
  }
  const mentioned = new Set(picked);
  if (mentioned.size > 1) {
    const combined = promptTexts.map((t) => String(t || '').trim()).filter(Boolean).join('\n').toLowerCase();
    const byAlias = (e) => tokenizeMatcherTerms(e.aliases || '', { isAlias: true })
      .map((a) => stripAliasNotes(a)).filter(Boolean)
      .some((a) => textMatchesTerm(combined, a, { isAlias: true }));
    const byTrigger = (e) => tokenizeMatcherTerms(e.triggerWords || '', { isAlias: false })
      .some((t) => textMatchesTerm(combined, t, { isAlias: false }));
    const aliasHits = [...mentioned].filter(byAlias);
    if (aliasHits.length) {
      const keep = new Set(aliasHits);
      for (const e of [...mentioned]) if (!keep.has(e) && byTrigger(e)) mentioned.delete(e);
    }
  }
  return mentioned;
}

function computeUserAddedText(positiveText, basePositive, promptTexts) {
  if (typeof basePositive !== 'string' || !basePositive.trim()) return String(promptTexts?.[2] || promptTexts?.[1] || '');
  const baseSegs = new Set(basePositive.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return String(positiveText || '').split(',').map((s) => s.trim()).filter((s) => s && !baseSegs.has(s.toLowerCase())).join(', ');
}

// 固定词只在出图时加入，不写回工作流，也不参与识别角色。保留带权重短语中的逗号。
function promptParts(value) {
  const text = String(value || '');
  const result = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth = Math.max(0, depth - 1);
    else if (!depth && ',，\n'.includes(text[i])) {
      result.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

// 构图/景别/质量前缀词：始终保留在最前排，不被角色外貌/微调词挤到后面导致切脚或全身变半身。
const LEADING_FRAMING_TAG_RE = /^(?:masterpiece|best quality|newest|very aesthetic|amazing quality|highres|absurdres|score_\d+(?:_up)?|full body|wide shot|long shot|medium shot|cowboy shot|upper body|lower body|portrait|close-?up|dutch angle|from above|from below|from side|from behind|back view|side view|front view|three-?quarter view|entire body in frame|head to toe|feet visible|solo|1girl|1boy|one girl|one boy)$/i;

function stripTagWeightWrapper(tag) {
  let s = String(tag || '').trim();
  while ((s.startsWith('(') && s.endsWith(')')) || (s.startsWith('[') && s.endsWith(']'))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/:\s*[-+]?\d*(?:\.\d+)?\s*$/, '').trim();
  return s;
}

function normalizeTagKey(tag) {
  return stripTagWeightWrapper(tag).toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
}

function isLeadingAnchorTag(tag, triggerSet) {
  const bare = normalizeTagKey(tag);
  if (!bare) return false;
  return LEADING_FRAMING_TAG_RE.test(bare) || triggerSet.has(bare);
}

function buildTriggerKeySet(matchedCharacters = []) {
  const set = new Set();
  for (const card of Array.isArray(matchedCharacters) ? matchedCharacters : []) {
    for (const tok of tokenizeMatcherTerms(String(card?.triggerWords || ''), { isAlias: false })) {
      const k = normalizeTagKey(tok);
      if (k) set.add(k);
    }
  }
  return set;
}

// 意图优先冲突消解（2026-12-30 治本）：
// 当本轮正向提示词明确表达「解衣/敞领/露胸/裸露」或「换装」意图时，
// 角色卡的固定词(fixedPrompt)、固定负向(fixedNegative)与原皮服装(appearance)中与本次意图冲突的服装/遮挡项自动让路，
// 仅保留体貌特征（发色/瞳色/兽耳/身材比例），日常画原皮时则照常完整注入。
const REVEAL_INTENT_RE = /\b(unbuttoned|open\s+(?:shirt|collar|clothes|blouse|dress|robe|jacket|coat|front)|cleavage|exposed\s+(?:chest|breasts?)|breasts?\s+out|shirt\s+lift|skirt\s+lift|clothes\s+pull|shirt\s+pull|pulling\s+down|undressing|topless|nude|nudity|naked|bottomless|nsfw|lewd|nipples?|areolae?|see-through|sheer|translucent|lingerie|underwear|bra|panties|bikini|swimsuit|school\s+swimsuit|micro\s+bikini|bath\s+towel|bare\s+chest|bare\s+back|sideboob|underboob|boob\s+window|chest\s+cutout|cleavage\s+cutout|sweaty\s+chest|no\s+bra|no\s+panties)\b|(?:解衣|解开|敞领|敞开|露胸|乳沟|全裸|半裸|裸体|死库水|泳装|泳衣|比基尼|内衣|浴巾|透视)/i;
const OUTFIT_CHANGE_TERM_RE = /\b(bikini|swimsuit|one-piece\s+swimsuit|school\s+swimsuit|maid|kimono|yukata|school\s+uniform|sailor\s+uniform|serafuku|pajamas|nightgown|hoodie|sweater|t-shirt|sundress|evening\s+dress|wedding\s+dress|bunny\s+girl|playboy\s+bunny|cheongsam|china\s+dress|qipao|lingerie|gym\s+uniform|tracksuit|sportswear|apron|naked|nude|nudity|bath\s+towel|towel|casual\s+clothes|streetwear|cosplay|santa\s+costume|nurse|office\s+lady|suit)\b|(?:死库水|泳装|泳衣|比基尼|女仆装|和服|旗袍|礼服|睡衣|校服|水手服|内衣|浴巾|换装|兔女郎)/gi;
const CHEST_COVER_TAG_RE = /\b(fully\s+covered|covered\s+chest|chest\s+fabric|opaque|leotard|bodysuit|necktie|tie|bowtie|collar|shirt|blouse|bra|vest|modest|buttoned)\b/i;
const FULL_OUTFIT_TAG_RE = /\b(leotard|bodysuit|fully\s+covered|covered\s+chest|chest\s+fabric|opaque|necktie|tie|bowtie|collar|waist\s+cape|cape|cloak|jacket|coat|shirt|blouse|dress|skirt|uniform|apron|armor|armored|gauntlets|epaulettes|gloves|thighhighs|stockings|pantyhose|tights|socks|shoes|boots|heels|panties|bra|swimsuit|bikini|fabric|clothes|outfit|vest|hoodie|sweater|shorts|pants|trousers|hat|tiara|choker)\b/i;
const HAIR_ACCESSORY_RE = /\bhair\s*(?:ribbon|bow|tie|clip|pin|ornament|band)\b/i;
const ANTI_REVEAL_NEG_RE = /\b(exposed\s+(?:chest|breasts?)|cleavage(?:\s+cutout)?|chest\s+cutout|boob\s+window|nipples?|areolae?|see-through|sheer|translucent|nude|nudity|naked|topless|nsfw|underwear|lingerie|bra|panties|underboob|sideboob|bare\s+(?:chest|shoulders)|open\s+collar|unbuttoned|swimsuit|bikini|sleeveless)\b/i;

function detectPromptOutfitIntent(positive = '', matchedCharacters = []) {
  const normPos = String(positive || '').replace(/_/g, ' ');
  const canonBlob = (Array.isArray(matchedCharacters) ? matchedCharacters : [])
    .map((c) => `${c?.appearance || ''} ${c?.fixedPrompt || ''}`)
    .join(' ')
    .replace(/_/g, ' ')
    .toLowerCase();
  let wantsOutfitChange = false;
  const matches = normPos.match(OUTFIT_CHANGE_TERM_RE) || [];
  for (const rawTerm of matches) {
    const t = rawTerm.trim().toLowerCase();
    // 只有不是角色卡自身原本固有服装词时，才视作「换装」意图（避免女仆角色画原皮时自清服装）
    if (t && !canonBlob.includes(t)) {
      wantsOutfitChange = true;
      break;
    }
  }
  return {
    wantsReveal: REVEAL_INTENT_RE.test(normPos),
    wantsOutfitChange,
  };
}

function shouldSkipTagForIntent(tag, intent, positiveKeys) {
  const k = normalizeTagKey(tag);
  if (!k) return true;
  if (positiveKeys?.has(k)) return true;
  const cleanTag = stripTagWeightWrapper(tag).replace(/_/g, ' ');
  if (intent.wantsOutfitChange && !HAIR_ACCESSORY_RE.test(cleanTag) && FULL_OUTFIT_TAG_RE.test(cleanTag)) {
    return true;
  }
  if (intent.wantsReveal && CHEST_COVER_TAG_RE.test(cleanTag)) {
    return true;
  }
  return false;
}

const SKIP_FIXED_PROMPT_RE = /(?:不(?:要|用)?(?:带|加|用|拼|套|启用)|跳过|去掉|忽略|关掉|不用|别(?:带|加|用|拼|套))[^，。！？\n]{0,8}(?:固定(?:正向|负向|微调)?(?:提示词|词|prompt)|pinned\s*prompt)|\bskip[_\s-]?fixed[_\s-]?prompt\b/i;

export function shouldSkipFixedCharacterPrompts(text = '') {
  return SKIP_FIXED_PROMPT_RE.test(String(text || ''));
}

export function applyFixedCharacterPrompts(positive, matchedCharacters = []) {
  if (!matchedCharacters.some((card) => card.fixedPrompt)) return positive;
  const parts = promptParts(positive);
  const seen = new Set(parts.map(normalizeTagKey));
  const intent = detectPromptOutfitIntent(positive, matchedCharacters);
  const additions = [];
  for (const card of matchedCharacters) {
    for (const tag of promptParts(card.fixedPrompt)) {
      const key = normalizeTagKey(tag);
      if (!key || seen.has(key)) continue;
      if (shouldSkipTagForIntent(tag, intent, seen)) continue;
      additions.push(tag);
      seen.add(key);
    }
  }
  if (!additions.length) return positive;
  const triggerSet = buildTriggerKeySet(matchedCharacters);
  let splitIdx = 0;
  while (splitIdx < parts.length && isLeadingAnchorTag(parts[splitIdx], triggerSet)) {
    splitIdx += 1;
  }
  if (splitIdx > 0) {
    return [...parts.slice(0, splitIdx), ...additions, ...parts.slice(splitIdx)].join(', ');
  }
  return [...additions, positive].filter(Boolean).join(', ');
}

export function applyFixedCharacterNegative(negative, matchedCharacters = [], positive = '') {
  if (!matchedCharacters.some((card) => card.fixedNegative)) return negative;
  const base = String(negative || '').trim();
  const seen = new Set(promptParts(base).map(normalizeTagKey));
  const posNormParts = promptParts(positive).map(normalizeTagKey).filter(Boolean);
  const posKeys = new Set(posNormParts);
  const posSpace = ` ${posNormParts.join(' , ')} `;
  const intent = detectPromptOutfitIntent(positive, matchedCharacters);
  const additions = [];
  for (const card of matchedCharacters) {
    for (const tag of promptParts(card.fixedNegative)) {
      const key = normalizeTagKey(tag);
      if (!key || seen.has(key)) continue;
      // 正向词已经明确要的标签（含子词组如 school swimsuit vs swimsuit），绝不能被固定负向词反手压掉
      if (posKeys.has(key) || posNormParts.some((pk) => pk === key || pk.includes(` ${key}`) || pk.includes(`${key} `))) continue;
      const cleanTag = stripTagWeightWrapper(tag).replace(/_/g, ' ');
      if ((intent.wantsReveal || intent.wantsOutfitChange) && ANTI_REVEAL_NEG_RE.test(cleanTag)) continue;
      if (key.length >= 4 && posSpace.includes(` ${key} `)) continue;
      additions.push(tag);
      seen.add(key);
    }
  }
  if (!additions.length) return negative;
  return [base, ...additions].filter(Boolean).join(', ');
}

/**
 * 黄金顺序注入角色触发词、用户微调固定词与缺失外观词：
 *   [前排景别/构图词] → [角色触发词(已有+补齐)] → [用户微调固定词 fixedPrompt] → [缺失外观词 appearance] → [正文]
 * 避免 `blue necktie, white waist cape` 被顶到 `full body` / 触发词前面抢占构图权重。
 * 若本轮正向提示词明确要求解衣/敞领/换装，则自动跳过冲突的服装/遮挡类固定词与原皮服装词，只保留体貌特征。
 */
export function composeCharacterPromptInjection(positive = '', {
  missingTriggers = [],
  missingAppearance = [],
  matchedCharacters = [],
  skipFixed = false,
} = {}) {
  const parts = promptParts(positive);
  const intent = detectPromptOutfitIntent(positive, matchedCharacters);
  const triggerSet = buildTriggerKeySet(matchedCharacters);
  for (const t of Array.isArray(missingTriggers) ? missingTriggers : []) {
    const k = normalizeTagKey(t);
    if (k) triggerSet.add(k);
  }
  let splitIdx = 0;
  while (splitIdx < parts.length && isLeadingAnchorTag(parts[splitIdx], triggerSet)) {
    splitIdx += 1;
  }
  const seen = new Set(parts.map(normalizeTagKey));
  const leadFraming = [];
  const leadTriggers = [];
  for (const p of parts.slice(0, splitIdx)) {
    const bare = normalizeTagKey(p);
    if (triggerSet.has(bare)) leadTriggers.push(p);
    else leadFraming.push(p);
  }
  const addTriggers = [];
  for (const t of Array.isArray(missingTriggers) ? missingTriggers : []) {
    const clean = String(t || '').trim();
    const k = normalizeTagKey(clean);
    if (!k || seen.has(k)) continue;
    addTriggers.push(clean);
    seen.add(k);
  }
  const addFixed = [];
  if (!skipFixed) {
    for (const card of Array.isArray(matchedCharacters) ? matchedCharacters : []) {
      for (const tag of promptParts(card?.fixedPrompt || '')) {
        const k = normalizeTagKey(tag);
        if (!k || seen.has(k)) continue;
        if (shouldSkipTagForIntent(tag, intent, seen)) continue;
        addFixed.push(tag);
        seen.add(k);
      }
    }
  }
  const addAppearance = [];
  for (const a of Array.isArray(missingAppearance) ? missingAppearance : []) {
    const clean = String(a || '').trim();
    const k = normalizeTagKey(clean);
    if (!k || seen.has(k)) continue;
    if (shouldSkipTagForIntent(clean, intent, seen)) continue;
    addAppearance.push(clean);
    seen.add(k);
  }
  if (!addTriggers.length && !addFixed.length && !addAppearance.length) {
    return String(positive || '');
  }
  // 远景/大场景/全景构图：绝不能把胸腰胯等近景固定词插在场景与大道具（如三角钢琴、镜面湖）前面抢占构图权重
  const isWideScene = /\b(very wide shot|panoramic|scenery|vast landscape|wide angle|far shot|distant view|establishing shot)\b/i.test(String(positive || ''));
  if (isWideScene) {
    return [
      ...leadFraming,
      ...leadTriggers,
      ...addTriggers,
      ...parts.slice(splitIdx),
      ...addFixed,
      ...addAppearance,
    ].filter(Boolean).join(', ');
  }
  return [
    ...leadFraming,
    ...leadTriggers,
    ...addTriggers,
    ...addFixed,
    ...addAppearance,
    ...parts.slice(splitIdx),
  ].filter(Boolean).join(', ');
}

export function selectWorkflowLorasForExecution({
  workflow = null,
  dataDir = '',
  comfyDir = '',
  extraModelsDir = '',
  promptTexts = [],
  basePositive = null,
} = {}) {
  const metaMap = readLoraMetaMap(dataDir);
  const sharedRoots = (comfyDir || extraModelsDir) ? resolveModelSearchRoots({ comfyDir, comfyModelsDir: extraModelsDir }) : null;
  const executionLoras = [];
  const styleLoras = [];
  const matchedCharacters = [];
  const matchedScenes = [];
  const skippedCharacters = [];
  const promptSuppressed = [];
  const missingCharacterTriggers = [];
  const missingCharacterAppearance = [];
  const positiveText = String(promptTexts?.[0] || '').trim();
  const positiveLower = positiveText.toLowerCase();
  const characterEntries = [];

  const userAddedText = computeUserAddedText(positiveText, basePositive, promptTexts);

  // ---- 预判：哪些 LoRA 本次会真正生效（第五轮评审 P1）----
  // on_mention 角色卡如果本分镜/本次提示词没有点名它，它根本不会加载，不应参与兼容性报告，
  // 否则 raw 工作流同步过来的角色卡在未出场时会被误报为「已跳过」。
  const preEntries = [];
  for (const l of Array.isArray(workflow?.loras) ? workflow.loras : []) {
    if (!l || l.enabled === false) continue;
    const name = normalizeRelPosix(l.name);
    if (!name) continue;
    const meta = metaMap[name] || {};
    const absPath = (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '';
    const detected = absPath ? extractSafetensorsTriggers(absPath) : '';
    const explicitTrig = String(l.triggerWords || meta.triggerWords || '').trim();
    const triggerWords = explicitTrig || detected;
    const aliases = String(l.aliases || meta.aliases || '').trim();
    const category = inferLoraCategory(name, { ...meta, aliases, category: l.category || meta.category });
    const activationMode = normalizeLoraActivationMode(l.activationMode, category);
    preEntries.push({ l, name, meta, absPath, triggerWords, aliases, category, activationMode });
  }
  const onMentionPre = preEntries
    .filter((p) => p.category === 'character' && p.activationMode !== 'always')
    .map((p) => ({ name: p.name, aliases: p.aliases, triggerWords: p.triggerWords }));
  const preMentioned = resolveMentionedCharacterSet(onMentionPre, promptTexts, userAddedText);
  const activePre = [];
  for (const p of preEntries) {
    const isOnMentionChar = p.category === 'character' && p.activationMode !== 'always';
    if (isOnMentionChar && ![...preMentioned].some((e) => e.name === p.name)) {
      p.preInactive = true;            // 预判未出场：先不参与家族报告，但仍进入匹配流程（后续补充匹配可能激活它）
    }
    activePre.push(p);
  }

  // 2026-12-22 评审 P0-1：家族过滤统一走 filterLorasByWorkflowFamily（唯一的拦截入口），
  // 只对实际会生效的 LoRA 做；不兼容的 LoRA 在这里就被剔除，不进入后面的角色匹配，也不会贡献触发词。
  const { kept: keptActive, familyMismatch, workflowFamily } = filterLorasByWorkflowFamily({
    loras: activePre.filter((p) => !p.preInactive).map((p) => ({ ...p.l, name: p.name })),
    workflow, dataDir, comfyDir, extraModelsDir, searchRoots: sharedRoots, metaMap,
  });
  const keptNames = new Set(keptActive.map((k) => k.name));
  const familyByName = new Map(keptActive.map((k) => [k.name, k.family]));
  const wfLoras = activePre
    .filter((p) => p.preInactive || keptNames.has(p.name))
    .map((p) => ({ ...p.l, name: p.name, _family: familyByName.get(p.name), _preInactive: Boolean(p.preInactive) }));

  const preByName = new Map(preEntries.map((p) => [p.name, p]));
  for (const l of wfLoras) {
    const name = l.name;
    if (!name) continue;
    const family = l._family || 'general';
    const preEntry = preByName.get(name);
    const meta = preEntry?.meta || metaMap[name] || {};
    const triggerWords = preEntry ? preEntry.triggerWords : '';
    const aliases = preEntry ? preEntry.aliases : String(l.aliases || meta.aliases || '').trim();
    const category = preEntry ? preEntry.category : inferLoraCategory(name, { ...meta, aliases, category: l.category || meta.category });
    const activationMode = preEntry ? preEntry.activationMode : normalizeLoraActivationMode(l.activationMode, category);

    // 2026-12-22 反向别名（suppressAliases）：LoRA 可以常驻，但提示词明确提到「薄白丝」这类抑制词时自动跳过。
    // 典型用法：白丝质感 LoRA 默认开启，用户特意写「薄白丝 / 薄丝袜」时才关掉。
    const suppressAliases = String(l.suppressAliases || meta.suppressAliases || '').trim();
    if (suppressAliases && promptMatchesSuppressAlias(promptTexts, suppressAliases)) {
      promptSuppressed.push({ name, aliases, triggerWords, suppressAliases, category, activationMode });
      continue;
    }

    if (category === 'scene') {
      const sceneEntry = {
        ...l,
        name,
        family,
        category: 'scene',
        activationMode,
        aliases,
        triggerWords,
        suppressAliases,
        notes: String(meta.notes || '').trim(),
      };
      if (activationMode === 'always' || doesPromptMatchLora(sceneEntry, ...promptTexts)) {
        sceneEntry.matchedReason = explainLoraMatchReason(sceneEntry, promptTexts);
        matchedScenes.push(sceneEntry);
        executionLoras.push(sceneEntry);
        if (triggerWords) {
          for (const tok of tokenizeMatcherTerms(triggerWords, { isAlias: false })) {
            if (!positiveLower.includes(tok.toLowerCase()) && !missingCharacterTriggers.includes(tok)) {
              missingCharacterTriggers.push(tok);
            }
          }
        }
      }
      continue;
    }

    if (category !== 'character') {
      const styleEntry = { ...l, name, category: 'style', aliases, triggerWords, family };
      styleLoras.push(styleEntry);
      executionLoras.push(styleEntry);
      continue;
    }

    const effective = {
      ...l,
      name,
      family,
      preInactive: Boolean(l._preInactive),
      category: 'character',
      activationMode,
      aliases,
      triggerWords,
      suppressAliases,
      notes: String(meta.notes || '').trim(),
      fixedPrompt: String(meta.fixedPrompt || '').trim(),
      fixedNegative: String(meta.fixedNegative || '').trim(),
      appearance: String(meta.appearance || '').trim(),
    };
    characterEntries.push(effective);
  }

  // Decide which character cards the prompt names (longer aliases beat bare single-character ones).
  const alwaysOn = characterEntries.filter((e) => e.activationMode === 'always');
  const onMention = characterEntries.filter((e) => e.activationMode !== 'always');

  // 「用户本次输入」= 比保存的默认提示词（basePositive）多出来的那些段，再加上 promptHint（聊天框输入）。
  // 不能把整段 positive 当用户输入：创作台里用户是在默认文本前追加内容，整段里仍含默认角色的触发词。
  // 2026-12-22：用户输入点名了角色卡时，以用户输入为准——只靠默认文本匹配到的卡一律降级为未点名。
  let mentioned = resolveMentionedCharacterSet(onMention, promptTexts, userAddedText);
  const named = [...mentioned];

  // ---- 第一步：先算要剔除的词，再用剔除后的文本做最终匹配 ----
  // 否则白丝 LoRA 会在剔除前就被默认提示词里的 "white stockings" 匹配上，剔掉词它却还挂在链里。
  const NEVER_STRIP_UNIVERSAL_TAG_RE = /^(?:masterpiece|best quality|highres|absurdres|full body|wide shot|long shot|medium shot|cowboy shot|upper body|lower body|portrait|close-?up|from above|from below|from side|from behind|solo|1girl|1boy|2girls|multiple girls|standing|sitting|lying|walking|looking at viewer|open mouth|closed mouth|closed eyes|smile|blush|breasts?|large breasts|medium breasts|small breasts|huge breasts|flat chest|bare shoulders|cleavage|dress|skirt|gloves|white gloves|black gloves|long hair|short hair|very long hair|hair ornament|jewelry|earrings)$/i;
  const otherCharacterTerms = [];
  if (mentioned.size > 0) {
    // 2026-12-23 关键修复：构建「当前出场角色自有的触发词、外观与用户微调固定词白名单」，绝不允许误删！
    const ownProtectedTerms = new Set();
    for (const m of [...named, ...alwaysOn]) {
      for (const tok of tokenizeMatcherTerms(m.triggerWords || '', { isAlias: false })) {
        const low = String(tok || '').trim().toLowerCase();
        if (low) ownProtectedTerms.add(low);
      }
      for (const tok of [...String(m.appearance || '').split(','), ...promptParts(m.fixedPrompt || '')]) {
        const low = tok.trim().toLowerCase();
        if (low) ownProtectedTerms.add(low);
      }
    }
    const baseAndPosText = `${String(basePositive || '')}\n${positiveText}`;
    // 需要剔除描述的「其他角色」= 未被点名的 on_mention 卡
    const others = onMention.filter((e) => !mentioned.has(e));
    for (const e of others) {
      for (const tok of tokenizeMatcherTerms(e.triggerWords || '', { isAlias: false })) {
        const low = String(tok || '').trim().toLowerCase();
        if (low && !ownProtectedTerms.has(low)) otherCharacterTerms.push(tok);
      }
      // 只有当该未出场角色确实曾残留在当前/基准提示词里（命中触发词或强别名）时，才剔除其外观标签；
      // 绝不用毫不相干角色卡里的 blonde hair / full body 去误杀当前角色的头发和构图！
      const leakedFromOther = doesPromptMatchLora(e, baseAndPosText);
      if (leakedFromOther) {
        for (const tok of String(e.appearance || '').split(',')) {
          const t = tok.trim();
          const low = t.toLowerCase();
          if (t && !ownProtectedTerms.has(low) && !NEVER_STRIP_UNIVERSAL_TAG_RE.test(low) && !LEADING_FRAMING_TAG_RE.test(low)) {
            otherCharacterTerms.push(t);
          }
        }
      }
    }
    // 2026-12-22 用户要求：被点名的角色卡自带服装不是白丝时，不要强行套白丝。
    // 默认提示词里残留的「白丝 / white stockings」属于默认角色的服装，这里一并剔除；
    // 若用户本次输入比保存的默认多写了白丝词（明确想要），则保留。
    const STOCK_RE = /(白丝|白色丝袜|白色连裤袜|白色过膝袜|white\s+(?:stockings|pantyhose|thighhighs|tights|knee\s+socks))/i;
    if (named.every((e) => !STOCK_RE.test(String(e.appearance || '')))) {
      const userAdded = STOCK_RE.test(userAddedText) || STOCK_RE.test(String(promptTexts?.[1] || ''));
      if (!userAdded) {
        for (const seg of positiveText.split(',')) {
          const sg = seg.trim();
          if (sg && STOCK_RE.test(sg)) otherCharacterTerms.push(sg.toLowerCase());
        }
      }
    }
  }
  const stripSet = [...new Set(otherCharacterTerms.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  const strippedPositive = stripTermsFromPositive(positiveText, stripSet);
  // ---- 第二步：用剔除后的文本补充匹配（被别名点名的卡始终保留）----
  if (stripSet.length && strippedPositive !== positiveText) {
    for (const e of selectMentionedCharacters(onMention, strippedPositive, userAddedText)) mentioned.add(e);
  }
  // 2026-12-23 外观识别兜底：AI 写了角色的外观（粉发双马尾+女仆装）却漏了触发词时，卡不会加载、画成路人。
  // 若提示词命中某张卡外观里的 ≥2 个标签，视为点名了该卡，自动把触发词补进去。
  try {
    const posLowerAll = String(positiveText || '').toLowerCase();
    // 外观兜底只在「提示词里一个角色触发词都没有」时启用；只要有触发词就按触发词走，不做外观猜测，
    // 否则不同角色共有的外观词（粉发/蓝眼/白丝）会把多张卡一起激活。
    const anyTriggerInPrompt = characterEntries.some((o) => String(o.triggerWords || '').split(',').some((t) => t.trim().length >= 3 && posLowerAll.includes(t.trim().toLowerCase())));
    for (const e of characterEntries) {
      if (anyTriggerInPrompt || mentioned.has(e) || e.activationMode === 'always') continue;
      const norm = (s) => String(s || '').toLowerCase().replace(/[_\(\)]/g, ' ').replace(/\s+/g, ' ').trim();
      const posNorm = norm(posLowerAll);
      const lookTags = String(e.appearance || '').split(',').map(norm).filter((t) => t.length >= 4);
      // 命中：标签本身是子串，或标签的每个词都出现（如 "pink hair" 匹配 "long pink hair"）
      // 只认「有辨识度」的外观标签：排除发色/瞳色/身材/通用服装这类多张卡共有的词，
      // 否则一条普通提示词会同时命中十几张卡（2026-12-23 回归：14 张角色卡全被激活）。
      const GENERIC = /\b(hair|eyes?|long|short|white|black|blue|pink|red|blonde|brown|grey|gray|large|small|big|breasts?|thighhighs|pantyhose|stockings|dress|skirt|gloves|hat|smile|blush|looking|viewer|sitting|standing|long hair|twintails|ponytail|braid)\b/i;
      // 通用词只过滤「整个标签就是通用词」的情况（如 "pink hair"、"blue eyes"）；
      // 含通用词的短语（如 "black and white maid dress"、"white pantyhose"）仍算有辨识度。
      const GENERIC_ONLY = /^(?:long |short |very long )?(?:hair|eyes?|twintails|ponytail|braid|breasts?|large breasts|small breasts|smile|blush|hat|gloves|dress|skirt)$/i;
      const distinct = lookTags.filter((t) => !GENERIC_ONLY.test(t) && t.length >= 5);
      const hits = distinct.filter((t) => posNorm.includes(t)).length;
      // 要求 ≥3 个「有辨识度」的标签同时出现（如：maid headdress + black and white maid dress + white apron），
      // 且提示词中没有任何其他角色的触发词（避免叠加）
      // ≥2 个「有辨识度」的外观标签同时命中，且提示词里没有别的角色卡的触发词（避免多卡叠加）
      const otherTriggerPresent = characterEntries.some((o) => o !== e && String(o.triggerWords || '').split(',').some((t) => t.trim() && posNorm.includes(t.trim().toLowerCase())));
      if (distinct.length >= 2 && hits >= 2 && !otherTriggerPresent) mentioned.add(e);
    }
  } catch {}
  for (const effective of characterEntries) {
    if (effective.activationMode === 'always' || mentioned.has(effective)) {
      // 第六轮评审 P1：延后家族校验必须在「加入执行链 / 收集触发词与外观」之前完成，
      // 否则被拦截的角色虽然 LoRA 被移除，它贡献的触发词和外观描述仍会进入最终提示词。
      // unknown 工作流沿用统一过滤器的保守放行策略（不拦截）。
      if (effective.preInactive && workflowFamily !== 'unknown' && workflowFamily) {
        const meta = metaMap[effective.name] || {};
        const fam = resolveLoraFamily({ filePath: (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, effective.name, { extraModelsDir, searchRoots: sharedRoots }) : '', metaFamily: meta.family, name: effective.name });
        if (fam && fam !== 'general' && fam !== workflowFamily) {
          familyMismatch.push({ name: effective.name, family: fam, workflowFamily, aliases: effective.aliases, triggerWords: effective.triggerWords });
          effective.family = fam;
          skippedCharacters.push(effective);
          continue;
        }
      }
      effective.matchedReason = explainLoraMatchReason(effective, promptTexts);
      matchedCharacters.push(effective);
      executionLoras.push(effective);
    } else {
      skippedCharacters.push(effective);
      continue;
    }
    if (effective.triggerWords) {
      for (const tok of tokenizeMatcherTerms(effective.triggerWords, { isAlias: false })) {
        if (!positiveLower.includes(tok.toLowerCase()) && !missingCharacterTriggers.includes(tok)) {
          missingCharacterTriggers.push(tok);
        }
      }
    }
    // 2026-12-22 用户反馈：点名璐璐卡兽耳不出。将缺失外观词单独收集为 missingCharacterAppearance，
    // 由 composeCharacterPromptInjection 放在「构图词 + 触发词 + 固定微调词」之后注入，不再顶到最前排抢构图。
    for (const tok of String(effective.appearance || '').split(',')) {
      const t = tok.trim();
      if (t && !positiveLower.includes(t.toLowerCase()) && !missingCharacterTriggers.includes(t) && !missingCharacterAppearance.includes(t)) {
        missingCharacterAppearance.push(t);
      }
    }
  }

  return {
    executionLoras,
    styleLoras,
    matchedCharacters,
    matchedScenes,
    skippedCharacters,
    promptSuppressed,
    missingCharacterTriggers,
    missingCharacterAppearance,
    otherCharacterTerms: [...new Set(otherCharacterTerms.map((t) => String(t).trim().toLowerCase()).filter(Boolean))],
    familyMismatch,
    workflowFamily,
  };
}

/**
 * 从正向提示词里剔除指定标签（按逗号分段整段匹配，大小写不敏感），保留其他所有内容（含权重括号语法）。
 * 用于点名角色卡时移除其他角色卡的描述；不会做子串替换，避免误删用户手写内容。
 */
/**
 * 2026-12-22：角色触发词被模型写成 (abby:1.3) 这类加权形式时，Anima 反而认不出角色（画成绿发路人）。
 * 在最终提示词里把「触发词的加权包装」还原为裸触发词；非触发词的加权不受影响。
 */
export function unwrapCharacterTriggerWeights(positive = '', matchedCharacters = []) {
  let text = String(positive || '');
  for (const card of Array.isArray(matchedCharacters) ? matchedCharacters : []) {
    for (const tok of tokenizeMatcherTerms(String(card?.triggerWords || ''), { isAlias: false })) {
      if (!tok) continue;
      const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(`\\(\\s*${esc}\\s*:\\s*(?:[01](?:\\.\\d+)?)\\s*\\)`, 'gi'), tok);
    }
  }
  return text;
}

export function stripTermsFromPositive(positive = '', terms = []) {
  const drop = new Set((terms || []).map(normalizeTagKey).filter(Boolean));
  if (!drop.size) return String(positive || '');
  const parts = promptParts(positive);
  const kept = parts.filter((p) => {
    const inner = normalizeTagKey(p);
    return !drop.has(inner) && !drop.has(String(p || '').trim().toLowerCase());
  });
  return kept.join(', ').replace(/,\s*,/g, ',').replace(/^\s*,|,\s*$/g, '');
}

/**
 * Resolve effective trigger words & Chinese aliases for enabled workflow LoRAs,
 * filtering character LoRAs strictly to those mentioned in `userPrompt` (or `currentPositive`
 * only when reference mode is enabled), plus unmounted LoRA hints whose aliases appear inside userPrompt.
 */
export function resolveWorkflowLoraContext({
  workflow = null,
  dataDir = '',
  comfyDir = '',
  extraModelsDir = '',
  userPrompt = '',
  currentPositive = '',
  previousPositive = '',
} = {}) {
  const metaMap = readLoraMetaMap(dataDir);
  const sharedRoots = (comfyDir || extraModelsDir) ? resolveModelSearchRoots({ comfyDir, comfyModelsDir: extraModelsDir }) : null;
  const enabledNames = new Set();
  const activeLoras = [];
  const matchedCharacters = [];
  const skippedCharacters = [];
  const charCtx = [];

  // 2026-12-22 评审 P1-2：润色/引导上下文与实际执行共用同一家族过滤，
  // 不兼容的 LoRA 不进 activeLoras，因此也不会把触发词注入到提示词里。
  const { kept: wfLoras, familyMismatch } = filterLorasByWorkflowFamily({
    loras: Array.isArray(workflow?.loras) ? workflow.loras : [],
    workflow, dataDir, comfyDir, extraModelsDir, searchRoots: sharedRoots, metaMap,
  });

  for (const l of wfLoras) {
    const name = l.name;
    if (!name) continue;
    enabledNames.add(name);
    const meta = metaMap[name] || {};
    const absPath = (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '';
    const detected = absPath ? extractSafetensorsTriggers(absPath) : '';
    const explicitTrig = String(l.triggerWords || meta.triggerWords || '').trim();
    const triggerWords = explicitTrig || detected;
    const aliases = String(l.aliases || meta.aliases || '').trim();
    const category = inferLoraCategory(name, { ...meta, aliases, category: l.category || meta.category });
    const activationMode = normalizeLoraActivationMode(l.activationMode, category);

    const ctxItem = {
      name,
      enabled: true,
      category,
      activationMode,
      triggerWords,
      aliases,
      appearance: category === 'character' ? String(meta.appearance || '').trim() : '',
      fixedPrompt: category === 'character' ? String(meta.fixedPrompt || '').trim() : '',
      fixedNegative: category === 'character' ? String(meta.fixedNegative || '').trim() : '',
      notes: String(meta.notes || '').trim(),
      explicitTrigger: Boolean(explicitTrig),
      autoDetected: Boolean(!explicitTrig && detected),
    };

    if (category === 'character' && activationMode !== 'always') {
      charCtx.push(ctxItem);
      continue;
    }
    if (category === 'character') matchedCharacters.push(ctxItem);
    activeLoras.push(ctxItem);
  }

  // Longer aliases beat bare single-character aliases across all mounted character cards.
  const explicit = selectMentionedCharacters(charCtx, userPrompt, currentPositive);
  const mentioned = new Set(explicit.length || !previousPositive ? explicit : selectMentionedCharacters(charCtx, previousPositive));
  for (const ctxItem of charCtx) {
    if (mentioned.has(ctxItem)) {
      matchedCharacters.push(ctxItem);
      activeLoras.push(ctxItem);
    } else {
      skippedCharacters.push(ctxItem);
    }
  }

  const unmountedHints = [];
  const cleanPrompt = String(userPrompt || '').trim().toLowerCase();
  if (cleanPrompt) {
    const seenHints = new Set();
    for (const [rawKey, rawMeta] of Object.entries(metaMap)) {
      const name = normalizeRelPosix(rawKey);
      if (!name || enabledNames.has(name) || seenHints.has(name)) continue;
      const meta = rawMeta && typeof rawMeta === 'object' ? rawMeta : {};
      const aliasStr = String(meta.aliases || '').trim();
      if (!aliasStr) continue;
      if (!doesPromptMatchLora({ aliases: aliasStr, triggerWords: '' }, userPrompt)) continue;
      const absPath = (comfyDir || extraModelsDir) ? resolveLoraFilePath(comfyDir, name, { extraModelsDir, searchRoots: sharedRoots }) : '';
      const detected = absPath ? extractSafetensorsTriggers(absPath) : '';
      seenHints.add(name);
      unmountedHints.push({
        name,
        category: inferLoraCategory(name, meta),
        aliases: aliasStr,
        triggerWords: String(meta.triggerWords || detected || '').trim(),
      });
      if (unmountedHints.length >= 5) break;
    }
  }

  return { activeLoras, matchedCharacters, skippedCharacters, unmountedHints, familyMismatch };
}

function assertInsideRoot(rootReal, candidatePath, label = '目标路径') {
  const candidateReal = fs.realpathSync(candidatePath);
  const rel = path.relative(rootReal, candidateReal);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`安全拦截：${label}存在符号链接越界`);
  }
  return candidateReal;
}

/**
 * Safely import an external `.safetensors` LoRA from either a local disk path or an uploaded Buffer
 * into `<comfyDir>/models/loras/<subdir>/<filename>`.
 */
export function importExternalLora({
  comfyDir = '',
  extraModelsDir = '',
  sourcePath = '',
  uploadBuffer = null,
  filename = '',
  subdir = 'agentchat-external',
  overwrite = false,
  meta = {},
  dataDir = '',
} = {}) {
  const resolvedModels = resolvePrimaryModelsRoot({ comfyDir, comfyModelsDir: extraModelsDir });
  if (!resolvedModels.ok || !resolvedModels.modelsDir) {
    throw new Error(resolvedModels.error || '请先在设置中配置有效的本机 ComfyUI 安装目录或独立模型目录');
  }
  const comfyReal = resolvedModels.baseRoot;
  const modelsDir = resolvedModels.modelsDir;
  if (modelsDir !== comfyReal) {
    assertInsideRoot(comfyReal, modelsDir, 'models 目录');
  }

  const lorasDir = path.join(modelsDir, 'loras');
  fs.mkdirSync(lorasDir, { recursive: true });
  const lorasReal = assertInsideRoot(comfyReal, lorasDir, 'models/loras 目录');

  const safeSubdir = sanitizeLoraSubdir(subdir);
  const targetDir = safeSubdir ? path.join(lorasReal, ...safeSubdir.split('/')) : lorasReal;
  fs.mkdirSync(targetDir, { recursive: true });
  assertInsideRoot(lorasReal, targetDir, 'LoRA 目标子目录');

  let finalFilename = filename;
  let sizeBytes = 0;

  if (Buffer.isBuffer(uploadBuffer)) {
    if (!finalFilename) throw new Error('上传 LoRA 缺少文件名');
    finalFilename = sanitizeLoraFilename(finalFilename);
    if (uploadBuffer.length > MAX_UPLOAD_LORA_BYTES) {
      throw new Error('网页端单次上传 LoRA 超过 256MB，请直接填写本机文件路径导入');
    }
    validateSafetensorsBuffer(uploadBuffer);
    sizeBytes = uploadBuffer.length;
  } else {
    const rawSrc = String(sourcePath || '').trim();
    if (!rawSrc || rawSrc.includes('\0')) throw new Error('请提供有效的本地 LoRA 文件路径或选择文件上传');
    const resolvedSrc = path.resolve(rawSrc);
    if (!fs.existsSync(resolvedSrc)) throw new Error(`找不到源 LoRA 文件：${path.basename(resolvedSrc)}`);
    const lst = fs.lstatSync(resolvedSrc);
    if (lst.isSymbolicLink()) throw new Error('安全拦截：禁止导入符号链接 LoRA 文件');
    if (!lst.isFile()) throw new Error('源路径不是普通文件');
    const checked = validateSafetensorsFile(resolvedSrc);
    sizeBytes = checked.size;
    finalFilename = sanitizeLoraFilename(finalFilename || path.basename(resolvedSrc));
    sourcePath = resolvedSrc;
  }

  const destPath = path.join(targetDir, finalFilename);
  if (fs.existsSync(destPath)) {
    const destLst = fs.lstatSync(destPath);
    if (destLst.isSymbolicLink()) throw new Error('安全拦截：目标路径已是符号链接');
    if (!overwrite) {
      throw new Error(`LoRA 目录中已存在同名文件「${safeSubdir ? `${safeSubdir}/` : ''}${finalFilename}」，如需覆盖请勾选允许覆盖`);
    }
  }

  const tmpPath = path.join(targetDir, `.importing-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    if (Buffer.isBuffer(uploadBuffer)) {
      fs.writeFileSync(tmpPath, uploadBuffer, { mode: 0o644 });
    } else {
      fs.copyFileSync(sourcePath, tmpPath);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }

  const relativePath = safeSubdir ? `${safeSubdir}/${finalFilename}` : finalFilename;
  const detectedTriggers = (!String(meta?.triggerWords || '').trim())
    ? extractSafetensorsTriggers(destPath)
    : '';
  const effectiveTriggers = String(meta?.triggerWords || '').trim() || detectedTriggers;
  const savedMeta = dataDir
    ? (() => {
        const entry = updateLoraMeta({
          dataDir,
          loraName: relativePath,
          triggerWords: effectiveTriggers,
          aliases: meta?.aliases || '',
          category: meta?.category,
          recommendedStrength: meta?.recommendedStrength ?? 0.75,
          family: resolveLoraFamily({ filePath: destPath, metaFamily: meta?.family, name: finalFilename }),
          notes: meta?.notes || '',
          source: 'external',
          isNew: true,
          importedAt: Date.now(),
        });
        return entry;
      })()
    : null;

  return {
    relativePath,
    filename: finalFilename,
    sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(1)),
    detectedTriggers,
    meta: savedMeta,
  };
}
