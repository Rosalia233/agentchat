/**
 * 智能精修 · 看图审图（src/comfy-studio/image-refiner.js）
 *
 * 2026-12-19：替换原来"只加步数"的精绘。现在的流程：
 *   1) 把上一张成品交给能看图的本地模型（默认 Gemma-4 26B，:18088）
 *   2) 对照原提示词找出画错的地方（多手多脚、关节反折、袜子变棉袜、画风跑偏…）
 *   3) 输出修正后的提示词（正向强调 + 负面排除），交给图生图在原图上重绘
 *
 * 模型必须回 JSON；解析失败时返回 ok:false 并带上原始回答，调用方决定要不要降级。
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_VISION_URL = 'http://127.0.0.1:18088';
export const DEFAULT_VISION_MODEL = 'gemma-4-26b-a4b';

/** 三档精修：档位决定审图的严格程度和重绘幅度 */
export const REFINE_LEVELS = {
  low: {
    id: 'low',
    label: '低 · 精细画风',
    hint: '只细化画风和线条，构图人物不动',
    denoise: 0.22,
    strictness: 'light',
  },
  mid: {
    id: 'mid',
    label: '中 · 修瑕疵',
    hint: '修正多手多脚、关节错误、服饰画错等问题',
    denoise: 0.36,
    strictness: 'normal',
  },
  high: {
    id: 'high',
    label: '高 · 重度修',
    hint: '画风严重偏离时使用，改动幅度大',
    denoise: 0.52,
    strictness: 'strict',
  },
};

export function normalizeRefineLevel(raw = 'mid') {
  return REFINE_LEVELS[raw] ? raw : 'mid';
}

function resizeToJpegBase64(buf, maxSide = 1024) {
  // 不引入 sharp：把原图直接交给模型，由 llama-server 侧缩放。
  // 这里只做格式识别和体积保护。
  const head = buf.subarray(0, 12);
  let mime = 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8) mime = 'image/jpeg';
  else if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') mime = 'image/webp';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

function buildPrompt({ positive, negative, level, width, height }) {
  const lv = REFINE_LEVELS[level] || REFINE_LEVELS.mid;
  const hasPrompt = String(positive || '').trim().length > 0;
  const strict = {
    light: '这一档只关注画风：线条是否干净、上色是否精细、光影是否自然。不要要求改动构图、姿势或人物长相。',
    normal: '这一档重点关注明显的画错之处：手指数量、多余的手臂或腿、关节朝向、左右对称、服饰穿模、头发穿模、物体悬空或与身体错误连接。同时关注画风是否精细。',
    strict: '这一档允许大幅修改：除了明显的画错之处，如果整体画风粗糙或与精细插画的标准不符（比如线条毛糙、上色平涂），要明确指出并给出画风层面的修正。',
  }[lv.strictness];
  // 没有原提示词时（老图 / 直连出的图）绝不能编一个"应该是什么"去对照 —— 只找画面本身的错。
  const promptSection = hasPrompt
    ? `PROMPT (what the image is SUPPOSED to show — differences from it are issues):
${String(positive || '').slice(0, 1500)}

NEGATIVE PROMPT (things that must NOT appear):
${String(negative || '').slice(0, 600)}`
    : `PROMPT: (unknown — the original prompt for this image was not recorded)
Do NOT guess what the image is supposed to show. Judge the picture on its own: anatomy, structure, and art quality only.`;
  return `You are a strict anime illustration reviewer. Find what is wrong with this IMAGE.
${strict}

Rules:
- Only report things you can actually see in the image.
- Never report a difference from the prompt unless the prompt is given above.
- Do not ask to add blush, change eye colour, or change clothing unless the prompt explicitly requires it.
- Be concrete: say which body part / which clothing item is wrong and how.
- Return ONLY a JSON object, no markdown, no explanation.

${promptSection}

IMAGE SIZE: ${width} x ${height}
COORDINATES: give every box as NORMALIZED integers from 0 to 1000, where (0,0) is the TOP-LEFT corner and (1000,1000) is the BOTTOM-RIGHT corner.
  x = horizontal position (0 = left edge, 1000 = right edge), y = vertical position (0 = top edge, 1000 = bottom edge).
  Example: a box covering the right third of the image, middle height = [666, 400, 1000, 600].
Make each box TIGHT around the defective part only (a hand box should contain just the hand and wrist, not the whole arm).
Do NOT report tiny cosmetic things (floating ornament, a stray hair, slight asymmetry). Focus on anatomy, hands, feet, limbs, clothing structure, and overall art quality.

COUNT THINGS. You must explicitly count and report wrong counts:
- hands and feet: how many are visible? Is any extra / missing?
- fingers on each hand and toes on each foot: how many? Extra, missing or fused?
- paired objects (shoes, gloves, earrings, hair ties, thigh straps): how many? If there are MORE than the character could be wearing/carrying, that is an extra object — mark it erase=true.
An object sitting on the floor that belongs on a body (a shoe not worn, a glove not worn) is NOT automatically wrong — only report it if its count is impossible.

JSON format:
{
  "issues": [
    {"text": "<problem, concrete: which body part / clothing item and how it is wrong>",
     "box": [x1, y1, x2, y2],
     "fix_positive": "<english tags describing how this area SHOULD look, e.g. five fingers, hand, relaxed hand>",
     "fix_negative": "<english tags to forbid here, e.g. extra fingers, fused fingers>",
     "erase": true,
     "severity": "major|minor"}
  ],
  "style_ok": true,
  "style_fix_positive": "<english tags for overall art quality, or empty>",
  "style_fix_negative": "<english tags for overall quality problems, or empty>"
}

"erase" must be true ONLY when something in the image should NOT be there at all (an extra limb, an extra shoe, a duplicated object) and the area should be replaced with what is naturally behind it (floor, bedding, background). For erase=true, fix_positive must describe what should REPLACE the removed thing (e.g. "wooden floor, carpet, bed sheet"), not the removed object.
Return ONLY the JSON object. At most 6 issues, most severe first.`;
}

