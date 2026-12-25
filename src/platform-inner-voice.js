// 平台级「角色心声」通用模块（100% 人设中立）
// 作用：让模型在正式开口前，先在第一行以 [心声：…] 写出符合人设的内心思维链，
// 随后换行输出真正说出口的台词；前后端彻底剥离心声标签，群聊严格隔离跨 Bot 读心。

export const INNER_VOICE_PROMPT_RULE = [
  '【角色心声（先想再说）】',
  '正式开口前，先在第一行用「[心声：…]」写一句你此刻真实的内心想法（10～30字，第一人称“我”、严格贴合你自己的身份与人设，不要写成 AI 分析或工作汇报，也不要提前复述或剧透下面要说的台词），换行后再写真正说出口的话。',
  '写心声前先核对主次与当下事实：1）明确“我是谁”，绝不代入或复读前一位发言成员的视角——别人刚说“她们/他们/别人/其他人”时，先想清里面包不包括你自己；2）分清谁在跟谁说话、动作谁主动谁被动，以及刚才自己正在参与哪件事、站在什么立场（不要忘掉自己刚接下的事或突然把自己当旁观者），群聊里只评价最近几条确实发了言或动了手的成员，没说话的人不要脑补她在起哄或搭腔；3）立足当下真实空间与状态——刚发消息的人此刻是清醒的，若对方明确说自己在外面、出门了、不在身边或回不去，你们就是隔着手机聊天，绝不瞬移写贴近、触碰、钻进怀里等面对面接触动作，看清对方说的是“先忙了/待会”还是“忙完了”，绝不脑补对方睡着或没发生过的事。',
  '严格保持结构：第一行 [心声：…]，第二行起才是说出口的话；绝不要在台词正文里再出现“[心声：”字样。只有当整条回复不足 8 字的极短纯附和，或决定沉默（[沉默]）时才可省略心声；决定只沉默时不写心声，只输出 [沉默]。只要回复包含完整句子或动作描写，开头即使有语气词也必须先写心声。',
].join('\n');

const THOUGHT_LABEL_RE = '(?:心声|内心独白|内心想法|内心)';
const LEADING_INNER_VOICE_RE = new RegExp(
  `^[\\s*]*(\\[\\[|\\[|【|\\(|（)\\s*${THOUGHT_LABEL_RE}\\s*[:：\\s]\\s*([\\s\\S]+)$`
);
const EXTRA_INNER_VOICE_TAG_RE = new RegExp(
  `(?:\\[\\[|\\[|【)\\s*${THOUGHT_LABEL_RE}\\s*[:：\\s][^\\]\\】\\n]{1,220}(?:\\]\\]|\\]|】)[ \\t]*\\r?\\n?`,
  'g'
);
const STRAY_PREFIX_ONLY_RE = new RegExp(
  `^(?:\\[\\[|\\[|【|\\(|（)\\s*${THOUGHT_LABEL_RE}\\s*[:：\\s]?\\s*`
);
const SILENT_TOKEN_RE = /^(?:[（(\s*]*\[沉默\][）)\s*]*|沉默)$/;

const CANONICAL_OPEN_PREFIXES = [
  '[心声：', '[心声:', '[心声 ',
  '[[心声：', '[[心声:',
  '【心声：', '【心声:', '【心声 ',
  '[内心：', '[内心:', '[内心 ',
  '【内心：', '【内心:', '【内心 ',
  '[内心独白：', '[内心独白:',
  '【内心独白：', '【内心独白:',
  '[内心想法：', '【内心想法：',
  '(心声：', '(心声:',
  '（心声：', '（心声:',
];

function stripMatchingOuterDelimiters(raw) {
  let out = String(raw || '').trim();
  const pairs = [
    ['（', '）'],
    ['(', ')'],
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
    ['"', '"'],
  ];
  let changed = true;
  while (changed && out.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (!out.startsWith(open) || !out.endsWith(close)) continue;
      // Only strip if the closing char doesn't terminate an earlier segment.
      const inner = out.slice(open.length, out.length - close.length);
      if (open === close || !inner.includes(close)) {
        out = inner.trim();
        changed = true;
        break;
      }
    }
  }
  return out;
}

export function sanitizeInnerThought(raw) {
  let clean = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s*]+|[\s*]+$/g, '')
    .trim();
  if (!clean) return '';
  clean = stripMatchingOuterDelimiters(clean);
  clean = clean.replace(STRAY_PREFIX_ONLY_RE, '').trim();
  clean = stripMatchingOuterDelimiters(clean);
  if (!clean || SILENT_TOKEN_RE.test(clean)) return '';
  return clean.slice(0, 180).trim();
}

function closingDelimiterFor(openToken) {
  if (openToken === '[[') return ']]';
  if (openToken === '[') return ']';
  if (openToken === '【') return '】';
  if (openToken === '(') return ')';
  if (openToken === '（') return '）';
  return ']';
}

