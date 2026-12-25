/**
 * Comic Studio Manager (`src/comfy-studio/comic-manager.js`).
 *
 * Manages comic characters (Character Cards tied to LoRAs + fixed appearance),
 * storyboard projects/panels, 3-layer consistency prompt composition,
 * per-panel LoRA activation, deterministic line-split fallback, and atomic
 * owner-isolated persistence under `<dataDir>/comfy-studio/comics.json`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const COMIC_SHOT_MAP = {
  远景: 'wide establishing shot, full scene',
  中景: 'medium shot, upper body and action',
  近景: 'close-up shot, chest up',
  特写: 'extreme close-up, expressive face detail',
  俯拍: 'high angle shot looking down',
  仰拍: 'low angle dramatic shot looking up',
};

export const COMIC_LAYOUTS = ['grid_2x2', 'strip_4', 'manga_page'];

export const DEFAULT_COMIC_STYLE = '';

const MAX_CHARACTERS_PER_OWNER = 40;
const MAX_PROJECTS_PER_OWNER = 60;
const SHOT_CYCLE = ['远景', '中景', '近景', '特写'];

function cleanLoraDisplayName(lora = {}) {
  const aliasTokens = String(lora?.aliases || '')
    .split(/[,，/|\n、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (aliasTokens.length) return aliasTokens[0].slice(0, 32);
  const base = String(lora?.name || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(safetensors|ckpt|pt|bin)$/i, '')
    .trim();
  return (base || '角色LoRA').slice(0, 32);
}

/**
 * Automatically derive virtual comic character cards from the bound Image Workflow's
 * character LoRAs, merged cleanly with any manual comic character cards.
 * Manual cards with the same `loraName` take precedence so custom appearance/negative are preserved.
 */
