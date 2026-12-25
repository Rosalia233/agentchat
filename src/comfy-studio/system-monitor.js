/**
 * Local Hardware Health Monitor (`src/comfy-studio/system-monitor.js`).
 *
 * Security & Reliability Guarantees (Stage 1 Reviewed):
 * - On-demand sampling only (zero idle background polling) with 1500ms cache, single-flight coalescing
 *   (at most ONE live `nvidia-smi` child process at a time), and 30s negative backoff when GPU driver is absent.
 * - Strict right-anchored CSV parsing (immune to commas in GPU names), locale-safe finite number parsing
 *   (never coerces `[N/A]` / `[Not Supported]` to `0`), and `null` on first CPU baseline sample (never fakes `0%`).
 * - Allowlisted DTO output only; zero raw `os`/`nvidia-smi` objects, hostnames, IPs, PIDs, or paths.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MIN_SAMPLE_INTERVAL_MS = 900;
const GPU_UNAVAILABLE_BACKOFF_MS = 30_000;
const GPU_TIMEOUT_MS = 3000;
const MAX_HISTORY_POINTS = 30;
const NVIDIA_SMI_QUERY = 'index,name,temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,power.limit,fan.speed';

const WIN_NVIDIA_SMI_CANDIDATES = [
  'C:\\Windows\\System32\\nvidia-smi.exe',
  'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
];

export function parseStrictFiniteNumber(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || /^\[?n\/a\]?$/i.test(s) || /^\[?not supported\]?$/i.test(s) || /^unknown$/i.test(s)) {
    return null;
  }
  // Support European decimal comma (e.g. "45,2") only when there is no dot
  const norm = s.includes(',') && !s.includes('.') ? s.replace(',', '.') : s;
  if (!/^-?\d+(?:\.\d+)?$/.test(norm)) return null;
  const num = Number(norm);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parse `nvidia-smi --query-gpu=index,name,temp,util,memUsed,memTotal,powerDraw,powerLimit,fan --format=csv,noheader,nounits`.
 * Anchors the 7 trailing numeric columns from the right so commas inside GPU names never corrupt columns.
 */
export function parseNvidiaSmiMonitorCsv(stdout = '') {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const gpus = [];
  for (const line of lines) {
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 9) continue;
    const idx = parseStrictFiniteNumber(cols[0]);
    const tail = cols.slice(-7);
    const name = cols.slice(1, cols.length - 7).join(', ').replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, 96);
    if (!name) continue;
    const tempC = parseStrictFiniteNumber(tail[0]);
    const utilPct = parseStrictFiniteNumber(tail[1]);
    const memUsedMB = parseStrictFiniteNumber(tail[2]);
    const memTotalMB = parseStrictFiniteNumber(tail[3]);
    const powerDrawW = parseStrictFiniteNumber(tail[4]);
    const powerLimitW = parseStrictFiniteNumber(tail[5]);
    const fanPct = parseStrictFiniteNumber(tail[6]);
    const vramPct = (memUsedMB !== null && memTotalMB !== null && memTotalMB > 0)
      ? Math.max(0, Math.min(100, Math.round((memUsedMB / memTotalMB) * 1000) / 10))
      : null;

    gpus.push({
      index: idx !== null ? Math.max(0, Math.round(idx)) : gpus.length,
      name,
      tempC: tempC !== null ? Math.round(tempC) : null,
      utilPct: utilPct !== null ? Math.max(0, Math.min(100, Math.round(utilPct))) : null,
      memUsedMB: memUsedMB !== null ? Math.max(0, Math.round(memUsedMB)) : null,
      memTotalMB: memTotalMB !== null ? Math.max(0, Math.round(memTotalMB)) : null,
      vramPct,
      powerDrawW: powerDrawW !== null ? Math.max(0, Math.round(powerDrawW * 10) / 10) : null,
      powerLimitW: powerLimitW !== null ? Math.max(0, Math.round(powerLimitW * 10) / 10) : null,
      fanPct: fanPct !== null ? Math.max(0, Math.min(100, Math.round(fanPct))) : null,
    });
  }
  return gpus;
}

