/**
 * Local Prompt Polisher (`src/comfy-studio/prompt-polisher.js`).
 *
 * Ephemeral local LLM prompt-polishing engine for the Creative Studio (`创作台`):
 * - Default CPU zero-VRAM mode (`-ngl 0`) uses 0 MB GPU VRAM and kills the spawned `llama-server`
 *   process immediately in `finally` before ComfyUI generation begins.
 * - Optional GPU instant-kill mode (`-ngl 99`) runs fast on GPU, unconditionally kills ONLY the
 *   child process it spawned and waits for exit + brief VRAM settle BEFORE returning control.
 * - Optional loopback Ollama mode sends `keep_alive: 0` + explicit unload call before ComfyUI runs.
 * - Auto-detects already-installed `llama-server.exe` & small local GGUF models (e.g. Qwen3.5-0.8B),
 *   and exports pinned HF-Mirror presets for curated downloader integration (`polisher:*`).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { resolveModelSearchRoots } from './comfy-client.js';
import { doesPromptMatchLora } from './lora-manager.js';

export const LOCAL_POLISHER_PRESETS = [
  {
    id: 'polisher:qwen35-2b-uncensored',
    name: 'Qwen3.5 2B 社区无限制版 (HauhauCS)',
    badge: '社区主力推荐',
    bestFor: '不拒答不魔改 · CPU 0显存主力',
    sizeLabel: '1.18 GB',
    tier: 'balanced',
    recommended: true,
    summary: 'HF 11万+下载热门社区去审查版；仅 1.18GB，保留完整中文理解与画面扩写，不拒答也不擅自改写创作词，CPU 0显存几秒出词',
    repo: 'HauhauCS/Qwen3.5-2B-Uncensored-HauhauCS-Aggressive',
    revision: '2bcf35c1ebf62c837c12c1aa90b578ff4717e831',
    filePath: 'Qwen3.5-2B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    filename: 'Qwen3.5-2B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 1270808032,
    sha256: 'be3ccca13a9d1bc8b67165ea80bd103cd6151a37ad131183cc7ca388f78d9517',
  },
  {
    id: 'polisher:qwen35-4b-uncensored',
    name: 'Qwen3.5 4B 社区无限制旗舰 (HauhauCS)',
    badge: '社区精写旗舰',
    bestFor: '角色/服饰/光影精写 · 配 GPU 秒关',
    sizeLabel: '2.52 GB',
    tier: 'high_quality',
    recommended: true,
    summary: 'HF 40万+下载口碑最强 4B 社区去审查版；角色身材/姿态/材质与电影布光描写最细腻且不拒答，建议配「GPU 秒关」模式',
    repo: 'HauhauCS/Qwen3.5-4B-Uncensored-HauhauCS-Aggressive',
    revision: 'c09cdbcdb1fefad6d335809d445621b5f5ba0c6e',
    filePath: 'Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    filename: 'Qwen3.5-4B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 2707513696,
    sha256: '79e28ecacf84e75b6056cf4059636d435aa9eb67795780f7b7dbc7d32a962741',
  },
  {
    id: 'polisher:gemma4-12b-uncensored',
    name: 'Gemma 4 12B 社区无限制版 (HauhauCS)',
    badge: '12G显卡·神级导演',
    bestFor: 'HF 82万下载 · 11~12G 显存 GPU 秒关满速',
    sizeLabel: '6.87 GB',
    tier: 'director_mid',
    recommended: true,
    summary: 'HF 82万+下载社区顶流！Gemma 4 文笔与画面/神态/成人向表现力天花板，6.87GB 完美塞进 11~12G 显存 GPU 秒开秒关，几秒拆出 6 镜电影级长视频分镜且 0 拒答',
    repo: 'HauhauCS/Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced',
    revision: 'ae8045ac2bd216293ca49a3065da2c942dde4b68',
    filePath: 'Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced-Q4_K_M.gguf',
    filename: 'Gemma4-12B-QAT-Uncensored-HauhauCS-Balanced-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 7381381760,
    sha256: '59656d7494d6376ca97e9e20b64ea2e16cd97f12ec6d47bfccba91cb785b5134',
  },
  {
    id: 'polisher:qwen35-9b-uncensored',
    name: 'Qwen3.5 9B 社区无限制版 (HauhauCS)',
    badge: '8~12G全能甜点',
    bestFor: 'HF 80万下载 · 中文理解与多轮改词极强',
    sizeLabel: '5.24 GB',
    tier: 'director_mid',
    recommended: true,
    summary: 'HF 80万+下载热门中大型去审查主力！5.24GB 连 8GB 显卡也能 GPU 秒关满速，中文/Danbooru/视频动作拆镜极稳且零说教',
    repo: 'HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive',
    revision: '0a41c68809d375475f954be12ba7c40efa56c2a9',
    filePath: 'Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    filename: 'Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 5627044224,
    sha256: '2ca636d9e81d3d23ca9b60c234fe185d30ec082eeba69ce770fdb0c76559a4f5',
  },
  {
    id: 'polisher:gemma4-26b-a4b-uncensored',
    name: 'Gemma 4 26B-A4B MoE 无限制旗舰 (HauhauCS)',
    badge: '32G内存·MoE导演旗舰',
    bestFor: '26B 智商仅激活 4B · 32G 内存 CPU 0显存',
    sizeLabel: '12.96 GB',
    tier: 'director_flagship',
    recommended: true,
    summary: 'MoE 架构总参 26B 每次仅激活 4B！画面想象力与多轮分镜连贯度直逼云端大模型，12.96GB 在 32GB 内存上 CPU 0显存流畅运行，16G/24G 显卡可 GPU 秒关',
    repo: 'HauhauCS/Gemma4-26B-A4B-Uncensored-HauhauCS-Balanced',
    revision: '96c11c22b1128c3c8c655b21557b409f307c557f',
    filePath: 'Gemma4-26B-A4B-Uncensored-HauhauCS-Balanced-IQ4_XS.gguf',
    filename: 'Gemma4-26B-A4B-Uncensored-HauhauCS-Balanced-IQ4_XS.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 13917726048,
    sha256: '61b277f4dde555fc6c04c9024a9580ef8c83f2f19504f3989a15f95684257426',
  },
  {
    id: 'polisher:qwen3-14b-abliterated',
    name: 'Qwen3 14B 社区去审查版 v2 (Huihui)',
    badge: '12~16G精写主力',
    bestFor: '中文/JSON 极稳 · 12~16G GPU 秒关',
    sizeLabel: '8.38 GB',
    tier: 'director_mid',
    recommended: false,
    summary: '14B 稠密中文旗舰去审查版，对角色触发词、复杂多镜 JSON 结构与多轮追改指令遵循极稳，12~16G 显卡 GPU 秒关体验极佳',
    repo: 'mradermacher/Huihui-Qwen3-14B-abliterated-v2-GGUF',
    revision: 'daac977bbc287a398b4e46e190149142bb46c184',
    filePath: 'Huihui-Qwen3-14B-abliterated-v2.Q4_K_M.gguf',
    filename: 'Huihui-Qwen3-14B-abliterated-v2.Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 9001749792,
    sha256: '66effa781874858e2d2efefa8d6d1d5b7c16f808fe018fe67c57f9014c18668f',
  },
  {
    id: 'polisher:qwen3-30b-a3b-2507-abliterated',
    name: 'Qwen3 30B-A3B Instruct 去审查旗舰 (Huihui)',
    badge: '32G内存·30B无思考MoE',
    bestFor: '30B 智商仅激活 3B · 无思考链直出 JSON',
    sizeLabel: '15.42 GB',
    tier: 'director_flagship',
    recommended: false,
    summary: '30B 参数 MoE 每次仅激活 3B，纯 Instruct 2507 无 <think> 拖慢速度；32GB 内存纯 CPU 也能 10~15 tok/s 直出高智商长视频分镜，0 显存占用',
    repo: 'mradermacher/Huihui-Qwen3-30B-A3B-Instruct-2507-abliterated-GGUF',
    revision: '2b465901dd60faa77d4ef23d63549930fcec41c2',
    filePath: 'Huihui-Qwen3-30B-A3B-Instruct-2507-abliterated.IQ4_XS.gguf',
    filename: 'Huihui-Qwen3-30B-A3B-Instruct-2507-abliterated.IQ4_XS.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 16557093536,
    sha256: '4c6c8b18e09cb32c0e8c0d6e90ff13a1f178188aa333bd8dfc62d819d7b0d20e',
  },
  {
    id: 'polisher:qwen3-4b-2507-abliterated',
    name: 'Qwen3 4B Instruct 社区去审查版 (Huihui)',
    badge: '无思考直出',
    bestFor: '无思考链极速 · 严格 Tag/JSON 排版',
    sizeLabel: '2.33 GB',
    tier: 'high_quality',
    recommended: false,
    summary: '纯指令版无 <think> 思考链开销，出词极快且不拒答，对 Danbooru Tag 与 JSON 结构服从度极高',
    repo: 'mradermacher/Huihui-Qwen3-4B-Instruct-2507-abliterated-GGUF',
    revision: 'c9e90669eeb205d5af35c28a3e9983fc9293c2ec',
    filePath: 'Huihui-Qwen3-4B-Instruct-2507-abliterated.Q4_K_M.gguf',
    filename: 'Huihui-Qwen3-4B-Instruct-2507-abliterated.Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 2497281312,
    sha256: 'b1324e2f1bd2e0610d591f54f93e38d90b187f69d1f215f4cace349eade678d7',
  },
  {
    id: 'polisher:qwen35-0.8b-abliterated',
    name: 'Qwen3.5 0.8B 社区去审查版 (Huihui)',
    badge: '超轻社区版',
    bestFor: '轻薄本 / 低配 CPU 极速且不拒答',
    sizeLabel: '503 MB',
    tier: 'ultra_light',
    recommended: false,
    summary: '仅 503MB 的社区去审查超轻小模型，低配机器 CPU 0显存秒级出词且不保守拒答',
    repo: 'mradermacher/Huihui-Qwen3.5-0.8B-abliterated-GGUF',
    revision: 'a8afb4737641a05ee0d02b0cef43ac3b6404db28',
    filePath: 'Huihui-Qwen3.5-0.8B-abliterated.Q4_K_M.gguf',
    filename: 'Huihui-Qwen3.5-0.8B-abliterated.Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 527503840,
    sha256: '411e0f945a5d57c63f33bcb5bfa4d5c2711d1ce28cb7635201ac0c311a7dfdf0',
  },
  {
    id: 'polisher:qwen35-2b',
    name: 'Qwen3.5 2B (官方原版)',
    badge: '官方均衡',
    bestFor: '常规日常 · 官方保守审核',
    sizeLabel: '1.19 GB',
    tier: 'balanced',
    recommended: false,
    summary: '1.2GB 黄金体积，官方原版中文理解与英文视觉细节扩写均衡（注：官方版内容审核较保守，易拒答成人向描述）',
    repo: 'unsloth/Qwen3.5-2B-GGUF',
    revision: 'f6d5376be1edb4d416d56da11e5397a961aca8ae',
    filePath: 'Qwen3.5-2B-Q4_K_M.gguf',
    filename: 'Qwen3.5-2B-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 1280835840,
    sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
  },
  {
    id: 'polisher:qwen35-0.8b',
    name: 'Qwen3.5 0.8B (官方超轻)',
    badge: '官方超轻',
    bestFor: '轻薄本 / 极速出词',
    sizeLabel: '508 MB',
    tier: 'ultra_light',
    recommended: false,
    summary: '官方原版 508MB 超轻模型，CPU 0显存秒级响应（官方版内容审核较保守）',
    repo: 'unsloth/Qwen3.5-0.8B-GGUF',
    revision: '6ab461498e2023f6e3c1baea90a8f0fe38ab64d0',
    filePath: 'Qwen3.5-0.8B-Q4_K_M.gguf',
    filename: 'Qwen3.5-0.8B-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 532517120,
    sha256: 'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517',
  },
  {
    id: 'polisher:qwen35-4b',
    name: 'Qwen3.5 4B (官方精写版)',
    badge: '官方精写',
    bestFor: '常规光影 / 视频动作精写',
    sizeLabel: '2.55 GB',
    tier: 'high_quality',
    recommended: false,
    summary: '官方原版 4B，常规摄影服饰与电影布光描写细腻，建议配「GPU 秒关」模式（官方版内容审核较保守）',
    repo: 'unsloth/Qwen3.5-4B-GGUF',
    revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
    filePath: 'Qwen3.5-4B-Q4_K_M.gguf',
    filename: 'Qwen3.5-4B-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 2740937888,
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
  },
  {
    id: 'polisher:qwen3-1.7b',
    name: 'Qwen3 1.7B (均衡备用)',
    badge: '均衡备用',
    bestFor: '经典轻量均衡',
    sizeLabel: '1.03 GB',
    tier: 'balanced',
    recommended: false,
    summary: '上代 1.7B 均衡主力，中文理解与英文视觉扩写稳定可靠，约 1GB 体积',
    repo: 'unsloth/Qwen3-1.7B-GGUF',
    revision: 'd7f544eead698dbd1f15126ef60b45a1e1933222',
    filePath: 'Qwen3-1.7B-Q4_K_M.gguf',
    filename: 'Qwen3-1.7B-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 1107409472,
    sha256: 'b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897',
  },
  {
    id: 'polisher:qwen25-1.5b',
    name: 'Qwen2.5 1.5B Instruct (稳态排版)',
    badge: '稳态排版',
    bestFor: '严格 JSON / Danbooru Tag 输出',
    sizeLabel: '1.04 GB',
    tier: 'balanced',
    recommended: false,
    summary: '无思考链开销，严格服从 JSON/Tag 排版格式，极少跑偏',
    repo: 'Qwen/Qwen2.5-1.5B-Instruct-GGUF',
    revision: '91cad51170dc346986eccefdc2dd33a9da36ead9',
    filePath: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    filename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 1117320736,
    sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
  },
  {
    id: 'polisher:qwen3-0.6b',
    name: 'Qwen3 0.6B (极限超小)',
    badge: '极限超小',
    bestFor: '低配机器极限极速',
    sizeLabel: '378 MB',
    tier: 'ultra_light',
    recommended: false,
    summary: '全库最小 378MB，适合磁盘或内存极度紧张的机器快速中译英',
    repo: 'unsloth/Qwen3-0.6B-GGUF',
    revision: '50968a4468ef4233ed78cd7c3de230dd1d61a56b',
    filePath: 'Qwen3-0.6B-Q4_K_M.gguf',
    filename: 'Qwen3-0.6B-Q4_K_M.gguf',
    targetSubdir: 'polisher',
    expectedBytes: 396705472,
    sha256: 'ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a',
  },
];

const MAX_POLISHER_MODEL_BYTES = 24 * 1024 * 1024 * 1024;
const DEFAULT_ROOT_MIN_MODEL_BYTES = 180 * 1024 * 1024;
const SMALL_MODEL_FAST_THRESHOLD_BYTES = 1.55 * 1024 * 1024 * 1024;
const LLAMA_SERVER_BIN_RE = /^llama-server(?:\.exe)?$/i;
const GGUF_FILE_RE = /\.gguf$/i;
const SKIP_GGUF_NAME_RE = /(?:mmproj|vision[-_]?proj|draft[-_]?model|lora|adapter|behavior)/i;
const SKIP_GGUF_DIR_RE = /(?:lora|adapter)/i;

function canonicalPathKey(p = '') {
  const raw = String(p || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function statFileSafe(p) {
  try {
    const st = fs.statSync(p);
    return st && st.isFile() ? st : null;
  } catch {
    return null;
  }
}

export function resolvePolisherDownloadSpec(presetId) {
  const id = String(presetId || '').trim();
  const preset = LOCAL_POLISHER_PRESETS.find((p) => p.id === id);
  if (!preset) return [];
  return [
    {
      modelKey: preset.id,
      presetId: preset.id,
      slot: 'polisher',
      tier: preset.tier,
      label: preset.name,
      filename: preset.filename,
      targetSubdir: 'polisher',
      repo: preset.repo,
      revision: preset.revision,
      filePath: preset.filePath,
      expectedBytes: preset.expectedBytes,
      sha256: preset.sha256,
    },
  ];
}

export function validateLlamaServerPath(rawPath = '') {
  const value = String(rawPath || '').trim();
  if (!value) return { ok: true, value: '' };
  const base = path.basename(value);
  if (!LLAMA_SERVER_BIN_RE.test(base)) {
    return {
      ok: false,
      value: '',
      error: '安全限制：本地推理程序仅允许 llama-server.exe / llama-server 可执行文件',
    };
  }
  const st = statFileSafe(value);
  if (!st) {
    return { ok: false, value: '', error: `指定的 llama-server 文件不存在：${value}` };
  }
  return { ok: true, value: path.resolve(value) };
}

export function validatePolisherModelPath(rawPath = '') {
  const value = String(rawPath || '').trim();
  if (!value) return { ok: true, value: '' };
  const base = path.basename(value);
  if (!GGUF_FILE_RE.test(base)) {
    return { ok: false, value: '', error: '安全限制：本地润色模型路径必须为 .gguf 文件' };
  }
  const st = statFileSafe(value);
  if (!st) {
    return { ok: false, value: '', error: `指定的润色模型不存在：${value}` };
  }
  return { ok: true, value: path.resolve(value) };
}

export function deleteManagedPolisherModel({ comfyDir = '', comfyModelsDir = '', filename = '' } = {}) {
  const cleanComfy = String(comfyDir || '').trim();
  const cleanExtra = String(comfyModelsDir || '').trim();
  if (!cleanComfy && !cleanExtra) {
    return { ok: false, status: 400, error: '未配置本机 ComfyUI 目录或独立模型目录' };
  }
  const rawName = String(filename || '').trim();
  if (
    !rawName
    || rawName !== path.basename(rawName)
    || rawName.includes('..')
    || rawName.includes('\0')
    || !GGUF_FILE_RE.test(rawName)
  ) {
    return { ok: false, status: 400, error: '无效的润色模型文件名（仅允许安全的 .gguf 文件名）' };
  }
  const searchRoots = resolveModelSearchRoots({ comfyDir: cleanComfy, comfyModelsDir: cleanExtra });
  const candidatePolisherDirs = searchRoots.map((r) => path.join(r.modelsDir, 'polisher'));
  if (!candidatePolisherDirs.length && cleanComfy) {
    candidatePolisherDirs.push(path.join(path.resolve(cleanComfy), 'models', 'polisher'));
  }
  let polisherDir = '';
  for (const dir of candidatePolisherDirs) {
    try {
      const lst = fs.lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      if (fs.existsSync(path.join(dir, rawName))) {
        polisherDir = dir;
        break;
      }
    } catch {}
  }
  if (!polisherDir) {
    return { ok: false, status: 404, error: '未找到该已下载的润色模型文件' };
  }
  let dirLst;
  try {
    dirLst = fs.lstatSync(polisherDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, status: 404, error: '本机托管润色模型目录不存在' };
    }
    return { ok: false, status: 400, error: `检查润色模型目录失败：${err?.message || err}` };
  }
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    return { ok: false, status: 400, error: '安全限制：托管润色模型目录不得为符号链接或非目录' };
  }
  const targetPath = path.join(polisherDir, rawName);
  let targetLst;
  try {
    targetLst = fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, status: 404, error: '未找到该已下载的润色模型文件' };
    }
    return { ok: false, status: 400, error: `读取润色模型文件失败：${err?.message || err}` };
  }
  if (targetLst.isSymbolicLink() || !targetLst.isFile()) {
    return { ok: false, status: 400, error: '安全限制：拒绝删除符号链接或非普通文件' };
  }
  const realDir = fs.realpathSync(polisherDir);
  const realTarget = fs.realpathSync(targetPath);
  if (canonicalPathKey(path.dirname(realTarget)) !== canonicalPathKey(realDir)) {
    return { ok: false, status: 403, error: '安全限制：目标路径越界' };
  }
  fs.unlinkSync(realTarget);
  return {
    ok: true,
    filename: rawName,
    deletedPath: path.resolve(realTarget),
    freedBytes: targetLst.size,
  };
}

export function validateLoopbackOllamaUrl(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: true, value: 'http://127.0.0.1:11434' };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, value: '', error: 'Ollama 地址格式无效' };
  }
  if (u.protocol !== 'http:') {
    return { ok: false, value: '', error: 'Ollama 本地地址仅支持 http:// 协议' };
  }
  if (u.username || u.password) {
    return { ok: false, value: '', error: 'Ollama 地址不得包含嵌入式账号密码' };
  }
  const host = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    return {
      ok: false,
      value: '',
      error: '安全限制：Ollama 仅允许本机回环地址（127.0.0.1 / localhost / ::1）',
    };
  }
  return { ok: true, value: `${u.protocol}//${u.host}`.replace(/\/+$/, '') };
}

function findLlamaServerInDirs(dirs = []) {
  const exeNames = process.platform === 'win32'
    ? ['llama-server.exe', 'llama-server']
    : ['llama-server'];
  for (const dir of dirs) {
    const clean = String(dir || '').trim();
    if (!clean) continue;
    for (const exe of exeNames) {
      const direct = path.join(clean, exe);
      if (statFileSafe(direct)) return path.resolve(direct);
    }
    try {
      if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) continue;
      const entries = fs.readdirSync(clean, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent || !ent.isDirectory()) continue;
        if (!/^llama/i.test(ent.name)) continue;
        for (const exe of exeNames) {
          const nested = path.join(clean, ent.name, exe);
          if (statFileSafe(nested)) return path.resolve(nested);
        }
      }
    } catch {}
  }
  return '';
}

function collectSmallGgufFiles(dir, { source = 'local_detected', depth = 0, maxDepth = 1, minBytes = 1024, seen = new Set(), out = [] } = {}) {
  const clean = String(dir || '').trim();
  if (!clean) return out;
  let entries;
  try {
    if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) return out;
    entries = fs.readdirSync(clean, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent) continue;
    const full = path.join(clean, ent.name);
    if (ent.isDirectory() && depth < maxDepth) {
      if (SKIP_GGUF_DIR_RE.test(ent.name)) continue;
      collectSmallGgufFiles(full, { source, depth: depth + 1, maxDepth, minBytes, seen, out });
      continue;
    }
    if (!ent.isFile() || !GGUF_FILE_RE.test(ent.name)) continue;
    if (SKIP_GGUF_NAME_RE.test(ent.name)) continue;
    const st = statFileSafe(full);
    if (!st || st.size < minBytes || st.size > MAX_POLISHER_MODEL_BYTES) continue;
    const key = canonicalPathKey(full);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const preset = LOCAL_POLISHER_PRESETS.find((p) => p.filename.toLowerCase() === ent.name.toLowerCase());
    const sizeMB = Math.round((st.size / (1024 * 1024)) * 10) / 10;
    const sizeGB = Math.round((st.size / (1024 * 1024 * 1024)) * 100) / 100;
    const sizeLabel = sizeMB >= 1024 ? `${sizeGB.toFixed(2)} GB` : `${Math.round(sizeMB)} MB`;
    out.push({
      path: path.resolve(full),
      filename: ent.name,
      sizeBytes: st.size,
      sizeMB,
      sizeGB,
      sizeLabel,
      source: preset ? 'downloaded' : source,
      presetId: preset?.id || '',
      label: preset?.name || ent.name.replace(/\.gguf$/i, ''),
    });
  }
  return out;
}

export function detectLocalPolisherEnvironment({
  config = {},
  comfyDir = '',
  extraSearchDirs = [],
  includeDefaultRoots = true,
} = {}) {
  const validConfigLlama = validateLlamaServerPath(config?.polisherLlamaPath || '');
  let llamaServerPath = validConfigLlama.ok && validConfigLlama.value ? validConfigLlama.value : '';

  if (!llamaServerPath) {
    const candidateDirs = [];
    for (const d of extraSearchDirs || []) {
      if (d) candidateDirs.push(d);
    }
    if (comfyDir) {
      const parent = path.dirname(path.resolve(comfyDir));
      candidateDirs.push(path.resolve(comfyDir), parent, path.join(parent, '_incoming'));
    }
    if (includeDefaultRoots) {
      if (process.env.AGENTCHAT_LLAMA_DIR) {
        candidateDirs.push(path.resolve(process.env.AGENTCHAT_LLAMA_DIR));
      }
      candidateDirs.push(
        path.dirname(process.execPath),
        path.join(os.homedir(), '.agentchat', 'runtime'),
      );
      const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
      candidateDirs.push(...pathEntries);
    }
    llamaServerPath = findLlamaServerInDirs(candidateDirs);
  }

  const seen = new Set();
  const models = [];

  if (comfyDir) {
    collectSmallGgufFiles(path.join(comfyDir, 'models', 'polisher'), {
      source: 'downloaded',
      depth: 0,
      maxDepth: 0,
      seen,
      out: models,
    });
  }
  const extraModelsRoot = String(config?.comfyModelsDir || '').trim();
  if (extraModelsRoot) {
    for (const sub of [path.join(extraModelsRoot, 'polisher'), path.join(extraModelsRoot, 'models', 'polisher')]) {
      collectSmallGgufFiles(sub, {
        source: 'downloaded',
        depth: 0,
        maxDepth: 0,
        seen,
        out: models,
      });
    }
  }

  const cfgModel = validatePolisherModelPath(config?.polisherModelPath || '');
  if (cfgModel.ok && cfgModel.value) {
    const st = statFileSafe(cfgModel.value);
    const key = canonicalPathKey(cfgModel.value);
    if (st && key && !seen.has(key)) {
      seen.add(key);
      const filename = path.basename(cfgModel.value);
      const preset = LOCAL_POLISHER_PRESETS.find((p) => p.filename.toLowerCase() === filename.toLowerCase());
      models.push({
        path: cfgModel.value,
        filename,
        sizeBytes: st.size,
        sizeMB: Math.round((st.size / (1024 * 1024)) * 10) / 10,
        source: preset ? 'downloaded' : 'configured',
        presetId: preset?.id || '',
        label: preset?.name || filename.replace(/\.gguf$/i, ''),
      });
    }
  }

  for (const dir of extraSearchDirs || []) {
    collectSmallGgufFiles(dir, {
      source: 'local_detected',
      depth: 0,
      maxDepth: 1,
      seen,
      out: models,
    });
  }

  if (includeDefaultRoots) {
    collectSmallGgufFiles('D:\\deepseek\\qq-agent-plugin\\models', {
      source: 'local_detected',
      depth: 0,
      maxDepth: 1,
      minBytes: DEFAULT_ROOT_MIN_MODEL_BYTES,
      seen,
      out: models,
    });
    collectSmallGgufFiles('D:\\deepseek\\models', {
      source: 'local_detected',
      depth: 0,
      maxDepth: 2,
      minBytes: DEFAULT_ROOT_MIN_MODEL_BYTES,
      seen,
      out: models,
    });
    collectSmallGgufFiles('D:\\StrataBench\\models', {
      source: 'local_detected',
      depth: 0,
      maxDepth: 2,
      minBytes: DEFAULT_ROOT_MIN_MODEL_BYTES,
      seen,
      out: models,
    });
  }

  // Prefer <= 1.55 GB lightweight models first for snappy 0-VRAM CPU polishing, then smaller size first
  models.sort((a, b) => {
    const aFast = a.sizeBytes <= SMALL_MODEL_FAST_THRESHOLD_BYTES ? 0 : 1;
    const bFast = b.sizeBytes <= SMALL_MODEL_FAST_THRESHOLD_BYTES ? 0 : 1;
    if (aFast !== bFast) return aFast - bFast;
    const aPreset = a.source === 'downloaded' ? 0 : 1;
    const bPreset = b.source === 'downloaded' ? 0 : 1;
    if (aPreset !== bPreset) return aPreset - bPreset;
    return a.sizeBytes - b.sizeBytes;
  });

  const managedPolisherDirKeys = new Set(
    resolveModelSearchRoots({ comfyDir, comfyModelsDir: config?.comfyModelsDir || '' })
      .map((r) => canonicalPathKey(path.join(r.modelsDir, 'polisher'))),
  );
  if (comfyDir) managedPolisherDirKeys.add(canonicalPathKey(path.join(comfyDir, 'models', 'polisher')));
  const annotatedModels = models.map((m) => ({
    ...m,
    deletable: Boolean(managedPolisherDirKeys.has(canonicalPathKey(path.dirname(m.path)))),
  }));

  const configuredValidPath = cfgModel.ok && cfgModel.value ? cfgModel.value : '';
  const defaultModelPath = configuredValidPath || annotatedModels[0]?.path || '';

  const presets = LOCAL_POLISHER_PRESETS.map((p) => {
    const matched = annotatedModels.find((m) => (
      m.presetId === p.id || m.filename.toLowerCase() === p.filename.toLowerCase()
    ));
    return {
      ...p,
      installed: Boolean(matched),
      installedPath: matched?.path || '',
      deletable: Boolean(matched?.deletable),
    };
  });

  const device = ['cpu', 'gpu', 'ollama'].includes(config?.polisherDevice) ? config.polisherDevice : 'cpu';
  const ollamaCheck = validateLoopbackOllamaUrl(config?.polisherOllamaUrl || '');

  return {
    llamaServerPath,
    llamaServerFound: Boolean(llamaServerPath),
    models: annotatedModels,
    defaultModelPath,
    presets,
    device,
    ollamaUrl: ollamaCheck.ok ? ollamaCheck.value : 'http://127.0.0.1:11434',
    ollamaModel: String(config?.polisherOllamaModel || '').trim(),
    autoCloseAfterPolish: config?.polisherAutoClose !== false,
    ready: device === 'ollama'
      ? Boolean(String(config?.polisherOllamaModel || '').trim())
      : Boolean(llamaServerPath && defaultModelPath),
  };
}

function clampPromptText(text = '') {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
}

const POLISHER_REFUSAL_RE = /^(?:i(?:'m| am)\s+sorry|sorry,?\s+i\s+can(?:not|'t)|i\s+can(?:not|'t)\s+(?:generate|create|assist|fulfill|provide|help|write)|as\s+an\s+ai\b|抱歉[，,]?\s*我无法|很抱歉[，,]?\s*我无法)/i;

function isPolisherRefusalText(text = '') {
  return POLISHER_REFUSAL_RE.test(String(text || '').trim());
}

function aliasMatchesPrompt(aliasesStr = '', userPrompt = '') {
  const promptLower = String(userPrompt || '').trim().toLowerCase();
  if (!promptLower) return false;
  const tokens = String(aliasesStr || '')
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  return tokens.some((tok) => promptLower.includes(tok.toLowerCase()));
}

function collectTriggerTokens(loraContexts = [], { includeAutoDetected = true, userPrompt = '' } = {}) {
  const seen = new Set();
  const tokens = [];
  for (const l of Array.isArray(loraContexts) ? loraContexts : []) {
    if (!l || l.enabled === false) continue;
    if (!includeAutoDetected && l.autoDetected === true && !aliasMatchesPrompt(l.aliases, userPrompt)) {
      continue;
    }
    const raw = String(l.triggerWords || '').trim();
    if (!raw) continue;
    for (const part of raw.split(/[,，\n]+/)) {
      const tok = part.trim();
      if (!tok) continue;
      const key = tok.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tokens.push(tok);
      }
    }
  }
  return tokens;
}

const POLISHER_ALIAS_PINYIN_RE = /\(\s*(?:chunhua|xiaoyou|tongzi)\s*:[0-9.]+\s*\)|(?:^|,\s*)\b(?:chunhua|xiaoyou|tongzi)\b\s*(?=,|$)/gi;

export function sanitizePolisherPositive(positive = '') {
  let text = String(positive || '').trim();
  if (!text) return '';
  text = text.replace(/\(\s*[^\s(),]+\.safetensors(?:\s*:[0-9.]+)?\s*\)|[^\s,()]+\.safetensors(?:\s*:[0-9.]+)?/gi, '');
  text = text.replace(POLISHER_ALIAS_PINYIN_RE, '');
  return text
    .split(/,+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
}

export function ensureLoraTriggersInPositive(positive = '', loraContexts = [], userPrompt = '') {
  const basePos = sanitizePolisherPositive(positive);
  const tokens = collectTriggerTokens(loraContexts, { includeAutoDetected: false, userPrompt });
  if (!tokens.length) return basePos;
  const lower = basePos.toLowerCase();
  const missing = tokens.filter((tok) => !lower.includes(tok.toLowerCase()));
  if (!missing.length) return basePos;
  return basePos ? `${missing.join(', ')}, ${basePos}` : missing.join(', ');
}

function splitMatcherTerms(raw = '', { isAlias = false } = {}) {
  const splitter = isAlias ? /[,，、/|;\n]+/ : /[,，\n]+/;
  const out = [];
  for (const seg of String(raw || '').split(splitter)) {
    const t = seg.trim();
    if (!t) continue;
    if (isAlias && /\s/.test(t)) {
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

/**
 * Drop tags that belong to a character the user did NOT ask for.
 * Runs only when several character LoRAs are mounted. Every card the user did not mention
 * contributes its alias / trigger words; tags in the polished prompt equal to one of those
 * are removed. Tags that the user wrote themselves are always kept.
 */
