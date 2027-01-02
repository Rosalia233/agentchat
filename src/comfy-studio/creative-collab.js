/**
 * ComfyUI Creative Studio ↔ Collab Room Bridge (`src/comfy-studio/creative-collab.js`).
 *
 * Pure, IO-free, unit-testable module implementing:
 * - Harness-agnostic fenced ```comfy-action``` extraction (`cli` / `apibot` / `http-openai` unified)
 * - Strict field & parameter whitelist + local LoRA inventory validation (no hallucinated filenames)
 * - Risk classification (`run_workflow` & `patch_graph` ALWAYS high-risk / confirm-only)
 * - Turn-start `baseHash` + monotonic `revision` concurrency conflict detection & diff summary
 * - Server-enforced auto-apply policy (`shouldAutoApplyComfyAction`) aligned with Dragon Mom Stage 1 P0 gates
 */

import crypto from 'node:crypto';
import path from 'node:path';

export const COMFY_ACTION_MAX_PER_THREAD = 30;

const ALLOWED_SAMPLERS = new Set([
  'euler', 'euler_ancestral', 'heun', 'dpm_2', 'dpm_2_ancestral',
  'lms', 'dpm_fast', 'dpm_adaptive', 'dpmpp_2s_ancestral', 'dpmpp_sde',
  'dpmpp_sde_gpu', 'dpmpp_2m', 'dpmpp_2m_sde', 'dpmpp_2m_sde_gpu',
  'dpmpp_3m_sde', 'dpmpp_3m_sde_gpu', 'ddim', 'uni_pc', 'uni_pc_bh2',
  'res_multistep', 'res_2s', 'lcm',
]);

const ALLOWED_SCHEDULERS = new Set([
  'normal', 'karras', 'exponential', 'sgm_uniform', 'simple', 'ddim_uniform', 'beta',
]);

const FORBIDDEN_GRAPH_KEYS = new Set([
  'class_type', 'allowUntrustedNodes', 'trustedGraphHash',
  '__proto__', 'constructor', 'prototype',
]);

function trimStr(v, max = 4000) {
  return String(v == null ? '' : v)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, max);
}

function stableStringify(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

function repairLooseJson(input) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === '\\') {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        out += ch;
        inStr = false;
      } else if (ch === '\r') {
        continue;
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"' || ch === '\u201c' || ch === '\u201d') {
        out += '"';
        inStr = true;
      } else if (ch === '/' && input[i + 1] === '/') {
        while (i < input.length && input[i] !== '\n') i += 1;
      } else {
        out += ch;
      }
    }
  }
  // Remove trailing commas before } or ]
  out = out.replace(/,\s*([}\]])/g, '$1');
  return out;
}

function tryParseJsonBlock(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const attempts = [s];
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) attempts.push(s.slice(start, end + 1));
  if (start >= 0) {
    const sub = end > start ? s.slice(start, end + 1) : s.slice(start);
    const repaired = repairLooseJson(sub);
    attempts.push(repaired);
    // If truncated before closing brackets, attempt balanced closure
    let openBraces = 0;
    let openBrackets = 0;
    let inS = false;
    let e = false;
    for (let i = 0; i < repaired.length; i += 1) {
      const c = repaired[i];
      if (inS) {
        if (e) e = false;
        else if (c === '\\') e = true;
        else if (c === '"') inS = false;
      } else if (c === '"') inS = true;
      else if (c === '{') openBraces += 1;
      else if (c === '}') openBraces -= 1;
      else if (c === '[') openBrackets += 1;
      else if (c === ']') openBrackets -= 1;
    }
    if (openBraces > 0 || openBrackets > 0) {
      let closed = repaired.replace(/,\s*$/, '');
      if (inS) closed += '"';
      if (openBrackets > 0) closed += ']'.repeat(openBrackets);
      if (openBraces > 0) closed += '}'.repeat(openBraces);
      attempts.push(closed.replace(/,\s*([}\]])/g, '$1'));
    }
  }
  for (const cand of attempts) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

export function getWorkflowRevision(wf) {
  const rev = Math.round(Number(wf?.revision));
  return Number.isFinite(rev) && rev >= 1 ? rev : 1;
}

/**
 * Deterministic semantic hash over workflow fields used for baseHash / afterHash guards.
 */
export function computeWorkflowActionHash(wf) {
  if (!wf || typeof wf !== 'object') return '';
  const semantic = {
    id: String(wf.id || ''),
    name: String(wf.name || ''),
    description: String(wf.description || ''),
    mode: String(wf.mode || 'preset'),
    params: wf.params || {},
    baseModels: wf.baseModels || {},
    loras: Array.isArray(wf.loras) ? wf.loras : [],
    rawGraph: wf.rawGraph || null,
  };
  return crypto.createHash('sha256').update(stableStringify(semantic)).digest('hex').slice(0, 16);
}

export function snapshotWorkflowForUndo(wf) {
  if (!wf || typeof wf !== 'object') return null;
  return {
    id: String(wf.id || ''),
    revision: getWorkflowRevision(wf),
    name: String(wf.name || ''),
    description: String(wf.description || ''),
    mode: String(wf.mode || 'preset'),
    params: JSON.parse(JSON.stringify(wf.params || {})),
    baseModels: JSON.parse(JSON.stringify(wf.baseModels || {})),
    loras: JSON.parse(JSON.stringify(Array.isArray(wf.loras) ? wf.loras : [])),
    rawGraph: wf.mode === 'raw' && wf.rawGraph ? JSON.parse(JSON.stringify(wf.rawGraph)) : null,
  };
}

/**
 * Describe semantic differences between turn-start snapshot and live workflow when a concurrency conflict happens.
 */
export function describeWorkflowConflictDiff(turnStartSnap, currentWf) {
  if (!turnStartSnap || !currentWf) return ['当前工作流已被删除或不可用'];
  const diffs = [];
  if ((turnStartSnap.name || '') !== (currentWf.name || '')) {
    diffs.push(`名称已变为「${currentWf.name || ''}」`);
  }
  const oldP = turnStartSnap.params || {};
  const newP = currentWf.params || {};
  const keys = new Set([...Object.keys(oldP), ...Object.keys(newP)]);
  for (const k of keys) {
    if (stableStringify(oldP[k]) !== stableStringify(newP[k])) {
      const labelMap = {
        positive: '正向提示词', negative: '负向提示词', width: '宽度', height: '高度',
        steps: '采样步数', cfg: 'CFG', sampler: '采样器', scheduler: '调度器',
        seed: '随机种子', tiledVae: '分块 VAE', clipDevice: 'CLIP 设备',
        hiresEnabled: '二阶段放大', hiresScale: '放大倍率', hiresSteps: '细化步数', hiresDenoise: '重绘幅度',
        length: '视频帧数', fps: '帧率', videoSegments: '接力段数', videoSegmentPrompts: '分段动作词', lightx2vEnabled: 'LightX2V 加速',
      };
      diffs.push(`「${labelMap[k] || k}」已被修改`);
    }
  }
  if (stableStringify(turnStartSnap.loras || []) !== stableStringify(currentWf.loras || [])) {
    diffs.push(`LoRA 栈已变更（当前 ${(currentWf.loras || []).length} 个）`);
  }
  if (turnStartSnap.mode === 'raw' && stableStringify(turnStartSnap.rawGraph) !== stableStringify(currentWf.rawGraph)) {
    diffs.push('底层节点图已被修改');
  }
  if (!diffs.length && getWorkflowRevision(currentWf) !== Number(turnStartSnap.revision || 1)) {
    diffs.push(`工作流版本已从 r${turnStartSnap.revision || 1} 更新为 r${getWorkflowRevision(currentWf)}`);
  }
  return diffs.slice(0, 8);
}

/**
 * Extract fenced ```comfy-action``` block from AI output.
 */
