/**
 * Local AI Compute Hub & VRAM Orchestrator (`src/comfy-studio/compute-hub.js`).
 *
 * Phase 1: Multi-GPU telemetry aggregation, engine-reported VRAM breakdown, Compute Profiles, one-click VRAM release.
 * Phase 2: Full Ollama model control (list/load/unload/benchmark tok/s) & managed `llama-server` GGUF launcher/logs/benchmark.
 * Phase 3: Automatic VRAM Orchestrator (`prepareVramForComfy` & `onComfyIdle`) with conflict protection & restore tracking.
 */

import { runLocalToolChat, hasPrivateMarker } from '../local-mcp/model-tools.js';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { createScanCache, dirSizeBytes, probeDrives, scanGgufModels, scanStrataModels, within } from './compute-inventory.js';
export { scanLocalModelFiles, scanGgufModels, scanStrataModels } from './compute-inventory.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const WIN_NVIDIA_SMI_CANDIDATES = [
  'C:\\Windows\\System32\\nvidia-smi.exe',
  'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
];

async function resolveNvidiaSmiBin() {
  if (process.platform === 'win32') {
    for (const p of WIN_NVIDIA_SMI_CANDIDATES) {
      try { if ((await fs.promises.stat(p)).isFile()) return p; } catch {}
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
  if (low.includes('strata')) return { name: base, category: 'ai-strata', priority: 1 };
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
  { id: 'hf.co/unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M', name: 'Unsloth Qwen4 35B-A3B (UD)', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 44440000, cat: 'mod', tag: '4440万下载', desc: 'Unsloth 动态量化版 Qwen4 MoE，仅激活 3B 参数，适配 llama.cpp / Strata 特调内核' },
  { id: 'hf.co/AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:Q4_K_M', name: 'Qwen4 35B-A3B Uncensored', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 18920000, cat: 'mod', tag: '1890万下载', desc: '爆火解限魔改版 Qwen4 MoE，保留极强逻辑与创作自由度，支持直下 GGUF' },
  { id: 'hf.co/SC117/Qwen4-35B-A3B-abliterated-UD-GGUF:Q4_K_M', name: 'Qwen4 35B-A3B Abliterated', vramHint: '~20 GB', vramGB: 20, isMoe: true, strataReady: true, downloads: 11220000, cat: 'mod', tag: '1120万下载', desc: 'SC117 去拒绝微调版 Qwen4 UD 量化，社区口碑极高的全能魔改' },
  { id: 'hf.co/unsloth/Qwen3.8-Flash-Next-GGUF:Q4_K_M', name: 'Unsloth Qwen3.8-Flash-Next (125B MoE)', vramHint: '~48 GB / MoE卸载', vramGB: 48, isMoe: true, strataReady: true, downloads: 9690000, cat: 'mod', tag: '969万下载 · Strata神模', desc: '125B 巨型 MoE 旗舰，配合 Strata 各代显卡特调内核或 llama.cpp --n-cpu-moe 高效运行' },
  { id: 'hf.co/ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next GSQ-RCO (125B)', vramHint: '~42 GB / MoE卸载', vramGB: 42, isMoe: true, strataReady: true, downloads: 8000000, cat: 'mod', tag: '800万下载 · GSQ-RCO', desc: 'ISTA-DASLab 低损压缩量化版 125B MoE，Strata 显卡特调内核黄金搭档' },
  { id: 'hf.co/agentionai/Qwen3.8-Flash-Next-Gyro-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next Gyro (125B)', vramHint: '~45 GB / MoE卸载', vramGB: 45, isMoe: true, strataReady: true, downloads: 3480000, cat: 'mod', tag: '348万下载 · Agent强改', desc: '针对 Agent 工具调用与长程规划定向强化的 125B MoE 社区魔改' },
  { id: 'hf.co/SC117/Qwen3.8-Flash-Next-GSQ-RCO-abliterated-GGUF:Q4_K_M', name: 'SC117 Qwen3.8-Flash-Next Abliterated', vramHint: '~42 GB / MoE卸载', vramGB: 42, isMoe: true, strataReady: true, downloads: 3150000, cat: 'mod', tag: '315万下载 · 去审查125B', desc: 'SC117 去审查魔改 + GSQ-RCO 压缩版 125B MoE，Strata / llama.cpp 玩家最爱' },
  { id: 'hf.co/strata-engine/Qwen4-35B-A3B-Strata:Q4_K_M', name: 'Strata 官方 Qwen4 35B-A3B 专版', vramHint: '~18 GB / Strata', vramGB: 18, isMoe: true, strataReady: true, downloads: 2800000, cat: 'mod', tag: '280万下载 · Strata原生', desc: 'strata-engine 官方专版 Qwen4 MoE，充分发挥各代显卡特调内核吞吐优势' },
  { id: 'hf.co/unsloth/DeepSeek-V4.1-Flash-1214-GGUF:Q4_K_M', name: 'Unsloth DeepSeek-V4.1-Flash (MoE)', vramHint: '~38 GB / MoE卸载', vramGB: 38, isMoe: true, strataReady: true, downloads: 2100000, cat: 'reasoning', tag: '210万下载 · DS-V4.1', desc: 'DeepSeek-V4.1-Flash 满血 MoE 社区最热量化版，适配 Strata / llama.cpp 混合推理' },
  { id: 'hf.co/huihui-ai/Huihui-Qwen3.8-Flash-Next-abliterated-v2-GGUF:Q4_K_M', name: 'Huihui Qwen3.8-Flash-Next 魔改 v2', vramHint: '~45 GB / MoE卸载', vramGB: 45, isMoe: true, strataReady: true, downloads: 1550000, cat: 'mod', tag: '155万下载 · huihui-ai', desc: 'huihui-ai 出品 125B 去审查 v2 版，中文语感与自由度拉满' },
  { id: 'hf.co/ISTA-DASLab/DeepSeek-V4.1-Flash-1017-GSQ-RCO-GGUF:Q4_K_M', name: 'DeepSeek-V4.1-Flash GSQ-RCO', vramHint: '~34 GB / MoE卸载', vramGB: 34, isMoe: true, strataReady: true, downloads: 1370000, cat: 'reasoning', tag: '137万下载 · 低比特MoE', desc: 'ISTA-DASLab GSQ-RCO 压缩版 DeepSeek-V4.1-Flash，专为消费级显卡特调推理打造' },
  { id: 'hf.co/mradermacher/DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic-GGUF:Q4_K_M', name: 'DeepSeek-V4-Pro 9B 蒸馏解限版', vramHint: '~6.5 GB', vramGB: 6.5, isMoe: false, strataReady: false, downloads: 1320000, cat: 'mod', tag: '132万下载 · DS蒸馏解限', desc: '社区爆火的 DeepSeek-V4-Pro 蒸馏 Qwen3.5 9B Heretic 解限版，12G 满血直跑' },
  { id: 'hf.co/mradermacher/DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic-GGUF:Q4_K_M', name: 'DeepSeek-V4-Pro 4B 蒸馏解限版', vramHint: '~3.2 GB', vramGB: 3.2, isMoe: false, strataReady: false, downloads: 1250000, cat: 'fast', tag: '125万下载 · 轻薄本DS', desc: '超轻量 DeepSeek-V4-Pro 4B 解限蒸馏版，核显/8G 显存极速推理' },
  { id: 'hf.co/SC117/Qwen4-35B-A3B-abliterated-Strata:Q4_K_M', name: 'SC117 Qwen4 35B-A3B Strata 魔改', vramHint: '~18 GB / Strata', vramGB: 18, isMoe: true, strataReady: true, downloads: 1200000, cat: 'mod', tag: '120万下载 · Strata魔改', desc: 'SC117 去审查 + Strata 原生封装，配合显卡特调内核获得高 tok/s' },
  { id: 'hf.co/huihui-ai/Huihui-DeepSeek-V4-Flash-abliterated-ds4-GGUF:Q4_K_M', name: 'Huihui DeepSeek-V4-Flash 去审查版', vramHint: '~36 GB / MoE卸载', vramGB: 36, isMoe: true, strataReady: true, downloads: 1120000, cat: 'mod', tag: '112万下载 · DS-V4解限', desc: 'huihui-ai 出品 DeepSeek-V4-Flash 去审查魔改，强推理且无过度拒绝' },
  { id: 'hf.co/Maximilian228/Qwen3.8-Flash-Next-NVFP4-GPTQ-Strata:Q4_K_M', name: 'Qwen3.8-Flash-Next NVFP4 Strata', vramHint: '~36 GB / Strata', vramGB: 36, isMoe: true, strataReady: true, downloads: 976000, cat: 'mod', tag: '97万下载 · NVFP4 Strata', desc: 'NVFP4 + Strata 专版，50系 Blackwell / 40系 Ada 显卡特调内核加速明显' },
  { id: 'hf.co/huihui-ai/Huihui-DeepSeek-V4.1-Flash-1017-abliterated-GGUF:Q4_K_M', name: 'Huihui DeepSeek-V4.1-Flash 魔改', vramHint: '~38 GB / MoE卸载', vramGB: 38, isMoe: true, strataReady: true, downloads: 348000, cat: 'mod', tag: 'DS-V4.1 解限', desc: '最新 DeepSeek-V4.1-Flash 去审查魔改版，适合 Strata / llama.cpp 跑高智商推理' },
  { id: 'hf.co/nokeepai/Qwen4-35B-A3B-Unbound-Strata:Q4_K_M', name: 'Qwen4 35B-A3B Unbound Strata', vramHint: '~18 GB / Strata', vramGB: 18, isMoe: true, strataReady: true, downloads: 289000, cat: 'mod', tag: 'Unbound Strata', desc: '社区热门 Unbound 解限版 Qwen4，原生适配 Strata 显卡特调内核' },
  { id: 'hf.co/mradermacher/Tenet-106B-A12B-GLM4.5-Unslop-v3-GGUF:Q4_K_M', name: 'GLM-4.5 106B-A12B Unslop v3', vramHint: '~46 GB / MoE卸载', vramGB: 46, isMoe: true, strataReady: true, downloads: 274000, cat: 'rp', tag: '106B 去AI味MoE', desc: '基于 GLM-4.5 106B MoE 的 Unslop 去八股文魔改，小说/长文创作神级手感' },
  { id: 'hf.co/unsloth/GLM-4.5-Air-GGUF:Q4_K_M', name: 'Unsloth GLM-4.5-Air (106B-A12B)', vramHint: '~44 GB / MoE卸载', vramGB: 44, isMoe: true, strataReady: true, downloads: 243000, cat: 'general', tag: '智谱 106B MoE', desc: '智谱 GLM-4.5-Air 开源 MoE 旗舰，激活仅 12B，中文与工具调用极强' },
  { id: 'hf.co/alesha-pro/Qwen3.8-Flash-Next-abliterated-GSQ-RCO-Strata-GGUF:Q4_K_M', name: 'Qwen3.8-Flash-Next Strata 魔改 GGUF', vramHint: '~40 GB / Strata', vramGB: 40, isMoe: true, strataReady: true, downloads: 223000, cat: 'mod', tag: 'Strata 去审查', desc: '适配 Strata 各代显卡特调内核的去审查 125B GGUF 魔改版' },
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
const ENGINE_PROBE_TIMEOUT_MS = 500;
const MAX_ACTION_LOGS = 24;
const MAX_LLAMA_LOGS = 80;

function validateHfMirrorUrl(raw) {
  try {
    const u = new URL(String(raw || 'https://huggingface.co').trim());
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return '';
    if (['https://huggingface.co', 'https://hf-mirror.com'].includes(u.origin)) return u.origin;
    if (['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin;
  } catch {}
  return '';
}

function isModelCdn(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    /(^|\.)(huggingface\.co|hf\.co|hf-mirror\.com)$/.test(url.hostname);
}

export function tokenizeCliArgs(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return [];
  if (/[\0\r\n]/.test(s)) throw new Error('启动参数不能包含换行或控制字符');
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < s.length && s[i + 1] === '"') {
        i += 1;
        cur += s[i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('附加启动参数中存在未闭合的引号');
  if (cur) out.push(cur);
  return out.slice(0, 120);
}

const BLOCKED_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'NODE_OPTIONS',
]);

export function parseSafeEnvVars(raw = '') {
  const out = {};
  for (const line of String(raw || '').split(/[\r\n;]+/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let tokens;
    try {
      tokens = tokenizeCliArgs(trimmed);
    } catch {
      tokens = trimmed.split(/\s+/);
    }
    for (const tok of tokens) {
      const eq = tok.indexOf('=');
      if (eq <= 0) continue;
      const key = tok.slice(0, eq).trim();
      const val = tok.slice(eq + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
      if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) continue;
      if (/[\0\r\n]/.test(val)) continue;
      out[key] = val.slice(0, 512);
    }
  }
  return out;
}

export function buildLlamaLaunchArgs(cfg = {}, modelAbs = '') {
  const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8080)));
  const presetPath = String(cfg.modelsPresetPath || '').trim();
  if (presetPath) {
    const args = ['--models-preset', presetPath, '--host', '127.0.0.1', '--port', String(port)];
    if (cfg.extraArgs) {
      args.push(...tokenizeCliArgs(cfg.extraArgs));
    }
    return args;
  }
  const ngl = Math.max(0, Math.min(999, Math.round(Number(cfg.ngl ?? 99))));
  const ctxSize = Math.max(512, Math.min(262144, Math.round(Number(cfg.ctxSize) || 8192)));
  const args = [
    '-m', modelAbs || String(cfg.selectedModel || '<model.gguf>'),
    '--host', '127.0.0.1',
    '--port', String(port),
    '-ngl', String(ngl),
    '-c', String(ctxSize),
  ];
  if (cfg.disableThinking) args.push('--reasoning-budget', '0');
  if (cfg.flashAttn === 'on' || cfg.flashAttn === 'off' || cfg.flashAttn === 'auto') {
    args.push('-fa', cfg.flashAttn);
  } else if (cfg.flashAttn === true) {
    args.push('-fa', 'on');
  }
  if (cfg.cacheTypeK && /^[a-z0-9_]+$/i.test(cfg.cacheTypeK)) args.push('-ctk', cfg.cacheTypeK);
  if (cfg.cacheTypeV && /^[a-z0-9_]+$/i.test(cfg.cacheTypeV)) args.push('-ctv', cfg.cacheTypeV);
  if (Number(cfg.batchSize) > 0) args.push('-b', String(Math.round(Number(cfg.batchSize))));
  if (Number(cfg.ubatchSize) > 0) args.push('-ub', String(Math.round(Number(cfg.ubatchSize))));
  if (Number(cfg.parallel) > 0) args.push('-np', String(Math.round(Number(cfg.parallel))));
  if (Number(cfg.threads) > 0) args.push('-t', String(Math.round(Number(cfg.threads))));
  if (Number(cfg.nCpuMoe) > 0) args.push('--n-cpu-moe', String(Math.round(Number(cfg.nCpuMoe))));
  if (['layer', 'row', 'none'].includes(cfg.splitMode)) args.push('-sm', cfg.splitMode);
  if (cfg.tensorSplit && /^[\d.,\s]+$/.test(String(cfg.tensorSplit).trim())) {
    args.push('-ts', String(cfg.tensorSplit).trim());
  }
  if (cfg.mainGpu !== '' && cfg.mainGpu !== undefined && cfg.mainGpu !== null && Number.isFinite(Number(cfg.mainGpu)) && Number(cfg.mainGpu) >= 0) {
    args.push('-mg', String(Math.round(Number(cfg.mainGpu))));
  }
  if (cfg.mmprojPath && String(cfg.mmprojPath).trim()) {
    args.push('--mmproj', String(cfg.mmprojPath).trim());
  }
  if (cfg.jinja) args.push('--jinja');
  if (cfg.mlock) args.push('--mlock');
  if (cfg.noMmap) args.push('--no-mmap');
  if (cfg.extraArgs) {
    args.push(...tokenizeCliArgs(cfg.extraArgs));
  }
  return args;
}

export function buildStrataLaunchArgs(cfg = {}, modelAbs = '') {
  const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8081)));
  const args = [];
  if (modelAbs || cfg.selectedModel) {
    args.push('--model', modelAbs || String(cfg.selectedModel));
  }
  args.push('--host', '127.0.0.1', '--port', String(port));
  if (Number(cfg.ctxSize) > 0) args.push('--ctx-size', String(Math.round(Number(cfg.ctxSize))));
  if (cfg.extraArgs) {
    args.push(...tokenizeCliArgs(cfg.extraArgs));
  }
  return args;
}

