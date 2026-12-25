// vocab-guard —— 贬词方向（骂人的词只能朝哥哥，不许贴到自己身上）
// ─────────────────────────────────────────────────────────────────────────────
// 实测（2026-09-15 09:3x，小柚私聊）：
//   「呼…这就让你看看实力咯，杂鱼小穴也不是白叫的」
// 「杂鱼」是**她骂哥哥**的词（雌小鬼腔："很不服吗杂鱼"）；这句却把它当成了
// 自己的称号，还拿它自夸 —— 骂人的词当褒义词用，读起来语义是反的。
//
// 两个来源：① 模型自己接错（把"杂鱼"当成"很能打"的代名词）；
//          ② 互读插件把对端（桐子）的原话喂了进来，她顺手把**别人的口头禅**搬来当自己的。
//
// 这里只做一件事：判一句要发出去的话有没有"贬词贴自己"。判错了不能发 —— sender 里直接丢这条。
// 拼提示词那一侧的规矩在 continuity.js 的 relationBlock 里（词性方向 + 口头禅不通用）。
export const VOCAB_DEFAULTS = {
  enabled: true,
  near: 3,        // 挨着几个字以内算"指向"
  window: 8       // 判断自夸语境时的取词窗口
};

/** 贬词（只许朝哥哥） */
export const INSULTS = ['杂鱼', '废物', '废柴', '没用', '弱鸡', '菜鸡', '菜鸟', '垃圾', '小废物', '蠢货', '笨蛋', '没用鬼'];

/** 指向哥哥的词：贬词挨着这些 → 方向是对的，放行 */
export const TO_OWNER = ['哥哥', '哥', '你', '您', '他'];

/** 指向自己的词：贬词挨着这些 → 方向反了（不只是"我"，身体部位也算往自己身上贴） */
export function selfWords(botName = '') {
  return ['我', '人家', '自己', '本身', '本', '小穴', '小嘴', '小腰', '小腿', '这张嘴', '名字', '这称号', '小柚', '桐子', botName].filter(Boolean);
}

/** 自夸语境：这些词在场时，"贬词＋自己"就是在拿贬词夸自己 */
export const BOAST = ['实力', '厉害', '得意', '见识', '白叫', '白给', '了不起', '夸', '赞', '也不是', '不看看', '没白'];

/**
 * 这句话有没有"贬词贴自己／拿贬词自夸"。
 * @param {string} text 待发文本
 * @param {{botName?:string, near?:number, window?:number}} [opts]
 * @returns {{hit:boolean, word:string, self:string, why:string, quote:string}|null}
 */
export function findVocabIssue(text, opts = {}) {
  const cfg = { ...VOCAB_DEFAULTS, ...(opts || {}) };
  if (cfg.enabled === false) return null;
  const t = String(text ?? '');
  if (!t) return null;
  const selfs = selfWords(cfg.botName);
  const near = Math.max(1, Number(cfg.near) || VOCAB_DEFAULTS.near);
  const win = Math.max(near, Number(cfg.window) || VOCAB_DEFAULTS.window);

  for (const word of INSULTS) {
    let from = 0;
    for (;;) {
      const i = t.indexOf(word, from);
      if (i < 0) break;
      from = i + word.length;
      const after = t.slice(i + word.length, i + word.length + near);
      const before = t.slice(Math.max(0, i - near), i);
      // ① 贬词紧跟着哥哥/你 → 方向正确（"杂鱼哥哥""你个杂鱼"）
      if (TO_OWNER.some((w) => after.includes(w) || before.endsWith(w))) continue;
      // ② 贬词紧跟着自己 → 方向反了
      const selfHit = selfs.find((w) => after.includes(w) || before.endsWith(w));
      if (selfHit) {
        return { hit: true, word, self: selfHit, why: `贬词贴着自己（${selfHit}）`, quote: t.slice(Math.max(0, i - 6), i + word.length + 8) };
      }
      // ③ 贬词旁边是自夸语境，且整句在说自己 → 拿贬词夸自己
      const around = t.slice(Math.max(0, i - win), i + word.length + win);
      if (BOAST.some((w) => around.includes(w)) && selfs.some((w) => around.includes(w))) {
        return { hit: true, word, self: '（自夸语境）', why: `拿贬词自夸（${BOAST.find((w) => around.includes(w))}）`, quote: t.slice(Math.max(0, i - 6), i + word.length + 8) };
      }
    }
  }
  return null;
}