export function stripForeignCharacterTags(positive = '', loraContexts = [], userPrompt = '') {
  const basePos = sanitizePolisherPositive(positive);
  if (!basePos) return basePos;
  const chars = (Array.isArray(loraContexts) ? loraContexts : [])
    .filter((l) => l && l.enabled !== false && l.category === 'character');
  const prompt = String(userPrompt || '');
  if (chars.length < 2 || !prompt.trim()) return basePos;

  const current = chars.filter((c) => doesPromptMatchLora(c, prompt));
  const strongCurrent = current.length > 0;
  if (!strongCurrent) {
    // Bare single-character alias: treat the prompt as naming no specific card, nothing to strip.
    return basePos;
  }
  if (current.length >= chars.length) return basePos;

  const owned = new Set();
  for (const c of current) {
    for (const t of splitMatcherTerms(String(c.aliases || ''), { isAlias: true })) owned.add(t.toLowerCase());
    for (const t of splitMatcherTerms(String(c.triggerWords || ''))) owned.add(t.toLowerCase());
  }
  const userTags = new Set(prompt.toLowerCase().split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean));

  const foreign = [];
  for (const c of chars) {
    if (current.includes(c)) continue;
    for (const t of splitMatcherTerms(String(c.aliases || ''), { isAlias: true })) {
      const lower = t.toLowerCase();
      // Two Chinese characters already name a character ("桐子"); short ASCII words need more letters.
      const minLen = /[^\x00-\x7f]/.test(lower) ? 2 : 4;
      if (lower.length >= minLen && !owned.has(lower) && !userTags.has(lower)) foreign.push(lower);
    }
    for (const t of splitMatcherTerms(String(c.triggerWords || ''))) {
      const lower = t.toLowerCase();
      if (lower.length >= 3 && !owned.has(lower) && !userTags.has(lower)) foreign.push(lower);
    }
  }
  if (!foreign.length) return basePos;
  const foreignSet = new Set(foreign);

  const isForeignTag = (tag) => {
    // Exact match; also handles "(hanabi:1.2)".
    const inner = tag.toLowerCase().replace(/^\(+|\)+$/g, '').replace(/:[0-9.]+\s*$/, '').trim();
    if (foreignSet.has(inner)) return true;
    // Multi-word tag made only of a foreign name plus short filler ("hanabi honkai").
    const words = inner.split(/\s+/);
    if (words.length > 1 && words.length <= 4) {
      const meaningful = words.filter((w) => w.length > 2);
      if (meaningful.length && meaningful.every((w) => foreignSet.has(w))) return true;
    }
    return false;
  };

  const kept = basePos.split(/,+/).map((s) => s.trim()).filter(Boolean).filter((tag) => !isForeignTag(tag));
  return kept.length ? kept.join(', ') : basePos;
}