function clampBox(box, width, height) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  let [x1, y1, x2, y2] = box.map((n) => Number(n));
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  if (x1 > x2) [x1, x2] = [x2, x1];
  if (y1 > y2) [y1, y2] = [y2, y1];
  const w = width || 1024;
  const h = height || 1536;
  // 约定：模型按 0~1000 归一化坐标回答。实测它按"自己缩放后的图"算像素会系统性偏小偏左上，
  // 归一化坐标对它更可靠。这里统一换算成原图像素。
  let px1; let py1; let px2; let py2;
  if (x2 <= 1000 && y2 <= 1000 && (x2 > 1.5 || y2 > 1.5 || (x2 === 0 && y2 === 0))) {
    px1 = (x1 / 1000) * w; py1 = (y1 / 1000) * h; px2 = (x2 / 1000) * w; py2 = (y2 / 1000) * h;
  } else if (x2 <= 1.5 && y2 <= 1.5) {
    // 极少数情况给了 0~1 浮点
    px1 = x1 * w; py1 = y1 * h; px2 = x2 * w; py2 = y2 * h;
  } else {
    px1 = x1; py1 = y1; px2 = x2; py2 = y2;
  }
  px1 = Math.max(0, Math.min(w, Math.round(px1)));
  py1 = Math.max(0, Math.min(h, Math.round(py1)));
  px2 = Math.max(0, Math.min(w, Math.round(px2)));
  py2 = Math.max(0, Math.min(h, Math.round(py2)));
  // 太小的框（<8px）视为无效；否则至少保证 8px
  if (px2 - px1 < 8 || py2 - py1 < 8) {
    if (px2 - px1 < 2 || py2 - py1 < 2) return null;
    px2 = Math.max(px1 + 8, px2); py2 = Math.max(py1 + 8, py2);
  }
  return { x1: px1, y1: py1, x2: px2, y2: py2 };
}

function normalizeIssues(raw, width, height) {
  const out = [];
  for (const it of (Array.isArray(raw) ? raw : []).slice(0, 10)) {
    if (it && typeof it === 'object') {
      const text = String(it.text || it.issue || it.description || '').trim();
      if (!text) continue;
      out.push({
        text,
        box: clampBox(it.box || it.bbox || it.region, width, height),
        fixPositive: String(it.fix_positive || '').trim(),
        fixNegative: String(it.fix_negative || '').trim(),
        erase: it.erase === true,
        severity: it.severity === 'major' ? 'major' : 'minor',
      });
    } else if (typeof it === 'string' && it.trim()) {
      // 兼容旧的纯字符串格式：没有坐标
      out.push({ text: it.trim(), box: null, fixPositive: '', fixNegative: '', severity: 'minor' });
    }
  }
  return out;
}

