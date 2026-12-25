/**
 * Multi-Instance ComfyUI Profile Manager (`src/comfy-studio/comfy-profiles.js`).
 *
 * Architectural Guarantees (Stage 1 Reviewed):
 * - Single source of truth: `normalizeConfigWithProfiles(config)` guarantees `config.activeComfyProfileId`
 *   exists and mirrors all active profile fields onto top-level legacy config fields atomically.
 * - Zero migration breakage: upgrades legacy single-instance configs into a persisted `'default'` profile.
 * - Strict validation: loopback-only `comfyUrl`, symlink-safe `comfyModelsDir`, bounded profile count (<= 12),
 *   control/bidi-char stripping for names, and full remote/relay path redaction.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePrimaryModelsRoot, validateComfyUrl } from './comfy-client.js';

export const MAX_COMFY_PROFILES = 12;
export const PROFILE_MIRROR_FIELDS = [
  'comfyUrl',
  'comfyDir',
  'comfyModelsDir',
  'comfyPythonPath',
  'comfyLaunchSageAttention',
  'comfyLaunchFastFp16',
  'comfyLaunchFastFp8',
];

const SAFE_PROFILE_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;

export function sanitizeProfileName(raw = '', fallback = '默认实例') {
  // Strip control chars and bidi override chars (U+202A-202E, U+2066-2069)
  const cleaned = String(raw || '')
    .replace(/[\0-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...cleaned].slice(0, 60).join('').trim();
  return chars || fallback;
}

export function extractProfileFieldsFromConfig(cfg = {}) {
  let comfyUrl = 'http://127.0.0.1:8188';
  try {
    comfyUrl = validateComfyUrl(cfg.comfyUrl || 'http://127.0.0.1:8188');
  } catch {}
  return {
    comfyUrl,
    comfyDir: typeof cfg.comfyDir === 'string' ? cfg.comfyDir.trim() : '',
    comfyModelsDir: typeof cfg.comfyModelsDir === 'string' ? cfg.comfyModelsDir.trim() : '',
    comfyPythonPath: typeof cfg.comfyPythonPath === 'string' ? cfg.comfyPythonPath.trim() : '',
    comfyLaunchSageAttention: cfg.comfyLaunchSageAttention === true,
    comfyLaunchFastFp16: cfg.comfyLaunchFastFp16 === true,
    comfyLaunchFastFp8: cfg.comfyLaunchFastFp8 === true,
  };
}

/**
 * Normalize `config.comfyProfiles` & `config.activeComfyProfileId`, and mirror
 * active profile fields onto top-level legacy config fields so both stay 100% in sync.
 */
export function normalizeConfigWithProfiles(config, { syncFromTopLevel = false } = {}) {
  if (!config || typeof config !== 'object') return { migrated: false, activeProfile: null };
  let migrated = false;
  const rawList = Array.isArray(config.comfyProfiles) ? config.comfyProfiles : [];
  const deduped = [];
  const seen = new Set();

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!SAFE_PROFILE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    deduped.push({
      id,
      name: sanitizeProfileName(item.name, id === 'default' ? '默认实例' : 'ComfyUI 实例'),
      ...extractProfileFieldsFromConfig(item),
      updatedAt: Number(item.updatedAt) || Date.now(),
    });
    if (deduped.length >= MAX_COMFY_PROFILES) break;
  }

  if (!deduped.length) {
    deduped.push({
      id: 'default',
      name: '默认实例',
      ...extractProfileFieldsFromConfig(config),
      updatedAt: Date.now(),
    });
    migrated = true;
  }

  let activeId = String(config.activeComfyProfileId || '').trim();
  let active = deduped.find((p) => p.id === activeId);
  if (!active) {
    active = deduped[0];
    activeId = active.id;
    migrated = true;
  }

  if (syncFromTopLevel) {
    const topFields = extractProfileFieldsFromConfig(config);
    for (const f of PROFILE_MIRROR_FIELDS) {
      active[f] = topFields[f];
    }
    active.updatedAt = Date.now();
  } else {
    for (const f of PROFILE_MIRROR_FIELDS) {
      config[f] = active[f];
    }
  }

  config.comfyProfiles = deduped;
  config.activeComfyProfileId = activeId;
  if (!Number.isInteger(config.configRevision) || config.configRevision < 1) {
    config.configRevision = 1;
  }
  return { migrated, activeProfile: active };
}

