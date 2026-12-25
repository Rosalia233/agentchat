// 知识库（原梗库）：梗/口头禅/内部笑话/可复用短笔记。
// 文件仍是 memes.json（兼容）；UI/对外称「知识库」。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { logMemoryChange } from './memory-audit.js';

const FILE = path.join(DATA_DIR, 'memes.json');
const MAX = 200;

function read() {
  try {
    let t = fs.readFileSync(FILE, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    const j = JSON.parse(t);
    return Array.isArray(j.memes) ? j.memes : [];
  } catch {
    return [];
  }
}

function write(memes) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, memes: memes.slice(-MAX) }, null, 1), 'utf8');
  fs.renameSync(tmp, FILE);
}

function tokenize(s) {
  const t = String(s || '').toLowerCase();
  const out = new Set();
  // 2 字以上中文片段（贪婪整句）+ 拉丁
  for (const w of t.match(/[一-鿿]{2,}|[a-z0-9_]{3,}/g) || []) out.add(w);
  // 中文无空格：再切 2~4 字滑窗，避免「曹操这人…」整句当一个 token
  const cjk = t.match(/[一-鿿]+/g) || [];
  for (const seg of cjk) {
    for (let n = 2; n <= 4; n += 1) {
      for (let i = 0; i + n <= seg.length; i += 1) out.add(seg.slice(i, i + n));
    }
  }
  return out;
}

/** 中文二字滑动窗：用于「沾点边就闪」的弱联想。 */
function bigrams(s) {
  const t = String(s || '').replace(/[^一-鿿a-z0-9_]/gi, '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i += 1) {
    const a = t[i];
    const b = t[i + 1];
    if (/[一-鿿]/.test(a) && /[一-鿿]/.test(b)) out.add(a + b);
    else if (/[a-z0-9_]/.test(a) && /[a-z0-9_]/.test(b)) out.add(a + b);
  }
  return out;
}

/** 保存一条知识库条目（梗/笔记）；重复 key 去重。 */
export function saveMeme({ text, tags = [], note = '', kind = 'meme' }) {
  const body = String(text || '').trim().slice(0, 120);
  if (!body) return { ok: false, error: '内容不能为空' };
  const list = read();
  const key = body.toLowerCase();
  const existing = list.find((m) => String(m.text || '').toLowerCase() === key);
  if (existing) {
    existing.uses = (existing.uses || 0) + 1;
    existing.updatedAt = Date.now();
    if (tags?.length) existing.tags = [...new Set([...(existing.tags || []), ...tags.map(String).slice(0, 6)])];
    if (note) existing.note = String(note).slice(0, 120);
    write(list);
    return { ok: true, meme: existing, deduped: true };
  }
  const meme = {
    id: `m${Date.now().toString(36)}`,
    text: body,
    kind: kind === 'note' ? 'note' : 'meme',
    tags: (tags || []).map(String).filter(Boolean).slice(0, 6),
    note: String(note || '').slice(0, 120),
    uses: 1,
    updatedAt: Date.now()
  };
  list.push(meme);
  write(list);
  logMemoryChange({ type: 'knowledge_save', source: 'manual', text: body.slice(0, 40), kind: meme.kind });
  return { ok: true, meme };
}

/**
 * 关键词搜梗（管理页/工具用，可稍严）。
 * @param {number} minScore 默认 2.5：允许弱命中，方便人工翻库。
 */
