// peer-sync —— 姊妹机窄写通道（互通波 2026-09-22，想法3 行13/15）
// ═════════════════════════════════════════════════════════════════════════════
// 背景：peer-bridge 只读对端（红线）。互通波开**三个例外**，但通道刻意收窄：
//   ① 行13 哥哥健康台账互通：她这边记了一笔哥哥射精 → 同步写对端 mood.json 的
//      ownerHealth.events（"两姊妹会互相通报对方哥哥有没有射过"——同一个哥哥，
//      账本就该只有一份；两机各自维护会算出双倍次数）。
//   ② 行15 姊妹亲密值互通：sister.value 变更时镜像到对端 mood.json 的 sister
//      （免得单方面刷好感、对方和"自己"不熟的尴尬——亲密值是**她们俩之间**的
//      关系，单机视角天然不完整）。
//   ③ 行7 群聊记录同步：纯配置层（peerBridge.chats 加群号），不走本模块。
//
// 写入安全（对齐"config.json 改动必须停服"的家规）：
//   · 只在对端进程**不在写**的窗口写？做不到进程级锁——所以写法是
//     read-modify-write 全量 JSON，且失败静默（对端读回自己 mood.json 时
//     JSON 坏了会被 readMoodChain 的 try/catch 接住回初始值，丢的是数值不炸服务）。
//   · 事件自带 source 标记（source:'peer'）——对端自己再落账时 dedupe 窗
//     会把同一场并掉（ts 相同 → 窗内合并）。
//   · 写通道幂等：同一场（ts 相同的事件已存在）不重复插入。
//   · 单向写**对端**文件，绝不对写自己（自己落账走 mood-chain 正常路径）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const PEER_SYNC_DEFAULTS = {
  enabled: true,               // 互通总闸（false = 回完全单机账本）
  ownerHealth: true,           // 行13：射精台账互通
  sister: true,                // 行15：姊妹亲密值互通
  peerDataDir: ''              // 留空 = 与 peer-bridge 同规则推同级目录
};

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

export function peerSyncConfig(cfg) {
  const raw = cfg?.peerSync || {};
  const out = { ...PEER_SYNC_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof PEER_SYNC_DEFAULTS[k] === 'number') { out[k] = num(v, PEER_SYNC_DEFAULTS[k]); continue; }
    if (typeof PEER_SYNC_DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    out[k] = String(v);
  }
  return out;
}

/** 对端 data 目录（与 peer-bridge 的推断规则一致，配置可覆盖）。 */
export function resolvePeerSyncDir(cfg) {
  const c = peerSyncConfig(cfg);
  if (c.peerDataDir) return c.peerDataDir;
  const base = path.basename(DATA_DIR);
  const parent = path.dirname(DATA_DIR);
  const sibling = /^data-\d+$/.test(base) ? 'data' : (base === 'data' ? 'data-2' : `${base}-2`);
  return path.join(parent, sibling);
}