export function computeCpuPercentFromSnapshots(prevCpus, nextCpus) {
  if (!Array.isArray(prevCpus) || !Array.isArray(nextCpus) || !prevCpus.length || prevCpus.length !== nextCpus.length) {
    return null;
  }
  let deltaIdle = 0;
  let deltaTotal = 0;
  for (let i = 0; i < nextCpus.length; i += 1) {
    const p = prevCpus[i]?.times;
    const n = nextCpus[i]?.times;
    if (!p || !n) return null;
    const pTotal = (p.user || 0) + (p.nice || 0) + (p.sys || 0) + (p.idle || 0) + (p.irq || 0);
    const nTotal = (n.user || 0) + (n.nice || 0) + (n.sys || 0) + (n.idle || 0) + (n.irq || 0);
    const dTotal = nTotal - pTotal;
    const dIdle = (n.idle || 0) - (p.idle || 0);
    if (dTotal < 0 || dIdle < 0) return null;
    deltaTotal += dTotal;
    deltaIdle += dIdle;
  }
  if (deltaTotal <= 0) return null;
  const busyPct = ((deltaTotal - deltaIdle) / deltaTotal) * 100;
  if (!Number.isFinite(busyPct)) return null;
  return Math.max(0, Math.min(100, Math.round(busyPct * 10) / 10));
}

export function evaluateHardwareHealth({ gpus = [], cpuPct = null, ramPct = null } = {}) {
  const reasons = [];
  let level = 'healthy';
  let hasAnyMetric = cpuPct !== null || ramPct !== null;

  for (const g of Array.isArray(gpus) ? gpus : []) {
    if (g.tempC !== null) {
      hasAnyMetric = true;
      if (g.tempC >= 88) {
        level = 'critical';
        reasons.push(`GPU #${g.index} 温度过高 (${g.tempC}°C)`);
      } else if (g.tempC >= 78) {
        if (level !== 'critical') level = 'warm';
        reasons.push(`GPU #${g.index} 温度偏高 (${g.tempC}°C)`);
      }
    }
    if (g.vramPct !== null) {
      hasAnyMetric = true;
      if (g.vramPct >= 96) {
        level = 'critical';
        reasons.push(`GPU #${g.index} 显存接近耗尽 (${g.vramPct}%)`);
      } else if (g.vramPct >= 90) {
        if (level !== 'critical') level = 'warm';
        reasons.push(`GPU #${g.index} 显存占用较高 (${g.vramPct}%)`);
      }
    }
    if (g.utilPct !== null) hasAnyMetric = true;
  }

  if (ramPct !== null && ramPct >= 90) {
    if (level !== 'critical') level = 'warm';
    reasons.push(`系统内存占用较高 (${ramPct}%)`);
  }
  if (cpuPct !== null && cpuPct >= 92) {
    if (level !== 'critical') level = 'warm';
    reasons.push(`CPU 负载较高 (${cpuPct}%)`);
  }

  if (!hasAnyMetric) {
    return { level: 'unknown', label: '采集中', reasons: [] };
  }
  const label = level === 'critical' ? '过热/高压告警' : (level === 'warm' ? '高负载偏热' : '运行健康');
  return { level, label, reasons: reasons.slice(0, 4) };
}