export function validateProfileInput(input = {}, { validatePythonPathFn = null } = {}) {
  const name = sanitizeProfileName(input.name, '');
  if (!name) {
    return { ok: false, error: '请填写实例名称（例如：ComfyUI-Desktop 或 秋叶整合包）' };
  }
  let comfyUrl = 'http://127.0.0.1:8188';
  try {
    comfyUrl = validateComfyUrl(input.comfyUrl || 'http://127.0.0.1:8188');
  } catch (err) {
    return { ok: false, error: err?.message || 'ComfyUI 地址无效（仅允许 127.0.0.1 / localhost）' };
  }

  const comfyDir = String(input.comfyDir || '').trim();
  if (comfyDir) {
    if (/[\0\r\n]/.test(comfyDir)) return { ok: false, error: 'ComfyUI 目录包含非法字符' };
    try {
      const resolved = path.resolve(comfyDir);
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: `ComfyUI 目录无效或为符号链接：${resolved}` };
      }
    } catch {
      return { ok: false, error: `指定的 ComfyUI 目录不存在：${comfyDir}` };
    }
  }

  let comfyModelsDir = String(input.comfyModelsDir || '').trim();
  if (comfyModelsDir) {
    const r = resolvePrimaryModelsRoot({ comfyModelsDir });
    if (!r.ok || !r.modelsDir) {
      return { ok: false, error: r.error || `独立模型目录无效：${comfyModelsDir}` };
    }
    comfyModelsDir = r.modelsDir;
  }

  let comfyPythonPath = String(input.comfyPythonPath || '').trim();
  if (comfyPythonPath && typeof validatePythonPathFn === 'function') {
    const pyRes = validatePythonPathFn(comfyPythonPath);
    if (!pyRes.ok) return { ok: false, error: pyRes.error };
    comfyPythonPath = pyRes.value;
  }

  return {
    ok: true,
    value: {
      name,
      comfyUrl,
      comfyDir,
      comfyModelsDir,
      comfyPythonPath,
      comfyLaunchSageAttention: input.comfyLaunchSageAttention === true,
      comfyLaunchFastFp16: input.comfyLaunchFastFp16 === true,
      comfyLaunchFastFp8: input.comfyLaunchFastFp8 === true,
    },
  };
}

export function upsertProfileInConfig(config, input = {}, { validatePythonPathFn = null } = {}) {
  normalizeConfigWithProfiles(config);
  const v = validateProfileInput(input, { validatePythonPathFn });
  if (!v.ok) {
    throw Object.assign(new Error(v.error), { status: 400 });
  }
  const reqId = String(input.id || '').trim();
  let target = reqId ? config.comfyProfiles.find((p) => p.id === reqId) : null;
  if (reqId && !target) {
    throw Object.assign(new Error('要更新的 ComfyUI 实例不存在'), { status: 404 });
  }
  if (!target) {
    if (config.comfyProfiles.length >= MAX_COMFY_PROFILES) {
      throw Object.assign(new Error(`最多保存 ${MAX_COMFY_PROFILES} 个 ComfyUI 实例`), { status: 400 });
    }
    const id = `cprof_${crypto.randomBytes(4).toString('hex')}`;
    target = { id, ...v.value, updatedAt: Date.now() };
    config.comfyProfiles.push(target);
  } else {
    Object.assign(target, v.value, { updatedAt: Date.now() });
  }
  // If editing the active profile, immediately mirror onto top-level config
  normalizeConfigWithProfiles(config, { syncFromTopLevel: false });
  config.configRevision = (Number(config.configRevision) || 1) + 1;
  return target;
}

export function activateProfileInConfig(config, profileId) {
  normalizeConfigWithProfiles(config);
  const id = String(profileId || '').trim();
  const target = config.comfyProfiles.find((p) => p.id === id);
  if (!target) {
    throw Object.assign(new Error('目标 ComfyUI 实例不存在'), { status: 404 });
  }
  config.activeComfyProfileId = target.id;
  normalizeConfigWithProfiles(config, { syncFromTopLevel: false });
  config.configRevision = (Number(config.configRevision) || 1) + 1;
  return target;
}

export function deleteProfileInConfig(config, profileId, { runningManagedProfileId = '' } = {}) {
  normalizeConfigWithProfiles(config);
  const id = String(profileId || '').trim();
  const idx = config.comfyProfiles.findIndex((p) => p.id === id);
  if (idx < 0) {
    throw Object.assign(new Error('目标 ComfyUI 实例不存在'), { status: 404 });
  }
  if (config.comfyProfiles.length <= 1) {
    throw Object.assign(new Error('至少需要保留一个 ComfyUI 实例'), { status: 400 });
  }
  if (config.activeComfyProfileId === id) {
    throw Object.assign(new Error('无法删除当前正在使用的实例，请先切换到其他实例'), { status: 409 });
  }
  if (runningManagedProfileId && runningManagedProfileId === id) {
    throw Object.assign(new Error('该实例托管启动的 ComfyUI 进程仍在运行，请先停止后再删除'), { status: 409 });
  }
  const [removed] = config.comfyProfiles.splice(idx, 1);
  config.configRevision = (Number(config.configRevision) || 1) + 1;
  return removed;
}

export function sanitizeProfilesForViewer(profiles = [], activeId = '', isLocal = false) {
  return (Array.isArray(profiles) ? profiles : []).map((p) => ({
    id: p.id,
    name: p.name,
    active: p.id === activeId,
    comfyUrl: p.comfyUrl,
    comfyDir: isLocal ? (p.comfyDir || '') : (p.comfyDir ? '[HOST_COMFY_DIR]' : ''),
    comfyModelsDir: isLocal ? (p.comfyModelsDir || '') : (p.comfyModelsDir ? '[HOST_MODELS_DIR]' : ''),
    comfyPythonPath: isLocal ? (p.comfyPythonPath || '') : (p.comfyPythonPath ? '[HOST_PYTHON]' : ''),
    comfyLaunchSageAttention: p.comfyLaunchSageAttention === true,
    comfyLaunchFastFp16: p.comfyLaunchFastFp16 === true,
    comfyLaunchFastFp8: p.comfyLaunchFastFp8 === true,
    updatedAt: Number(p.updatedAt) || 0,
  }));
}