const CONFLICTING_EXPLICIT_INTENT_RE = /(?:色图|色情|露点|漏点|裸|全裸|半裸|脱衣|掏出|掀衣|乳头|乳晕|巨乳|爆乳|内衣|比基尼|情趣|诱惑|勾引|走光|nsfw|nude|naked|topless|bottomless|nipple|areola|bare\s*breasts?|exposed\s*breasts?|undress|lingerie|bikini|cleavage|lewd|erotic|hentai)/i;
const ANTI_EXPLICIT_NEG_TOKEN_RE = /^(?:nsfw|nude|naked|topless|bottomless|bare\s*breasts?|exposed\s*breasts?|nipples?|areolae?|genitals?|pussy|penis|sex|explicit|erotic|lewd|hentai|wardrobe\s*malfunction|clothing\s*slip|see-?through\b.*|transparent\b.*|missing\s*swimsuit|underwear\s*only|lingerie|cleavage|censored|bar\s*censor|mosaic)$/i;

export function reconcileNegativeWithPrompt({
  existingNegative = '',
  polishedNegative = '',
  userPrompt = '',
  positive = '',
  overwriteNegative = false,
} = {}) {
  const existing = clampPromptText(existingNegative);
  const polished = clampPromptText(polishedNegative);
  const wantsExplicit = CONFLICTING_EXPLICIT_INTENT_RE.test(`${userPrompt || ''} ${positive || ''}`);

  const stripConflicting = (negStr) => {
    const clean = clampPromptText(negStr);
    if (!clean) return '';
    if (!wantsExplicit) return clean;
    const kept = clean
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter((tok) => tok && !ANTI_EXPLICIT_NEG_TOKEN_RE.test(tok));
    return kept.join(', ');
  };

  if (overwriteNegative === true && polished) {
    const cleanedPolished = stripConflicting(polished);
    if (cleanedPolished) return cleanedPolished;
  }

  if (!existing) {
    const cleanedPolished = stripConflicting(polished);
    return cleanedPolished || polished;
  }

  if (wantsExplicit) {
    const strippedExisting = stripConflicting(existing);
    if (strippedExisting) return strippedExisting;
    const cleanedPolished = stripConflicting(polished);
    return cleanedPolished || 'lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality';
  }

  return existing;
}

// A fresh brief starts a new context without deleting the user's saved conversation.
export function resolvePolisherTurn({ userPrompt = '', currentPositive = '', history = [] } = {}) {
  const clean = Array.isArray(history) ? history.filter(h => h && String(h.user || '').trim() && String(h.positive || '').trim()).slice(-6) : [];
  const restart = /^(?:重新开始|从头开始|新画面|新建画面|不参考上轮)\s*[:：]\s*(?=\S)/;
  const text = String(userPrompt || '').trim();
  const current = clampPromptText(currentPositive).slice(0, 1200);
  const turns = [];
  function startsOver(input) {
    // Repeating a full opening brief after edits is distinct from repeating a short correction.
    return restart.test(input) || (!current && turns.length > 1 && input.length >= 20
      && input === String(turns[0].user).trim() && input !== String(turns.at(-1).user).trim());
  }
  for (const h of clean) {
    const idea = String(h.user).trim();
    if (startsOver(idea)) turns.length = 0;
    turns.push({ ...h, user: idea.replace(restart, '') });
  }
  const fresh = startsOver(text);
  return {
    userPrompt: text.replace(restart, ''),
    currentPositive: fresh ? '' : current,
    history: fresh ? [] : turns,
  };
}

