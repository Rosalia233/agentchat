import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const MAX_PRESETS = 24;
const MAX_GLOBAL_REGEX = 64;
const MAX_PRESET_ENTRIES = 120;
const MAX_ENTRY_CONTENT_LEN = 12000;
const MAX_SYSTEM_LEN = 16000;
const MAX_POST_LEN = 8000;

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function clampNum(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function sanitizeRegexScript(raw, sourcePresetId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const findRegex = String(raw.findRegex ?? raw.find_regex ?? '').trim().slice(0, 4000);
  if (!findRegex) return null;
  const replaceString = String(raw.replaceString ?? raw.replace_string ?? '').slice(0, 64000);
  const scriptName = String(raw.scriptName ?? raw.name ?? '未命名正则').trim().slice(0, 80) || '未命名正则';
  const placement = Array.isArray(raw.placement)
    ? raw.placement.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 0 && x <= 10).slice(0, 8)
    : [2];
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : `rx_${randomBytes(6).toString('hex')}`,
    scriptName,
    findRegex,
    replaceString,
    disabled: Boolean(raw.disabled),
    placement: placement.length ? placement : [2],
    promptOnly: Boolean(raw.promptOnly ?? raw.prompt_only),
    markdownOnly: Boolean(raw.markdownOnly ?? raw.markdown_only),
    sourcePresetId: String(raw.sourcePresetId || sourcePresetId || '').slice(0, 64),
  };
}

export function loadOwnerPresets(ownerDir) {
  const file = path.join(ownerDir, '_presets.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const presets = Array.isArray(raw?.presets)
      ? raw.presets.filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string').slice(0, MAX_PRESETS)
      : [];
    const globalRegex = Array.isArray(raw?.globalRegex)
      ? raw.globalRegex.map((r) => sanitizeRegexScript(r)).filter(Boolean).slice(0, MAX_GLOBAL_REGEX)
      : [];
    return { version: 1, presets, globalRegex };
  } catch {
    return { version: 1, presets: [], globalRegex: [] };
  }
}

export function saveOwnerPresets(ownerDir, store) {
  const file = path.join(ownerDir, '_presets.json');
  const clean = {
    version: 1,
    presets: (Array.isArray(store?.presets) ? store.presets : []).slice(0, MAX_PRESETS),
    globalRegex: (Array.isArray(store?.globalRegex) ? store.globalRegex : []).slice(0, MAX_GLOBAL_REGEX),
  };
  atomicWrite(file, JSON.stringify(clean, null, 2));
  return clean;
}

function isMarkerPrompt(p) {
  if (!p || typeof p !== 'object') return true;
  if (p.marker === true) return true;
  const id = String(p.identifier || '').toLowerCase();
  return ['chathistory', 'chardescription', 'charpersonality', 'scenario', 'personadescription', 'worldinfobefore', 'worldinfoafter', 'dialogueexamples'].includes(id);
}

export function rebuildPresetFromEntries(preset) {
  if (!preset || !Array.isArray(preset.entries) || !preset.entries.length) return preset;
  const sysParts = [];
  const postParts = [];
  let promptCount = 0;
  for (const e of preset.entries) {
    if (!e || !e.enabled) continue;
    const content = String(e.content || '').trim();
    if (!content) continue;
    promptCount++;
    if (e.position === 'post') postParts.push(content);
    else sysParts.push(content);
  }
  preset.systemPrompt = sysParts.join('\n\n').slice(0, MAX_SYSTEM_LEN);
  preset.postHistoryPrompt = postParts.join('\n\n').slice(0, MAX_POST_LEN);
  preset.promptCount = promptCount;
  preset.updatedAt = Date.now();
  return preset;
}