export function deriveWorkflowComicCharacters(workflow = null, manualCharacters = []) {
  const manuals = Array.isArray(manualCharacters) ? manualCharacters.filter(Boolean) : [];
  const manualLoraSet = new Set(
    manuals
      .map((c) => String(c?.loraName || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const synced = [];
  const seenSynced = new Set();
  const wfLoras = Array.isArray(workflow?.loras) ? workflow.loras : [];
  for (const l of wfLoras) {
    if (!l || !l.name || l.enabled === false) continue;
    const cat = String(l.category || '').trim().toLowerCase();
    const act = String(l.activationMode || '').trim().toLowerCase();
    const isChar = cat === 'character' || (act === 'on_mention' && cat !== 'style');
    if (!isChar) continue;
    const key = String(l.name).trim().toLowerCase();
    if (manualLoraSet.has(key) || seenSynced.has(key)) continue;
    seenSynced.add(key);
    const strength = Math.round(clampNum(l.strengthModel ?? l.strength, 0.05, 2.0, 0.75) * 100) / 100;
    synced.push({
      id: `wfchar::${String(l.name).trim()}`,
      name: cleanLoraDisplayName(l),
      loraName: String(l.name).trim(),
      loraStrength: strength,
      triggerWords: String(l.triggerWords || '').trim(),
      aliases: String(l.aliases || '').trim(),
      appearance: '',
      negative: '',
      notes: String(l.notes || '').trim(),
      syncedFromWorkflow: true,
      workflowId: String(workflow?.id || ''),
    });
  }
  return [...manuals, ...synced];
}

/**
 * Match character cards mentioned by name, alias, trigger word, or ROSTER sub-character entry.
 */
export function matchMentionedCharacters(text = '', characters = []) {
  const hay = String(text || '').trim().toLowerCase();
  if (!hay || !Array.isArray(characters) || !characters.length) return [];
  const matched = [];
  const seen = new Set();
  for (const ch of characters) {
    if (!ch || !ch.id || seen.has(ch.id)) continue;
    const tokens = [];
    if (ch.name) tokens.push(String(ch.name).trim());
    for (const a of String(ch.aliases || '').split(/[,，/|\n、]+/)) {
      if (a.trim()) tokens.push(a.trim());
    }
    for (const t of String(ch.triggerWords || '').split(/[,，\n]+/)) {
      if (t.trim()) tokens.push(t.trim());
    }
    const notes = String(ch.notes || '');
    const rosterIdx = notes.indexOf('ROSTER:');
    if (rosterIdx >= 0) {
      const rosterBody = notes.slice(rosterIdx + 7);
      for (const seg of rosterBody.split(/[;；\n]+/)) {
        for (const piece of seg.split(/[=:,，/()（）]+/)) {
          if (piece.trim().length >= 2) tokens.push(piece.trim());
        }
      }
    }
    const hit = tokens.some((tok) => {
      const low = tok.toLowerCase();
      if (low.length < 2) return false;
      return hay.includes(low);
    });
    if (hit) {
      seen.add(ch.id);
      matched.push(ch);
    }
  }
  return matched;
}

function uid(prefix = 'cm') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function clampNum(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function splitTokens(raw = '') {
  return String(raw || '')
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Normalize one character card record for storage.
 */
function normalizeCharacterRecord(ownerId, input = {}, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 48);
  if (!name) {
    throw Object.assign(new Error('角色卡名称不能为空'), { status: 400 });
  }
  const now = Date.now();
  return {
    id: existing?.id || (typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 64) : uid('cchar')),
    ownerId: String(ownerId),
    name,
    loraName: String(input.loraName ?? existing?.loraName ?? '').trim().slice(0, 240),
    loraStrength: Math.round(clampNum(input.loraStrength ?? existing?.loraStrength, 0.05, 2.0, 0.75) * 100) / 100,
    triggerWords: String(input.triggerWords ?? existing?.triggerWords ?? '').trim().slice(0, 400),
    aliases: String(input.aliases ?? existing?.aliases ?? '').trim().slice(0, 200),
    appearance: String(input.appearance ?? existing?.appearance ?? '').trim().slice(0, 800),
    negative: String(input.negative ?? existing?.negative ?? '').trim().slice(0, 600),
    notes: String(input.notes ?? existing?.notes ?? '').trim().slice(0, 400),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

/**
 * Normalize a single panel object with sensible defaults.
 */
function normalizePanelRecord(raw = {}, idx = 0, existing = null) {
  const shotRaw = String(raw.shot ?? existing?.shot ?? SHOT_CYCLE[idx % SHOT_CYCLE.length]).trim();
  const shot = Object.prototype.hasOwnProperty.call(COMIC_SHOT_MAP, shotRaw)
    ? shotRaw
    : SHOT_CYCLE[idx % SHOT_CYCLE.length];

  let characterIds;
  if (Array.isArray(raw.characterIds)) {
    characterIds = raw.characterIds.map((id) => String(id || '').trim()).filter(Boolean);
  } else if (Array.isArray(existing?.characterIds)) {
    characterIds = existing.characterIds.map((id) => String(id || '').trim()).filter(Boolean);
  }

  const rawPos = raw.bubblePos && typeof raw.bubblePos === 'object' ? raw.bubblePos : existing?.bubblePos;
  const bubblePos = {
    x: Math.round(clampNum(rawPos?.x, 4, 92, idx % 2 === 0 ? 8 : 54)),
    y: Math.round(clampNum(rawPos?.y, 4, 88, 7)),
  };
  const speaker = String(raw.speaker ?? existing?.speaker ?? '').trim().slice(0, 40);
  const rawStyle = String(raw.bubbleStyle ?? existing?.bubbleStyle ?? (speaker === '旁白' ? 'narration' : 'speech')).trim();
  const bubbleStyle = ['speech', 'thought', 'narration'].includes(rawStyle) ? rawStyle : 'speech';

  const seedNum = raw.seed !== undefined ? raw.seed : existing?.seed;
  const seed = seedNum !== null && seedNum !== undefined && seedNum !== '' && Number.isFinite(Number(seedNum))
    ? Math.round(Number(seedNum))
    : null;

  const statusRaw = String(raw.status ?? existing?.status ?? 'idle').trim();
  const status = ['idle', 'queued', 'running', 'done', 'error'].includes(statusRaw) ? statusRaw : 'idle';

  const panel = {
    id: (typeof raw.id === 'string' && raw.id.trim()) ? raw.id.trim().slice(0, 64) : (existing?.id || uid('cpanel')),
    index: idx + 1,
    shot,
    ...(characterIds !== undefined ? { characterIds: Array.from(new Set(characterIds)) } : {}),
    actionPrompt: String(raw.actionPrompt ?? existing?.actionPrompt ?? '').trim().slice(0, 2000),
    positiveOverride: String(raw.positiveOverride ?? existing?.positiveOverride ?? '').trim().slice(0, 4000),
    dialogue: String(raw.dialogue ?? existing?.dialogue ?? '').trim().slice(0, 300),
    speaker,
    bubblePos,
    bubbleStyle,
    seed,
    outputFilename: String(raw.outputFilename ?? existing?.outputFilename ?? '').trim().slice(0, 160),
    outputUrl: String(raw.outputUrl ?? existing?.outputUrl ?? '').trim().slice(0, 300),
    jobId: String(raw.jobId ?? existing?.jobId ?? '').trim().slice(0, 80),
    status,
    error: String(raw.error ?? existing?.error ?? '').trim().slice(0, 400),
  };

  if (Number(raw.steps ?? existing?.steps) > 0) panel.steps = Number(raw.steps ?? existing?.steps);
  if (typeof (raw.hiresEnabled ?? existing?.hiresEnabled) === 'boolean') {
    panel.hiresEnabled = Boolean(raw.hiresEnabled ?? existing?.hiresEnabled);
  }
  if (Number(raw.hiresSteps ?? existing?.hiresSteps) > 0) panel.hiresSteps = Number(raw.hiresSteps ?? existing?.hiresSteps);
  if (Number.isFinite(Number(raw.hiresDenoise ?? existing?.hiresDenoise))) {
    panel.hiresDenoise = Number(raw.hiresDenoise ?? existing?.hiresDenoise);
  }
  if (typeof (raw.draftMode ?? existing?.draftMode) === 'boolean') {
    panel.draftMode = Boolean(raw.draftMode ?? existing?.draftMode);
  }

  return panel;
}

/**
 * 3-Layer Comic Prompt Composition:
 * 1) Character trigger words & locked appearance
 * 2) Global comic style + current scene anchor
 * 3) Per-panel shot framing + story action
 */
export function composeComicPanelPrompt({
  project = {},
  panel = {},
  characters = [],
  fallbackNegative = '',
} = {}) {
  const charById = new Map((Array.isArray(characters) ? characters : []).map((c) => [c.id, c]));
  const rawIds = Array.isArray(panel?.characterIds)
    ? panel.characterIds
    : (Array.isArray(project?.characterIds) ? project.characterIds : []);

  const activeCharacters = [];
  const seenCharIds = new Set();
  for (const cid of rawIds) {
    const ch = charById.get(cid);
    if (ch && !seenCharIds.has(ch.id)) {
      seenCharIds.add(ch.id);
      activeCharacters.push(ch);
    }
  }

  const triggerTokens = [];
  const seenTrigs = new Set();
  const charNegs = [];
  const appearanceLines = [];

  for (const ch of activeCharacters) {
    for (const tok of splitTokens(ch.triggerWords)) {
      const k = tok.toLowerCase();
      if (!seenTrigs.has(k)) {
        seenTrigs.add(k);
        triggerTokens.push(tok);
      }
    }
    const app = String(ch.appearance || '').trim();
    if (app) appearanceLines.push(app);
    const neg = String(ch.negative || '').trim();
    if (neg) charNegs.push(neg);
  }

  const override = String(panel?.positiveOverride || '').trim();
  let positive = '';
  if (override) {
    const lowerOver = override.toLowerCase();
    const missing = triggerTokens.filter((t) => !lowerOver.includes(t.toLowerCase()));
    positive = missing.length ? `${missing.join(', ')}, ${override}` : override;
  } else {
    const shotKey = String(panel?.shot || '').trim();
    const shotEn = COMIC_SHOT_MAP[shotKey] || '';
    const segments = [
      triggerTokens.join(', '),
      ...appearanceLines,
      String(project?.outfitPrompt || '').trim(),
      String(project?.stylePrompt ?? DEFAULT_COMIC_STYLE).trim(),
      String(project?.scenePrompt || '').trim(),
      shotEn,
      String(panel?.actionPrompt || '').trim(),
    ].filter(Boolean);
    positive = segments.join(', ');
  }

  const projNeg = String(project?.negativePrompt || '').trim();
  const mergedNegParts = [projNeg, ...charNegs].filter(Boolean);
  const negative = mergedNegParts.length ? mergedNegParts.join(', ') : String(fallbackNegative || '').trim();

  return {
    positive,
    negative,
    activeCharacters,
  };
}

/**
 * Derive per-panel LoRA stack: preserve style/quality LoRAs on the bound workflow,
 * activate LoRAs for characters present in this panel, and disable character LoRAs
 * owned by other characters absent from this panel.
 */
export function buildPanelLoras(workflowLoras = [], activeCharacters = [], allProjectCharacters = []) {
  const managedCharLoraSet = new Set();
  for (const c of Array.isArray(allProjectCharacters) ? allProjectCharacters : []) {
    const ln = String(c?.loraName || '').trim().toLowerCase();
    if (ln) managedCharLoraSet.add(ln);
  }

  const activeByLoraName = new Map();
  for (const c of Array.isArray(activeCharacters) ? activeCharacters : []) {
    const ln = String(c?.loraName || '').trim().toLowerCase();
    if (ln) activeByLoraName.set(ln, c);
  }

  const result = [];
  const seenNames = new Set();
  for (const entry of Array.isArray(workflowLoras) ? workflowLoras : []) {
    if (!entry || !entry.name) continue;
    const clone = { ...entry };
    const key = String(clone.name).trim().toLowerCase();
    seenNames.add(key);

    if (activeByLoraName.has(key)) {
      const ch = activeByLoraName.get(key);
      clone.enabled = true;
      if (Number.isFinite(Number(ch.loraStrength)) && Number(ch.loraStrength) > 0) {
        clone.strengthModel = Number(ch.loraStrength);
        clone.strengthClip = Number(ch.loraStrength);
      }
      if (ch.triggerWords && !clone.triggerWords) clone.triggerWords = ch.triggerWords;
      if (ch.aliases && !clone.aliases) clone.aliases = ch.aliases;
    } else if (managedCharLoraSet.has(key) || clone.category === 'character') {
      clone.enabled = false;
    }
    result.push(clone);
  }

  for (const ch of Array.isArray(activeCharacters) ? activeCharacters : []) {
    const loraName = String(ch?.loraName || '').trim();
    if (!loraName) continue;
    const key = loraName.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    const strength = clampNum(ch.loraStrength, 0.05, 2.0, 0.75);
    result.push({
      name: loraName,
      strengthModel: strength,
      strengthClip: strength,
      enabled: true,
      aliases: String(ch.aliases || '').trim(),
      triggerWords: String(ch.triggerWords || '').trim(),
    });
  }

  return result;
}

/**
 * Offline deterministic storyboard splitter when splitting a script line-by-line
 * without calling a local LLM.
 */
export function splitStoryByLines(storyText = '', panelCount = 4, characterIds = []) {
  const count = Math.round(clampNum(panelCount, 2, 8, 4));
  const cleanCharIds = Array.isArray(characterIds)
    ? characterIds.map((c) => String(c || '').trim()).filter(Boolean)
    : [];

  let parts = String(storyText || '')
    .split(/\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length <= 1 && parts[0]) {
    const sentences = parts[0]
      .split(/[。！？；!?;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length > 1) parts = sentences;
  }

  // Merge excess trailing lines into the last panel so nothing in the user script is lost
  if (parts.length > count) {
    const head = parts.slice(0, count - 1);
    const tail = parts.slice(count - 1).join('；');
    parts = [...head, tail];
  }

  const panels = [];
  for (let i = 0; i < count; i += 1) {
    const line = parts[i] || '';
    let speaker = '';
    let dialogue = line;
    const colonMatch = line.match(/^([^:：\s]{1,16})[：:]\s*(.+)$/);
    if (colonMatch) {
      speaker = colonMatch[1].trim();
      dialogue = colonMatch[2].trim();
    }
    panels.push({
      index: i + 1,
      shot: SHOT_CYCLE[i % SHOT_CYCLE.length],
      characterIds: cleanCharIds.slice(),
      actionPrompt: line ? `${line}` : `story beat ${i + 1}`,
      dialogue: dialogue.slice(0, 300),
      speaker: speaker.slice(0, 40),
      bubbleStyle: speaker === '旁白' ? 'narration' : 'speech',
    });
  }
  return panels;
}

/**
 * Stateful Comic Studio manager with owner-isolated JSON storage.
 */
export function createComicManager({ dataDir } = {}) {
  const rootDir = path.join(String(dataDir || '.'), 'comfy-studio');
  const comicsFile = path.join(rootDir, 'comics.json');
  fs.mkdirSync(rootDir, { recursive: true });

  const initial = readJsonSafe(comicsFile, { version: 1, characters: [], projects: [] });
  let characters = Array.isArray(initial?.characters) ? initial.characters : [];
  let projects = Array.isArray(initial?.projects) ? initial.projects : [];

  function saveAll() {
    atomicWriteJson(comicsFile, { version: 1, characters, projects });
  }

  function getState(ownerId) {
    const oid = String(ownerId || '');
    const ownerChars = characters
      .filter((c) => c && String(c.ownerId) === oid)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const ownerProjs = projects
      .filter((p) => p && String(p.ownerId) === oid)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return {
      characters: ownerChars,
      projects: ownerProjs,
    };
  }

  function upsertCharacter(ownerId, input = {}) {
    const oid = String(ownerId || '');
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const existingIdx = id
      ? characters.findIndex((c) => c && String(c.ownerId) === oid && c.id === id)
      : -1;
    if (existingIdx < 0) {
      const ownerCount = characters.filter((c) => c && String(c.ownerId) === oid).length;
      if (ownerCount >= MAX_CHARACTERS_PER_OWNER) {
        throw Object.assign(new Error(`单账号最多保存 ${MAX_CHARACTERS_PER_OWNER} 张角色卡`), { status: 400 });
      }
    }
    const existing = existingIdx >= 0 ? characters[existingIdx] : null;
    const record = normalizeCharacterRecord(oid, input, existing);
    if (existingIdx >= 0) characters[existingIdx] = record;
    else characters.unshift(record);
    saveAll();
    return record;
  }

  function deleteCharacter(ownerId, charId) {
    const oid = String(ownerId || '');
    const cid = String(charId || '').trim();
    const before = characters.length;
    characters = characters.filter((c) => !(c && String(c.ownerId) === oid && c.id === cid));
    const removed = characters.length < before;
    if (!removed) {
      throw Object.assign(new Error('未找到指定的角色卡'), { status: 404 });
    }
    for (const p of projects) {
      if (!p || String(p.ownerId) !== oid) continue;
      if (Array.isArray(p.characterIds)) {
        p.characterIds = p.characterIds.filter((x) => x !== cid);
      }
      if (Array.isArray(p.panels)) {
        for (const pan of p.panels) {
          if (Array.isArray(pan.characterIds)) {
            pan.characterIds = pan.characterIds.filter((x) => x !== cid);
          }
        }
      }
    }
    saveAll();
    return { ok: true, id: cid };
  }

  function findProject(ownerId, projectId) {
    const oid = String(ownerId || '');
    const pid = String(projectId || '').trim();
    return projects.find((p) => p && String(p.ownerId) === oid && p.id === pid) || null;
  }

  function upsertProject(ownerId, input = {}) {
    const oid = String(ownerId || '');
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const existingIdx = id
      ? projects.findIndex((p) => p && String(p.ownerId) === oid && p.id === id)
      : -1;
    if (existingIdx < 0) {
      const ownerCount = projects.filter((p) => p && String(p.ownerId) === oid).length;
      if (ownerCount >= MAX_PROJECTS_PER_OWNER) {
        throw Object.assign(new Error(`单账号最多保存 ${MAX_PROJECTS_PER_OWNER} 个漫画项目`), { status: 400 });
      }
    }
    const existing = existingIdx >= 0 ? projects[existingIdx] : null;
    const now = Date.now();
    const layoutRaw = String(input.layout ?? existing?.layout ?? 'grid_2x2').trim();
    const layout = COMIC_LAYOUTS.includes(layoutRaw) ? layoutRaw : 'grid_2x2';
    const requestedCount = Math.round(clampNum(input.panelCount ?? existing?.panelCount ?? (layout === 'grid_2x2' ? 4 : 4), 2, 8, 4));
    const charIds = Array.isArray(input.characterIds)
      ? Array.from(new Set(input.characterIds.map((x) => String(x || '').trim()).filter(Boolean)))
      : (Array.isArray(existing?.characterIds) ? existing.characterIds.slice() : []);

    const existingPanels = Array.isArray(existing?.panels) ? existing.panels : [];
    const existingById = new Map(existingPanels.map((p) => [p.id, p]));
    const inputPanels = Array.isArray(input.panels) ? input.panels : existingPanels;

    const panels = [];
    for (let i = 0; i < requestedCount; i += 1) {
      const rawP = inputPanels[i] || {};
      const matchExisting = (rawP.id && existingById.get(rawP.id)) || existingPanels[i] || null;
      const mergedInput = inputPanels[i]
        ? rawP
        : { shot: SHOT_CYCLE[i % SHOT_CYCLE.length], characterIds: charIds.slice() };
      panels.push(normalizePanelRecord(mergedInput, i, matchExisting));
    }

    const anchorImageFilename = String(input.anchorImageFilename ?? existing?.anchorImageFilename ?? '').trim().slice(0, 160);
    const anchorImageUrl = String(input.anchorImageUrl ?? existing?.anchorImageUrl ?? (anchorImageFilename ? `/api/collab/comfy/outputs/${encodeURIComponent(anchorImageFilename)}` : '')).trim().slice(0, 300);
    const anchorPrompt = String(input.anchorPrompt ?? existing?.anchorPrompt ?? '').trim().slice(0, 2000);
    const rawAnchorSeed = input.anchorSeed !== undefined ? input.anchorSeed : existing?.anchorSeed;
    const anchorSeed = rawAnchorSeed !== null && rawAnchorSeed !== undefined && rawAnchorSeed !== '' && Number.isFinite(Number(rawAnchorSeed))
      ? Math.round(Number(rawAnchorSeed))
      : null;
    const useAnchorAsPanel1 = input.useAnchorAsPanel1 !== undefined
      ? Boolean(input.useAnchorAsPanel1)
      : (existing?.useAnchorAsPanel1 !== undefined ? Boolean(existing.useAnchorAsPanel1) : Boolean(anchorImageFilename));

    if (useAnchorAsPanel1 && anchorImageFilename && panels[0] && !panels[0].outputFilename) {
      panels[0].outputFilename = anchorImageFilename;
      panels[0].outputUrl = anchorImageUrl;
      if (anchorSeed != null && panels[0].seed == null) panels[0].seed = anchorSeed;
      panels[0].status = 'done';
    }

    const record = {
      id: existing?.id || (id ? id.slice(0, 64) : uid('ccomic')),
      ownerId: oid,
      title: String(input.title ?? existing?.title ?? '未命名短篇漫画').trim().slice(0, 80) || '未命名短篇漫画',
      workflowId: String(input.workflowId ?? existing?.workflowId ?? '').trim().slice(0, 80),
      layout,
      panelCount: requestedCount,
      characterIds: charIds,
      stylePrompt: String(input.stylePrompt ?? existing?.stylePrompt ?? DEFAULT_COMIC_STYLE).trim().slice(0, 1000),
      scenePrompt: String(input.scenePrompt ?? existing?.scenePrompt ?? '').trim().slice(0, 1000),
      outfitPrompt: String(input.outfitPrompt ?? existing?.outfitPrompt ?? '').trim().slice(0, 600),
      negativePrompt: String(input.negativePrompt ?? existing?.negativePrompt ?? '').trim().slice(0, 1500),
      storyText: String(input.storyText ?? existing?.storyText ?? '').trim().slice(0, 6000),
      anchorImageFilename,
      anchorImageUrl,
      anchorPrompt,
      anchorSeed,
      useAnchorAsPanel1,
      panels,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    if (existingIdx >= 0) projects[existingIdx] = record;
    else projects.unshift(record);
    saveAll();
    return record;
  }

  function deleteProject(ownerId, projectId) {
    const oid = String(ownerId || '');
    const pid = String(projectId || '').trim();
    const before = projects.length;
    projects = projects.filter((p) => !(p && String(p.ownerId) === oid && p.id === pid));
    if (projects.length === before) {
      throw Object.assign(new Error('未找到指定的漫画项目'), { status: 404 });
    }
    saveAll();
    return { ok: true, id: pid };
  }

  function applyStoryboardToProject(ownerId, projectId, { scenePrompt = '', outfitPrompt = '', panels = [], storyText = undefined, keepOutputs = false } = {}) {
    const proj = findProject(ownerId, projectId);
    if (!proj) throw Object.assign(new Error('漫画项目不存在'), { status: 404 });
    const count = Math.round(clampNum(panels.length || proj.panelCount, 2, 8, proj.panelCount));
    const oldPanels = Array.isArray(proj.panels) ? proj.panels : [];
    const nextPanels = [];
    for (let i = 0; i < count; i += 1) {
      const gen = panels[i] || {};
      const prev = oldPanels[i] || null;
      const keepAnchorP1 = Boolean(i === 0 && proj.useAnchorAsPanel1 && proj.anchorImageFilename);
      const base = normalizePanelRecord(
        {
          id: prev?.id,
          shot: gen.shot,
          characterIds: Array.isArray(gen.characterIds) ? gen.characterIds : proj.characterIds,
          actionPrompt: gen.actionPrompt || '',
          positiveOverride: '',
          dialogue: gen.dialogue ?? '',
          speaker: gen.speaker ?? '',
          bubbleStyle: gen.bubbleStyle || (gen.speaker === '旁白' ? 'narration' : 'speech'),
          bubblePos: prev?.bubblePos,
          seed: keepAnchorP1 ? (proj.anchorSeed ?? prev?.seed ?? null) : (keepOutputs ? prev?.seed : null),
          outputFilename: keepAnchorP1 ? proj.anchorImageFilename : (keepOutputs ? prev?.outputFilename : ''),
          outputUrl: keepAnchorP1 ? (proj.anchorImageUrl || `/api/collab/comfy/outputs/${encodeURIComponent(proj.anchorImageFilename)}`) : (keepOutputs ? prev?.outputUrl : ''),
          jobId: keepOutputs ? prev?.jobId : '',
          status: (keepAnchorP1 || (keepOutputs && prev?.outputFilename)) ? 'done' : 'idle',
          error: '',
        },
        i,
        null,
      );
      nextPanels.push(base);
    }
    proj.panelCount = count;
    if (String(scenePrompt || '').trim()) {
      proj.scenePrompt = String(scenePrompt).trim().slice(0, 1000);
    }
    if (String(outfitPrompt || '').trim()) {
      proj.outfitPrompt = String(outfitPrompt).trim().slice(0, 600);
    }
    if (typeof storyText === 'string') {
      proj.storyText = storyText.trim().slice(0, 6000);
    }
    proj.panels = nextPanels;
    proj.updatedAt = Date.now();
    saveAll();
    return proj;
  }

  function recordPanelRenderResult(ownerId, comicMeta, { status = '', jobId = '', output = null, error = '' } = {}) {
    if (!comicMeta || !comicMeta.projectId || !comicMeta.panelId) return null;
    const proj = findProject(ownerId, comicMeta.projectId);
    if (!proj || !Array.isArray(proj.panels)) return null;
    const pan = proj.panels.find((p) => p.id === comicMeta.panelId);
    if (!pan) return null;

    if (status && ['idle', 'queued', 'running', 'done', 'error'].includes(status)) {
      pan.status = status;
    }
    if (jobId) pan.jobId = String(jobId);

    if (output && typeof output === 'object') {
      pan.status = 'done';
      pan.outputFilename = String(output.filename || '');
      pan.outputUrl = String(output.url || '');
      if (output.seed != null && Number.isFinite(Number(output.seed))) pan.seed = Number(output.seed);
      if (Number(output.steps) > 0) pan.steps = Number(output.steps);
      if (typeof output.hiresEnabled === 'boolean') pan.hiresEnabled = output.hiresEnabled;
      if (Number(output.hiresSteps) > 0) pan.hiresSteps = Number(output.hiresSteps);
      if (Number.isFinite(Number(output.hiresDenoise))) pan.hiresDenoise = Number(output.hiresDenoise);
      if (typeof output.draftMode === 'boolean') pan.draftMode = output.draftMode;
      pan.error = '';
    } else if (error) {
      pan.error = String(error).slice(0, 400);
    } else if (status === 'queued' || status === 'running') {
      pan.error = '';
    }
    proj.updatedAt = Date.now();
    saveAll();
    return proj;
  }

  return {
    getState,
    upsertCharacter,
    deleteCharacter,
    findProject,
    upsertProject,
    deleteProject,
    applyStoryboardToProject,
    recordPanelRenderResult,
  };
}
