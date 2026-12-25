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

export const OFFICIAL_MOD_CATALOG = [
  STARTER_MOD_TEMPLATE,
  {
    manifestVersion: 1,
    id: 'anime-lighting-presets',
    name: '二次元光影与质感提词宏',
    version: '1.0.0',
    author: 'Agent Chat Official',
    description: '内置 4 组高频二次元画面氛围与材质预设（逆光发丝光晕、通透日系自然光、暗夜霓虹电影感、细腻丝绸织物质感），点击即注入。',
    promptMacros: [
      {
        id: 'backlight-halo',
        label: '逆光发丝光晕',
        mode: 'append',
        positive: 'backlighting, sunlit hair halo, soft lens flare, luminous skin, depth of field',
        negative: 'harsh shadow, muddy lighting, overexposed',
      },
      {
        id: 'airy-daylight',
        label: '通透日系自然光',
        mode: 'append',
        positive: 'soft natural daylight, airy atmosphere, clean pastel tones, crisp delicate lineart',
        negative: 'dark moody, oversaturated, heavy grain',
      },
      {
        id: 'neon-cinema',
        label: '暗夜霓虹电影感',
        mode: 'append',
        positive: 'night city bokeh, subtle cyan and amber rim light, cinematic color grading, glossy reflections',
        negative: 'daylight, flat lighting, washed out',
      },
      {
        id: 'silky-fabric',
        label: '细腻丝绸织物质感',
        mode: 'append',
        positive: 'fine nylon sheen, soft fabric folds, clean smooth shading, delicate material texture',
        negative: 'wrinkled mess, noisy texture, plastic sheen',
      },
    ],
    quickCommands: [],
  },
  {
    manifestVersion: 1,
    id: 'portrait-fix-macros',
    name: '人像防崩坏与构图起手包',
    version: '1.0.0',
    author: 'Agent Chat Official',
    description: '一键追加手脚/关节防崩坏负向词、特写五官精修词与全身防裁切构图起手，抽卡更稳。',
    promptMacros: [
      {
        id: 'anti-anatomy-bug',
        label: '手脚防崩坏补强',
        mode: 'append',
        positive: 'anatomically correct, clean proportions, natural pose',
        negative: 'extra fingers, fused toes, mutated hands, bad anatomy, extra limbs, distorted feet',
      },
      {
        id: 'full-body-framing',
        label: '全身不裁切构图',
        mode: 'prepend',
        positive: 'full body shot, head to toe in frame, centered composition, wide margin',
        negative: 'cropped feet, cropped head, cut off, out of frame',
      },
      {
        id: 'face-detail-boost',
        label: '五官精致特写',
        mode: 'append',
        positive: 'beautiful detailed eyes, crisp eyelashes, delicate facial expression, sharp focus on face',
        negative: 'asymmetrical eyes, blurry face, lowres',
      },
    ],
    quickCommands: [],
  },
  {
    manifestVersion: 1,
    id: 'warm-graphite-theme',
    name: '深暖石墨护眼主题包',
    version: '1.0.0',
    author: 'Agent Chat Official',
    description: '纯声明式 CSS 变量主题魔改：微调界面为低对比深暖石墨炭灰 + 柔和琥珀点缀，夜间长时间使用更护眼，停用即秒还原。',
    promptMacros: [],
    quickCommands: [],
    themeVars: {
      '--panel-bg': '#1d1c1b',
      '--panel': '#272524',
      '--panel-2': '#32302e',
      '--text': '#eceae6',
      '--muted-text': '#9a958d',
      '--accent': '#d4a359',
    },
  },
  {
    manifestVersion: 1,
    id: 'chat-dev-snippets',
    name: '开发与提示词 Alt+1 快捷包',
    version: '1.0.0',
    author: 'Agent Chat Official',
    description: '往 Alt+1 命令面板注入 3 条高频效率指令：一键复制 Code Review 审查模板、Bug 复现模板与画面中译英润色模板。',
    promptMacros: [],
    quickCommands: [
      {
        id: 'copy-review-tpl',
        label: '复制 Code Review 审查模板',
        action: 'copy_text',
        text: '请按 P0/P1/P2 审查以下改动，重点排查并发竞态、边界条件、资源泄漏与安全风险，仅列出真实可复现的问题与最小修复方案：',
      },
      {
        id: 'copy-bug-tpl',
        label: '复制 Bug 反馈结构化模板',
        action: 'copy_text',
        text: '【问题现象】\n【复现步骤】\n【预期结果】\n【实际结果/报错截图】',
      },
      {
        id: 'copy-prompt-polish',
        label: '复制画面描述转英文提词模板',
        action: 'copy_text',
        text: '请把下面这段中文画面描述转换成高质量 ComfyUI 英文标签提示词（逗号分隔，保留主体、穿搭、光影、镜头与画质词）：',
      },
    ],
  },
];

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

    const allJsonFiles = entries
      .filter((e) => !e.isSymbolicLink() && e.isFile() && e.name.toLowerCase().endsWith('.ext.json'))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (allJsonFiles.length > MAX_PACK_FILES) {
      errors.push({
        fileName: 'extensions/',
        error: `魔改包数量超过 ${MAX_PACK_FILES} 个上限，已跳过其余 ${allJsonFiles.length - MAX_PACK_FILES} 个文件`,
      });
    }
    const jsonFiles = allJsonFiles.slice(0, MAX_PACK_FILES);

    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    for (const entry of jsonFiles) {
      const full = path.join(extensionsDir, entry.name);
      let fd = null;
      try {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        fd = fs.openSync(full, openFlags);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        if (st.size > MAX_PACK_BYTES) {
          errors.push({ fileName: entry.name, error: `文件超过 64KB 大小上限（${Math.round(st.size / 1024)}KB）` });
          continue;
        }
        const raw = JSON.parse(fs.readFileSync(fd, 'utf8'));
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
      } finally {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch {}
        }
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
    return installPack({ catalogId: 'my-first-mod', overwrite: false });
  }

  function getCatalog() {
    const installedIds = new Set(cachedMods.map((m) => m.id));
    return OFFICIAL_MOD_CATALOG.map((item) => ({
      ...item,
      installed: installedIds.has(item.id),
      enabled: installedIds.has(item.id) && !disabledIds.has(item.id),
    }));
  }

  function installPack({ catalogId = '', pack = null, overwrite = true } = {}) {
    let rawPack = pack;
    if (catalogId) {
      const found = OFFICIAL_MOD_CATALOG.find((x) => x.id === String(catalogId).trim());
      if (!found) throw new Error(`未在魔改广场找到扩展包：${catalogId}`);
      rawPack = found;
    }
    const validated = validateUserModPack(rawPack, `${rawPack?.id || 'mod'}.ext.json`);
    const serialized = JSON.stringify({
      manifestVersion: 1,
      id: validated.id,
      name: validated.name,
      version: validated.version,
      author: validated.author,
      description: validated.description,
      promptMacros: validated.promptMacros,
      quickCommands: validated.quickCommands,
      ...(Object.keys(validated.themeVars).length ? { themeVars: validated.themeVars } : {}),
    }, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PACK_BYTES) {
      throw new Error('扩展包内容超过 64KB 大小上限');
    }
    fs.mkdirSync(extensionsDir, { recursive: true });
    const targetPath = path.join(extensionsDir, `${validated.id}.ext.json`);
    if (path.dirname(path.resolve(targetPath)) !== path.resolve(extensionsDir)) {
      throw new Error('非法的扩展包写入路径');
    }
    let created = false;
    if (!fs.existsSync(targetPath) || overwrite) {
      created = !fs.existsSync(targetPath);
      const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, 'utf8');
      fs.renameSync(tmp, targetPath);
    }
    // Ensure newly installed mod is enabled
    if (disabledIds.has(validated.id)) {
      const next = new Set(disabledIds);
      next.delete(validated.id);
      saveDisabledSet(next);
      disabledIds = next;
    }
    const state = scan();
    return { ...state, catalog: getCatalog(), created, installedId: validated.id, templatePath: targetPath };
  }

  function uninstallPack(id) {
    const cleanId = String(id || '').trim();
    if (!SAFE_MOD_ID_RE.test(cleanId)) throw new Error(`非法的扩展包 ID：${cleanId}`);
    const target = cachedMods.find((m) => m.id === cleanId);
    const fileName = target?.fileName || `${cleanId}.ext.json`;
    const full = path.join(extensionsDir, path.basename(fileName));
    if (path.dirname(path.resolve(full)) !== path.resolve(extensionsDir)) {
      throw new Error('非法的卸载路径');
    }
    if (fs.existsSync(full)) {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error('拒绝删除非普通文件');
      fs.unlinkSync(full);
    }
    if (disabledIds.has(cleanId)) {
      const next = new Set(disabledIds);
      next.delete(cleanId);
      saveDisabledSet(next);
      disabledIds = next;
    }
    const state = scan();
    return { ...state, catalog: getCatalog() };
  }

  scan();

  return {
    extensionsDir,
    scan,
    getState,
    getCatalog,
    setEnabled,
    installStarterTemplate,
    installPack,
    uninstallPack,
  };
}
