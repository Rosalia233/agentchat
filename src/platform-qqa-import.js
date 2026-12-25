/**
 * 内建「接入本机 QQ Agent」。
 *
 * 群友不需要任何 .cmd、不需要手动绑令牌：
 * 桌面客户端启动时自动扫本机有没有 QQ Agent 的数据目录，
 * 找到就把人设、规则、记忆、插件开关全部导进来。
 *
 * 数据永远留在本机 —— 只读 QQ Agent 的目录，不复制到服务器。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// 与 QQA 的提供商优先级一致；不加载 llm.js，避免启动旧 Bot 的运行时。
export function resolveQqaApiKey(cfg) {
  const usable = (value) => {
    const key = String(value || '').trim();
    return key === '******' ? '' : key;
  };
  const provider = String(cfg?.api?.provider || '').trim();
  if (provider) {
    const key = usable(cfg?.dshProviderKeys?.[provider])
      || usable((cfg?.providers || []).find((item) => item.id === provider)?.apiKey);
    if (key) return key;
  }
  return usable(cfg?.api?.apiKey);
}

/** 常见安装位置（按优先级）。 */
function defaultScanRoots() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roots = [
    home, path.join(home, 'Desktop'), path.join(home, 'Downloads'), path.join(home, 'Documents'),
    process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), local, path.join(local, 'Programs'),
    process.env.ProgramFiles || 'C:\\Program Files', process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial,
    process.cwd(), path.dirname(process.execPath)
  ];
  if (process.platform === 'win32') {
    for (let c = 67; c <= 90; c += 1) {
      const drive = String.fromCharCode(c) + ':\\';
      if (fs.existsSync(drive)) roots.push(drive);
    }
  }
  return [...new Set(roots.filter(Boolean).map(root => path.resolve(root)))];
}

function candidateRoots() {
  const list = [];
  const push = (p) => { if (p) list.push(path.resolve(p)); };

  push(process.env.QQ_AGENT_DATA_DIR);

  for (const base of defaultScanRoots()) {
    for (const name of ['QQ Agent', 'QQAgent', 'qq-agent', 'QQ Agent 0.4', 'QQA']) {
      push(path.join(base, name));
    }
  }
  const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  push(appRoot);
  push(path.resolve(appRoot, '..', '..'));
  if (process.env.QQ_AGENT_DATA_DIR) push(path.dirname(process.env.QQ_AGENT_DATA_DIR));

  try {
    const here = path.dirname(process.execPath);
    push(path.join(here, '..', 'QQ Agent'));
    push(path.join(here, '..', 'QQAgent'));
  } catch { /* 忽略 */ }

  return [...new Set(list)];
}

