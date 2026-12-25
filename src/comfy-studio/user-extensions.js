/**
 * Declarative User Mod / Extension Pack Loader (`src/comfy-studio/user-extensions.js`).
 *
 * Security & Sandbox Guarantees:
 * - Pure declarative JSON packs (`*.ext.json`) — ZERO arbitrary code execution (`eval`/`Function`/dynamic `import`).
 * - Scans only top-level regular files inside `<dataDir>/extensions/` (ignores symlinks, subdirs, oversized >64KB files).
 * - Strict schema validation on `promptMacros`, `quickCommands`, and allowlisted CSS `themeVars` (hex/rgb/rgba only).
 * - Atomic `.disabled.json` persistence for toggling individual user mods on/off.
 */

import fs from 'node:fs';
import path from 'node:path';

const SAFE_MOD_ID_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/;
const MAX_PACK_FILES = 32;
const MAX_PACK_BYTES = 64 * 1024;
const MAX_MACROS_PER_PACK = 12;
const MAX_COMMANDS_PER_PACK = 8;

const ALLOWED_THEME_VARS = new Set([
  '--panel-bg',
  '--panel',
  '--panel-2',
  '--text',
  '--muted-text',
  '--line',
  '--accent',
]);

const SAFE_CSS_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

function stripControl(s = '', maxLen = 200) {
  return String(s || '').replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, maxLen);
}

export const STARTER_MOD_TEMPLATE = {
  manifestVersion: 1,
  id: 'my-first-mod',
  name: '我的第一个魔改包',
  version: '1.0.0',
  author: 'Community',
  description: '官方 30 行入门魔改模板：一键注入常用画质/光影提词宏，以及 Alt+1 快捷指令。复制并修改此文件即可打造自己的专属工具！',
  promptMacros: [
    {
      id: 'cinematic-light',
      label: '电影光影补词',
      mode: 'append',
      positive: 'cinematic lighting, soft rim light, volumetric light, crisp focus, masterpiece',
      negative: 'flat lighting, muddy colors, washed out',
    },
    {
      id: 'clean-portrait',
      label: '干净特写起手',
      mode: 'prepend',
      positive: 'best quality, newest, highres, detailed eyes, clean lineart',
      negative: 'worst quality, low quality, blurry, jpeg artifacts',
    },
  ],
  quickCommands: [
    {
      id: 'insert-quality-tags',
      label: '插入高质量通用起手词',
      action: 'insert_prompt',
      text: 'masterpiece, best quality, newest, highres, sharp focus',
    },
  ],
};

export function validateUserModPack(raw, fileName = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('扩展包内容必须是 JSON 对象');
  }
  if (raw.manifestVersion !== 1) {
    throw new Error(`不支持的 manifestVersion：${raw.manifestVersion}`);
  }
  const id = String(raw.id || '').trim();
  if (!SAFE_MOD_ID_RE.test(id)) {
    throw new Error(`非法的扩展包 ID（仅限小写字母/数字/._-）：${id}`);
  }
  const name = stripControl(raw.name, 48);
  if (!name) throw new Error(`扩展包 ${id} 缺少 name`);
  const version = stripControl(raw.version || '1.0.0', 24);
  const author = stripControl(raw.author || 'Local User', 36);
  const description = stripControl(raw.description || '', 220);

  const promptMacros = [];
  if (Array.isArray(raw.promptMacros)) {
    for (const m of raw.promptMacros.slice(0, MAX_MACROS_PER_PACK)) {
      if (!m || typeof m !== 'object') continue;
      const mid = stripControl(m.id || `macro-${promptMacros.length + 1}`, 36);
      const label = stripControl(m.label, 28);
      const positive = stripControl(m.positive || '', 800);
      const negative = stripControl(m.negative || '', 600);
      if (!label || (!positive && !negative)) continue;
      const mode = ['append', 'prepend', 'replace'].includes(m.mode) ? m.mode : 'append';
      promptMacros.push({ id: mid, label, mode, positive, negative });
    }
  }

  const quickCommands = [];
  if (Array.isArray(raw.quickCommands)) {
    for (const c of raw.quickCommands.slice(0, MAX_COMMANDS_PER_PACK)) {
      if (!c || typeof c !== 'object') continue;
      const cid = stripControl(c.id || `cmd-${quickCommands.length + 1}`, 36);
      const label = stripControl(c.label, 42);
      const action = ['insert_prompt', 'copy_text'].includes(c.action) ? c.action : 'insert_prompt';
      const text = stripControl(c.text || '', 800);
      if (!label || !text) continue;
      quickCommands.push({ id: cid, label, action, text });
    }
  }

  const themeVars = {};
  if (raw.themeVars && typeof raw.themeVars === 'object' && !Array.isArray(raw.themeVars)) {
    for (const [k, v] of Object.entries(raw.themeVars)) {
      if (!ALLOWED_THEME_VARS.has(k)) continue;
      const val = String(v || '').trim();
      if (!SAFE_CSS_COLOR_RE.test(val)) continue;
      themeVars[k] = val;
    }
  }

  return {
    manifestVersion: 1,
    id,
    name,
    version,
    author,
    description,
    fileName: stripControl(fileName, 80),
    promptMacros,
    quickCommands,
    themeVars,
  };
}

