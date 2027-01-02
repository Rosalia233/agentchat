/**
 * Hardware & VRAM profiler for ComfyUI Creative Studio (`src/comfy-studio/hardware-profiler.js`).
 *
 * Probes GPU name, total/live-free VRAM, GPU architecture constraints (e.g., Turing sm_75
 * without native FP8/BF16 Tensor Cores), and host system RAM for CPU offloading decisions.
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const VRAM_TIER_DEFS = [
  {
    id: 'low_vram',
    label: '≤ 8GB 显存',
    shortLabel: '≤8G',
    minMB: 1,
    maxMB: 8704,
    description: '轻量化优先（Q4~Q6 GGUF、768~1024 分辨率、强制 Tiled VAE 与内存卸载）',
  },
  {
    id: 'mid_vram',
    label: '10~12GB 主流显存',
    shortLabel: '10~12G',
    minMB: 8705,
    maxMB: 13312,
    description: '甜点主力档（Q5~Q8 GGUF 与 SDXL 主力，支持高清重绘或加速视频）',
  },
  {
    id: 'high_vram',
    label: '16–20 GB 推荐档',
    shortLabel: '16–20G',
    minMB: 13313,
    maxMB: 20480,
    description: '高阶创作档（可跑高精 Q8/FP16 与更高帧数图生视频）',
  },
  {
    id: 'ultra_vram',
    label: '24GB+ 显存',
    shortLabel: '24G+',
    minMB: 20481,
    maxMB: Infinity,
    description: '旗舰全量档（原生 FP16/BF16 底模与长序列高分辨率渲染）',
  },
];

/**
 * Map GPU total VRAM (MiB) to a tier identifier.
 */
export function classifyVramTier(vramTotalMB = 0) {
  const mb = Number(vramTotalMB) || 0;
  if (mb <= 0) return 'cpu_or_unknown';
  for (const tier of VRAM_TIER_DEFS) {
    if (mb <= tier.maxMB) return tier.id;
  }
  return 'ultra_vram';
}

/**
 * Derive architecture capability flags from GPU model name.
 */
export function detectGpuArchFlags(gpuName = '') {
  const name = String(gpuName || '').trim();
  const upper = name.toUpperCase();
  if (!name) {
    return {
      family: 'unknown',
      label: '未识别显卡',
      supportsNativeFp8: false,
      supportsBf16: false,
      supportsSageAttention: false,
      supportsFastFp16Accum: false,
      preferGguf: true,
      notes: ['未检测到独立 NVIDIA 显卡信息，默认采用保守显存与 GGUF 兼容策略。'],
    };
  }
  if (/RTX\s*50\d{2}|B100|B200|GB200/.test(upper)) {
    return {
      family: 'blackwell',
      label: 'Blackwell (RTX 50 系列)',
      supportsNativeFp8: true,
      supportsBf16: true,
      supportsSageAttention: true,
      supportsFastFp16Accum: true,
      preferGguf: false,
      notes: ['支持 FP8、BF16 与 SageAttention 2 硬件加速。'],
    };
  }
  if (/RTX\s*40\d{2}|L40|L4\b|RTX\s*(?:6000|5000|4500|4000)\s*ADA/.test(upper)) {
    return {
      family: 'ada',
      label: 'Ada Lovelace (RTX 40 系列)',
      supportsNativeFp8: true,
      supportsBf16: true,
      supportsSageAttention: true,
      supportsFastFp16Accum: true,
      preferGguf: false,
      notes: ['支持原生 FP8、BF16 与 SageAttention 2 硬件加速。'],
    };
  }
  if (/RTX\s*30\d{2}|A100|A10\b|A40\b|A30\b|A6000|A5000|A4000/.test(upper)) {
    return {
      family: 'ampere',
      label: 'Ampere (RTX 30 系列)',
      supportsNativeFp8: false,
      supportsBf16: true,
      supportsSageAttention: true,
      supportsFastFp16Accum: true,
      preferGguf: true,
      notes: ['支持 BF16 与 SageAttention 硬件加速，建议使用 FP16 或 GGUF 量化模型。'],
    };
  }
  if (/RTX\s*20\d{2}|GTX\s*16\d{2}|TITAN\s*RTX|QUADRO\s*RTX|TESLA\s*T4/.test(upper)) {
    return {
      family: 'turing',
      label: 'Turing (RTX 20 / GTX 16 系列)',
      supportsNativeFp8: false,
      supportsBf16: false,
      supportsSageAttention: false,
      supportsFastFp16Accum: true,
      preferGguf: true,
      notes: [
        'Turing 架构无原生 FP8 / BF16 / SageAttention 2（30/40/50 系专属）；优先使用 GGUF + LightX2V 加速 + 2× 视频超分补帧。',
      ],
    };
  }
  if (/APPLE|M1|M2|M3|M4/.test(upper)) {
    return {
      family: 'apple_mps',
      label: 'Apple Silicon (MPS)',
      supportsNativeFp8: false,
      supportsBf16: true,
      supportsSageAttention: false,
      supportsFastFp16Accum: false,
      preferGguf: true,
      notes: ['使用统一内存运行，建议启用轻量化 GGUF 与 Tiled VAE。'],
    };
  }
  if (/RADEON|RX\s*\d{4}|AMD/.test(upper)) {
    return {
      family: 'amd',
      label: 'AMD Radeon',
      supportsNativeFp8: false,
      supportsBf16: true,
      supportsSageAttention: false,
      supportsFastFp16Accum: false,
      preferGguf: true,
      notes: ['建议采用 FP16 / GGUF 兼容模式与 Tiled VAE。'],
    };
  }
  return {
    family: 'other',
    label: name,
    supportsNativeFp8: false,
    supportsBf16: false,
    preferGguf: true,
    notes: ['默认使用高兼容性 FP16 / GGUF 模式。'],
  };
}

