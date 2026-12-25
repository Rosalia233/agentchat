// platform-reply-shape.js —— 回复出口整形（私有聊天也要清，不只群聊）
//
// 三个实测病（2026-11-20 审计最近 25 轮）：
//   · 桐子：25 轮里 21 轮以「桐子：（…）」开头 —— 模型把自己的名字当台词前缀写；
//   · 椿花：25/25 轮通篇「唔…椿花…椿花…」结巴，语义几乎被口癖吃光；
//   · 三个都高频复读「脸红到耳根 / 声音小了下去 / 刚好路过」这类块。
//
// 这里做**保守**整形：只清格式与即时重复，不改写内容、不删句子。

const ELLIPSIS = /…|\.{3,}|。{3,}/;

/** 去掉行首「自己的名字：」前缀（模型把台词写成剧本格式）。 */
export function stripSelfPrefix(text, selfName) {
  const name = String(selfName || '').trim();
  if (!name) return String(text || '');
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${esc}(?:\\*\\*)?\\s*[：:]\\s*`, 'gm');
  return String(text || '').replace(re, '');
}

/** 收掉结巴式即时重复：唔…唔… / 椿花…椿花… / 唔…唔…唔… */
export function collapseStutter(text) {
  let t = String(text || '');
  // 1) 同一语气词 + 省略号 连续重复
  t = t.replace(/([唔嗯哈啊呀呜]{1,2}\s*(?:…|\.{2,}))(?:\s*\1)+/g, '$1');
  // 2) 同一短词（≤4字）+ 省略号 连续重复：椿花…椿花…
  t = t.replace(/([\u4e00-\u9fa5]{1,4}\s*(?:…|\.{2,}))(?:\s*\1)+/g, '$1');
  // 3) 连续「…… ……」合并（只合并省略号，绝不能把空白变成省略号）
  t = t.replace(/(?:…\s*){3,}/g, '…');
  t = t.replace(/\.{6,}/g, '…');
  return t;
}

/** 删掉紧邻重复的分句（「脸红到耳根，脸红到耳根」）。 */
export function dedupeClauses(text) {
  const lines = String(text || '').split(/\r?\n/);
  return lines.map((line) => {
    const parts = line.split(/([，,；;])/);
    const out = [];
    for (let i = 0; i < parts.length; i += 2) {
      const seg = parts[i] || '';
      const sep = parts[i + 1] || '';
      const prev = out.length >= 2 ? String(out[out.length - 2]).trim() : '';
      if (seg.trim() && prev && seg.trim() === prev) continue;   // 与上一个分句完全相同 → 丢
      out.push(seg, sep);
    }
    return out.join('').replace(/[，,；;]\s*$/, '');
  }).join('\n');
}

/** 控制省略号密度：一条消息最多 max 处（连续……算 1 处），超出在句末变句号、句中变逗号 */
export function capEllipsis(text, max = 3) {
  const t = String(text || '');
  let n = 0;
  return t.replace(/(?:…+|\.{3,})/g, (m, offset, str) => {
    n += 1;
    if (n <= max) return m;
    const after = str.slice(offset + m.length);
    if (/^\s*(?:[\r\n]|$|[）)"”」』])/.test(after)) return '。';
    if (/^\s*[！？!?。]/.test(after)) return '';
    return '，';
  });
}

/**
 * 出口整形总入口。
 * @param {string} text 模型原文
 * @param {{selfName?:string, maxEllipsis?:number}} opts
 */
export function shapeReply(text, opts = {}) {
  let t = String(text || '');
  // 本地思考型模型偶尔把 <think>...</think> 泄漏到 content；
  // reasoning_content 已由 transport 单独承接，这段绝不能发给用户。
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^\s*<think>[\s\S]*$/i, '');
  // 防御性剥离 Gemma 4 <|thought|>...<thought|> 标签与偶发内心独白前缀
  t = t.replace(/<\|thought\|>[\s\S]*?<thought\|>/gi, '').replace(/<\|thought\|>[\s\S]*$/i, '');
  t = t.replace(/^\s*\[内心快思[：:][^\]]*\]\s*/i, '');
  t = stripSelfPrefix(t, opts.selfName);
  t = collapseStutter(t);
  t = dedupeClauses(t);
  t = capEllipsis(t, Number(opts.maxEllipsis ?? 3));
  // 统一错配的全半角括号（如“（把腿蹭过去)”→“（把腿蹭过去）”），不动纯英文代码括号
  t = t.replace(/（([^）\r\n]{1,120})\)/g, '（$1）');
  t = t.replace(/\(([^)\r\n]*[\u4e00-\u9fff][^)\r\n]{0,120})）/g, '（$1）');
  // 绝不在行尾/句尾留下悬空逗号或分号（如“真是个没出息的坏家伙，”）
  t = t.replace(/[，,；;]+(?=\s*(?:\r?\n|$))/g, '。');
  t = t.replace(/([！？?!~～♥♡])[。，,]+/g, '$1');
  t = t.replace(/[。，,]+([♥♡])/g, '$1');
  // 收掉连续刷屏的波浪号/爱心，保留单次自然点缀（如“哥～哥～”不受影响）
  t = t.replace(/([～♥♡])\1+/g, '$1');
  if (!HAS_CODE_OR_TABLE_RE.test(t)) {
    t = t.replace(/~{2,}/g, '~');
  }
  // 清掉整形后可能留下的空行堆积
  t = t.replace(/\n{3,}/g, '\n\n').trim();
  return t;
}

const HAS_CODE_OR_TABLE_RE = /```|^\s*\|.*\|\s*$/m;
const BUBBLE_PIPE_SPLIT_RE = /\s*\|\|\s*|\r?\n\s*[|｜]\s*|\s+[|｜]\s+/;
const BUBBLE_PIPE_GLOBAL_RE = /\s*\|\|\s*|\r?\n\s*[|｜]\s*|\s+[|｜]\s+/g;
const EDGE_PIPE_RE = /^\s*[|｜]+\s*|\s*[|｜]+\s*$/gm;

/**
 * Split casual or intimate sister replies into paced chat bubbles.
 * Serious/deep-thinking/too-short/long/formatted replies remain intact as 1 bubble.
 * Parenthetical action chunks are never emitted as standalone bubbles.
 */
export function splitNaturalBubbles(text, { sisterName = '', isSerious = false, isIntimate = false, allowThree = false } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return [{ text: '', delayMs: 0 }];
  if (HAS_CODE_OR_TABLE_RE.test(clean)) return [{ text: clean, delayMs: 0 }];
  const explicitSplit = BUBBLE_PIPE_SPLIT_RE.test(clean);
  const stripSep = (s) => String(s || '').replace(BUBBLE_PIPE_GLOBAL_RE, ' ').replace(EDGE_PIPE_RE, '').trim();
  const minLen = explicitSplit ? 2 : (isIntimate ? 50 : 32);
  const maxLen = isIntimate ? 360 : 150;
  if (isSerious === true || clean.length < minLen || clean.length > maxLen || /^\s*\d+[.、]/m.test(clean)) {
    return [{ text: stripSep(clean), delayMs: 0 }];
  }

  const isPureParen = (s) => /^[（(][^）)\n]+[）)][。！？?!~～…♥♡\s]*$/.test(String(s || '').trim());
  const spokenLen = (s) => String(s || '').replace(/[（(][^）)\n]*[）)]/g, '').replace(/[\s，。！？?!~～…♥♡,.]/g, '').length;
  const joinChunks = (a, b) => {
    const left = String(a || '').trim();
    const right = String(b || '').trim();
    if (!left) return right;
    if (!right) return left;
    return /[。！？?!~～…♥♡）)]$/.test(left) ? `${left}${right}` : `${left} ${right}`;
  };

  let rawChunks = [];
  if (explicitSplit) {
    rawChunks = clean.split(BUBBLE_PIPE_SPLIT_RE).map((s) => s.replace(EDGE_PIPE_RE, '').trim()).filter(Boolean);
  } else if (isIntimate) {
    const lines = clean.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    if (lines.length >= 2) {
      rawChunks = lines;
    }
  }
  if (!rawChunks.length) {
    let buf = '';
    let parenDepth = 0;
    let cnParenDepth = 0;
    let inCnQuote = false;
    let inAsciiQuote = false;
    const isTerm = (ch) => ch === '。' || ch === '！' || ch === '？' || ch === '~' || ch === '～' || ch === '♥' || ch === '♡' || ch === '\n';

    for (let i = 0; i < clean.length; i += 1) {
      const ch = clean[i];
      buf += ch;
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '（') cnParenDepth += 1;
      else if (ch === '）' && cnParenDepth > 0) cnParenDepth -= 1;
      else if (ch === '“') inCnQuote = true;
      else if (ch === '”') inCnQuote = false;
      else if (ch === '"') inAsciiQuote = !inAsciiQuote;

      if (parenDepth === 0 && cnParenDepth === 0 && !inCnQuote && !inAsciiQuote) {
        const nextCh = clean[i + 1] || '';
        const isInlineTilde = (ch === '~' || ch === '～') && /^[\u4e00-\u9fa5，,、]/.test(nextCh);
        if (isTerm(ch) && !isInlineTilde) {
          while (i + 1 < clean.length && isTerm(clean[i + 1])) {
            const afterNext = clean[i + 2] || '';
            if ((clean[i + 1] === '~' || clean[i + 1] === '～') && /^[\u4e00-\u9fa5，,、]/.test(afterNext)) break;
            i += 1;
            buf += clean[i];
          }
          const trimmed = buf.trim();
          if (trimmed) rawChunks.push(trimmed);
          buf = '';
        } else if (isIntimate && ch === '）' && !isPureParen(buf) && !/[，,；;…♥♡～~。！？?!]/.test(clean[i + 1] || '') && spokenLen(buf) >= 6 && clean.slice(i + 1).trim().length >= 12) {
          const trimmed = buf.trim();
          if (trimmed) rawChunks.push(trimmed);
          buf = '';
        } else if (isIntimate && ch === '…' && clean[i + 1] !== '…' && buf.trim().length >= 14 && spokenLen(buf) >= 6 && clean.slice(i + 1).trim().length >= 12) {
          const trimmed = buf.trim();
          if (trimmed) rawChunks.push(trimmed);
          buf = '';
        }
      }
    }
    if (buf.trim()) rawChunks.push(buf.trim());
  }
  if (rawChunks.length <= 1) return [{ text: stripSep(clean), delayMs: 0 }];

  // Pass 1: attach any pure-parenthetical action chunk to an adjacent spoken chunk.
  const noPureParen = [];
  let pendingAction = '';
  for (let i = 0; i < rawChunks.length; i += 1) {
    const cur = rawChunks[i].trim();
    if (!cur) continue;
    if (isPureParen(cur)) {
      if (noPureParen.length > 0) {
        noPureParen[noPureParen.length - 1] = `${noPureParen[noPureParen.length - 1]}${cur}`;
      } else {
        pendingAction = pendingAction ? `${pendingAction}${cur}` : cur;
      }
    } else {
      noPureParen.push(pendingAction ? `${pendingAction} ${cur}` : cur);
      pendingAction = '';
    }
  }
  if (pendingAction) {
    if (noPureParen.length > 0) noPureParen[0] = `${pendingAction} ${noPureParen[0]}`;
    else noPureParen.push(pendingAction);
  }

  // Pass 2: merge tiny fragments onto neighboring chunks.
  const minChunkLen = explicitSplit ? 2 : (isIntimate ? 12 : 8);
  const minChunkSpoken = explicitSplit ? 2 : (isIntimate ? 6 : 5);
  const merged = [];
  for (let i = 0; i < noPureParen.length; i += 1) {
    const cur = noPureParen[i];
    if (cur.length < minChunkLen || spokenLen(cur) < minChunkSpoken) {
      if (merged.length > 0) {
        merged[merged.length - 1] = joinChunks(merged[merged.length - 1], cur);
      } else if (i + 1 < noPureParen.length) {
        noPureParen[i + 1] = joinChunks(cur, noPureParen[i + 1]);
      } else {
        merged.push(cur);
      }
    } else {
      merged.push(cur);
    }
  }

  const maxBubbles = (isIntimate || explicitSplit) ? (allowThree || clean.length >= 115 ? 3 : 2) : 2;
  while (merged.length > maxBubbles) {
    const tail = merged.pop();
    merged[merged.length - 1] = joinChunks(merged[merged.length - 1], tail);
  }

  const minFinalSpoken = explicitSplit ? 2 : (isIntimate ? 8 : 6);
  if (merged.length < 2 || merged.length > maxBubbles || merged.some((b) => isPureParen(b) || spokenLen(b) < minFinalSpoken)) {
    return [{ text: stripSep(clean), delayMs: 0 }];
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return merged.map((chunk, idx) => {
    const outText = stripSep(chunk);
    if (idx === 0) return { text: outText, delayMs: 0 };
    const len = outText.length;
    const delayMs = isIntimate
      ? clamp(480 + len * 9, 480, 880)
      : (sisterName === '桐子' ? clamp(350 + len * 10, 350, 650)
        : (sisterName === '小柚' ? clamp(400 + len * 11, 400, 720)
          : (sisterName === '椿花' ? clamp(450 + len * 12, 450, 800)
            : clamp(380 + len * 11, 380, 700))));
    return { text: outText, delayMs };
  });
}