export function createUserExtensionsManager({ dataDir }) {
  const extensionsDir = path.join(path.resolve(dataDir), 'extensions');
  const disabledFile = path.join(extensionsDir, '.disabled.json');
  let cachedMods = [];
  let cachedErrors = [];
  let disabledIds = new Set();

  function loadDisabledSet() {
    try {
      if (!fs.existsSync(disabledFile)) return new Set();
      const parsed = JSON.parse(fs.readFileSync(disabledFile, 'utf8'));
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
    } catch {
      return new Set();
    }
  }

  function saveDisabledSet(nextSet) {
    fs.mkdirSync(extensionsDir, { recursive: true });
    const tmp = `${disabledFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...nextSet], null, 2), 'utf8');
    fs.renameSync(tmp, disabledFile);
  }

  function scan() {
    disabledIds = loadDisabledSet();
    const mods = [];
    const errors = [];
    const seenIds = new Set();

    if (!fs.existsSync(extensionsDir)) {
      cachedMods = [];
      cachedErrors = [];
      return getState();
    }

    let entries = [];
    try {
      entries = fs.readdirSync(extensionsDir, { withFileTypes: true });
    } catch (err) {
      cachedMods = [];
      cachedErrors = [{ fileName: 'extensions/', error: err?.message || '无法读取目录' }];
      return getState();
    }

    const jsonFiles = entries
      .filter((e) => !e.isSymbolicLink() && e.isFile() && e.name.toLowerCase().endsWith('.ext.json'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_PACK_FILES);

    for (const entry of jsonFiles) {
      const full = path.join(extensionsDir, entry.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (st.size > MAX_PACK_BYTES) {
          errors.push({ fileName: entry.name, error: `文件超过 64KB 大小上限（${Math.round(st.size / 1024)}KB）` });
          continue;
        }
        const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        const validated = validateUserModPack(raw, entry.name);
        if (seenIds.has(validated.id)) {
          errors.push({ fileName: entry.name, error: `重复的扩展包 ID：${validated.id}` });
          continue;
        }
        seenIds.add(validated.id);
        mods.push({
          ...validated,
          enabled: !disabledIds.has(validated.id),
        });
      } catch (err) {
        errors.push({ fileName: entry.name, error: err?.message || 'JSON 解析失败' });
      }
    }

    cachedMods = mods;
    cachedErrors = errors;
    return getState();
  }

  function getState() {
    return {
      extensionsDir,
      mods: cachedMods.map((m) => ({ ...m, enabled: !disabledIds.has(m.id) })),
      errors: cachedErrors.slice(),
    };
  }

  function setEnabled(id, enabled) {
    const cleanId = String(id || '').trim();
    if (!SAFE_MOD_ID_RE.test(cleanId)) throw new Error(`非法的扩展包 ID：${cleanId}`);
    const target = cachedMods.find((m) => m.id === cleanId);
    if (!target) throw new Error(`未找到扩展包：${cleanId}`);
    const next = new Set(disabledIds);
    if (enabled) next.delete(cleanId);
    else next.add(cleanId);
    saveDisabledSet(next);
    disabledIds = next;
    return getState();
  }

  function installStarterTemplate() {
    fs.mkdirSync(extensionsDir, { recursive: true });
    const targetPath = path.join(extensionsDir, 'my-first-mod.ext.json');
    let created = false;
    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, JSON.stringify(STARTER_MOD_TEMPLATE, null, 2), 'utf8');
      created = true;
    }
    const state = scan();
    return { ...state, created, templatePath: targetPath };
  }

  scan();

  return {
    extensionsDir,
    scan,
    getState,
    setEnabled,
    installStarterTemplate,
  };
}