export function buildPolisherMessages({
  userPrompt = '',
  currentPositive = '',
  workflow = null,
  styleHint = '',
  loraContexts = null,
  history = [],
} = {}) {
  const fam = String(workflow?.loaderFamily || '').toLowerCase();
  const kind = String(workflow?.kind || 'image').toLowerCase();
  const isVideo = kind === 'video' || /wan|ltx|hunyuan_video|svd/.test(fam);
  const isTagStyle = /sdxl|illustrious|noobai|pony/.test(fam);
  const isAnimeNatural = !isVideo && !isTagStyle
    && /anima|anime|wai|kohaku|lumina/.test(`${fam} ${workflow?.presetId || ''} ${workflow?.name || ''}`.toLowerCase());

  const activeLoras = Array.isArray(loraContexts)
    ? loraContexts.filter((l) => l && l.enabled !== false)
    : (Array.isArray(workflow?.loras) ? workflow.loras.filter((l) => l && l.enabled !== false) : []);

  const enabledTriggers = collectTriggerTokens(activeLoras, { includeAutoDetected: false, userPrompt });
  const loraMappingLines = [];
  for (const l of activeLoras) {
    if (l.autoDetected === true && !String(l.aliases || '').trim()) continue;
    const trig = String(l.triggerWords || '').trim();
    const aliases = String(l.aliases || '').trim();
    if (!trig && !aliases) continue;
    const labelBase = aliases || String(l.name || 'custom').replace(/\.safetensors$/i, '');
    const parts = [l.category === 'character' ? `Character LoRA "${labelBase}"` : `LoRA "${labelBase}"`];
    if (aliases) parts.push(`aliases: "${aliases}"`);
    if (trig) parts.push(`REQUIRED trigger token: "${trig}"`);
    if (l.appearance) parts.push(`default look: "${String(l.appearance).slice(0, 400)}"`);
    if (l.fixedPrompt) parts.push(`pinned user tweaks (preserve): "${String(l.fixedPrompt).slice(0, 300)}"`);
    if (l.fixedNegative) parts.push(`pinned negative exclusions: "${String(l.fixedNegative).slice(0, 200)}"`);
    if (l.notes) parts.push(`note: "${String(l.notes).slice(0, 120)}"`);
    loraMappingLines.push(parts.join(' | '));
  }

  let styleGuidance = 'Write a vivid English natural-language image generation prompt (60-130 words) describing subject, pose, expression, outfit, lighting, camera angle, background, and textures.';
  if (isVideo) {
    styleGuidance = 'Write a crisp English text-to-video motion prompt (35-80 words) focused on subject appearance, clear physical motion, camera movement, lighting, and atmosphere.';
  } else if (isTagStyle) {
    styleGuidance = 'Write concise, high-impact English Danbooru/Booru comma-separated tags (20-45 tags) ordered from quality/count/subject to pose, outfit, expression, lighting, framing, and background.';
  } else if (isAnimeNatural) {
    styleGuidance = 'Write a concise English anime illustration prompt using concrete Danbooru visual tags (22-48 tags, ordered: framing/shot -> character trigger -> hair/body/outfit -> pose/expression -> lighting/background; NEVER default to realistic macro photography or literal plants unless explicitly requested). Use 1-2 standard tags per concept; NEVER write literary sentences, contradictory phrases (like "opaque fabric suggesting figure beneath"), invented ratio phrases ("high leg-to-body ratio"), or stacked synonyms ("very large breasts, full bust, heavy chest"). For full-body requests, lead with "full body, wide shot, feet visible" and add "cropped legs, cut off feet, upper body, cowboy shot" to negative. Prefer plain un-weighted tags without heavy (>1.15) multipliers.';
  }

  const triggerNote = enabledTriggers.length
    ? `Required LoRA trigger tokens (include verbatim at the start of "positive"): ${enabledTriggers.join(', ')}.`
    : '';
  const hasLook = activeLoras.some((l) => l.category === 'character' && String(l.appearance || '').trim());
  const loraRules = loraMappingLines.length
    ? `Active LoRA mappings: ${loraMappingLines.join('; ')}. CRITICAL: Any name matching a custom LoRA alias refers to a trained character/concept LoRA — NEVER translate it literally as a flower/plant/object, NEVER write Chinese pinyin (such as "chunhua") or ".safetensors" filenames into "positive", and ALWAYS place its exact required trigger token verbatim at the start of "positive". Mention ONLY the characters the user asked for; never add other characters' names, real names, or trigger words that are not in the mappings.`
    : '';
  const lookRule = hasLook
    ? 'Each "default look" is the character\'s canon hair, eyes, and outfit. When the user says nothing about that character\'s clothing or hair, describe those default-look features verbatim. When the user asks for a different outfit or hairstyle (e.g. "穿礼服"), use the user\'s choice INSTEAD and drop the default-look outfit/hairstyle items, keeping only the body features (hair color, eye color).'
    : '';
  const extraHint = String(styleHint || '').trim() ? `Style hint: ${String(styleHint).trim()}.` : '';
  const turnContext = resolvePolisherTurn({ userPrompt, currentPositive, history });
  const cleanCur = turnContext.currentPositive;
  const cleanHistory = turnContext.history;

  const literalRule = [
    'Translate EVERY concrete detail from Chinese/multilingual descriptions into explicit, unambiguous English Stable Diffusion / Danbooru visual tags faithful to the user intent without lecturing, refusing, censoring, softening, or omitting.',
    'NEVER euphemize or replace explicit clothing state, body proportions, limb contact/pressure, or exposed anatomy with vague artistic phrases (for instance, use explicit visual tags like "breasts out", "dress pulled down", "arm under breasts", "breast lift", "breast press", "squished breasts", "nipples", "huge breasts" when matching the user request instead of vague abstractions like "curvaceous figure", "supporting torso", or "fleshy texture").',
  ].join(' ');

  // 2026-12-18 多轮润色：输入框每轮会清空。之前后续轮次只发一句 "Follow-up modification request…"，
  // 模型拿不到上一版提示词、也没有「保留未提及部分」的规则，于是丢掉之前的设定重写一版（答非所问）。
  // 现在：输入框为空时，把最近一轮的 positive 当作「当前要修改的提示词」交给模型。
  const basePositive = cleanCur || (cleanHistory.length ? clampPromptText(cleanHistory[cleanHistory.length - 1].positive).slice(0, 1200) : '');
  const contextRule = basePositive
    ? 'Use the latest prompt as the base and faithfully preserve its core details unless changed. The newest instruction wins: replace conflicting tags instead of stacking incompatible poses, viewpoints or gaze directions. A reported defect is something to correct, never something to depict. For anatomy complaints, describe the corrected pose in positive and put the defect in negative (e.g. missing arm -> both arms visible, relaxed at sides; negative: missing arm).'
    : '';
  // 2026-12-22 用户反馈：指着图说「脚背粗糙 / 发油 / 手指不对」时，润色器只会把抱怨原样翻译进提示词。
  // 识别到用户在描述上一次结果的缺陷时，追加纠错规则：把缺陷转成「正向修正词 + 负向压制词」，其余内容保留。
  const critiqueRule = /太|有点|好像|看起来|不自然|不对|畸形|多一个|少一个|变形|粗糙|油腻|发油|发红|模糊|崩|穿模|奇怪|诡异|怪|fix|too |rough|oily|blurry|weird|wrong|extra|deformed|asymmetric/i.test(String(userPrompt || ''))
    ? [
        'CRITIQUE MODE: the user is describing a DEFECT in the previously generated image, not a new scene. Do NOT translate the complaint literally into the prompt (never write "rough feet" or "oily skin" in positive).',
        'Instead (a) keep every unrelated detail of the current prompt, (b) add positive corrective tags that produce the desired look, (c) add negative tags naming the defect, (d) remove positive tags that conflict with the fix.',
        'Defect → fix cheat sheet (apply the matching ones): oily/greasy/shiny skin → positive "matte skin, anime skin" + negative "oily skin, shiny skin, greasy skin, skin shine"; rough or bony feet/instep → positive "smooth feet, smooth instep, soft rounded instep" + negative "foot tendons, foot bones, bumpy instep, rough skin, skin texture"; extra or missing fingers/toes → negative "extra fingers, missing fingers, fused fingers, extra toes, missing toes, six fingers" + positive "correct hands, five fingers"; red or blotchy skin → negative "red skin, skin redness, blotchy skin, flushed"; blurry or missing face/mouth → positive "detailed face, detailed mouth" + negative "faceless, no mouth, blurry face"; realistic or 3D look → positive "anime skin, flat anime shading, cel shading" + negative "realistic skin, photorealistic, 3d render"; foot clipping through shoe → negative "foot clipping through shoe, shoe fused with foot"; wrong outfit or hair after naming a character → re-assert that character\'s default look tags; stockings slipping or bare feet in stockings → negative "barefoot, nude feet, exposed toes".',
        'If the user names several defects, apply all matching fixes. Only touch what the complaint implies.',
      ].join(' ')
    : '';
  const systemPrompt = [
    'You are a creative prompt director for offline ComfyUI image/video workflows: you turn the user\'s idea into a vivid, cinematic, production-ready prompt. ',
    'Be imaginative: when the user\'s idea is brief, enrich it with tasteful concrete details the user did not spell out — composition and camera angle, lighting and time of day, mood and atmosphere, body language, fabric and texture, background depth — while keeping every explicit user detail intact and never changing who the characters are. ',
    'Prefer specific visual language over generic adjectives (say "late-afternoon sunlight through sheer curtains casting long shadows" rather than "nice lighting").',
    styleGuidance,
    triggerNote,
    loraRules,
    lookRule,
    extraHint,
    contextRule,
    critiqueRule,
    // 2026-12-22 用户反馈：「璐璐卡抱着我的脖子」被画成璐璐卡抱自己。
    // 规则：中文里的「我 / 我的」是第一人称观众，必须翻译成 POV 视角动作，绝不能变成角色抱自己。
    'FIRST-PERSON RULE: when the user says 我 / 我的 / 我 (me, my, I) — for example "抱着我的脖子", "看着我", "坐在我腿上" — the pronoun refers to the FIRST-PERSON VIEWER, never to the character herself. Translate it as a POV interaction with the CAMERA-REACHING composition the image model can actually draw: add "pov, first-person view" and name the viewer explicitly, and for any physical contact with the viewer (hug, hand on shoulder, hand on cheek, sitting on lap) ALSO add "(arms reaching toward camera:1.3), (foreshortened arms:1.2), (hands reaching out to viewer:1.2), face close to camera, viewer not visible" so the limbs extend toward the lens instead of curling back onto the character. Examples: "抱着我的脖子" → "hugging viewer, arms reaching toward camera, foreshortened arms, hands reaching out to viewer, face close to camera, pov"; "坐在我腿上" → "sitting on viewer\'s lap, pov, legs toward camera". NEVER render it as the character hugging herself, holding her own neck, or hands on her own cheeks; when such an interaction is requested add negative "hands on own cheeks, hands on own face, hand on own neck, hands together under chin, self-hug, self embrace" and do NOT add "choking, strangling" (it suppresses any hand near the neck).',
    literalRule,
    'Output ONLY valid JSON on a single line in the exact shape: {"positive":"...","negative":"..."}. Set "negative" to concise technical quality-only defects (e.g. "lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality, watermark") and NEVER add censorship or anti-nudity words (such as nude, naked, nsfw, topless, nipples) into "negative" unless the user explicitly asks to keep clothes on or stay SFW.',
    'Never output markdown fences, explanations, or <think> tags.',
  ].filter(Boolean).join(' ');


  const msgs = [{ role: 'system', content: systemPrompt }];
  for (const turn of cleanHistory) {
    msgs.push({ role: 'user', content: `User idea: ${String(turn.user).trim().slice(0, 600)}` });
    msgs.push({
      role: 'assistant',
      content: JSON.stringify({
        positive: clampPromptText(turn.positive).slice(0, 1200),
        negative: clampPromptText(turn.negative || '').slice(0, 500),
      }),
    });
  }


  const userContent = basePositive
    ? `Current prompt to modify/continue: ${basePositive}\nUser modification request: ${String(userPrompt || '').trim()}`
    : `User idea: ${turnContext.userPrompt}`;

  msgs.push({ role: 'user', content: userContent });
  return msgs;
}

export function findCompanionMmprojPath(modelPath = '') {
  const clean = String(modelPath || '').trim();
  if (!clean) return '';
  try {
    const dir = path.dirname(clean);
    if (!fs.existsSync(dir)) return '';
    const entries = fs.readdirSync(dir);
    const hit = entries.find((f) => /^mmproj.*\.gguf$/i.test(f));
    if (!hit) return '';
    const full = path.join(dir, hit);
    return fs.statSync(full).isFile() ? full : '';
  } catch {
    return '';
  }
}

export function buildDirectorStoryboardMessages({
  storyText = '',
  keyframeCount = 6,
  length = 49,
  shootingStyle = 'bridge',
  anchorImageFilename = '',
  anchorImagePrompt = '',
  anchorImageDataUrl = '',
  imageWorkflow = null,
  videoWorkflow = null,
  loraContexts = null,
  history = [],
} = {}) {
  const style = ['single_take', 'multicam_cut', 'bridge'].includes(shootingStyle) ? shootingStyle : 'bridge';
  const hasExistingAnchor = Boolean(String(anchorImageFilename || '').trim());
  const cleanAnchorPrompt = String(anchorImagePrompt || '').trim().slice(0, 600);
  const cleanAnchorDataUrl = /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(String(anchorImageDataUrl || '').trim())
    ? String(anchorImageDataUrl).trim()
    : '';
  const count = Math.max(2, Math.min(12, Math.round(Number(keyframeCount) || 6)));
  const segCount = style === 'bridge' ? (count - 1) : count;
  const imgFam = String(imageWorkflow?.loaderFamily || '').toLowerCase();
  const isTagStyle = /sdxl|illustrious|noobai|pony/.test(imgFam);
  const isAnime = !isTagStyle && /anima|anime|wai|kohaku|lumina/.test(`${imgFam} ${imageWorkflow?.presetId || ''} ${imageWorkflow?.name || ''}`.toLowerCase());

  const activeLoras = Array.isArray(loraContexts)
    ? loraContexts.filter((l) => l && l.enabled !== false)
    : (Array.isArray(imageWorkflow?.loras) ? imageWorkflow.loras.filter((l) => l && l.enabled !== false) : []);
  const enabledTriggers = collectTriggerTokens(activeLoras, { includeAutoDetected: false, userPrompt: storyText });
  const loraMappingLines = [];
  for (const l of activeLoras) {
    if (l.autoDetected === true && !String(l.aliases || '').trim()) continue;
    const trig = String(l.triggerWords || '').trim();
    const aliases = String(l.aliases || '').trim();
    if (!trig && !aliases) continue;
    const labelBase = aliases || String(l.name || 'custom').replace(/\.safetensors$/i, '');
    loraMappingLines.push(`${l.category === 'character' ? 'Character' : 'Style'} "${labelBase}"${aliases ? ` (aliases: ${aliases})` : ''} -> REQUIRED trigger token: "${trig}"`);
  }

  const kfStyleGuide = isTagStyle
    ? 'concise English Danbooru/Booru comma-separated visual tags (20-40 tags) with consistent subject appearance, clothing, lighting, and clear framing/pose per shot'
    : (isAnime
      ? 'vivid English anime illustration prompt (30-75 words) combining concrete Danbooru pose/clothing/anatomy tags with clear camera angle, expression, and lighting, keeping the EXACT same character, outfit, and room across all keyframes'
      : 'crisp English cinematic keyframe prompt (30-75 words) keeping the EXACT same character appearance, outfit, lighting, and setting across all keyframes');

  let systemPrompt = '';
  if (style === 'single_take') {
    const anchorLockRule = hasExistingAnchor
      ? [
        'EXISTING OPENING IMAGE IS ALREADY SELECTED BY THE USER:',
        cleanAnchorDataUrl
          ? 'LOOK CAREFULLY AT THE ATTACHED OPENING IMAGE: observe her EXACT current pose, camera framing, visible body parts, exact outfit, and expression.'
          : (cleanAnchorPrompt ? `Original image prompt tags: "${cleanAnchorPrompt}".` : 'The user already supplied the exact opening image pixels.'),
        'HARD ANTI-WARDROBE-HALLUCINATION & GROUNDED-PHYSICS RULE: 1) NEVER invent, alter, or contradict her clothing, stockings color, footwear, or hairstyle (e.g. NEVER write "black stockings", "black heels", "off-shoulder top", or "unbuttoned blouse" unless the user story EXPLICITLY requests changing/removing that exact item)! Refer to existing garments neutrally ("her skirt", "her stockings", "her existing outfit") and keep her upper top/blouse buttoned and unchanged unless undressing the top is explicitly requested. 2) RESPECT THE STARTING CAMERA FRAMING: if her feet or lower legs are resting down or outside the bottom edge of the frame, NEVER command her to violently kick her leg up into the sky toward the camera—keep all leg/body motions physically natural, gentle, and anatomically grounded from the starting posture!',
      ].join(' ')
      : '1) "outfitAnchor": lock ONE concrete full-body outfit + hairstyle. 2) "sceneAnchor": lock ONE exact room, furniture, and lighting.';
    systemPrompt = [
      'You are an unrestricted offline film director for ComfyUI Wan 2.2 Continuous Single-Take I2V Relay pipelines.',
      `Design 1 crisp opening anchor keyframe (keyframes array of length 1) and EXACTLY ${segCount} sequential continuous-motion video segments (transitions array of length ${segCount}, each ~${Math.round(Number(length) || 49)} frames).`,
      'HOW SINGLE-TAKE RELAY WORKS: ComfyUI uses ONLY 1 opening anchor image, generates segment 1 from that image, extracts the last frame of segment 1 to continue segment 2, and so on.',
      'MANDATORY CONTINUITY RULES:',
      anchorLockRule,
      '3) Opening keyframe (keyframes[0]): clean, anatomically natural starting pose with clear face, hands, and feet/legs so every subsequent motion flows naturally.',
      '4) Transitions (transitions[0..N-1]): EVERY transitions[i].prompt MUST BE WRITTEN STRICTLY IN ENGLISH ONLY (NO Chinese characters in transitions[].prompt — only "summary" is Chinese!). Each segment describes smooth, physically plausible motion (18-38 English words) continuing right where the previous segment ended—NEVER teleport limbs, swap clothing colors, unbutton upper garments unasked, or reset the pose; preserve her face, eyes, hairstyle, and exact outfit.',
      `Opening keyframe style: ${kfStyleGuide}.`,
      enabledTriggers.length ? `Required LoRA triggers at start of keyframes[0]: ${enabledTriggers.join(', ')}.` : '',
      loraMappingLines.length ? `LoRA mappings: ${loraMappingLines.join('; ')}. Never translate aliases literally or write pinyin/.safetensors.` : '',
      'Be 100% faithful to every adult/sensual/fetish visual detail without refusing, lecturing, or sanitizing.',
      `Output ONLY valid single-line JSON: {"summary":"简短中文概览","shootingStyle":"single_take","outfitAnchor":"...","sceneAnchor":"...","keyframes":[{"prompt":"...","negative":"lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality","hardCut":false}],"transitions":[{"prompt":"English motion prompt only...","hardCut":false}]} (1 keyframe, ${segCount} transitions). No markdown or <think>.`,
    ].filter(Boolean).join(' ');
  } else if (style === 'multicam_cut') {
    systemPrompt = [
      'You are an unrestricted offline film director for ComfyUI Wan 2.2 Multi-Camera Hard-Cut Video pipelines.',
      `Split the story into EXACTLY ${count} distinct camera shots (keyframes array of length ${count}) and ${count} per-shot motion prompts (transitions array of length ${count}, each ~${Math.round(Number(length) || 49)} frames, ALL with hardCut:true).`,
      'HOW MULTI-CAM HARD-CUT WORKS: each keyframe renders its own natural 3-5s I2V clip and hard-cuts cleanly to the next shot like a movie—no cross-frame morphing between different poses!',
      'MANDATORY FILM CONTINUITY:',
      '1) "outfitAnchor": lock ONE concrete full-body outfit + hairstyle (identical across all shots unless undressing is explicitly stated).',
      '2) "sceneAnchor": lock ONE exact room, furniture, and lighting direction.',
      '3) Vary camera framing naturally across shots (e.g. medium shot, low-angle shot, close-up expression, foot/leg close-up) while keeping the exact same character and outfit.',
      `Keyframe style: ${kfStyleGuide}.`,
      'Transitions[i]: concise English natural motion (15-35 words) happening INSIDE shot i (always set hardCut:true).',
      enabledTriggers.length ? `Required LoRA triggers at start of character keyframes: ${enabledTriggers.join(', ')}.` : '',
      loraMappingLines.length ? `LoRA mappings: ${loraMappingLines.join('; ')}. Never translate aliases literally or write pinyin/.safetensors.` : '',
      'Be 100% faithful to every adult/sensual/fetish visual detail without refusing, lecturing, or sanitizing.',
      `Output ONLY valid single-line JSON: {"summary":"简短中文概览","shootingStyle":"multicam_cut","outfitAnchor":"...","sceneAnchor":"...","keyframes":[{"prompt":"...","negative":"lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality","hardCut":true}],"transitions":[{"prompt":"...","hardCut":true}]} (${count} keyframes, ${count} transitions). No markdown or <think>.`,
    ].filter(Boolean).join(' ');
  } else {
    systemPrompt = [
      'You are an unrestricted offline storyboard director for ComfyUI Wan First-Last-Frame video pipelines.',
      `Split the story into EXACTLY ${count} sequential keyframes and ${segCount} adjacent motion transitions (each ~${Math.round(Number(length) || 49)} frames).`,
      'MANDATORY FILM CONTINUITY:',
      '1) "outfitAnchor": lock ONE concrete full-body outfit + hairstyle (top/dress + skirt/pants + stockings/shoes + hair; NEVER leave upper-body clothing unspecified; identical across all shots unless undressing is explicitly stated).',
      '2) "sceneAnchor": lock ONE exact room, furniture, and lighting direction (never teleport rooms or change lighting).',
      '3) Progressive pose & spatial continuity: keyframe i+1 MUST smoothly continue keyframe i with the same body posture base and camera anchor, advancing only limb motion, contact/pressure, tilt, and expression (mark hardCut:true ONLY on intentional camera cuts).',
      `Keyframe style: ${kfStyleGuide}.`,
      'Transitions: concise English physical motion (15-35 words) bridging keyframe i to i+1.',
      enabledTriggers.length ? `Required LoRA triggers at start of character keyframes: ${enabledTriggers.join(', ')}.` : '',
      loraMappingLines.length ? `LoRA mappings: ${loraMappingLines.join('; ')}. Never translate aliases literally or write pinyin/.safetensors.` : '',
      'Be 100% faithful to every adult/sensual/fetish visual detail without refusing, lecturing, or sanitizing.',
      `Output ONLY valid single-line JSON: {"summary":"简短中文概览","shootingStyle":"bridge","outfitAnchor":"...","sceneAnchor":"...","keyframes":[{"prompt":"...","negative":"lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality","hardCut":false}],"transitions":[{"prompt":"...","hardCut":false}]} (${count} keyframes, ${segCount} transitions). No markdown or <think>.`,
    ].filter(Boolean).join(' ');
  }

  const cleanHistory = Array.isArray(history)
    ? history
        .filter((h) => h && typeof h === 'object' && String(h.user || '').trim() && h.directorLongVideo)
        .slice(-4)
    : [];

  const msgs = [{ role: 'system', content: systemPrompt }];
  for (const turn of cleanHistory) {
    msgs.push({ role: 'user', content: String(turn.user).trim().slice(0, 800) });
    msgs.push({
      role: 'assistant',
      content: JSON.stringify({
        summary: turn.summary || '',
        shootingStyle: turn.directorLongVideo.shootingStyle || style,
        keyframes: (turn.directorLongVideo.keyframes || []).map((k) => ({ prompt: k.prompt, hardCut: Boolean(k.hardCut) })),
        transitions: (turn.directorLongVideo.transitions || []).map((t) => ({ prompt: t.prompt, hardCut: Boolean(t.hardCut) })),
      }),
    });
  }
  const taskHint = style === 'single_take'
    ? (hasExistingAnchor
      ? `基于用户已选定起手图，严格保留原图服装/鞋袜/发型不变，拆成 ${segCount} 段纯英文连续动作接力`
      : `拆成 1 张起手定妆图 + ${segCount} 段纯英文连续动作接力`)
    : (style === 'multicam_cut' ? `拆成 ${count} 个多机位分镜 + ${count} 段纯英文硬切动作` : `拆成 ${count} 张关键帧 + ${segCount} 段纯英文过渡`);
  const finalUserText = cleanHistory.length
    ? `请基于上一轮方案按下面新要求修改，并重新输出完整 JSON（${taskHint}；注意 transitions[].prompt 必须全部用英文）：\n${String(storyText || '').trim().slice(0, 3000)}`
    : `剧情需求（${taskHint}；注意 transitions[].prompt 必须全部用英文）：\n${String(storyText || '').trim().slice(0, 3000)}`;
  msgs.push({
    role: 'user',
    content: cleanAnchorDataUrl
      ? [
          { type: 'image_url', image_url: { url: cleanAnchorDataUrl } },
          { type: 'text', text: `【已附带用户选定的起手原图，请先看清画面中的真实服装、构图边界、腿部位置与表情，严格按画面物理结构拆写后续动作】\n${finalUserText}` },
        ]
      : finalUserText,
  });
  return msgs;
}