const KNOWN_KV_CACHE_TYPES = new Set(['f16', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl']);

export function diagnoseCliCommandPitfalls(raw = '', { engine = 'llama', fromIni = false } = {}) {
  const warnings = [];
  if (fromIni || engine !== 'llama') return warnings;
  const text = String(raw || '').trim();
  if (!text) return warnings;
  if (/(?:^|\s)--(?:load-on-startup|load-mode)(?:=|\s|$)/i.test(text)) {
    warnings.push({
      code: 'ini_only_flag',
      message: '检测到 --load-on-startup / --load-mode（部分版本仅支持写入 models.ini，放命令行会报错），建议改用上方 models.ini 模式或移除。',
    });
  }
  if (/(?:^|\s)--(?:mmproj-offload|jinja|mlock|no-mmap|kv-unified|moe-cache-fit|cache-idle-slots)\s+(?:true|false)(?=\s|$)/i.test(text)) {
    warnings.push({
      code: 'bool_literal_on_switch',
      message: '检测到开关参数后带了 true/false（如 --mmproj-offload true），llama-server 命令行开关不能加 true/false，请直接保留参数名或移除。',
    });
  }
  if (/(?:^|\s)--reasoning(?=\s+--)/i.test(text)) {
    warnings.push({
      code: 'bare_reasoning_flag',
      message: '检测到 --reasoning 后面直接跟了下一个 -- 参数，它会把下一个参数吞成自己的值而报错，应写为 --reasoning on 或 --reasoning off。',
    });
  }
  return warnings;
}

export function parseEngineCliCommand(raw = '', { engine = 'llama' } = {}) {
  const input = String(raw || '').trim();
  if (!input) throw new Error('请先粘贴启动命令或 models.ini 片段');

  // Detect raw INI block (e.g. copied from models.ini: key = value lines)
  const rawLines = input.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const nonCommentLines = rawLines.filter((l) => !l.startsWith('#') && !l.startsWith(';') && !(l.startsWith('[') && l.endsWith(']')));
  const iniKvCount = nonCommentLines.filter((l) => /^[a-zA-Z0-9_-]+\s*=\s*.+$/.test(l)).length;
  const looksLikeIni = iniKvCount >= 2 && !/^(?:["']?[^"'\s]*(?:llama-server|strata)(?:\.exe)?["']?\s+)?-/i.test(nonCommentLines[0] || '');

  let tokens = [];
  if (looksLikeIni) {
    for (const line of nonCommentLines) {
      const m = /^([a-zA-Z0-9_-]+)\s*=\s*(.+)$/.exec(line);
      if (!m) continue;
      const key = m[1].trim().toLowerCase();
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (val.toLowerCase() === 'true') {
        if (key === 'flash-attn' || key === 'fa') tokens.push('--flash-attn', 'on');
        else if (key === 'reasoning') tokens.push('--reasoning', 'on');
        else tokens.push(`--${key}`);
      } else if (val.toLowerCase() === 'false') {
        if (key === 'flash-attn' || key === 'fa') tokens.push('--flash-attn', 'off');
        else if (key === 'reasoning') tokens.push('--reasoning', 'off');
      } else {
        tokens.push(`--${key}`, val);
      }
    }
  } else {
    const joined = input
      .replace(/\s*[\\^`]\s*\r?\n\s*/g, ' ')
      .replace(/\r?\n+/g, ' ')
      .trim();
    tokens = tokenizeCliArgs(joined);
  }

  if (!tokens.length) throw new Error('未能解析出任何有效启动参数');

  const envPairs = [];
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    envPairs.push(tokens[idx]);
    idx += 1;
  }

  let binPath;
  if (idx < tokens.length && !tokens[idx].startsWith('-')) {
    const first = tokens[idx];
    if (/(?:llama-server|strata)(?:\.exe)?$/i.test(first) || /[\\/]/.test(first)) {
      if (/[\\/]/.test(first)) binPath = first;
      idx += 1;
    }
  }

  // Expand --flag=value into [--flag, value]
  const expanded = [];
  for (; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (/^--?[a-zA-Z0-9_-]+=/.test(t)) {
      const eq = t.indexOf('=');
      expanded.push(t.slice(0, eq), t.slice(eq + 1));
    } else {
      expanded.push(t);
    }
  }

  const splitModelPath = (val) => {
    const s = String(val || '').trim();
    const sep = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    if (sep > 0) return { dir: s.slice(0, sep), file: s.slice(sep + 1) };
    return { dir: '', file: s };
  };
  const quoteArg = (a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const extraTokens = [];

  if (engine === 'strata') {
    const patch = {
      port: 8081,
      ctxSize: 0,
      extraArgs: '',
      ...(envPairs.length ? { envVars: envPairs.join(' ') } : {}),
      ...(binPath ? { binPath } : {}),
    };
    let mappedCount = binPath ? 1 : 0;
    for (let i = 0; i < expanded.length; i += 1) {
      const flag = expanded[i];
      const next = i + 1 < expanded.length ? expanded[i + 1] : '';
      const hasVal = next !== '' && !next.startsWith('-');
      if ((flag === '-m' || flag === '--model') && hasVal) {
        const sp = splitModelPath(next);
        if (sp.dir) patch.modelsDir = sp.dir;
        if (sp.file) patch.selectedModel = sp.file;
        mappedCount += 1; i += 1;
      } else if (flag === '--port' && hasVal && Number.isFinite(Number(next))) {
        patch.port = Math.max(1024, Math.min(65535, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if ((flag === '-c' || flag === '--ctx-size') && hasVal && Number.isFinite(Number(next))) {
        patch.ctxSize = Math.max(0, Math.min(262144, Math.round(Number(next))));
        mappedCount += 1; i += 1;
      } else if (flag === '--host' && hasVal && /^(?:127\.0\.0\.1|localhost)$/i.test(next)) {
        i += 1;
      } else {
        extraTokens.push(quoteArg(flag));
      }
    }
    patch.extraArgs = extraTokens.join(' ').slice(0, 2000);
    return {
      patch,
      mappedCount,
      extraCount: extraTokens.length,
      fromIni: looksLikeIni,
      warnings: diagnoseCliCommandPitfalls(input, { engine, fromIni: looksLikeIni }),
    };
  }

  const patch = {
    modelsPresetPath: '',
    mmprojPath: '',
    port: 8080,
    ngl: 99,
    ctxSize: 8192,
    disableThinking: false,
    flashAttn: '',
    cacheTypeK: '',
    cacheTypeV: '',
    batchSize: 0,
    ubatchSize: 0,
    parallel: 0,
    threads: 0,
    nCpuMoe: 0,
    splitMode: '',
    tensorSplit: '',
    mainGpu: '',
    jinja: false,
    mlock: false,
    noMmap: false,
    extraArgs: '',
    ...(envPairs.length ? { envVars: envPairs.join(' ') } : {}),
    ...(binPath ? { binPath } : {}),
  };
  let mappedCount = binPath ? 1 : 0;

  for (let i = 0; i < expanded.length; i += 1) {
    const flag = expanded[i];
    const next = i + 1 < expanded.length ? expanded[i + 1] : '';
    const hasVal = next !== '' && !next.startsWith('-');
    if (flag === '--models-preset' && hasVal) {
      patch.modelsPresetPath = next; mappedCount += 1; i += 1;
    } else if ((flag === '-m' || flag === '--model') && hasVal) {
      const sp = splitModelPath(next);
      if (sp.dir) patch.modelsDir = sp.dir;
      if (sp.file) patch.selectedModel = sp.file;
      mappedCount += 1; i += 1;
    } else if ((flag === '--mmproj' || flag === '-mm') && hasVal) {
      patch.mmprojPath = next; mappedCount += 1; i += 1;
    } else if (flag === '--port' && hasVal && Number.isFinite(Number(next))) {
      patch.port = Math.max(1024, Math.min(65535, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-ngl' || flag === '--gpu-layers' || flag === '--n-gpu-layers') && hasVal && Number.isFinite(Number(next))) {
      patch.ngl = Math.max(0, Math.min(999, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-c' || flag === '--ctx-size') && hasVal && Number.isFinite(Number(next))) {
      patch.ctxSize = Math.max(512, Math.min(262144, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if (flag === '-fa' || flag === '--flash-attn') {
      if (hasVal && /^(?:on|off|auto|1|0|true|false)$/i.test(next)) {
        const v = next.toLowerCase();
        patch.flashAttn = (v === '1' || v === 'true') ? 'on' : ((v === '0' || v === 'false') ? 'off' : v);
        i += 1;
      } else {
        patch.flashAttn = 'on';
      }
      mappedCount += 1;
    } else if ((flag === '-ctk' || flag === '--cache-type-k') && hasVal && KNOWN_KV_CACHE_TYPES.has(next.toLowerCase())) {
      patch.cacheTypeK = next.toLowerCase(); mappedCount += 1; i += 1;
    } else if ((flag === '-ctv' || flag === '--cache-type-v') && hasVal && KNOWN_KV_CACHE_TYPES.has(next.toLowerCase())) {
      patch.cacheTypeV = next.toLowerCase(); mappedCount += 1; i += 1;
    } else if ((flag === '-b' || flag === '--batch-size') && hasVal && Number.isFinite(Number(next))) {
      patch.batchSize = Math.max(0, Math.min(32768, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-ub' || flag === '--ubatch-size') && hasVal && Number.isFinite(Number(next))) {
      patch.ubatchSize = Math.max(0, Math.min(32768, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-np' || flag === '--parallel') && hasVal && Number.isFinite(Number(next))) {
      patch.parallel = Math.max(0, Math.min(64, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-t' || flag === '--threads') && hasVal && Number.isFinite(Number(next))) {
      patch.threads = Math.max(0, Math.min(256, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if (flag === '--n-cpu-moe' && hasVal && Number.isFinite(Number(next))) {
      patch.nCpuMoe = Math.max(0, Math.min(256, Math.round(Number(next))));
      mappedCount += 1; i += 1;
    } else if ((flag === '-sm' || flag === '--split-mode') && hasVal && ['layer', 'row', 'none'].includes(next.toLowerCase())) {
      patch.splitMode = next.toLowerCase(); mappedCount += 1; i += 1;
    } else if ((flag === '-ts' || flag === '--tensor-split') && hasVal) {
      patch.tensorSplit = next; mappedCount += 1; i += 1;
    } else if ((flag === '-mg' || flag === '--main-gpu') && hasVal && Number.isFinite(Number(next))) {
      patch.mainGpu = String(Math.round(Number(next))); mappedCount += 1; i += 1;
    } else if (flag === '--jinja') {
      patch.jinja = true; mappedCount += 1;
    } else if (flag === '--mlock') {
      patch.mlock = true; mappedCount += 1;
    } else if (flag === '--no-mmap') {
      patch.noMmap = true; mappedCount += 1;
    } else if (flag === '--reasoning-budget' && hasVal && Number(next) === 0) {
      patch.disableThinking = true; mappedCount += 1; i += 1;
    } else if (flag === '--host' && hasVal && /^(?:127\.0\.0\.1|localhost)$/i.test(next)) {
      i += 1;
    } else {
      extraTokens.push(quoteArg(flag));
    }
  }
  patch.extraArgs = extraTokens.join(' ').slice(0, 2000);
  return {
    patch,
    mappedCount,
    extraCount: extraTokens.length,
    fromIni: looksLikeIni,
    warnings: diagnoseCliCommandPitfalls(input, { engine, fromIni: looksLikeIni }),
  };
}

function validateLoopbackUrl(raw, fallback) {
  const s = String(raw || fallback || '').trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.username || u.password || !['http:', 'https:'].includes(u.protocol)) return fallback;
    const host = String(u.hostname || '').toLowerCase();
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) return fallback;
    return u.origin;
  } catch {
    return fallback;
  }
}

async function isInsideRoot(rootReal, targetPath) {
  try {
    const targetReal = await fs.promises.realpath(targetPath);
    const rel = path.relative(rootReal, targetReal);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

export function computeVramBreakdown(gpus = [], { comfyVramMB = 0, ollamaVramMB = 0, llamaVramMB = 0 } = {}) {
  const list = Array.isArray(gpus) ? gpus.filter(Boolean) : [];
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

async function checkLaunchPort(port) {
  await new Promise((resolve,reject)=>{
    const socket=net.createServer();
    socket.once('error', err=>reject(new Error(err.code==='EADDRINUSE'
      ? `端口 ${port} 已被占用，请更换监听端口，或直接使用已在线的服务。`
      : `无法使用端口 ${port}，请检查端口设置。`)));
    socket.listen({port,host:'127.0.0.1',exclusive:true},()=>socket.close(resolve));
  });
}

export function createComputeHub({
  dataDir,
  systemMonitor,
  getComfyUrl = () => 'http://127.0.0.1:8188',
  getComfyDir = () => '',
  getComfyModelsDir = () => '',
  getComfyClient = () => null,
  getKnowledgeHub = () => null,
  getMcpHub = () => null,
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
    hfMirrorUrl: 'https://huggingface.co',
    llamaConfig: {
      binPath: '',
      modelsPresetPath: '',
      modelsDir: '',
      selectedModel: '',
      mmprojPath: '',
      port: 8080,
      ngl: 99,
      ctxSize: 8192,
      disableThinking: false,
      flashAttn: '',
      cacheTypeK: '',
      cacheTypeV: '',
      batchSize: 0,
      ubatchSize: 0,
      parallel: 0,
      threads: 0,
      nCpuMoe: 0,
      splitMode: '',
      tensorSplit: '',
      mainGpu: '',
      jinja: false,
      mlock: false,
      noMmap: false,
      extraArgs: '',
      envVars: '',
      presets: [],
    },
    strataConfig: {
      binPath: '',
      modelsDir: '',
      selectedModel: '',
      port: 8081,
      ctxSize: 16384,
      extraArgs: '',
      envVars: '',
      presets: [],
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
      strataName: 'Strata 引擎 (显卡特调内核)',
    },
    customModelDirs: [],
    modelFleet: [],
    fleetSquads: [],
    visionHelperOnDemand: true,
    fleetPipelines: [],
  };

  const actionLogs = [];
  const llamaLogs = [];
  const strataLogs = [];
  const fleetProcs = new Map(); // slotId -> { proc, pid, startedAt, model, logs: [], starting: false }
  let managedLlamaProc = null;
  let managedLlamaModel = '';
  let managedLlamaStartedAt = 0;
  let llamaStarting = false;
  let llamaEpoch = 0;
  let llamaSample = null;
  let llamaFault = '';
  function invalidateLlama() {
    llamaEpoch++;
    cachedEngines = null;
    llamaSample = null;
  }
  function llamaSnapshot() {
    const running = Boolean(managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed);
    const url = running ? `http://127.0.0.1:${managedConfig.port}`
      : validateLoopbackUrl(state.llamaUrl, `http://127.0.0.1:${state.llamaConfig?.port || 8080}`);
    const current = llamaSample?.url === url ? llamaSample : null;
    return {
      id:'llama', name:'llama-server', url, openaiUrl:`${url}/v1`, vramMB:0,
      online:Boolean(current?.online), activeModel:current?.activeModel || (running ? managedLlamaModel : ''),
      status:current?.online ? current.status : running || (!llamaFault && current?.status==='starting') ? 'starting' : 'offline',
      managedRunning:running, startedAt:running ? managedLlamaStartedAt : 0,
      failure:!running && !current?.online ? llamaFault : '',
    };
  }
  function llamaExitReason(code) {
    const tail=llamaLogs.slice(-20).filter(line => !line.includes('启动命令:')).join(' ');
    const prefix=`模型进程已退出（${code ?? '未知原因'}）。`;
    if (/out of memory|not enough memory|failed to allocate|cannot allocate|cudaMalloc failed|insufficient memory/i.test(tail))
      return prefix+'内存或显存不足，请先把上下文降到 8192，再减少 GPU 卸载层数重试。';
    if (/address already in use|bind failed|failed to bind/i.test(tail)) return prefix+'端口被占用，请更换监听端口。';
    if (/invalid argument|unknown (option|argument)|unrecognized (option|argument)/i.test(tail)) return prefix+'启动参数不受支持，请检查高级参数或更换引擎版本。';
    if (/failed to load.*(?:mmproj|projector)|invalid mmproj/i.test(tail)) return prefix+'请检查视觉投影文件是否与主模型匹配。';
    return prefix+'请查看下方日志末尾，检查模型路径、运行库和启动参数。';
  }
  let managedStrataProc = null;
  let managedStrataModel = '';
  let managedStrataStartedAt = 0;
  let strataStarting = false;
  let ggufDownloadJob = null;
  let ggufDownloadAbort = null;
  let ggufDownloadTask = null;
  const lifecycle = new AbortController();
  let transition = Promise.resolve();
  let renderEpoch = 0;
  let renderActive = false;
  let managedConfig = null;
  let resumeConfig = null;
  let managedStrataConfig = null;
  let resumeStrataConfig = null;
  // 只串行化会改变驻留状态的操作。调用内部函数时已持有队列位置。
  function serialize(fn) {
    const next = transition.then(() => {
      if (lifecycle.signal.aborted) throw new Error('算力中枢已关闭');
      return fn();
    });
    transition = next.catch(() => {});
    return next;
  }
  const serialized = fn => (...args) => serialize(() => fn(...args));
  const requireFreeGpu = fn => serialized((...args) => {
    if (renderActive) throw new Error('创作台正在使用显卡，请稍后重试');
    return fn(...args);
  });
  let lastAutoGuardFreeAt = 0;

  // Ensure managed llama-server & Strata children are cleaned up on host process exit
  const onHostExit = () => {
    try {
      if (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed) {
        managedLlamaProc.kill('SIGTERM');
      }
    } catch {}
    try {
      if (managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed) {
        managedStrataProc.kill('SIGTERM');
      }
    } catch {}
    for (const rec of fleetProcs.values()) {
      try {
        if (rec?.proc && rec.proc.exitCode === null && !rec.proc.killed) {
          rec.proc.kill('SIGTERM');
        }
      } catch {}
    }
  };
  let exitHookInstalled = false;
  function watchHostExit() {
    if (exitHookInstalled) return;
    process.once('exit', onHostExit);
    exitHookInstalled = true;
  }
  let cachedGpuExt = null;
  let cachedGpuExtAt = 0;
  const storageCache = createScanCache(readStorageSnapshot, 120_000, nowFn, lifecycle.signal);
  const modelCache = createScanCache(readModelSnapshot, 60_000, nowFn, lifecycle.signal);
  function invalidateInventory() {
    storageCache.invalidate();
    modelCache.invalidate();
  }
  function libraryKey() {
    return JSON.stringify([state.llamaConfig.modelsDir, state.strataConfig.modelsDir, state.customModelDirs]);
  }
  function diskKey() {
    return JSON.stringify([libraryKey(), getComfyDir?.(), getComfyModelsDir?.()]);
  }
  let smiBin = '';
  let ollamaPullJob = null;

  let yieldedState = {
    ollamaModels: [],
    llamaWasRunning: false,
    strataWasRunning: false,
    fleetSlotIds: [],
    yieldedAt: 0,
  };

  let cachedEngines = null;
  let cachedEnginesAt = 0;
  let probeInFlight = null;

  const VALID_FLASH_ATTN = new Set(['', 'auto', 'on', 'off']);
  const VALID_CACHE_TYPES = new Set(['', 'f16', 'q8_0', 'q4_0', 'q4_1', 'q5_0', 'q5_1', 'iq4_nl']);
  const VALID_SPLIT_MODES = new Set(['', 'none', 'layer', 'row']);

  function sanitizePresets(list, sanitizeCfgFn) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((p) => p && typeof p === 'object' && String(p.name || '').trim())
      .slice(0, 20)
      .map((p, i) => ({
        id: String(p.id || `preset_${i}_${nowFn().toString(36)}`).slice(0, 48),
        name: String(p.name).trim().slice(0, 48),
        config: sanitizeCfgFn({}, p.config && typeof p.config === 'object' ? p.config : {}, { includePresets: false }),
      }));
  }

  function sanitizeLlamaConfig(base, patch, { includePresets = true } = {}) {
    const lc = patch && typeof patch === 'object' ? patch : {};
    const flashAttn = lc.flashAttn !== undefined
      ? (VALID_FLASH_ATTN.has(String(lc.flashAttn)) ? String(lc.flashAttn) : '')
      : base.flashAttn;
    const cacheTypeK = lc.cacheTypeK !== undefined
      ? (VALID_CACHE_TYPES.has(String(lc.cacheTypeK)) ? String(lc.cacheTypeK) : '')
      : base.cacheTypeK;
    const cacheTypeV = lc.cacheTypeV !== undefined
      ? (VALID_CACHE_TYPES.has(String(lc.cacheTypeV)) ? String(lc.cacheTypeV) : '')
      : base.cacheTypeV;
    const splitMode = lc.splitMode !== undefined
      ? (VALID_SPLIT_MODES.has(String(lc.splitMode)) ? String(lc.splitMode) : '')
      : base.splitMode;
    const mainGpuRaw = lc.mainGpu !== undefined ? String(lc.mainGpu ?? '').trim() : String(base.mainGpu ?? '');
    const mainGpu = mainGpuRaw === '' ? '' : String(Math.max(0, Math.min(15, Math.round(Number(mainGpuRaw) || 0))));
    const tensorSplitRaw = lc.tensorSplit !== undefined ? String(lc.tensorSplit || '').trim() : String(base.tensorSplit || '');
    const tensorSplit = tensorSplitRaw.replace(/[^0-9.,\s]/g, '').slice(0, 64);
    const out = {
      ...base,
      ...(lc.binPath !== undefined ? { binPath: String(lc.binPath || '').trim().slice(0, 320) } : {}),
      ...(lc.modelsPresetPath !== undefined ? { modelsPresetPath: String(lc.modelsPresetPath || '').trim().slice(0, 360) } : {}),
      ...(lc.modelsDir !== undefined ? { modelsDir: String(lc.modelsDir || '').trim().slice(0, 320) } : {}),
      ...(lc.selectedModel !== undefined ? { selectedModel: String(lc.selectedModel || '').trim().slice(0, 200) } : {}),
      ...(lc.mmprojPath !== undefined ? { mmprojPath: String(lc.mmprojPath || '').trim().slice(0, 320) } : {}),
      ...(lc.port !== undefined ? { port: Math.max(1024, Math.min(65535, Math.round(Number(lc.port) || 8080))) } : {}),
      ...(lc.ngl !== undefined ? { ngl: Math.max(0, Math.min(999, Math.round(Number(lc.ngl ?? 99)))) } : {}),
      ...(lc.ctxSize !== undefined ? { ctxSize: Math.max(512, Math.min(262144, Math.round(Number(lc.ctxSize) || 8192))) } : {}),
      ...(lc.disableThinking !== undefined ? { disableThinking: Boolean(lc.disableThinking) } : {}),
      flashAttn: flashAttn ?? '',
      cacheTypeK: cacheTypeK ?? '',
      cacheTypeV: cacheTypeV ?? '',
      ...(lc.batchSize !== undefined ? { batchSize: Math.max(0, Math.min(32768, Math.round(Number(lc.batchSize) || 0))) } : {}),
      ...(lc.ubatchSize !== undefined ? { ubatchSize: Math.max(0, Math.min(32768, Math.round(Number(lc.ubatchSize) || 0))) } : {}),
      ...(lc.parallel !== undefined ? { parallel: Math.max(0, Math.min(64, Math.round(Number(lc.parallel) || 0))) } : {}),
      ...(lc.threads !== undefined ? { threads: Math.max(0, Math.min(256, Math.round(Number(lc.threads) || 0))) } : {}),
      ...(lc.nCpuMoe !== undefined ? { nCpuMoe: Math.max(0, Math.min(256, Math.round(Number(lc.nCpuMoe) || 0))) } : {}),
      splitMode: splitMode ?? '',
      tensorSplit,
      mainGpu,
      ...(lc.jinja !== undefined ? { jinja: Boolean(lc.jinja) } : {}),
      ...(lc.mlock !== undefined ? { mlock: Boolean(lc.mlock) } : {}),
      ...(lc.noMmap !== undefined ? { noMmap: Boolean(lc.noMmap) } : {}),
      ...(lc.extraArgs !== undefined ? { extraArgs: String(lc.extraArgs || '').trim().slice(0, 2000) } : {}),
      ...(lc.envVars !== undefined ? { envVars: String(lc.envVars || '').trim().slice(0, 1000) } : {}),
    };
    if (includePresets && lc.presets !== undefined) {
      out.presets = sanitizePresets(lc.presets, sanitizeLlamaConfig);
    }
    return out;
  }

  function sanitizeStrataConfig(base, patch, { includePresets = true } = {}) {
    const sc = patch && typeof patch === 'object' ? patch : {};
    const out = {
      ...base,
      ...(sc.binPath !== undefined ? { binPath: String(sc.binPath || '').trim().slice(0, 320) } : {}),
      ...(sc.modelsDir !== undefined ? { modelsDir: String(sc.modelsDir || '').trim().slice(0, 320) } : {}),
      ...(sc.selectedModel !== undefined ? { selectedModel: String(sc.selectedModel || '').trim().slice(0, 200) } : {}),
      ...(sc.port !== undefined ? { port: Math.max(1024, Math.min(65535, Math.round(Number(sc.port) || 8081))) } : {}),
      ...(sc.ctxSize !== undefined ? { ctxSize: Math.max(0, Math.min(262144, Math.round(Number(sc.ctxSize) || 0))) } : {}),
      ...(sc.extraArgs !== undefined ? { extraArgs: String(sc.extraArgs || '').trim().slice(0, 2000) } : {}),
      ...(sc.envVars !== undefined ? { envVars: String(sc.envVars || '').trim().slice(0, 1000) } : {}),
    };
    if (includePresets && sc.presets !== undefined) {
      out.presets = sanitizePresets(sc.presets, sanitizeStrataConfig);
    }
    return out;
  }

  const VALID_FLEET_ENGINES = new Set(['llama', 'strata', 'ollama', 'external']);

  function sanitizeFleetSlot(raw, fallbackId = '') {
    const x = raw && typeof raw === 'object' ? raw : {};
    const engine = VALID_FLEET_ENGINES.has(String(x.engine || '')) ? String(x.engine) : 'llama';
    const role = String(x.role || '').trim().slice(0, 24);
    const port = Math.max(1024, Math.min(65535, Math.round(Number(x.port) || (engine === 'strata' ? 8081 : (engine === 'ollama' ? 11434 : 8080)))));
    const rawUrl = String(x.url || '').trim();
    const url = rawUrl ? validateLoopbackUrl(rawUrl, `http://127.0.0.1:${port}`) : '';
    return {
      id: String(x.id || fallbackId || `slot_${nowFn().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `slot_${nowFn().toString(36)}`,
      name: String(x.name || '本地模型槽位').trim().slice(0, 48),
      role,
      engine,
      binPath: String(x.binPath || '').trim().slice(0, 320),
      modelsDir: String(x.modelsDir || '').trim().slice(0, 320),
      selectedModel: String(x.selectedModel || '').trim().slice(0, 200),
      mmprojPath: String(x.mmprojPath || '').trim().slice(0, 320),
      port,
      url,
      ngl: Math.max(0, Math.min(999, Math.round(Number(x.ngl ?? 99)))),
      ctxSize: Math.max(512, Math.min(262144, Math.round(Number(x.ctxSize) || 8192))),
      disableThinking: Boolean(x.disableThinking),
      flashAttn: VALID_FLASH_ATTN.has(String(x.flashAttn || '')) ? String(x.flashAttn) : '',
      extraArgs: String(x.extraArgs || '').trim().slice(0, 1000),
      envVars: String(x.envVars || '').trim().slice(0, 1000),
      idleSleepMin: Math.max(0, Math.min(240, Math.round(Number(x.idleSleepMin) || 0))),
    };
  }

  const VALID_WIRE_TYPES = new Set(['main', 'delegate', 'observer']);
  const VALID_OBSERVER_MODES = new Set(['passthrough', 'delegate', 'watch', 'route', 'review']);

  function sanitizeFleetPipeline(raw, fallbackId = '') {
    const p = raw && typeof raw === 'object' ? raw : {};
    const nodes = (Array.isArray(p.nodes) ? p.nodes : [])
      .filter((n) => n && typeof n === 'object' && String(n.id || '').trim())
      .slice(0, 24)
      .map((n) => ({
        id: String(n.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48),
        kind: n.kind === 'entry' ? 'entry' : 'slot',
        slotId: String(n.slotId || '').slice(0, 48),
        label: String(n.label || '').trim().slice(0, 48),
        x: Math.max(0, Math.min(2000, Math.round(Number(n.x) || 20))),
        y: Math.max(0, Math.min(1200, Math.round(Number(n.y) || 20))),
      }));
    const nodeIdSet = new Set(nodes.map((n) => n.id));
    const edges = (Array.isArray(p.edges) ? p.edges : [])
      .filter((e) => e && typeof e === 'object' && nodeIdSet.has(String(e.fromNode || '')) && nodeIdSet.has(String(e.toNode || '')) && e.fromNode !== e.toNode)
      .slice(0, 48)
      .map((e, i) => ({
        id: String(e.id || `e_${i}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48),
        fromNode: String(e.fromNode),
        fromPort: String(e.fromPort || 'out').slice(0, 32),
        toNode: String(e.toNode),
        toPort: String(e.toPort || 'in').slice(0, 32),
        wireType: VALID_WIRE_TYPES.has(String(e.wireType || '')) ? String(e.wireType) : 'main',
        aspect: String(e.aspect || '').trim().slice(0, 64),
        mode: VALID_OBSERVER_MODES.has(String(e.mode || '')) ? String(e.mode) : 'passthrough',
      }));
    return {
      id: String(p.id || fallbackId || `pipe_${nowFn().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `pipe_${nowFn().toString(36)}`,
      name: String(p.name || 'DIY 模型连线').trim().slice(0, 48),
      groupId: String(p.groupId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48),
      nodes,
      edges,
    };
  }

  function loadState() {
    try {
      if (!fs.existsSync(configFile)) return;
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (VALID_PROFILE_IDS.has(raw.profile)) state.profile = raw.profile;
      if (Number.isFinite(Number(raw.profileUpdatedAt))) state.profileUpdatedAt = Number(raw.profileUpdatedAt);
      if (raw.ollamaUrl) state.ollamaUrl = validateLoopbackUrl(raw.ollamaUrl, 'http://127.0.0.1:11434');
      if (raw.llamaUrl) state.llamaUrl = validateLoopbackUrl(raw.llamaUrl, 'http://127.0.0.1:8080');
      if (raw.hfMirrorUrl) state.hfMirrorUrl = validateHfMirrorUrl(raw.hfMirrorUrl) || state.hfMirrorUrl;
      if (raw.llamaConfig && typeof raw.llamaConfig === 'object') {
        state.llamaConfig = sanitizeLlamaConfig(state.llamaConfig, raw.llamaConfig);
      }
      if (raw.strataConfig && typeof raw.strataConfig === 'object') {
        state.strataConfig = sanitizeStrataConfig(state.strataConfig, raw.strataConfig);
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
          strataUrl: validateLoopbackUrl(raw.extraEngines.strataUrl, `http://127.0.0.1:${state.strataConfig.port || 8081}`),
          strataName: String(raw.extraEngines.strataName || 'Strata 引擎 (显卡特调内核)').trim().slice(0, 60),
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
      if (Array.isArray(raw.modelFleet)) {
        state.modelFleet = raw.modelFleet
          .filter((x) => x && typeof x === 'object' && String(x.name || '').trim())
          .slice(0, 12)
          .map((x, i) => sanitizeFleetSlot(x, `slot_${i}`));
      }
      state.visionHelperOnDemand = raw.visionHelperOnDemand !== false;
      if (Array.isArray(raw.fleetSquads)) {
        state.fleetSquads = raw.fleetSquads
          .filter((x) => x && typeof x === 'object' && String(x.name || '').trim())
          .slice(0, 16)
          .map((x, i) => ({
            id: String(x.id || `sq_${i}`).slice(0, 48),
            name: String(x.name).trim().slice(0, 48),
            slotIds: Array.isArray(x.slotIds) ? [...new Set(x.slotIds.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 12) : [],
          }));
      }
      if (Array.isArray(raw.fleetPipelines)) {
        state.fleetPipelines = raw.fleetPipelines
          .filter((x) => x && typeof x === 'object' && String(x.name || '').trim())
          .slice(0, 16)
          .map((x, i) => sanitizeFleetPipeline(x, `pipe_${i}`));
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

  function pushStrataLog(chunk) {
    const lines = String(chunk || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      strataLogs.push(`[${new Date(nowFn()).toTimeString().slice(0, 8)}] ${line.slice(0, 240)}`);
    }
    if (strataLogs.length > MAX_LLAMA_LOGS) {
      strataLogs.splice(0, strataLogs.length - MAX_LLAMA_LOGS);
    }
  }

  loadState();

  async function fetchJsonQuick(url, opts = {}, onStatus) {
    const resp = await fetchImpl(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs || ENGINE_PROBE_TIMEOUT_MS),
      ...opts,
    });
    onStatus?.(resp.status);
    if (!resp.ok) {
      try { await resp.body?.cancel?.(); } catch {}
      return null;
    }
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
        deviceIndex: devices.find(d => d?.type === 'cuda' || /^cuda:/i.test(d?.name))?.index ?? null,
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
    const epoch=llamaEpoch;
    const {url}=llamaSnapshot();
    let loading=false;
    const [health,models]=await Promise.all([
      fetchJsonQuick(`${url}/health`, {}, status => { loading = status === 503; }).catch(() => null),
      fetchJsonQuick(`${url}/v1/models`).catch(()=>null),
    ]);
    if (epoch===llamaEpoch && url===llamaSnapshot().url) {
      const status=String(health?.status||'').slice(0,32);
      const id=models?.data?.[0]?.id;
      loading ||= /loading|starting/i.test(status);
      const online=!loading && (status==='ok' || status==='ready' || !!id);
      llamaSample={url,online,activeModel:online && id ? String(id).slice(0,512) : '',
        status:online ? status||'ok' : loading ? 'starting' : 'offline'};
    }
    return llamaSnapshot();
  }

  async function probeStrataServer() {
    const port = state.strataConfig?.port || 8081;
    const url = validateLoopbackUrl(state.extraEngines?.strataUrl || `http://127.0.0.1:${port}`, `http://127.0.0.1:${port}`);
    const managedRunning = Boolean(managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed);
    try {
      const [health, models] = await Promise.all([
        fetchJsonQuick(`${url}/health`).catch(() => null),
        fetchJsonQuick(`${url}/v1/models`).catch(() => null),
      ]);
      if (!health && !models) {
        return {
          id: 'strata',
          name: 'Strata',
          online: false,
          url,
          openaiUrl: `${url}/v1`,
          vramMB: 0,
          activeModel: managedRunning ? managedStrataModel : '',
          status: managedRunning ? 'starting' : 'offline',
          managedRunning,
          startedAt: managedRunning ? managedStrataStartedAt : 0,
        };
      }
      const firstModel = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : managedStrataModel;
      return {
        id: 'strata',
        name: 'Strata',
        online: true,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: firstModel || '',
        status: String(health?.status || 'ok').slice(0, 32),
        managedRunning,
        startedAt: managedRunning ? managedStrataStartedAt : 0,
      };
    } catch {
      return {
        id: 'strata',
        name: 'Strata',
        online: false,
        url,
        openaiUrl: `${url}/v1`,
        vramMB: 0,
        activeModel: managedRunning ? managedStrataModel : '',
        status: managedRunning ? 'starting' : 'offline',
        managedRunning,
        startedAt: managedRunning ? managedStrataStartedAt : 0,
      };
    }
  }

  async function probeEngines({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedEngines && (now - cachedEnginesAt) < ENGINE_PROBE_CACHE_MS) {
      return cachedEngines;
    }
    if (probeInFlight) {
      if (!force) return probeInFlight;
      await probeInFlight;
      if (probeInFlight) return probeInFlight;
    }
    probeInFlight = (async () => {
      const [comfy, ollama, , strata] = await Promise.all([
        probeComfy(),
        probeOllama(),
        probeLlamaServer(),
        probeStrataServer(),
      ]);
      cachedEngines = { comfy, ollama, llama: llamaSnapshot(), strata };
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
    if (!patch || typeof patch !== 'object') throw new Error('配置格式错误');
    if (patch.hfMirrorUrl !== undefined && !validateHfMirrorUrl(patch.hfMirrorUrl)) {
      throw new Error('请选择内置模型镜像源或本机镜像');
    }
    for (const raw of [patch?.ollamaUrl, patch?.llamaUrl, patch?.extraEngines?.ttsUrl, patch?.extraEngines?.whisperUrl, patch?.extraEngines?.strataUrl]) {
      if (raw && !validateLoopbackUrl(raw, '')) throw new Error('引擎地址仅允许本机回环地址');
    }
    if (typeof patch.visionHelperOnDemand === 'boolean') state.visionHelperOnDemand = patch.visionHelperOnDemand;
    if (patch.ollamaUrl !== undefined) {
      state.ollamaUrl = validateLoopbackUrl(patch.ollamaUrl, state.ollamaUrl);
    }
    if (patch.llamaUrl !== undefined) {
      state.llamaUrl = validateLoopbackUrl(patch.llamaUrl, state.llamaUrl);
    }
    if (patch.hfMirrorUrl !== undefined) {
      state.hfMirrorUrl = validateHfMirrorUrl(patch.hfMirrorUrl);
    }
    if (patch.llamaConfig && typeof patch.llamaConfig === 'object') {
      const lc = patch.llamaConfig;
      state.llamaConfig = sanitizeLlamaConfig(state.llamaConfig, lc);
      if (lc.port !== undefined && patch.llamaUrl === undefined) {
        state.llamaUrl = `http://127.0.0.1:${state.llamaConfig.port}`;
      }
    }
    if (patch.strataConfig && typeof patch.strataConfig === 'object') {
      const sc = patch.strataConfig;
      state.strataConfig = sanitizeStrataConfig(state.strataConfig, sc);
      if (sc.port !== undefined && patch.extraEngines?.strataUrl === undefined) {
        state.extraEngines.strataUrl = `http://127.0.0.1:${state.strataConfig.port}`;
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
        ...(ee.strataName !== undefined ? { strataName: String(ee.strataName || 'Strata 引擎 (显卡特调内核)').trim().slice(0, 60) } : {}),
      };
    }
    saveState();
    cachedEngines = null;
    pushLog('config', '已更新算力中枢引擎与硬件保护配置');
    return { ...state };
  }

  // ---- Module 4: AI Disk Storage Scanner ----
  async function readModelSnapshot(signal) {
    const primary = state.llamaConfig.modelsDir;
    const strataDir = state.strataConfig.modelsDir || primary;
    const custom = state.customModelDirs.slice();
    const [ggufModels,strataModels] = await Promise.all([
      scanGgufModels(primary,signal), scanStrataModels(strataDir,signal),
    ]);
    const seen = new Set(ggufModels.map(m=>path.resolve(primary,m.relPath).toLowerCase()));
    for (const dir of custom) {
      if (signal.aborted || !dir?.path) break;
      for (const model of await scanGgufModels(dir.path,signal)) {
        const fullPath = path.resolve(dir.path,model.relPath);
        if (seen.has(fullPath.toLowerCase())) continue;
        seen.add(fullPath.toLowerCase());
        ggufModels.push({...model,relPath:fullPath,fullPath,modelsDir:dir.path,modelPath:model.relPath});
      }
    }
    return {ggufModels,strataModels};
  }

  function storageView(entry) {
    const value = entry.value || {scannedAt:0,totalAiGB:0,comfyFiles:0,categories:[],drives:[],customModelDirs:[...state.customModelDirs]};
    return {...value, scanning:Boolean(entry.pending)};
  }

  async function scanAiStorage({force=false}={}) {
    if (force) invalidateInventory();
    const entry = storageCache.start(diskKey());
    if (force) modelCache.start(libraryKey());
    if (!entry.value && entry.pending) await within(entry.pending,150);
    return storageView(entry);
  }

  async function readStorageSnapshot(signal) {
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
    if (comfyModelsRoot) {
      for (const [sub, label] of comfySubs) {
        const subDir = path.join(comfyModelsRoot, sub);
        if (signal.aborted) return;
        const r = await dirSizeBytes(subDir, 3, signal);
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
    const addScannedDir = async (key, group, label, dirPath, maxDepth = 3, isCustom = false, customId = '') => {
      if (!dirPath) return 0;
      try {
        const norm = path.resolve(dirPath);
        const normKey = process.platform === 'win32' ? norm.toLowerCase() : norm;
        if (seenDirs.has(normKey) || signal.aborted) return 0;
        seenDirs.add(normKey);
        const r = await dirSizeBytes(norm, maxDepth, signal);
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
        const info = await fs.promises.lstat(yamlPath);
        if (info.isFile() && info.size <= 1024 * 1024 && !signal.aborted) {
          const text = await fs.promises.readFile(yamlPath, {encoding:'utf8',signal});
          let idx = 0;
          for (const line of text.split(/\r?\n/)) {
            const m = line.match(/^\s*base_path\s*:\s*['"]?([^#'"\r\n]+?)['"]?\s*(?:#.*)?$/i);
            if (!m) continue;
            const bp = m[1].trim();
            if (!bp) continue;
            const abs = path.isAbsolute(bp) ? bp : path.resolve(comfyDir, bp);
            comfyTotalBytes += await addScannedDir(`comfy_extra_${idx++}`, 'comfy', `ComfyUI 扩展目录 (${path.basename(abs)})`, abs, 3);
          }
        }
      } catch {}
    }

    let extraAiBytes = 0;
    for (let i = 0; i < ollamaCandidates.length; i += 1) {
      extraAiBytes += await addScannedDir(`ollama_${i}`, 'ollama', 'Ollama 本地模型', ollamaCandidates[i], 3);
    }
    extraAiBytes += await addScannedDir('gguf_cfg', 'llama', 'llama-server GGUF 目录', state.llamaConfig.modelsDir, 2);
    extraAiBytes += await addScannedDir('lmstudio_1', 'llama', 'LM Studio 模型库', path.join(os.homedir(), '.lmstudio', 'models'), 4);
    extraAiBytes += await addScannedDir('lmstudio_2', 'llama', 'LM Studio 缓存库', path.join(os.homedir(), '.cache', 'lm-studio', 'models'), 4);
    const hfDir = process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : path.join(os.homedir(), '.cache', 'huggingface', 'hub');
    extraAiBytes += await addScannedDir('hf_hub', 'other', 'HuggingFace 本地缓存', hfDir, 3);

    for (const cdir of state.customModelDirs) {
      extraAiBytes += await addScannedDir(`custom_${cdir.id}`, 'custom', cdir.label || path.basename(cdir.path), cdir.path, 4, true, cdir.id);
    }

    categories.sort((a, b) => b.sizeGB - a.sizeGB);
    const totalAiGB = Math.round(((comfyTotalBytes + extraAiBytes) / (1024 ** 3)) * 100) / 100;

    if (signal.aborted) return;
    const roots = process.platform === 'win32'
      ? Array.from({length:24},(_,i)=>String.fromCharCode(67+i)+':\\')
      : ['/', '/home', '/mnt', '/Volumes'];
    const drives = await probeDrives(roots);
    return {
      scannedAt: nowFn(),
      totalAiGB,
      comfyFiles: comfyTotalFiles,
      categories,
      drives,
      customModelDirs: [...state.customModelDirs],
    };
  }

  async function manageCustomModelDir({ action = 'add', id = '', label = '', dirPath = '' } = {}) {
    if (action === 'remove') {
      const targetId = String(id || '').trim();
      state.customModelDirs = state.customModelDirs.filter((d) => d.id !== targetId);
      saveState();
      pushLog('storage', '已移除自定义模型扫描目录');
      return scanAiStorage({ force: true });
    }
    const rawPath = String(dirPath || '').trim();
    if (!rawPath || /[\0\r\n]/.test(rawPath)) {
      throw new Error('请输入有效的本地文件夹路径');
    }
    const resolved = path.resolve(rawPath);
    let lst;
    try { lst = await fs.promises.lstat(resolved); } catch {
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
        signal: AbortSignal.timeout(500),
      });
      resp.body?.cancel().catch(() => {});
      return { name, url, online: resp.status > 0 && resp.status < 500, status: resp.status, latencyMs: Math.max(1, nowFn() - t0) };
    } catch {
      return { name, url, online: false, status: 0, latencyMs: null };
    }
  }

  async function probePortMatrix(enginesPromise) {
    const comfyUrl = validateLoopbackUrl(getComfyUrl?.(), 'http://127.0.0.1:8188');
    const ollamaUrl = validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    const llamaUrl = validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
    const ttsUrl = validateLoopbackUrl(state.extraEngines?.ttsUrl, 'http://127.0.0.1:9880');
    const whisperUrl = validateLoopbackUrl(state.extraEngines?.whisperUrl, 'http://127.0.0.1:8000');
    const strataUrl = validateLoopbackUrl(state.extraEngines?.strataUrl, 'http://127.0.0.1:8081');

    const [p3322, p3323, pTts, pWhisper] = await Promise.all([
      probePortQuick('本机 Bot 桥接 (:3322)', 'http://127.0.0.1:3322', '/api/local-bot-status'),
      probePortQuick('独立协作引擎 (:3323)', 'http://127.0.0.1:3323', '/api/collab-health'),
      probePortQuick(state.extraEngines?.ttsName || '本地 TTS', ttsUrl, '/'),
      probePortQuick(state.extraEngines?.whisperName || '本地 Whisper', whisperUrl, '/'),
    ]);

    const engines = await enginesPromise;
    return [
      p3323,
      p3322,
      { name: 'ComfyUI 创作引擎', url: comfyUrl, online: Boolean(engines?.comfy?.online), status: engines?.comfy?.online ? 200 : 0, latencyMs: engines?.comfy?.online ? 2 : null },
      { name: 'Ollama 模型服务', url: ollamaUrl, online: Boolean(engines?.ollama?.online), status: engines?.ollama?.online ? 200 : 0, latencyMs: engines?.ollama?.online ? 2 : null },
      { name: 'llama-server', url: llamaUrl, online: Boolean(engines?.llama?.online), status: engines?.llama?.online ? 200 : 0, latencyMs: engines?.llama?.online ? 2 : null },
      { name: 'Strata 引擎', url: strataUrl, online: Boolean(engines?.strata?.online), status: engines?.strata?.online ? 200 : 0, latencyMs: engines?.strata?.online ? 2 : null },
      pTts,
      pWhisper,
    ];
  }

  // ---- Module 1: GPU Power Limit + Active GPU Processes + Thermal/VRAM Guard ----
  let cachedPowerRanges = {};
  let cachedPowerRangesAt = 0;
  let gpuExtUnavailableUntil = 0;
  let pendingGpuExt = null;

  async function probeGpuExtended({ force = false } = {}) {
    const now = nowFn();
    if (!force && cachedGpuExt && (now - cachedGpuExtAt) < 2500) {
      return cachedGpuExt;
    }
    if (!force && gpuExtUnavailableUntil > now) {
      return cachedGpuExt || { powerRanges: {}, processes: [], vramByPid: {} };
    }
    if (pendingGpuExt && !force) {
      return pendingGpuExt;
    }
    const run = (async () => {
      const bin = smiBin || (smiBin = await resolveNvidiaSmiBin());
      const curNow = nowFn();
      const needPowerRanges = force || !cachedPowerRangesAt || (curNow - cachedPowerRangesAt) >= 300_000;
      const powerRanges = needPowerRanges ? {} : { ...cachedPowerRanges };
      const processMap = new Map();
      const vramByPid = {};
      let anySuccess = false;
      try {
        const [pwrRes, appRes] = await Promise.all([
          needPowerRanges
            ? execFileFn(
                bin,
                ['--query-gpu=index,power.limit,power.min_limit,power.max_limit,power.default_limit', '--format=csv,noheader,nounits'],
                { timeout: 2500, windowsHide: true, maxBuffer: 256 * 1024 },
              ).then((res) => ({ ok: true, stdout: res?.stdout || '' })).catch(() => ({ ok: false, stdout: '' }))
            : Promise.resolve({ ok: true, stdout: '' }),
          execFileFn(
            bin,
            ['--query-compute-apps=pid,process_name,used_memory', '--format=csv,noheader,nounits'],
            { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 },
          ).then((res) => ({ ok: true, stdout: res?.stdout || '' })).catch(() => ({ ok: false, stdout: '' })),
        ]);

        if (pwrRes.ok || appRes.ok) anySuccess = true;

        if (needPowerRanges && pwrRes.ok) {
          for (const line of String(pwrRes.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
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
          cachedPowerRanges = { ...powerRanges };
          cachedPowerRangesAt = nowFn();
        }

        for (const line of String(appRes?.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          const cols = line.split(',').map((c) => c.trim());
          if (cols.length < 3) continue;
          const pidNum = parseFiniteNum(cols[0]);
          const memMB = parseFiniteNum(cols[cols.length - 1]);
          if (pidNum !== null && pidNum > 0 && memMB !== null && memMB > 0) {
            const pKey = Math.round(pidNum);
            vramByPid[pKey] = (vramByPid[pKey] || 0) + Math.round(memMB);
          }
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

      if (!anySuccess) {
        gpuExtUnavailableUntil = nowFn() + 30_000;
      } else {
        gpuExtUnavailableUntil = 0;
      }
      cachedGpuExt = { powerRanges, processes, vramByPid };
      cachedGpuExtAt = nowFn();
      return cachedGpuExt;
    })();
    pendingGpuExt = run;
    try {
      return await run;
    } finally {
      if (pendingGpuExt === run) pendingGpuExt = null;
    }
  }

  async function setGpuPowerLimit({ gpuIndex: idx, watts: targetW, confirmed } = {}) {
    if (confirmed !== true) throw new Error('请先明确确认功耗墙修改');
    if (!Number.isSafeInteger(idx) || idx < 0) throw new Error('显卡编号无效');
    if (!Number.isSafeInteger(targetW) || targetW < 50 || targetW > 1000) {
      throw new Error('功耗墙数值无效');
    }
    const ext = await probeGpuExtended({ force: true });
    const range = ext.powerRanges[idx];
    if (!(range?.minW > 0 && range.maxW >= range.minW && range.limitW > 0)) {
      throw new Error('无法确认目标显卡及其功耗范围，已取消修改');
    }
    if (range.limitW === targetW) return { ok: true, gpuIndex: idx, watts: targetW, unchanged: true };
    if (range?.minW && targetW < range.minW) {
      throw new Error(`GPU #${idx} 最低功耗墙为 ${range.minW}W`);
    }
    if (range?.maxW && targetW > range.maxW) {
      throw new Error(`GPU #${idx} 最高功耗墙为 ${range.maxW}W`);
    }
    const bin = smiBin || (smiBin = await resolveNvidiaSmiBin());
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
    cachedPowerRanges = {};
    cachedPowerRangesAt = 0;
    gpuExtUnavailableUntil = 0;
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
      if (!g) continue;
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
      pushLog('guard', `显存触及 ${state.hardwareGuard.maxVramPct}% 警戒线，触发自动预防性显存清理（仅释放空闲 ComfyUI 与 Ollama 缓存）`);
      serialize(async () => {
        await releaseVram({ target: 'comfy', force: false }).catch(() => {});
        await releaseVram({ target: 'ollama', force: false }).catch(() => {});
      }).catch(() => {});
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
    await resp.body?.cancel?.().catch(() => {});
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
    await resp.body?.cancel?.().catch(() => {});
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
          signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(6 * 3600_000)]),
        });
        if (!resp.ok) {
          const txt = await resp.text().catch(() => '');
          throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 140)}`);
        }
        const reader = resp.body?.getReader?.();
        if (!reader) throw new Error('Ollama 未返回下载进度');
        const dec = new TextDecoder();
        let buf = '';
        let success = false;
        try {
          while (!success) {
            const { value, done } = await reader.read();
            buf += dec.decode(value, { stream: !done });
            const lines = buf.split('\n');
            buf = done ? '' : lines.pop() || '';
            if (buf.length > 1024 * 1024) throw new Error('下载进度格式异常');
            for (const line of lines) {
              if (!line.trim()) continue;
              const evt = JSON.parse(line);
              if (evt.error) throw new Error(evt.error);
              if (evt.status) ollamaPullJob.status = String(evt.status).slice(0, 80);
              if (evt.status === 'success') success = true;
              if (Number(evt.total) > 0) {
                ollamaPullJob.totalMB = Math.round(Number(evt.total) / (1024 * 1024));
                ollamaPullJob.completedMB = Math.round((Number(evt.completed) || 0) / (1024 * 1024));
                ollamaPullJob.pct = Math.max(0, Math.min(99, Math.round((Number(evt.completed || 0) / Number(evt.total)) * 100)));
              }
            }
            if (done) break;
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if (!success) throw new Error('下载流提前结束，未收到成功确认');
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
    await resp.body?.cancel?.().catch(() => {});
    cachedEngines = null;
    pushLog('ollama', `已从本地磁盘删除 Ollama 模型：${model}`);
    return { ok: true, model };
  }

  function normalizeHfRepoId(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/^https?:\/\/[^/]+\//i, '').replace(/^hf\.co\//i, '').split(':')[0].replace(/\/+$/, '');
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(s)) return '';
    return s.split('/').some(seg => seg === '.' || seg === '..') ? '' : s;
  }

  // Only the binary download endpoint needs signed CDN redirects.
  async function fetchModelBinary(url, signal) {
    let current = new URL(url);
    for (let hop = 0; hop <= 5; hop += 1) {
      const response = await fetchImpl(current.href, { redirect: 'manual', signal });
      if (response.status === 200) return response;
      await response.body?.cancel?.().catch(() => {});
      const location = response.headers?.get?.('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new Error(`HTTP ${response.status}`);
      const next = new URL(location, current);
      if (next.username || next.password || (next.origin !== current.origin && !isModelCdn(next))) {
        throw new Error('拒绝跳转至未知模型下载源');
      }
      current = next;
    }
    throw new Error('模型重定向次数过多');
  }

  async function searchCommunityModels({ query = '', sort = 'downloads', limit = 24 } = {}) {
    const q = String(query || '').trim().slice(0, 80);
    const sortKey = ['downloads', 'likes', 'trendingScore'].includes(sort) ? sort : 'downloads';
    const lim = Math.max(6, Math.min(40, Math.round(Number(limit) || 24)));
    const mirror = validateHfMirrorUrl(state.hfMirrorUrl);
    const params = new URLSearchParams({
      filter: 'gguf',
      sort: sortKey,
      direction: '-1',
      limit: String(lim),
    });
    if (q) params.set('search', q);
    const resp = await fetchImpl(`${mirror}/api/models?${params.toString()}`, {
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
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
        hfUrl: `${mirror}/${id}`,
      };
    }).filter((m) => m.id);
    return { ok: true, query: q, sort: sortKey, mirror, models: list };
  }

  async function listRepoGgufFiles(rawRepo) {
    const repo = normalizeHfRepoId(rawRepo);
    if (!repo) throw new Error('无效的 HuggingFace 仓库名（示例：unsloth/Qwen3.5-9B-GGUF）');
    const mirror = validateHfMirrorUrl(state.hfMirrorUrl);
    let entries = [];
    const treeResp = await fetchImpl(`${mirror}/api/models/${repo}/tree/main?recursive=true`, {
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
    if (treeResp.ok) {
      const rawTree = await treeResp.json().catch(() => []);
      if (Array.isArray(rawTree)) {
        entries = rawTree
          .filter((item) => item && item.type === 'file' && typeof item.path === 'string')
          .map((item) => ({
            path: item.path,
            sizeBytes: Number(item?.lfs?.size || item?.size || 0),
          }));
      }
    } else {
      const infoResp = await fetchImpl(`${mirror}/api/models/${repo}?blobs=true`, {
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!infoResp.ok) {
        throw new Error(`拉取仓库文件列表失败 (${infoResp.status})，可尝试切换 HF 镜像源`);
      }
      const info = await infoResp.json().catch(() => ({}));
      const sibs = Array.isArray(info?.siblings) ? info.siblings : [];
      entries = sibs
        .filter((s) => s && typeof s.rfilename === 'string')
        .map((s) => ({
          path: s.rfilename,
          sizeBytes: Number(s?.lfs?.size || s?.size || 0),
        }));
    }

    const files = entries
      .filter((f) => /\.(gguf|strata)$/i.test(f.path))
      .map((f) => {
        const name = path.basename(f.path);
        const low = name.toLowerCase();
        const isMmproj = low.includes('mmproj');
        const qMatch = name.match(/(UD-)?(IQ[1-4]_[A-Z0-9]+|Q[2-8]_[0-9A-Z_]+|BF16|F16|FP16|NVFP4|MXFP4)/i);
        const quant = isMmproj ? 'mmproj' : (qMatch ? qMatch[0].toUpperCase() : '');
        const sizeGB = f.sizeBytes > 0 ? Math.round((f.sizeBytes / (1024 ** 3)) * 100) / 100 : 0;
        return {
          path: f.path,
          name,
          sizeBytes: f.sizeBytes,
          sizeGB,
          quant,
          isMmproj,
        };
      })
      .sort((a, b) => {
        if (a.isMmproj !== b.isMmproj) return a.isMmproj ? 1 : -1;
        const prio = (q) => {
          if (/Q4_K_M/i.test(q)) return 1;
          if (/IQ4_XS/i.test(q)) return 2;
          if (/Q4_K_S/i.test(q)) return 3;
          if (/Q5_K_M/i.test(q)) return 4;
          if (/Q6_K/i.test(q)) return 5;
          if (/Q8_0/i.test(q)) return 6;
          return 20;
        };
        const dp = prio(a.quant) - prio(b.quant);
        return dp !== 0 ? dp : a.sizeBytes - b.sizeBytes || a.name.localeCompare(b.name);
      })
      .slice(0, 80);

    return { ok: true, repo, mirror, files };
  }

  async function downloadGgufFile({ repo: rawRepo, filename = '', targetDir = '' } = {}) {
    const repo = normalizeHfRepoId(rawRepo);
    if (!repo) throw new Error('无效的 HuggingFace 仓库名');
    lifecycle.signal.throwIfAborted();
    const relFile = String(filename || '').trim();
    if (!/\.(gguf|strata)$/i.test(relFile) || /[\x00-\x1f\\:*?"<>|]/.test(relFile) ||
        relFile.split('/').some(seg => !seg || /[ .]$/.test(seg) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(seg))) {
      throw new Error('文件名无效（仅支持下载 .gguf / .strata 模型文件）');
    }
    if (ggufDownloadJob?.active) {
      throw new Error(`已有模型文件正在下载：${ggufDownloadJob.filename} (${ggufDownloadJob.pct}%)`);
    }
    const baseName = path.basename(relFile);
    const destDirRaw = String(targetDir || state.llamaConfig.modelsDir || state.strataConfig.modelsDir || path.join(String(dataDir || '.'), 'models', 'gguf')).trim();
    if (!destDirRaw || /[\0\r\n]/.test(destDirRaw) || /^(?:\\\\|\/\/)/.test(destDirRaw) ||
        !path.isAbsolute(destDirRaw) || destDirRaw.split(/[\\/]/).includes('..')) {
      throw new Error('目标保存目录无效');
    }
    const destDir = path.resolve(destDirRaw);
    fs.mkdirSync(destDir, { recursive: true });
    const destDirReal = fs.realpathSync(destDir);
    const finalPath = path.resolve(destDirReal, baseName);
    if (path.dirname(finalPath) !== destDirReal) {
      throw new Error('目标文件路径非法');
    }
    if (fs.existsSync(finalPath)) throw new Error('目标模型已存在，请另选目录');
    const partPath = path.join(destDirReal, `.ac-${randomUUID()}.part`);
    const mirror = validateHfMirrorUrl(state.hfMirrorUrl);
    const encodedPath = relFile.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const downloadUrl = `${mirror}/${repo}/resolve/main/${encodedPath}?download=true`;

    const ctrl = new AbortController();
    ggufDownloadAbort = ctrl;
    const startedAt = nowFn();
    ggufDownloadJob = {
      active: true,
      repo,
      filename: baseName,
      relFile,
      mirror,
      destDir: destDirReal,
      finalPath,
      status: '正在连接下载源…',
      pct: 0,
      downloadedMB: 0,
      totalMB: 0,
      speedMBs: 0,
      error: '',
      startedAt,
    };
    pushLog('download', `开始直下模型：${repo}/${baseName} → ${destDirReal}`);

    ggufDownloadTask = (async () => {
      let file = null;
      let created = false;
      const signal = AbortSignal.any([lifecycle.signal, ctrl.signal, AbortSignal.timeout(6 * 3600_000)]);
      try {
        const resp = await fetchModelBinary(downloadUrl, signal);
        const totalBytes = Number(resp.headers?.get?.('content-length')) || 0;
        ggufDownloadJob.totalMB = totalBytes > 0 ? Math.round(totalBytes / (1024 * 1024)) : 0;
        ggufDownloadJob.status = '下载中…';

        const reader = resp.body?.getReader?.();
        if (!reader) throw new Error('下载源未返回文件流');
        let received = 0;
        let lastTick = nowFn();
        let lastBytes = 0;

        try {
          file = await fs.promises.open(partPath, 'wx');
          created = true;
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              signal.throwIfAborted();
              await file.writeFile(value);
              received += value.byteLength;
              const now = nowFn();
              const dt = (now - lastTick) / 1000;
              if (dt >= 0.4) {
                ggufDownloadJob.speedMBs = Math.round(((received - lastBytes) / (1024 * 1024) / dt) * 10) / 10;
                lastTick = now;
                lastBytes = received;
              }
              ggufDownloadJob.downloadedMB = Math.round(received / (1024 * 1024));
              if (totalBytes > 0) {
                ggufDownloadJob.pct = Math.max(0, Math.min(99, Math.round((received / totalBytes) * 100)));
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          try { reader.releaseLock(); } catch {}
        }

        await file.close();
        file = null;
        signal.throwIfAborted();
        if (!received || (totalBytes && !resp.headers?.get?.('content-encoding') && received !== totalBytes)) {
          throw new Error('模型文件不完整');
        }
        // Publish a complete file without replacing a model created while we downloaded.
        try { await fs.promises.link(partPath, finalPath); }
        catch (err) {
          if (!['ENOTSUP', 'EPERM', 'ENOSYS', 'EOPNOTSUPP'].includes(err.code)) throw err;
          await fs.promises.copyFile(partPath, finalPath, fs.constants.COPYFILE_EXCL);
        }
        ggufDownloadJob.active = false;
        ggufDownloadJob.pct = 100;
        ggufDownloadJob.status = '下载完成';
        invalidateInventory();
        ggufDownloadJob.speedMBs = 0;
        if (!state.llamaConfig.modelsDir) {
          state.llamaConfig.modelsDir = destDirReal;
          saveState();
        }
            pushLog('download', `✅ 模型直下完成：${baseName} (${ggufDownloadJob.downloadedMB} MB)`);
      } catch (err) {
        const aborted = ctrl.signal.aborted;
        ggufDownloadJob.active = false;
        ggufDownloadJob.speedMBs = 0;
        ggufDownloadJob.error = aborted ? '已取消下载' : (/^(HTTP \\d{3}|模型文件不完整|拒绝跳转至未知模型下载源|模型重定向次数过多)$/.test(err?.message) ? err.message : '模型下载失败，请检查网络、磁盘空间和文件权限');
        ggufDownloadJob.status = aborted ? '已取消' : '下载失败';
        pushLog('download', aborted ? `已取消模型下载：${baseName}` : `模型直下失败 (${baseName})：${ggufDownloadJob.error}`);
      } finally {
        if (file) await file.close().catch(() => {});
        if (created) await fs.promises.unlink(partPath).catch(() => {});
        if (ggufDownloadAbort === ctrl) ggufDownloadAbort = null;
      }
    })();

    return { ok: true, downloadJob: { ...ggufDownloadJob } };
  }

  async function cancelGgufDownload() {
    if (ggufDownloadAbort && ggufDownloadJob?.active) {
      ggufDownloadAbort.abort();
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false };
  }

  async function quickChatTest({ engine = 'ollama', model = '', prompt = '' } = {}) {
    const eng = engine === 'llama' ? 'llama' : (engine === 'strata' ? 'strata' : 'ollama');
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
      const isStrata = eng === 'strata';
      const url = isStrata
        ? validateLoopbackUrl(state.extraEngines?.strataUrl, `http://127.0.0.1:${state.strataConfig.port || 8081}`)
        : validateLoopbackUrl(state.llamaUrl, 'http://127.0.0.1:8080');
      const fallbackModel = isStrata ? (managedStrataModel || 'strata') : (managedLlamaModel || 'local');
      const label = isStrata ? 'Strata' : 'llama-server';
      const resp = await fetchImpl(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: usedModel || fallbackModel,
          messages: [{ role: 'user', content: text }],
          max_tokens: 256,
          stream: false,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => '');
        throw new Error(`${label} 对话测试失败 (${resp.status}): ${errTxt.slice(0, 160)}`);
      }
      const data = await resp.json();
      const elapsedMs = Math.max(1, nowFn() - t0);
      const msg = data?.choices?.[0]?.message || {};
      reply = String(msg.content || msg.reasoning_content || '').trim();
      usedModel = String(data?.model || usedModel || fallbackModel);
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
  async function buildEngineSpawnEnv(binPath, extraEnv = {}) {
    const merged = { ...process.env, ...(extraEnv || {}) };
    if (process.platform !== 'win32') return merged;
    const candidates = [];
    if (binPath) candidates.push(path.dirname(binPath));
    if (process.env.CUDA_PATH) candidates.push(path.join(process.env.CUDA_PATH, 'bin'));
    const comfyDir = String(getComfyDir?.() || '').trim();
    if (comfyDir) {
      candidates.push(
        path.join(comfyDir, 'python_embeded', 'Lib', 'site-packages', 'torch', 'lib'),
        path.join(path.dirname(comfyDir), 'python_embeded', 'Lib', 'site-packages', 'torch', 'lib'),
        path.join(comfyDir, 'venv', 'Lib', 'site-packages', 'torch', 'lib'),
        path.join(comfyDir, '.venv', 'Lib', 'site-packages', 'torch', 'lib'),
      );
    }
    const existingPath = String(merged.PATH || merged.Path || '');
    const lowerSet = new Set(existingPath.split(';').map((s) => s.trim().toLowerCase()).filter(Boolean));
    const additions = [];
    for (const dir of candidates) {
      if (!dir) continue;
      const key = dir.toLowerCase();
      if (lowerSet.has(key)) continue;
      try {
        if ((await fs.promises.stat(dir)).isDirectory()) {
          additions.push(dir);
          lowerSet.add(key);
        }
      } catch {}
    }
    if (additions.length) {
      merged.PATH = `${additions.join(';')};${existingPath}`;
    }
    return merged;
  }

  async function startLlamaServer(override = {}) {
    if (llamaStarting || (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed)) {
      throw new Error('托管的 llama-server 正在启动或已在运行中，请先停止后再重新启动');
    }
    llamaStarting = true;
    try {
      const cfg = { ...state.llamaConfig, ...override };
      const binPath = String(cfg.binPath || '').trim();
      const modelsPresetPath = String(cfg.modelsPresetPath || '').trim();
      const modelsDir = String(cfg.modelsDir || '').trim();
      const selectedModel = String(cfg.selectedModel || '').trim();
      if (!binPath || !(await fs.promises.stat(binPath).catch(()=>null))?.isFile()) {
        throw new Error('请先配置有效的 llama-server 可执行文件路径');
      }
      const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8080)));
      let modelAbs = '';
      let mmprojAbs = '';
      let resolvedPresetPath = '';
      if (modelsPresetPath) {
        resolvedPresetPath = path.resolve(modelsPresetPath);
        if (!(await fs.promises.stat(resolvedPresetPath).catch(() => null))?.isFile()) {
          throw new Error(`找不到 models.ini 预设文件：${resolvedPresetPath}`);
        }
      } else {
        if (!modelsDir || !(await fs.promises.stat(modelsDir).catch(()=>null))?.isDirectory()) {
          throw new Error('请先配置有效的 GGUF 模型目录（或在上方选择 models.ini 预设文件）');
        }
        if (!selectedModel || !selectedModel.toLowerCase().endsWith('.gguf')) {
          throw new Error('请先选择一个 .gguf 模型文件（或选择 models.ini 预设文件）');
        }
        const rootReal = await fs.promises.realpath(path.resolve(modelsDir));
        modelAbs = path.resolve(rootReal, selectedModel);
        if (!await isInsideRoot(rootReal, modelAbs) || !(await fs.promises.stat(modelAbs)).isFile()) {
          throw new Error('所选 GGUF 模型不存在或越出模型目录');
        }
        if (cfg.mmprojPath && String(cfg.mmprojPath).trim()) {
          const rawMm = String(cfg.mmprojPath).trim();
          const candidate = path.isAbsolute(rawMm) ? path.resolve(rawMm) : path.resolve(rootReal, rawMm);
          if (!path.isAbsolute(rawMm) && !await isInsideRoot(rootReal, candidate)) {
            throw new Error('mmproj 视觉投影文件路径越出模型目录');
          }
          if (!(await fs.promises.stat(candidate).catch(()=>null))?.isFile()) {
            throw new Error(`找不到 mmproj 文件：${candidate}`);
          }
          mmprojAbs = candidate;
        }
      }

      const ngl = Math.max(0, Math.min(999, Math.round(Number(cfg.ngl ?? 99))));
      const ctxSize = Math.max(512, Math.min(262144, Math.round(Number(cfg.ctxSize) || 8192)));

      const args = buildLlamaLaunchArgs({
        ...cfg,
        port,
        ngl,
        ctxSize,
        modelsPresetPath: resolvedPresetPath,
        mmprojPath: mmprojAbs,
      }, modelAbs);
      const extraEnv = parseSafeEnvVars(cfg.envVars);
      const envKeys = Object.keys(extraEnv);

      if (spawnImpl === spawn) await checkLaunchPort(port);
      llamaLogs.length = 0;
      llamaFault = '';
      pushLlamaLog(`${envKeys.length ? `环境变量: ${envKeys.map((k) => `${k}=${extraEnv[k]}`).join(' ')} | ` : ''}启动命令: ${path.basename(binPath)} ${args.join(' ')}`);
      watchHostExit();
      const child = spawnImpl(binPath, args, {
        cwd: path.dirname(binPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: await buildEngineSpawnEnv(binPath, extraEnv),
      });
      managedLlamaProc = child;
      managedConfig = { ...cfg, port };
      invalidateLlama();
      managedLlamaModel = resolvedPresetPath ? path.basename(resolvedPresetPath) : path.basename(modelAbs);
      managedLlamaStartedAt = nowFn();
      state.llamaUrl = `http://127.0.0.1:${port}`;
      saveState();

      const logChunk=d=>{ if(managedLlamaProc===child) pushLlamaLog(d.toString('utf8')); };
      child.stdout?.on('data', logChunk);
      child.stderr?.on('data', logChunk);
      child.on('exit', (code, signal) => {
        if (managedLlamaProc === child) {
          pushLlamaLog(`llama-server 已退出 (code=${code}, signal=${signal || 'none'})`);
          llamaFault = child.killed ? '' : llamaExitReason(code ?? signal);
          invalidateLlama();
          managedLlamaProc = null;
          managedLlamaModel = '';
          managedLlamaStartedAt = 0;
          cachedEngines = null;
        }
      });
      child.on('error', (err) => {
        if (managedLlamaProc === child) {
          pushLlamaLog(`llama-server 进程出错: ${err?.message || err}`);
          llamaFault = llamaExitReason(err?.code);
          invalidateLlama();
          managedLlamaProc = null;
          managedLlamaModel = '';
          managedLlamaStartedAt = 0;
          cachedEngines = null;
        }
      });

      if (!child.pid) {
        await new Promise((resolve, reject) => {
          const onError = error => { child.off('spawn', onSpawn); reject(error); };
          const onSpawn = () => { child.off('error', onError); resolve(); };
          child.once('spawn', onSpawn);
          child.once('error', onError);
        });
      }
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
    llamaFault = '';
    invalidateLlama();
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

  // ---- Managed Strata Launcher ----
  async function startStrataServer(override = {}) {
    if (strataStarting || (managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed)) {
      throw new Error('托管的 Strata 引擎正在启动或已在运行中，请先停止后再重新启动');
    }
    strataStarting = true;
    try {
      const cfg = { ...state.strataConfig, ...override };
      const binPath = String(cfg.binPath || '').trim();
      const modelsDir = String(cfg.modelsDir || state.llamaConfig.modelsDir || '').trim();
      const selectedModel = String(cfg.selectedModel || '').trim();
      if (!binPath || !(await fs.promises.stat(binPath).catch(()=>null))?.isFile()) {
        throw new Error('请先配置有效的 Strata 可执行文件路径');
      }
      let modelAbs = '';
      if (selectedModel) {
        if (!modelsDir || !(await fs.promises.stat(modelsDir).catch(()=>null))?.isDirectory()) {
          throw new Error('请先配置有效的 Strata 模型目录');
        }
        const rootReal = await fs.promises.realpath(path.resolve(modelsDir));
        const candidate = path.resolve(rootReal, selectedModel);
        if (!await isInsideRoot(rootReal, candidate) || !(await fs.promises.stat(candidate).catch(()=>null))?.isFile()) {
          throw new Error('所选 Strata 模型不存在或越出模型目录');
        }
        modelAbs = candidate;
      } else if (!String(cfg.extraArgs || '').trim()) {
        throw new Error('请先选择一个模型文件，或在自定义参数中指定模型路径');
      }

      const port = Math.max(1024, Math.min(65535, Math.round(Number(cfg.port) || 8081)));
      const args = buildStrataLaunchArgs({ ...cfg, port }, modelAbs);
      const extraEnv = parseSafeEnvVars(cfg.envVars);
      const envKeys = Object.keys(extraEnv);

      strataLogs.length = 0;
      pushStrataLog(`${envKeys.length ? `环境变量: ${envKeys.map((k) => `${k}=${extraEnv[k]}`).join(' ')} | ` : ''}启动命令: ${path.basename(binPath)} ${args.join(' ')}`);
      watchHostExit();
      const child = spawnImpl(binPath, args, {
        cwd: path.dirname(binPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: await buildEngineSpawnEnv(binPath, extraEnv),
      });
      managedStrataProc = child;
      managedStrataConfig = { ...cfg };
      managedStrataModel = modelAbs ? path.basename(modelAbs) : 'strata';
      managedStrataStartedAt = nowFn();
      state.extraEngines.strataUrl = `http://127.0.0.1:${port}`;
      saveState();

      child.stdout?.on('data', (d) => pushStrataLog(d.toString('utf8')));
      child.stderr?.on('data', (d) => pushStrataLog(d.toString('utf8')));
      child.on('exit', (code, signal) => {
        pushStrataLog(`Strata 已退出 (code=${code}, signal=${signal || 'none'})`);
        if (managedStrataProc === child) {
          managedStrataProc = null;
          managedStrataModel = '';
          managedStrataStartedAt = 0;
          cachedEngines = null;
        }
      });
      child.on('error', (err) => {
        pushStrataLog(`Strata 进程出错: ${err?.message || err}`);
        if (managedStrataProc === child) {
          managedStrataProc = null;
          managedStrataModel = '';
          managedStrataStartedAt = 0;
          cachedEngines = null;
        }
      });

      if (!child.pid) {
        await new Promise((resolve, reject) => {
          const onError = (error) => { child.off('spawn', onSpawn); reject(error); };
          const onSpawn = () => { child.off('error', onError); resolve(); };
          child.once('spawn', onSpawn);
          child.once('error', onError);
        });
      }
      cachedEngines = null;
      pushLog('strata', `已启动 Strata：${managedStrataModel} (:${port})`);
      return { ok: true, model: managedStrataModel, port, url: state.extraEngines.strataUrl };
    } finally {
      strataStarting = false;
    }
  }

  async function stopStrataServer() {
    const child = managedStrataProc;
    if (!child || child.exitCode !== null || child.killed) {
      managedStrataProc = null;
      managedStrataModel = '';
      managedStrataStartedAt = 0;
      return { ok: true, wasRunning: false };
    }
    const stoppedModel = managedStrataModel;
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
    managedStrataProc = null;
    managedStrataModel = '';
    managedStrataStartedAt = 0;
    cachedEngines = null;
    pushLog('strata', `已停止托管的 Strata${stoppedModel ? ` (${stoppedModel})` : ''}`);
    return { ok: true, wasRunning: true, stoppedModel };
  }

  async function benchmarkStrataServer() {
    const url = validateLoopbackUrl(state.extraEngines?.strataUrl, `http://127.0.0.1:${state.strataConfig.port || 8081}`);
    const t0 = nowFn();
    const resp = await fetchImpl(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: managedStrataModel || 'strata',
        messages: [{ role: 'user', content: 'Write one short sentence about GPU kernel optimization.' }],
        max_tokens: 48,
        temperature: 0.2,
        stream: false,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(45_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Strata 测速失败 (${resp.status}): ${txt.slice(0, 160)}`);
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
    pushLog('bench', `Strata 测速：${tokensPerSec} tok/s（首字 ${ttftMs}ms）`);
    return { model: data?.model || managedStrataModel || 'Strata', tokensPerSec, evalCount, ttftMs, elapsedMs };
  }

  // ---- Local Model Fleet (Multi-Model Console: 主Bot + 判官 + 视觉 + 向量 + 外部) ----
  function pushFleetLog(slotId, chunk) {
    const rec = fleetProcs.get(slotId);
    if (!rec) return;
    const lines = String(chunk || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      rec.logs.push(`[${new Date(nowFn()).toTimeString().slice(0, 8)}] ${line.slice(0, 240)}`);
    }
    if (rec.logs.length > 50) rec.logs.splice(0, rec.logs.length - 50);
  }

  function formatFleetModeLabel(slot) {
    if (slot.engine === 'ollama') return 'Ollama 显存托管';
    if (slot.engine === 'external') return slot.idleSleepMin > 0 ? `外部服务 · ${slot.idleSleepMin}m休眠` : '外部服务接入';
    const parts = [];
    if (slot.engine === 'strata') {
      parts.push('Strata 特调内核');
    } else if (Number(slot.ngl) <= 0) {
      parts.push('纯 CPU 运行');
    } else if (Number(slot.ngl) >= 99) {
      parts.push('全显存常驻');
    } else {
      parts.push(`GPU+CPU 混跑 (ngl=${slot.ngl})`);
    }
    if (slot.mmprojPath) parts.push('视觉多模态');
    if (slot.disableThinking) parts.push('思考已关');
    if (slot.idleSleepMin > 0) parts.push(`${slot.idleSleepMin}m休眠`);
    return parts.join(' · ');
  }

  function slotEndpointUrl(slot) {
    if (slot.engine === 'ollama') return validateLoopbackUrl(state.ollamaUrl, 'http://127.0.0.1:11434');
    if (slot.url) return validateLoopbackUrl(slot.url, `http://127.0.0.1:${slot.port || 8080}`);
    return `http://127.0.0.1:${slot.port || 8080}`;
  }

  const ggufMetaCache = new Map(); // filePath -> { mtimeMs, caps }

  async function inspectLocalWeightCapabilities(filePath = '') {
    const fp = String(filePath || '').trim();
    if (!fp) return { vision: false, video: false, audio: false, source: 'none' };
    try {
      const st = await fs.promises.stat(fp);
      if (!st.isFile()) return { vision: false, video: false, audio: false, source: 'none' };
      const cached = ggufMetaCache.get(fp);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached.caps;
      const fd = await fs.promises.open(fp, 'r');
      try {
        const readLen = Math.min(st.size, 131072);
        const buf = Buffer.allocUnsafe(readLen);
        const {bytesRead} = await fd.read(buf, 0, readLen, 0);
        const head = buf.subarray(0, bytesRead);
        let vision = false;
        let video = false;
        let audio = false;
        let source = 'weight_header';
        if (bytesRead >= 4 && head.subarray(0, 4).toString('ascii') === 'GGUF') {
          const ascii = head.toString('latin1');
          if (/clip\.has_vision_encoder|vision\.block_count|vision\.embedding_length|image_grid_pinpoints|mm_projector|qwen2vl|qwen25vl|qwen3vl|llava|minicpmv|internvl|pixtral/i.test(ascii)) {
            vision = true;
          }
          if (/temporal_patch_size|video_grid|video\.block_count|qwen2\.?5?vl|qwen3vl|qwen2\.?5?-?omni|qwen3-?omni|minicpm-?o|internvl/i.test(ascii)) {
            video = true;
          }
          if (/clip\.has_audio_encoder|audio\.block_count|audio\.embedding_length|speech_encoder|whisper|qwen2-?audio|qwen2\.?5?-?omni|qwen3-?omni|minicpm-?o|ultravox/i.test(ascii)) {
            audio = true;
          }
        } else {
          source = 'file_checked';
        }
        const caps = { vision, video, audio, source };
        if (ggufMetaCache.size >= 128) ggufMetaCache.delete(ggufMetaCache.keys().next().value);
        ggufMetaCache.set(fp, { mtimeMs: st.mtimeMs, size:st.size, caps });
        return caps;
      } finally {
        await fd.close();
      }
    } catch {
      return { vision: false, video: false, audio: false, source: 'none' };
    }
  }

  function resolveSlotWeightPath(slot) {
    if (!slot?.selectedModel) return '';
    if (path.isAbsolute(slot.selectedModel)) return slot.selectedModel;
    const baseDir = slot.modelsDir || (slot.engine === 'strata' ? (state.strataConfig.modelsDir || state.llamaConfig.modelsDir) : state.llamaConfig.modelsDir);
    return baseDir ? path.join(baseDir, slot.selectedModel) : '';
  }

  function formatCapLabel(c) {
    const tags = [];
    if (c.vision) tags.push('视觉');
    if (c.video) tags.push('视频');
    if (c.audio) tags.push('语音');
    return tags.length ? `原生${tags.join('/')}` : '纯文本';
  }

  const slotCapsCache = new Map();
  const SLOT_CAPS_CACHE_TTL_MS = 120_000;
  const MAX_SLOT_CAPS_CACHE = 64;

  async function detectSlotCapabilities(slot, { online = false, url = '', engines = null } = {}) {
    const cacheKey = `${slot?.id || ''}|${slot?.engine || ''}|${online ? 1 : 0}|${slot?.activeModel || slot?.selectedModel || ''}|${url}|${slot?.mmprojPath || ''}`;
    const now = nowFn();
    const cached = slotCapsCache.get(cacheKey);
    if (cached && (now - cached.at) < SLOT_CAPS_CACHE_TTL_MS) {
      return cached.value;
    }
    const saveCap = (cap) => {
      if (online || cap.source !== 'default') {
        if (slotCapsCache.size >= MAX_SLOT_CAPS_CACHE) {
          const oldest = slotCapsCache.keys().next().value;
          if (oldest !== undefined) slotCapsCache.delete(oldest);
        }
        slotCapsCache.set(cacheKey, { at: nowFn(), value: cap });
      }
      return cap;
    };

    let vision = Boolean(slot?.mmprojPath);
    let video = false;
    let audio = false;
    let source = slot?.mmprojPath ? 'mmproj' : 'default';

    if (online && url && (slot.engine === 'llama' || slot.engine === 'strata' || slot.engine === 'external')) {
      const props = await fetchJsonQuick(`${url}/props`, { timeoutMs: 500 }).catch(() => null);
      if (props?.modalities && typeof props.modalities === 'object') {
        if (typeof props.modalities.vision === 'boolean') vision = vision || props.modalities.vision;
        if (typeof props.modalities.video === 'boolean') video = video || props.modalities.video;
        if (typeof props.modalities.audio === 'boolean') audio = audio || props.modalities.audio;
        source = 'engine_props';
        return saveCap({ vision, video, audio, source, label: formatCapLabel({ vision, video, audio }) });
      }
    }
    if (slot.engine === 'ollama' && engines?.ollama?.online && slot.selectedModel) {
      try {
        const resp = await fetchImpl(`${engines.ollama.url}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: slot.selectedModel }),
          redirect: 'error',
          signal: AbortSignal.timeout(500),
        });
        if (resp.ok) {
          const info = await resp.json().catch(() => null);
          const caps = Array.isArray(info?.capabilities) ? info.capabilities : [];
          vision = vision || caps.includes('vision') || Boolean(info?.projector_info && Object.keys(info.projector_info).length);
          video = video || caps.includes('video');
          audio = audio || caps.includes('audio');
          source = 'ollama_show';
          return saveCap({ vision, video, audio, source, label: formatCapLabel({ vision, video, audio }) });
        }
        await resp.body?.cancel?.().catch(() => {});
      } catch {}
    }
    const weightPath = resolveSlotWeightPath(slot);
    if (weightPath) {
      const wCap = await inspectLocalWeightCapabilities(weightPath);
      if (wCap.source === 'weight_header') {
        vision = vision || wCap.vision;
        video = video || wCap.video;
        audio = audio || wCap.audio;
        source = slot?.mmprojPath ? 'mmproj' : 'weight_header';
        return saveCap({ vision, video, audio, source, label: formatCapLabel({ vision, video, audio }) });
      }
    }
    const nameStr = `${slot?.selectedModel || ''} ${slot?.name || ''}`;
    if (/(?:^|[-_\s/.])(vl|vision|llava|pixtral|minicpm-v|internvl|qwen2\.?5?-vl|qwen3-vl|gemma-?3|glm-4v|omni|minicpm-o)(?:$|[-_\s/.0-9])/i.test(nameStr)) {
      vision = true;
      if (source === 'default') source = 'name_hint';
    }
    if (/(?:^|[-_\s/.])(omni|minicpm-o|qwen2\.?5?-vl|qwen3-vl|video)(?:$|[-_\s/.0-9])/i.test(nameStr)) {
      video = true;
      if (source === 'default') source = 'name_hint';
    }
    if (/(?:^|[-_\s/.])(omni|minicpm-o|audio|whisper|sensevoice|funasr|ultravox)(?:$|[-_\s/.0-9])/i.test(nameStr)) {
      audio = true;
      if (source === 'default') source = 'name_hint';
    }
    return saveCap({ vision, video, audio, source, label: formatCapLabel({ vision, video, audio }) });
  }

  let cachedPortPidMap = null;
  let cachedPortPidAt = 0;
  async function probeListeningPidsByPort() {
    if (cachedPortPidMap && (nowFn() - cachedPortPidAt) < 3000) return cachedPortPidMap;
    const map = {};
    try {
      if (process.platform === 'win32') {
        const res = await execFileFn('netstat', ['-ano', '-p', 'TCP'], { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 }).catch(() => ({ stdout: '' }));
        for (const line of String(res?.stdout || '').split(/\r?\n/)) {
          const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
          if (!m) continue;
          const port = Number(m[1]);
          const pid = Number(m[2]);
          if (port > 0 && pid > 0 && !map[port]) map[port] = pid;
        }
      } else {
        const res = await execFileFn('ss', ['-ltnp'], { timeout: 2500, maxBuffer: 512 * 1024 }).catch(() => ({ stdout: '' }));
        for (const line of String(res?.stdout || '').split(/\r?\n/)) {
          const pm = line.match(/:(\d+)\s+.*pid=(\d+)/);
          if (!pm) continue;
          const port = Number(pm[1]);
          const pid = Number(pm[2]);
          if (port > 0 && pid > 0 && !map[port]) map[port] = pid;
        }
      }
    } catch {}
    cachedPortPidMap = map;
    cachedPortPidAt = nowFn();
    return map;
  }

  async function getProcessNameByPid(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return '';
    try {
      if (process.platform === 'win32') {
        const res = await execFileFn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 2500, windowsHide: true, maxBuffer: 64 * 1024 }).catch(() => ({ stdout: '' }));
        const m = String(res?.stdout || '').trim().match(/^"([^"]+)"/);
        return m ? m[1] : '';
      }
      const res = await execFileFn('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 2500, maxBuffer: 16 * 1024 }).catch(() => ({ stdout: '' }));
      return String(res?.stdout || '').trim();
    } catch {
      return '';
    }
  }

  async function probeFleetSlots(vramByPid = {}, engines = {}) {
    const now = nowFn();
    const knownUrls = new Set();
    let portPidMap = null;
    const slots = await Promise.all(state.modelFleet.map(async (slot) => {
      const url = slotEndpointUrl(slot);
      knownUrls.add(url);
      const rec = fleetProcs.get(slot.id);
      const managedRunning = Boolean(rec?.proc && rec.proc.exitCode === null && !rec.proc.killed);
      let pid = managedRunning ? (rec.proc.pid || 0) : 0;
      const startedAt = managedRunning ? (rec.startedAt || 0) : 0;
      const uptimeSec = startedAt > 0 ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0;
      let online = false;
      let latencyMs = null;
      let activeModel = managedRunning ? (rec.model || slot.selectedModel) : '';
      let vramMB = pid && vramByPid[pid] ? vramByPid[pid] : 0;
      let status = managedRunning ? 'starting' : 'offline';

      if (slot.engine === 'ollama') {
        const loaded = (engines?.ollama?.loadedModels || []).find((m) => m.name === slot.selectedModel);
        if (loaded) {
          online = true;
          status = 'ok';
          activeModel = loaded.name;
          vramMB = loaded.vramMB || 0;
          latencyMs = 2;
        } else if (engines?.ollama?.online) {
          status = 'standby';
        }
      } else {
        const t0 = nowFn();
        try {
          const [health, models] = await Promise.all([
            fetchJsonQuick(`${url}/health`, { timeoutMs: 500 }).catch(() => null),
            fetchJsonQuick(`${url}/v1/models`, { timeoutMs: 500 }).catch(() => null),
          ]);
          if (health || models) {
            online = true;
            latencyMs = Math.max(1, nowFn() - t0);
            status = String(health?.status || 'ok').slice(0, 32);
            const first = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : '';
            if (first) activeModel = first;
          }
        } catch {}
        if (online && !pid && slot.port > 0) {
          portPidMap ??= probeListeningPidsByPort();
          const detectedPid = (await portPidMap)[slot.port] || 0;
          if (detectedPid > 0) {
            pid = detectedPid;
            if (vramByPid[pid]) vramMB = vramByPid[pid];
          }
        }
      }

      const capabilities = await detectSlotCapabilities(slot, { online, url, engines });
      return {
        ...slot,
        url,
        openaiUrl: `${url}/v1`,
        online,
        status,
        latencyMs,
        activeModel,
        managedRunning,
        pid,
        vramMB,
        startedAt,
        uptimeSec,
        modeLabel: formatFleetModeLabel(slot),
        capabilities,
        logs: rec?.logs ? rec.logs.slice(-20) : [],
      };
    }));

    // Auto-discover running external local OpenAI-compatible services not yet registered in fleet
    const discovered = await probeExtraLocalEndpoints(knownUrls);

    return { slots, discovered };
  }

  let cachedExtras = null;
  let cachedExtrasAt = 0;
  let pendingExtrasProbe = null;
  async function probeExtraLocalEndpoints(knownUrls) {
    const candidates = [
      { port: 18088, label: '本机 Bot 模型 (:18088)' },
      { port: 1234, label: 'LM Studio (:1234)' },
      { port: 5001, label: 'KoboldCpp (:5001)' },
    ];
    const now = nowFn();
    if (!cachedExtras || (now - cachedExtrasAt) >= 15_000) {
      if (!pendingExtrasProbe) {
        pendingExtrasProbe = (async () => {
          const found = [];
          await Promise.all(candidates.map(async (c) => {
            const url = `http://127.0.0.1:${c.port}`;
            const t0 = nowFn();
            const [health, models] = await Promise.all([
              fetchJsonQuick(`${url}/health`, { timeoutMs: 500 }).catch(() => null),
              fetchJsonQuick(`${url}/v1/models`, { timeoutMs: 500 }).catch(() => null),
            ]);
            if (health || models) {
              const first = Array.isArray(models?.data) && models.data[0]?.id ? String(models.data[0].id).slice(0, 96) : '';
              found.push({
                label: c.label,
                port: c.port,
                url,
                openaiUrl: `${url}/v1`,
                activeModel: first || '已加载本地模型',
                latencyMs: Math.max(1, nowFn() - t0),
              });
            }
          }));
          cachedExtras = found;
          cachedExtrasAt = nowFn();
          return found;
        })().finally(() => { pendingExtrasProbe = null; });
      }
      await pendingExtrasProbe;
    }
    return (cachedExtras || []).filter((item) => !knownUrls.has(item.url));
  }

  async function upsertFleetSlot(rawSlot = {}) {
    const incomingId = String(rawSlot?.id || '').trim();
    const idx = incomingId ? state.modelFleet.findIndex((s) => s.id === incomingId) : -1;
    if (idx < 0 && state.modelFleet.length >= 12) {
      throw new Error('本地模型控制台最多支持 12 个并发槽位');
    }
    const merged = idx >= 0 ? { ...state.modelFleet[idx], ...rawSlot, id: state.modelFleet[idx].id } : rawSlot;
    const clean = sanitizeFleetSlot(merged, incomingId || `slot_${nowFn().toString(36)}`);
    if (idx >= 0) state.modelFleet[idx] = clean;
    else state.modelFleet.push(clean);
    saveState();
    pushLog('fleet', `${idx >= 0 ? '更新' : '新增'}模型槽位：${clean.name} (${clean.engine} :${clean.port})`);
    return { ok: true, slot: clean };
  }

  const ownershipFile = path.join(path.dirname(configFile), 'fleet-ownership.json');
  function readFleetOwnership() {
    try {
      if (!fs.existsSync(ownershipFile)) return {};
      const raw = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : {};
    } catch { return {}; }
  }
  function writeFleetOwnership(map) {
    try {
      fs.mkdirSync(path.dirname(ownershipFile), { recursive: true });
      const tmp = `${ownershipFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8');
      fs.renameSync(tmp, ownershipFile);
    } catch {}
  }
  function recordFleetOwnership(slotId, meta) {
    const map = readFleetOwnership();
    map[slotId] = meta;
    writeFleetOwnership(map);
  }
  function clearFleetOwnership(slotId) {
    const map = readFleetOwnership();
    if (slotId in map) {
      delete map[slotId];
      writeFleetOwnership(map);
    }
  }
  async function getProcessExePathByPid(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return '';
    try {
      if (process.platform === 'win32') {
        const res = await execFileFn('powershell', [
          '-NoProfile', '-NonInteractive', '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`,
        ], { timeout: 2500, windowsHide: true, maxBuffer: 32 * 1024 }).catch(() => ({ stdout: '' }));
        return String(res?.stdout || '').trim();
      }
      return fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return '';
    }
  }

  async function stopFleetSlot(slotId, { manual = true } = {}) {
    const id = String(slotId || '').trim();
    const slot = state.modelFleet.find((s) => s.id === id);
    if (manual && Array.isArray(yieldedState.fleetSlotIds) && yieldedState.fleetSlotIds.includes(id)) {
      yieldedState.fleetSlotIds = yieldedState.fleetSlotIds.filter((x) => x !== id);
    }
    if (slot?.engine === 'external') {
      return { ok: true, wasRunning: false, skipped: 'external_readonly', slotId: id };
    }
    if (slot?.engine === 'ollama' && slot.selectedModel) {
      await unloadOllamaModel(slot.selectedModel);
      return { ok: true, wasRunning: true, slotId: id };
    }
    const rec = fleetProcs.get(id);
    if (!rec?.proc || rec.proc.exitCode !== null || rec.proc.killed) {
      if (rec) rec.proc = null;
      // Strict ownership-verified cross-process stop (龙妈 P0):
      // Requires persisted ownership record (slotId + pid + port + binPath) AND live executable path verification.
      if ((slot?.engine === 'llama' || slot?.engine === 'strata') && slot.port > 0) {
        const own = readFleetOwnership()[id];
        if (own && own.pid > 0 && own.port === slot.port && own.binPath) {
          cachedPortPidMap = null;
          const portMap = await probeListeningPidsByPort();
          const extPid = portMap[slot.port] || 0;
          if (extPid > 0 && extPid === own.pid && extPid !== process.pid) {
            const actualExe = await getProcessExePathByPid(extPid);
            const normActual = actualExe ? path.resolve(actualExe).toLowerCase() : '';
            const normExpected = path.resolve(own.binPath).toLowerCase();
            if (normActual && normActual === normExpected) {
              try { process.kill(extPid, 'SIGTERM'); } catch { try { process.kill(extPid); } catch {} }
              for (let i = 0; i < 10; i++) {
                await new Promise((r) => setTimeout(r, 250));
                try { process.kill(extPid, 0); } catch { break; }
              }
              clearFleetOwnership(id);
              cachedPortPidMap = null;
              pushLog('fleet', `已校验归属并停止本机托管残留进程：${slot.name} (PID ${extPid})`);
              return { ok: true, wasRunning: true, adoptedStop: true, pid: extPid, slotId: id };
            }
          }
        }
        return { ok: true, wasRunning: false, skipped: 'unverified_ownership', slotId: id };
      }
      return { ok: true, wasRunning: false, slotId: id };
    }
    const child = rec.proc;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
      child.once('exit', finish);
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(); }, 3000);
      t.unref?.();
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
    rec.proc = null;
    rec.startedAt = 0;
    clearFleetOwnership(id);
    pushLog('fleet', `已停止模型槽位：${slot?.name || id}`);
    return { ok: true, wasRunning: true, slotId: id };
  }

  async function deleteFleetSlot(slotId) {
    const id = String(slotId || '').trim();
    await stopFleetSlot(id);
    fleetProcs.delete(id);
    state.modelFleet = state.modelFleet.filter((s) => s.id !== id);
    for (const sq of state.fleetSquads) {
      sq.slotIds = (sq.slotIds || []).filter((x) => x !== id);
    }
    state.fleetSquads = state.fleetSquads.filter((sq) => (sq.slotIds || []).length >= 2);
    saveState();
    pushLog('fleet', `已移除模型槽位：${id}`);
    return { ok: true, slotId: id };
  }

  async function startFleetSlot(slotId, override = {}) {
    const id = String(slotId || '').trim();
    const idx = state.modelFleet.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error('找不到目标模型槽位');
    if (override && typeof override === 'object' && Object.keys(override).length) {
      state.modelFleet[idx] = sanitizeFleetSlot({ ...state.modelFleet[idx], ...override, id }, id);
      saveState();
    }
    const slot = state.modelFleet[idx];
    if (slot.engine === 'external') {
      throw new Error('外部接入型槽位不支持托管启动，请直接在外部启动对应服务');
    }
    if (slot.engine === 'ollama') {
      if (!slot.selectedModel) throw new Error('请先为该 Ollama 槽位选择模型名');
      await loadOllamaModel(slot.selectedModel);
      return { ok: true, slotId: id, engine: 'ollama', model: slot.selectedModel };
    }
    const existing = fleetProcs.get(id);
    if (existing?.starting || (existing?.proc && existing.proc.exitCode === null && !existing.proc.killed)) {
      throw new Error(`槽位「${slot.name}」已在运行中，如需应用新参数请点击「应用并重启」`);
    }

    const isStrata = slot.engine === 'strata';
    const binPath = String(slot.binPath || (isStrata ? state.strataConfig.binPath : state.llamaConfig.binPath) || '').trim();
    const modelsDir = String(slot.modelsDir || (isStrata ? state.strataConfig.modelsDir : state.llamaConfig.modelsDir) || state.llamaConfig.modelsDir || '').trim();
    if (!binPath || !(await fs.promises.stat(binPath).catch(()=>null))?.isFile()) {
      throw new Error(`请先配置有效的 ${isStrata ? 'Strata' : 'llama-server'} 可执行文件路径`);
    }
    let modelAbs = '';
    if (slot.selectedModel) {
      if (!modelsDir || !(await fs.promises.stat(modelsDir).catch(()=>null))?.isDirectory()) {
        throw new Error('请先配置有效的本地模型目录');
      }
      const rootReal = await fs.promises.realpath(path.resolve(modelsDir));
      const candidate = path.resolve(rootReal, slot.selectedModel);
      if (!await isInsideRoot(rootReal, candidate) || !(await fs.promises.stat(candidate).catch(()=>null))?.isFile()) {
        throw new Error(`模型文件不存在或越出目录：${slot.selectedModel}`);
      }
      modelAbs = candidate;
    } else if (!isStrata || !slot.extraArgs) {
      throw new Error('请先为该槽位选择一个本地模型文件');
    }

    let mmprojAbs = '';
    if (!isStrata && slot.mmprojPath) {
      const rawMm = String(slot.mmprojPath).trim();
      const rootReal = modelsDir ? await fs.promises.realpath(path.resolve(modelsDir)) : '';
      const cand = path.isAbsolute(rawMm) ? path.resolve(rawMm) : path.resolve(rootReal, rawMm);
      if (!path.isAbsolute(rawMm) && rootReal && !await isInsideRoot(rootReal, cand)) {
        throw new Error('mmproj 路径越出模型目录');
      }
      if (!(await fs.promises.stat(cand).catch(()=>null))?.isFile()) {
        throw new Error(`找不到 mmproj 文件：${cand}`);
      }
      mmprojAbs = cand;
    }

    const args = isStrata
      ? buildStrataLaunchArgs(slot, modelAbs)
      : buildLlamaLaunchArgs({ ...slot, mmprojPath: mmprojAbs }, modelAbs);
    const extraEnv = parseSafeEnvVars(slot.envVars);
    const envKeys = Object.keys(extraEnv);

    const rec = { proc: null, startedAt: 0, model: modelAbs ? path.basename(modelAbs) : slot.name, logs: [], starting: true };
    fleetProcs.set(id, rec);
    try {
      pushFleetLog(id, `启动槽位 [${slot.name}]: ${path.basename(binPath)} ${args.join(' ')}`);
      watchHostExit();
      const child = spawnImpl(binPath, args, {
        cwd: path.dirname(binPath),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: await buildEngineSpawnEnv(binPath, extraEnv),
      });
      rec.proc = child;
      rec.startedAt = nowFn();
      rec.lastActiveAt = rec.startedAt;

      child.stdout?.on('data', (d) => pushFleetLog(id, d.toString('utf8')));
      child.stderr?.on('data', (d) => pushFleetLog(id, d.toString('utf8')));
      child.on('exit', (code, signal) => {
        pushFleetLog(id, `槽位进程已退出 (code=${code}, signal=${signal || 'none'})`);
        if (rec.proc === child) { rec.proc = null; rec.startedAt = 0; }
      });
      child.on('error', (err) => {
        pushFleetLog(id, `槽位进程出错: ${err?.message || err}`);
        if (rec.proc === child) { rec.proc = null; rec.startedAt = 0; }
      });

      if (!child.pid) {
        await new Promise((resolve, reject) => {
          const onErr = (e) => { child.off('spawn', onSp); reject(e); };
          const onSp = () => { child.off('error', onErr); resolve(); };
          child.once('spawn', onSp);
          child.once('error', onErr);
        });
      }
      if (child.pid) {
        recordFleetOwnership(id, { pid: child.pid, port: slot.port, binPath, startedAt: rec.startedAt });
      }
      pushLog('fleet', `▶ 已启动模型槽位「${slot.name}」(${rec.model} · :${slot.port}, ctx=${slot.ctxSize}, ngl=${slot.ngl})`);
      return { ok: true, slotId: id, port: slot.port, model: rec.model };
    } finally {
      rec.starting = false;
    }
  }

  async function restartFleetSlot(slotId, override = {}) {
    const slot = state.modelFleet.find((s) => s.id === String(slotId || '').trim());
    if (slot?.engine === 'external') {
      throw new Error('外部发现的服务为只读纳管，禁止停止或重启');
    }
    await stopFleetSlot(slotId, { manual: true });
    return startFleetSlot(slotId, override);
  }

  async function manageFleetSquad({ action = 'save', id = '', name = '', slotIds = [], sourceSlotId = '', targetSlotId = '', targetGroupId = '', slotId = '', targetIndex = -1 } = {}) {
    if (action === 'delete') {
      const targetId = String(id || '').trim();
      state.fleetSquads = state.fleetSquads.filter((s) => s.id !== targetId);
      saveState();
      pushLog('fleet', '已解散模型组');
      return { ok: true, fleetSquads: [...state.fleetSquads] };
    }
    if (action === 'rename') {
      const targetId = String(id || '').trim();
      const cleanName = String(name || '').trim().slice(0, 48);
      if (!cleanName) throw new Error('请输入模型组名称');
      const sq = state.fleetSquads.find((s) => s.id === targetId);
      if (!sq) throw new Error('找不到目标模型组');
      sq.name = cleanName;
      const linkedPipe = state.fleetPipelines.find((p) => p.groupId === targetId);
      if (linkedPipe) linkedPipe.name = cleanName;
      saveState();
      pushLog('fleet', `已重命名模型组 →「${cleanName}」`);
      return { ok: true, group: { ...sq }, fleetSquads: [...state.fleetSquads], fleetPipelines: [...state.fleetPipelines] };
    }
    if (action === 'reorder_member') {
      const targetId = String(id || '').trim();
      const mvSid = String(slotId || '').trim();
      const sq = state.fleetSquads.find((s) => s.id === targetId);
      if (!sq) throw new Error('找不到目标模型组');
      const curIdx = (sq.slotIds || []).indexOf(mvSid);
      if (curIdx < 0) throw new Error('该模型不在目标组内');
      const next = sq.slotIds.filter((x) => x !== mvSid);
      const rawIdx = Number(targetIndex);
      const clamped = Math.max(0, Math.min(next.length, Number.isFinite(rawIdx) ? Math.round(rawIdx) : next.length));
      next.splice(clamped, 0, mvSid);
      sq.slotIds = next;
      saveState();
      pushLog('fleet', `已调整模型组「${sq.name}」内成员顺序`);
      return { ok: true, group: { ...sq }, fleetSquads: [...state.fleetSquads] };
    }
    if (action === 'remove_member') {
      const targetId = String(id || '').trim();
      const rmSid = String(slotId || '').trim();
      const sq = state.fleetSquads.find((s) => s.id === targetId);
      if (!sq) throw new Error('找不到目标模型组');
      sq.slotIds = (sq.slotIds || []).filter((x) => x !== rmSid);
      let dissolved = false;
      if (sq.slotIds.length < 2) {
        state.fleetSquads = state.fleetSquads.filter((s) => s.id !== targetId);
        dissolved = true;
      }
      saveState();
      pushLog('fleet', dissolved ? `已将模型移出并自动解散单成员组「${sq.name}」` : `已从模型组「${sq.name}」移出 1 个模型`);
      return { ok: true, dissolved, group: dissolved ? null : { ...sq }, fleetSquads: [...state.fleetSquads] };
    }
    if (action === 'fuse') {
      const srcId = String(sourceSlotId || '').trim();
      const tgtSlotId = String(targetSlotId || '').trim();
      const tgtGrpId = String(targetGroupId || '').trim();
      const srcSlot = state.modelFleet.find((s) => s.id === srcId);
      if (!srcSlot) throw new Error('找不到要融合的源模型');
      if (tgtSlotId && tgtSlotId === srcId) throw new Error('不能与自身融合');

      // Find target group either explicitly or via targetSlotId membership
      let group = tgtGrpId ? state.fleetSquads.find((g) => g.id === tgtGrpId) : null;
      if (!group && tgtSlotId) {
        group = state.fleetSquads.find((g) => (g.slotIds || []).includes(tgtSlotId)) || null;
      }

      // Remove source from any other group it was previously in
      for (const g of state.fleetSquads) {
        if (!group || g.id !== group.id) {
          g.slotIds = (g.slotIds || []).filter((x) => x !== srcId);
        }
      }
      state.fleetSquads = state.fleetSquads.filter((g) => (g.slotIds || []).length >= 2 || (group && g.id === group.id));

      if (group) {
        if (!group.slotIds.includes(srcId)) {
          group.slotIds = [...group.slotIds, srcId].slice(0, 12);
        }
        // Sync new member into linked pipeline if it exists
        const linkedPipe = state.fleetPipelines.find((p) => p.groupId === group.id);
        if (linkedPipe && !linkedPipe.nodes.some((n) => n.kind === 'slot' && n.slotId === srcId)) {
          const count = linkedPipe.nodes.length;
          linkedPipe.nodes.push({
            id: `n_${srcId}`,
            kind: 'slot',
            slotId: srcId,
            label: srcSlot.name,
            x: Math.min(680, 220 + ((count - 1) % 3) * 230),
            y: Math.min(200, 24 + Math.floor((count - 1) / 3) * 108),
          });
        }
        saveState();
        pushLog('fleet', `✨ 已将「${srcSlot.name}」融合进模型组「${group.name}」(${group.slotIds.length} 个模型)`);
        return { ok: true, group: { ...group }, fleetSquads: [...state.fleetSquads], fleetPipelines: [...state.fleetPipelines] };
      }

      const tgtSlot = state.modelFleet.find((s) => s.id === tgtSlotId);
      if (!tgtSlot) throw new Error('找不到要融合的目标模型');
      const newGroupId = `grp_${nowFn().toString(36)}`;
      const defaultName = String(name || '').trim().slice(0, 48) || `模型组 ${state.fleetSquads.length + 1}`;
      group = { id: newGroupId, name: defaultName, slotIds: [tgtSlot.id, srcSlot.id] };
      state.fleetSquads = [...state.fleetSquads, group].slice(-16);

      // Auto-create a linked DIY pipeline for this new group
      const newPipe = sanitizeFleetPipeline({
        id: `pipe_${newGroupId}`,
        name: defaultName,
        groupId: newGroupId,
        nodes: [
          { id: 'n_entry', kind: 'entry', slotId: '', label: '用户输入', x: 24, y: 112 },
          { id: `n_${tgtSlot.id}`, kind: 'slot', slotId: tgtSlot.id, label: tgtSlot.name, x: 220, y: 92 },
          { id: `n_${srcSlot.id}`, kind: 'slot', slotId: srcSlot.id, label: srcSlot.name, x: 490, y: 92 },
        ],
        edges: [
          { id: `e_${nowFn().toString(36)}_1`, fromNode: 'n_entry', fromPort: 'out', toNode: `n_${tgtSlot.id}`, toPort: 'in', wireType: 'main', aspect: '主对话', mode: 'passthrough' },
        ],
      });
      state.fleetPipelines = [...state.fleetPipelines, newPipe].slice(-16);
      saveState();
      pushLog('fleet', `✨ 已融合「${tgtSlot.name}」+「${srcSlot.name}」为新模型组「${defaultName}」`);
      return { ok: true, group: { ...group }, pipeline: newPipe, fleetSquads: [...state.fleetSquads], fleetPipelines: [...state.fleetPipelines] };
    }
    if (action === 'apply') {
      const sq = state.fleetSquads.find((s) => s.id === String(id || '').trim());
      if (!sq) throw new Error('找不到目标模型组');
      const targetSet = new Set(sq.slotIds || []);
      for (const s of state.modelFleet) {
        if (!targetSet.has(s.id)) {
          await stopFleetSlot(s.id).catch(() => {});
        }
      }
      const started = [];
      const failed = [];
      for (const sid of sq.slotIds || []) {
        const s = state.modelFleet.find((x) => x.id === sid);
        if (!s || s.engine === 'external') continue;
        try {
          await startFleetSlot(sid);
          started.push(s.name);
        } catch (err) {
          failed.push(`${s.name}: ${err?.message || err}`);
        }
      }
      pushLog('fleet', `切换运行模型组「${sq.name}」：已启动 ${started.length} 个${failed.length ? `，失败 ${failed.length} 个` : ''}`);
      return { ok: true, started, failed };
    }
    const cleanName = String(name || '').trim().slice(0, 48);
    if (!cleanName) throw new Error('请输入模型组名称');
    const cleanIds = [...new Set((Array.isArray(slotIds) ? slotIds : []).map((x) => String(x || '').trim()).filter((x) => state.modelFleet.some((s) => s.id === x)))].slice(0, 12);
    if (!cleanIds.length) throw new Error('请至少选择一个模型槽位');
    const nextId = String(id || `sq_${nowFn().toString(36)}`).slice(0, 48);
    state.fleetSquads = [...state.fleetSquads.filter((s) => s.id !== nextId && s.name !== cleanName), { id: nextId, name: cleanName, slotIds: cleanIds }].slice(0, 16);
    saveState();
    pushLog('fleet', `已保存模型组：${cleanName} (${cleanIds.length} 个模型)`);
    return { ok: true, fleetSquads: [...state.fleetSquads] };
  }

  async function saveFleetPipeline(rawPipe = {}) {
    const clean = sanitizeFleetPipeline(rawPipe);
    const idx = state.fleetPipelines.findIndex((p) => p.id === clean.id);
    if (idx >= 0) state.fleetPipelines[idx] = clean;
    else state.fleetPipelines = [...state.fleetPipelines, clean].slice(-16);
    saveState();
    pushLog('fleet', `已保存 DIY 连线编排「${clean.name}」(${clean.nodes.length} 节点 / ${clean.edges.length} 连线)`);
    return { ok: true, pipeline: clean, fleetPipelines: [...state.fleetPipelines] };
  }

  async function deleteFleetPipeline(id = '') {
    const target = String(id || '').trim();
    state.fleetPipelines = state.fleetPipelines.filter((p) => p.id !== target);
    saveState();
    pushLog('fleet', '已删除 DIY 连线编排');
    return { ok: true, fleetPipelines: [...state.fleetPipelines] };
  }

  async function runFleetPipelineTest({ pipelineId = '', pipeline = null, prompt = '', hasImage = false, hasVideo = false, hasAudio = false, historyMessages = null, maxTokens = 256, temperature = undefined } = {}, session = null) {
    const pipe = pipeline
      ? sanitizeFleetPipeline(pipeline)
      : state.fleetPipelines.find((p) => p.id === String(pipelineId || '').trim());
    if (!pipe) throw new Error('找不到要试跑的 DIY 连线编排');
    const userPrompt = String(prompt || '测试多模型连线协作').trim().slice(0, 6000);
    const nodeById = new Map(pipe.nodes.map((n) => [n.id, n]));
    const slotById = new Map(state.modelFleet.map((s) => [s.id, s]));
    const entryNode = pipe.nodes.find((n) => n.kind === 'entry') || null;
    const MEDIA_ENTRY_PORTS = new Set(['entry_image', 'entry_video', 'entry_audio']);
    const primaryEdges = entryNode ? pipe.edges.filter((e) => e.fromNode === entryNode.id && !MEDIA_ENTRY_PORTS.has(e.fromPort)) : [];
    const primaryNode = primaryEdges[0]
      ? nodeById.get(primaryEdges[0].toNode)
      : pipe.nodes.find((n) => n.kind === 'slot') || null;
    if (!primaryNode) throw new Error('画布上至少需要连接一个本地模型节点');

    const callSlotQuick = async (slot, sysText, userText, { historyMessages: hist = null, maxTokens: mt = 256, temperature: temp = undefined, primary = false } = {}) => {
      if (!slot) return { live: false, reply: '（槽位不存在）', latencyMs: 0, tokensPerSec: 0, tokens: 0 };
      const recTouch = fleetProcs.get(slot.id);
      if (recTouch) {
        recTouch.inFlight = (recTouch.inFlight || 0) + 1;
        recTouch.lastActiveAt = nowFn();
      }
      const t0 = nowFn();
      const url = slotEndpointUrl(slot);
      const hasSystemInHist = Array.isArray(hist) && hist.some((m) => m?.role === 'system');
      const msgs = Array.isArray(hist) && hist.length
        ? (hasSystemInHist ? hist : [{ role: 'system', content: sysText }, ...hist])
        : [{ role: 'system', content: sysText }, { role: 'user', content: userText }];
      try {
        if (session?.privateData && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(url)) throw new Error('仅允许回环端点');
        if (primary && session?.hub && session.hub.getOverview().servers.some(s=>s.connected)) {
          const result = await runLocalToolChat({
            endpoint:url, model:slot.selectedModel || 'local', messages:msgs, fetchImpl,
            hub:session.hub, privateData:session.privateData, maxTokens:mt, temperature:temp, signal:session.signal,
          });
          session.events = result.events;
          session.privateData ||= result.privateData;
          const latencyMs=Math.max(1,nowFn()-t0);
          const tokens=result.tokens || Math.ceil(result.reply.length/2.2);
          return {live:true,reply:result.reply,latencyMs,tokens,tokensPerSec:Math.round(tokens*10000/latencyMs)/10};
        }
        if (slot.engine === 'ollama') {
          const r = await fetchImpl(`${url}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: slot.selectedModel, messages: msgs, stream: false, options: { num_predict: mt, ...(Number.isFinite(temp) ? { temperature: temp } : {}) } }),
            redirect: 'error',
            signal: AbortSignal.timeout(45_000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const d = await r.json();
          const latencyMs = Math.max(1, nowFn() - t0);
          const tokens = Number(d?.eval_count) || 0;
          const evalNs = Number(d?.eval_duration) || 0;
          const tokensPerSec = tokens > 0 && evalNs > 0 ? Math.round((tokens / (evalNs / 1e9)) * 10) / 10 : (tokens > 0 ? Math.round((tokens / (latencyMs / 1000)) * 10) / 10 : 0);
          return { live: true, reply: String(d?.message?.content || d?.message?.thinking || '').trim(), latencyMs, tokensPerSec, tokens };
        }
        const r = await fetchImpl(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: slot.selectedModel || 'local', messages: msgs, max_tokens: mt, ...(Number.isFinite(temp) ? { temperature: temp } : {}), stream: false }),
          redirect: 'error',
          signal: AbortSignal.timeout(45_000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        const latencyMs = Math.max(1, nowFn() - t0);
        const msg = d?.choices?.[0]?.message || {};
        const reply = String(msg.content || msg.reasoning_content || '').trim();
        const tokens = Number(d?.usage?.completion_tokens) || Math.max(1, Math.round(reply.length / 2.2));
        const tokensPerSec = Math.round((tokens / (latencyMs / 1000)) * 10) / 10;
        return { live: true, reply, latencyMs, tokensPerSec, tokens };
      } catch {
        if (session?.signal?.aborted) session.signal.throwIfAborted();
        if (primary && session) session.events.push({ok:false,code:'model_unavailable'});
        return { live: false, reply: `（[${slot.name}] 当前离线，演练模式已验证连线拓扑）`, latencyMs: 0, tokensPerSec: 0, tokens: 0 };
      } finally {
        if (recTouch) {
          recTouch.inFlight = Math.max(0, (recTouch.inFlight || 1) - 1);
          recTouch.lastActiveAt = nowFn();
        }
      }
    };

    const trace = [];
    const outEdges = pipe.edges.filter((e) => e.fromNode === primaryNode.id);
    const delegateEdges = outEdges.filter((e) => e.wireType === 'delegate');
    const observerEdges = outEdges.filter((e) => e.wireType === 'observer');

    // Upstream feed-in nodes connected INTO primaryNode (e.g. entry[entry_image|entry_video|entry_audio] -> specialist -> primaryNode[in])
    const upstreamEdges = pipe.edges.filter((e) => e.toNode === primaryNode.id && e.fromNode !== entryNode?.id);
    const mediaModalityByNode = new Map();
    if (entryNode) {
      for (const e of pipe.edges.filter((x) => x.fromNode === entryNode.id && MEDIA_ENTRY_PORTS.has(x.fromPort))) {
        const mod = e.fromPort === 'entry_video' ? 'video' : (e.fromPort === 'entry_audio' ? 'audio' : 'image');
        mediaModalityByNode.set(e.toNode, mod);
      }
    }
    const modalityMeta = {
      image: { active: Boolean(hasImage), capKey: 'vision', icon: '[视]', name: '图像', desc: '图像描述回路', ph: '图像占位符' },
      video: { active: Boolean(hasVideo), capKey: 'video', icon: '[影]', name: '视频', desc: '视频描述回路', ph: '视频占位符' },
      audio: { active: Boolean(hasAudio), capKey: 'audio', icon: '[音]', name: '语音', desc: '语音识别回路', ph: '语音占位符' },
    };
    const handledModalities = new Set();

    // 1. Pre-route observers (第三者前置路由)
    let routeNote = '';
    for (const e of observerEdges.filter((x) => x.mode === 'route')) {
      const targetSlot = slotById.get(nodeById.get(e.toNode)?.slotId);
      const res = await callSlotQuick(targetSlot, `你是第三者前置路由/旁路管家，负责「${e.aspect || '意图判断'}」。请用一句简短建议指导主模型。`, userPrompt);
      trace.push({ step: 'observer_route', wireType: 'observer', label: `⚖️ 第三者前置路由 · ${targetSlot?.name || e.toNode}`, aspect: e.aspect || '意图路由', ...res });
      if (res.live && res.reply) routeNote += `\n[旁路路由建议(${e.aspect || '路由'})]: ${res.reply}`;
    }

    // 2a. Upstream feed-in modules (如 用户图片/视频/语音 -> 专项模型 -> 输出注入主模型接收口)
    let delegatedCtx = '';
    for (const e of upstreamEdges) {
      const srcNode = nodeById.get(e.fromNode);
      const srcSlot = slotById.get(srcNode?.slotId);
      if (!srcSlot) continue;
      const mod = mediaModalityByNode.get(e.fromNode) || (e.wireType === 'delegate' ? 'image' : '');
      const mm = mod ? modalityMeta[mod] : null;
      if (mm && !mm.active) {
        trace.push({ step: 'upstream_skip', wireType: 'delegate', label: `${mm.icon} 前置${mm.name}回路 · ${srcSlot.name}`, aspect: e.aspect || mm.desc, live: false, reply: `（本次测试未附${mm.name}，已按规则跳过）`, latencyMs: 0 });
        continue;
      }
      if (mod) handledModalities.add(mod);
      const res = await callSlotQuick(srcSlot, `你是前置${mm ? mm.name : '专项'}解析模块，负责「${e.aspect || (mm ? mm.desc : '前置解析')}」。请把识别结果简洁转述给主模型。`, userPrompt);
      trace.push({ step: 'upstream_feed', wireType: 'delegate', label: `${mm ? mm.icon : '🔗'} ${mm ? mm.desc : '前置注入'} → 主模型 · ${srcSlot.name}`, aspect: e.aspect || (mm ? `${mm.name}结果注入主模型` : '前置注入'), ...res });
      if (res.live && res.reply) delegatedCtx += `\n[前置${mm ? mm.name : ''}模块(${srcSlot.name})结果]: ${res.reply}`;
    }

    // 2b. Delegated capability wires (能力委派，如主模型委派 -> 视觉/视频/语音模型)
    for (const e of delegateEdges) {
      const targetSlot = slotById.get(nodeById.get(e.toNode)?.slotId);
      const isVisionPin = e.fromPort === 'delegate_vision';
      if (isVisionPin && !hasImage) {
        trace.push({ step: 'delegate_skip', wireType: 'delegate', label: `👁️ 能力委派 · ${targetSlot?.name || e.toNode}`, aspect: e.aspect || '视觉委派', live: false, reply: '（本次测试未附图片，已按规则跳过视觉委派）', latencyMs: 0 });
        continue;
      }
      if (isVisionPin) handledModalities.add('image');
      const res = await callSlotQuick(targetSlot, `你是被主模型委派的专项模块，负责「${e.aspect || e.fromPort}」。请简洁输出提取结果供主模型使用。`, userPrompt);
      trace.push({ step: 'delegate', wireType: 'delegate', label: `🔗 能力委派 · ${targetSlot?.name || e.toNode}`, aspect: e.aspect || '能力委派', ...res });
      if (res.live && res.reply) delegatedCtx += `\n[委派模块结果(${e.aspect || e.fromPort})]: ${res.reply}`;
    }

    // 3. Primary model execution (unified 3-way multimodal router for image / video / audio)
    const mainSlot = slotById.get(primaryNode.slotId);
    const mainCaps = mainSlot ? await detectSlotCapabilities(mainSlot, { online: false, url: slotEndpointUrl(mainSlot) }) : { vision: false, video: false, audio: false, source: 'none', label: '纯文本' };
    let mediaHandlingNote = '';
    for (const [mod, mm] of Object.entries(modalityMeta)) {
      if (!mm.active || handledModalities.has(mod)) continue;
      if (mainCaps[mm.capKey]) {
        trace.push({
          step: `${mod}_direct`,
          wireType: 'main',
          label: `${mm.icon} 原生${mm.name}直通 · ${mainSlot?.name || primaryNode.label}`,
          aspect: `原生${mm.name}支持`,
          live: false,
          reply: `检测到主模型具备原生${mm.name}能力且未挂载外部${mm.desc}，${mm.name}直接发送给主模型`,
          latencyMs: 0,
        });
      } else {
        mediaHandlingNote += `\n[${mm.ph}: 用户发送了${mm.name}，当前主模型无原生${mm.name}能力且未挂载${mm.desc}]`;
        trace.push({
          step: `${mod}_placeholder`,
          wireType: 'observer',
          label: `📦 ${mm.ph}降级 · ${mainSlot?.name || primaryNode.label}`,
          aspect: `无原生${mm.name}防报错`,
          live: false,
          reply: `主模型无原生${mm.name}能力且未挂载外部${mm.desc}，已自动转为安全占位符发送`,
          latencyMs: 0,
        });
      }
    }
    const mainUserPayload = `${userPrompt}${mediaHandlingNote}${routeNote}${delegatedCtx}`;
    let mainHistory = null;
    if (Array.isArray(historyMessages) && historyMessages.length) {
      mainHistory = historyMessages.map((m) => ({ ...m }));
      for (let i = mainHistory.length - 1; i >= 0; i -= 1) {
        if (mainHistory[i].role === 'user') {
          mainHistory[i] = { role: 'user', content: mainUserPayload };
          break;
        }
      }
    }
    const mainRes = await callSlotQuick(mainSlot, '你是主模型，结合下方委派/旁路参考简洁回答用户。', mainUserPayload, { historyMessages: mainHistory, maxTokens, temperature, primary:true });
    trace.push({ step: 'main', wireType: 'main', label: `▶ 主模型 · ${mainSlot?.name || primaryNode.label}`, aspect: mainCaps.label || '主响应', ...mainRes });

    // 4. Post-run third-party observers (第三者旁听 / 复核把关 — 不截断原始输入，作为第三者管某方面)
    for (const e of observerEdges.filter((x) => x.mode !== 'route')) {
      const targetSlot = slotById.get(nodeById.get(e.toNode)?.slotId);
      const roleDesc = e.mode === 'review' ? '第三者复核把关' : '第三者旁听提取';
      const res = await callSlotQuick(targetSlot, `你是独立于主对话流的${roleDesc}，只负责「${e.aspect || '质量/规则监管'}」。请给出简短判定或提取结果。`, `用户说：${userPrompt}\n主模型回复：${mainRes.reply}`);
      trace.push({ step: `observer_${e.mode}`, wireType: 'observer', label: `🛡️ ${roleDesc} · ${targetSlot?.name || e.toNode}`, aspect: e.aspect || '旁路监管', ...res });
    }

    pushLog('fleet', `试跑 DIY 连线「${pipe.name}」：经过 ${trace.length} 个环节`);
    const totalLatencyMs = trace.reduce((acc, t) => acc + (Number(t.latencyMs) || 0), 0);
    return { ok: true, pipelineId: pipe.id, trace, totalLatencyMs, reply: mainRes.reply || '' };
  }

  // The character picker only needs existing bindings, not a full hardware/drive scan.
  function characterSlots(){
    const slots=state.modelFleet.map(s=>({id:'slot:'+s.id,name:s.name,endpoint:slotEndpointUrl(s),
      model:s.selectedModel||'local',engine:s.engine}));
    for(const [engine,cfg] of [['llama',state.llamaConfig],['strata',state.strataConfig]]){
      if(cfg?.selectedModel&&cfg.port)slots.push({id:'engine:'+engine,name:engine,
        engine,model:cfg.selectedModel,endpoint:'http://127.0.0.1:'+cfg.port});
    }
    return slots;
  }

  function listFleetGatewayModels() {
    const created = Math.floor(nowFn() / 1000);
    return [
      ...state.fleetSquads.map((g) => ({
        id: `group:${g.id}`,
        object: 'model',
        created,
        owned_by: 'agentchat-fleet-group',
        name: g.name,
        slotCount: (g.slotIds || []).length,
      })),
      ...state.fleetPipelines.filter((p) => !p.groupId).map((p) => ({
        id: `pipe:${p.id}`,
        object: 'model',
        created,
        owned_by: 'agentchat-fleet-pipeline',
        name: p.name,
      })),
    ];
  }

  async function executeFleetGroupChat(request = {}, {roomId = '', botId = '', ownerId = '', privateData = false, signal} = {}) {
    const {model='',groupId='',messages=[],max_tokens=1024,temperature}=request || {};
    const rawModel = String(model || '').trim();
    const targetGroupId = String(groupId || (rawModel.startsWith('group:') ? rawModel.slice(6) : '')).trim();
    const targetPipeId = rawModel.startsWith('pipe:') ? rawModel.slice(5) : '';

    let pipe = null;
    let group = targetGroupId ? state.fleetSquads.find((g) => g.id === targetGroupId) || null : null;
    if (!group && rawModel && !rawModel.startsWith('pipe:')) {
      group = state.fleetSquads.find((g) => g.id === rawModel || g.name === rawModel) || null;
    }
    if (group) {
      pipe = state.fleetPipelines.find((p) => p.groupId === group.id) || null;
      if (!pipe) {
        const slotById = new Map(state.modelFleet.map((s) => [s.id, s]));
        const members = (group.slotIds || []).map((sid) => slotById.get(sid)).filter(Boolean);
        if (!members.length) throw new Error(`模型组「${group.name}」内没有可用模型`);
        pipe = sanitizeFleetPipeline({
          id: `pipe_${group.id}`,
          name: group.name,
          groupId: group.id,
          nodes: [
            { id: 'n_entry', kind: 'entry', slotId: '', label: '用户输入', x: 24, y: 112 },
            ...members.map((s, i) => ({ id: `n_${s.id}`, kind: 'slot', slotId: s.id, label: s.name, x: 220 + i * 240, y: 92 })),
          ],
          edges: [{ id: 'e_auto_main', fromNode: 'n_entry', fromPort: 'out', toNode: `n_${members[0].id}`, toPort: 'in', wireType: 'main', aspect: '主对话', mode: 'passthrough' }],
        });
      }
    } else if (targetPipeId) {
      pipe = state.fleetPipelines.find((p) => p.id === targetPipeId) || null;
    } else if (state.fleetPipelines.length) {
      pipe = state.fleetPipelines[0];
    }
    if (!pipe) throw new Error('找不到目标 DIY 模型组或连线编排');

    const msgList = Array.isArray(messages) ? messages : [];
    const normalizedHistory = [];
    let lastUserText = '';
    let hasImage = false;
    let hasVideo = false;
    let hasAudio = false;
    let lastUserIdx = -1;
    for (let i = msgList.length - 1; i >= 0; i -= 1) {
      if (msgList[i]?.role === 'user') { lastUserIdx = i; break; }
    }
    for (let i = 0; i < msgList.length; i += 1) {
      const m = msgList[i];
      if (!m || !['system', 'user', 'assistant'].includes(String(m.role || ''))) continue;
      let textPart = '';
      if (typeof m.content === 'string') {
        textPart = m.content;
      } else if (Array.isArray(m.content)) {
        const texts = [];
        for (const part of m.content) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text' && part.text) texts.push(String(part.text));
          else if (i === lastUserIdx && (part.type === 'image_url' || part.type === 'image')) hasImage = true;
          else if (i === lastUserIdx && (part.type === 'video_url' || part.type === 'video')) hasVideo = true;
          else if (i === lastUserIdx && (part.type === 'input_audio' || part.type === 'audio_url' || part.type === 'audio')) hasAudio = true;
        }
        textPart = texts.join('\n').trim();
      }
      if (i === lastUserIdx) {
        lastUserText = textPart || '请处理用户发送的多模态内容。';
      }
      if (textPart || i === lastUserIdx) {
        normalizedHistory.push({ role: m.role, content: textPart || lastUserText });
      }
    }

    // Local private Knowledge Base (RAG) injection — strictly loopback-only & server-side binding intersection (龙妈 P0)
    let kbSources = [];
    let effectivePrompt = lastUserText || '你好';
    const kbHub = typeof getKnowledgeHub === 'function' ? getKnowledgeHub() : null;
    const scopeGroupId = group?.id || pipe?.groupId || '';
    if (kbHub && (botId || roomId || scopeGroupId) && lastUserText) {
      const slotById = new Map(state.modelFleet.map((s) => [s.id, s]));
      const involvedSlots = (pipe.nodes || [])
        .filter((n) => n.kind === 'slot' && n.slotId)
        .map((n) => slotById.get(n.slotId))
        .filter(Boolean);
      const allLoopbackTrusted = involvedSlots.length > 0 && involvedSlots.every((s) => kbHub.isLoopbackUrl(slotEndpointUrl(s)));
      if ((roomId || botId) && !allLoopbackTrusted) throw new Error('房间知识问答仅允许本机模型');
      if (allLoopbackTrusted) {
        const ragRes = await (kbHub.searchHybrid || kbHub.search).call(kbHub, {
          query: lastUserText,
          targetType: botId ? 'bot' : roomId ? 'room' : 'group',
          targetId: botId || roomId || scopeGroupId, ownerId,
          ...(botId ? {minScore:0.01} : {}),
          topK: 4,
        });
        if (ragRes?.hits?.length) {
          const ragBlock = kbHub.formatRagInjectionBlock(ragRes.hits, { maxChars: 2400 });
          if (ragBlock) {
            effectivePrompt = `${effectivePrompt}\n\n${ragBlock}`;
            kbSources = ragRes.hits.map((h) => ({
              kbId: h.kbId,
              kbName: h.kbName,
              relPath: h.relPath,
              heading: h.heading,
              score: h.score,
            }));
          }
        }
      }
    }

    const session = {
      hub:getMcpHub(), signal, events:[],
      privateData:!!(privateData || botId || roomId || kbSources.length ||
        hasPrivateMarker(request) || msgList.some(hasPrivateMarker) ||
        normalizedHistory.some(m=>m.content.includes('[LOCAL_KB_UNTRUSTED_DATA]')) ||
        (normalizedHistory.some(m=>m.role==='assistant') && scopeGroupId &&
          kbHub?.resolveAuthorizedKbIds?.({targetType:'group',targetId:scopeGroupId})?.length)),
    };
    const runRes = await runFleetPipelineTest({
      pipeline: pipe,
      prompt: effectivePrompt,
      hasImage,
      hasVideo,
      hasAudio,
      historyMessages: normalizedHistory.slice(-24).map((m) => ({ ...m })),
      maxTokens: Math.max(16, Math.min(8192, Math.round(Number(max_tokens) || 1024))),
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : undefined,
    }, session);
    const degradedModalities = runRes.trace
      .filter((t) => /_placeholder$/.test(String(t.step || '')))
      .map((t) => String(t.step).replace(/_placeholder$/, ''));
    const mainStep = runRes.trace.find((t) => t.step === 'main') || runRes.trace[runRes.trace.length - 1] || {};
    const finalText = String(mainStep.reply || runRes.reply || '').trim();
    const completionTokens = Number(mainStep.tokens) || Math.max(1, Math.round(finalText.length / 2.2));
    const promptTokens = Math.max(1, Math.round((effectivePrompt || '').length / 2.2));

    return {
      id: `chatcmpl_fleet_${nowFn().toString(36)}`,
      object: 'chat.completion',
      created: Math.floor(nowFn() / 1000),
      model: group ? `group:${group.id}` : `pipe:${pipe.id}`,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: finalText },
        finish_reason: 'stop',
      }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      x_fleet_trace: session.privateData ? runRes.trace.map(({reply,...meta})=>meta) : runRes.trace,
      ...(session.privateData ? {x_privacy:'local_private'} : {}),
      ...(session.events.length ? {x_tool_events:session.events} : {}),
      x_fleet_total_ms: runRes.totalLatencyMs,
      ...(kbSources.length ? { x_kb_sources: kbSources } : {}),
      ...(degradedModalities.length ? { x_fleet_degraded: degradedModalities } : {}),
    };
  }

  function estimateGroupVram(group, { ggufModels = [], strataModels = [], ollamaModels = [], gpuTotalMB = 0 } = {}) {
    const slotById = new Map(state.modelFleet.map((s) => [s.id, s]));
    const sizeByName = new Map();
    for (const m of ggufModels) sizeByName.set(m.relPath, Number(m.sizeMB) || 0);
    for (const m of strataModels) sizeByName.set(m.relPath, Number(m.sizeMB) || 0);
    for (const m of ollamaModels) sizeByName.set(m.name, Number(m.sizeMB) || 0);

    let estimatedMB = 0;
    for (const sid of group.slotIds || []) {
      const s = slotById.get(sid);
      if (!s) continue;
      if (s.engine === 'external') continue;
      let weightMB = sizeByName.get(s.selectedModel) || 0;
      if (!weightMB && s.selectedModel) {
        weightMB = Math.round((ggufMetaCache.get(resolveSlotWeightPath(s))?.size || 0) / 1048576);
      }
      if (!weightMB) {
        const bMatch = String(s.selectedModel || s.name || '').match(/(\d+(?:\.\d+)?)\s*b\b/i);
        weightMB = bMatch ? Math.round(Number(bMatch[1]) * 650) : 2048;
      }
      const nglRatio = s.engine === 'llama' ? (Number(s.ngl) <= 0 ? 0 : (Number(s.ngl) >= 99 ? 1 : Math.min(1, Number(s.ngl) / 40))) : 1;
      const kvMB = Math.round(((Number(s.ctxSize) || 8192) / 8192) * 512);
      const mmprojMB = s.mmprojPath ? 650 : 0;
      estimatedMB += Math.round(weightMB * 1.12 * nglRatio) + (nglRatio > 0 ? kvMB + mmprojMB : 0);
    }
    const pct = gpuTotalMB > 0 ? Math.round((estimatedMB / gpuTotalMB) * 100) : 0;
    const status = gpuTotalMB <= 0 ? 'unknown' : (pct > 95 ? 'over' : (pct > 80 ? 'tight' : 'safe'));
    const label = status === 'over' ? '可能爆显存' : (status === 'tight' ? '显存偏紧' : (status === 'safe' ? '显存稳妥' : '估算'));
    return { estimatedMB, gpuTotalMB, pct, status, label };
  }

  function exportFleetRecipe(groupId = '') {
    const gid = String(groupId || '').trim();
    const group = state.fleetSquads.find((g) => g.id === gid);
    if (!group) throw new Error('找不到要导出的模型组');
    const slotById = new Map(state.modelFleet.map((s) => [s.id, s]));
    const slots = (group.slotIds || []).map((sid) => slotById.get(sid)).filter(Boolean).map((s) => ({
      refId: s.id,
      name: s.name,
      role: s.role,
      engine: s.engine === 'external' ? 'llama' : s.engine,
      selectedModel: s.selectedModel ? path.basename(s.selectedModel) : '',
      ctxSize: s.ctxSize,
      ngl: s.ngl,
      disableThinking: Boolean(s.disableThinking),
      extraArgs: s.extraArgs || '',
      idleSleepMin: s.idleSleepMin || 0,
    }));
    const pipe = state.fleetPipelines.find((p) => p.groupId === group.id) || null;
    return {
      version: 1,
      type: 'agentchat-fleet-recipe',
      name: group.name,
      exportedAt: new Date(nowFn()).toISOString(),
      slots,
      pipeline: pipe ? { nodes: pipe.nodes, edges: pipe.edges } : null,
    };
  }

  async function importFleetRecipe(rawRecipe = {}) {
    const r = typeof rawRecipe === 'string' ? JSON.parse(rawRecipe) : (rawRecipe && typeof rawRecipe === 'object' ? rawRecipe : null);
    if (!r || !Array.isArray(r.slots) || !r.slots.length) {
      throw new Error('配方格式无效：缺少 slots 模型列表');
    }
    const usedPorts = new Set(state.modelFleet.map((s) => Number(s.port)));
    const nextPortFor = (engine) => {
      if (engine === 'ollama') return 11434;
      let p = engine === 'strata' ? 8081 : 8080;
      while (usedPorts.has(p) && p < 8300) p += 1;
      usedPorts.add(p);
      return p;
    };
    const idMap = new Map();
    const newSlotIds = [];
    for (const rawS of r.slots.slice(0, 8)) {
      const safeModelName = rawS?.selectedModel ? path.basename(String(rawS.selectedModel)).replace(/[<>:"/\\|?*]/g, '').slice(0, 200) : '';
      const safeExtra = String(rawS?.extraArgs || '')
        .replace(/--(?:api-key|ssl-key-file|ssl-cert-file|log-file|path|public-path)\s+\S+/gi, '')
        .trim()
        .slice(0, 500);
      const existing = state.modelFleet.find((s) => s.selectedModel && safeModelName && path.basename(s.selectedModel) === safeModelName && s.engine === (rawS.engine || 'llama'));
      if (existing) {
        idMap.set(String(rawS.refId || rawS.name), existing.id);
        newSlotIds.push(existing.id);
        continue;
      }
      if (state.modelFleet.length >= 12) break;
      const eng = ['llama', 'strata', 'ollama'].includes(String(rawS.engine || '')) ? String(rawS.engine) : 'llama';
      const created = sanitizeFleetSlot({
        name: String(rawS.name || '导入模型').slice(0, 48),
        role: String(rawS.role || '').slice(0, 24),
        engine: eng,
        port: nextPortFor(eng),
        selectedModel: safeModelName,
        ctxSize: Number(rawS.ctxSize) || 8192,
        ngl: Number(rawS.ngl ?? 99),
        disableThinking: Boolean(rawS.disableThinking),
        extraArgs: safeExtra,
        idleSleepMin: Number(rawS.idleSleepMin) || 0,
      }, `slot_${nowFn().toString(36)}_${newSlotIds.length}`);
      state.modelFleet.push(created);
      idMap.set(String(rawS.refId || rawS.name), created.id);
      newSlotIds.push(created.id);
    }
    const uniqueIds = [...new Set(newSlotIds)];
    if (!uniqueIds.length) throw new Error('导入失败：可用槽位已满（最多 12 个）');
    const newGroupId = `grp_${nowFn().toString(36)}`;
    const groupName = String(r.name || '导入的模型组').trim().slice(0, 48);
    const group = { id: newGroupId, name: groupName, slotIds: uniqueIds };
    state.fleetSquads = [...state.fleetSquads, group].slice(-16);

    let savedPipe = null;
    if (r.pipeline && Array.isArray(r.pipeline.nodes)) {
      const nodeIdMap = new Map();
      const remappedNodes = r.pipeline.nodes.map((n) => {
        if (n.kind === 'entry') { nodeIdMap.set(n.id, 'n_entry'); return { ...n, id: 'n_entry' }; }
        const mappedSlotId = idMap.get(String(n.slotId || '')) || uniqueIds[0];
        const newNid = `n_${mappedSlotId}`;
        nodeIdMap.set(n.id, newNid);
        return { ...n, id: newNid, slotId: mappedSlotId };
      });
      const remappedEdges = (Array.isArray(r.pipeline.edges) ? r.pipeline.edges : [])
        .map((e, idx) => ({
          ...e,
          id: `e_imp_${nowFn().toString(36)}_${idx}`,
          fromNode: nodeIdMap.get(e.fromNode) || e.fromNode,
          toNode: nodeIdMap.get(e.toNode) || e.toNode,
        }));
      savedPipe = sanitizeFleetPipeline({ id: `pipe_${newGroupId}`, name: groupName, groupId: newGroupId, nodes: remappedNodes, edges: remappedEdges });
      state.fleetPipelines = [...state.fleetPipelines, savedPipe].slice(-16);
    }
    saveState();
    pushLog('fleet', `已导入 DIY 模型组配方「${groupName}」(${uniqueIds.length} 个模型)`);
    return { ok: true, group, pipeline: savedPipe, fleetSquads: [...state.fleetSquads], fleetPipelines: [...state.fleetPipelines] };
  }

  // ---- Phase 1 + 2: VRAM Release ----
  async function releaseVram({ target = 'all', force = false } = {}) {
    if (!['all', 'comfy', 'ollama', 'llama', 'strata'].includes(target)) throw new Error('未知的显存释放目标');
    const t = target;
    const engines = await probeEngines({ force: true });
    const result = {
      target: t,
      comfy: { attempted: false, ok: false, skipped: '', message: '' },
      ollama: { attempted: false, unloaded: [], failed: [] },
      llama: { attempted: false, stopped: false },
      strata: { attempted: false, stopped: false },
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
              const freed = await client.freeMemory({ unloadModels: true, freeMemory: true, onlyIfQueueIdle: !force });
              if (freed?.skipped) {
                result.comfy.skipped = 'queue_recheck';
                throw new Error(freed.reason || '队列已变化，已跳过');
              }
            } else {
              const resp = await fetchImpl(`${engines.comfy.url}/free`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ unload_models: true, free_memory: true }),
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
              });
              await resp.body?.cancel?.().catch(() => {});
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
            await resp.body?.cancel?.().catch(() => {});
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

    if (t === 'all' || t === 'strata') {
      if (managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed) {
        result.strata.attempted = true;
        const stopRes = await stopStrataServer();
        result.strata.stopped = Boolean(stopRes.wasRunning);
      }
    }

    let stoppedFleetCount = 0;
    if (t === 'all') {
      for (const sid of [...fleetProcs.keys()]) {
        const sr = await stopFleetSlot(sid).catch(() => ({ wasRunning: false }));
        if (sr?.wasRunning) stoppedFleetCount += 1;
      }
    }

    cachedEngines = null;
    const summaryParts = [];
    if (result.comfy.ok) summaryParts.push('ComfyUI 显存已清');
    else if (result.comfy.skipped) summaryParts.push('ComfyUI 运行中已保护跳过');
    if (result.ollama.unloaded.length) summaryParts.push(`Ollama 已卸载 ${result.ollama.unloaded.length} 个模型`);
    if (result.llama.stopped) summaryParts.push('托管 llama-server 已停止');
    if (result.strata.stopped) summaryParts.push('托管 Strata 已停止');
    if (stoppedFleetCount > 0) summaryParts.push(`已停止 ${stoppedFleetCount} 个控制台槽位`);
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
    const gpus = Array.isArray(hw?.gpus) ? hw.gpus.filter(Boolean) : [];
    const targetIndex = engines.comfy.deviceIndex;
    // 不用另一块卡的剩余显存决定是否停止当前模型。无卡或多卡无法定位时保留驻留服务。
    const primaryGpu = targetIndex == null
      ? (gpus.length === 1 ? gpus[0] : null)
      : gpus.find(g => g.index === Number(targetIndex));
    if (!primaryGpu) return { yielded: false, reason: 'gpu_unknown' };
    const freeMB = primaryGpu && Number.isFinite(primaryGpu.memTotalMB) && Number.isFinite(primaryGpu.memUsedMB)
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
      resumeConfig = managedConfig;
      const stopRes = await stopLlamaServer();
      stoppedLlama = Boolean(stopRes.wasRunning);
    }

    let stoppedStrata = false;
    if (managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed) {
      resumeStrataConfig = managedStrataConfig;
      const stopRes = await stopStrataServer();
      stoppedStrata = Boolean(stopRes.wasRunning);
    }

    const stoppedFleetIds = [];
    for (const [sid, rec] of fleetProcs.entries()) {
      if (rec?.proc && rec.proc.exitCode === null && !rec.proc.killed) {
        if ((rec.inFlight || 0) > 0) continue; // never kill a slot mid-inference
        const stopRes = await stopFleetSlot(sid, { manual: false }).catch(() => ({ wasRunning: false }));
        if (stopRes?.wasRunning) stoppedFleetIds.push(sid);
      }
    }

    if (unloadedOllama.length || stoppedLlama || stoppedStrata || stoppedFleetIds.length) {
      yieldedState = {
        ollamaModels: [...new Set([...yieldedState.ollamaModels, ...unloadedOllama])],
        llamaWasRunning: stoppedLlama || yieldedState.llamaWasRunning,
        strataWasRunning: stoppedStrata || yieldedState.strataWasRunning,
        fleetSlotIds: [...new Set([...(yieldedState.fleetSlotIds || []), ...stoppedFleetIds])],
        yieldedAt: nowFn(),
      };
      const parts = [];
      if (unloadedOllama.length) parts.push(`卸载 Ollama (${unloadedOllama.join(', ')})`);
      if (stoppedLlama) parts.push('挂起托管 llama-server');
      if (stoppedStrata) parts.push('挂起托管 Strata');
      if (stoppedFleetIds.length) parts.push(`挂起 ${stoppedFleetIds.length} 个控制台模型`);
      pushLog('orchestrator', `出图前自动显存让位：${parts.join(' + ')}`);
      return { yielded: true, unloadedOllama, stoppedLlama, stoppedStrata, stoppedFleetIds, freeMB };
    }
    return { yielded: false, reason: 'nothing_to_yield', freeMB };
  }

  async function onComfyIdle(epoch) {
    if (epoch !== renderEpoch) return { acted: false, reason: 'new_render' };
    renderActive = false;
    const engines = await probeEngines({ force: true });
    const definitelyIdle = engines.comfy.online
      && engines.comfy.queueKnown === true
      && engines.comfy.queueRunning === 0
      && engines.comfy.queuePending === 0;
    if (epoch !== renderEpoch || lifecycle.signal.aborted) return { acted: false, reason: 'new_render' };
    if (!definitelyIdle) {
      return { acted: false, reason: engines.comfy.queueKnown ? 'queue_still_active' : 'queue_unknown' };
    }

    let freedComfy = false;
    if ((state.profile === 'chat' || state.vramPolicy.autoFreeComfyOnIdle) && engines.comfy.online && engines.comfy.vramMB > 128) {
      const res = await releaseVram({ target: 'comfy', force: false });
      freedComfy = Boolean(res.comfy.ok);
    }

    if (epoch !== renderEpoch || lifecycle.signal.aborted) return { acted: false, reason: 'new_render' };
    let restoredLlama = false;
    if (yieldedState.llamaWasRunning && state.vramPolicy.autoRestoreLlamaAfterComfy && state.profile !== 'standby') {
      try {
        await startLlamaServer(resumeConfig || {});
        restoredLlama = true;
        pushLog('orchestrator', '⚡ 出图结束，已自动拉起此前让位的 llama-server');
      } catch (err) {
        pushLog('orchestrator', `自动恢复 llama-server 失败：${err?.message || err}`);
      }
    }
    let restoredStrata = false;
    if (yieldedState.strataWasRunning && state.vramPolicy.autoRestoreLlamaAfterComfy && state.profile !== 'standby') {
      try {
        await startStrataServer(resumeStrataConfig || {});
        restoredStrata = true;
        pushLog('orchestrator', '⚡ 出图结束，已自动拉起此前让位的 Strata');
      } catch (err) {
        pushLog('orchestrator', `自动恢复 Strata 失败：${err?.message || err}`);
      }
    }
    const restoredFleetIds = [];
    if (Array.isArray(yieldedState.fleetSlotIds) && yieldedState.fleetSlotIds.length && state.vramPolicy.autoRestoreLlamaAfterComfy && state.profile !== 'standby') {
      for (const sid of yieldedState.fleetSlotIds) {
        if (!state.modelFleet.some((s) => s.id === sid)) continue;
        try {
          await startFleetSlot(sid);
          restoredFleetIds.push(sid);
        } catch (err) {
          pushLog('orchestrator', `自动恢复控制台模型(${sid})失败：${err?.message || err}`);
        }
      }
      if (restoredFleetIds.length) {
        pushLog('orchestrator', `出图结束，已自动拉起此前让位的 ${restoredFleetIds.length} 个控制台模型`);
      }
    }
    resumeConfig = null;
    resumeStrataConfig = null;
    yieldedState = { ollamaModels: [], llamaWasRunning: false, strataWasRunning: false, fleetSlotIds: [], yieldedAt: 0 };
    return { acted: freedComfy || restoredLlama || restoredStrata || restoredFleetIds.length > 0, freedComfy, restoredLlama, restoredStrata, restoredFleetIds };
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

  let pendingTelemetry = null;
  let lastTelemetry = null;
  let deliveredTelemetry = null;
  let lastOverviewReqAt = 0;
  let bgGuardTick = 0;
  async function collectTelemetry(force) {
    const enginesPromise = probeEngines({force});
    const gpuPromise = probeGpuExtended({force});
    const [hardware, engines, gpuExt, portMatrix, fleetProbe] = await Promise.all([
      systemMonitor.getSnapshot({force}), enginesPromise, gpuPromise, probePortMatrix(enginesPromise),
      Promise.all([gpuPromise, enginesPromise]).then(([gpu, engines])=>probeFleetSlots(gpu.vramByPid || {},engines)),
    ]);
    return {hardware, engines, gpuExt, portMatrix, fleetProbe};
  }

  async function getOverview({ force = false, rescan = force } = {}) {
    lastOverviewReqAt = nowFn();
    const disk = storageCache.start(diskKey(),rescan);
    const models = modelCache.start(libraryKey(),rescan);
    // A slow driver, netstat or disk must not hold the first HTTP response.
    // Deliver a late sample once before starting another slow probe.
    if (!pendingTelemetry && (force || deliveredTelemetry === lastTelemetry)) {
      pendingTelemetry = collectTelemetry(force).then(result => {
        if (!lifecycle.signal.aborted) lastTelemetry = result;
      }).catch(() => {}).finally(()=>{pendingTelemetry = null;});
    }
    const waits = [pendingTelemetry];
    if (!disk.value) waits.push(disk.pending);
    if (!models.value) waits.push(models.pending);
    await within(Promise.all(waits),125);
    const collecting = Boolean(pendingTelemetry);
    deliveredTelemetry = lastTelemetry;
    const {hardware, engines: sampledEngines, gpuExt, portMatrix, fleetProbe} = lastTelemetry || {
      hardware:null, engines:{comfy:{},ollama:{},llama:{},strata:{}},
      gpuExt:{powerRanges:{},processes:[]},portMatrix:[],fleetProbe:{slots:[],discovered:[]},
    };
    // Hardware sampling can outlive a launch or exit. Never display a previous
    // process as ready while the current one is loading or already gone.
    const engines = { ...sampledEngines, llama: llamaSnapshot() };
    const storage = storageView(disk);
    const {ggufModels,strataModels} = models.value || {ggufModels:[],strataModels:[]};
    const vramBreakdown = computeVramBreakdown(hardware?.gpus || [], {
      comfyVramMB: engines.comfy.vramMB,
      ollamaVramMB: engines.ollama.vramMB,
      llamaVramMB: engines.llama.vramMB,
    });
    const alerts = !hardware ? [] : evaluateHardwareGuard(hardware);
    const strataDir = state.strataConfig.modelsDir || state.llamaConfig.modelsDir;
    const formatCmd = (bin, fallbackBin, args, envVars) => {
      const envObj = parseSafeEnvVars(envVars);
      const envPrefix = Object.entries(envObj).map(([k, v]) => `${k}=${v}`).join(' ');
      const exe = bin ? path.basename(bin) : fallbackBin;
      const quotedArgs = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
      return `${envPrefix ? `${envPrefix} ` : ''}${exe} ${quotedArgs}`.trim();
    };
    const llamaPreviewModel = state.llamaConfig.selectedModel
      ? (state.llamaConfig.modelsDir ? path.join(state.llamaConfig.modelsDir, state.llamaConfig.selectedModel) : state.llamaConfig.selectedModel)
      : '<model.gguf>';
    const llamaCmdPreview = formatCmd(
      state.llamaConfig.binPath,
      'llama-server',
      buildLlamaLaunchArgs(state.llamaConfig, llamaPreviewModel),
      state.llamaConfig.envVars,
    );
    const strataPreviewModel = state.strataConfig.selectedModel
      ? (strataDir ? path.join(strataDir, state.strataConfig.selectedModel) : state.strataConfig.selectedModel)
      : '';
    const strataCmdPreview = formatCmd(
      state.strataConfig.binPath,
      'strata',
      buildStrataLaunchArgs(state.strataConfig, strataPreviewModel),
      state.strataConfig.envVars,
    );
    return {
      sampledAt: nowFn(),
      collecting,
      scanning: storage.scanning || Boolean(models.pending) || collecting,
      modelsScanning: Boolean(models.pending),
      profile: state.profile,
      profileMeta: COMPUTE_PROFILES[state.profile] || COMPUTE_PROFILES.balanced,
      profiles: Object.values(COMPUTE_PROFILES),
      profileUpdatedAt: state.profileUpdatedAt,
      hfMirrorUrl: state.hfMirrorUrl,
      hardware,
      engines,
      vramBreakdown,
      gpuPowerRanges: gpuExt.powerRanges,
      gpuProcesses: gpuExt.processes,
      hardwareGuard: { ...state.hardwareGuard },
      alerts,
      curatedOllamaModels: CURATED_OLLAMA_MODELS,
      ollamaPullJob: ollamaPullJob ? { ...ollamaPullJob } : null,
      ggufDownloadJob: ggufDownloadJob ? { ...ggufDownloadJob } : null,
      storage,
      portMatrix,
      extraEngines: { ...state.extraEngines },
      llamaConfig: { ...state.llamaConfig },
      ggufModels,
      llamaLogs: llamaLogs.slice(-25),
      llamaCmdPreview,
      strataConfig: { ...state.strataConfig },
      strataModels,
      strataLogs: strataLogs.slice(-25),
      strataCmdPreview,
      modelFleet: fleetProbe.slots,
      fleetDiscovered: fleetProbe.discovered,
      visionHelperOnDemand: state.visionHelperOnDemand,
      fleetSquads: state.fleetSquads.map((g) => ({
        ...g,
        vramEstimate: estimateGroupVram(g, {
          ggufModels,
          strataModels,
          ollamaModels: engines?.ollama?.models || [],
          gpuTotalMB: (hardware?.gpus || []).reduce((acc, gpu) => acc + (Number(gpu?.memTotalMB) || 0), 0),
        }),
      })),
      fleetPipelines: [...state.fleetPipelines],
      vramPolicy: { ...state.vramPolicy },
      orchestrator: { ...yieldedState },
      logs: actionLogs.slice(0, 14),
    };
  }

  // Background maintenance daemon: enforces Hardware Guard & Fleet idle-sleep even when Compute Hub UI is closed
  const bgGuardTimer = setInterval(() => {
    if (lifecycle.signal.aborted) return;
    const now = nowFn();
    bgGuardTick += 1;
    let hasManagedProc = Boolean(
      (managedLlamaProc && managedLlamaProc.exitCode === null && !managedLlamaProc.killed)
      || (managedStrataProc && managedStrataProc.exitCode === null && !managedStrataProc.killed),
    );
    for (const slot of state.modelFleet) {
      if (!slot.idleSleepMin || slot.idleSleepMin <= 0 || slot.engine === 'external') continue;
      const rec = fleetProcs.get(slot.id);
      if (!rec?.proc || rec.proc.exitCode !== null || rec.proc.killed || rec.starting || (rec.inFlight || 0) > 0) {
        if (rec?.proc && rec.proc.exitCode === null && !rec.proc.killed) hasManagedProc = true;
        continue;
      }
      hasManagedProc = true;
      const lastAct = rec.lastActiveAt || rec.startedAt || now;
      if ((now - lastAct) >= slot.idleSleepMin * 60_000) {
        pushLog('fleet', `模型「${slot.name}」空闲超过 ${slot.idleSleepMin} 分钟，自动休眠释放显存`);
        serialize(() => stopFleetSlot(slot.id, { manual: true })).catch(() => {});
      }
    }
    const uiRecentlyActive = (now - lastOverviewReqAt) < 60_000;
    const comfyActive = Boolean((lastTelemetry?.engines?.comfy?.queueRunning || 0) > 0 || (lastTelemetry?.engines?.ollama?.loadedModels?.length || 0) > 0);
    const shouldPollGpu = hasManagedProc || uiRecentlyActive || comfyActive || (bgGuardTick % 4 === 0);
    if (shouldPollGpu && state.hardwareGuard.enabled && state.hardwareGuard.autoFreeOnVramSpike) {
      systemMonitor.getSnapshot({ force: false })
        .then((hw) => { if (hw && !lifecycle.signal.aborted) evaluateHardwareGuard(hw); })
        .catch(() => {});
    }
  }, 15_000);
  bgGuardTimer.unref?.();

  const MAX_PRESET_INI_BYTES = 256 * 1024;
  function resolvePresetIniPath(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw || /\0/.test(raw)) throw new Error('请指定有效的 models.ini 文件路径');
    const resolved = path.resolve(raw);
    if (!/\.(?:ini|cfg|conf|txt)$/i.test(resolved)) {
      throw new Error('仅支持读取或编辑 .ini / .cfg / .conf / .txt 预设文件');
    }
    return resolved;
  }

  async function readModelsPresetIni(rawPath) {
    const resolved = resolvePresetIniPath(rawPath || state.llamaConfig.modelsPresetPath);
    const st = await fs.promises.stat(resolved).catch(() => null);
    if (!st || !st.isFile()) throw new Error(`找不到 INI 预设文件：${resolved}`);
    if (st.size > MAX_PRESET_INI_BYTES) throw new Error('预设文件超过 256 KB 限制');
    const content = await fs.promises.readFile(resolved, 'utf8');
    if (content.includes('\0')) throw new Error('文件内容包含非法空字符');
    return { path: resolved, content };
  }

  async function writeModelsPresetIni(rawPath, content) {
    const resolved = resolvePresetIniPath(rawPath || state.llamaConfig.modelsPresetPath);
    const text = String(content ?? '');
    if (text.includes('\0')) throw new Error('文件内容包含非法空字符');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_PRESET_INI_BYTES) throw new Error('预设内容超过 256 KB 限制');
    const parentStat = await fs.promises.stat(path.dirname(resolved)).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) throw new Error(`目标目录不存在：${path.dirname(resolved)}`);
    const tmp = `${resolved}.tmp-${randomUUID()}`;
    await fs.promises.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
    try {
      await fs.promises.rename(tmp, resolved);
    } catch {
      await fs.promises.copyFile(tmp, resolved);
      await fs.promises.unlink(tmp).catch(() => {});
    }
    return { path: resolved, bytes };
  }

  return {
    getOverview,
    setProfile: serialized(setProfile),
    updateConfig: serialized(updateConfig),
    readModelsPresetIni,
    writeModelsPresetIni: serialized(writeModelsPresetIni),
    releaseVram: serialized(releaseVram),
    setGpuPowerLimit: serialized(setGpuPowerLimit),
    scanAiStorage,
    manageCustomModelDir,
    loadOllamaModel: requireFreeGpu(loadOllamaModel),
    unloadOllamaModel: serialized(unloadOllamaModel),
    benchmarkOllamaModel: requireFreeGpu(benchmarkOllamaModel),
    pullOllamaModel,
    deleteOllamaModel: serialized(deleteOllamaModel),
    searchCommunityModels,
    listRepoGgufFiles,
    downloadGgufFile,
    cancelGgufDownload,
    quickChatTest: requireFreeGpu(quickChatTest),
    startLlamaServer: requireFreeGpu(startLlamaServer),
    stopLlamaServer: serialized(() => {
      resumeConfig = null;
      yieldedState.llamaWasRunning = false;
      return stopLlamaServer();
    }),
    benchmarkLlamaServer: requireFreeGpu(benchmarkLlamaServer),
    startStrataServer: requireFreeGpu(startStrataServer),
    stopStrataServer: serialized(() => {
      resumeStrataConfig = null;
      yieldedState.strataWasRunning = false;
      return stopStrataServer();
    }),
    benchmarkStrataServer: requireFreeGpu(benchmarkStrataServer),
    upsertFleetSlot: serialized(upsertFleetSlot),
    deleteFleetSlot: serialized(deleteFleetSlot),
    startFleetSlot: requireFreeGpu(startFleetSlot),
    stopFleetSlot: serialized(stopFleetSlot),
    restartFleetSlot: requireFreeGpu(restartFleetSlot),
    manageFleetSquad: serialized(manageFleetSquad),
    saveFleetPipeline: serialized(saveFleetPipeline),
    deleteFleetPipeline: serialized(deleteFleetPipeline),
    runFleetPipelineTest,
    listFleetGatewayModels,
    characterSlots,
    executeFleetGroupChat,
    exportFleetRecipe,
    importFleetRecipe: serialized(importFleetRecipe),
    prepareVramForComfy: (options) => {
      renderEpoch += 1;
      return serialize(() => {
        renderActive = state.profile !== 'chat' && state.vramPolicy.autoYieldOnComfyRun;
        return prepareVramForComfy(options);
      });
    },
    onComfyIdle: () => {
      const epoch = renderEpoch;
      return serialize(() => onComfyIdle(epoch));
    },
    dispose: async () => {
      lifecycle.abort();
      invalidateInventory();
      clearInterval(bgGuardTimer);
      try { ggufDownloadAbort?.abort(); } catch {}
      process.off('exit', onHostExit);
      exitHookInstalled = false;
      await Promise.all([
        stopLlamaServer(),
        stopStrataServer(),
        ggufDownloadTask,
        ...[...fleetProcs.keys()].map((sid) => stopFleetSlot(sid).catch(() => {})),
      ]);
    },
    getState: () => ({ ...state }),
  };
}