/**
 * Optionally split a private-group bot reply into 1-3 short paced bubbles.
 * Explicit `||` delimiters always attempt multi-bubble emission; otherwise a natural
 * random chance decides whether sufficiently long replies break into 2-3 bubbles.
 */
export function splitPrivateGroupBubbles(text, {
  sisterName = '',
  isIntimate = false,
  allowMulti = true,
  allowThree = false,
  rng = Math.random,
} = {}) {
  const clean = String(text || '').trim();
  if (!clean) return [{ text: '', delayMs: 0 }];
  if (HAS_CODE_OR_TABLE_RE.test(clean)) return [{ text: clean, delayMs: 0 }];
  const stripSingle = (s) => String(s || '').replace(BUBBLE_PIPE_GLOBAL_RE, ' ').replace(EDGE_PIPE_RE, '').trim();
  if (BUBBLE_PIPE_SPLIT_RE.test(clean)) {
    return splitNaturalBubbles(clean, { sisterName, isIntimate, allowThree: true })
      .map((b) => ({ ...b, text: stripSingle(b.text) }))
      .filter((b) => b.text);
  }
  const normalized = stripSingle(clean);
  if (!allowMulti) return [{ text: normalized, delayMs: 0 }];
  const minAutoLen = isIntimate ? 54 : 36;
  if (normalized.length < minAutoLen) return [{ text: normalized, delayMs: 0 }];
  const chance = allowThree ? 0.65 : 0.40;
  if (rng() >= chance) return [{ text: normalized, delayMs: 0 }];
  return splitNaturalBubbles(normalized, { sisterName, isIntimate, allowThree });
}

const THOUGHT_LEAK_RE = /(?:^|\n)\s*(?:\*\s+|-\s+)?(?:Current\s+Time|Context\s+recap|User:|Assistant:|Model:|Persona(?:\s+Check)?:|Current\s+Task:|Wait,\s+(?:looking|the\s+user)|Option\s+\d+\s*\(|Attempt\s+\d+\s*\(|Incorrect\s+persona|Thinking\s+Process)/i;

export function hasThoughtLeak(text) {
  return THOUGHT_LEAK_RE.test(String(text || ''));
}