function tryParseJson(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

const asArray = (v, max = 12) => (Array.isArray(v) ? v : []).map((s) => String(s || '').trim()).filter(Boolean).slice(0, max);

/**
 * 审图。返回 { ok, issues, issueTags, positive, negative, raw, elapsedMs }
 */
export async function reviewImage({
  imagePath = '',
  positive = '',
  negative = '',
  level = 'mid',
  width = 1024,
  height = 1536,
  visionUrl = DEFAULT_VISION_URL,
  visionModel = DEFAULT_VISION_MODEL,
  timeoutMs = 150000,
} = {}) {
  const t0 = Date.now();
  const abs = String(imagePath || '').trim();
  if (!abs || !fs.existsSync(abs)) throw new Error('找不到要审的成品图');
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error('要审的成品不是文件');
  if (stat.size > 25 * 1024 * 1024) throw new Error('成品图太大（超过 25MB）');
  const dataUrl = resizeToJpegBase64(fs.readFileSync(abs));
  const body = {
    model: visionModel,
    temperature: 0.2,
    max_tokens: 700,
    // 带 system 消息会自动开长思考，把 token 全吃掉导致空回复 —— 这里显式关掉
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: buildPrompt({ positive, negative, level, width, height }) },
        ],
      },
    ],
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${visionUrl.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`看图模型返回 HTTP ${res.status}`);
  const data = await res.json();
  const content = String(data?.choices?.[0]?.message?.content || '');
  const parsed = tryParseJson(content);
  if (!parsed) {
    return { ok: false, issues: [], positive: String(positive || ''), negative: String(negative || ''), raw: content.slice(0, 1500), elapsedMs: Date.now() - t0 };
  }
  const basePos = String(positive || '').trim();
  const baseNeg = String(negative || '').trim();
  // 新格式：issues 是对象数组（带 box / fix 词）；旧格式：字符串数组 + positive_add/negative_add
  const issues = normalizeIssues(parsed.issues, width, height);
  const stylePos = asArray(parsed.style_fix_positive, 6).join(', ');
  const styleNegRaw = asArray(parsed.style_fix_negative, 8);
  const posAdd = asArray(parsed.positive_add, 8);          // 旧格式兼容
  const negAddRaw = [...styleNegRaw, ...asArray(parsed.negative_add, 10)];
  // 防自相矛盾（2026-12-19 实测）：模型有时会把原提示词里本来就有的内容放进负面词。
  // 规则：负面新增项如果和原正向提示词的某个片段重叠，就丢掉。
  const posTokens = new Set(basePos.toLowerCase().split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean));
  const negAdd = negAddRaw.filter((t) => {
    const low = t.toLowerCase();
    if (posTokens.has(low)) return false;
    return !basePos.toLowerCase().includes(low);
  });
  const allFixPos = [...posAdd, ...issues.map((i) => i.fixPositive).filter(Boolean)];
  const dedupeFixPos = allFixPos.length ? [Array.from(new Set(allFixPos.join(', ').split(/,\s*/).filter(Boolean))).join(', ')] : [];
  // 整图重绘用的提示词：画风修正词 + 各问题修复词（合并） + 原提示词
  const pos = dedupeFixPos.length ? `${[stylePos, ...dedupeFixPos].filter(Boolean).join(', ')}, ${basePos}`.replace(/^, /, '') : basePos;
  const negSet = new Set(baseNeg.split(/[,，\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const negExtra = negAdd.filter((t) => !negSet.has(t.toLowerCase()));
  const neg = negExtra.length ? `${baseNeg}${baseNeg ? ', ' : ''}${negExtra.join(', ')}` : baseNeg;
  return {
    ok: true,
    issues,
    positive: pos,
    negative: neg,
    styleOk: parsed.style_ok !== false,
    styleFixPositive: stylePos,
    raw: content.slice(0, 2000),
    elapsedMs: Date.now() - t0,
  };
}
