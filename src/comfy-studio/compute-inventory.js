// The Electron host also runs the HTTP server. Bound filesystem concurrency and
// yield even in directories with thousands of non-model entries.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';

import {within, volumeStats} from '../platform-async-io.js';
export {within};

// One in-flight scan per key. A superseded result cannot repopulate a new account/path.
export function createScanCache(load, ttl, now, lifetime) {
  let current;
  function invalidate() {
    current?.controller.abort();
    current = undefined;
  }
  function start(key, force = false) {
    if (current?.key !== key) {
      invalidate();
      current = {key, controller:new AbortController()};
    }
    const entry = current;
    const age = now() - entry.at;
    if (!entry.pending && !lifetime.aborted && (force || !entry.value || !(age >= 0 && age < ttl))) {
      const signal = AbortSignal.any([lifetime, entry.controller.signal]);
      entry.pending = Promise.resolve().then(() => load(signal)).then(value => {
        if (!signal.aborted && entry === current) {
          entry.value = value;
          entry.at = now();
        }
      }).catch(() => {
        // Preserve a previous snapshot. A transient device error may clear on the next poll.
        if (!signal.aborted) entry.at = undefined;
      }).finally(() => { entry.pending = null; });
    }
    return entry;
  }
  return {start, invalidate};
}

async function walkFiles(raw, depth, limit, accepts, visit, signal) {
  const input = String(raw || '').trim();
  if (!input || /[\0\r\n]/.test(input)) return;
  let root;
  try {
    const dir = path.resolve(input);
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    root = await fs.realpath(dir);
  } catch { return; }
  let count = 0, seen = 0;
  const walk = async (dir, prefix, level) => {
    if (level > depth || signal?.aborted || count >= limit) return;
    const batch = [];
    async function drain() {
      const results = await Promise.all(batch.splice(0).map(async file => {
        const stat = await fs.lstat(file.full).catch(() => null);
        return stat?.isFile() ? { ...file, size:stat.size } : null;
      }));
      for (const file of results) {
        if (file && !signal?.aborted && count < limit) { visit(file); count++; }
      }
      await yieldTurn();
    }
    try {
      const handle = await fs.opendir(dir, {bufferSize:64});
      for await (const ent of handle) {
        if (signal?.aborted || count >= limit) break;
        if (++seen % 128 === 0) await yieldTurn();
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        const rel = prefix + ent.name;
        if (ent.isDirectory() && level < depth) {
          if (batch.length) await drain();
          await walk(full, rel + '/', level+1);
        } else if (ent.isFile() && accepts(ent.name)) {
          batch.push({name:ent.name, full, rel});
          if (batch.length >= 16) await drain();
        }
      }
    } catch { /* A nested directory may be unavailable or removed during scanning. */ }
    if (batch.length && !signal?.aborted) await drain();
  };
  await walk(root, '', 0);
}

export async function dirSizeBytes(dir, depth = 4, signal) {
  let bytes = 0, files = 0;
  await walkFiles(dir, depth, 8000, () => true, file => {bytes += file.size; files++;}, signal);
  return {bytes,files};
}

export async function scanLocalModelFiles(dir, exts = ['.gguf'], signal) {
  const rows = [];
  const extensions = exts.map(s=>s.toLowerCase());
  await walkFiles(dir, 2, 200, name => extensions.some(ext=>name.toLowerCase().endsWith(ext)), file => {
    rows.push({name:file.name, relPath:file.rel, sizeMB:Math.round(file.size/1048576)});
  }, signal);
  return rows.sort((a,b)=>a.relPath.localeCompare(b.relPath));
}

export const scanGgufModels = (dir, signal) => scanLocalModelFiles(dir, ['.gguf'], signal);
export const scanStrataModels = (dir, signal) => scanLocalModelFiles(dir, ['.gguf','.strata','.safetensors'], signal);

export async function probeDrives(roots, statfs = volumeStats, timeoutMs = 600) {
  const entries = await Promise.all(roots.map(async root => {
    try {
      const sf = await within(statfs(root), timeoutMs, null);
      if (!sf) return null;
      const total = Number(sf.blocks) * Number(sf.bsize);
      const free = Number(sf.bavail) * Number(sf.bsize);
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) return null;
      const freeGB = Math.round(free / 1073741824 * 10) / 10;
      return {
        label: process.platform==='win32' ? root.slice(0,2) : root,
        totalGB: Math.round(total / 1073741824 * 10) / 10, freeGB,
        usedPct: Math.max(0,Math.min(100,Math.round((total-free)/total*1000)/10)),
        level: freeGB<10 ? 'critical' : freeGB<25 ? 'warn' : 'ok',
      };
    } catch { return null; }
  }));
  return entries.filter(Boolean);
}