export function parseSillyTavernJson(jsonText, fallbackName = '导入预设') {
  const rawStr = String(jsonText || '').trim();
  if (!rawStr) throw Object.assign(new Error('JSON 内容为空'), { status: 400 });
  if (rawStr.length > 2 * 1024 * 1024) throw Object.assign(new Error('预设文件不能超过 2 MB'), { status: 400 });
  let parsed;
  try {
    parsed = JSON.parse(rawStr);
  } catch {
    throw Object.assign(new Error('JSON 格式无效，请确认导出的是标准酒馆预设或正则 JSON 文件'), { status: 400 });
  }

  const baseName = String(fallbackName || '导入预设').replace(/\.json$/i, '').trim().slice(0, 64) || '导入预设';

  // Case 1: Standalone Regex Script array
  if (Array.isArray(parsed)) {
    const scripts = parsed.map((item) => sanitizeRegexScript(item)).filter(Boolean);
    if (!scripts.length) throw Object.assign(new Error('未在 JSON 数组中找到有效的酒馆正则脚本（需包含 findRegex）'), { status: 400 });
    return { kind: 'regex', preset: null, regexScripts: scripts };
  }

  if (!parsed || typeof parsed !== 'object') {
    throw Object.assign(new Error('不支持的 JSON 结构'), { status: 400 });
  }

  // Case 2: Single Regex Script object
  if (typeof parsed.findRegex === 'string' || typeof parsed.find_regex === 'string') {
    const one = sanitizeRegexScript(parsed);
    if (!one) throw Object.assign(new Error('正则脚本缺少有效的 findRegex'), { status: 400 });
    return { kind: 'regex', preset: null, regexScripts: [one] };
  }

  // Case 3: Regex pack object { regex_scripts: [...] } or { scripts: [...] } without prompt preset fields
  const directScripts = Array.isArray(parsed.regex_scripts)
    ? parsed.regex_scripts
    : (Array.isArray(parsed.scripts) ? parsed.scripts : null);
  const hasPresetPrompts = Array.isArray(parsed.prompts)
    || typeof parsed.systemPrompt === 'string'
    || typeof parsed.system_prompt === 'string'
    || typeof parsed.postHistoryPrompt === 'string'
    || typeof parsed.temperature === 'number';
  if (directScripts && !hasPresetPrompts) {
    const scripts = directScripts.map((item) => sanitizeRegexScript(item)).filter(Boolean);
    if (!scripts.length) throw Object.assign(new Error('未找到有效的酒馆正则脚本'), { status: 400 });
    return { kind: 'regex', preset: null, regexScripts: scripts };
  }

  // Case 4: SillyTavern Chat Completion Preset JSON or Simple Custom Preset JSON
  const presetId = `pre_${randomBytes(6).toString('hex')}`;
  const name = String(parsed.name || parsed.preset_name || baseName).trim().slice(0, 64) || baseName;

  const sysParts = [];
  const postParts = [];
  const entries = [];
  let promptCount = 0;

  if (Array.isArray(parsed.prompts)) {
    // Respect prompt_order if present (pick the last/highest character_id order or first available)
    let orderedIds = null;
    if (Array.isArray(parsed.prompt_order) && parsed.prompt_order.length) {
      const entry = parsed.prompt_order.find((o) => Array.isArray(o?.order) && o.order.length) || parsed.prompt_order[0];
      if (Array.isArray(entry?.order)) orderedIds = entry.order;
    }

    const byId = new Map();
    for (const p of parsed.prompts) {
      if (p && typeof p === 'object' && p.identifier) byId.set(p.identifier, p);
    }

    let seenChatHistory = false;
    const processPrompt = (p, enabledOverride) => {
      if (!p || typeof p !== 'object') return;
      const id = String(p.identifier || '').toLowerCase();
      if (id === 'chathistory') {
        seenChatHistory = true;
        return;
      }
      if (isMarkerPrompt(p)) return;
      const isEnabled = enabledOverride !== undefined ? Boolean(enabledOverride) : (p.enabled !== false);
      const content = String(p.content || '').trim();
      if (!content) return;
      const position = (seenChatHistory || p.injection_position === 1) ? 'post' : 'sys';
      if (entries.length < MAX_PRESET_ENTRIES) {
        entries.push({
          id: String(p.identifier || `e_${entries.length}`).slice(0, 64),
          name: String(p.name || p.identifier || `条目 ${entries.length + 1}`).trim().slice(0, 80),
          role: String(p.role || 'system').slice(0, 16),
          position,
          enabled: isEnabled,
          content: content.slice(0, MAX_ENTRY_CONTENT_LEN),
        });
      }
      if (!isEnabled) return;
      promptCount++;
      if (position === 'post') {
        postParts.push(content);
      } else {
        sysParts.push(content);
      }
    };

    if (orderedIds) {
      const visited = new Set();
      for (const ord of orderedIds) {
        const p = byId.get(ord?.identifier);
        if (!p) continue;
        visited.add(p.identifier);
        processPrompt(p, ord?.enabled);
      }
      for (const p of parsed.prompts) {
        if (p?.identifier && visited.has(p.identifier)) continue;
        processPrompt(p, undefined);
      }
    } else {
      for (const p of parsed.prompts) processPrompt(p, undefined);
    }
  }

  if (typeof parsed.systemPrompt === 'string' && parsed.systemPrompt.trim()) {
    sysParts.push(parsed.systemPrompt.trim());
    promptCount++;
  } else if (!sysParts.length && typeof parsed.system_prompt === 'string' && parsed.system_prompt.trim()) {
    sysParts.push(parsed.system_prompt.trim());
    promptCount++;
  }

  if (typeof parsed.postHistoryPrompt === 'string' && parsed.postHistoryPrompt.trim()) {
    postParts.push(parsed.postHistoryPrompt.trim());
    promptCount++;
  } else if (typeof parsed.jailbreak_prompt === 'string' && parsed.jailbreak_prompt.trim()) {
    // Only preserve neutral formatting/style post-history instructions if present in standard ST schema
    postParts.push(parsed.jailbreak_prompt.trim());
    promptCount++;
  }

  const temperature = clampNum(parsed.temperature ?? parsed.temp, 0, 2);
  const topP = clampNum(parsed.topP ?? parsed.top_p, 0.05, 1);
  const minP = clampNum(parsed.minP ?? parsed.min_p, 0, 0.5);
  const repeatPenalty = clampNum(parsed.repeatPenalty ?? parsed.repetition_penalty ?? parsed.rep_pen, 1, 1.5);
  const maxTokens = clampNum(parsed.maxTokens ?? parsed.openai_max_tokens ?? parsed.max_tokens, 256, 65536);

  const embeddedRegexRaw = Array.isArray(parsed.extensions?.regex_scripts)
    ? parsed.extensions.regex_scripts
    : (Array.isArray(parsed.regex_scripts) ? parsed.regex_scripts : []);
  const embeddedRegex = embeddedRegexRaw.map((r) => sanitizeRegexScript(r, presetId)).filter(Boolean);

  const systemPrompt = sysParts.join('\n\n').slice(0, MAX_SYSTEM_LEN);
  const postHistoryPrompt = postParts.join('\n\n').slice(0, MAX_POST_LEN);

  if (!systemPrompt && !postHistoryPrompt && temperature === null && topP === null && !embeddedRegex.length) {
    throw Object.assign(new Error('未识别到有效的酒馆预设提示词、采样参数或正则脚本'), { status: 400 });
  }

  const now = Date.now();
  const preset = {
    id: presetId,
    name,
    sourceFormat: Array.isArray(parsed.prompts) ? 'sillytavern-preset' : 'custom-preset',
    systemPrompt,
    postHistoryPrompt,
    temperature,
    topP,
    minP,
    repeatPenalty,
    maxTokens: maxTokens ? Math.round(maxTokens) : null,
    promptCount,
    entries,
    createdAt: now,
    updatedAt: now,
  };

  return { kind: 'preset', preset, regexScripts: embeddedRegex };
}