/** 对端 mood.json 的原子读写（read-modify-write；对端缺失 → 从空账本建；坏 JSON → null 不动）。 */
function updatePeerMoodAt(dir, mutator) {
  try {
    const file = path.join(dir, 'mood.json');
    let j = {};
    try {
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      j = JSON.parse(text);
    } catch (e) {
      if (e?.code !== 'ENOENT') return { ok: false };   // 坏 JSON：不动对端文件
      // 文件不存在：对端从未落过 mood —— 从空账本建（正常：刚装好的对端）
      j = {};
    }
    if (!j || typeof j !== 'object') j = {};
    const dirty = mutator(j);
    if (dirty === false) return { ok: true, skipped: true };   // 幂等：没变化不写盘
    fs.writeFileSync(file, JSON.stringify(j, null, 2), 'utf8');
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// MULTI-PEER：对端目录列表与 peer-bridge 共用（data/data-2/data-3… 扫描发现）。
let _peerDirsFn = null;
async function resolvePeerDirs(cfg) {
  if (_peerDirsFn) return _peerDirsFn(cfg);
  try {
    const mod = await import('./peer-bridge.js');
    _peerDirsFn = mod.resolvePeerDataDirs;
    return _peerDirsFn(cfg);
  } catch {
    return [];
  }
}

function updatePeerMood(cfg, mutator) {
  const dir = resolvePeerSyncDir(cfg);
  return updatePeerMoodAt(dir, mutator);
}

/**
 * 行13：把一笔哥哥射精通报**所有**对端（MULTI-PEER：逐目录、幂等、失败互不影响）。
 * 调用方：mood-chain.recordOwnerClimax 落完自己的账后调。
 * 返回 { ok, synced:number }（synced = 成功写入的对端数；单对端时代行为兼容）。
 */
export async function syncOwnerClimaxToAllPeers({ ts, durationMin = 0, cfg = null } = {}) {
  const c = peerSyncConfig(cfg);
  if (!c.enabled || !c.ownerHealth) return { ok: false, reason: 'off', synced: 0 };
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return { ok: false, reason: 'bad-ts', synced: 0 };
  const dirs = await resolvePeerDirs(cfg);
  let synced = 0;
  for (const dir of dirs) {
    const r = updatePeerMoodAt(dir, (j) => {
      j.ownerHealth = j.ownerHealth || {};
      const events = Array.isArray(j.ownerHealth.events) ? j.ownerHealth.events : [];
      if (events.some((e) => Number(e?.ts) === t)) return false;
      events.push({ ts: t, durationMin: Math.max(0, Math.round(Number(durationMin) || 0)), source: 'peer' });
      events.sort((a, b) => a.ts - b.ts);
      j.ownerHealth.events = events.slice(-120);
      return true;
    });
    if (r.ok) synced += 1;
  }
  return { ok: synced > 0, synced };
}

/**
 * 行13（单对端兼容版，旧调用方/测试用）：写第一个对端目录。
 */
export function syncOwnerClimaxToPeer({ ts, durationMin = 0, cfg = null } = {}) {
  const c = peerSyncConfig(cfg);
  if (!c.enabled || !c.ownerHealth) return { ok: false, reason: 'off' };
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return { ok: false, reason: 'bad-ts' };
  return updatePeerMood(cfg, (j) => {
    j.ownerHealth = j.ownerHealth || {};
    const events = Array.isArray(j.ownerHealth.events) ? j.ownerHealth.events : [];
    // 幂等：同 ts（同一场）已在对端账上 → 不重复插入
    if (events.some((e) => Number(e?.ts) === t)) return false;
    events.push({ ts: t, durationMin: Math.max(0, Math.round(Number(durationMin) || 0)), source: 'peer' });
    events.sort((a, b) => a.ts - b.ts);
    j.ownerHealth.events = events.slice(-120);
    return true;
  });
}

/**
 * 行15：姊妹亲密值镜像（单向写对端的"她视角同名账本"——两机存的是同一个数）。
 * 调用方：mood-chain 的 sister 写入点（writeSisterEntry 路径的对外版）。
 * mirror 字段：{ value, lastFightAt, lastHelpAt, helpedToday, dayKey, microToday }
 * 冲突规则简单化：**后写赢**（两机几乎不会同秒写；谁后写谁的值为准）。
 */
export function syncSisterToPeer({ value, lastFightAt = 0, lastHelpAt = 0, helpedToday = 0, dayKey = '', microToday = 0, cfg = null } = {}) {
  const c = peerSyncConfig(cfg);
  if (!c.enabled || !c.sister) return { ok: false, reason: 'off' };
  const v = Number(value);
  if (!Number.isFinite(v)) return { ok: false, reason: 'bad-value' };
  return updatePeerMood(cfg, (j) => {
    const prev = j.sister || {};
    // 幂等：值和 dayKey 计数都没变 → 不写盘（防对端进程频繁重写）
    if (Number(prev.value) === v
      && Number(prev.helpedToday || 0) === Number(helpedToday)
      && Number(prev.microToday || 0) === Number(microToday)
      && String(prev.dayKey || '') === String(dayKey)) return false;
    j.sister = {
      value: v,
      lastFightAt: Number(lastFightAt) || 0,
      lastHelpAt: Number(lastHelpAt) || 0,
      helpedToday: Math.max(0, Number(helpedToday) || 0),
      dayKey: String(dayKey || ''),
      microToday: Math.max(0, Number(microToday) || 0),
      syncedFrom: 'peer',
      updatedAt: Date.now()
    };
    return true;
  });
}
