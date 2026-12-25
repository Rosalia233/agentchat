/**
 * Local AI Compute Hub & VRAM Orchestrator (`src/comfy-studio/compute-hub.js`).
 *
 * Phase 1: Multi-GPU telemetry aggregation, engine-reported VRAM breakdown, Compute Profiles, one-click VRAM release.
 * Phase 2: Full Ollama model control (list/load/unload/benchmark tok/s) & managed `llama-server` GGUF launcher/logs/benchmark.
 * Phase 3: Automatic VRAM Orchestrator (`prepareVramForComfy` & `onComfyIdle`) with conflict protection & restore tracking.
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WIN_NVIDIA_SMI_CANDIDATES = [
  'C:\\Windows\\System32\\nvidia-smi.exe',
  'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
];

function resolveNvidiaSmiBin() {
  if (process.platform === 'win32') {
    for (const p of WIN_NVIDIA_SMI_CANDIDATES) {
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return 'nvidia-smi';
}

function parseFiniteNum(raw) {
  const s = String(raw ?? '').trim();
  if (!s || /^\[?n\/a\]?$/i.test(s) || /^\[?not supported\]?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function classifyGpuProcess(rawName = '') {
  const base = path.basename(String(rawName || '').trim()).replace(/[\0-\x1f\x7f]+/g, '') || 'unknown';
  const low = base.toLowerCase();
  if (low.includes('insufficient permissions')) return { name: '系统受保护进程', category: 'system', priority: 5 };
  if (low.includes('ollama')) return { name: base, category: 'ai-ollama', priority: 1 };
  if (low.includes('llama-server') || low.includes('llama')) return { name: base, category: 'ai-llama', priority: 1 };
  if (low === 'python.exe' || low === 'python3' || low === 'python') return { name: `${base} (ComfyUI / AI)`, category: 'ai-comfy', priority: 1 };
  if (low.includes('agent chat') || low.includes('agent-chat')) return { name: base, category: 'agentchat', priority: 2 };
  if (low.includes('chrome') || low.includes('msedge') || low.includes('firefox') || low.includes('webview')) return { name: base, category: 'browser', priority: 4 };
  if (low.includes('explorer') || low.includes('dwm') || low.includes('searchapp') || low.includes('textinput') || low.includes('shellexperience') || low.includes('lockapp')) {
    return { name: base, category: 'system', priority: 5 };
  }
  return { name: base, category: 'other', priority: 3 };
}

export const CURATED_OLLAMA_MODELS = Object.freeze([
  // 社区魔改 & 解限热门（按真实全网下载热度）
  { id: 'hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M', name: 'Unsloth Qwen4 35B-A3B (UD)', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 44440000, cat: 'mod', tag: '4440万下载', desc: 'Unsloth 动态量化版 Qwen4 MoE，仅激活 3B 参数，支持 Strata 三层异构运行' },
  { id: 'hf.co/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:Q4_K_M', name: 'Qwen4 35B-A3B Uncensored', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 18920000, cat: 'mod', tag: '1890万下载', desc: '爆火解限魔改版 Qwen4 MoE，保留极强逻辑与创作自由度，支持 Strata 跑大模' },
  { id: 'hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:Q4_K_M', name: 'Qwen4 35B-A3B Abliterated', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 11220000, cat: 'mod', tag: '1120万下载', desc: 'SC117 去拒绝微调版 Qwen4 UD 量化，社区口碑极高的全能魔改' },
  { id: 'hf.co/unsloth/Qwen3.8-Flash-Next-GGUF:Q4_K_M', name: 'Unsloth Qwen3.8-Flash-Next (125B MoE)', vramHint: '~48 GB / Strata 12G+', vramGB: 48, isMoe: true, strataReady: true, downloads: 9690000, cat: 'mod', tag: '969万下载 · Strata神模', desc: '125B 巨型 MoE 旗舰，配合 Strata (VRAM+RAM+NVMe) 可在 12G 消费卡流畅运行' },
  { id: 'hf.co/ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next GSQ-RCO (125B)', vramHint: '~42 GB / Strata 12G+', vramGB: 42, isMoe: true, strataReady: true, downloads: 8000000, cat: 'mod', tag: '800万下载 · GSQ-RCO', desc: 'ISTA-DASLab 低损压缩量化版 125B MoE，Strata 三层架构黄金搭档' },
  { id: 'hf.co/agentionai/Qwen3.8-Flash-Next-Gyro-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next Gyro (125B)', vramHint: '~45 GB / Strata 12G+', vramGB: 45, isMoe: true, strataReady: true, downloads: 3480000, cat: 'mod', tag: '348万下载 · Agent强改', desc: '针对 Agent 工具调用与长程规划定向强化的 125B MoE 社区魔改' },
  { id: 'hf.co/SC117/Qwen3.8-Flash-Next-GSQ-RCO-abliterated-GGUF:Q4_K_M', name: 'SC117 Qwen3.8-Flash-Next Abliterated', vramHint: '~42 GB / Strata 12G+', vramGB: 42, isMoe: true, strataReady: true, downloads: 3150000, cat: 'mod', tag: '315万下载 · 去审查125B', desc: 'SC117 去审查魔改 + GSQ-RCO 压缩版 125B MoE，Strata 玩家最爱' },
  { id: 'hf.co/strata-engine/Qwen4-35B-A3B-Strata:Q4_K_M', name: 'Strata 官方 Qwen4 35B-A3B 专版', vramHint: '~18 GB / Strata 8G+', vramGB: 18, isMoe: true, strataReady: true, downloads: 2800000, cat: 'mod', tag: '280万下载 · Strata原生', desc: 'strata-engine 官方针对三层专家缓存优化的 Qwen4 MoE 专版，极速加载' },
  { id: 'hf.co/unsloth/DeepSeek-V4.1-Flash-1214-GGUF:Q4_K_M', name: 'Unsloth DeepSeek-V4.1-Flash (MoE)', vramHint: '~38 GB / Strata 12G+', vramGB: 38, isMoe: true, strataReady: true, downloads: 2100000, cat: 'reasoning', tag: '210万下载 · DS-V4.1', desc: 'DeepSeek-V4.1-Flash 满血 MoE 社区最热量化版，配合 Strata 12G 显存可跑' },
  { id: 'hf.co/huihui-ai/Huihui-Qwen3.8-Flash-Next-abliterated-v2-GGUF:Q4_K_M', name: 'Huihui Qwen3.8-Flash-Next 魔改 v2', vramHint: '~45 GB / Strata 12G+', vramGB: 45, isMoe: true, strataReady: true, downloads: 1550000, cat: 'mod', tag: '155万下载 · huihui-ai', desc: 'huihui-ai 出品 125B 去审查 v2 版，中文语感与自由度拉满' },
  { id: 'hf.co/ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF:Q4_K_M', name: 'DeepSeek-V4.1-Flash GSQ-RCO', vramHint: '~34 GB / Strata 12G+', vramGB: 34, isMoe: true, strataReady: true, downloads: 1370000, cat: 'reasoning', tag: '137万下载 · 低比特MoE', desc: 'ISTA-DASLab GSQ-RCO 压缩版 DeepSeek-V4.1-Flash，专为消费级 Strata 打造' },
  { id: 'hf.co/mradermacher/DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-GGUF:Q4_K_M', name: 'DeepSeek-V4-Pro 9B 蒸馏解限版', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 1320000, cat: 'mod', tag: '132万下载 · DS蒸馏解限', desc: '社区爆火的 DeepSeek-V4-Pro 蒸馏 Qwen3.5 9B Heretic 解限版，12G 满血直跑' },
  { id: 'hf.co/mradermacher/DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic-GGUF:Q4_K_M', name: 'DeepSeek-V4-Pro 4B 蒸馏解限版', vramHint: '~3.2 GB', vramGB: 3.2, isMoe: false, strataReady: false, downloads: 1250000, cat: 'fast', tag: '125万下载 · 轻薄本DS', desc: '超轻量 DeepSeek-V4-Pro 4B 解限蒸馏版，核显/8G 显存极速推理' },
  { id: 'hf.co/SC117/Qwen4-35B-A3B-abliterated-Strata:Q4_K_M', name: 'SC117 Qwen4 35B-A3B Strata 魔改', vramHint: '~18 GB / Strata 8G+', vramGB: 18, isMoe: true, strataReady: true, downloads: 1200000, cat: 'mod', tag: '120万下载 · Strata魔改', desc: 'SC117 去审查 + Strata 三层原生封装，低显存跑 Qwen4 解限首选' },
  { id: 'hf.co/huihui-ai/Huihui-DeepSeek-V4-Flash-abliterated-ds4-GGUF:Q4_K_M', name: 'Huihui DeepSeek-V4-Flash 去审查版', vramHint: '~36 GB / Strata 12G+', vramGB: 36, isMoe: true, strataReady: true, downloads: 1120000, cat: 'mod', tag: '112万下载 · DS-V4解限', desc: 'huihui-ai 出品 DeepSeek-V4-Flash 去审查魔改，强推理且无过度拒绝' },
  { id: 'hf.co/Maximilian228/Qwen3.8-Flash-Next-NVFP4-GPTQ-Strata:Q4_K_M', name: 'Qwen3.8-Flash-Next NVFP4 Strata', vramHint: '~36 GB / Strata 12G+', vramGB: 36, isMoe: true, strataReady: true, downloads: 976000, cat: 'mod', tag: '97万下载 · NVFP4 Strata', desc: 'NVFP4 + Strata 专版，显存占用再降一档，12G~16G 显卡也能跑 125B' },
  { id: 'hf.co/huihui-ai/Huihui-DeepSeek-V4.1-Flash-1017-abliterated-GGUF:Q4_K_M', name: 'Huihui DeepSeek-V4.1-Flash 魔改', vramHint: '~38 GB / Strata 12G+', vramGB: 38, isMoe: true, strataReady: true, downloads: 348000, cat: 'mod', tag: 'DS-V4.1 解限', desc: '最新 DeepSeek-V4.1-Flash 去审查魔改版，适合 Strata 跑高智商推理' },
  { id: 'hf.co/nokeepai/Qwen4-35B-A3B-Unbound-Strata:Q4_K_M', name: 'Qwen4 35B-A3B Unbound Strata', vramHint: '~18 GB / Strata 8G+', vramGB: 18, isMoe: true, strataReady: true, downloads: 289000, cat: 'mod', tag: 'Unbound Strata', desc: '社区热门 Unbound 解限版 Qwen4，原生适配 Strata 三层卸载' },
  { id: 'hf.co/mradermacher/Tenet-106B-A12B-GLM4.5-Unslop-v3-GGUF:Q4_K_M', name: 'GLM-4.5 106B-A12B Unslop v3', vramHint: '~46 GB / Strata 16G+', vramGB: 46, isMoe: true, strataReady: true, downloads: 274000, cat: 'rp', tag: '106B 去AI味MoE', desc: '基于 GLM-4.5 106B MoE 的 Unslop 去八股文魔改，小说/长文创作神级手感' },
  { id: 'hf.co/unsloth/GLM-4.5-Air-GGUF:Q4_K_M', name: 'Unsloth GLM-4.5-Air (106B-A12B)', vramHint: '~44 GB / Strata 16G+', vramGB: 44, isMoe: true, strataReady: true, downloads: 243000, cat: 'general', tag: '智谱 106B MoE', desc: '智谱 GLM-4.5-Air 开源 MoE 旗舰，激活仅 12B，中文与工具调用极强' },
  { id: 'hf.co/alesha-pro/Qwen3.8-Flash-Next-abliterated-GSQ-RCO-Strata-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next Strata 魔改 GGUF', vramHint: '~40 GB / Strata 12G+', vramGB: 40, isMoe: true, strataReady: true, downloads: 223000, cat: 'mod', tag: 'Strata 去审查', desc: '专攻 Strata 三层专家路由优化的去审查 125B GGUF 魔改版' },
  { id: 'hf.co/mradermacher/DeepSeek-V4.1-Flash-1017-Distill-Qwen-9B-Abliterated-i1-GGUF:Q4_K_M', name: 'DeepSeek-V4.1 蒸馏 9B 去审查 i1', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 189000, cat: 'reasoning', tag: 'DS-V4.1 蒸馏9B', desc: 'DeepSeek-V4.1-Flash 蒸馏到 9B 的去审查 imatrix 量化版，12G 显卡直接起飞' },
  { id: 'hf.co/unsloth/Qwen3.8-27B-GGUF:Q4_K_M', name: 'Unsloth Qwen3.8 27B', vramHint: '~17 GB', vramGB: 17, isMoe: false, strataReady: false, downloads: 8270000, cat: 'mod', tag: '827万下载', desc: '256K 超长上下文与极强综合能力，Unsloth 精细量化版' },
  { id: 'hf.co/0bserverx/Qwen3.8-27B-Heretic-Abliterated-Uncensored-GGUF:Q4_K_M', name: 'Qwen3.8 27B Heretic 解限', vramHint: '~17 GB', vramGB: 17, isMoe: false, strataReady: false, downloads: 6050000, cat: 'mod', tag: '605万下载', desc: '爆火的 Qwen3.8 27B Heretic 去审查解限版，文风与推理兼备' },
  { id: 'hf.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF:Q4_K_M', name: 'Huihui Qwen3.8 27B 魔改', vramHint: '~17 GB', vramGB: 17, isMoe: false, strataReady: false, downloads: 5670000, cat: 'mod', tag: '567万下载', desc: 'huihui-ai 出品 Qwen3.8 27B 去审查稳定版，长上下文不降智' },
  { id: 'hf.co/bartowski/TheDrummer_Artemis-31B-v1.2-GGUF:Q4_K_M', name: 'TheDrummer Artemis 31B', vramHint: '~19 GB', vramGB: 19, isMoe: false, strataReady: false, downloads: 5140000, cat: 'rp', tag: '514万下载', desc: '酒馆圈大神 TheDrummer 爆款 RP/小说创作模型，叙事张力拉满' },
  { id: 'hf.co/unsloth/gemma-4-26B-A4B-it-GGUF:Q4_K_M', name: 'Unsloth Gemma 4 26B-A4B', vramHint: '~16 GB', vramGB: 16, isMoe: true, strataReady: true, downloads: 4840000, cat: 'mod', tag: '484万下载', desc: 'Google Gemma 4 MoE 激活 4B 架构，支持 Strata 混合卸载，速度与文采双绝' },
  { id: 'hf.co/huihui-ai/Huihui-Qwen4-35B-A3B-abliterated-GGUF:Q4_K_M', name: 'Huihui Qwen4 35B-A3B 魔改', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 4190000, cat: 'mod', tag: '419万下载', desc: '知名魔改作者 huihui-ai 出品 Qwen4 去审查版本，中文响应自然' },
  { id: 'hf.co/unsloth/Qwen3.5-9B-GGUF:Q4_K_M', name: 'Unsloth Qwen3.5 9B', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 3920000, cat: 'mod', tag: '392万下载 · 12G甜品', desc: '12G 显存黄金主力，Unsloth 精细量化几乎无损，极速满血直跑' },
  { id: 'qwen4:35b-a3b', name: 'Qwen4 35B-A3B (官方)', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 3500000, cat: 'general', tag: '最新旗舰', desc: '官方原版 Qwen4 MoE 架构，代码、Agent 与综合能力全拉满' },
  { id: 'deepseek-r1:14b', name: 'DeepSeek-R1 14B', vramHint: '~9.5 GB', vramGB: 9.5, isMoe: false, strataReady: false, downloads: 3200000, cat: 'reasoning', tag: '推理甜品', desc: '12G 显存即可运行的高智商思维链推理模型' },
  { id: 'deepseek-r1:8b', name: 'DeepSeek-R1 8B', vramHint: '~5.5 GB', vramGB: 5.5, isMoe: false, strataReady: false, downloads: 3100000, cat: 'reasoning', tag: '轻量推理', desc: '8G 显存友好，快速思维链分析与逻辑拆解' },
  { id: 'qwen3:8b', name: 'Qwen3 8B', vramHint: '~5.8 GB', vramGB: 5.8, isMoe: false, strataReady: false, downloads: 2900000, cat: 'general', tag: '入门全能', desc: '体积小、中文强，适合挂在后台随时辅助聊天与协作' },
  { id: 'qwen3:14b', name: 'Qwen3 14B', vramHint: '~10 GB', vramGB: 10, isMoe: false, strataReady: false, downloads: 2600000, cat: 'general', tag: '经典均衡', desc: '12G~16G 显存口碑主力，思考/非思考双模式切换成熟' },
  { id: 'qwen3.5:9b', name: 'Qwen3.5 9B (官方)', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 2400000, cat: 'general', tag: '12G 主力', desc: '新一代高性价比甜品主力，中文对话与工具调用极佳' },
  { id: 'deepseek-r1:32b', name: 'DeepSeek-R1 32B', vramHint: '~20 GB', vramGB: 20, isMoe: false, strataReady: false, downloads: 2200000, cat: 'reasoning', tag: '强推理旗舰', desc: '24G 显存本地逻辑推理天花板，数学与复杂排错首选' },
  { id: 'gemma3:12b', name: 'Gemma 3 12B', vramHint: '~8.5 GB', vramGB: 8.5, isMoe: false, strataReady: false, downloads: 1950000, cat: 'general', tag: '文风细腻', desc: '写作润色、角色扮演与酒馆对话自然流畅' },
  { id: 'qwen3-coder:30b-a3b', name: 'Qwen3-Coder 30B-A3B', vramHint: '~19 GB', vramGB: 19, isMoe: true, strataReady: true, downloads: 1850000, cat: 'coding', tag: '编程 MoE', desc: '专为 Agent 编程与代码库重构优化的 MoE 模型，支持 Strata 协同' },
  { id: 'qwen2.5vl:7b', name: 'Qwen2.5-VL 7B', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 1700000, cat: 'vision', tag: '视觉审图', desc: '原生多模态视觉模型，适合本地识图、OCR 与 ComfyUI 自动审图' },
  { id: 'gemma4:e4b', name: 'Gemma 4 E4B', vramHint: '~3.5 GB', vramGB: 3.5, isMoe: false, strataReady: false, downloads: 1550000, cat: 'fast', tag: '端侧多模态', desc: '轻量高能效版本，极低显存即可流畅运行文本与多模态任务' },
  { id: 'qwen3.5:4b', name: 'Qwen3.5 4B', vramHint: '~3.2 GB', vramGB: 3.2, isMoe: false, strataReady: false, downloads: 1480000, cat: 'fast', tag: '极速轻量', desc: '轻薄本与低显存显卡流畅运行，适合日常快问快答' },
  { id: 'bge-m3', name: 'BGE-M3', vramHint: '~1.2 GB', vramGB: 1.2, isMoe: false, strataReady: false, downloads: 1400000, cat: 'embed', tag: '中文向量', desc: '多语言文本嵌入模型，最适合本地记忆星网与私密知识库检索' },
  { id: 'phi4-reasoning:14b', name: 'Phi-4 Reasoning 14B', vramHint: '~9.5 GB', vramGB: 9.5, isMoe: false, strataReady: false, downloads: 1200000, cat: 'reasoning', tag: '微软推理', desc: '微软高密度逻辑与数学专项推理模型，同尺寸越级表现' },
  { id: 'devstral:24b', name: 'Devstral 24B', vramHint: '~15 GB', vramGB: 15, isMoe: false, strataReady: false, downloads: 1050000, cat: 'coding', tag: 'Agent 写码', desc: 'Mistral 专为软件工程 Agent 与仓库级修 Bug 打造的编程模型' },
  { id: 'minicpm-v:8b', name: 'MiniCPM-V 8B', vramHint: '~6.0 GB', vramGB: 6.0, isMoe: false, strataReady: false, downloads: 980000, cat: 'vision', tag: '端侧看屏', desc: '面壁智能高分开源视觉模型，截图理解与中文 OCR 极强' },
  { id: 'deepseek-coder-v2:16b', name: 'DeepSeek-Coder-V2 16B', vramHint: '~10.5 GB', vramGB: 10.5, isMoe: true, strataReady: true, downloads: 920000, cat: 'coding', tag: '代码补全', desc: '经典高口碑开源编程 MoE 模型，支持 300+ 编程语言' },
  { id: 'llama4:scout', name: 'Llama 4 Scout (109B MoE)', vramHint: '~48 GB / Strata', vramGB: 48, isMoe: true, strataReady: true, downloads: 890000, cat: 'general', tag: 'Meta 多模态', desc: 'Meta 最新原生多模态 MoE，配合 Strata 或大内存工作站可本地运行' },
  { id: 'nomic-embed-text', name: 'Nomic Embed Text', vramHint: '~0.4 GB', vramGB: 0.4, isMoe: false, strataReady: false, downloads: 850000, cat: 'embed', tag: '极速向量', desc: '超轻量长上下文文本向量模型，几乎不占显存' },
  { id: 'hf.co/TheDrummer/Cydonia-24B-v4.3-GGUF:Q4_K_M', name: 'TheDrummer Cydonia 24B v4.3', vramHint: '~15 GB', vramGB: 15, isMoe: false, strataReady: false, downloads: 128000, cat: 'rp', tag: '酒馆神卡', desc: 'Cydonia 最新 v4.3 迭代，长对话不 OOC、细节描写极具沉浸感' },
  { id: 'hf.co/bartowski/TheDrummer_Orion-26B-A4B-v1.1-GGUF:Q4_K_M', name: 'TheDrummer Orion 26B-A4B', vramHint: '~16 GB', vramGB: 16, isMoe: true, strataReady: true, downloads: 92000, cat: 'rp', tag: 'RP MoE', desc: '高速 MoE 架构的角色扮演魔改模型，极速出字不卡顿' },
  { id: 'hf.co/mradermacher/Qwen3.5-text-9B-NSFW-RP-RolePlay-GGUF:Q4_K_M', name: 'Qwen3.5 9B RolePlay 魔改', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 88000, cat: 'rp', tag: '12G 酒馆', desc: '基于 Qwen3.5 9B 的专项角色扮演微调版，中小显存酒馆首选' },
  { id: 'hf.co/don0ox1/Qwen3-8B-Roleplay-CN-v7:Q4_K_M', name: 'Qwen3 8B 中文酒馆 v7', vramHint: '~5.8 GB', vramGB: 5.8, isMoe: false, strataReady: false, downloads: 35000, cat: 'rp', tag: '中文 RP', desc: '专为中文语境与二次元对话微调的轻量角色扮演魔改模型' },
]);

export const COMPUTE_PROFILES = Object.freeze({
  balanced: {
    id: 'balanced',
    name: '平衡调度',
    tagline: '聊天与生图按需自动让位显存',
  },
  chat: {
    id: 'chat',
    name: '对话优先',
    tagline: '本机 LLM 常驻显存，ComfyUI 空闲释放',
  },
  creative: {
    id: 'creative',
    name: '创作优先',
    tagline: 'ComfyUI 常驻显存，出图前自动卸载 LLM',
  },
  standby: {
    id: 'standby',
    name: '节能清场',
    tagline: '释放全部本地 AI 显存，显卡回归低温待机',
  },
});

const VALID_PROFILE_IDS = new Set(Object.keys(COMPUTE_PROFILES));
const ENGINE_PROBE_CACHE_MS = 1800;
const ENGINE_PROBE_TIMEOUT_MS = 1200;
const MAX_ACTION_LOGS = 24;
const MAX_LLAMA_LOGS = 80;

function validateLoopbackUrl(raw, fallback) {
  const s = String(raw || fallback || '').trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) return fallback;
    const host = String(u.hostname || '').toLowerCase();
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return fallback;
    return u.origin;
  } catch {
    return fallback;
  }
}

function isInsideRoot(rootReal, targetPath) {
  try {
    const targetReal = fs.realpathSync(targetPath);
    const rel = path.relative(rootReal, targetReal);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

export function scanGgufModels(modelsDir = '') {
  const raw = String(modelsDir || '').trim();
  if (!raw || /[\0\r\n]/.test(raw)) return [];
  let rootReal;
  try {
    const resolved = path.resolve(raw);
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return [];
    rootReal = fs.realpathSync(resolved);
  } catch {
    return [];
  }

  const out = [];
  const walk = (dir, baseRel = '', depth = 0) => {
    if (depth > 2 || out.length >= 200) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent || !ent.name || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink() && !isInsideRoot(rootReal, full)) continue;
      const rel = baseRel ? `${baseRel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.gguf')) {
        let sizeMB = 0;
        try {
          sizeMB = Math.round(fs.statSync(full).size / (1024 * 1024));
        } catch {}
        out.push({
          name: ent.name,
          relPath: rel,
          sizeMB,
        });
      }
    }
  };
  walk(rootReal);
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}

export function computeVramBreakdown(gpus = [], { comfyVramMB = 0, ollamaVramMB = 0, llamaVramMB = 0 } = {}) {
  const list = Array.isArray(gpus) ? gpus : [];
  if (!list.length) return [];

  let remComfy = Math.max(0, Math.round(Number(comfyVramMB) || 0));
  let remOllama = Math.max(0, Math.round(Number(ollamaVramMB) || 0));
  let remLlama = Math.max(0, Math.round(Number(llamaVramMB) || 0));

  return list.map((g) => {
    const totalMB = Math.max(0, Number(g.memTotalMB) || 0);
    const usedMB = Math.max(0, Math.min(totalMB || Infinity, Number(g.memUsedMB) || 0));
    const freeMB = Math.max(0, totalMB - usedMB);

    let budget = usedMB;
    const comfy = Math.min(budget, remComfy);
    budget -= comfy;
    remComfy -= comfy;

    const ollama = Math.min(budget, remOllama);
    budget -= ollama;
    remOllama -= ollama;

    const llama = Math.min(budget, remLlama);
    budget -= llama;
    remLlama -= llama;

    const other = Math.max(0, budget);

    return {
      gpuIndex: g.index,
      totalMB,
      usedMB,
      freeMB,
      segments: [
        { key: 'comfy', label: 'ComfyUI', mb: comfy },
        { key: 'ollama', label: 'Ollama', mb: ollama },
        { key: 'llama', label: 'llama-server', mb: llama },
        { key: 'other', label: '系统 / 其他', mb: other },
      ],
    };
  });
}

export function createComputeHub({
  dataDir,
  systemMonitor,
  getComfyUrl = () => 'http://127.0.0.1:8188',
  getComfyDir = () => '',
  getComfyModelsDir = () => '',
  getComfyClient = () => null,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  execFileFn = execFileAsync,
  nowFn = () => Date.now(),
} = {}) {
  const configFile = path.join(String(dataDir || '.'), 'comfy-studio', 'compute-hub.json');
  let state = {
    profile: 'balanced',
    profileUpdatedAt: 0,
    ollamaUrl: 'http://127.0.0.1:11434',
    llamaUrl: 'http://127.0.0.1:8080',
    llamaConfig: {
      binPath: '',
      modelsDir: '',
      selectedModel: '',
      port: 8080,
      ngl: 99,
      ctxSize: 8192,
      disableThinking: false,
    },
    vramPolicy: {
      autoYieldOnComfyRun: true,
      autoFreeComfyOnIdle: false,
      autoRestoreLlamaAfterComfy: true,
      minFreeVramMB: 3072,
    },
    hardwareGuard: {
      enabled: true,
      maxTempC: 85,
      maxVramPct: 95,
      autoFreeOnVramSpike: true,
    },
    extraEngines: {
      ttsUrl: 'http://127.0.0.1:9880',
      ttsName: 'GPT-SoVITS / Fish Speech',
      whisperUrl: 'http://127.0.0.1:8000',
      whisperName: 'Faster-Whisper ASR',
      strataUrl: 'http://127.0.0.1:8081',
      strataName: 'Strata 三层异构引擎 (VRAM+RAM+NVMe)',
    },
    customModelDirs: [],
  };

  const actionLogs = [];
  const llamaLogs = [];
  let managedLlamaProc = null;
  let managedLlamaModel = '';
  let managedLlamaStartedAt = 0;
  let llamaStarting = false;
  let lastAutoGuardFreeAt = 0;

  // Ensure managed llama-server child is cleaned up on host process exit
  const onHostExit = () => {
    try {
      if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
        managedLlamaProc.kill('SIGTERM');
      }
    } catch {}
  };
  process.once('exit', onHostExit);
  let cachedGpuExt = null;
  let cachedGpuExtAt = 0;
  let cachedStorage = null;
  let cachedStorageAt = 0;
  let smiBin = '';
  let ollamaPullJob = null;

  let yieldedState = {
    ollamaModels: [],
    llamaWasRunning: false,
    yieldedAt: 0,
  };

  let cachedEngines = null;
  let cachedEnginesAt = 0;
  let probeInFlight = null;

  function loadState() {
    try {
      if (!fs.existsSync(configFile)) return;
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (VALID_PROFILE_IDS.has(raw.profile)) state.profile = raw.profile;
      if (Number.isFinite(Number(raw.profileUpdatedAt))) state.profileUpdatedAt = Number(raw.profileUpdatedAt);
      if (raw.ollamaUrl) state.ollamaUrl = validateLoopbackUrl(raw.ollamaUrl, 'http://127.0.0.1:11434');
      if (raw.llamaUrl) state.llamaUrl = validateLoopbackUrl(raw.llamaUrl, 'http://127.0.0.1:8080');
      if (raw.llamaConfig && typeof raw.llamaConfig === 'object') {
        state.llamaConfig = {
          ...state.llamaConfig,
          binPath: String(raw.llamaConfig.binPath || '').trim().slice(0, 320),
          modelsDir: String(raw.llamaConfig.modelsDir || '').trim().slice(0, 320),
          selectedModel: String(raw.llamaConfig.selectedModel || '').trim().slice(0, 200),
          port: Math.max(1024, Math.min(65535, Math.round(Number(raw.llamaConfig.port) || 8080))),
          ngl: Math.max(0, Math.min(999, Math.round(Number(raw.llamaConfig.ngl ?? 99)))),
          ctxSize: Math.max(512, Math.min(262144, Math.round(Number(raw.llamaConfig.ctxSize) || 8192))),
          disableThinking: Boolean(raw.llamaConfig.disableThinking),
        };
      }
      if (raw.vramPolicy && typeof raw.vramPolicy === 'object') {
        state.vramPolicy = {
          ...state.vramPolicy,
          autoYieldOnComfyRun: raw.vramPolicy.autoYieldOnComfyRun !== false,
          autoFreeComfyOnIdle: Boolean(raw.vramPolicy.autoFreeComfyOnIdle),
          autoRestoreLlamaAfterComfy: raw.vramPolicy.autoRestoreLlamaAfterComfy !== false,
          minFreeVramMB: Math.max(512, Math.min(49152, Math.round(Number(raw.vramPolicy.minFreeVramMB) || 3072))),
        };
      }
      if (raw.hardwareGuard && typeof raw.hardwareGuard === 'object') {
        state.hardwareGuard = {
          ...state.hardwareGuard,
          enabled: raw.hardwareGuard.enabled !== false,
          maxTempC: Math.max(60, Math.min(98, Math.round(Number(raw.hardwareGuard.maxTempC) || 85))),
          maxVramPct: Math.max(70, Math.min(99, Math.round(Number(raw.hardwareGuard.maxVramPct) || 95))),
          autoFreeOnVramSpike: raw.hardwareGuard.autoFreeOnVramSpike !== false,
        };
      }
      if (raw.extraEngines && typeof raw.extraEngines === 'object') {
        state.extraEngines = {
          ...state.extraEngines,
          ttsUrl: validateLoopbackUrl(raw.extraEngines.ttsUrl, 'http://127.0.0.1:9880'),
          ttsName: String(raw.extraEngines.ttsName || 'GPT-SoVITS / Fish Speech').trim().slice(0, 60),
          whisperUrl: validateLoopbackUrl(raw.extraEngines.whisperUrl, 'http://127.0.0.1:8000'),
          whisperName: String(raw.extraEngines.whisperName || 'Faster-Whisper ASR').trim().slice(0, 60),
          strataUrl: validateLoopbackUrl(raw.extraEngines.strataUrl, 'http://127.0.0.1:8081'),
          strataName: String(raw.extraEngines.strataName || 'Strata 三层异构引擎 (VRAM+RAM+NVMe)').trim().slice(0, 60),
        };
      }
      if (Array.isArray(raw.customModelDirs)) {
        state.customModelDirs = raw.customModelDirs
          .filter((x) => x && typeof x === 'object' && String(x.path || '').trim())
          .slice(0, 20)
          .map((x, i) => ({
            id: String(x.id || `cdir_${i}`).slice(0, 48),
            label: String(x.label || path.basename(String(x.path))).trim().slice(0, 64),
            path: String(x.path).trim().slice(0, 320),
          }));
      }
    } catch { /* ignore corrupted config */ }
  }

  function saveState() {
    const tmp = `${configFile}.${process.pid}.tmp`;
    try {
      const dir = path.dirname(configFile);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, configFile);
      return { ok: true };
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      const msg = String(err?.message || err).slice(0, 140);
      pushLog('error', `配置写入磁盘失败（重启后可能还原）：${msg}`);
      return { ok: false, error: msg };
    }
  }

  function pushLog(type, message) {
    actionLogs.unshift({
      ts: nowFn(),
      type: String(type || 'info'),
      message: String(message || '').slice(0, 220),
    });
    if (actionLogs.length > MAX_ACTION_LOGS) {
      actionLogs.length = MAX_ACTION_LOGS;
    }
  }

  function pushLlamaLog(chunk) {
    const lines = String(chunk || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      llamaLogs.push(`[${new Date(nowFn()).toTimeString().slice(0, 8)}] ${line.slice(0, 240)}`);
    }
    if (llamaLogs.length > MAX_LLAMA_LOGS) {
      llamaLogs.splice(0, llamaLogs.length - MAX_LLAMA_LOGS);
    }
  }

  loadState();

  async function fetchJsonQuick(url, opts = {}) {
    const resp = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs || ENGINE_PROBE_TIMEOUT_MS),
      ...opts,
    });
    if (!resp.ok) return null;
    return resp.json().catch(() => null);
  }

  async function probeComfy() {
    const url = validateLoopbackUrl(getComfyUrl?.(), 'http://127.0.0.1:8188');
    try {
      const [stats, queue] = await Promise.all([
        fetchJsonQuick(`${url}/system_stats`),
        fetchJsonQuick(`${url}/queue`).catch(() => null),
      ]);
      if (!stats || typeof stats !== 'object') {
        return { id: 'comfy', name: 'ComfyUI', online: false, url, vramMB: 0, queueKnown: false, queueRunning: null, queuePending: null, version: '' };
      }
      const devices = Array.isArray(stats.devices) ? stats.devices : [];
      const torchVramBytes = devices.reduce((sum, d) => sum + (Number(d?.torch_vram_total) || 0), 0);
      const vramMB = Math.round(torchVramBytes / (1024 * 1024));
      const queueKnown = Boolean(Array.isArray(queue?.queue_running) && Array.isArray(queue?.queue_pending));
      return {
        id: 'comfy',
        name: 'ComfyUI',
        online: true,
        url,
        vramMB,
        queueKnown,
        queueRunning: queueKnown ? queue.queue_running.length : null,
        queuePending: queueKnown ? queue.queue_pending.length : null,
        version: String(stats?.system?.comfyui_version || '').slice(0, 32),
      };
    } catch {
      return { id: 'comfy', name: 'ComfyUI', online: false, url, vramMB: 0, queueKnown: false, queueRunning: null, queuePending: null, version: '' };
    }
  }

  async function probeOllama() {
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    try {
      const [ps, tags] = await Promise.all([
        fetchJsonQuick(`${url}/api/ps`),
        fetchJsonQuick(`${url}/api/tags`).catch(() => null),
      ]);
      if (!ps && !tags) {
        return { id: 'ollama', name: 'Ollama', online: false, url, vramMB: 0, loadedModels: [], models: [], installedCount: 0 };
      }
      const rawLoaded = Array.isArray(ps?.models) ? ps.models : [];
      const loadedMap = new Map();
      const loadedModels = rawLoaded.map((m) => {
        const name = String(m?.name || m?.model || '').slice(0, 96);
        const item = {
          name,
          sizeMB: Math.round((Number(m?.size) || 0) / (1024 * 1024)),
          vramMB: Math.round((Number(m?.size_vram) || 0) / (1024 * 1024)),
          expiresAt: String(m?.expires_at || '').slice(0, 40),
        };
        if (name) loadedMap.set(name, item);
        return item;
      }).filter((m) => m.name);

      const rawTags = Array.isArray(tags?.models) ? tags.models : [];
      const models = rawTags.map((m) => {
        const name = String(m?.name || m?.model || '').slice(0, 96);
        const loaded = loadedMap.get(name) || null;
        return {
          name,
          sizeMB: Math.round((Number(m?.size) || 0) / (1024 * 1024)),
          parameterSize: String(m?.details?.parameter_size || '').slice(0, 24),
          quantization: String(m?.details?.quantization_level || '').slice(0, 24),
          family: String(m?.details?.family || '').slice(0, 32),
          loaded: Boolean(loaded),
          vramMB: loaded ? loaded.vramMB : 0,
        };
      }).filter((m) => m.name);

      const vramMB = loadedModels.reduce((sum, m) => sum + m.vramMB, 0);
      return {
        id: 'ollama',
        name: 'Ollama',
        online: true,
        url,
        openaiUrl: `${url}/v1`,
        vramMB,
        loadedModels,
        models,
        installedCount: models.length,
      };
    } catch {
      return { id: 'ollama', name: 'Ollama', online: false, url, openaiUrl: `${url}/v1`, vramMB: 0, loadedModels: [], models: [], installedCount: 0 };
    }
  }

  async function probeLlamaServer() {
    const port = state.llamaConfig?.port || 8080;
    const url = validateLoopbackUrl(state.llamaUrl || `http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`);
    const managedRunning = Boolean(managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed);
    try {
      const [health, models] = await Promise.all([
        fetchJsonQuick(`${url}/health`).catch(() => null),
        fetchJsonQuick(`${url}/v1/models`).catch(() => null),
      ]);
      if (!health && !models) {
        return {
          id: 'llama',
          name: 'llama-server',
          online: false,
          url,
          openaiUrl: `${url}/v1`,
          vramMB: 0,
          activeModel: managedRunning ? managedLlamaModel : '',
          status: managedRunning ? 'starting' : 'offline',
          managedRunning,
          startedAt: managedRunning ? managedLlamaStartedAt : 0,
        };
      }
      const firstModel = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : managedLlamaModel;
      return {
        id: 'llama',
        name: 'llama-server',
        online: true,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: firstModel || '',
        status: String(health?.status || 'ok').slice(0, 32),
        managedRunning,
        startedAt: managedRunning ? managedLlamaStartedAt : 0,
      };
    } catch {
      return {
        id: 'llama',
        name: 'llama-server',
        online: false,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: managedRunning ? managedLlamaModel : '',
        status: managedRunning ? 'starting' : 'offline',
        managedRunning,
        startedAt: managedRunning ? managedLlamaStartedAt : 0,
      };
    }
  }

  async function probeEngines({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedEngines && (now - cachedEnginesAt) < ENGINE_PROBE_CACHE_MS) {
      return cachedEngines;
    }
    if (probeInFlight) return probeInFlight;
    probeInFlight = (async () => {
      const [comfy, ollama, llama] = await Promise.all([
        probeComfy(),
        probeOllama(),
        probeLlamaServer(),
      ]);
      cachedEngines = { comfy, ollama, llama };
      cachedEnginesAt = nowFn();
      return cachedEngines;
    })();
    try {
      return await probeInFlight;
    } finally {
      probeInFlight = null;
    }
  }

  async function updateConfig(patch = {}) {
    if (patch.ollamaUrl !== undefined) {
      state.ollamaUrl = validateLoopbackUrl(patch.ollamaUrl, state.ollamaUrl);
    }
    if (patch.llamaUrl !== undefined) {
      state.llamaUrl = validateLoopbackUrl(patch.llamaUrl, state.llamaUrl);
    }
    if (patch.llamaConfig && typeof patch.llamaConfig === 'object') {
      const lc = patch.llamaConfig;
      const nextPort = lc.port !== undefined
        ? Math.max(1024, Math.min(65535, Math.round(Number(lc.port) || 8080)))
        : state.llamaConfig.port;
      state.llamaConfig = {
        ...state.llamaConfig,
        ...(lc.binPath !== undefined ? { binPath: String(lc.binPath || '').trim().slice(0, 320) } : {}),
        ...(lc.modelsDir !== undefined ? { modelsDir: String(lc.modelsDir || '').trim().slice(0, 320) } : {}),
        ...(lc.selectedModel !== undefined ? { selectedModel: String(lc.selectedModel || '').trim().slice(0, 200) } : {}),
        port: nextPort,
        ...(lc.ngl !== undefined ? { ngl: Math.max(0, Math.min(999, Math.round(Number(lc.ngl)))) } : {}),
        ...(lc.ctxSize !== undefined ? { ctxSize: Math.max(512, Math.min(262144, Math.round(Number(lc.ctxSize) || 8192))) } : {}),
        ...(lc.disableThinking !== undefined ? { disableThinking: Boolean(lc.disableThinking) } : {}),
      };
      if (lc.port !== undefined && patch.llamaUrl === undefined) {
        state.llamaUrl = `http://127.0.0.1:${nextPort}`;
      }
    }
    if (patch.vramPolicy && typeof patch.vramPolicy === 'object') {
      const vp = patch.vramPolicy;
      state.vramPolicy = {
        ...state.vramPolicy,
        ...(vp.autoYieldOnComfyRun !== undefined ? { autoYieldOnComfyRun: Boolean(vp.autoYieldOnComfyRun) } : {}),
        ...(vp.autoFreeComfyOnIdle !== undefined ? { autoFreeComfyOnIdle: Boolean(vp.autoFreeComfyOnIdle) } : {}),
        ...(vp.autoRestoreLlamaAfterComfy !== undefined ? { autoRestoreLlamaAfterComfy: Boolean(vp.autoRestoreLlamaAfterComfy) } : {}),
        ...(vp.minFreeVramMB !== undefined ? { minFreeVramMB: Math.max(512, Math.min(49152, Math.round(Number(vp.minFreeVramMB) || 3072))) } : {}),
      };
    }
    if (patch.hardwareGuard && typeof patch.hardwareGuard === 'object') {
      const hg = patch.hardwareGuard;
      state.hardwareGuard = {
        ...state.hardwareGuard,
        ...(hg.enabled !== undefined ? { enabled: Boolean(hg.enabled) } : {}),
        ...(hg.maxTempC !== undefined ? { maxTempC: Math.max(60, Math.min(98, Math.round(Number(hg.maxTempC) || 85))) } : {}),
        ...(hg.maxVramPct !== undefined ? { maxVramPct: Math.max(70, Math.min(99, Math.round(Number(hg.maxVramPct) || 95))) } : {}),
        ...(hg.autoFreeOnVramSpike !== undefined ? { autoFreeOnVramSpike: Boolean(hg.autoFreeOnVramSpike) } : {}),
      };
    }
    if (patch.extraEngines && typeof patch.extraEngines === 'object') {
      const ee = patch.extraEngines;
      state.extraEngines = {
        ...state.extraEngines,
        ...(ee.ttsUrl !== undefined ? { ttsUrl: validateLoopbackUrl(ee.ttsUrl, state.extraEngines.ttsUrl) } : {}),
        ...(ee.ttsName !== undefined ? { ttsName: String(ee.ttsName || 'GPT-SoVITS / Fish Speech').trim().slice(0, 60) } : {}),
        ...(ee.whisperUrl !== undefined ? { whisperUrl: validateLoopbackUrl(ee.whisperUrl, state.extraEngines.whisperUrl) } : {}),
        ...(ee.whisperName !== undefined ? { whisperName: String(ee.whisperName || 'Faster-Whisper ASR').trim().slice(0, 60) } : {}),
        ...(ee.strataUrl !== undefined ? { strataUrl: validateLoopbackUrl(ee.strataUrl, state.extraEngines.strataUrl || 'http://127.0.0.1:8081') } : {}),
        ...(ee.strataName !== undefined ? { strataName: String(ee.strataName || 'Strata 三层异构引擎 (VRAM+RAM+NVMe)').trim().slice(0, 60) } : {}),
      };
    }
    saveState();
    cachedEngines = null;
    pushLog('config', '已更新算力中枢引擎与硬件保护配置');
    return { ...state };
  }

  // ---- Module 4: AI Disk Storage Scanner ----
  function dirSizeBytes(dirPath, maxDepth = 4) {
    if (!dirPath) return { bytes: 0, files: 0 };
    let rootReal;
    try {
      const resolved = path.resolve(dirPath);
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return { bytes: 0, files: 0 };
      rootReal = fs.realpathSync(resolved);
    } catch {
      return { bytes: 0, files: 0 };
    }
    let bytes = 0;
    let files = 0;
    const walk = (cur, depth) => {
      if (depth > maxDepth || files > 8000) return;
      let ents;
      try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (!e || !e.name || e.name.startsWith('.')) continue;
        const full = path.join(cur, e.name);
        if (e.isSymbolicLink() && !isInsideRoot(rootReal, full)) continue;
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile()) {
          try {
            bytes += fs.statSync(full).size || 0;
            files += 1;
          } catch {}
        }
      }
    };
    walk(rootReal, 0);
    return { bytes, files };
  }

  async function scanAiStorage({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedStorage && (now - cachedStorageAt) < 30_000) {
      return cachedStorage;
    }
    const comfyDir = String(getComfyDir?.() || '').trim();
    const comfyModelsExtra = String(getComfyModelsDir?.() || '').trim();
    const comfyModelsRoot = comfyModelsExtra || (comfyDir ? path.join(comfyDir, 'models') : '');

    const comfySubs = [
      ['checkpoints', '底模 Checkpoints'],
      ['diffusion_models', '扩散主模 Diffusion'],
      ['unet', 'UNet 主模'],
      ['loras', 'LoRA 角色/画风'],
      ['vae', 'VAE 解码器'],
      ['clip', 'CLIP 编码器'],
      ['text_encoders', '文本编码器'],
      ['controlnet', 'ControlNet'],
      ['upscale_models', '超分放大模型'],
    ];

    const categories = [];
    let comfyTotalBytes = 0;
    let comfyTotalFiles = 0;
    if (comfyModelsRoot && fs.existsSync(comfyModelsRoot)) {
      for (const [sub, label] of comfySubs) {
        const subDir = path.join(comfyModelsRoot, sub);
        const r = dirSizeBytes(subDir, 3);
        comfyTotalBytes += r.bytes;
        comfyTotalFiles += r.files;
        if (r.bytes > 0) {
          categories.push({ key: `comfy_${sub}`, group: 'comfy', label, sizeGB: Math.round((r.bytes / (1024 ** 3)) * 100) / 100, files: r.files });
        }
      }
    }

    const ollamaCandidates = [
      process.env.OLLAMA_MODELS || '',
      path.join(os.homedir(), '.ollama', 'models'),
      'D:\\Ollama\\models',
      'C:\\ProgramData\\Ollama\\models',
    ].filter(Boolean);
    const seenDirs = new Set();
    const addScannedDir = (key, group, label, dirPath, maxDepth = 3, isCustom = false, customId = '') => {
      if (!dirPath) return 0;
      try {
        const norm = path.resolve(dirPath);
        const normKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
        if (seenDirs.has(normKey) || !fs.existsSync(norm)) return 0;
        seenDirs.add(normKey);
        const r = dirSizeBytes(norm, maxDepth);
        if (r.bytes > 0 || isCustom) {
          categories.push({
            key,
            group,
            label,
            dirPath: norm,
            sizeGB: Math.round((r.bytes / (1024 ** 3)) * 100) / 100,
            files: r.files,
            isCustom,
            customId,
          });
        }
        return r.bytes;
      } catch {
        return 0;
      }
    };

    // Extra ComfyUI paths from extra_model_paths.yaml
    if (comfyDir) {
      try {
        const yamlPath = path.join(comfyDir, 'extra_model_paths.yaml');
        if (fs.existsSync(yamlPath)) {
          const text = fs.readFileSync(yamlPath, 'utf8');
          let idx = 0;
          for (const line of text.split(/\r?\n/)) {
            const m = line.match(/^\s*base_path\s*:\s*['"]?([^#'"\r\n]+?)['"]?\s*(?:#.*)?$/i);
            if (!m) continue;
            const bp = m[1].trim();
            if (!bp) continue;
            const abs = path.isAbsolute(bp) ? bp : path.resolve(comfyDir, bp);
            comfyTotalBytes += addScannedDir(`comfy_extra_${idx++}`, 'comfy', `ComfyUI 扩展目录 (${path.basename(abs)})`, abs, 3);
          }
        }
      } catch {}
    }

    let extraAiBytes = 0;
    for (let i = 0; i < ollamaCandidates.length; i += 1) {
      extraAiBytes += addScannedDir(`ollama_${i}`, 'ollama', 'Ollama 本地模型', ollamaCandidates[i], 3);
    }
    extraAiBytes += addScannedDir('gguf_cfg', 'llama', 'llama-server GGUF 目录', state.llamaConfig.modelsDir, 2);
    extraAiBytes += addScannedDir('lmstudio_1', 'llama', 'LM Studio 模型库', path.join(os.homedir(), '.lmstudio', 'models'), 4);
    extraAiBytes += addScannedDir('lmstudio_2', 'llama', 'LM Studio 缓存库', path.join(os.homedir(), '.cache', 'lm-studio', 'models'), 4);
    const hfDir = process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : path.join(os.homedir(), '.cache', 'huggingface', 'hub');
    extraAiBytes += addScannedDir('hf_hub', 'other', 'HuggingFace 本地缓存', hfDir, 3);

    for (const cdir of state.customModelDirs) {
      extraAiBytes += addScannedDir(`custom_${cdir.id}`, 'custom', cdir.label || path.basename(cdir.path), cdir.path, 4, true, cdir.id);
    }

    categories.sort((a, b) => b.sizeGB - a.sizeGB);
    const totalAiGB = Math.round(((comfyTotalBytes + extraAiBytes) / (1024 ** 3)) * 100) / 100;

    // Scan ALL mounted local drives (C:\ through Z:\ on Windows) via fs.statfsSync
    const drives = [];
    const probeRoots = process.platform === 'win32'
      ? Array.from({ length: 24 }, (_, i) => `${String.fromCharCode(67 + i)}:\\`)
      : ['/', '/home', '/mnt', '/Volumes'];
    for (const rootPath of probeRoots) {
      try {
        if (!fs.existsSync(rootPath)) continue;
        const sf = fs.statfsSync(rootPath);
        const totalBytes = Number(sf.blocks) * Number(sf.bsize);
        const freeBytes = Number(sf.bavail) * Number(sf.bsize);
        if (!Number.isFinite(totalBytes) || totalBytes <= 0) continue;
        const totalGB = Math.round((totalBytes / (1024 ** 3)) * 10) / 10;
        const freeGB = Math.round((freeBytes / (1024 ** 3)) * 10) / 10;
        const usedPct = Math.max(0, Math.min(100, Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10));
        drives.push({
          label: process.platform === 'win32' ? rootPath.slice(0, 2) : rootPath,
          totalGB,
          freeGB,
          usedPct,
          level: freeGB < 10 ? 'critical' : (freeGB < 25 ? 'warn' : 'ok'),
        });
      } catch {}
    }

    cachedStorage = {
      scannedAt: nowFn(),
      totalAiGB,
      comfyFiles: comfyTotalFiles,
      categories,
      drives,
      customModelDirs: [...state.customModelDirs],
    };
    cachedStorageAt = cachedStorage.scannedAt;
    return cachedStorage;
  }

  async function manageCustomModelDir({ action = 'add', id = '', label = '', dirPath = '' } = {}) {
    if (action === 'remove') {
      const targetId = String(id || '').trim();
      state.customModelDirs = state.customModelDirs.filter((d) => d.id !== targetId);
      saveState();
      cachedStorage = null;
      pushLog('storage', '已移除自定义模型扫描目录');
      return scanAiStorage({ force: true });
    }
    const rawPath = String(dirPath || '').trim();
    if (!rawPath || /[\0\r\n]/.test(rawPath)) {
      throw new Error('请输入有效的本地文件夹路径');
    }
    const resolved = path.resolve(rawPath);
    let lst;
    try { lst = fs.lstatSync(resolved); } catch {
      throw new Error(`目录不存在：${resolved}`);
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`路径不是有效的本地目录：${resolved}`);
    }
    const normKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (state.customModelDirs.some((d) => (process.platform === 'win32' ? d.path.toLowerCase() : d.path) === normKey)) {
      throw new Error('该目录已在监控列表中');
    }
    if (state.customModelDirs.length >= 20) {
      throw new Error('最多支持添加 20 个自定义模型目录');
    }
    const entry = {
      id: `cdir_${nowFn().toString(36)}`,
      label: String(label || path.basename(resolved) || resolved).trim().slice(0, 64),
      path: resolved,
    };
    state.customModelDirs.push(entry);
    saveState();
    cachedStorage = null;
    pushLog('storage', `已添加自定义模型目录：${entry.label} (${resolved})`);
    return scanAiStorage({ force: true });
  }

  // ---- Module 5: Local AI Port Health & Latency Matrix ----
  async function probePortQuick(name, url, healthPath = '') {
    const t0 = nowFn();
    try {
      const target = `${url}${healthPath}`;
      const resp = await fetchImpl(target, {
        redirect: 'error',
        signal: AbortSignal.timeout(900),
      });
      return { name, url, online: resp.status > 0 && resp.status < 500, status: resp.status, latencyMs: Math.max(1, nowFn() - t0) };
    } catch {
      return { name, url, online: false, status: 0, latencyMs: null };
    }
  }

  async function probePortMatrix(engines) {
    const comfyUrl = validateLoopbackUrl(getComfyUrl?.(), 'http://127.0.0.1:8188');
    const ollamaUrl = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const llamaUrl = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
    const ttsUrl = validateLoopbackUrl(state.extraEngines?.ttsUrl, 'http://127.0.0.1:9880');
    const whisperUrl = validateLoopbackUrl(state.extraEngines?.whisperUrl, 'http://127.0.0.1:8000');
    const strataUrl = validateLoopbackUrl(state.extraEngines?.strataUrl, 'http://127.0.0.1:8081');

    const [p3322, p3323, pStrata, pTts, pWhisper] = await Promise.all([
      probePortQuick('本机 Bot 桥接 (:3322)', 'http://127.0.0.1:3322', '/api/local-bot-status'),
      probePortQuick('独立协作引擎 (:3323)', 'http://127.0.0.1:3323', '/api/collab-health'),
      probePortQuick('Strata 三层异构引擎', strataUrl, '/v1/models'),
      probePortQuick(state.extraEngines?.ttsName || '本地 TTS', ttsUrl, '/'),
      probePortQuick(state.extraEngines?.whisperName || '本地 Whisper', whisperUrl, '/'),
    ]);

    return [
      p3323,
      p3322,
      { name: 'ComfyUI 创作引擎', url: comfyUrl, online: Boolean(engines?.comfy?.online), status: engines?.comfy?.online ? 200 : 0, latencyMs: engines?.comfy?.online ? 2 : null },
      { name: 'Ollama 模型服务', url: ollamaUrl, online: Boolean(engines?.ollama?.online), status: engines?.ollama?.online ? 200 : 0, latencyMs: engines?.ollama?.online ? 2 : null },
      { name: 'llama-server', url: llamaUrl, online: Boolean(engines?.llama?.online), status: engines?.llama?.online ? 200 : 0, latencyMs: engines?.llama?.online ? 2 : null },
      pStrata,
      pTts,
      pWhisper,
    ];
  }

  // ---- Module 1: GPU Power Limit + Active GPU Processes + Thermal/VRAM Guard ----
  async function probeGpuExtended({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedGpuExt && (now - cachedGpuExtAt) < 2500) {
      return cachedGpuExt;
    }
    const bin = smiBin || (smiBin = resolveNvidiaSmiBin());
    const powerRanges = {};
    const processMap = new Map();
    try {
      const [pwrRes, appRes] = await Promise.all([
        execFileFn(
          bin,
          ['--query-gpu=index,power.limit,power.min_limit,power.max_limit,power.default_limit', '--format=csv,noheader,nounits'],
          { timeout: 2500, windowsHide: true, maxBuffer: 256 * 1024 },
        ).catch(() => ({ stdout: '' })),
        execFileFn(
          bin,
          ['--query-compute-apps=gpu_uuid,process_name,used_memory', '--format=csv,noheader,nounits'],
          { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 },
        ).catch(() => ({ stdout: '' })),
      ]);

      for (const line of String(pwrRes?.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const cols = line.split(',').map((c) => c.trim());
        if (cols.length < 5) continue;
        const idx = parseFiniteNum(cols[0]);
        if (idx === null) continue;
        const limitW = parseFiniteNum(cols[1]);
        const minW = parseFiniteNum(cols[2]);
        const maxW = parseFiniteNum(cols[3]);
        const defaultW = parseFiniteNum(cols[4]);
        powerRanges[Math.round(idx)] = {
          limitW: limitW !== null ? Math.round(limitW) : null,
          minW: minW !== null ? Math.round(minW) : null,
          maxW: maxW !== null ? Math.round(maxW) : null,
          defaultW: defaultW !== null ? Math.round(defaultW) : null,
        };
      }

      for (const line of String(appRes?.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const cols = line.split(',').map((c) => c.trim());
        if (cols.length < 3) continue;
        const memMB = parseFiniteNum(cols[cols.length - 1]);
        const rawName = cols.slice(1, cols.length - 1).join(', ');
        const info = classifyGpuProcess(rawName);
        const key = `${info.category}:${info.name}`;
        const prev = processMap.get(key) || { name: info.name, category: info.category, priority: info.priority, count: 0, vramMB: 0 };
        prev.count += 1;
        if (memMB !== null && memMB > 0) prev.vramMB += Math.round(memMB);
        processMap.set(key, prev);
      }
    } catch { /* ignore if nvidia-smi unavailable */ }

    const processes = [...processMap.values()]
      .sort((a, b) => a.priority - b.priority || b.vramMB - a.vramMB || b.count - a.count)
      .slice(0, 16)
      .map(({ priority, ...rest }) => rest);

    cachedGpuExt = { powerRanges, processes };
    cachedGpuExtAt = nowFn();
    return cachedGpuExt;
  }

  async function setGpuPowerLimit({ gpuIndex = 0, watts } = {}) {
    const idx = Math.max(0, Math.round(Number(gpuIndex) || 0));
    const targetW = Math.round(Number(watts));
    if (!Number.isFinite(targetW) || targetW < 50 || targetW > 1000) {
      throw new Error('功耗墙数值无效');
    }
    const ext = await probeGpuExtended({ force: true });
    const range = ext.powerRanges[idx];
    if (range?.minW && targetW < range.minW) {
      throw new Error(`GPU #${idx} 最低功耗墙为 ${range.minW}W`);
    }
    if (range?.maxW && targetW > range.maxW) {
      throw new Error(`GPU #${idx} 最高功耗墙为 ${range.maxW}W`);
    }
    const bin = smiBin || (smiBin = resolveNvidiaSmiBin());
    try {
      await execFileFn(bin, ['-i', String(idx), '-pl', String(targetW)], { timeout: 4000, windowsHide: true });
    } catch (err) {
      const msg = String(err?.stderr || err?.stdout || err?.message || err);
      if (/permission|insufficient|administrator|root|denied/i.test(msg)) {
        throw new Error('调节显卡功耗墙需要以管理员身份运行 Agent Chat 或本机协作引擎');
      }
      throw new Error(`设置 GPU #${idx} 功耗墙失败：${msg.slice(0, 140)}`);
    }
    cachedGpuExt = null;
    pushLog('gpu', `⚡ 已将 GPU #${idx} 功耗墙设定为 ${targetW}W`);
    return { ok: true, gpuIndex: idx, watts: targetW };
  }

  function evaluateHardwareGuard(hardware) {
    const alerts = [];
    if (!state.hardwareGuard.enabled) return alerts;
    const gpus = Array.isArray(hardware?.gpus) ? hardware.gpus : [];
    const now = nowFn();
    let needAutoFree = false;
    for (const g of gpus) {
      if (g.tempC !== null && g.tempC >= state.hardwareGuard.maxTempC) {
        alerts.push({
          level: 'critical',
          code: 'gpu_temp_high',
          message: `GPU #${g.index} 温度达到 ${g.tempC}°C（告警阈值 ${state.hardwareGuard.maxTempC}°C），建议降低功耗墙或暂停连续出图`,
          ts: now,
        });
      }
      if (g.vramPct !== null && g.vramPct >= state.hardwareGuard.maxVramPct) {
        alerts.push({
          level: 'warn',
          code: 'gpu_vram_high',
          message: `GPU #${g.index} 显存占用达到 ${g.vramPct}%（告警阈值 ${state.hardwareGuard.maxVramPct}%）`,
          ts: now,
        });
        if (state.hardwareGuard.autoFreeOnVramSpike && (now - lastAutoGuardFreeAt) > 60_000) {
          needAutoFree = true;
        }
      }
    }
    if (needAutoFree) {
      lastAutoGuardFreeAt = now;
      pushLog('guard', `🛡️ 显存触及 ${state.hardwareGuard.maxVramPct}% 警戒线，触发自动预防性显存清理`);
      releaseVram({ target: 'all', force: false }).catch(() => {});
    }
    return alerts;
  }

  // ---- Phase 2: Ollama Control ----
  async function loadOllamaModel(modelName, { keepAlive = '15m' } = {}) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: keepAlive, stream: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`加载 Ollama 模型失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    cachedEngines = null;
    pushLog('ollama', `Ollama 已预热加载模型：${model}`);
    return { ok: true, model };
  }

  async function unloadOllamaModel(modelName) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: 0, stream: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`卸载 Ollama 模型失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    cachedEngines = null;
    pushLog('ollama', `Ollama 已卸载模型释放显存：${model}`);
    return { ok: true, model };
  }

  async function benchmarkOllamaModel(modelName) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const t0 = nowFn();
    const resp = await fetchImpl(`${url}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: 'Write one short sentence about GPU computing.',
        stream: false,
        options: { num_predict: 48, temperature: 0.2 },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Ollama 测速失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    const data = await resp.json();
    const elapsedMs = Math.max(1, nowFn() - t0);
    const evalCount = Number(data?.eval_count) || 0;
    const evalNs = Number(data?.eval_duration) || 0;
    const promptNs = Number(data?.prompt_eval_duration) || 0;
    const tokensPerSec = evalCount > 0 && evalNs > 0
      ? Math.round((evalCount / (evalNs / 1e9)) * 10) / 10
      : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
    const ttftMs = promptNs > 0 ? Math.round(promptNs / 1e6) : elapsedMs;
    cachedEngines = null;
    pushLog('bench', `Ollama 测速 ${model}：${tokensPerSec} tok/s（首字 ${ttftMs}ms）`);
    return { model, tokensPerSec, evalCount, ttftMs, elapsedMs };
  }

  async function pullOllamaModel(modelName) {
    const model = String(modelName || '').trim().slice(0, 160);
    if (!model || !/^[a-zA-Z0-9._:/-]+$/.test(model)) {
      throw new Error('模型名称格式无效（示例：qwen4:35b-a3b 或 hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M）');
    }
    if (ollamaPullJob?.active) {
      throw new Error(`已有模型正在拉取中：${ollamaPullJob.model} (${ollamaPullJob.pct}%)`);
    }
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    ollamaPullJob = {
      model,
      active: true,
      status: '连接 Ollama 拉取中…',
      pct: 0,
      completedMB: 0,
      totalMB: 0,
      error: '',
      startedAt: nowFn(),
    };
    pushLog('ollama', `开始拉取 Ollama 模型：${model}`);

    // Run streaming pull in background so HTTP response returns immediately and UI polls live progress
    (async () => {
      try {
        const resp = await fetchImpl(`${url}/api/pull`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: model, stream: true }),
          redirect: 'error',
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => '');
          throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 140)}`);
        }
        const reader = resp.body?.getReader?.();
        if (reader) {
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const evt = JSON.parse(line);
                if (evt.error) throw new Error(evt.error);
                if (evt.status) ollamaPullJob.status = String(evt.status).slice(0, 80);
                if (Number(evt.total) > 0) {
                  ollamaPullJob.totalMB = Math.round(Number(evt.total) / (1024 * 1024));
                  ollamaPullJob.completedMB = Math.round((Number(evt.completed) || 0) / (1024 * 1024));
                  ollamaPullJob.pct = Math.max(0, Math.min(100, Math.round((Number(evt.completed || 0) / Number(evt.total)) * 100)));
                }
              } catch (parseErr) {
                if (parseErr?.message && !/JSON/i.test(parseErr.message)) throw parseErr;
              }
            }
          }
        }
        ollamaPullJob.active = false;
        ollamaPullJob.pct = 100;
        ollamaPullJob.status = '下载完成';
        cachedEngines = null;
        pushLog('ollama', `✅ Ollama 模型拉取完成：${model}`);
      } catch (err) {
        ollamaPullJob.active = false;
        ollamaPullJob.error = String(err?.message || err).slice(0, 160);
        ollamaPullJob.status = '拉取失败';
        pushLog('ollama', `Ollama 模型拉取失败 (${model})：${ollamaPullJob.error}`);
      }
    })();

    return { ok: true, pullJob: { ...ollamaPullJob } };
  }

  async function deleteOllamaModel(modelName) {
    const model = String(modelName || '').trim();
    if (!model) throw new Error('模型名不能为空');
    const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const resp = await fetchImpl(`${url}/api/delete`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`删除 Ollama 模型失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    cachedEngines = null;
    pushLog('ollama', `已从本地磁盘删除 Ollama 模型：${model}`);
    return { ok: true, model };
  }

  async function searchCommunityModels({ query = '', sort = 'downloads', limit = 24 } = {}) {
    const q = String(query || '').trim().slice(0, 80);
    const sortKey = ['downloads', 'likes', 'trendingScore'].includes(sort) ? sort : 'downloads';
    const lim = Math.max(6, Math.min(40, Math.round(Number(limit) || 24)));
    const params = new URLSearchParams({
      filter: 'gguf',
      sort: sortKey,
      direction: '-1',
      limit: String(lim),
    });
    if (q) params.set('search', q);
    const resp = await fetchImpl(`https://huggingface.co/api/models?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      throw new Error(`HuggingFace 模型库搜索失败 (${resp.status})`);
    }
    const raw = await resp.json();
    const list = (Array.isArray(raw) ? raw : []).map((m) => {
      const id = String(m?.id || '').trim();
      const [author = '', repo = id] = id.split('/');
      const tags = Array.isArray(m?.tags) ? m.tags.filter((t) => typeof t === 'string' && !t.startsWith('license:') && !t.startsWith('base_model:') && !t.startsWith('arxiv:') && !t.startsWith('region:')).slice(0, 5) : [];
      return {
        id,
        author,
        repo,
        downloads: Number(m?.downloads) || 0,
        likes: Number(m?.likes) || 0,
        tags,
        hfUrl: `https://huggingface.co/${id}`,
      };
    }).filter((m) => m.id);
    return { ok: true, query: q, sort: sortKey, models: list };
  }

  async function quickChatTest({ engine = 'ollama', model = '', prompt = '' } = {}) {
    const eng = engine === 'llama' ? 'llama' : 'ollama';
    const text = String(prompt || '').trim().slice(0, 1500);
    if (!text) throw new Error('请输入要测试的问题');
    const beforeHw = await systemMonitor.getSnapshot({ force: true }).catch(() => null);
    const beforeVram = Number(beforeHw?.gpus?.[0]?.memUsedMB) || 0;
    const t0 = nowFn();

    let reply = '';
    let tokensPerSec = 0;
    let ttftMs = 0;
    let evalCount = 0;
    let usedModel = String(model || '').trim();

    if (eng === 'ollama') {
      if (!usedModel) throw new Error('请选择要测试的 Ollama 模型');
      const url = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
      const resp = await fetchImpl(`${url}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: usedModel,
          messages: [{ role: 'user', content: text }],
          stream: false,
          options: { num_predict: 256 },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`Ollama 对话测试失败 (${resp.status}): ${errTxt.slice(0, 160)}`);
      }
      const data = await resp.json();
      const elapsedMs = Math.max(1, nowFn() - t0);
      reply = String(data?.message?.content || data?.message?.thinking || '').trim();
      evalCount = Number(data?.eval_count) || 0;
      const evalNs = Number(data?.eval_duration) || 0;
      const promptNs = Number(data?.prompt_eval_duration) || 0;
      tokensPerSec = evalCount > 0 && evalNs > 0
        ? Math.round((evalCount / (evalNs / 1e9)) * 10) / 10
        : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
      ttftMs = promptNs > 0 ? Math.round(promptNs / 1e6) : elapsedMs;
    } else {
      const url = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
      const resp = await fetchImpl(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: usedModel || managedLlamaModel || 'local',
          messages: [{ role: 'user', content: text }],
          max_tokens: 256,
          stream: false,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`llama-server 对话测试失败 (${resp.status}): ${errTxt.slice(0, 160)}`);
      }
      const data = await resp.json();
      const elapsedMs = Math.max(1, nowFn() - t0);
      const msg = data?.choices?.[0]?.message || {};
      reply = String(msg.content || msg.reasoning_content || '').trim();
      usedModel = String(data?.model || usedModel || managedLlamaModel || 'llama-server');
      evalCount = Number(data?.usage?.completion_tokens || data?.timings?.predicted_n || 0);
      const nativeTps = Number(data?.timings?.predicted_per_second);
      tokensPerSec = Number.isFinite(nativeTps) && nativeTps > 0
        ? Math.round(nativeTps * 10) / 10
        : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
      ttftMs = Number.isFinite(Number(data?.timings?.prompt_ms))
        ? Math.round(Number(data.timings.prompt_ms))
        : elapsedMs;
    }

    const afterHw = await systemMonitor.getSnapshot({ force: true }).catch(() => null);
    const afterVram = Number(afterHw?.gpus?.[0]?.memUsedMB) || beforeVram;
    const vramDeltaMB = Math.round(afterVram - beforeVram);
    cachedEngines = null;
    pushLog('sandbox', `秒测沙盒 (${eng}/${usedModel})：${tokensPerSec} tok/s · 首字 ${ttftMs}ms`);
    return { engine: eng, model: usedModel, reply, tokensPerSec, ttftMs, evalCount, vramDeltaMB };
  }

  // ---- Phase 2: Managed llama-server Launcher ----
  async function startLlamaServer(override = {}) {
    if (llamaStarting || (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed)) {
      throw new Error('托管的 llama-server 正在启动或已在运行中，请先停止后再重新启动');
    }
    llamaStarting = true;
    try {
      const cfg = { ...state.llamaConfig, ...override };
      const binPath = String(cfg.binPath || '').trim();
      const modelsDir = String(cfg.modelsDir || '').trim();
      const selectedModel = String(cfg.selectedModel || '').trim();
      if (!binPath || !fs.existsSync(binPath) || !fs.statSync(binPath).isFile()) {
        throw new Error('请先配置有效的 llama-server 可执行文件路径');
      }
      if (!modelsDir || !fs.existsSync(modelsDir) || !fs.statSync(modelsDir).isDirectory()) {
        throw new Error('请先配置有效的 GGUF 模型目录');
      }
      if (!selectedModel || !selectedModel.toLowerCase().endsWith('.gguf')) {
        throw new Error('请先选择一个 .gguf 模型文件');
      }
      const rootReal = fs.realpathSync(path.resolve(modelsDir));
      const modelAbs = path.resolve(rootReal, selectedModel);
      if (!fs.existsSync(modelAbs) || !isInsideRoot(rootReal, modelAbs)) {
        throw new Error('所选 GGUF 模型不存在或越出模型目录');
      }

      const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8080)));
      const ngl = Math.max(0, Math.min(999, Math.round(Number(cfg.ngl ?? 99))));
      const ctxSize = Math.max(512, Math.min(262144, Math.round(Number(cfg.ctxSize) || 8192)));

      const args = [
        '-m', modelAbs,
        '--host', '127.0.0.1',
        '--port', String(port),
        '-ngl', String(ngl),
        '-c', String(ctxSize),
      ];
      if (cfg.disableThinking) {
        args.push('--reasoning-budget', '0');
      }

      llamaLogs.length = 0;
      pushLlamaLog(`启动命令: ${path.basename(binPath)} ${args.join(' ')}`);
      const child = spawnImpl(binPath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      managedLlamaProc = child;
      managedLlamaModel = path.basename(modelAbs);
      managedLlamaStartedAt = nowFn();
      state.llamaUrl = `http://127.0.0.1:${port}`;
      saveState();

      child.stdout?.on('data', (d) => pushLlamaLog(d.toString('utf8')));
      child.stderr?.on('data', (d) => pushLlamaLog(d.toString('utf8')));
      child.on('exit', (code, signal) => {
        pushLlamaLog(`llama-server 已退出 (code=${code}, signal=${signal || 'none'})`);
        if (managedLlamaProc === child) {
          managedLlamaProc = null;
          managedLlamaModel = '';
          managedLlamaStartedAt = 0;
          cachedEngines = null;
        }
      });
      child.on('error', (err) => {
        pushLlamaLog(`llama-server 进程出错: ${err?.message || err}`);
        if (managedLlamaProc === child) {
          managedLlamaProc = null;
          managedLlamaModel = '';
          managedLlamaStartedAt = 0;
          cachedEngines = null;
        }
      });

      cachedEngines = null;
      pushLog('llama', `已启动 llama-server：${managedLlamaModel} (:${port}, ngl=${ngl}, ctx=${ctxSize})`);
      return { ok: true, model: managedLlamaModel, port, url: state.llamaUrl };
    } finally {
      llamaStarting = false;
    }
  }

  async function stopLlamaServer() {
    const child = managedLlamaProc;
    if (!child || child.exitCode !== null || child.killed) {
      managedLlamaProc = null;
      managedLlamaModel = '';
      managedLlamaStartedAt = 0;
      return { ok: true, wasRunning: false };
    }
    const stoppedModel = managedLlamaModel;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', finish);
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        finish();
      }, 3000);
      killTimer.unref?.();
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
    managedLlamaProc = null;
    managedLlamaModel = '';
    managedLlamaStartedAt = 0;
    cachedEngines = null;
    pushLog('llama', `已停止托管的 llama-server${stoppedModel ? ` (${stoppedModel})` : ''}`);
    return { ok: true, wasRunning: true, stoppedModel };
  }

  async function benchmarkLlamaServer() {
    const url = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
    const t0 = nowFn();
    const resp = await fetchImpl(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: managedLlamaModel || 'local',
        messages: [{ role: 'user', content: 'Write one short sentence about GPU acceleration.' }],
        max_tokens: 48,
        temperature: 0.2,
        stream: false,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`llama-server 测速失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    const data = await resp.json();
    const elapsedMs = Math.max(1, nowFn() - t0);
    const nativeTps = Number(data?.timings?.predicted_per_second);
    const evalCount = Number(data?.usage?.completion_tokens || data?.timings?.predicted_n || 0);
    const tokensPerSec = Number.isFinite(nativeTps) && nativeTps > 0
      ? Math.round(nativeTps * 10) / 10
      : Math.round((evalCount / (elapsedMs / 1000)) * 10) / 10;
    const ttftMs = Number.isFinite(Number(data?.timings?.prompt_ms))
      ? Math.round(Number(data.timings.prompt_ms))
      : elapsedMs;
    pushLog('bench', `llama-server 测速：${tokensPerSec} tok/s（首字 ${ttftMs}ms）`);
    return { model: data?.model || managedLlamaModel || 'llama-server', tokensPerSec, evalCount, ttftMs, elapsedMs };
  }

  // ---- Phase 1 + 2: VRAM Release ----
  async function releaseVram({ target = 'all', force = false } = {}) {
    const t = ['all', 'comfy', 'ollama', 'llama'].includes(target) ? target : 'all';
    const engines = await probeEngines({ force: true });
    const result = {
      target: t,
      comfy: { attempted: false, ok: false, skipped: '', message: '' },
      ollama: { attempted: false, unloaded: [], failed: [] },
      llama: { attempted: false, stopped: false },
    };

    if (t === 'all' || t === 'comfy') {
      if (engines.comfy.online) {
        result.comfy.attempted = true;
        const queueBusyOrUnknown = !engines.comfy.queueKnown
          || (engines.comfy.queueRunning || 0) > 0
          || (engines.comfy.queuePending || 0) > 0;
        if (!force && queueBusyOrUnknown) {
          result.comfy.skipped = engines.comfy.queueKnown ? 'queue_active' : 'queue_unknown';
          result.comfy.message = engines.comfy.queueKnown
            ? `ComfyUI 仍有 ${(engines.comfy.queueRunning || 0) + (engines.comfy.queuePending || 0)} 个任务在运行，已跳过以防打断出图`
            : 'ComfyUI 队列状态暂不可读（可能正忙），已安全跳过释放';
        } else {
          try {
            const client = getComfyClient?.();
            if (client && typeof client.freeMemory === 'function') {
              await client.freeMemory({ unloadModels: true, freeMemory: true });
            } else {
              const resp = await fetchImpl(`${engines.comfy.url}/free`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ unload_models: true, free_memory: true }),
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
              });
              if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            }
            result.comfy.ok = true;
            result.comfy.message = 'ComfyUI 模型与显存缓存已释放';
          } catch (err) {
            result.comfy.message = `ComfyUI 释放失败: ${err?.message || err}`;
          }
        }
      } else {
        result.comfy.message = 'ComfyUI 当前未运行';
      }
    }

    if (t === 'all' || t === 'ollama') {
      if (engines.ollama.online && engines.ollama.loadedModels.length > 0) {
        result.ollama.attempted = true;
        for (const m of engines.ollama.loadedModels) {
          try {
            const resp = await fetchImpl(`${engines.ollama.url}/api/generate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: m.name, prompt: '', keep_alive: 0, stream: false }),
              redirect: 'error',
              signal: AbortSignal.timeout(8000),
            });
            if (resp.ok) result.ollama.unloaded.push(m.name);
            else result.ollama.failed.push(m.name);
          } catch {
            result.ollama.failed.push(m.name);
          }
        }
      }
    }

    if (t === 'all' || t === 'llama') {
      if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
        result.llama.attempted = true;
        const stopRes = await stopLlamaServer();
        result.llama.stopped = Boolean(stopRes.wasRunning);
      }
    }

    cachedEngines = null;
    const summaryParts = [];
    if (result.comfy.ok) summaryParts.push('ComfyUI 显存已清');
    else if (result.comfy.skipped) summaryParts.push('ComfyUI 运行中已保护跳过');
    if (result.ollama.unloaded.length) summaryParts.push(`Ollama 已卸载 ${result.ollama.unloaded.length} 个模型`);
    if (result.llama.stopped) summaryParts.push('托管 llama-server 已停止');
    if (!summaryParts.length) summaryParts.push('当前无需释放或引擎未驻留显存');
    pushLog('vram', `显存释放 (${t})：${summaryParts.join('；')}`);
    return result;
  }

  // ---- Phase 3: Automatic VRAM Orchestrator ----
  async function prepareVramForComfy({ requiredFreeMB = null } = {}) {
    if (!state.vramPolicy.autoYieldOnComfyRun || state.profile === 'chat') {
      return { yielded: false, reason: state.profile === 'chat' ? 'chat_priority' : 'policy_disabled' };
    }
    const thresholdMB = Math.max(512, Number(requiredFreeMB) || state.vramPolicy.minFreeVramMB || 3072);
    const [hw, engines] = await Promise.all([
      systemMonitor.getSnapshot({ force: true }),
      probeEngines({ force: true }),
    ]);
    const primaryGpu = Array.isArray(hw?.gpus) && hw.gpus[0] ? hw.gpus[0] : null;
    const freeMB = primaryGpu && primaryGpu.memTotalMB !== null && primaryGpu.memUsedMB !== null
      ? Math.max(0, primaryGpu.memTotalMB - primaryGpu.memUsedMB)
      : Infinity;

    const shouldYield = state.profile === 'creative' || freeMB < thresholdMB;
    if (!shouldYield) {
      return { yielded: false, reason: 'enough_vram', freeMB };
    }

    const unloadedOllama = [];
    if (engines.ollama.online && engines.ollama.loadedModels.length > 0) {
      for (const m of engines.ollama.loadedModels) {
        try {
          await unloadOllamaModel(m.name);
          unloadedOllama.push(m.name);
        } catch {}
      }
    }

    let stoppedLlama = false;
    if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
      const stopRes = await stopLlamaServer();
      stoppedLlama = Boolean(stopRes.wasRunning);
    }

    if (unloadedOllama.length || stoppedLlama) {
      yieldedState = {
        ollamaModels: unloadedOllama,
        llamaWasRunning: stoppedLlama,
        yieldedAt: nowFn(),
      };
      const parts = [];
      if (unloadedOllama.length) parts.push(`卸载 Ollama (${unloadedOllama.join(', ')})`);
      if (stoppedLlama) parts.push('挂起托管 llama-server');
      pushLog('orchestrator', `⚡ 出图前自动显存让位：${parts.join(' + ')}`);
      return { yielded: true, unloadedOllama, stoppedLlama, freeMB };
    }
    return { yielded: false, reason: 'nothing_to_yield', freeMB };
  }

  async function onComfyIdle() {
    const engines = await probeEngines({ force: true });
    const definitelyIdle = engines.comfy.online
      && engines.comfy.queueKnown === true
      && engines.comfy.queueRunning === 0
      && engines.comfy.queuePending === 0;
    if (engines.comfy.online && !definitelyIdle) {
      return { acted: false, reason: engines.comfy.queueKnown ? 'queue_still_active' : 'queue_unknown' };
    }

    let freedComfy = false;
    if ((state.profile === 'chat' || state.vramPolicy.autoFreeComfyOnIdle) && engines.comfy.online && engines.comfy.vramMB > 128) {
      const res = await releaseVram({ target: 'comfy', force: false });
      freedComfy = Boolean(res.comfy.ok);
    }

    let restoredLlama = false;
    if (yieldedState.llamaWasRunning && state.vramPolicy.autoRestoreLlamaAfterComfy && state.profile !== 'standby') {
      try {
        await startLlamaServer();
        restoredLlama = true;
        pushLog('orchestrator', '⚡ 出图结束，已自动拉起此前让位的 llama-server');
      } catch (err) {
        pushLog('orchestrator', `自动恢复 llama-server 失败：${err?.message || err}`);
      }
    }
    yieldedState = { ollamaModels: [], llamaWasRunning: false, yieldedAt: 0 };
    return { acted: freedComfy || restoredLlama, freedComfy, restoredLlama };
  }

  async function setProfile(profileId) {
    const id = String(profileId || '').trim();
    if (!VALID_PROFILE_IDS.has(id)) {
      throw new Error(`未知算力情景模式: ${id}`);
    }
    state.profile = id;
    state.profileUpdatedAt = nowFn();
    if (id === 'chat') {
      state.vramPolicy.autoFreeComfyOnIdle = true;
    } else if (id === 'creative') {
      state.vramPolicy.autoYieldOnComfyRun = true;
      state.vramPolicy.autoFreeComfyOnIdle = false;
    }
    saveState();
    pushLog('profile', `切换情景模式 → ${COMPUTE_PROFILES[id].name}`);

    let releaseResult = null;
    if (id === 'standby') {
      releaseResult = await releaseVram({ target: 'all', force: false });
    }
    return {
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[id],
      profileUpdatedAt: state.profileUpdatedAt,
      releaseResult,
    };
  }

  async function getOverview({ force = false } = {}) {
    const [hardware, engines, gpuExt, storage] = await Promise.all([
      systemMonitor.getSnapshot({ force }),
      probeEngines({ force }),
      probeGpuExtended({ force }),
      scanAiStorage({ force: false }),
    ]);
    const portMatrix = await probePortMatrix(engines);
    const vramBreakdown = computeVramBreakdown(hardware?.gpus || [], {
      comfyVramMB: engines.comfy.vramMB,
      ollamaVramMB: engines.ollama.vramMB,
      llamaVramMB: engines.llama.vramMB,
    });
    const alerts = evaluateHardwareGuard(hardware);
    const ggufModels = scanGgufModels(state.llamaConfig.modelsDir);
    return {
      sampledAt: nowFn(),
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[state.profile] || COMPUTE_PROFILES.balanced,
      profiles: Object.values(COMPUTE_PROFILES),
      profileUpdatedAt: state.profileUpdatedAt,
      hardware,
      engines,
      vramBreakdown,
      gpuPowerRanges: gpuExt.powerRanges,
      gpuProcesses: gpuExt.processes,
      hardwareGuard: { ...state.hardwareGuard },
      alerts,
      curatedOllamaModels: CURATED_OLLAMA_MODELS,
      ollamaPullJob: ollamaPullJob ? { ...ollamaPullJob } : null,
      storage,
      portMatrix,
      extraEngines: { ...state.extraEngines },
      llamaConfig: { ...state.llamaConfig },
      ggufModels,
      llamaLogs: llamaLogs.slice(-25),
      vramPolicy: { ...state.vramPolicy },
      orchestrator: { ...yieldedState },
      logs: actionLogs.slice(0, 14),
    };
  }

  return {
    getOverview,
    setProfile,
    updateConfig,
    releaseVram,
    setGpuPowerLimit,
    scanAiStorage,
    manageCustomModelDir,
    loadOllamaModel,
    unloadOllamaModel,
    benchmarkOllamaModel,
    pullOllamaModel,
    deleteOllamaModel,
    searchCommunityModels,
    quickChatTest,
    startLlamaServer,
    stopLlamaServer,
    benchmarkLlamaServer,
    prepareVramForComfy,
    onComfyIdle,
    getState: () => ({ ...state }),
  };
}
