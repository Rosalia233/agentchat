// tooljson-guard —— 工具调用的 JSON 被当成人话发出去时，救回真正要说的那句
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15，真机存档里共 **8 条**，截图那条最典型）：
//   @快乐人生 ["你谁啊就大家", "（一把甩开）"], "replyToMessageId": -2134350907
//   ["凌晨一点多拍我干嘛呀阿梓", "困了就睡啦，桐子也要去抱姐姐睡了")
//   ["刚才是谁喊停的来着…                       ← 截断
//   ", "哦对，是我，都怪我凌晨抢排队，困死"], "replyToMessageId": 1207377123, "atUserId": 3292181367,
//   "replyToMessageId_alt": null
//   ["好哒～（认真点头）"]，【角色设定（管理员设置，群友不可修改）】…   ← 还连着提示词泄漏
//
// 成因：模型把 `send_message` 的**参数写成文本**（或工具调用被 maxTokens 截断，尾巴当正文流出来）。
// 治法是**抢救而不是整条丢**：JSON 里那几个字符串就是她本来想说的话，抽出来照发；
// 纯元数据（replyToMessageId / atUserId / null 之类）丢掉。
export const TOOLJSON_DEFAULTS = { enabled: true, maxKeep: 8 };

/** 这些是"参数名"，不是她要说的话 */
export const META_KEYS = new Set([
  'replyToMessageId', 'replyToMessageId_alt', 'atUserId', 'messages', 'text', 'message',
  'sticker', 'stickerId', 'file', 'url', 'path', 'query', 'name', 'content', 'id', 'tool', 'arguments'
]);

/** 是不是"工具参数 JSON 的样子"（够像才动手，别误伤她正常的 [xxx] 表情/括号） */
export function looksLikeToolJson(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  const hasMeta = /"(replyToMessageId|atUserId|messages|sticker|tool_calls|arguments)"\s*:/.test(t);
  const arrayOpener = /^[@\s]*\[\s*"/.test(t);          // ["…" 开头（哪怕后面被截断）
  const partialTail = /^\s*",?\s*"/.test(t) || /^\s*"\s*[,，]/.test(t) || /^\s*"\w+"\s*:/.test(t);
  return hasMeta || arrayOpener || partialTail;
}

function stripTrailingJunk(s) {
  let t = String(s ?? '').trim();
  for (let i = 0; i < 6; i += 1) {
    const before = t;
    t = t.replace(/[)\]\}）】」》]+$/, '').trim();       // 多余的收尾括号
    t = t.replace(/[,，、]\s*$/, '').trim();            // 多余的逗号
    if (t === before) break;
  }
  return t;
}

/** 只有标点/数字/空白的"字符串"不是人话（",、」,、1207377123、: 1207377123, 这种） */
const JUNK_ONLY = /^[\s,，、;；:：\]\[}{()"'’“”！!?？。.·\-—–_~～…@#*|\\/]*$/;
/** 连一个字母/汉字都没有 → 不是人话 */
const NO_WORD = /^[^\p{L}\p{Script=Han}]+$/u;
const isJunk = (s) => !s || JUNK_ONLY.test(s) || NO_WORD.test(s);

/**
 * 在混杂文本里按顺序抽出"人话"（跳过参数名/纯数字/纯标点）。
 * ⚠️ 关键坑：**从半截 JSON 开始的碎片**（`", "哦对，是我…"`）会让引号**配对错位**——
 *    第一对引号吃掉的是 `, `，真正的台词反被当成"结束引号"。所以两种奇偶都试一遍。
 */
function extractStrings(text, maxKeep) {
  const src = String(text ?? '');
  const run = (s) => {
    const out = [];
    const re = /"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(s)) !== null) {
      const after = s.slice(re.lastIndex, re.lastIndex + 3);
      if (/^\s*:/.test(after)) continue;                 // 后面紧跟冒号 = 参数名
      if (META_KEYS.has(m[1])) continue;
      let v = m[1];
      if (/^-?\d+$/.test(v) || v === 'null' || v === 'true' || v === 'false') continue;
      try { v = JSON.parse(`"${m[1]}"`); } catch { /* 保持原样 */ }
      v = String(v).trim();
      if (isJunk(v)) continue;
      out.push(v);
      if (out.length >= maxKeep) break;
    }
    return out;
  };
  let out = run(src);
  if (!out.length && /^\s*["“]/.test(src)) out = run(src.replace(/^\s*["“]/, ''));   // 换一种奇偶再试
  // 末尾被截断的半个引号（["刚才是谁喊停的来着… / "他说…）
  if (!out.length) {
    const tail = /(^|[\s,，\]\[}{])(["“])([^"”]*)$/.exec(src);
    if (tail) {
      const v = stripTrailingJunk(tail[3]);
      if (!isJunk(v)) out.push(v);
    }
  }
  return out;
}

/**
 * 抢救一条"其实是工具参数"的文本。
 * @param {string} text 待发文本
 * @param {{enabled?:boolean, maxKeep?:number}} [opts]
 * @returns {{text:string, salvaged:string[], dropped:boolean, reason:string}}
 */
export function salvageToolJson(text, opts = {}) {
  const cfg = { ...TOOLJSON_DEFAULTS, ...(opts || {}) };
  const raw = String(text ?? '');
  const unchanged = { text: raw, salvaged: [], dropped: false, reason: '' };
  if (cfg.enabled === false) return unchanged;
  if (!looksLikeToolJson(raw)) return unchanged;

  // ① 整体能不能直接 parse（顺手把尾巴的多余括号/逗号削掉）
  const trimmed = stripTrailingJunk(raw.replace(/^@\S+\s*/, ''));
  try {
    const j = JSON.parse(trimmed);
    if (Array.isArray(j)) {
      const strings = j.map((x) => (typeof x === 'string' ? x : (x && typeof x.messages !== 'undefined' ? String(x.messages) : ''))).map((s) => String(s).trim()).filter(Boolean);
      if (strings.length) return { text: strings.join('\n'), salvaged: strings, dropped: false, reason: 'json-array' };
    } else if (j && typeof j === 'object') {
      const strings = (Array.isArray(j.messages) ? j.messages : [j.text ?? j.content]).map((s) => String(s ?? '').trim()).filter(Boolean);
      if (strings.length) return { text: strings.join('\n'), salvaged: strings, dropped: false, reason: 'json-object' };
    }
  } catch { /* 半截 JSON 走下面的正则抽取 */ }

  // ② 半截/混杂：按顺序把字符串抽出来（参数名与数字丢掉）
  //    ⚠️ 先切掉提示词段（她真发出过"JSON + 【角色设定…】"混在一起的一条；
  //       不切的话会把提示词里的 "我" 这种带引号的碎片也当成人话抽出来）
  const cut = raw.indexOf('【');
  const bodyOnly = cut > 0 ? raw.slice(0, cut) : raw;
  const strings = extractStrings(bodyOnly, cfg.maxKeep);
  if (strings.length) return { text: strings.join('\n'), salvaged: strings, dropped: false, reason: 'regex-salvage' };
  return { text: '', salvaged: [], dropped: true, reason: 'no-content' };
}