/** 判断某个目录是不是 QQ Agent 的数据目录。 */
function looksLikeQqaData(dir) {
  try {
    const cfgPath = path.join(dir, 'config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    const persona = typeof cfg.persona === 'string' ? cfg.persona : String(cfg?.persona?.roleText || '');
    if (!persona.trim() || !cfg.api || typeof cfg.api !== 'object') return null;
    return {
      dir,
      name: String(cfg.botName || cfg?.persona?.name || path.basename(dir)),
      personaLength: persona.length,
      hasMemory: fs.existsSync(path.join(dir, 'memory')),
      hasMessages: fs.existsSync(path.join(dir, 'messages')),
      model: String(cfg?.api?.model || ''),
      baseUrl: String(cfg?.api?.baseUrl || ''),
      updatedAt: fs.statSync(cfgPath).mtimeMs
    };
  } catch { return null; }
}

/** 异步扫描，优先常见安装/用户目录，再按预算搜索自定义路径。 */
export async function detectQqa(options = {}) {
  const extended = options.extended === true;
  const maxDepth = options.maxDepth ?? (extended ? 8 : 5);
  const maxDirectories = options.maxDirectories ?? (extended ? 20000 : 5000);
  const maxTimeMs = options.maxTimeMs ?? (extended ? 12000 : 5000);
  const maxResults = options.maxResults ?? 200;
  const deadline = Date.now() + maxTimeMs;
  const found = new Map(), inspected = new Set(), visited = new Set();
  const keyOf = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const isBackupOrDeletedSegment = name => {
    const seg = String(name || '').trim();
    if (!seg) return false;
    if (/^(?:deleted|trash|snapshots?|removed|bak|backup|backups)$/i.test(seg)) return true;
    if (/^\.(?:backup|backups|bak|deleted|removed|trash|snapshots?)(?:[-_. ]|$)/i.test(seg)) return true;
    if (/(?:^|\.)_(?:removed|backup|backups|bak|old|tmp|temp|deleted|trash|snapshots?)(?:[-_. ]|$)/i.test(seg)) return true;
    if (/\.bak(?:$|[-_. ])/i.test(seg)) return true;
    if (/^_?(?:backup|backups|archive|deploy|release|build|test)(?:[-_. ]|$)/i.test(seg)) return true;
    if (/(?:[-_.])(?:backup|backups|removed|deleted|trash|snapshots?)(?:$|[-_. ]+(?:\d+|v\d+|old|tmp|temp|copy).*$)/i.test(seg)) return true;
    return false;
  };
  const skip = name => /^(?:windows|node_modules|system volume information|\$recycle\.bin|\.git|\.cache|cache|caches)$/i.test(name)
    || isBackupOrDeletedSegment(name) || name.startsWith('$');
  const hasSkippedSegment = dir => String(dir || '').split(/[/\\]+/).filter(Boolean).some(seg => skip(seg));
  const inBudget = () => Date.now() < deadline && found.size < maxResults && visited.size < maxDirectories;
  const add = dir => {
    const resolved = path.resolve(dir);
    if (hasSkippedSegment(resolved)) return;
    const key = keyOf(resolved);
    if (inspected.has(key)) return;
    inspected.add(key);
    const data = looksLikeQqaData(resolved);
    if (data && found.size < maxResults) found.set(key, data);
  };
  const readEntries = async dir => {
    try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
  };
  const inspect = async dir => {
    if (hasSkippedSegment(dir)) return [];
    const entries = await readEntries(dir);
    if (entries.some(entry => entry.name.toLowerCase() === 'config.json' && entry.isFile())) add(dir);
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && !skip(entry.name) && /^data(?:[-_].+)?$/i.test(entry.name)) add(path.join(dir, entry.name));
    }
    return entries;
  };
  const probe = async root => {
    for (const dir of [root, path.join(root, 'resources', 'app'), path.join(root, 'resources')]) {
      if (!inBudget()) break;
      await inspect(dir);
    }
  };
  for (const root of options.roots ?? candidateRoots()) {
    if (!inBudget()) break;
    await probe(path.resolve(root));
  }
  const queue = (options.scanRoots ?? [...defaultScanRoots(), ...(options.searchRoots || [])]).filter(Boolean).map(dir => ({ dir: path.resolve(dir), depth: 0 }));
  for (let index = 0; index < queue.length && inBudget(); index += 1) {
    const { dir, depth } = queue[index];
    const key = keyOf(dir);
    if (visited.has(key) || found.has(key)) continue;
    visited.add(key);
    const entries = await inspect(dir);
    for (const entry of entries) {
      if (!inBudget()) break;
      if (!entry.isDirectory() || entry.isSymbolicLink() || skip(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (/qq[\s_-]*agent|^qqa(?:[-_. ]|$)/i.test(entry.name)) await probe(child);
      if (depth < maxDepth && !found.has(keyOf(child))) queue.push({ dir: child, depth: depth + 1 });
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.dir.localeCompare(b.dir));
}

/** 读人设、规则、记忆、插件开关。只读，不改原文件。 */
/**
 * 清理孤立代理字符（2026-11-04）。
 * QQ 记录里有 𝓐𝓨 这种数学花体字，原始数据可能截断在半个字符上。
 * 不清掉的话，发给 llama.cpp 会因为它 JSON 解析失败而整个聊天 400。
 */
function cleanText(value) {
  const str = String(value || '');
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { out += str[i] + str[i + 1]; i += 1; }
      continue;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) continue;
    out += str[i];
  }
  return out;
}