function parseNvidiaSmiCsv(stdout = '') {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return [];
  const gpus = [];
  for (const line of lines) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 3) continue;
    const totalMB = Math.max(0, Math.round(Number(parts[1]) || 0));
    const freeMB = Math.max(0, Math.round(Number(parts[2]) || 0));
    gpus.push({
      name: parts[0],
      vramTotalMB: totalMB,
      vramFreeMB: freeMB,
      vramUsedMB: Math.max(0, totalMB - freeMB),
      driverVersion: parts[3] || '',
    });
  }
  return gpus;
}

function parseComfySystemStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const devices = Array.isArray(stats.devices) ? stats.devices : [];
  const gpuDevices = devices.filter(d => d && !/^(cpu|mps)$/i.test(d.type) &&
    Number.isFinite(Number(d.vram_total)) && Number(d.vram_total) > 0);
  const gpus = gpuDevices.map((d) => {
    const totalMB = d?.vram_total ? Math.round(Number(d.vram_total) / (1024 * 1024)) : 0;
    const freeMB = Math.round(Number(d.vram_free) / (1024 * 1024));
    const known = d.vram_free != null && Number.isFinite(freeMB) && freeMB >= 0 && freeMB <= totalMB;
    return {
      name: String(d?.name || '').replace(/^(?:hip|cuda|rocm):\d+\s+/i, '').trim(),
      vramTotalMB: totalMB,
      vramFreeKnown: known,
      vramFreeMB: known ? freeMB : 0,
      vramUsedMB: known ? totalMB - freeMB : 0,
      driverVersion: '',
    };
  }).filter((g) => g.name || g.vramTotalMB > 0);
  const cudaDev = gpuDevices[0] || null;
  const sys = stats.system || {};
  return {
    comfyVersion: String(sys.comfyui_version || ''),
    pytorchVersion: String(sys.pytorch_version || ''),
    deviceName: String(cudaDev?.name || '').replace(/^cuda:\d+\s+/i, '').trim(),
    vramTotalMB: cudaDev?.vram_total ? Math.round(Number(cudaDev.vram_total) / (1024 * 1024)) : 0,
    vramFreeMB: cudaDev?.vram_free ? Math.round(Number(cudaDev.vram_free) / (1024 * 1024)) : 0,
    gpus,
    ramTotalMB: sys.ram_total ? Math.round(Number(sys.ram_total) / (1024 * 1024)) : 0,
    ramFreeMB: sys.ram_free ? Math.round(Number(sys.ram_free) / (1024 * 1024)) : 0,
  };
}

function gpuPriorityScore(g) {
  const name = String(g?.name || '').toUpperCase();
  const vram = Number(g?.vramTotalMB || 0);
  const isNvidia = /NVIDIA|GEFORCE|RTX|GTX|QUADRO|TESLA|TITAN/.test(name) ? 1 : 0;
  const archBonus = /RTX\s*50\d{2}|B100|B200|GB200/.test(name) ? 500
    : /RTX\s*40\d{2}|L40/.test(name) ? 400
    : /RTX\s*30\d{2}|A100|A6000/.test(name) ? 300
    : /RTX\s*20\d{2}|GTX\s*16\d{2}/.test(name) ? 200
    : 0;
  return isNvidia * 1_000_000 + vram * 10 + archBonus;
}