export function extractComfyActionBlock(rawText = '') {
  let source = String(rawText || '');
  // 2026-12-22 兼容：模型偶尔把 ```comfy-action``` 块再包进一层四反引号（````）围栏，
  // 导致整块被当成文字、不渲染卡片。先剥掉外层四反引号围栏，再按正常围栏解析。
  source = source.replace(/(^|\r?\n)````[^\r\n]*\r?\n([\s\S]*?)\r?\n````(?=[ \t]*(?:\r?\n|$))/g, (m, lead, inner) => lead + inner);
  source = source.replace(/`{3,}(\s*```comfy-action[ \t]*\r?\n[\s\S]*?\r?\n```)[ \t]*`{3,}/g, (m, inner) => inner.trim());
  if (!source.trim()) return { displayText: '', payload: null, parseError: false };

  // Match ONLY real fenced code blocks starting on a line (not inline prose like ```` ```comfy-action ````).
  const fenceRe = /(^|\r?\n)```comfy-action[ \t]*(?:\r?\n([\s\S]*?)\r?\n|([^\r\n`]*))```(?=[ \t]*(?:\r?\n|$))/i;
  const m = source.match(fenceRe);
  if (!m) {
    return { displayText: source.trim(), payload: null, parseError: false };
  }
  const inner = (m[2] != null ? m[2] : (m[3] || '')).trim();
  const parsed = tryParseJsonBlock(inner);
  const blockStart = m.index + (m[1] ? m[1].length : 0);
  const before = source.slice(0, blockStart).trimEnd();
  const after = source.slice(m.index + m[0].length).trimStart();
  const displayText = [before, after].filter(Boolean).join('\n\n').trim();

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { displayText, payload: null, parseError: true };
  }
  return { displayText, payload: parsed, parseError: false };
}

const IMPERATIVE_COMFY_RE = /(改成|改为|改一下|改好|换掉|换成|换为|调成|调到|调整|调高|调低|设为|设置|设成|加上|挂上|挂载|加载|启用|禁用|停用|去掉|移除|删掉|清空|适配|优化|生成|出图|跑一下|跑一轮|运行|重绘|放大|按这个|照这个|帮我改|帮我调|帮我配|应用|固定|保存)/;
const NEGATION_OR_HYPOTHETICAL_COMFY_RE = /(不要|别改|别动|先别|不用|无需|没必要|假如|如果|假设|要是|万一|比如|例如|举个例)/;
const ADVISORY_COMFY_RE = /(怎么|如何|怎样|为什么|建议|推荐|是否|要不要|该不该|好不好|行不行|能不能|可不可以|哪个好|区别|看看|看得到|能看到)/;

/**
 * Determine whether the user's own message explicitly requested applying a creative workflow change.
 */
export function detectExplicitComfyIntent(text = '') {
  const t = String(text || '').trim();
  if (!t) return false;
  if (!IMPERATIVE_COMFY_RE.test(t)) return false;
  if (/(按这个改|照这个改|帮我改|帮我调|直接改|应用这个)/.test(t)) return true;
  if (NEGATION_OR_HYPOTHETICAL_COMFY_RE.test(t)) return false;
  return !ADVISORY_COMFY_RE.test(t);
}

function clampRoundStep(val, min, max, step = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  const clamped = Math.max(min, Math.min(max, n));
  return step > 1 ? Math.round(clamped / step) * step : Math.round(clamped);
}

function clampFloat(val, min, max, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  const clamped = Math.max(min, Math.min(max, n));
  return Number(clamped.toFixed(decimals));
}

function sanitizeNodeInputs(inputs, depth = 0) {
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) || depth > 3) return null;
  const clean = {};
  for (const [k, v] of Object.entries(inputs)) {
    const key = trimStr(k, 80);
    if (!key || FORBIDDEN_GRAPH_KEYS.has(key)) continue;
    if (v === null || typeof v === 'boolean') {
      clean[key] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      clean[key] = v;
    } else if (typeof v === 'string') {
      clean[key] = v.replace(/\x00/g, '').slice(0, 4000);
    } else if (Array.isArray(v) && v.length === 2 && (typeof v[0] === 'string' || typeof v[0] === 'number')) {
      // Allow typed ComfyUI link tuple `[nodeId, outputSlot]` when finite
      clean[key] = [String(v[0]).slice(0, 32), Math.max(0, Math.min(32, Math.round(Number(v[1]) || 0)))];
    }
  }
  return Object.keys(clean).length ? clean : null;
}

/**
 * Resolve a model-proposed LoRA name against the actual local `inventory.loras` list.
 * Prevents hallucinated/non-existent filenames or path traversal.
 */
export function resolveLocalLoraFilename(rawName, inventoryLoras = []) {
  const query = String(rawName || '').trim().replace(/\x00/g, '');
  if (!query || query.includes('..') || path.isAbsolute(query)) {
    return { ok: false, reason: '文件名无效或包含非法路径' };
  }
  const list = Array.isArray(inventoryLoras) ? inventoryLoras : [];
  if (!list.length) {
    return { ok: false, reason: '本机暂无可用的 LoRA 文件，请先扫描或导入 .safetensors' };
  }
  const qNorm = query.replace(/\\/g, '/').toLowerCase();
  const exact = list.find((item) => String(item).replace(/\\/g, '/').toLowerCase() === qNorm);
  if (exact) return { ok: true, name: exact };

  const qBase = qNorm.split('/').pop();
  const baseMatches = list.filter((item) => {
    const b = String(item).replace(/\\/g, '/').toLowerCase().split('/').pop();
    return b === qBase || b.replace(/\.safetensors$/i, '') === qBase.replace(/\.safetensors$/i, '');
  });
  if (baseMatches.length === 1) return { ok: true, name: baseMatches[0] };
  if (baseMatches.length > 1) {
    return { ok: false, reason: `存在多个同名 LoRA（${baseMatches.slice(0, 3).join('、')}），请指定相对路径` };
  }
  return { ok: false, reason: `本机未找到 LoRA「${query}」，禁止使用未验证文件名` };
}

/**
 * Validate and compile a ```comfy-action``` payload against the current bound workflow & real local inventory.
 * Returns { ops, ignored, summary, risk, hasMutation, hasRun, patchInput, runOverrides }.
 */
/**
 * 2026-12-23 兜底：助手在文字里承诺了「多张图」（列出 角色/方案 清单）却没有输出 batchRun 卡片时，
 * 把文字清单解析成批量卡。识别形如「**璐璐卡 1**：傍晚便利店门口」「- 阿比：老式火车靠窗座位」的条目，
 * 每条用「角色触发词 + 该条场景描述」组成提示词；角色取当前工作流已挂载且被点名的角色卡。
 */
export function parseBatchPlanFromProse(text = '', wf = null, userText = '') {
  const src = String(text || '');
  if (!src.trim() || !Array.isArray(wf?.loras)) return null;
  const wantsBatch = /(各出|各来|各一张|再来一?张|再来几?张|几张|多出|跑一批|一张.*一张|共\s*[二三3-9]\s*张|[2-9]\s*张|不同的)/.test(String(userText || '')) || /(共|一共)\s*[二三3-9]\s*张|[2-9]\s*张/.test(src);
  if (!wantsBatch) return null;
  const cards = wf.loras.filter((l) => l && l.enabled !== false && String(l.triggerWords || '').trim());
  const named = cards.filter((l) => {
    const toks = String(l.triggerWords).split(',').map((s) => s.trim()).filter(Boolean);
    const aliases = String(l.aliases || '').split(',').map((s) => s.trim()).filter(Boolean);
    return [...tokensSafe(toks), ...tokensSafe(aliases)].some((t) => t && src.includes(t));
  });
  function tokensSafe(arr) { return arr; }
  if (!named.length) return null;
  // 条目行：以 "- "/"• "/"数字." 开头，或 "**名字**：场景" 形式
  const lines = src.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const m = line.match(/^(?:[-*•]|\d+[.、)])?\s*(?:\*\*)?([^*：:]{1,24})(?:\*\*)?\s*[：:]\s*(.+)$/);
    if (!m) continue;
    const label = m[1].trim(); const scene = m[2].trim();
    const card = named.find((l) => {
      const toks = [String(l.triggerWords).split(',')[0].trim(), ...String(l.aliases || '').split(',').map((s) => s.trim())].filter(Boolean);
      return toks.some((t) => label.includes(t) || label.includes(String(l.name).replace(/\.safetensors$/i, '')));
    });
    if (!card) continue;
    items.push({ label: label.slice(0, 40), positive: `${String(card.triggerWords).split(',')[0].trim()}, ${scene}`.slice(0, 4000) });
  }
  if (items.length < 2) return null;
  return { items: items.slice(0, 8) };
}

export function planComfyAction(wf, payload, { inventory = { loras: [] }, loraMetaList = [], userText = '' } = {}) {
  const ops = [];
  const ignored = [];
  const patchInput = {};
  let hasMutation = false;
  let hasRun = false;
  let hasDirector = false;
  let runOverrides = {};
  let directorLongVideo = null;

  if (!wf || typeof wf !== 'object') {
    return {
      ops: [],
      ignored: [{ path: 'workflow', reason: '当前协作室尚未绑定 ComfyUI 工作流' }],
      summary: '未绑定工作流',
      risk: 'low',
      hasMutation: false,
      hasRun: false,
      hasDirector: false,
      patchInput: {},
      runOverrides: {},
      directorLongVideo: null,
    };
  }

  const p = payload && typeof payload === 'object' ? { ...payload } : {};
  if (p.params && typeof p.params === 'object' && !Array.isArray(p.params)) {
    p.params = { ...p.params };
    if (p.params.runWorkflow !== undefined) {
      if (p.runWorkflow === undefined) p.runWorkflow = p.params.runWorkflow;
      delete p.params.runWorkflow;
    }
  }
  const metaByName = new Map();
  for (const m of (Array.isArray(loraMetaList) ? loraMetaList : [])) {
    if (m?.name) metaByName.set(String(m.name).toLowerCase(), m);
  }

  // 1. patch_params (low risk)
  const rawParams = (p.params && typeof p.params === 'object' && !Array.isArray(p.params))
    ? p.params
    : (p.patch_params && typeof p.patch_params === 'object' ? p.patch_params : null);
  const nextParams = {};
  if (rawParams) {
    if (typeof rawParams.positive === 'string') {
      const val = trimStr(rawParams.positive, 4000);
      if (val && val !== String(wf.params?.positive || '').trim()) {
        nextParams.positive = val;
        ops.push({ type: 'patch_params', field: 'positive', risk: 'low', text: `更新正向提示词（${val.slice(0, 64)}${val.length > 64 ? '…' : ''}）` });
      }
    }
    if (typeof rawParams.negative === 'string') {
      const val = trimStr(rawParams.negative, 3000);
      if (val !== String(wf.params?.negative || '').trim()) {
        nextParams.negative = val;
        ops.push({ type: 'patch_params', field: 'negative', risk: 'low', text: `更新负向提示词（${val.slice(0, 48)}${val.length > 48 ? '…' : ''}）` });
      }
    }
    const w = clampRoundStep(rawParams.width, 256, 2048, 8);
    if (w !== undefined && w !== Number(wf.params?.width)) {
      nextParams.width = w;
      ops.push({ type: 'patch_params', field: 'width', risk: 'low', text: `宽度：${wf.params?.width ?? '-'} → ${w}` });
    }
    const h = clampRoundStep(rawParams.height, 256, 2048, 8);
    if (h !== undefined && h !== Number(wf.params?.height)) {
      nextParams.height = h;
      ops.push({ type: 'patch_params', field: 'height', risk: 'low', text: `高度：${wf.params?.height ?? '-'} → ${h}` });
    }
    const steps = clampRoundStep(rawParams.steps, 1, 80, 1);
    if (steps !== undefined && steps !== Number(wf.params?.steps)) {
      nextParams.steps = steps;
      ops.push({ type: 'patch_params', field: 'steps', risk: 'low', text: `采样步数：${wf.params?.steps ?? '-'} → ${steps}` });
    }
    const cfg = clampFloat(rawParams.cfg, 0.5, 20, 2);
    if (cfg !== undefined && cfg !== Number(wf.params?.cfg)) {
      nextParams.cfg = cfg;
      ops.push({ type: 'patch_params', field: 'cfg', risk: 'low', text: `CFG 引导系数：${wf.params?.cfg ?? '-'} → ${cfg}` });
    }
    if (rawParams.sampler !== undefined) {
      const s = String(rawParams.sampler || '').trim();
      if (ALLOWED_SAMPLERS.has(s)) {
        if (s !== String(wf.params?.sampler || '')) {
          nextParams.sampler = s;
          ops.push({ type: 'patch_params', field: 'sampler', risk: 'low', text: `采样器：${wf.params?.sampler || '-'} → ${s}` });
        }
      } else if (s) {
        ignored.push({ path: 'params.sampler', reason: `不支持的采样器：${s}` });
      }
    }
    if (rawParams.scheduler !== undefined) {
      const sch = String(rawParams.scheduler || '').trim();
      if (ALLOWED_SCHEDULERS.has(sch)) {
        if (sch !== String(wf.params?.scheduler || '')) {
          nextParams.scheduler = sch;
          ops.push({ type: 'patch_params', field: 'scheduler', risk: 'low', text: `调度器：${wf.params?.scheduler || '-'} → ${sch}` });
        }
      } else if (sch) {
        ignored.push({ path: 'params.scheduler', reason: `不支持的调度器：${sch}` });
      }
    }
    if (rawParams.seed !== undefined) {
      const sd = Number(rawParams.seed);
      if (Number.isFinite(sd) && sd >= -1 && sd <= Number.MAX_SAFE_INTEGER) {
        const rounded = Math.round(sd);
        if (rounded !== Number(wf.params?.seed)) {
          nextParams.seed = rounded;
          ops.push({ type: 'patch_params', field: 'seed', risk: 'low', text: `随机种子：${wf.params?.seed ?? -1} → ${rounded}` });
        }
      } else {
        ignored.push({ path: 'params.seed', reason: '随机种子超出有效范围' });
      }
    }
    if (typeof rawParams.tiledVae === 'boolean' && rawParams.tiledVae !== Boolean(wf.params?.tiledVae)) {
      nextParams.tiledVae = rawParams.tiledVae;
      ops.push({ type: 'patch_params', field: 'tiledVae', risk: 'low', text: `${rawParams.tiledVae ? '开启' : '关闭'} Tiled VAE 分块解码` });
    }
    if (rawParams.clipDevice !== undefined) {
      const cd = String(rawParams.clipDevice || '').trim().toLowerCase();
      if (cd === 'cpu' || cd === 'default') {
        if (cd !== String(wf.params?.clipDevice || 'default')) {
          nextParams.clipDevice = cd;
          ops.push({ type: 'patch_params', field: 'clipDevice', risk: 'low', text: `CLIP 设备：${cd === 'cpu' ? '卸载到内存 (CPU)' : '默认显存 (GPU)'}` });
        }
      } else {
        ignored.push({ path: 'params.clipDevice', reason: 'clipDevice 仅支持 cpu 或 default' });
      }
    }
    if (typeof rawParams.hiresEnabled === 'boolean' && rawParams.hiresEnabled !== Boolean(wf.params?.hiresEnabled)) {
      nextParams.hiresEnabled = rawParams.hiresEnabled;
      ops.push({ type: 'patch_params', field: 'hiresEnabled', risk: 'low', text: `${rawParams.hiresEnabled ? '开启' : '关闭'}二次潜空间放大 (HiRes)` });
    }
    const hScale = clampFloat(rawParams.hiresScale, 1.0, 2.5, 2);
    if (hScale !== undefined && hScale !== Number(wf.params?.hiresScale)) {
      nextParams.hiresScale = hScale;
      ops.push({ type: 'patch_params', field: 'hiresScale', risk: 'low', text: `HiRes 倍率：${wf.params?.hiresScale ?? '-'} → ×${hScale}` });
    }
    const hSteps = clampRoundStep(rawParams.hiresSteps, 1, 40, 1);
    if (hSteps !== undefined && hSteps !== Number(wf.params?.hiresSteps)) {
      nextParams.hiresSteps = hSteps;
      ops.push({ type: 'patch_params', field: 'hiresSteps', risk: 'low', text: `HiRes 细化步数：${wf.params?.hiresSteps ?? '-'} → ${hSteps}` });
    }
    const hDen = clampFloat(rawParams.hiresDenoise, 0.05, 0.95, 2);
    if (hDen !== undefined && hDen !== Number(wf.params?.hiresDenoise)) {
      nextParams.hiresDenoise = hDen;
      ops.push({ type: 'patch_params', field: 'hiresDenoise', risk: 'low', text: `HiRes 重绘幅度：${wf.params?.hiresDenoise ?? '-'} → ${hDen}` });
    }
    if (rawParams.length !== undefined) {
      const rawLen = Number(rawParams.length);
      if (Number.isFinite(rawLen)) {
        const alignedLen = Math.max(9, Math.min(241, Math.round((rawLen - 1) / 4) * 4 + 1));
        if (alignedLen !== Number(wf.params?.length)) {
          nextParams.length = alignedLen;
          ops.push({ type: 'patch_params', field: 'length', risk: 'low', text: `视频帧数：${wf.params?.length ?? '-'} → ${alignedLen}` });
        }
      }
    }
    const fps = clampRoundStep(rawParams.fps, 8, 60, 1);
    if (fps !== undefined && fps !== Number(wf.params?.fps)) {
      nextParams.fps = fps;
      ops.push({ type: 'patch_params', field: 'fps', risk: 'low', text: `帧率：${wf.params?.fps ?? '-'} → ${fps} fps` });
    }
    const vSegs = clampRoundStep(rawParams.videoSegments, 1, 20, 1);
    if (vSegs !== undefined && vSegs !== Number(wf.params?.videoSegments || 1)) {
      nextParams.videoSegments = vSegs;
      ops.push({ type: 'patch_params', field: 'videoSegments', risk: 'low', text: `长视频接力段数：${wf.params?.videoSegments ?? 1} → ${vSegs} 段` });
    }
    if (Array.isArray(rawParams.videoSegmentPrompts)) {
      const cleanedSegs = rawParams.videoSegmentPrompts.slice(0, 20).map((s) => trimStr(s, 1200));
      if (stableStringify(cleanedSegs) !== stableStringify(wf.params?.videoSegmentPrompts || [])) {
        nextParams.videoSegmentPrompts = cleanedSegs;
        ops.push({ type: 'patch_params', field: 'videoSegmentPrompts', risk: 'low', text: `更新分段动作描述（${cleanedSegs.filter(Boolean).length} 段）` });
      }
    }
    if (typeof rawParams.lightx2vEnabled === 'boolean' && rawParams.lightx2vEnabled !== Boolean(wf.params?.lightx2vEnabled)) {
      nextParams.lightx2vEnabled = rawParams.lightx2vEnabled;
      ops.push({ type: 'patch_params', field: 'lightx2vEnabled', risk: 'low', text: `${rawParams.lightx2vEnabled ? '开启' : '关闭'} LightX2V 极速加速` });
    }
    if (rawParams.width === undefined && rawParams.height === undefined && typeof rawParams.aspectRatio === 'string') {
      const ar = rawParams.aspectRatio.trim().toLowerCase();
      const AR_PRESETS = {
        '9:16': [896, 1536], 'portrait': [896, 1344], '2:3': [896, 1344], '3:4': [896, 1152],
        '16:9': [1536, 896], 'landscape': [1344, 896], '3:2': [1344, 896], '4:3': [1152, 896],
        '1:1': [1024, 1024], 'square': [1024, 1024],
      };
      const pair = AR_PRESETS[ar];
      if (pair) {
        if (pair[0] !== Number(wf.params?.width)) {
          nextParams.width = pair[0];
          ops.push({ type: 'patch_params', field: 'width', risk: 'low', text: `宽度(${ar})：${wf.params?.width ?? '-'} → ${pair[0]}` });
        }
        if (pair[1] !== Number(wf.params?.height)) {
          nextParams.height = pair[1];
          ops.push({ type: 'patch_params', field: 'height', risk: 'low', text: `高度(${ar})：${wf.params?.height ?? '-'} → ${pair[1]}` });
        }
      }
    }
    if (typeof rawParams.upscaleTier === 'string') {
      const cleanTier = rawParams.upscaleTier.trim().toLowerCase();
      const normTier = ['2k', '4k', '8k'].includes(cleanTier) ? cleanTier : '';
      if (normTier !== String(wf.params?.upscaleTier || '')) {
        nextParams.upscaleTier = normTier;
        ops.push({ type: 'patch_params', field: 'upscaleTier', risk: 'low', text: `画质档位：${normTier ? normTier.toUpperCase() + ' 超分重绘' : '标准直出'}` });
      }
    }
    if (typeof rawParams.easyCacheEnabled === 'boolean' && rawParams.easyCacheEnabled !== Boolean(wf.params?.easyCacheEnabled)) {
      nextParams.easyCacheEnabled = rawParams.easyCacheEnabled;
      ops.push({ type: 'patch_params', field: 'easyCacheEnabled', risk: 'low', text: `${rawParams.easyCacheEnabled ? '开启' : '关闭'} EasyCache 无损加速` });
    }
    for (const [k, v] of Object.entries(rawParams)) {
      if (![
        'positive', 'negative', 'width', 'height', 'aspectRatio', 'steps', 'cfg', 'sampler', 'scheduler',
        'seed', 'tiledVae', 'clipDevice', 'hiresEnabled', 'hiresScale', 'hiresSteps', 'hiresDenoise',
        'thirdPassEnabled', 'thirdPassSteps', 'thirdPassDenoise', 'upscaleTier', 'easyCacheEnabled',
        'length', 'fps', 'videoSegments', 'videoSegmentPrompts', 'lightx2vEnabled',
      ].includes(k)) {
        ignored.push({ path: `params.${k}`, reason: '不在白名单参数范围内' });
      } else if (v === undefined) {
        // already handled
      }
    }
  }
  if (typeof p.name === 'string') {
    const cleanName = trimStr(p.name, 80);
    if (cleanName && cleanName !== wf.name) {
      patchInput.name = cleanName;
      ops.push({ type: 'patch_params', field: 'name', risk: 'low', text: `重命名工作流为「${cleanName}」` });
      hasMutation = true;
    }
  }
  if (Object.keys(nextParams).length) {
    patchInput.params = nextParams;
    hasMutation = true;
  }

  // 2. manage_loras (low risk, real inventory checked)
  const rawLoraOpsAll = Array.isArray(p.loras) ? p.loras : (Array.isArray(p.loraOps) ? p.loraOps : null);
  // LoRA 锁：用户常规改画面时默认锁定 LoRA 栈防误改；当用户点名调 LoRA/权重/查原因/串角，或处于看图复盘（需机主确认卡片）时放行。
  const isSystemReviewPrompt = /^【(?:出图|批量出图)看图检查】/.test(String(userText || '').trim());
  const LORA_INTENT_RE = /(?:(?:挂载|挂上|卸载|卸掉|移除|停用|启用|换掉|替换|调高|调低|改|调整)[^，。！？\n]{0,8}(?:lora|角色卡|画风卡|权重)|(?:lora|角色卡|画风卡)[^，。！？\n]{0,8}(?:权重|挂载|挂上|卸载|卸掉|移除|停用|启用|换掉|替换|调高|调低)|(?:调高|调低)(?:到|至)?\s*\d+(?:\.\d+)?|(?:权重|\bstrength\b)|(?:串角|串脸|脸崩|画歪|歪了|歪的|歪得|画风不对|不像本人|像别人|常驻|触发词|别名|误触|查原因|超广角|广角|大远景|远景|拉远|重背景|大场景|风景|镜头太近|拉不远))/i;
  const mentionsLora = isSystemReviewPrompt || LORA_INTENT_RE.test(String(userText || ''));
  const rawLoraOps = (rawLoraOpsAll && rawLoraOpsAll.length && !mentionsLora) ? null : rawLoraOpsAll;
  if (rawLoraOpsAll && rawLoraOpsAll.length && !mentionsLora) {
    ignored.push({ type: 'lora', reason: 'LoRA 权重已锁定：用户本次未要求调整 LoRA，已忽略 AI 输出的 LoRA 改动', items: rawLoraOpsAll.map((x) => String(x?.name || x?.action || '')) });
  }
  if (rawLoraOps && rawLoraOps.length) {
    const invLoras = Array.isArray(inventory?.loras) ? inventory.loras : [];
    let working = JSON.parse(JSON.stringify(Array.isArray(wf.loras) ? wf.loras : []));
    let loraChanged = false;

    for (let i = 0; i < rawLoraOps.length && i < 16; i += 1) {
      const item = rawLoraOps[i];
      if (!item || typeof item !== 'object') continue;
      const act = String(item.action || 'add').trim().toLowerCase();
      if (act === 'clear') {
        if (working.length) {
          working = [];
          loraChanged = true;
          ops.push({ type: 'manage_loras', risk: 'low', text: '清空当前挂载的 LoRA 栈' });
        }
        continue;
      }
      const targetQuery = trimStr(item.name || item.loraName, 260);
      if (!targetQuery) {
        ignored.push({ path: `loras[${i}].name`, reason: '缺少 LoRA 名称' });
        continue;
      }
      if (act === 'remove') {
        const idx = working.findIndex((l) => l.name.toLowerCase() === targetQuery.toLowerCase()
          || l.name.replace(/\\/g, '/').toLowerCase().split('/').pop() === targetQuery.replace(/\\/g, '/').toLowerCase().split('/').pop());
        if (idx >= 0) {
          const removed = working.splice(idx, 1)[0];
          loraChanged = true;
          ops.push({ type: 'manage_loras', risk: 'low', text: `移除 LoRA「${removed.name}」` });
        } else {
          ignored.push({ path: `loras[${i}]`, reason: `当前工作流未挂载「${targetQuery}」` });
        }
        continue;
      }

      if (act === 'toggle') {
        const idx = working.findIndex((l) => l.name.toLowerCase() === targetQuery.toLowerCase()
          || l.name.replace(/\\/g, '/').toLowerCase().split('/').pop() === targetQuery.replace(/\\/g, '/').toLowerCase().split('/').pop());
        if (idx >= 0) {
          const en = item.enabled !== false;
          if (working[idx].enabled !== en) {
            working[idx].enabled = en;
            loraChanged = true;
            ops.push({ type: 'manage_loras', risk: 'low', text: `${en ? '启用' : '停用'} LoRA「${working[idx].name}」` });
          }
        } else {
          ignored.push({ path: `loras[${i}]`, reason: `当前工作流未挂载「${targetQuery}」` });
        }
        continue;
      }

      if (act === 'set_strength') {
        const idx = working.findIndex((l) => l.name.toLowerCase() === targetQuery.toLowerCase()
          || l.name.replace(/\\/g, '/').toLowerCase().split('/').pop() === targetQuery.replace(/\\/g, '/').toLowerCase().split('/').pop());
        if (idx < 0) {
          ignored.push({ path: `loras[${i}]`, reason: `当前工作流未挂载「${targetQuery}」` });
          continue;
        }
        const sModel = clampFloat(item.strengthModel ?? item.strength, -2, 2, 2);
        const sClip = clampFloat(item.strengthClip ?? item.strengthModel ?? item.strength, -2, 2, 2);
        if (sModel === undefined && sClip === undefined) {
          ignored.push({ path: `loras[${i}]`, reason: '权重数值无效（有效范围 -2 ~ 2）' });
          continue;
        }
        if (sModel !== undefined) working[idx].strengthModel = sModel;
        if (sClip !== undefined) working[idx].strengthClip = sClip;
        loraChanged = true;
        ops.push({
          type: 'manage_loras',
          risk: 'low',
          text: `调整 LoRA「${working[idx].name}」权重为 ${working[idx].strengthModel}`,
        });
        continue;
      }

      // Default: 'add' (must exist in real local inventory!)
      const resolved = resolveLocalLoraFilename(targetQuery, invLoras);
      if (!resolved.ok) {
        ignored.push({ path: `loras[${i}].name`, reason: resolved.reason });
        continue;
      }
      const meta = metaByName.get(resolved.name.toLowerCase());
      const strModel = clampFloat(item.strengthModel ?? item.strength, -2, 2, 2)
        ?? clampFloat(meta?.recommendedStrength, -2, 2, 2)
        ?? 0.75;
      const strClip = clampFloat(item.strengthClip, -2, 2, 2) ?? strModel;
      const trig = trimStr(item.triggerWords || meta?.triggerWords || '', 300);
      const existingIdx = working.findIndex((l) => l.name === resolved.name);
      const entry = {
        name: resolved.name,
        strengthModel: strModel,
        strengthClip: strClip,
        enabled: item.enabled !== false,
        triggerWords: trig,
      };
      if (existingIdx >= 0) {
        working[existingIdx] = entry;
        ops.push({ type: 'manage_loras', risk: 'low', text: `更新 LoRA「${resolved.name}」（权重 ${strModel}）` });
      } else {
        working.push(entry);
        ops.push({ type: 'manage_loras', risk: 'low', text: `挂载本机 LoRA「${resolved.name}」（权重 ${strModel}${trig ? ` · 触发词: ${trig.slice(0, 36)}` : ''}）` });
      }
      loraChanged = true;
    }

    if (loraChanged) {
      patchInput.loras = working;
      hasMutation = true;
    }
  }

  // 3. auto_adapt (low risk)
  if (p.autoAdapt === true) {
    patchInput.autoAdapt = true;
    hasMutation = true;
    ops.push({ type: 'auto_adapt', risk: 'low', text: '按本机 GPU 显存自动适配优化（Tiled VAE / 卸载 / 量化基底）' });
  }

  // 4. patch_graph / nodePatches (HIGH RISK -> ALWAYS require confirmation)
  if (Array.isArray(p.nodePatches) && p.nodePatches.length) {
    const graphObj = wf.mode === 'raw' && wf.rawGraph ? wf.rawGraph : wf.graph;
    const validPatches = [];
    for (let i = 0; i < p.nodePatches.length && i < 12; i += 1) {
      const np = p.nodePatches[i];
      const nid = trimStr(np?.nodeId, 48);
      if (!nid || !graphObj || !Object.prototype.hasOwnProperty.call(graphObj, nid)) {
        ignored.push({ path: `nodePatches[${i}]`, reason: `节点 #${nid || '?'} 不存在` });
        continue;
      }
      const cleanInputs = sanitizeNodeInputs(np.inputs);
      if (!cleanInputs) {
        ignored.push({ path: `nodePatches[${i}]`, reason: '未包含合法节点输入字段（禁止修改节点类型或信任标记）' });
        continue;
      }
      validPatches.push({ nodeId: nid, inputs: cleanInputs });
      const nodeLabel = graphObj[nid]?._meta?.title || graphObj[nid]?.class_type || `#${nid}`;
      ops.push({
        type: 'patch_graph',
        risk: 'high',
        text: `直接修改节点 #${nid}（${nodeLabel}）输入：${Object.keys(cleanInputs).join(', ')}`,
      });
    }
    if (validPatches.length) {
      patchInput.nodePatches = validPatches;
      hasMutation = true;
    }
  }

  // 统一解析工作流已挂载 LoRA 的规范元数据（以 loraMetaList 卡库为准，工作流字段作兼容回退）
  const resolveNormalizedWorkflowLoras = () => {
    const out = [];
    const metaIndex = new Map();
    if (Array.isArray(loraMetaList)) {
      for (const m of loraMetaList) {
        if (m && m.name) metaIndex.set(String(m.name).toLowerCase(), m);
      }
    }
    for (const l of Array.isArray(wf.loras) ? wf.loras : []) {
      if (!l || l.enabled === false) continue;
      const meta = metaIndex.get(String(l.name || '').toLowerCase()) || null;
      const category = String(meta?.category || l.category || 'style').trim().toLowerCase();
      const GENERIC_TRIG_BLOCKLIST = new Set([
        '1girl','2girls','3girls','1boy','2boys','solo','multiple girls','girl','boy','female','male',
        'long hair','short hair','medium hair','light blue hair','white hair','black hair','blonde hair','silver hair','pink hair','brown hair',
        'ponytail','twintails','ahoge','braid','blue eyes','red eyes','green eyes','purple eyes','yellow eyes','brown eyes',
        'large breasts','medium breasts','small breasts','maid','black dress','white dress','white apron','off-shoulder','frills','choker',
        'puffy short sleeves','black ribbon','white lace trim','black hair bow','blue streak','white','black','smile','blush','looking at viewer',
      ]);
      const rawTrig = String(meta?.triggerWords || l.triggerWords || '').trim();
      const triggers = rawTrig.split(',').map((s) => s.trim()).filter((s) => s && !GENERIC_TRIG_BLOCKLIST.has(s.toLowerCase()));
      const rawLook = String(meta?.appearance || l.appearance || '').trim();
      const appearance = rawLook.split(',').map((s) => s.trim()).filter(Boolean);
      const rawAliases = String(meta?.aliases || l.aliases || '').trim();
      const aliases = rawAliases.split(/[,，、;；]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
      out.push({ name: String(l.name || ''), category, triggers, appearance, aliases });
    }
    return out;
  };
  const normalizedWfLoras = resolveNormalizedWorkflowLoras();
  const characterLoras = normalizedWfLoras.filter((l) => l.category === 'character' && l.triggers.length > 0);
  const escapeReTok = (t) => String(t || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchTriggerInText = (text, tok) => new RegExp(`(^|[^\\w])${escapeReTok(tok)}([^\\w]|$)`, 'i').test(text);

  const autofillMissingCharTrigger = (posText, hintText = '') => {
    const raw = String(posText || '');
    if (!raw.trim() || !characterLoras.length) return { text: raw, added: '' };
    const hasAnyCharTrig = characterLoras.some((c) => c.triggers.some((t) => t.length >= 2 && matchTriggerInText(raw, t)));
    if (hasAnyCharTrig) return { text: raw, added: '' };
    const norm = (s) => String(s || '').toLowerCase().replace(/[_()]/g, ' ').replace(/\s+/g, ' ').trim();
    const posN = norm(raw);
    const GENERIC_ONLY = /^(?:long |short |very long )?(?:hair|eyes?|twintails|ponytail|braid|breasts?|large breasts|small breasts|smile|blush|hat|gloves|dress|skirt)$/i;
    let best = null;
    for (const c of characterLoras) {
      const trig = c.triggers[0];
      if (!trig) continue;
      const tags = c.appearance.map(norm).filter((t) => t.length >= 5 && !GENERIC_ONLY.test(t));
      const hits = tags.filter((t) => posN.includes(t)).length;
      if (tags.length >= 2 && hits >= 2 && (!best || hits > best.hits)) best = { trig, hits };
    }
    if (!best && hintText) {
      const hintLow = String(hintText).toLowerCase();
      const aliasMatched = characterLoras.filter((c) => (c.aliases || []).some((a) => hintLow.includes(a.toLowerCase())));
      if (aliasMatched.length === 1 && aliasMatched[0].triggers[0]) {
        best = { trig: aliasMatched[0].triggers[0], hits: 1 };
      }
    }
    if (best) {
      return { text: `${best.trig}, ${raw.replace(/^,\s*/, '')}`, added: best.trig };
    }
    return { text: raw, added: '' };
  };

  // 4z. 角色触发词补齐：仅对明确 category=character 的角色卡生效，绝不把画风/质感卡当角色补进提示词。
  try {
    const fixed = autofillMissingCharTrigger(p.params?.positive, userText);
    if (fixed.added) {
      p.params.positive = fixed.text;
      if (typeof nextParams === 'object' && Object.prototype.hasOwnProperty.call(nextParams, 'positive')) nextParams.positive = fixed.text;
      ignored.push({ type: 'autofix', reason: `提示词漏了角色触发词，已自动补上「${fixed.added}」`, items: [fixed.added] });
    }
  } catch {}

  // 4a. 多角色自动拆分（2026-12-30 防残留串卡：若用户原话只明确点名了 1 个角色，直接剔除未点名的残留角色词，不误拆 2 张）
  if (!p.batchRun && typeof p.params?.positive === 'string' && p.params.positive.trim()) {
    let posText = p.params.positive;
    const hits = [];
    for (const c of characterLoras) {
      const found = c.triggers.find((t) => matchTriggerInText(posText, t));
      if (found) hits.push({ name: c.name, trigger: found, look: c.appearance, aliases: c.aliases || [] });
    }
    const normTag = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const stripTerms = (text, terms) => {
      let out = text;
      for (const t of new Set(terms)) {
        if (!t) continue;
        const token=escapeReTok(t);
        // Remove complete weighted tags, keeping the delimiter for adjacent matches.
        out=out.replace(new RegExp('\\(\\s*'+token+'\\s*(?::\\s*[-+]?\\d*\\.?\\d+)?\\s*\\)','gi'),'');
        out=out.replace(new RegExp('(^|[^\\w])'+token+'(?=[^\\w]|$)','gi'),'$1');
      }
      return out.replace(/(?:\s*,\s*){2,}/g, ', ').replace(/^[,\s]+|[,\s]+$/g, '').trim();
    };
    const userLow = String(userText || '').toLowerCase();
    const namedCards = characterLoras.filter(c=>{
      const base=c.name.replace(/\.safetensors$/i,'');
      return c.triggers.some(t=>t.length>=2 && matchTriggerInText(userLow,t)) ||
        c.aliases.some(a=>/[\u3400-\u9fff]/.test(a)?userLow.includes(a.toLowerCase()):matchTriggerInText(userLow,a)) ||
        (base.length>=3 && matchTriggerInText(userLow,base));
    });
    const wantsGroup = /(同框|一起|合影|双人|三人|多人|俩人|两个人|同屏|hug|together|group|both)/i.test(String(userText || '')) && !/(各|分别|各自|每(个|人|张)|各来|各出)/i.test(String(userText || ''));
    if (hits.length && namedCards.length===1 && !wantsGroup && hits.some(h=>h.name!==namedCards[0].name)) {
      const card=namedCards[0];
      const keep=hits.find(h=>h.name===card.name) || {name:card.name,trigger:card.triggers[0],look:card.appearance};
      const ownLookSet = new Set([...keep.look,...card.triggers].map(normTag).filter(Boolean));
      const protectedTags=new Set(card.triggers.map(normTag));
      const dropTriggers=characterLoras.filter(c=>c!==card && hits.some(h=>h.name===c.name))
        .flatMap(c=>c.triggers).filter(t=>!protectedTags.has(normTag(t)));
      const dropLooks = hits.filter((x) => x !== keep).flatMap((x) => x.look || []).filter((t) => t && !ownLookSet.has(normTag(t)));
      posText = stripTerms(stripTerms(posText, dropTriggers), dropLooks);
      if(!card.triggers.some(t=>matchTriggerInText(posText,t)))posText=keep.trigger+', '+posText;
      p.params.positive = posText;
      if (nextParams && Object.prototype.hasOwnProperty.call(nextParams, 'positive')) nextParams.positive = posText;
      ignored.push({ type: 'autofix', reason: `你只点名了「${keep.trigger}」，已自动剔除残留角色词「${dropTriggers.join('、')}」，避免串卡出 2 张`, items: dropTriggers });
    } else if (hits.length >= 2 && !wantsGroup) {
      const others = hits.map((h) => h.trigger);
      const items = hits.map((h) => {
        const ownLookSet = new Set((h.look || []).map(normTag).filter(Boolean));
        const otherTriggers = others.filter((t) => t !== h.trigger);
        // 仅剔除「属于对方但不属于自己」的外观词，避免误删两角色共有的发色/瞳色/服饰词
        const otherUniqueLooks = hits
          .filter((x) => x !== h)
          .flatMap((x) => x.look || [])
          .filter((t) => t && !ownLookSet.has(normTag(t)));
        const positive = stripTerms(stripTerms(posText, otherTriggers), otherUniqueLooks);
        return { label: h.name.replace(/\.safetensors$/i, '').slice(0, 40) || h.trigger, positive };
      });
      p.batchRun = { items };
      // 拆分后不再把混在一起的提示词写进工作流，同步清理空 patchInput.params 并重算 hasMutation
      const mixedIdx = ops.findIndex((o) => o.type === 'patch_params' && o.field === 'positive');
      if (mixedIdx >= 0) ops.splice(mixedIdx, 1);
      if (nextParams && Object.prototype.hasOwnProperty.call(nextParams, 'positive')) delete nextParams.positive;
      if (patchInput.params && Object.keys(patchInput.params).length === 0) delete patchInput.params;
      hasMutation = Object.keys(patchInput).length > 0;
      ignored.push({ type: 'split', reason: `检测到一张提示词里同时出现 ${hits.length} 个角色（${others.join('、')}），已自动拆成 ${items.length} 张分别出图`, items: items.map((i) => i.label) });
    }
  }

  // 4b. batchRun（2026-12-23 多套提示词接力排队）：每张逐项补齐角色触发词，确认后按顺序逐张修改提示词并紧跟前一个任务接力跑
  if (p.batchRun && typeof p.batchRun === 'object' && Array.isArray(p.batchRun.items) && p.batchRun.items.length) {
    const addedTrigs = new Set();
    const items = p.batchRun.items.slice(0, 8).map((it) => {
      const label = String(it?.label || '').trim().slice(0, 60) || '未命名';
      let positive = String(it?.positive || '').trim().slice(0, 4000);
      if (positive) {
        try {
          const fixed = autofillMissingCharTrigger(positive, `${userText || ''} ${label}`);
          if (fixed.added) {
            positive = fixed.text;
            addedTrigs.add(fixed.added);
          }
        } catch {}
      }
      return {
        label,
        positive,
        negative: String(it?.negative || '').trim().slice(0, 4000),
      };
    }).filter((it) => it.positive);
    if (addedTrigs.size) {
      ignored.push({ type: 'autofix', reason: `批量提示词漏了角色触发词，已逐张自动补上「${[...addedTrigs].join('、')}」`, items: [...addedTrigs] });
    }
    if (items.length) {
      hasRun = true;
      runOverrides = { ...(runOverrides || {}), batchItems: items };
      ops.push({
        type: 'run_workflow', risk: 'high',
        text: `接力排队出图 ${items.length} 张（逐张切换提示词）：${items.map((it) => it.label).join('、')}`,
      });
    }
  }

  // 5. run_workflow (HIGH RISK -> ALWAYS require confirmation, never auto-execute GPU)
  const SKIP_FIXED_PROMPT_RE = /(?:不(?:要|用)?(?:带|加|用|拼|套|启用)|跳过|去掉|忽略|关掉|不用|别(?:带|加|用|拼|套))[^，。！？\n]{0,8}(?:固定(?:正向|负向|微调)?(?:提示词|词|prompt)|pinned\s*prompt)|\bskip[_\s-]?fixed[_\s-]?prompt\b/i;
  const userSkipFixed = SKIP_FIXED_PROMPT_RE.test(String(userText || '')) || p.skipFixedPrompt === true || p.params?.skipFixedPrompt === true;
  if (p.runWorkflow === true || (p.runWorkflow && typeof p.runWorkflow === 'object')) {
    hasRun = true;
    const rawOv = typeof p.runWorkflow === 'object' ? p.runWorkflow : {};
    const ov = {};
    if (typeof rawOv.positive === 'string' && rawOv.positive.trim()) ov.positive = trimStr(rawOv.positive, 4000);
    if (typeof rawOv.negative === 'string') ov.negative = trimStr(rawOv.negative, 4000);
    if (rawOv.seed !== undefined && Number.isFinite(Number(rawOv.seed))) ov.seed = Math.round(Number(rawOv.seed));
    const ovSteps = clampRoundStep(rawOv.steps, 1, 80, 1);
    if (ovSteps !== undefined) ov.steps = ovSteps;
    if (rawOv.skipFixedPrompt === true || userSkipFixed) ov.skipFixedPrompt = true;
    runOverrides = { ...(runOverrides || {}), ...ov };   // 保留 batchItems（批量拆分）
    ops.push({
      type: 'run_workflow',
      risk: 'high',
      text: `提交当前工作流到本机 GPU 出图${ov.skipFixedPrompt ? '（跳过角色固定提示词）' : (Object.keys(ov).length ? '（含临时覆盖参数）' : '')}`,
    });
  }

  // 5a. 成品无缝扩宽幅（支持自由加周围环境，如沙滩/花海/晚霞，并在当前选中的工作流里执行）
  if (p.outpaint === true || (p.outpaint && typeof p.outpaint === 'object')) {
    const rawOp = typeof p.outpaint === 'object' ? p.outpaint : {};
    const outpaintCfg = {
      filename: typeof rawOp.filename === 'string' ? trimStr(rawOp.filename, 260) : '',
      prompt: typeof rawOp.prompt === 'string' ? trimStr(rawOp.prompt, 4000) : '',
      negative: typeof rawOp.negative === 'string' ? trimStr(rawOp.negative, 4000) : '',
    };
    hasRun = true;
    runOverrides = { ...(runOverrides || {}), outpaint: outpaintCfg };
    ops.push({
      type: 'outpaint',
      risk: 'high',
      text: `无缝扩宽幅（2-Pass 去色差融合${outpaintCfg.prompt ? ' · 按自定义周围环境延展' : ''}）`,
    });
  }

  // 5b. 防历史「由创作台接力 / 不出图」串味：用户在创作室直接要求出图/重写画图，模型却受历史消息影响漏掉 runWorkflow 时自动补上出图
  if (!hasRun && typeof patchInput?.params?.positive === 'string' && patchInput.params.positive.trim()) {
    const ut = String(userText || '');
    const isComfyPanelRelay = /不要附带\s*runWorkflow|由创作台接力|仅本次由创作台接力/i.test(ut);
    const userWantsNoRun = /(只改词|仅改词|只润色|仅润色|先别出图|别出图|不出图|不要出图|暂不出图|先不跑)/i.test(ut);
    const userWantsDraw = /(来[张个份组批]|画[张个份一]|出[张个份一图]|生[张个成]|重新[画出生]|重[画出生]|再来[一两三四五六七八九十\d]*[张个份批轮次组]|换[张个一]|拍[张个一]|给我来|帮我画|帮我出|看图检查|全身照|半身照|特写)/i.test(ut);
    if (!isComfyPanelRelay && !userWantsNoRun && userWantsDraw) {
      hasRun = true;
      runOverrides = runOverrides || {};
      if (userSkipFixed) runOverrides.skipFixedPrompt = true;
      ops.push({
        type: 'run_workflow',
        risk: 'high',
        text: `提交当前工作流到本机 GPU 出图${userSkipFixed ? '（跳过角色固定提示词）' : ''}`,
      });
      if (typeof p.summary === 'string') {
        p.summary = p.summary.replace(/[；;，,\s]*不出图[，,、\s]*由创作台接力[^\n]*/g, '').trim();
      }
    }
  }

  // 5c. 点名角色卡出图默认走「一次性出图」（2026-12-30）：不把角色提示词写脏工作流固定词，出完工作流自动保持初版固定词
  const hasPosProp = Boolean(patchInput?.params && Object.prototype.hasOwnProperty.call(patchInput.params, 'positive'));
  const hasNegProp = Boolean(patchInput?.params && Object.prototype.hasOwnProperty.call(patchInput.params, 'negative'));
  if (hasRun && !runOverrides?.batchItems?.length && patchInput?.params && (hasPosProp || hasNegProp)) {
    const ut = String(userText || '');
    const wantsPersistPrompt = /(保存(为|成)?默认|永久修改|改(成|为)默认|写进工作流|覆盖固定词)/i.test(ut);
    const posCandidate = String(patchInput.params.positive || '');
    const hitCharInPrompt = characterLoras.some((c) =>
      c.triggers.some((t) => t.length >= 2 && matchTriggerInText(posCandidate, t))
      || (c.aliases || []).some((a) => a && ut.toLowerCase().includes(a.toLowerCase()))
    );
    if (hitCharInPrompt && !wantsPersistPrompt) {
      runOverrides = { ...(runOverrides || {}) };
      if (hasPosProp) {
        runOverrides.positive = patchInput.params.positive;
        delete patchInput.params.positive;
        for (let idx = ops.length - 1; idx >= 0; idx -= 1) {
          if (ops[idx]?.type === 'patch_params' && ops[idx]?.field === 'positive') ops.splice(idx, 1);
        }
      }
      if (hasNegProp) {
        runOverrides.negative = patchInput.params.negative;
        delete patchInput.params.negative;
        for (let idx = ops.length - 1; idx >= 0; idx -= 1) {
          if (ops[idx]?.type === 'patch_params' && ops[idx]?.field === 'negative') ops.splice(idx, 1);
        }
      }
      if (Object.keys(patchInput.params).length === 0) delete patchInput.params;
      hasMutation = Object.keys(patchInput).length > 0;
      const runOp = ops.find((o) => o.type === 'run_workflow');
      if (runOp) runOp.text = '一次性角色卡出图（不改工作流固定词，出完保持初版词）';
    }
  }

  // 6. directorLongVideo (HIGH RISK -> ALWAYS require confirmation, drives multi-keyframe + bridge pipeline)
  const rawDir = (p.directorLongVideo && typeof p.directorLongVideo === 'object' && !Array.isArray(p.directorLongVideo))
    ? p.directorLongVideo
    : ((p.director && typeof p.director === 'object' && !Array.isArray(p.director)) ? p.director : null);
  if (rawDir) {
    const rawKfs = Array.isArray(rawDir.keyframes) ? rawDir.keyframes.slice(0, 12) : [];
    const cleanKfs = [];
    for (let i = 0; i < rawKfs.length; i += 1) {
      const k = rawKfs[i];
      if (!k || typeof k !== 'object') continue;
      const prompt = trimStr(k.prompt, 4000);
      const imageFilename = trimStr(k.imageFilename || k.image, 260);
      if (!prompt && !imageFilename) continue;
      const entry = {
        ...(prompt ? { prompt } : {}),
        ...(imageFilename ? { imageFilename } : {}),
        ...(typeof k.negative === 'string' && k.negative.trim() ? { negative: trimStr(k.negative, 3000) } : {}),
        ...(Number.isFinite(Number(k.seed)) && Number(k.seed) >= 0 ? { seed: Math.round(Number(k.seed)) } : {}),
        ...(k.hardCut === true ? { hardCut: true } : {}),
      };
      cleanKfs.push(entry);
    }
    if (cleanKfs.length >= 2) {
      const rawTrs = Array.isArray(rawDir.transitions) ? rawDir.transitions.slice(0, 12) : [];
      const cleanTrs = rawTrs.map((t) => {
        if (typeof t === 'string') return { prompt: trimStr(t, 2000), hardCut: false };
        if (!t || typeof t !== 'object') return { prompt: '', hardCut: false };
        return {
          prompt: trimStr(t.prompt, 2000),
          hardCut: Boolean(t.hardCut === true),
        };
      });
      const dirMode = rawDir.mode === 'keyframes_only' ? 'keyframes_only' : 'full_auto';
      const rawDirLen = Number(rawDir.length);
      const dirLen = Number.isFinite(rawDirLen) && rawDirLen >= 9
        ? Math.max(9, Math.min(161, Math.round((rawDirLen - 1) / 4) * 4 + 1))
        : 49;
      directorLongVideo = {
        mode: dirMode,
        length: dirLen,
        keyframes: cleanKfs,
        transitions: cleanTrs,
        ...(typeof rawDir.imageWorkflowId === 'string' && rawDir.imageWorkflowId.trim() ? { imageWorkflowId: trimStr(rawDir.imageWorkflowId, 80) } : {}),
        ...(typeof rawDir.videoWorkflowId === 'string' && rawDir.videoWorkflowId.trim() ? { videoWorkflowId: trimStr(rawDir.videoWorkflowId, 80) } : {}),
      };
      hasDirector = true;
      hasRun = true;
      ops.push({
        type: 'director_long_video',
        risk: 'high',
        text: dirMode === 'keyframes_only'
          ? `AI 导演先生成 ${cleanKfs.length} 张分镜关键帧供审片`
          : `AI 导演全自动拍长片：生成 ${cleanKfs.length} 张关键帧并首尾帧桥接 ${cleanKfs.length - 1} 段视频（每段 ${dirLen} 帧）`,
      });
    } else {
      ignored.push({ path: 'directorLongVideo.keyframes', reason: '分镜长视频至少需要 2 张包含 prompt 或 imageFilename 的关键帧' });
    }
  }

  // 2b. loraMeta: pin/clear character card fixedPrompt in local LoRA metadata (independent of LoRA stack lock)
  const rawLoraMeta = Array.isArray(p.loraMeta)
    ? p.loraMeta
    : (p.loraMeta && typeof p.loraMeta === 'object' ? [p.loraMeta] : (Array.isArray(p.pinLoraPrompt) ? p.pinLoraPrompt : (p.pinLoraPrompt && typeof p.pinLoraPrompt === 'object' ? [p.pinLoraPrompt] : null)));
  if (rawLoraMeta && rawLoraMeta.length) {
    const invNames = Array.isArray(inventory?.loras) ? inventory.loras : [];
    const mountedNames = (Array.isArray(wf.loras) ? wf.loras : []).map((l) => String(l?.name || '').trim()).filter(Boolean);
    const metaNames = (Array.isArray(loraMetaList) ? loraMetaList : []).map((m) => String(m?.name || '').trim()).filter(Boolean);
    const allKnownLoras = Array.from(new Set([...invNames, ...mountedNames, ...metaNames]));
    const updates = [];
    for (let i = 0; i < rawLoraMeta.length && i < 8; i += 1) {
      const item = rawLoraMeta[i];
      if (!item || typeof item !== 'object') continue;
      const targetQuery = trimStr(item.name || item.loraName, 260);
      if (!targetQuery) {
        ignored.push({ path: `loraMeta[${i}].name`, reason: '缺少角色卡 LoRA 名称' });
        continue;
      }
      const hasPos = typeof item.fixedPrompt === 'string';
      const hasNeg = typeof item.fixedNegative === 'string';
      const hasTrig = typeof item.triggerWords === 'string';
      const hasAlias = typeof item.aliases === 'string';
      const hasApp = typeof item.appearance === 'string';
      const hasSuppress = typeof item.suppressAliases === 'string';
      const hasCat = typeof item.category === 'string' && ['character', 'style', 'scene'].includes(item.category.trim().toLowerCase());
      const hasMode = typeof item.activationMode === 'string' && ['always', 'on_mention'].includes(item.activationMode.trim().toLowerCase());
      const hasRecStr = Number.isFinite(Number(item.recommendedStrength));
      const hasNotes = typeof item.notes === 'string';
      if (!hasPos && !hasNeg && !hasTrig && !hasAlias && !hasApp && !hasSuppress && !hasCat && !hasMode && !hasRecStr && !hasNotes) {
        ignored.push({ path: `loraMeta[${i}]`, reason: '至少提供一项有效 LoRA 元信息字段（fixedPrompt/fixedNegative/triggerWords/aliases/appearance/suppressAliases/category/activationMode/recommendedStrength/notes）' });
        continue;
      }
      const resolved = resolveLocalLoraFilename(targetQuery, allKnownLoras);
      if (!resolved.ok) {
        ignored.push({ path: `loraMeta[${i}].name`, reason: resolved.reason });
        continue;
      }
      const nextFixed = hasPos ? trimStr(item.fixedPrompt, 4000) : undefined;
      const nextNeg = hasNeg ? trimStr(item.fixedNegative, 4000) : undefined;
      const nextTrig = hasTrig ? trimStr(item.triggerWords, 1000) : undefined;
      const nextAlias = hasAlias ? trimStr(item.aliases, 1600) : undefined;
      const nextApp = hasApp ? trimStr(item.appearance, 1600) : undefined;
      const nextSuppress = hasSuppress ? trimStr(item.suppressAliases, 500) : undefined;
      const nextCat = hasCat ? item.category.trim().toLowerCase() : undefined;
      const nextMode = hasMode ? item.activationMode.trim().toLowerCase() : undefined;
      const nextRecStr = hasRecStr ? Math.max(-2, Math.min(2, Number(Number(item.recommendedStrength).toFixed(2)))) : undefined;
      const nextNotes = hasNotes ? trimStr(item.notes, 800) : undefined;
      const short = resolved.name.split('/').pop().replace(/\.safetensors$/i, '');
      updates.push({
        loraName: resolved.name,
        ...(hasPos ? { fixedPrompt: nextFixed } : {}),
        ...(hasNeg ? { fixedNegative: nextNeg } : {}),
        ...(hasTrig ? { triggerWords: nextTrig } : {}),
        ...(hasAlias ? { aliases: nextAlias } : {}),
        ...(hasApp ? { appearance: nextApp } : {}),
        ...(hasSuppress ? { suppressAliases: nextSuppress } : {}),
        ...(hasCat ? { category: nextCat } : {}),
        ...(hasMode ? { activationMode: nextMode } : {}),
        ...(hasRecStr ? { recommendedStrength: nextRecStr } : {}),
        ...(hasNotes ? { notes: nextNotes } : {}),
      });
      const parts = [];
      if (hasPos) parts.push(nextFixed ? `正向「${nextFixed.slice(0, 44)}${nextFixed.length > 44 ? '…' : ''}」` : '清空正向');
      if (hasNeg) parts.push(nextNeg ? `负向「${nextNeg.slice(0, 44)}${nextNeg.length > 44 ? '…' : ''}」` : '清空负向');
      if (hasTrig) parts.push(nextTrig ? `触发词「${nextTrig.slice(0, 44)}${nextTrig.length > 44 ? '…' : ''}」` : '清空触发词');
      if (hasAlias) parts.push(nextAlias ? `别名「${nextAlias.slice(0, 44)}${nextAlias.length > 44 ? '…' : ''}」` : '清空别名');
      if (hasApp) parts.push(nextApp ? `外观「${nextApp.slice(0, 44)}${nextApp.length > 44 ? '…' : ''}」` : '清空外观');
      if (hasSuppress) parts.push(nextSuppress ? `互斥词「${nextSuppress.slice(0, 32)}」` : '清空互斥词');
      if (hasCat) parts.push(`分类=${nextCat}`);
      if (hasMode) parts.push(`激活=${nextMode}`);
      if (hasRecStr) parts.push(`推荐权重=${nextRecStr}`);
      if (hasNotes) parts.push('更新备注');
      ops.push({
        type: 'update_lora_meta',
        risk: 'low',
        text: `更新角色卡「${short}」元信息：${parts.join('，')}`,
      });
    }
    if (updates.length) {
      patchInput.loraMetaUpdates = updates;
      hasMutation = true;
    }
  }

  const hasHigh = ops.some((o) => o.risk === 'high');
  const risk = hasHigh ? 'high' : 'low';
  const defaultSummary = ops.map((o) => o.text).slice(0, 2).join('；') || '工作流调整方案';
  const summary = trimStr(p.summary, 240) || defaultSummary;

  return {
    ops,
    ignored,
    summary,
    risk,
    hasMutation,
    hasRun,
    hasDirector,
    patchInput,
    runOverrides,
    directorLongVideo,
  };
}

/**
 * Pure P0 policy gate deciding whether a parsed comfy-action may apply immediately without click confirm.
 * Enforces Dragon Mom Stage 1 P0 rules:
 * - Local owner only (`isLocal === true`, `isOwnerInitiated === true`)
 * - Creative room enabled with bound workflow
 * - Room permission writable (not `readonly` / `plan`)
 * - Auto mode enabled (`configMode !== 'confirm'`)
 * - Explicit imperative intent in the user's message
 * - Clean session (`!hasAttachments && !attachmentTainted`)
 * - Low risk ONLY (`run_workflow` & `patch_graph` NEVER auto-apply!)
 */
export function shouldAutoApplyComfyAction({
  isLocal = false,
  isOwnerInitiated = false,
  comfyStudioEnabled = false,
  hasBoundWorkflow = false,
  permissionMode = 'workspace',
  configMode = 'auto',
  explicitIntent = false,
  hasAttachments = false,
  attachmentTainted = false,
  risk = 'low',
  opCount = 0,
} = {}) {
  if (!opCount) return { allow: false, code: 'NOOP', reason: '没有可执行的有效调整项' };
  if (isLocal !== true) return { allow: false, code: 'NOT_LOCAL', reason: '仅宿主机本地环境支持操作 ComfyUI 工作流' };
  if (!isOwnerInitiated) return { allow: false, code: 'NOT_OWNER', reason: '只有机主本人可触发创作调整' };
  if (!comfyStudioEnabled) return { allow: false, code: 'NOT_COMFY_ROOM', reason: '当前协作室未启用创作室联动' };
  if (!hasBoundWorkflow) return { allow: false, code: 'NO_WORKFLOW', reason: '当前协作室尚未绑定工作流，请先绑定后再试' };
  if (permissionMode === 'readonly' || permissionMode === 'plan') {
    return { allow: false, code: 'PERMISSION_READONLY', reason: '当前房间处于只读/规划审阅权限，已转为待确认卡片（切到工作区内可用）' };
  }
  if (risk === 'high') {
    return { allow: false, code: 'HIGH_RISK', reason: '包含本机 GPU 出图或底层节点改写（及混合方案），需由你点确认后执行' };
  }
  if (String(configMode || '').trim().toLowerCase() === 'confirm') {
    return { allow: false, code: 'MODE_CONFIRM', reason: '你开启了「调整需手动确认」模式' };
  }
  if (hasAttachments || attachmentTainted) {
    return { allow: false, code: 'ATTACHMENT_TAINTED', reason: '本对话曾含外部图片或文件，为防提示词注入，工作流改动需你手动点确认（新对话可恢复）' };
  }
  if (!explicitIntent) {
    return { allow: false, code: 'ADVISORY_ONLY', reason: '这是助手给出的参考调整方案，确认满意后点「应用」生效' };
  }
  return { allow: true, code: 'ALLOWED', reason: '' };
}

export function storeComfyAction(thread, record) {
  if (!thread || !record?.id) return null;
  if (!thread.comfyActions || typeof thread.comfyActions !== 'object' || Array.isArray(thread.comfyActions)) {
    thread.comfyActions = {};
  }
  thread.comfyActions[record.id] = record;
  const ids = Object.keys(thread.comfyActions);
  if (ids.length > COMFY_ACTION_MAX_PER_THREAD) {
    ids
      .sort((a, b) => (Number(thread.comfyActions[a]?.createdAt) || 0) - (Number(thread.comfyActions[b]?.createdAt) || 0))
      .slice(0, ids.length - COMFY_ACTION_MAX_PER_THREAD)
      .forEach((oldId) => {
        delete thread.comfyActions[oldId];
      });
  }
  thread.updatedAt = Date.now();
  return record;
}

/**
 * Strip heavy `rawGraph` internals before sending action cards to UI / storage API responses.
 */
export function sanitizeComfyActionForViewer(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    id: String(record.id || ''),
    kind: record.kind === 'undo' ? 'undo' : 'forward',
    workflowId: String(record.workflowId || ''),
    workflowName: String(record.workflowName || ''),
    status: String(record.status || 'pending'), // pending | applied | reverted | cancelled | stale | noop | invalid | failed | conflict
    risk: record.risk === 'high' ? 'high' : 'low',
    hasMutation: Boolean(record.hasMutation),
    hasRun: Boolean(record.hasRun),
    hasDirector: Boolean(record.hasDirector || record.directorLongVideo),
    summary: String(record.summary || ''),
    ops: Array.isArray(record.ops) ? record.ops : [],
    ignored: Array.isArray(record.ignored) ? record.ignored : [],
    conflictDiff: Array.isArray(record.conflictDiff) ? record.conflictDiff : [],
    baseHash: String(record.baseHash || ''),
    afterHash: String(record.afterHash || ''),
    baseRevision: Number(record.baseRevision) || 1,
    afterRevision: Number(record.afterRevision) || 0,
    reason: String(record.reason || ''),
    error: String(record.error || ''),
    jobId: String(record.jobId || ''),
    undoOf: String(record.undoOf || ''),
    undoneBy: String(record.undoneBy || ''),
    reversible: Boolean(record.hasMutation && record.before && !record.hasRun && record.kind !== 'undo'),
    createdAt: Number(record.createdAt) || 0,
    appliedAt: Number(record.appliedAt) || 0,
  };
}