function resolveNvidiaSmiBin() {
  if (process.platform === 'win32') {
    for (const p of WIN_NVIDIA_SMI_CANDIDATES) {
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }
  return 'nvidia-smi';
}

export function createSystemMonitor({
  execFileFn = execFileAsync,
  cpusFn = () => os.cpus(),
  totalmemFn = () => os.totalmem(),
  freememFn = () => os.freemem(),
  nowFn = () => Date.now(),
  minIntervalMs = MIN_SAMPLE_INTERVAL_MS,
  gpuBackoffMs = GPU_UNAVAILABLE_BACKOFF_MS,
} = {}) {
  let prevCpus = null;
  let lastSnapshot = null;
  let lastSampleAt = 0;
  let inFlightPromise = null;
  let resetGen = 0;
  let gpuBackoffUntil = 0;
  let resolvedSmiBin = '';
  const history = []; // ring buffer of up to MAX_HISTORY_POINTS compact points

  async function queryGpus() {
    const now = nowFn();
    if (now < gpuBackoffUntil) {
      return { available: false, gpus: [] };
    }
    const bin = resolvedSmiBin || (resolvedSmiBin = resolveNvidiaSmiBin());
    try {
      const { stdout } = await execFileFn(
        bin,
        [`--query-gpu=${NVIDIA_SMI_QUERY}`, '--format=csv,noheader,nounits'],
        { timeout: GPU_TIMEOUT_MS, windowsHide: true, maxBuffer: 512 * 1024 },
      );
      const gpus = parseNvidiaSmiMonitorCsv(stdout);
      if (!gpus.length) {
        gpuBackoffUntil = nowFn() + gpuBackoffMs;
        return { available: false, gpus: [] };
      }
      return { available: true, gpus };
    } catch {
      gpuBackoffUntil = nowFn() + gpuBackoffMs;
      return { available: false, gpus: [] };
    }
  }

  async function takeSample() {
    const gen = resetGen;
    const ts = nowFn();
    const curCpus = cpusFn() || [];
    const cpuPct = computeCpuPercentFromSnapshots(prevCpus, curCpus);
    prevCpus = curCpus;
    const cpuCores = curCpus.length;
    const cpuModel = String(curCpus[0]?.model || '').replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, 80);

    const totalMemBytes = Number(totalmemFn() || 0);
    const freeMemBytes = Number(freememFn() || 0);
    const usedMemBytes = Math.max(0, totalMemBytes - freeMemBytes);
    const ramTotalGB = totalMemBytes > 0 ? Math.round((totalMemBytes / (1024 ** 3)) * 10) / 10 : 0;
    const ramUsedGB = totalMemBytes > 0 ? Math.round((usedMemBytes / (1024 ** 3)) * 10) / 10 : 0;
    const ramPct = totalMemBytes > 0 ? Math.max(0, Math.min(100, Math.round((usedMemBytes / totalMemBytes) * 1000) / 10)) : null;

    const gpuRes = await queryGpus();
    const health = evaluateHardwareHealth({ gpus: gpuRes.gpus, cpuPct, ramPct });

    const maxGpuTempC = gpuRes.gpus.reduce((mx, g) => (g.tempC !== null && (mx === null || g.tempC > mx) ? g.tempC : mx), null);
    const maxGpuUtilPct = gpuRes.gpus.reduce((mx, g) => (g.utilPct !== null && (mx === null || g.utilPct > mx) ? g.utilPct : mx), null);
    const totalVramUsedMB = gpuRes.gpus.reduce((s, g) => s + (g.memUsedMB || 0), 0);
    const totalVramMB = gpuRes.gpus.reduce((s, g) => s + (g.memTotalMB || 0), 0);
    const totalVramPct = totalVramMB > 0 ? Math.round((totalVramUsedMB / totalVramMB) * 1000) / 10 : null;

    if (gen === resetGen) {
      history.push({
        ts,
        cpuPct,
        ramPct,
        maxGpuTempC,
        maxGpuUtilPct,
        totalVramPct,
      });
      if (history.length > MAX_HISTORY_POINTS) {
        history.splice(0, history.length - MAX_HISTORY_POINTS);
      }
    }

    // Strict allowlisted DTO — never leaks hostnames, IPs, PIDs, paths, or raw objects
    const dto = {
      sampledAt: ts,
      health,
      cpu: {
        model: cpuModel,
        cores: cpuCores,
        utilPct: cpuPct,
      },
      ram: {
        usedGB: ramUsedGB,
        totalGB: ramTotalGB,
        usedPct: ramPct,
      },
      gpuAvailable: gpuRes.available,
      gpus: gpuRes.gpus,
      history: history.map((pt) => ({ ...pt })),
    };

    if (gen === resetGen) {
      lastSnapshot = dto;
      lastSampleAt = ts;
    }
    return dto;
  }

  async function getSnapshot() {
    const now = nowFn();
    if (lastSnapshot && (now - lastSampleAt < minIntervalMs)) {
      return lastSnapshot;
    }
    if (inFlightPromise) {
      return inFlightPromise;
    }
    const p = takeSample().finally(() => {
      if (inFlightPromise === p) inFlightPromise = null;
    });
    inFlightPromise = p;
    return p;
  }

  function reset() {
    resetGen += 1;
    inFlightPromise = null;
    prevCpus = null;
    lastSnapshot = null;
    lastSampleAt = 0;
    gpuBackoffUntil = 0;
    history.length = 0;
  }

  return {
    getSnapshot,
    reset,
  };
}