function formatMultiGpuDisplayName(sortedGpus = []) {
  if (!sortedGpus.length) return '';
  if (sortedGpus.length === 1) return sortedGpus[0].name;
  const short = (n) => String(n || '').replace(/^NVIDIA\s+GeForce\s+/i, '').trim() || String(n || '');
  const counts = new Map();
  for (const g of sortedGpus) {
    const k = short(g.name);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  if (counts.size === 1) {
    return `${sortedGpus[0].name} ×${sortedGpus.length}`;
  }
  return [...counts.entries()].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(' + ');
}

let cachedGpuSource = 'os';
let cachedNvidiaSmiGpus = null;
let cachedNvidiaSmiAt = 0;
const NVIDIA_SMI_CACHE_TTL_MS = 10_000;

async function probeNvidiaSmi(execFileImpl) {
  const args = ['--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits'];
  const candidates = ['nvidia-smi'];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    for (const p of [
      path.join(sysRoot, 'System32', 'nvidia-smi.exe'),
      path.join(progFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
    ]) {
      if (fs.existsSync(p)) candidates.push(p);
    }
  }
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileImpl(bin, args, { timeout: 6000, windowsHide: true, encoding: 'utf8' });
      const parsed = parseNvidiaSmiCsv(stdout);
      if (parsed.length) return parsed;
    } catch {
      // Try next candidate path
    }
  }
  return [];
}

async function probeWindowsRegistryGpus(execFileImpl) {
  if (process.platform !== 'win32') return [];
  try {
    const psCmd = [
      "$ErrorActionPreference='SilentlyContinue';",
      "$items = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*';",
      "foreach ($i in $items) {",
      "  $n = $i.DriverDesc; if (-not $n) { continue }",
      "  $q = $i.'HardwareInformation.qwMemorySize';",
      "  if (-not $q) { $q = $i.'HardwareInformation.MemorySize' }",
      "  $mb = if ($q -is [byte[]]) { if ($q.Length -ge 8) { [int64]([BitConverter]::ToUInt64($q,0) / 1MB) } else { [int64]([BitConverter]::ToUInt32($q,0) / 1MB) } } else { [int64]([double]$q / 1MB) };",
      "  if ($mb -gt 512) { Write-Output ($n + '|' + $mb + '|' + ($i.DriverVersion)) }",
      "}",
    ].join(' ');
    const { stdout } = await execFileImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { timeout: 5000, windowsHide: true, encoding: 'utf8' },
    );
    const out = [];
    for (const line of String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      const [name, mbStr, drv] = line.split('|').map((s) => String(s || '').trim());
      const totalMB = Math.max(0, Math.round(Number(mbStr) || 0));
      if (!name || totalMB <= 512) continue;
      out.push({
        name,
        vramTotalMB: totalMB,
        vramFreeKnown: false,
        vramFreeMB: 0,
        vramUsedMB: 0,
        driverVersion: drv || '',
      });
    }
    // Prefer discrete NVIDIA/AMD GPUs over integrated graphics
    out.sort((a, b) => {
      const score = (g) => (/NVIDIA|GEFORCE|RTX|GTX/i.test(g.name) ? 3 : /RADEON|AMD/i.test(g.name) ? 2 : 1) * 100000 + g.vramTotalMB;
      return score(b) - score(a);
    });
    return out;
  } catch {
    return [];
  }
}

/**
 * Probe local GPU + system RAM + optional ComfyUI `/system_stats`.
 */