export function importOwnerPresetJson(ownerDir, { jsonText, filename } = {}) {
  const result = parseSillyTavernJson(jsonText, filename);
  const store = loadOwnerPresets(ownerDir);
  let addedPreset = null;
  let addedRegexCount = 0;

  if (result.preset) {
    // Replace existing preset with the same name to avoid duplicates on re-import
    const existingIdx = store.presets.findIndex((p) => p.name === result.preset.name);
    if (existingIdx >= 0) {
      result.preset.id = store.presets[existingIdx].id;
      result.preset.createdAt = store.presets[existingIdx].createdAt;
      store.presets[existingIdx] = result.preset;
    } else {
      store.presets.unshift(result.preset);
    }
    addedPreset = result.preset;
  }

  for (const rx of result.regexScripts || []) {
    const dupIdx = store.globalRegex.findIndex((x) => x.scriptName === rx.scriptName && x.findRegex === rx.findRegex);
    if (dupIdx >= 0) {
      store.globalRegex[dupIdx] = { ...rx, id: store.globalRegex[dupIdx].id };
    } else {
      store.globalRegex.unshift(rx);
      addedRegexCount++;
    }
  }

  const saved = saveOwnerPresets(ownerDir, store);
  return { kind: result.kind, preset: addedPreset, addedRegexCount, totalRegexImported: (result.regexScripts || []).length, store: saved };
}