function stripExtraInnerVoiceTags(text) {
  return String(text || '')
    .replace(EXTRA_INNER_VOICE_TAG_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析模型输出，分离「第一行心声」与「真正说出口的台词」。
 * 保证永远不会返回未剥离的 `[心声：...]` 协议标签，也不返回空台词（除明确 [沉默] 外）。
 */
export function parseInnerVoice(rawText) {
  const source = String(rawText || '').trim();
  if (!source) return { text: '', innerThought: '' };
  if (SILENT_TOKEN_RE.test(source)) {
    return { text: '[沉默]', innerThought: '' };
  }

  const m = LEADING_INNER_VOICE_RE.exec(source);
  if (!m) {
    return {
      text: stripExtraInnerVoiceTags(source),
      innerThought: '',
    };
  }

  const openToken = m[1];
  const rest = m[2];
  const closeToken = closingDelimiterFor(openToken);
  const closeIdx = rest.indexOf(closeToken);
  const nlIdx = rest.indexOf('\n');

  let rawThought = '';
  let rawSpoken = '';

  if (closeIdx >= 0 && closeIdx <= 260 && (nlIdx < 0 || closeIdx <= nlIdx + 120)) {
    rawThought = rest.slice(0, closeIdx);
    rawSpoken = rest.slice(closeIdx + closeToken.length).replace(/^\s*\*+\s*/, '');
  } else if (nlIdx >= 0) {
    rawThought = rest.slice(0, nlIdx);
    rawSpoken = rest.slice(nlIdx + 1);
  } else {
    // 整段只有未闭合的「[心声：...」，直接恢复成台词，避免丢回复或漏标签
    const recovered = sanitizeInnerThought(rest);
    return {
      text: recovered,
      innerThought: '',
    };
  }

  const innerThought = sanitizeInnerThought(rawThought);
  let spoken = stripExtraInnerVoiceTags(rawSpoken).replace(/^[\s\r\n]+/, '').trim();

  if (SILENT_TOKEN_RE.test(spoken)) {
    return { text: '[沉默]', innerThought: '' };
  }

  if (!spoken) {
    // 仅生成了心声却被 max_tokens 截断正文：兜底转为正常台词，不让气泡变空
    return {
      text: innerThought,
      innerThought: '',
    };
  }

  return { text: spoken, innerThought };
}

/**
 * 流式 SSE 增量过滤器：
 * 在 `detect` / `thought` 阶段缓冲开头的 `[心声：…]`，防止协议括号闪进气泡；
 * 心声收尾后发出 `onThought`，随后的正文 token 零延迟直通 `onText`。
 */
export function createInnerVoiceStreamParser({ onThought, onText } = {}) {
  let state = 'detect';
  let buffer = '';
  let closeToken = ']';
  let awaitingSpokenStart = false;
  let emittedThought = '';

  const emitText = (chunk) => {
    if (!chunk) return;
    let out = String(chunk);
    if (awaitingSpokenStart) {
      out = out.replace(/^[\s\r\n]+/, '');
      if (!out) return;
      awaitingSpokenStart = false;
    }
    onText?.(out);
  };

  const emitThought = (rawThought) => {
    const clean = sanitizeInnerThought(rawThought);
    if (!clean) return;
    emittedThought = clean;
    onThought?.(clean);
  };

  const processThought = () => {
    const closeIdx = buffer.indexOf(closeToken);
    const nlIdx = buffer.indexOf('\n');
    if (closeIdx >= 0 && (nlIdx < 0 || closeIdx <= nlIdx + 120)) {
      const thoughtPart = buffer.slice(0, closeIdx);
      const tail = buffer.slice(closeIdx + closeToken.length).replace(/^\*+/, '');
      buffer = '';
      state = 'spoken';
      awaitingSpokenStart = true;
      emitThought(thoughtPart);
      emitText(tail);
      return;
    }
    if (nlIdx >= 0) {
      const thoughtPart = buffer.slice(0, nlIdx);
      const tail = buffer.slice(nlIdx + 1);
      buffer = '';
      state = 'spoken';
      awaitingSpokenStart = true;
      emitThought(thoughtPart);
      emitText(tail);
      return;
    }
    if (buffer.length > 260) {
      const thoughtPart = buffer;
      buffer = '';
      state = 'spoken';
      awaitingSpokenStart = true;
      emitThought(thoughtPart);
    }
  };

  const couldMatchOpenPrefix = (trimmed) => {
    if (!trimmed) return true;
    const compact = trimmed.replace(/\s+/g, '');
    return CANONICAL_OPEN_PREFIXES.some((prefix) => prefix.startsWith(compact));
  };

  return {
    push(chunk) {
      const piece = String(chunk || '');
      if (!piece) return;

      if (state === 'spoken') {
        emitText(piece);
        return;
      }

      buffer += piece;

      if (state === 'detect') {
        const leadingMatch = /^([\s*]*)([\s\S]*)$/.exec(buffer);
        const trimmed = leadingMatch ? leadingMatch[2] : buffer;
        if (!trimmed) {
          if (buffer.length > 12) {
            const flushBuf = buffer;
            buffer = '';
            state = 'spoken';
            emitText(flushBuf);
          }
          return;
        }
        const openMatch = new RegExp(
          `^(\\[\\[|\\[|【|\\(|（)\\s*${THOUGHT_LABEL_RE}\\s*[:：\\s]\\s*([\\s\\S]*)$`
        ).exec(trimmed);
        if (openMatch) {
          closeToken = closingDelimiterFor(openMatch[1]);
          buffer = openMatch[2] || '';
          state = 'thought';
          processThought();
          return;
        }
        if (trimmed.length <= 12 && couldMatchOpenPrefix(trimmed)) {
          return;
        }
        const flushBuf = buffer;
        buffer = '';
        state = 'spoken';
        emitText(flushBuf);
        return;
      }

      if (state === 'thought') {
        processThought();
      }
    },

    flush() {
      if (state === 'detect' && buffer) {
        const out = buffer.trim();
        buffer = '';
        state = 'spoken';
        if (out) emitText(out);
        return;
      }
      if (state === 'thought' && buffer) {
        // 截断时未输出正文：把已收到的心声转回正文兜底
        const recovered = sanitizeInnerThought(buffer);
        buffer = '';
        state = 'spoken';
        awaitingSpokenStart = false;
        if (recovered) emitText(recovered);
      }
    },

    getEmittedThought() {
      return emittedThought;
    },
  };
}