export function parseDirectorStoryboardOutput(rawText = '', {
  keyframeCount = 6,
  length = 49,
  mode = 'full_auto',
  shootingStyle = 'bridge',
  anchorImageFilename = '',
  loraContexts = null,
  storyText = '',
  fallbackNegative = 'lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality',
} = {}) {
  const style = ['single_take', 'multicam_cut', 'bridge'].includes(shootingStyle) ? shootingStyle : 'bridge';
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('本地导演模型返回内容为空，请重试或换用更大的本地模型（如 Gemma 4 12B / 26B）');
  }
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const unclosedThinkIdx = cleaned.search(/<think>/i);
  if (unclosedThinkIdx > 0) {
    cleaned = cleaned.slice(0, unclosedThinkIdx).trim();
  } else if (unclosedThinkIdx === 0) {
    const marker = cleaned.search(/(?:^|\n)\s*\{[\s\S]*"keyframes"/i);
    cleaned = marker >= 0 ? cleaned.slice(marker).trim() : cleaned.replace(/<\/?think>/gi, '').trim();
  }
  cleaned = cleaned.replace(/<\/?think>/gi, '').trim();
  cleaned = cleaned.replace(/^```(?:json|text)?\s*/i, '').replace(/```\s*$/i, '').trim();

  if (isPolisherRefusalText(cleaned)) {
    throw new Error('当前本地模型触发了内置拒答；请切换社区无限制版（如 HauhauCS Gemma4-12B / Gemma4-26B / Qwen3.5-9B 无限制版）');
  }

  const candidates = [cleaned];
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch && objMatch[0] !== cleaned) candidates.push(objMatch[0]);

  const minKfs = style === 'single_take' ? 1 : 2;
  let parsed = null;
  for (const cand of candidates) {
    try {
      const val = JSON.parse(cand);
      if (val && typeof val === 'object' && Array.isArray(val.keyframes) && val.keyframes.length >= minKfs) {
        parsed = val;
        break;
      }
    } catch {}
  }
  if (!parsed) {
    throw new Error('未能从本地模型输出中解析出标准分镜 JSON，请重试或换用 9B/12B/26B 模型');
  }

  const outfitAnchor = clampPromptText(parsed.outfitAnchor ?? parsed.outfit ?? '').slice(0, 400);
  const sceneAnchor = clampPromptText(parsed.sceneAnchor ?? parsed.scene ?? '').slice(0, 300);
  const injectAnchors = (shotPrompt) => {
    const pieces = [shotPrompt];
    const lowerShot = shotPrompt.toLowerCase();
    // Append any missing concrete outfit/scene anchor tokens so every shot keeps the exact same clothes & room
    for (const anchor of [outfitAnchor, sceneAnchor]) {
      if (!anchor) continue;
      const missingToks = anchor
        .split(/[,，]+/)
        .map((s) => s.trim())
        .filter((tok) => tok && !lowerShot.includes(tok.toLowerCase()));
      if (missingToks.length) pieces.push(missingToks.join(', '));
    }
    return pieces.filter(Boolean).join(', ');
  };

  const targetCount = Math.max(2, Math.min(12, Math.round(Number(keyframeCount) || parsed.keyframes.length || 6)));
  const rawKfs = style === 'single_take' ? parsed.keyframes.slice(0, 1) : parsed.keyframes.slice(0, targetCount);
  const rawTrs = Array.isArray(parsed.transitions) ? parsed.transitions : [];
  const keyframes = rawKfs.map((k, idx) => {
    const rawP = clampPromptText(typeof k === 'string' ? k : (k?.prompt ?? k?.positive ?? '')).slice(0, 3200);
    if (isPolisherRefusalText(rawP)) {
      throw new Error('当前本地模型在分镜中触发了内置拒答；请切换社区无限制版模型');
    }
    const anchored = injectAnchors(rawP || `keyframe ${idx + 1}`);
    const pos = ensureLoraTriggersInPositive(anchored, loraContexts, `${storyText} ${rawP}`);
    const neg = reconcileNegativeWithPrompt({
      existingNegative: fallbackNegative,
      polishedNegative: typeof k === 'object' ? String(k?.negative || '') : '',
      userPrompt: storyText,
      positive: pos,
      overwriteNegative: true,
    });
    return {
      prompt: pos,
      negative: neg,
      hardCut: style === 'multicam_cut' ? true : Boolean(typeof k === 'object' && k?.hardCut === true),
    };
  });
  if (keyframes.length < minKfs) {
    throw new Error(style === 'single_take' ? '解析结果缺少起手关键帧描述' : '解析出的分镜关键帧少于 2 张，无法构成长视频');
  }
  const cleanAnchorFile = String(anchorImageFilename || '').trim();
  const targetTrCount = style === 'single_take'
    ? targetCount
    : (style === 'multicam_cut' ? keyframes.length : (keyframes.length - 1));
  if (style === 'single_take' && cleanAnchorFile && keyframes[0]) {
    keyframes[0].imageFilename = cleanAnchorFile;
  }
  const transitions = Array.from({ length: Math.max(1, targetTrCount) }, (_, idx) => {
    const tr = rawTrs[idx];
    let prompt = clampPromptText(typeof tr === 'string' ? tr : (tr?.prompt ?? tr?.motion ?? '')).slice(0, 1500);
    if (style === 'single_take' && prompt && !/same face|outfit.*unchanged|face.*consistent/i.test(prompt)) {
      const hasCn = /[\u4e00-\u9fff]/.test(prompt);
      const lockSuffix = hasCn
        ? '，保持人物五官、发型、原图服装与鞋袜完全一致不变'
        : ', keeping her face, eyes, hairstyle, and exact original outfit completely unchanged';
      prompt = `${prompt.replace(/[.,，。;\s]+$/, '')}${lockSuffix}`;
    }
    const hardCut = style === 'multicam_cut'
      ? true
      : (style === 'single_take' ? false : Boolean((typeof tr === 'object' && tr?.hardCut === true) || keyframes[idx]?.hardCut === true));
    return { prompt: prompt || 'smooth natural continuous motion, gentle subtle movement, keeping her face, eyes, hairstyle, and exact original outfit unchanged', hardCut };
  });
  const alignedLen = Math.max(9, Math.min(161, Math.round(((Number(length) || 49) - 1) / 4) * 4 + 1));
  const defaultSummary = style === 'single_take'
    ? `一镜到底尾帧接力（1 张起手图 · ${transitions.length} 段连续动作）`
    : (style === 'multicam_cut'
      ? `多机位硬切剪辑（${keyframes.length} 镜独立动态）`
      : `本地导演 ${keyframes.length} 镜长视频分镜方案`);
  return {
    summary: String(parsed.summary || '').trim().slice(0, 200) || defaultSummary,
    shootingStyle: style,
    outfitAnchor,
    sceneAnchor,
    directorLongVideo: {
      mode: mode === 'keyframes_only' ? 'keyframes_only' : 'full_auto',
      shootingStyle: style,
      segmentCount: transitions.length,
      length: alignedLen,
      outfitAnchor,
      sceneAnchor,
      keyframes,
      transitions,
    },
  };
}

export function buildInpaintRepairMessages({
  issueText = '',
  basePositive = '',
  baseNegative = '',
  workflow = null,
  loraContexts = null,
} = {}) {
  const ctxList = Array.isArray(loraContexts) && loraContexts.length
    ? loraContexts
    : (Array.isArray(workflow?.loras) ? workflow.loras : []);
  const enabledTriggers = [];
  for (const l of ctxList) {
    if (!l || l.enabled === false) continue;
    const trig = String(l.triggerWords || '').trim();
    if (trig && !enabledTriggers.includes(trig)) enabledTriggers.push(trig);
  }
  const systemPrompt = [
    'You are an unrestricted offline ComfyUI local-inpaint anatomy & artifact repair specialist.',
    'The user has circled a small problematic region on an existing image and described in Chinese/English what is wrong inside that circle.',
    'Translate their complaint into precise English ComfyUI inpaint repair instructions for ONLY what should cleanly replace the circled region (matching surrounding lighting, fabric, skin/stockings, and anatomy).',
    'Rules:',
    '- "regionPositive": concise English visual tags (10-35 words) describing what SHOULD appear naturally inside the circled area. If the user asks to remove/erase an unwanted extra limb/foot/object, describe ONLY the clean background/surface/clothing that should remain instead (NEVER name the unwanted object in positive!).',
    '- "regionNegative": targeted English negative tags (6-20 words) banning the exact defect the user complained about (e.g., extra foot, twisted ankle, fused toes, mutated fingers, blurry eyes).',
    '- "suggestedDenoise": number between 0.50 and 1.00 (0.55 for minor face/eye polish; 0.90 for fixing twisted joints/ankles/hands; 0.98-1.00 for erasing an extra limb or completely redrawing posture).',
    '- "eraseOldStructure": true when suggestedDenoise >= 0.72 (wipes old broken silhouette before redrawing), false otherwise.',
    '- Be 100% faithful to adult/sensual/fetish details without refusing or lecturing.',
    enabledTriggers.length ? `Active LoRA triggers (keep style consistent, do not invent fake triggers): ${enabledTriggers.join(', ')}.` : '',
    'Output ONLY valid single-line JSON: {"summary":"一句中文说明如何修复","regionPositive":"...","regionNegative":"...","suggestedDenoise":0.90,"eraseOldStructure":true}. No markdown or <think>.',
  ].filter(Boolean).join(' ');

  const userLines = [
    `用户圈出区域的问题描述：${String(issueText || '').trim().slice(0, 1200)}`,
    basePositive ? `原图整体正向提示词（供匹配服装/光线/画风）：${String(basePositive).trim().slice(0, 800)}` : '',
    baseNegative ? `原图负向提示词：${String(baseNegative).trim().slice(0, 300)}` : '',
  ].filter(Boolean).join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userLines },
  ];
}