export function readQqaProfile(dir) {
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
  const persona = typeof cfg.persona === 'string' ? cfg.persona : String(cfg?.persona?.roleText || '');
  if (!persona.trim() || !cfg.api || typeof cfg.api !== 'object') throw new Error('这个目录不是有效的 QQ Agent 数据目录');
  const customRules = String(cfg.customRules || '');

  const memories = [];
  const memRoot = path.join(dir, 'memory');
  if (fs.existsSync(memRoot)) {
    for (const groupDir of fs.readdirSync(memRoot)) {
      if (!/^(group|private)_/.test(groupDir)) continue;
      const full = path.join(memRoot, groupDir);
      let stat; try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isDirectory()) continue;
      for (const file of fs.readdirSync(full)) {
        if (!file.endsWith('.json')) continue;
        try {
          const person = JSON.parse(fs.readFileSync(path.join(full, file), 'utf8').replace(/^\uFEFF/, ''));
          for (const imp of person.impressions || []) {
            const text = String(imp.content || '').trim();
            if (text.length >= 4) memories.push({ text, who: person.name || '', at: Number(imp.createdAt) || 0 });
          }
        } catch { /* 单个记忆文件坏了不影响其它 */ }
      }
    }
  }
  memories.sort((a, b) => b.at - a.at);

  const plugins = cfg.plugins || {};

  // ── 插件清单（2026-11-04）────────────────────────────────
  // 群友要求：导入 QQA 时把插件也带过来，能单独开关。
  // 做法：找 QQA 的 plugins 目录，读每个插件的 package.json，
  // 拿到名字/版本/描述/原来的开关状态。文件在导入时由 importCapabilities 复制。
  const pluginList = [];
  // 找 QQA 的 app 根目录（里面有 plugins/ 的那层）。
  // 常见结构有两种：
  //   ① D:\QQ Agent\data  -> app 根 = D:\QQ Agent
  //   ② D:\QQ Agent\data  -> app 根 = D:\QQ Agent\resources\app
  // 所以从 data 往上逐层找，每层都试几种候选。
  let qqaAppDir = '';
  {
    let probe = path.resolve(dir);
    for (let i = 0; i < 4 && !qqaAppDir; i += 1) {
      probe = path.dirname(probe);
      for (const candidate of [probe, path.join(probe, 'resources', 'app'), path.join(probe, 'app')]) {
        if (fs.existsSync(path.join(candidate, 'plugins'))) { qqaAppDir = candidate; break; }
      }
    }
  }
  const pluginsDir = path.join(qqaAppDir, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const pkgPath = path.join(pluginsDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      let pkg = {};
      try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
      if (!pkg.qqAgentPlugin) continue;
      const disabled = Array.isArray(plugins.disabled) && plugins.disabled.includes(entry.name);
      const onlyList = Array.isArray(plugins.only) ? plugins.only : [];
      const previouslyEnabled = plugins.enable !== false && !disabled && (!onlyList.length || onlyList.includes(entry.name));
      pluginList.push({
        id: entry.name,
        name: String(pkg.name || entry.name),
        version: String(pkg.version || ''),
        description: String(pkg.description || '').slice(0, 300),
        previouslyEnabled,
        // 这两个有平台侧原生实现，其余只存档
        adapter: ['voice-tts', 'image-draw'].includes(entry.name) ? 'native' : 'archive-only'
      });
    }
  }

  return {
    dir,
    name: String(cfg.botName || cfg?.persona?.name || path.basename(path.dirname(dir)) || 'QQ Agent'),
    persona,
    customRules,
    memories,
    memoryCount: memories.length,
    model: String(cfg?.api?.model || ''),
    baseUrl: String(cfg?.api?.baseUrl || ''),
    apiKey: resolveQqaApiKey(cfg),
    pluginConfig: {
      enable: plugins.enable !== false,
      disabled: Array.isArray(plugins.disabled) ? plugins.disabled : [],
      only: Array.isArray(plugins.only) ? plugins.only : []
    },
    plugins: pluginList,
    pluginsDir: fs.existsSync(pluginsDir) ? pluginsDir : '',
    qqaAppDir: fs.existsSync(pluginsDir) ? qqaAppDir : '',
    // 画图和语音的配置也一起带走
    drawingConfig: cfg.plugins?.imageDraw || null,
    voiceConfig: cfg.plugins?.voiceTts || null
  };
}