export function searchMeme(query, { limit = 5, minScore = 2.5 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const list = read();
  const qt = tokenize(q);
  const qb = bigrams(q);
  const scored = [];
  for (const m of list) {
    const hay = `${m.text} ${(m.tags || []).join(' ')} ${m.note || ''}`.toLowerCase();
    let score = 0;
    if (hay.includes(q)) score += 5;
    for (const t of qt) {
      if (t.length < 2) continue;
      if (hay.includes(t)) score += 2;
    }
    // 二字共现：沾一点边
    const hb = bigrams(hay);
    let co = 0;
    for (const b of qb) if (hb.has(b)) co += 1;
    score += Math.min(3, co * 0.8);
    if (String(m.text || '').toLowerCase().includes(q)) score += 3;
    score += Math.min(1.5, (m.uses || 1) / 8);
    if (score >= minScore) scored.push({ score, m });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map(({ m, score }) => ({
    text: m.text,
    tags: m.tags || [],
    uses: m.uses || 1,
    score: Math.round(score * 10) / 10
  }));
}

/**
 * 「脑内闪过」联想：允许弱相关也闪 1~2 条梗名。
 * 比 search 更松：标题包含、标签命中、二字共现都算；只给梗名，细节用 memory_meme_search。
 * 默认 minScore=2.5（原 5 太严，闲聊几乎闪不出来）。
 */
export function cueMemories(triggerText, { limit = 2, minScore = 2.5 } = {}) {
  const qRaw = String(triggerText || '').toLowerCase();
  const q = qRaw.replace(/[，,。.！!？?、\s：:；;~～…]+/g, '');
  if (!q) return [];
  const list = read();
  // 只保留 2~4 字片段当「词」，丢掉整句长 token
  const qt = [...tokenize(qRaw)].filter((t) => t.length >= 2 && t.length <= 4);
  const qb = bigrams(qRaw);
  const scored = [];
  for (const m of list) {
    const title = String(m.text || '').toLowerCase().replace(/[，,。.！!？?、\s：:；;~～…]+/g, '');
    const tags = (m.tags || []).join(' ').toLowerCase();
    const note = String(m.note || '').toLowerCase();
    const hay = `${title} ${tags} ${note}`;
    let score = 0;
    // 强命中
    if (title && q.includes(title)) score += 8;
    if (title && title.includes(q) && q.length >= 4) score += 6;
    if (title.length >= 4 && q.includes(title.slice(0, Math.min(10, title.length)))) score += 4;
    // 标签/备注/标题命中（弱相关主通道）
    for (const t of qt) {
      if (t.length < 2) continue;
      if (tags.includes(t)) score += 2.4;
      else if (note.includes(t) && t.length >= 3) score += 1.4;
      if (title.includes(t) && t.length >= 2) score += 1.6;
    }
    // 二字滑动窗共现：主题词沾边就加
    const hb = bigrams(hay);
    let co = 0;
    for (const b of qb) {
      if (hb.has(b)) co += 1;
    }
    if (co >= 1) score += Math.min(3.2, co * 1.1);
    // 常用梗略加分
    score += Math.min(0.8, (m.uses || 1) / 12);
    if (score >= minScore) scored.push({ score, m });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map(({ m, score }) => ({
    text: m.text,
    score: Math.round(score * 10) / 10
  }));
}

export function listMemeTips({ max = 8 } = {}) {
  const list = read().slice().sort((a, b) => (b.uses || 0) - (a.uses || 0));
  return list.slice(0, max).map((m) => m.text);
}

export function memeCount() {
  return read().length;
}

/** 从 tags 推主分类（知识库 UI 用）。 */
function categoryOf(entry) {
  const tags = (entry.tags || []).map((t) => String(t).toLowerCase());
  // 高频/成套 IP 优先
  const priority = ['新三国', '折棒', '明日方舟', 'switch', 'deepseek', '大肥鱼', '评论区梗', '反应图', '台词梗', '人物梗'];
  for (const p of priority) {
    if (tags.some((t) => t.includes(p.toLowerCase()))) return p;
  }
  if (entry.kind === 'note') return '笔记';
  // 取第一个有辨识度的 tag
  const t = (entry.tags || [])[0];
  if (t && !/^(回复|短句|吐槽|理论梗|世界观|历史梗|时间线|自嘲)$/.test(String(t))) return String(t);
  return t ? String(t) : '其他';
}

/** 知识库分类统计 + 条目（含原梗）。 */
export function listKnowledge({ q = '', category = '', limit = 200 } = {}) {
  const list = read();
  const query = String(q || '').trim().toLowerCase();
  let out = list.map((m) => ({
    ...m,
    kind: m.kind || 'meme',
    category: categoryOf(m)
  }));
  if (query) {
    out = out.filter((m) => `${m.text} ${(m.tags || []).join(' ')} ${m.note || ''}`.toLowerCase().includes(query));
  }
  if (category && category !== '全部') {
    out = out.filter((m) => m.category === category);
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const cats = new Map();
  for (const m of list.map((x) => ({ ...x, category: categoryOf(x) }))) {
    cats.set(m.category, (cats.get(m.category) || 0) + 1);
  }
  const categories = [...cats.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
  return {
    items: out.slice(0, Math.max(1, limit)).map((m) => ({
      text: m.text,
      kind: m.kind,
      category: m.category,
      tags: m.tags || [],
      note: m.note || '',
      uses: m.uses || 1,
      updatedAt: m.updatedAt || 0
    })),
    categories: [{ name: '全部', count: list.length }, ...categories],
    total: list.length
  };
}

/** 管理页列表：可选关键词过滤。 */
export function listAllMemes({ q = '', limit = 100 } = {}) {
  const list = read();
  const query = String(q || '').trim().toLowerCase();
  const out = query
    ? list.filter((m) => `${m.text} ${(m.tags || []).join(' ')} ${m.note || ''}`.toLowerCase().includes(query))
    : list;
  return out
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, Math.max(1, limit))
    .map((m) => ({
      text: m.text,
      kind: m.kind || 'meme',
      tags: m.tags || [],
      note: m.note || '',
      uses: m.uses || 1,
      updatedAt: m.updatedAt || 0
    }));
}

export function removeMeme(text) {
  const key = String(text || '').trim().toLowerCase();
  if (!key) return false;
  const list = read();
  const next = list.filter((m) => String(m.text || '').toLowerCase() !== key);
  if (next.length === list.length) return false;
  write(next);
  return true;
}