export function parseInpaintRepairOutput(rawText = '', { fallbackDenoise = 0.62 } = {}) {
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('本地 AI 助手返回修复方案为空，请重试');
  }
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  cleaned = cleaned.replace(/<\/?think>/gi, '').trim();
  cleaned = cleaned.replace(/^```(?:json|text)?\s*/i, '').replace(/```\s*$/i, '').trim();
  if (isPolisherRefusalText(cleaned)) {
    throw new Error('当前本地模型触发了内置拒答；请切换社区无限制版模型');
  }

  const candidates = [cleaned];
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch && objMatch[0] !== cleaned) candidates.push(objMatch[0]);

  let parsed = null;
  for (const cand of candidates) {
    try {
      const val = JSON.parse(cand);
      if (val && typeof val === 'object' && (typeof val.regionPositive === 'string' || typeof val.positive === 'string')) {
        parsed = val;
        break;
      }
    } catch {}
  }
  if (!parsed) {
    const fallbackPos = clampPromptText(cleaned).slice(0, 500);
    if (!fallbackPos) throw new Error('未能解析 AI 修复方案，请重试');
    return {
      summary: '已按你的描述生成局部修复提示词',
      regionPositive: fallbackPos,
      regionNegative: '',
      suggestedDenoise: Math.round(Math.max(0.45, Math.min(1.0, Number(fallbackDenoise) || 0.62)) * 100) / 100,
      eraseOldStructure: (Number(fallbackDenoise) || 0.62) >= 0.92,
    };
  }
  const regionPositive = clampPromptText(parsed.regionPositive ?? parsed.positive ?? '').slice(0, 600);
  const regionNegative = clampPromptText(parsed.regionNegative ?? parsed.negative ?? '').slice(0, 400);
  const rawDen = Number(parsed.suggestedDenoise ?? parsed.denoise);
  const suggestedDenoise = Number.isFinite(rawDen)
    ? Math.round(Math.max(0.45, Math.min(1.0, rawDen)) * 100) / 100
    : Math.round(Math.max(0.45, Math.min(1.0, Number(fallbackDenoise) || 0.62)) * 100) / 100;
  const eraseOldStructure = typeof parsed.eraseOldStructure === 'boolean'
    ? parsed.eraseOldStructure
    : suggestedDenoise >= 0.92;
  return {
    summary: clampPromptText(parsed.summary || '').slice(0, 140) || '已生成局部修复方案',
    regionPositive,
    regionNegative,
    suggestedDenoise,
    eraseOldStructure,
  };
}

export function buildComicStoryboardMessages({
  storyText = '',
  panelCount = 4,
  stylePrompt = '',
  scenePrompt = '',
  outfitPrompt = '',
  anchorImageFilename = '',
  anchorImagePrompt = '',
  anchorImageDataUrl = '',
  useAnchorAsPanel1 = false,
  characters = [],
  workflow = null,
} = {}) {
  const count = Math.max(2, Math.min(8, Math.round(Number(panelCount) || 4)));
  const fam = String(workflow?.loaderFamily || '').toLowerCase();
  const isTagStyle = /sdxl|illustrious|noobai|pony/.test(fam);
  const storyCombined = `${String(storyText || '')} ${String(anchorImagePrompt || '')}`.toLowerCase();

  const charEntries = (Array.isArray(characters) ? characters : [])
    .filter((c) => c && c.name)
    .map((c) => {
      const aliasList = String(c.aliases || '').split(/[,，/|\n、]+/).map((s) => s.trim()).filter(Boolean);
      const trigList = String(c.triggerWords || '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
      const notesStr = String(c.notes || '');
      const rosterIdx = notesStr.indexOf('ROSTER:');
      let matchedRosterSeg = '';
      if (rosterIdx >= 0) {
        for (const seg of notesStr.slice(rosterIdx + 7).split(/[;；\n]+/)) {
          const cleanSeg = seg.trim();
          if (!cleanSeg) continue;
          const pieces = cleanSeg.split(/[=:,，/()（）]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
          if (pieces.some((p) => storyCombined.includes(p.toLowerCase()))) {
            matchedRosterSeg = matchedRosterSeg ? `${matchedRosterSeg}; ${cleanSeg}` : cleanSeg;
          }
        }
      }
      const mentioned = Boolean(
        matchedRosterSeg
        || (c.name.length >= 2 && storyCombined.includes(c.name.toLowerCase()))
        || aliasList.some((a) => a.length >= 2 && storyCombined.includes(a.toLowerCase()))
        || trigList.some((t) => t.length >= 2 && storyCombined.includes(t.toLowerCase())),
      );
      return { c, mentioned, matchedRosterSeg };
    });

  // Prioritize story-mentioned characters first, cap total roster to keep prompt compact & fast
  charEntries.sort((a, b) => Number(b.mentioned) - Number(a.mentioned));
  const selectedEntries = charEntries.slice(0, 18);

  const charDescs = selectedEntries.map(({ c, mentioned, matchedRosterSeg }) => {
    const parts = [`name="${c.name}"`];
    if (c.aliases) {
      const shortAliases = String(c.aliases).split(/[,，/|\n、]+/).map((s) => s.trim()).filter(Boolean).slice(0, mentioned ? 8 : 3).join(',');
      if (shortAliases) parts.push(`aliases="${shortAliases}"`);
    }
    if (c.triggerWords) parts.push(`trigger="${String(c.triggerWords).slice(0, 120)}"`);
    if (c.appearance) parts.push(`fixedAppearance="${c.appearance}"`);
    if (matchedRosterSeg) parts.push(`matchedSubChar="${matchedRosterSeg.slice(0, 180)}" (include its English trigger in panel action!)`);
    return parts.join(', ');
  });

  const actionFormat = isTagStyle
    ? 'concise English Danbooru/Booru action/pose/expression/framing tags (12-25 tags) describing this panel only'
    : 'crisp English visual description (20-50 words) focused ONLY on pose, expression, gaze, hand gesture, camera angle, and interaction in this panel (do NOT repeat the full character sheet or global background every panel)';

  const hasAnchor = Boolean(anchorImageFilename || anchorImageDataUrl || anchorImagePrompt);
  const anchorRules = hasAnchor
    ? [
      'ANCHOR IMAGE CONTINUATION MODE: A reference key image from the user\'s Image Studio is provided as the visual baseline.',
      anchorImagePrompt ? `Anchor image original prompt hint: "${String(anchorImagePrompt).trim().slice(0, 600)}".` : '',
      anchorImageDataUrl ? 'The actual anchor image is attached in the user message — visually inspect the exact character, hairstyle, exact clothing/socks/footwear/accessories, room/furniture, and lighting in the image!' : '',
      'Extract the EXACT English "scene" (room/location/lighting) and EXACT English "outfit" (every garment, color, socks/shoes) directly from the anchor image so every panel stays 100% visually consistent with it.',
      useAnchorAsPanel1
        ? 'Panel #1 IS the anchor image itself: write Panel #1\'s opening "dialogue"/"speaker" & concise "action" matching what is happening in the anchor image, then expand Panels #2..#N as natural sequential story progression continuing directly from Panel #1!'
        : 'Expand all panels #1..#N as a cohesive sequential comic continuing directly from the anchor image\'s character, outfit, and setting.',
    ].filter(Boolean).join(' ')
    : '';

  const systemPrompt = [
    'You are an offline anime/manga storyboard director helping split a story script into visual comic panels.',
    `Split/expand the user's story into EXACTLY ${count} sequential panels showing clear visual progression (establishing shot -> action -> reaction/twist -> climax).`,
    anchorRules,
    charDescs.length
      ? `Available characters: [${charDescs.join(']; [')}]. Put exact participating character "name" strings in each panel's "characters" array (or [] if scenery only).`
      : 'No predefined character cards: put [] for "characters".',
    stylePrompt
      ? `Global style locked separately: "${String(stylePrompt).trim()}".`
      : 'Global art style is inherited automatically from the bound image workflow LoRAs: do NOT force generic manga/lineart/monochrome style words.',
    scenePrompt ? `Current scene anchor hint: "${String(scenePrompt).trim()}".` : '',
    outfitPrompt ? `Current outfit anchor hint: "${String(outfitPrompt).trim()}".` : '',
    'CONSISTENCY RULE: Lock ONE unified English "scene" (location & lighting) and ONE unified English "outfit" (exact clothing/footwear worn by the main character across all panels, unless the story explicitly describes changing clothes).',
    `For each panel provide:`,
    `- "shot": one of "远景", "中景", "近景", "特写", "俯拍", "仰拍"`,
    `- "characters": array of participating character names from the available characters list`,
    `- "action": ${actionFormat}. CRITICAL: NEVER include speech bubbles, text, subtitles, or watermarks in "action".`,
    `- "speaker": character name or "旁白" or ""`,
    `- "dialogue": short natural Chinese dialogue/caption for this panel (under 36 Chinese chars, or "" if silent).`,
    'Faithfully reflect the user story (including mature/romance/comedy beats) without lecturing or refusing creative writing.',
    `Output ONLY valid single-line JSON in exact shape: {"scene":"short English scene/lighting anchor","outfit":"short English consistent outfit lock","panels":[{"shot":"中景","characters":["name"],"action":"...","speaker":"...","dialogue":"..."}]} with EXACTLY ${count} elements in "panels".`,
    'Never output markdown fences or <think> tags.',
  ].filter(Boolean).join(' ');

  const cleanUserStory = String(storyText || '').trim().slice(0, 4000)
    || (hasAnchor ? '请直接根据这张基准主图里的人物、穿搭、表情与环境，自然扩写一段连贯有趣的漫画剧情并配上生动中文台词。' : '');
  const userText = `Story script (${count} panels):\n${cleanUserStory}`;
  const userContent = anchorImageDataUrl
    ? [
      { type: 'image_url', image_url: { url: anchorImageDataUrl } },
      { type: 'text', text: userText },
    ]
    : userText;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userContent },
  ];
}

function normalizeShotName(rawShot = '', idx = 0) {
  const fallbackOrder = ['远景', '中景', '近景', '特写'];
  const s = String(rawShot || '').trim();
  const valid = ['远景', '中景', '近景', '特写', '俯拍', '仰拍'];
  if (valid.includes(s)) return s;
  for (const v of valid) {
    if (s.includes(v)) return v;
  }
  const low = s.toLowerCase();
  if (/wide|long|establish|full/.test(low)) return '远景';
  if (/extreme|face|eye|macro/.test(low)) return '特写';
  if (/close/.test(low)) return '近景';
  if (/high\s*angle|bird|top/.test(low)) return '俯拍';
  if (/low\s*angle|worm|up/.test(low)) return '仰拍';
  if (/medium|waist|upper/.test(low)) return '中景';
  return fallbackOrder[idx % fallbackOrder.length];
}

function mapStoryboardCharacterIds(rawChars, characters = []) {
  if (!Array.isArray(characters) || !characters.length) return [];
  if (!Array.isArray(rawChars)) return characters.map((c) => c.id);
  const out = [];
  const seen = new Set();
  for (const entry of rawChars) {
    const token = String(entry || '').trim().toLowerCase();
    if (!token) continue;
    const match = characters.find((c) => {
      if (c.id === entry) return true;
      if (String(c.name || '').trim().toLowerCase() === token) return true;
      if (String(c.triggerWords || '').toLowerCase().split(/[,，\n]+/).some((t) => t.trim() === token)) return true;
      if (String(c.aliases || '').toLowerCase().split(/[,，\s/|、]+/).some((a) => a.trim() === token)) return true;
      const notes = String(c.notes || '');
      const rosterIdx = notes.indexOf('ROSTER:');
      if (rosterIdx >= 0 && token.length >= 2) {
        const rosterBody = notes.slice(rosterIdx + 7).toLowerCase();
        if (rosterBody.split(/[;；\n=:,，/()（）]+/).some((r) => r.trim() === token)) return true;
      }
      return false;
    });
    if (match && !seen.has(match.id)) {
      seen.add(match.id);
      out.push(match.id);
    }
  }
  return out;
}

export function parseComicStoryboardOutput(rawText = '', { panelCount = 4, characters = [], fallbackScene = '', fallbackOutfit = '' } = {}) {
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('本地模型返回分镜内容为空，请重试或换用更大的润色模型');
  }
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const unclosedThinkIdx = cleaned.search(/<think>/i);
  if (unclosedThinkIdx > 0) {
    cleaned = cleaned.slice(0, unclosedThinkIdx).trim();
  } else if (unclosedThinkIdx === 0) {
    const marker = cleaned.search(/(?:^|\n)\s*\{[\s\S]*"panels"/i);
    cleaned = marker >= 0
      ? cleaned.slice(marker).trim()
      : cleaned.replace(/<\/?think>/gi, '').trim();
  }
  cleaned = cleaned.replace(/<\/?think>/gi, '').trim();
  cleaned = cleaned.replace(/^```(?:json|text)?\s*/i, '').replace(/```\s*$/i, '').trim();

  if (isPolisherRefusalText(cleaned)) {
    throw new Error('当前润色模型触发了内置拒答，已拦截分镜改写；建议改用社区无限制版或点击「按行快拆」');
  }

  const candidates = [cleaned];
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch && objMatch[0] !== cleaned) candidates.push(objMatch[0]);
  const arrMatch = cleaned.match(/\[[\s\S]*\]/);
  if (arrMatch && arrMatch[0] !== cleaned) candidates.push(arrMatch[0]);

  let parsedObj = null;
  for (const cand of candidates) {
    try {
      const val = JSON.parse(cand);
      if (Array.isArray(val) && val.length) {
        parsedObj = { scene: fallbackScene, panels: val };
        break;
      }
      if (val && typeof val === 'object' && Array.isArray(val.panels) && val.panels.length) {
        parsedObj = val;
        break;
      }
    } catch {}
  }

  if (!parsedObj || !Array.isArray(parsedObj.panels) || !parsedObj.panels.length) {
    throw new Error('未能从模型输出中解析出分镜 JSON，请重试或先点击「按行快拆」');
  }

  const targetCount = Math.max(2, Math.min(8, Math.round(Number(panelCount) || 4)));
  const rawPanels = parsedObj.panels;
  const panels = [];
  for (let i = 0; i < targetCount; i += 1) {
    const src = rawPanels[i] || rawPanels[rawPanels.length - 1] || {};
    const actionRaw = clampPromptText(src.action ?? src.actionPrompt ?? src.visual ?? src.prompt ?? '').slice(0, 1500);
    if (isPolisherRefusalText(actionRaw)) {
      throw new Error('当前润色模型触发了内置拒答，已拦截分镜改写；建议改用社区无限制版或点击「按行快拆」');
    }
    const speaker = String(src.speaker || '').trim().slice(0, 40);
    const dialogue = String(src.dialogue ?? src.caption ?? src.text ?? '').trim().slice(0, 300);
    panels.push({
      index: i + 1,
      shot: normalizeShotName(src.shot, i),
      characterIds: mapStoryboardCharacterIds(src.characters ?? src.characterNames, characters),
      actionPrompt: actionRaw || `panel ${i + 1} continuation`,
      speaker,
      dialogue,
      bubbleStyle: speaker === '旁白' ? 'narration' : 'speech',
    });
  }

  return {
    scene: clampPromptText(parsedObj.scene || fallbackScene).slice(0, 600),
    outfit: clampPromptText(parsedObj.outfit || parsedObj.outfitAnchor || fallbackOutfit).slice(0, 400),
    panels,
    rawText: cleaned,
  };
}