export const COMFY_ACTION_PROTOCOL = [
  '【创作工作流直接调整协议 v2（通用协议）】',
  '- 用户要求改提示词、调参、挂/改本机 LoRA、出图、批量出图或长视频时，先中文说明并在末尾附 ```comfy-action``` JSON 块：',
  '```comfy-action',
  '{',
  '  "summary": "一句话说明",',
  '  "params": { "positive": "...", "negative": "...", "width": 1024, "height": 1536, "steps": 12, "cfg": 4.5, "sampler": "dpmpp_2m_sde_gpu", "scheduler": "sgm_uniform", "seed": -1, "tiledVae": true, "clipDevice": "cpu", "hiresEnabled": true, "hiresScale": 1.3, "hiresSteps": 4, "hiresDenoise": 0.45, "length": 49, "fps": 16, "videoSegments": 1, "lightx2vEnabled": true },',
  '  "loras": [{ "action": "add|remove|set_strength|toggle|clear", "name": "清单内文件名", "strength": 0.75, "triggerWords": "..." }],',
  '  "loraMeta": [{ "name": "角色LoRA", "fixedPrompt": "正向微调(勿抄默认外观)", "fixedNegative": "负向排除" }],',
  '  "autoAdapt": false,',
  '  "runWorkflow": false,',
  '  "outpaint": { "filename": "可选,默认最新图", "prompt": "周围新增环境英文标签", "negative": "可选" },',
  '  "batchRun": { "items": [{ "label": "方案/角色名", "positive": "构图+触发词+标签", "negative": "可选" }] },',
  '  "directorLongVideo": { "mode": "full_auto|keyframes_only", "length": 49, "keyframes": [{ "prompt": "英文关键帧", "hardCut": false }], "transitions": [{ "prompt": "过渡词", "hardCut": false }] }',
  '}',
  '```',
  '- 通用规则：',
  '  1. 全字段可选，只填修改项；长视频仅填 `directorLongVideo`（2~12 帧），勿把生图 LoRA 挂到视频流。',
  '  2. **锁定 LoRA 链**：仅在用户明确点名改 LoRA/权重时才允许输出 `loras`（文件名须完全匹配清单）。',
  '  3. 需确认的改词/调参/出图/扩宽幅须出 ```comfy-action``` 卡；未确认前勿谎称已执行。',
  '  4. 多角色/多方案须出 `batchRun.items`（最多 8 项）；用户要对成品扩宽幅或给周围加新环境（如沙滩/花海/晚霞）时填 `outpaint`（`prompt` 写周围环境英文标签）。',
  '  5. **写词与跨层诊断**：只用短 Danbooru 标签，禁长句/自造词；全身最前 `full body, wide shot, feet visible`（负向压 `cropped legs, cut off feet, cowboy shot, upper body`）；大远景把 `scenery, vast landscape, extreme wide shot + 大道具` 放最前且精简人物局部词（禁写 `small person in distance`）；镜头拉不远时跨层排查近景身体/肌肤 LoRA 引力与画幅，提议停用近景卡、降角色权重至 0.55~0.6 并改 16:9。',
  '  6. 改图按原话重写 `positive`；你拥有完整 `loraMeta` 自修权（`fixedPrompt/fixedNegative/triggerWords/aliases/appearance/suppressAliases/category/activationMode/recommendedStrength/notes`）及 `params` 的 `upscaleTier/thirdPassEnabled/easyCacheEnabled`；发现触发词混杂衣词、宽泛别名串角或误设 `always` 直接用 `loraMeta` 治本；冲突或跳过固定词时传 `skipFixedPrompt: true`；纯问答不出块。',
].join('\n');
