// memory-cleanup —— 印象老化清理（2026-09-24，Nono："太久远不重要没怎么读取过的都可以定期删除"）
// ═════════════════════════════════════════════════════════════════════════════
// 三道删令（按优先级，都带 core 豁免）：
//   ① 天龄硬顶：createdAt 距今 > maxAgeDays（默认 21 天）且非 core → 删
//   ② 冷置回收：非 core、命中数 0（hits 字段，CURATOR 版有；无字段视为 0）
//      且天龄 > idleDays（默认 14 天）→ 删（"不重要没怎么读取过"的正式定义）
//   ③ 重复瘦身：同一成员内 content 完全重复的只留最新一条（合并遗留）
// 触发：orchestrator 启动时 + 每 intervalMs（默认 7 天）跑一次；结果只打日志。
// 安全：备份先行 —— 只备份**这一轮真要改写/删掉的文件**，没变化就一个字节都不写。
//
// 2026-10-30 提速：原来是每次启动把整个 memory/ 整目录 cpSync 进 backups/cleanup-<ts>/，
// 哪怕一条都不删。开机次数一多，data 下攒了 416 个 cleanup 目录 / 51.6 万个文件，
// 每次启动光复制就 1.7 秒，磁盘也被吃掉 96 MB。改成：
//   · 先只读算「哪些文件会变、变成什么」，全都没变化 → 直接返回，不建备份目录
//   · 有变化 → 只把这些文件的**原样**拷进备份目录，再落盘
// 删错照样能整体还原（备份里就是被改之前的原始内容）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';

export const CLEANUP_DEFAULTS = {
  enabled: true,
  maxAgeDays: 21,        // ① 天龄硬顶（core 豁免）
  idleDays: 14,          // ② 零命中 + 超此天龄 → 冷置回收（core 豁免）
  dedupe: true,          // ③ 同成员内容去重（留最新）
  intervalMs: 7 * 24 * 60 * 60 * 1000,   // 每周
  backup: true           // 删前备份（只备被改动的文件）
};

const MEMORY_DIR = path.join(DATA_DIR, 'memory');

function isCore(e) { return e?.tier === 'core' || e?.pinnedBy; }

/** 只读扫描：算出这一轮会动哪些文件。不写盘。 */
function planCleanup(c, now) {
  const day = 86400000;
  const plans = [];
  let removed = 0, kept = 0, members = 0;

  for (const dir of fs.readdirSync(MEMORY_DIR)) {
    const dp = path.join(MEMORY_DIR, dir);
    let st = null;
    try { st = fs.statSync(dp); } catch { continue; }
    if (!st.isDirectory() || dir === 'backups') continue;
    for (const f of fs.readdirSync(dp)) {
      if (!f.endsWith('.json') || f === '_meta.json') continue;
      const fp = path.join(dp, f);
      try {
        const raw = fs.readFileSync(fp, 'utf8');
        const j = JSON.parse(raw);
        const imps = Array.isArray(j.impressions) ? j.impressions : [];
        if (!imps.length) continue;
        members += 1;
        const age = (e) => Math.floor((now - (Number(e.createdAt) || now)) / day);
        const hits = (e) => Number(e.hits) || 0;   // CURATOR 字段；无 = 0

        const keptList = [];
        const seenContent = new Map();
        // 新→旧排序后再去重（留最新）
        const sorted = [...imps].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        for (const e of sorted) {
          if (isCore(e)) { keptList.push(e); kept += 1; continue; }          // core 永生
          if (age(e) > (Number(c.maxAgeDays) || 21)) { removed += 1; continue; }   // ① 天龄硬顶
          if (hits(e) === 0 && age(e) > (Number(c.idleDays) || 14)) { removed += 1; continue; }   // ② 冷置
          if (c.dedupe !== false) {                                          // ③ 去重
            const key = String(e.content ?? '').trim();
            if (seenContent.has(key)) { removed += 1; continue; }
            seenContent.set(key, true);
          }
          keptList.push(e);
          kept += 1;
        }
        if (keptList.length !== imps.length) {
          j.impressions = keptList.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
          j.updatedAt = now;
          plans.push({ fp, rel: path.join(dir, f), raw, next: keptList.length ? JSON.stringify(j, null, 2) : null });
        }
      } catch { /* 单文件坏 = 跳过 */ }
    }
  }
  return { plans, removed, kept, members };
}

/**
 * 跑一轮清理。返回 {removed, kept, backed, members}；失败抛错由调用方静默。
 */
export function runMemoryCleanup(cfg = null, now = Date.now()) {
  const c = { ...CLEANUP_DEFAULTS, ...((cfg?.memory?.cleanup) || {}) };
  if (c.enabled === false) return { removed: 0, kept: 0, backed: false, members: 0 };
  if (!fs.existsSync(MEMORY_DIR)) return { removed: 0, kept: 0, backed: false, members: 0 };

  const plan = planCleanup(c, now);
  if (!plan.plans.length) return { removed: plan.removed, kept: plan.kept, backed: false, members: plan.members, backupDir: null };

  // 只备份会被改动的文件（原样拷贝，回滚就是拷回来）
  let backupDir = null;
  if (c.backup) {
    backupDir = path.join(MEMORY_DIR, 'backups', `cleanup-${now}`);
    for (const p of plan.plans) {
      const dst = path.join(backupDir, p.rel);
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, p.raw, 'utf8');
      } catch { /* 备份失败就当没有这一份，但绝不阻断清理 */ }
    }
  }

  for (const p of plan.plans) {
    try {
      if (p.next === null) fs.rmSync(p.fp, { force: true });   // 全删光 → 文件也删
      else fs.writeFileSync(p.fp, p.next, 'utf8');
    } catch { /* ignore */ }
  }

  return { removed: plan.removed, kept: plan.kept, backed: !!backupDir, members: plan.members, backupDir };
}

// ── 定时器 ──
let timer = null;

/** 启动周期清理（幂等）。 */
export function startMemoryCleanup({ log = console.log, intervalMs } = {}) {
  stopMemoryCleanup();
  const c = { ...CLEANUP_DEFAULTS, ...((getConfig()?.memory?.cleanup) || {}) };
  if (c.enabled === false) return null;
  const ms = Math.max(60 * 60 * 1000, Number(intervalMs ?? c.intervalMs));   // 最小 1h
  const run = (why) => {
    try {
      const r = runMemoryCleanup(null);
      if (r.removed > 0) log(`[memory-cleanup] ${why}：删 ${r.removed} 条 / 留 ${r.kept}（${r.members} 人${r.backed ? '，已备份' : ''}）`);
    } catch (e) { log(`[memory-cleanup] ${why} 失败: ${e?.message ?? e}`); }
  };
  run('boot');
  timer = setInterval(() => run('tick'), ms);
  timer.unref?.();
  return timer;
}

export function stopMemoryCleanup() {
  if (timer) { clearInterval(timer); timer = null; }
}