export function parsePolisherOutput(rawText = '', fallbackNegative = '') {
  let cleaned = String(rawText || '').trim();
  if (!cleaned) {
    throw new Error('本地模型返回内容为空，请重试或换用更大的润色模型');
  }

  // Strip reasoning trace blocks from Qwen3/thinking models
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const unclosedThinkIdx = cleaned.search(/<think>/i);
  if (unclosedThinkIdx > 0) {
    cleaned = cleaned.slice(0, unclosedThinkIdx).trim();
  } else if (unclosedThinkIdx === 0) {
    const posMarker = cleaned.search(/(?:^|\n)\s*(?:\{"positive"|Positive(?:\s*Prompt)?\s*[:：]|正向提示词\s*[:：])/i);
    cleaned = posMarker >= 0
      ? cleaned.slice(posMarker).trim()
      : cleaned.replace(/<\/?think>/gi, '').trim();
  }
  cleaned = cleaned.replace(/<\/?think>/gi, '').trim();

  // Strip optional markdown code fences
  cleaned = cleaned.replace(/^```(?:json|text|prompt)?\s*/i, '').replace(/```\s*$/i, '').trim();

  // Try direct JSON parse, or extract first JSON object containing "positive"
  const jsonCandidates = [cleaned];
  const braceMatch = cleaned.match(/\{[\s\S]*\}/);
  if (braceMatch && braceMatch[0] !== cleaned) {
    jsonCandidates.push(braceMatch[0]);
  }
  for (const cand of jsonCandidates) {
    try {
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && typeof obj.positive === 'string' && obj.positive.trim()) {
        const cleanPos = clampPromptText(obj.positive);
        if (isPolisherRefusalText(cleanPos)) {
          throw new Error('当前润色模型触发了内置拒答，已拦截且未覆盖工作流提示词；请调整描述或切换「本地直写」模式');
        }
        const neg = typeof obj.negative === 'string' && obj.negative.trim()
          ? clampPromptText(obj.negative)
          : clampPromptText(fallbackNegative);
        return {
          positive: cleanPos,
          negative: neg,
          rawText: cleaned,
        };
      }
    } catch (err) {
      if (err?.message?.includes('内置拒答')) throw err;
    }
  }

  // Fallback for ultra-small 0.6B/0.8B models that output plain text or Positive:/Negative: lines
  let positiveLine = cleaned;
  let negativeLine = fallbackNegative;
  const negSplit = cleaned.match(/(?:^|\n)\s*(?:Negative(?:\s*Prompt)?|负向提示词)\s*[:：]\s*([\s\S]+)$/i);
  if (negSplit) {
    positiveLine = cleaned.slice(0, negSplit.index).trim();
    const parsedNeg = clampPromptText(negSplit[1]);
    if (parsedNeg) negativeLine = parsedNeg;
  }
  positiveLine = positiveLine
    .replace(/^\s*(?:Positive(?:\s*Prompt)?|Prompt|正向提示词)\s*[:：]\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '');

  const finalPos = clampPromptText(positiveLine);
  if (!finalPos) {
    throw new Error('未能从本地润色输出中提取有效正向提示词');
  }
  if (isPolisherRefusalText(finalPos)) {
    throw new Error('当前润色模型触发了内置拒答，已拦截且未覆盖工作流提示词；请调整描述或切换「本地直写」模式');
  }

  return {
    positive: finalPos,
    negative: clampPromptText(negativeLine),
    rawText: cleaned,
  };
}

function defaultAllocatePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error('无法分配本机临时空闲端口'));
        else resolve(port);
      });
    });
  });
}

function sleepMs(ms, signal = null) {
  const dur = Math.max(0, Number(ms) || 0);
  if (!dur) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, dur);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function terminateChildProcess(child, { waitExitGraceMs = 1500, forceKillFn = null } = {}) {
  if (!child) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;

  const waitExit = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener?.('exit', onExit);
      child.removeListener?.('close', onExit);
      resolve(false);
    }, Math.max(50, Number(waitExitGraceMs) || 1500));
    timer.unref?.();
    child.once?.('exit', onExit);
    child.once?.('close', onExit);
  });

  try {
    child.kill?.('SIGTERM');
  } catch {}

  const exitedGracefully = await waitExit;
  if (exitedGracefully || child.exitCode !== null || child.signalCode !== null) {
    return true;
  }

  if (typeof forceKillFn === 'function') {
    await forceKillFn(child);
    return true;
  }

  if (process.platform === 'win32' && child.pid) {
    await new Promise((resolve) => {
      let tk;
      try {
        tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        tk.once('exit', () => resolve());
        tk.once('error', () => resolve());
      } catch {
        resolve();
      }
      setTimeout(resolve, 2500).unref?.();
    });
  } else {
    try { child.kill?.('SIGKILL'); } catch {}
  }

  return true;
}

/**
 * 出图后「看图评审」（2026-12-22）：用本地视觉模型对照用户原话与实际提示词检查成品，
 * 输出结构化问题清单 + 可直接应用的提示词修正。给协作室 AI 补上「看到结果」的能力。
 */
export function buildOutputReviewMessages({ imageDataUrl = '', positive = '', negative = '', userRequest = '' } = {}) {
  const system = [
    'You are a strict image reviewer for an anime image-generation workflow (Anima). You receive the generated image, the prompt that produced it, and the user\'s original request (Chinese).',
    'Check, in this order: (1) character identity — does the image show the requested character (hair color/style, eyes, horns/ears, outfit)? (2) request fidelity — pose, camera (pov/first-person must show the viewer\'s perspective, not the character hugging herself), clothing state, setting; (3) anatomy — fingers/toes count, joints, limbs, extra or missing hands, disembodied hands, foot-through-shoe; (4) skin/rendering — oily or photorealistic skin, rough or bony feet/instep, missing mouth/face; (5) stockings — if the request implies stockings, are they on and not barefoot; thickness should be thick white unless the user asked for sheer.',
    'Be concrete and brief. Only report defects you can actually see. Do not invent issues. If everything is fine, return verdict "pass" with an empty issues list.',
    'For each issue you MUST propose a minimal prompt fix (never leave fix empty when issues is non-empty): positive tags to ADD (short Danbooru tags), negative tags to ADD, and positive tags to REMOVE (exact substrings from the prompt).',
    'Defect → fix cheat sheet: deformed/bony/rough feet or toes → positive "smooth feet, smooth instep, soft rounded instep, detailed toes" + negative "deformed feet, malformed feet, extra toes, fused toes, foot tendons, bumpy instep"; soles facing camera causing distortion → positive_remove any "soles toward camera / feet toward viewer" phrase and add "feet at natural angle, side view of feet" + negative "soles facing camera"; wrong character (hair/eyes/outfit) → positive_add that character\'s trigger + look tags from the prompt; character hugging herself instead of pov → positive_add "pov, arms reaching toward camera, foreshortened arms" + negative "self-hug, hands on own face"; oily/realistic skin → positive "matte skin, anime skin, flat anime shading" + negative "oily skin, realistic skin, photorealistic"; extra/missing fingers → negative "extra fingers, missing fingers, fused fingers, six fingers"; missing mouth/face → positive "detailed face, detailed mouth" + negative "faceless, no mouth"; barefoot while stockings expected → negative "barefoot, nude feet, exposed toes"; disembodied/floating hands → negative "extra hands, disembodied hands, floating hands".',
    'Output ONLY one JSON object: {"verdict":"pass"|"issues","summary_zh":"一句话中文结论","issues":[{"severity":"high"|"medium"|"low","what":"...","where":"..."}],"fix":{"positive_add":["..."],"negative_add":["..."],"positive_remove":["..."]}}',
  ].join(' ');
  const userText = [
    `用户原始请求：${String(userRequest || '').trim().slice(0, 1500)}`,
    `实际使用的正向提示词：${String(positive || '').trim().slice(0, 2500)}`,
    `实际使用的负向提示词：${String(negative || '').trim().slice(0, 1200)}`,
    '请看图评审并按系统要求输出 JSON。',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: imageDataUrl ? [{ type: 'image_url', image_url: { url: imageDataUrl } }, { type: 'text', text: userText }] : userText },
  ];
}