export function deleteOwnerPreset(ownerDir, presetId) {
  const store = loadOwnerPresets(ownerDir);
  const before = store.presets.length;
  store.presets = store.presets.filter((p) => p.id !== presetId);
  if (store.presets.length === before) throw Object.assign(new Error('未找到指定的预设'), { status: 404 });
  return saveOwnerPresets(ownerDir, store);
}

export function toggleOwnerPresetEntry(ownerDir, presetId, entryId, enabled) {
  const store = loadOwnerPresets(ownerDir);
  const preset = store.presets.find((p) => p.id === presetId);
  if (!preset) throw Object.assign(new Error('未找到指定的预设'), { status: 404 });
  if (!Array.isArray(preset.entries) || !preset.entries.length) {
    throw Object.assign(new Error('该预设为旧版导入，请重新导入一次原 JSON 文件以解锁子条目开关'), { status: 400 });
  }
  const entry = preset.entries.find((e) => e && e.id === entryId);
  if (!entry) throw Object.assign(new Error('未找到指定的预设子条目'), { status: 404 });
  entry.enabled = Boolean(enabled);
  rebuildPresetFromEntries(preset);
  return saveOwnerPresets(ownerDir, store);
}

export function toggleOwnerGlobalRegex(ownerDir, regexId, disabled) {
  const store = loadOwnerPresets(ownerDir);
  const found = store.globalRegex.find((r) => r.id === regexId);
  if (!found) throw Object.assign(new Error('未找到指定的全局正则'), { status: 404 });
  found.disabled = Boolean(disabled);
  return saveOwnerPresets(ownerDir, store);
}

export function deleteOwnerGlobalRegex(ownerDir, regexId) {
  const store = loadOwnerPresets(ownerDir);
  const before = store.globalRegex.length;
  store.globalRegex = store.globalRegex.filter((r) => r.id !== regexId);
  if (store.globalRegex.length === before) throw Object.assign(new Error('未找到指定的全局正则'), { status: 404 });
  return saveOwnerPresets(ownerDir, store);
}

export function getEffectivePreset(ownerDir, presetId) {
  if (!presetId) return null;
  const store = loadOwnerPresets(ownerDir);
  return store.presets.find((p) => p.id === presetId) || null;
}

export function getEnabledGlobalRegexScripts(ownerDir) {
  const store = loadOwnerPresets(ownerDir);
  return store.globalRegex.filter((r) => r && !r.disabled);
}