export async function probeLocalHardware({
  comfySystemStats = null,
  execFileImpl = execFileAsync,
  osImpl = os,
} = {}) {
  let gpus = [];
  let probeSource = 'os';
  const canUseCache = execFileImpl === execFileAsync;
  if (canUseCache && cachedNvidiaSmiGpus && (Date.now() - cachedNvidiaSmiAt) < NVIDIA_SMI_CACHE_TTL_MS) {
    gpus = cachedNvidiaSmiGpus;
    if (gpus.length) probeSource = cachedGpuSource;
  } else {
    gpus = await probeNvidiaSmi(execFileImpl);
    if (gpus.length) {
      probeSource = 'nvidia-smi';
    } else if (process.platform === 'win32') {
      gpus = await probeWindowsRegistryGpus(execFileImpl);
      if (gpus.length) probeSource = 'win-registry';
    }
    if (canUseCache && gpus.length) {
      cachedGpuSource = probeSource;
      cachedNvidiaSmiGpus = gpus;
      cachedNvidiaSmiAt = Date.now();
    }
  }

  const comfyParsed = parseComfySystemStats(comfySystemStats);
  // ComfyUI's first GPU is the render device. Never sum cards for a single-model budget.
  const sortedGpus = gpus.slice().sort((a, b) => gpuPriorityScore(b) - gpuPriorityScore(a));
  const normalized = name => String(name || '').toLowerCase().split(/\s+:\s+/)[0]
    .replace(/^(?:hip|cuda|rocm):\d+\s*/, '').replace(/^(?:amd|nvidia)\s+/,'').replace(/[^a-z0-9]/g, '');
  const active = comfyParsed?.gpus[0];
  if (active) {
    const remaining = sortedGpus.splice(0);
    for (const device of comfyParsed.gpus) {
      const index = remaining.findIndex(g => normalized(device.name) && normalized(g.name) === normalized(device.name));
      const local = index >= 0 ? remaining.splice(index, 1)[0] : null;
      if (local && probeSource === 'nvidia-smi') sortedGpus.push(local);
      else sortedGpus.push({ ...device, driverVersion: local?.driverVersion || '' });
    }
    sortedGpus.push(...remaining);
    if (!gpus.includes(sortedGpus[0])) probeSource = 'comfy-system-stats';
  }
  const primaryGpu = sortedGpus[0] || null;

  const gpuName = formatMultiGpuDisplayName(sortedGpus) || comfyParsed?.deviceName || '';
  const vramTotalMB = primaryGpu?.vramTotalMB || comfyParsed?.vramTotalMB || 0;
  const vramFreeMB = primaryGpu ? primaryGpu.vramFreeMB : (comfyParsed?.vramFreeMB || 0);
  const vramFreeKnown = !!primaryGpu && primaryGpu.vramFreeKnown !== false;
  const vramUsedMB = vramFreeKnown && vramTotalMB > 0 ? Math.max(0, vramTotalMB - vramFreeMB) : 0;
  const totalCombinedVramMB = sortedGpus.reduce((sum, g) => sum + (Number(g.vramTotalMB) || 0), 0);

  const ramTotalMB = Math.round((Number(osImpl.totalmem?.() || 0)) / (1024 * 1024)) || comfyParsed?.ramTotalMB || 0;
  const ramFreeMB = Math.round((Number(osImpl.freemem?.() || 0)) / (1024 * 1024)) || comfyParsed?.ramFreeMB || 0;

  const vramTier = classifyVramTier(vramTotalMB);
  const tierDef = VRAM_TIER_DEFS.find((t) => t.id === vramTier) || null;
  const arch = detectGpuArchFlags(primaryGpu?.name || gpuName);

  const bestFreeMB = active ? vramFreeMB : sortedGpus.length ? Math.max(...sortedGpus.map((g) => Number(g.vramFreeMB) || 0)) : vramFreeMB;
  const vramContention = Boolean(vramTotalMB >= 8000 && vramFreeKnown && bestFreeMB >= 0 && bestFreeMB < 4500);
  const warnings = [];
  if (vramContention) {
    const warnFreeGB = (bestFreeMB / 1024).toFixed(1);
    warnings.push(
      !active && sortedGpus.length >= 2
        ? `当前所有显卡最高可用显存仅剩 ${warnFreeGB} GB，可能有本地大模型或其它程序正在占用显存；跑大图/视频前建议先释放显存或开启 CPU 内存卸载。`
        : `当前显卡可用显存仅剩 ${warnFreeGB} GB（总计 ${(vramTotalMB / 1024).toFixed(1)} GB），可能有本地大模型或其它程序正在占用显存；跑大图/视频前建议先释放显存或开启 CPU 内存卸载。`,
    );
  }
  if (ramTotalMB >= 24576 && vramTotalMB > 0 && vramTotalMB <= 13312) {
    warnings.push(`本机拥有 ${(ramTotalMB / 1024).toFixed(0)} GB 系统内存，适合将文本编码器（CLIP/T5/Qwen）卸载到 CPU 以保住 11~12GB 显存。`);
  }

  const vramTotalGB = vramTotalMB ? Number((vramTotalMB / 1024).toFixed(1)) : 0;
  const vramFreeGB = vramFreeMB ? Number((vramFreeMB / 1024).toFixed(1)) : 0;
  const ramTotalGB = ramTotalMB ? Number((ramTotalMB / 1024).toFixed(1)) : 0;

  return {
    probeSource,
    probedAt: Date.now(),
    gpuName: gpuName || '未检测到独立显卡',
    gpuVendor: arch.family === 'amd' ? 'amd' : /NVIDIA|GeForce|Quadro|RTX|GTX|Tesla/i.test(primaryGpu?.name || '') ? 'nvidia' : 'other',
    vramFreeKnown,
    primaryGpuName: primaryGpu?.name || '',
    gpuCount: sortedGpus.length,
    multiGpu: sortedGpus.length >= 2,
    totalCombinedVramMB,
    driverVersion: primaryGpu?.driverVersion || '',
    gpus: sortedGpus,
    vramTotalMB,
    vramFreeMB,
    vramUsedMB,
    vramTotalGB,
    vramFreeGB,
    ramTotalMB,
    ramFreeMB,
    ramTotalGB,
    vramTier,
    vramTierLabel: tierDef ? tierDef.label : '未识别显卡（保守模式）',
    arch,
    vramContention,
    canCpuOffload: ramTotalMB >= 24576,
    comfyVersion: comfyParsed?.comfyVersion || '',
    pytorchVersion: comfyParsed?.pytorchVersion || '',
    warnings,
  };
}