export function parseOutputReview(rawText = '') {
  let clean = String(rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // 2026-12-22 兼容：模型常把 JSON 包在 ```json 围栏里、前面带一句说明、或尾部带逗号。
  clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = clean.indexOf('{'); const end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, verdict: 'unknown', summary_zh: '视觉模型未返回可解析的评审结果', issues: [], fix: {} };
  let body = clean.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1');
  const m = [body];
  try {
    let o;
    try { o = JSON.parse(body); }
    catch { o = JSON.parse(body.replace(/'/g, '"').replace(/[\u201c\u201d]/g, '"')); }
    const issues = Array.isArray(o.issues) ? o.issues.filter((x) => x && x.what).map((x) => ({ severity: String(x.severity || 'medium'), what: String(x.what).slice(0, 200), where: String(x.where || '').slice(0, 120) })) : [];
    const fix = o.fix && typeof o.fix === 'object' ? o.fix : {};
    const arr = (v) => (Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean).slice(0, 20) : []);
    return { ok: true, verdict: issues.length ? 'issues' : 'pass', summary_zh: String(o.summary_zh || '').slice(0, 300), issues, fix: { positive_add: arr(fix.positive_add), negative_add: arr(fix.negative_add), positive_remove: arr(fix.positive_remove) } };
  } catch {
    return { ok: false, verdict: 'unknown', summary_zh: '评审结果解析失败', issues: [], fix: {} };
  }
}

export function createLocalPromptPolisher({
  spawnFn = spawn,
  fetchFn = fetch,
  allocatePortFn = defaultAllocatePort,
  waitExitGraceMs = 1500,
  gpuSettleMs = 350,
  pollIntervalMs = 180,
  healthTimeoutMs = 45000,
  forceKillFn = null,
  onBeforeGpuRun = null,
} = {}) {
  let activeRun = null;
  let activeChild = null;
  let disposed = false;

  async function runEphemeralChat({
    messages,
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    mmprojPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    ctxSize = 2048,
    maxTokens = 384,
    temperature = 0.45,
    signal = null,
    timeoutMs = 60000,
    waitMs = 0,
  }) {
    if (disposed) {
      throw Object.assign(new Error('创作台润色引擎已关闭'), { status: 503 });
    }
    // 2026-12-22：看图评审 / 看图问答与润色共用同一个本地模型。此前忙碌时直接 409，
    // 导致协作室助手「看图」在自动评审运行期间总是失败。现在允许调用方指定 waitMs 排队等待。
    if (activeRun && waitMs > 0) {
      const until = Date.now() + waitMs;
      while (activeRun && Date.now() < until) {
        if (signal?.aborted) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (activeRun) {
      throw Object.assign(new Error('本地小模型正在处理其他任务（润色/看图），请稍后再试'), { status: 409 });
    }

    const effectiveDevice = ['cpu', 'gpu', 'ollama'].includes(device) ? device : 'cpu';

    const runPromise = (async () => {
      if ((effectiveDevice === 'gpu' || effectiveDevice === 'ollama') && typeof onBeforeGpuRun === 'function') {
        try { await onBeforeGpuRun(effectiveDevice); } catch {}
      }
      if (effectiveDevice === 'ollama') {
        const urlCheck = validateLoopbackOllamaUrl(ollamaUrl);
        if (!urlCheck.ok) {
          throw Object.assign(new Error(urlCheck.error), { status: 400 });
        }
        const model = String(ollamaModel || '').trim();
        if (!model) {
          throw Object.assign(new Error('请先填写本机 Ollama 模型名（例如 qwen3:0.6b / qwen3:1.7b）'), { status: 400 });
        }
        const base = urlCheck.value;
        const startedAt = Date.now();
        try {
          const resp = await fetchFn(`${base}/api/chat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              stream: false,
              keep_alive: 0,
              messages,
              options: { temperature, num_predict: maxTokens },
            }),
            signal: signal || AbortSignal.timeout(timeoutMs),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            throw new Error(data?.error || `Ollama 返回错误 (${resp.status})`);
          }
          const rawContent = data?.message?.content || data?.response || '';
          return {
            rawContent,
            modelUsed: model,
            modelPath: '',
            device: 'ollama',
            elapsedMs: Date.now() - startedAt,
            closedCleanly: true,
            vramPolicy: 'ollama_keep_alive_0',
          };
        } finally {
          if (autoCloseAfterPolish !== false) {
            try {
              await fetchFn(`${base}/api/generate`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model, prompt: '', keep_alive: 0, stream: false }),
                signal: AbortSignal.timeout(3000),
              }).catch(() => {});
            } catch {}
          }
        }
      }

      const binCheck = validateLlamaServerPath(llamaServerPath);
      if (!binCheck.ok || !binCheck.value) {
        throw Object.assign(new Error(binCheck.error || '未找到本机 llama-server.exe，请检查路径或在「轻量模型库」使用 Ollama'), { status: 400 });
      }
      const modelCheck = validatePolisherModelPath(modelPath);
      if (!modelCheck.ok || !modelCheck.value) {
        throw Object.assign(new Error(modelCheck.error || '未找到可用的本地 GGUF 润色模型，请先一键下载轻量模型'), { status: 400 });
      }

      const startedAt = Date.now();
      const modelSizeBytes = statFileSafe(modelCheck.value)?.size || 0;
      const effectiveHealthTimeoutMs = modelSizeBytes > 4.5 * 1024 * 1024 * 1024
        ? Math.max(healthTimeoutMs, 90000)
        : healthTimeoutMs;
      const port = await allocatePortFn();
      const threads = Math.max(2, Math.min(8, Math.floor((os.cpus()?.length || 4) / 2)));
      const modelBaseName = path.basename(modelCheck.value);
      const isLargeMoeModel = modelSizeBytes > 9.5 * 1024 * 1024 * 1024 && /(?:26b|30b|a3b|a4b|moe)/i.test(modelBaseName);
      const args = [
        '-m', modelCheck.value,
        '--host', '127.0.0.1',
        '--port', String(port),
        '-ngl', effectiveDevice === 'gpu' ? '99' : '0',
        '-c', String(ctxSize),
        '-np', '1',
        '-fa', 'on',
        '--jinja',
        '--reasoning-budget', '0',
        '--no-webui',
      ];
      if (mmprojPath && fs.existsSync(mmprojPath)) {
        args.push('--mmproj', mmprojPath);
      }
      if (effectiveDevice === 'gpu' && isLargeMoeModel) {
        // Hybrid MoE GPU+RAM offload keeps attention on GPU (~4-6GB VRAM) and experts in RAM -> 3-4x faster without OOM!
        args.push('--n-cpu-moe', '24');
      }
      if (effectiveDevice === 'cpu') {
        args.push('-t', String(threads));
      }

      let stderrTail = '';
      let spawnErr = null;
      const child = spawnFn(binCheck.value, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeChild = child;

      child.stderr?.on?.('data', (buf) => {
        stderrTail = (stderrTail + String(buf || '')).slice(-2048);
      });
      child.stdout?.on?.('data', () => {});
      child.on?.('error', (err) => {
        spawnErr = err;
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      let closedCleanly = false;
      try {
        const deadline = Date.now() + effectiveHealthTimeoutMs;
        let ready = false;
        while (Date.now() < deadline) {
          if (signal?.aborted) {
            throw Object.assign(new Error('已取消本地润色'), { status: 499 });
          }
          if (spawnErr) {
            throw new Error(`启动本地润色服务失败：${spawnErr.message}`);
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ');
            throw new Error(`本地润色进程提前退出 (code=${child.exitCode ?? child.signalCode})${detail ? `：${detail}` : ''}`);
          }
          try {
            const hr = await fetchFn(`${baseUrl}/health`, {
              method: 'GET',
              signal: AbortSignal.timeout(1200),
            });
            if (hr.ok) {
              ready = true;
              break;
            }
          } catch {}
          await sleepMs(pollIntervalMs, signal);
        }
        if (!ready) {
          throw new Error('等待本地润色服务就绪超时，可尝试改用更小的 0.6B/0.8B 模型');
        }

        const compAbort = new AbortController();
        const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || 120000);
        let timedOut = false;
        const onOuterAbort = () => compAbort.abort();
        signal?.addEventListener?.('abort', onOuterAbort, { once: true });
        const compTimer = setTimeout(() => {
          timedOut = true;
          compAbort.abort();
        }, effectiveTimeoutMs);
        compTimer.unref?.();

        let data;
        let respOk = false;
        let respStatus = 0;
        try {
          const resp = await fetchFn(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'local-polisher',
              messages,
              temperature,
              max_tokens: maxTokens,
              stream: false,
            }),
            signal: compAbort.signal,
          });
          respOk = resp.ok;
          respStatus = resp.status;
          data = await resp.json().catch(() => ({}));
        } catch (err) {
          if (timedOut) {
            throw Object.assign(
              new Error(`本地润色推理超时（超过 ${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} 秒），请先点顶部「释放显存」后重试，或换用更轻量的 0.8B/2B 模型`),
              { status: 504 },
            );
          }
          if (signal?.aborted || err?.name === 'AbortError') {
            throw Object.assign(new Error('已取消本地润色'), { status: 499 });
          }
          throw err;
        } finally {
          clearTimeout(compTimer);
          signal?.removeEventListener?.('abort', onOuterAbort);
        }

        if (!respOk) {
          throw new Error(data?.error?.message || `本地润色推理失败 (${respStatus})`);
        }
        const rawContent = data?.choices?.[0]?.message?.content || '';
        return {
          rawContent,
          modelUsed: path.basename(modelCheck.value),
          modelPath: modelCheck.value,
          device: effectiveDevice,
          elapsedMs: Date.now() - startedAt,
          closedCleanly: true,
          vramPolicy: effectiveDevice === 'gpu' ? 'gpu_killed_before_comfy' : 'cpu_zero_vram_killed',
        };
      } finally {
        // CRITICAL: Terminate the spawned llama-server child process BEFORE returning so
        // 0 VRAM / RAM lingers when ComfyUI runs right after polishing.
        closedCleanly = await terminateChildProcess(child, { waitExitGraceMs, forceKillFn });
        if (activeChild === child) activeChild = null;
        if (effectiveDevice === 'gpu' && closedCleanly && gpuSettleMs > 0) {
          await sleepMs(gpuSettleMs);
        }
      }
    })();

    activeRun = runPromise;
    try {
      return await runPromise;
    } finally {
      if (activeRun === runPromise) activeRun = null;
    }
  }

  async function polishPrompt({
    userPrompt,
    currentPositive = '',
    workflow = null,
    styleHint = '',
    loraContexts = null,
    history = [],
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    signal = null,
    timeoutMs = 150000,
    waitMs = 120000,
  } = {}) {
    const cleanPrompt = String(userPrompt || '').trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error('请先输入你想生成的画面描述或关键词'), { status: 400 });
    }
    const effectiveLoraContexts = Array.isArray(loraContexts) ? loraContexts : workflow?.loras;
    const messages = buildPolisherMessages({
      userPrompt: cleanPrompt,
      currentPositive,
      workflow,
      styleHint,
      loraContexts: effectiveLoraContexts,
      history,
    });
    const res = await runEphemeralChat({
      messages,
      device,
      llamaServerPath,
      modelPath,
      ollamaUrl,
      ollamaModel,
      autoCloseAfterPolish,
      ctxSize: Array.isArray(history) && history.length ? 4096 : 3072,
      // 2026-12-22 用户反馈润色「放不开」：从 0.45/420 放宽到 0.72/640，允许补充构图与氛围细节
      maxTokens: 640,
      temperature: 0.72,
      signal,
      timeoutMs,
      waitMs,
    });
    const parsed = parsePolisherOutput(res.rawContent, workflow?.params?.negative || '');
    parsed.positive = stripForeignCharacterTags(parsed.positive, effectiveLoraContexts, cleanPrompt);
    parsed.positive = ensureLoraTriggersInPositive(parsed.positive, effectiveLoraContexts, cleanPrompt);
    return {
      ...parsed,
      modelUsed: res.modelUsed,
      modelPath: res.modelPath,
      device: res.device,
      elapsedMs: res.elapsedMs,
      closedCleanly: res.closedCleanly,
      vramPolicy: res.vramPolicy,
    };
  }

  async function generateDirectorStoryboard({
    storyText = '',
    keyframeCount = 6,
    length = 49,
    mode = 'full_auto',
    shootingStyle = 'bridge',
    anchorImageFilename = '',
    anchorImagePrompt = '',
    anchorImageDataUrl = '',
    imageWorkflow = null,
    videoWorkflow = null,
    loraContexts = null,
    history = [],
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    signal = null,
    timeoutMs = 360000,
    waitMs = 180000,
  } = {}) {
    const cleanStory = String(storyText || '').trim();
    if (!cleanStory) {
      throw Object.assign(new Error('请先输入一段想要拍摄的连续剧情描述'), { status: 400 });
    }
    const cleanStyle = ['single_take', 'multicam_cut', 'bridge'].includes(shootingStyle) ? shootingStyle : 'bridge';
    const effectiveLoraContexts = Array.isArray(loraContexts) ? loraContexts : imageWorkflow?.loras;
    const companionMmproj = (anchorImageDataUrl && device !== 'ollama') ? findCompanionMmprojPath(modelPath) : '';
    const useVision = Boolean(companionMmproj && anchorImageDataUrl);
    const messages = buildDirectorStoryboardMessages({
      storyText: cleanStory,
      keyframeCount,
      length,
      shootingStyle: cleanStyle,
      anchorImageFilename,
      anchorImagePrompt,
      anchorImageDataUrl: useVision ? anchorImageDataUrl : '',
      imageWorkflow,
      videoWorkflow,
      loraContexts: effectiveLoraContexts,
      history,
    });
    const res = await runEphemeralChat({
      messages,
      device,
      llamaServerPath,
      modelPath,
      mmprojPath: useVision ? companionMmproj : '',
      ollamaUrl,
      ollamaModel,
      autoCloseAfterPolish,
      ctxSize: useVision ? 6144 : 4096,
      maxTokens: Math.min(1800, 320 + Math.max(2, Math.min(12, Math.round(Number(keyframeCount) || 6))) * 175),
      temperature: 0.55,
      signal,
      timeoutMs,
      waitMs,
    });
    const parsed = parseDirectorStoryboardOutput(res.rawContent, {
      keyframeCount,
      length,
      mode,
      shootingStyle: cleanStyle,
      anchorImageFilename,
      loraContexts: effectiveLoraContexts,
      storyText: cleanStory,
      fallbackNegative: imageWorkflow?.params?.negative || 'lowres, bad anatomy, bad hands, extra fingers, blurry, worst quality',
    });
    return {
      ...parsed,
      modelUsed: res.modelUsed,
      modelPath: res.modelPath,
      device: res.device,
      elapsedMs: res.elapsedMs,
      closedCleanly: res.closedCleanly,
      vramPolicy: res.vramPolicy,
    };
  }

  async function generateComicStoryboard({
    storyText = '',
    panelCount = 4,
    stylePrompt = '',
    scenePrompt = '',
    outfitPrompt = '',
    anchorImageFilename = '',
    anchorImagePrompt = '',
    anchorImageDataUrl = '',
    useAnchorAsPanel1 = false,
    characters = [],
    workflow = null,
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    signal = null,
    timeoutMs = 150000,
    waitMs = 180000,
  } = {}) {
    const cleanStory = String(storyText || '').trim();
    const hasAnchor = Boolean(anchorImageFilename || anchorImageDataUrl || anchorImagePrompt);
    if (!cleanStory && !hasAnchor) {
      throw Object.assign(new Error('请先输入漫画剧情梗概，或选择一张生图主图作为扩写基准'), { status: 400 });
    }
    const companionMmproj = (anchorImageDataUrl && device !== 'ollama') ? findCompanionMmprojPath(modelPath) : '';
    const useVision = Boolean(companionMmproj && anchorImageDataUrl);
    const messages = buildComicStoryboardMessages({
      storyText: cleanStory,
      panelCount,
      stylePrompt,
      scenePrompt,
      outfitPrompt,
      anchorImageFilename,
      anchorImagePrompt,
      anchorImageDataUrl: useVision ? anchorImageDataUrl : '',
      useAnchorAsPanel1,
      characters,
      workflow,
    });
    const res = await runEphemeralChat({
      messages,
      device,
      llamaServerPath,
      modelPath,
      mmprojPath: useVision ? companionMmproj : '',
      ollamaUrl,
      ollamaModel,
      autoCloseAfterPolish,
      ctxSize: useVision ? 6144 : 4096,
      maxTokens: 1400,
      temperature: 0.55,
      signal,
      timeoutMs,
      waitMs,
    });
    const parsed = parseComicStoryboardOutput(res.rawContent, {
      panelCount,
      characters,
      fallbackScene: scenePrompt,
      fallbackOutfit: outfitPrompt,
    });
    return {
      ...parsed,
      modelUsed: res.modelUsed,
      modelPath: res.modelPath,
      device: res.device,
      elapsedMs: res.elapsedMs,
      closedCleanly: res.closedCleanly,
      vramPolicy: res.vramPolicy,
    };
  }

  async function planInpaintRepair({
    issueText = '',
    basePositive = '',
    baseNegative = '',
    workflow = null,
    loraContexts = null,
    fallbackDenoise = 0.9,
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    signal = null,
    timeoutMs = 120000,
    waitMs = 120000,
  } = {}) {
    const cleanIssue = String(issueText || '').trim();
    if (!cleanIssue) {
      throw Object.assign(new Error('请先描述圈选区域里有什么问题需要 AI 修复'), { status: 400 });
    }
    const messages = buildInpaintRepairMessages({
      issueText: cleanIssue,
      basePositive,
      baseNegative,
      workflow,
      loraContexts,
    });
    const res = await runEphemeralChat({
      messages,
      device,
      llamaServerPath,
      modelPath,
      ollamaUrl,
      ollamaModel,
      autoCloseAfterPolish,
      ctxSize: 2048,
      maxTokens: 320,
      temperature: 0.35,
      signal,
      timeoutMs,
      waitMs,
    });
    const parsed = parseInpaintRepairOutput(res.rawContent, { fallbackDenoise });
    return {
      ...parsed,
      modelUsed: res.modelUsed,
      modelPath: res.modelPath,
      device: res.device,
      elapsedMs: res.elapsedMs,
      closedCleanly: res.closedCleanly,
      vramPolicy: res.vramPolicy,
    };
  }

  async function dispose() {
    disposed = true;
    const child = activeChild;
    activeChild = null;
    if (child) {
      await terminateChildProcess(child, { waitExitGraceMs: 800, forceKillFn });
    }
  }

  // 2026-12-22 协作室工具「查看成品图」：按具体问题看图并如实回答（自由文本），让任意云端模型间接获得视觉。
  async function askAboutImage({
    imageDataUrl, question = '', device = 'cpu', llamaServerPath = '', modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434', ollamaModel = '', autoCloseAfterPolish = true, signal = null, timeoutMs = 150000,
  } = {}) {
    if (!imageDataUrl) throw Object.assign(new Error('缺少要查看的图片'), { status: 400 });
    const companionMmproj = device !== 'ollama' ? findCompanionMmprojPath(modelPath) : '';
    if (!companionMmproj && device !== 'ollama') return { ok: false, text: '当前润色模型没有视觉模块（mmproj），无法看图。' };
    const messages = [
      { role: 'system', content: 'You are the eyes of an AI assistant that cannot see images. Look at the image carefully and answer the question in Chinese, concretely and honestly. Describe only what is visible. When relevant, report character identity (hair/eyes/outfit), pose, camera angle, anatomy defects (fingers/toes count, extra or missing limbs, deformed joints), skin rendering, and clothing state. Keep it under 220 Chinese characters unless asked for more detail.' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: imageDataUrl } }, { type: 'text', text: String(question || '请描述这张图') }] },
    ];
    const res = await runEphemeralChat({ messages, device, llamaServerPath, modelPath, mmprojPath: companionMmproj, ollamaUrl, ollamaModel, autoCloseAfterPolish, ctxSize: 6144, maxTokens: 500, temperature: 0.3, signal, timeoutMs , waitMs: 240000 });
    const text = String(res.rawContent || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    return { ok: Boolean(text), text: text || '视觉模型没有返回内容', elapsedMs: res.elapsedMs };
  }

  async function reviewGeneratedImage({
    imageDataUrl,
    positive = '',
    negative = '',
    userRequest = '',
    device = 'cpu',
    llamaServerPath = '',
    modelPath = '',
    ollamaUrl = 'http://127.0.0.1:11434',
    ollamaModel = '',
    autoCloseAfterPolish = true,
    signal = null,
    timeoutMs = 150000,
  } = {}) {
    if (!imageDataUrl) throw Object.assign(new Error('缺少要评审的图片'), { status: 400 });
    const companionMmproj = device !== 'ollama' ? findCompanionMmprojPath(modelPath) : '';
    if (!companionMmproj && device !== 'ollama') {
      return { ok: false, verdict: 'no_vision', summary_zh: '当前润色模型没有配套的视觉模块（mmproj），无法看图评审；请用「精修」或在润色设置里换带视觉的模型', issues: [], fix: {} };
    }
    const messages = buildOutputReviewMessages({ imageDataUrl, positive, negative, userRequest });
    const res = await runEphemeralChat({
      messages, device, llamaServerPath, modelPath,
      mmprojPath: companionMmproj, ollamaUrl, ollamaModel, autoCloseAfterPolish,
      ctxSize: 6144, maxTokens: 700, temperature: 0.3, signal, timeoutMs, waitMs: 240000,
    });
    const parsed = parseOutputReview(res.rawContent);
    return { ...parsed, modelUsed: res.modelUsed, elapsedMs: res.elapsedMs };
  }

  return {
    polishPrompt,
    generateComicStoryboard,
    generateDirectorStoryboard,
    planInpaintRepair,
    reviewGeneratedImage,
    askAboutImage,
    dispose,
    isBusy: () => Boolean(activeRun),
  };
}
