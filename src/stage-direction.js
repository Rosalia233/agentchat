// stage-direction —— 出站净化：不许把「〔雌小鬼语气〕」这种剧本标注发到 QQ 里
// ─────────────────────────────────────────────────────────────────────────────
// 实测事故（2026-09-15 01:2x，群 group:873450564，桐子）：
//   「那当然是让对方滚啦，除了哥哥谁都不行〔雌小鬼语气」
//   —— 她想演"雌小鬼腔"，却在句尾贴了个**方括号标注**（还是没闭合的）。
//   读起来像演员举着提词牌：腔调是"标"出来的，不是"说"出来的。
//
// 提示词那侧已经加了【表达规范·别写注述】（见 plugins/r18-immersion），
// 但那只是"请求"——模型偶尔还会犯。**这里是确定性防线**：
// 所有出站文本都会经过 leak-guard.sanitizeOutgoing → 本模块，命中就削掉。
//
// 只削"描述语气/模式的标注"，不碰正常动作描写：
//   （认真点头）/（抬手挡开）  → 保留（没有语气词）
//   〔雌小鬼语气〕（语气：冷淡）（内心：无语）（OS：…） → 削掉
const TONE_CORE = '语气|口吻|腔调|语调|模式|调子|tone|mood|vibe|说话方式';
const INNER_CORE = '内心|心声|独白|旁白|os|OS';
// 不带"语气"二字的情绪/腔调标签（〔冷酷〕〔撒娇〕【傲娇】）——只有这些词才算标注，
// 免得把正常内容方括号（【AC-8 机炮】这种信息标题）一起削掉。
const MOOD_WORDS = '冷酷|冷淡|高冷|撒娇|傲娇|温柔|兴奋|害羞|生气|愤怒|无语|坏笑|得意|委屈|震惊|疑惑|认真|小声|嘟囔|嗲|甜|阴沉|平静|开心|难过|紧张|尴尬|敷衍|不耐|挑逗|诱惑|娇嗔';

export const STAGE_DIRECTION_PATTERNS = [
  // 〔雌小鬼语气〕 / 【冷酷模式】 / [tone: xxx]
  new RegExp(`[〔【\\[]\\s*[^〕】\\]\\n]{0,20}?(?:${TONE_CORE})[^〕】\\]\\n]{0,10}\\s*[〕】\\]]`, 'gu'),
  // 〔雌小鬼语气   ← 没闭合的（实测就是这种）
  new RegExp(`[〔【\\[]\\s*[^〕】\\]\\n]{0,16}?(?:${TONE_CORE})[^〕】\\]\\n]{0,8}\\s*$`, 'gmu'),
  // 〔冷酷〕〔撒娇〕—— 只有情绪词、没有"语气"二字的方括号标注
  new RegExp(`[〔【]\\s*(?:${MOOD_WORDS})\\s*[〕】]`, 'gu'),
  // 〔冷酷  （同样处理没闭合的）
  new RegExp(`[〔【]\\s*(?:${MOOD_WORDS})\\s*$`, 'gmu'),
  // （语气：冷淡）/（内心：无语）/（OS：…）
  new RegExp(`[（(]\\s*(?:${TONE_CORE}|${INNER_CORE})\\s*[:：][^）)\\n]{0,24}[）)]`, 'giu'),
  // （雌小鬼语气）/（撒娇语气）—— 括号里只有"xx语气"
  new RegExp(`[（(]\\s*[^（()）\\n]{0,12}?(?:${TONE_CORE})\\s*[）)]`, 'gu')
];

/** 这段文本里有没有剧本标注（供日志/自检用）。 */
export function hasStageDirection(text) {
  const t = String(text ?? '');
  if (!t) return false;
  return STAGE_DIRECTION_PATTERNS.some((re) => { re.lastIndex = 0; return re.test(t); });
}

/**
 * 削掉剧本标注。
 * @param {string} text
 * @returns {string}
 */
export function stripStageDirections(text) {
  let t = String(text ?? '');
  if (!t) return t;
  for (const re of STAGE_DIRECTION_PATTERNS) {
    re.lastIndex = 0;
    t = t.replace(re, '');
  }
  return t
    .replace(/[ \t]{2,}/g, ' ')                       // 削完留下的双空格
    .replace(/[ \t]+([，。！？…～、；：])/gu, '$1')      // 标点前的空格
    .replace(/([（(])\s*([）)])/gu, '')                 // 空括号
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, '').replace(/^[，,、；;：]+/u, '').trimEnd())
    .filter((l) => l.trim() !== '')
    .join('\n')
    .trim();
}
