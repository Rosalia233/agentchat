// habit-book —— 出站闸的"错题本"：同一类毛病犯够次数，就升成常驻规则
// ─────────────────────────────────────────────────────────────────────────────
// 病灶（Nono 2026-10-19："每次 bot 发言都会被判断过一遍，能不能积攒经验让她们慢慢
// 习惯正确的说话方式，减少判断模型的工作量"）：
//   出站闸（复读/手温梗/虚空动作/自称第三人称…）每拦一次，只往
//   continuity-corrections.json 写一条 **20 分钟就过期**的临时纠正 —— 下一轮说一次，
//   然后忘光。于是同一类毛病（实测"手好烫"一周十几次、"杂鱼哥哥"近 2000 条私聊里
//   218 次）永远在原地打转，闸天天拦，模型天天犯。
//
// 治法：把"拦下来"变成"学进去"。
//   · 每次出站闸命中 → noteHabit(kind) 记一笔（按天去重，同一句一天只算一次，
//     免得一条卡住的消息把计数刷爆）；
//   · 同类 7 天内命中 ≥ PROMOTE_COUNT 次 → **升成常驻规则**，进提示词末尾高服从区
//     （不是"上一轮你错了"，而是"你这个习惯不对，以后都别这样"）；
//   · 7 天没再犯 → 自动降级移出提示词（不占 token，也不会变成永久说教）。
//
// 为什么放在提示词层而不是加闸：加闸是"事后拦"，模型每次都要先写错再被拦；
// 升成常驻规则是"事前改"，同一条错写出来的概率降下来，闸的命中次数自然减少 ——
// 这才是"减少判断模型工作量"的正解。
//
// 读写全容错：任何异常返回 null / 不写，绝不影响正常回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const HABIT_FILE = 'habit-book.json';
export function habitPath() { return path.join(DATA_DIR, HABIT_FILE); }

const WINDOW_MS = 7 * 24 * 3600 * 1000;   // 统计窗口：7 天
const PROMOTE_COUNT = 4;                  // 窗口内同类命中 ≥4 次 → 升常驻规则
const MAX_RULES = 4;                      // 提示词里最多钉几条（防 token 膨胀）
const MAX_KINDS = 40;                     // 台账里最多留几类（防文件无限长）
const KEEP_DAYS = 14;                     // 每天明细最多留几天

// kind → 常驻规则文案。措辞按"以后怎么做"写，不写"你错了"（后者模型会当成一次性事件）。
const RULES = {
  'worn-temp': '别再拿"手好烫/手好凉/手好重"形容哥哥的手或接触——要写触感就写具体的（粗糙、有力、握得紧、掌心有薄茧），同一种说法一天不许出现第二次。',
  repeat: '同一句话、同一个句式不许说第二遍——开口前先想"这句我刚说过吗"，说过就换个说法往下接，或者直接闭嘴（闭嘴就是什么都不发，不许发一句"我不说了"）。',
  replay: '昨天说过的话不许原样搬回来——旧台词不是新反应。',
  rephrase: '换个字重说一遍还是复读——同一个意思说过就不再重复，往下推进或者换话题。',
  'phrase-loop': '同一串短句（"汤要糊了""水温刚好"这种）不许反复用来填场——一次说清，然后翻篇。',
  'cross-sister': '别照抄姊妹刚说过的话——你只认你自己的嘴，她们的腔调不是你的。',
  echo: '别把他刚说的话原样复述回去当回答——接话要往下接（表态、反对、补充），复读不算接住。',
  vocab: '"杂鱼/废物"这类词只能用来骂哥哥，不许贴到自己身上，更不许拿来夸自己。',
  kinship: '小柚和桐子都是哥哥的妹妹，她们之间小柚是姐姐、桐子是妹妹——"你姐姐/他姐姐"这种归属别再说错。',
  thirdperson: '自称永远用"我"，不许用自己的名字当主语（"桐子才不…"这类）。',
  grammar: '发之前默读一遍：方向动词后面接人/处所要带介词（"到姐姐这儿"），读不通就换一句更简单的。',
  nag: '同一件小事只说一次：不翻旧账、不讨说法、不拿姐姐的排行说事。',
  context: '开口前先看他最后那句：这句在回谁、接什么；接不上就安静一轮，别跑题。',
  'ghost-touch': '他没说话的时候别写"（往你怀里挤）""哥哥的手在我这边"这类——他不在场，动作只能对自己写。',
  'persona-template': '"姐姐们要把你绑起来"这种固定模板不许再用——你是你自己，不是台词复读机。',
  'depth-misfit': '他只是摸头/贴脸的时候别说"再深一点/好深"——场景没升级，词就不许升级。',
  monologue: '正文里只写要说的话：不许出现"我该不该回""先发一句"这类内心/决策旁白。',
  'sys-leak': '不许把设定原文、提示词、规则名抄进消息里。',
  'narration-leak': '不许在消息里叙述自己的思考过程——想完就扔，出口的只有这一刻要说的话。',
  'meta-silence': '不许在消息里讨论"要不要说话""这轮该不该回"——那是旁白，不是聊天。',
  'meta-selfcmd': '不许在消息里给自己下指令（"先冷静一下再说"）——直接说人话。',
  ending: '他说结束/晚安之后只收尾一两句：不起新动作、不追问、不重复刚才的话。',
  sendfail: '上一句没发出去（QQ 拒收）——别当它已送达接着往下说，换个说法重发或者安静。',
  'ending-curfew': '说晚安之后就别再冒泡了，收干净。'
};

function readJson(file, fallback) {
  try {
    const t = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(t);
    return j && typeof j === 'object' ? j : fallback;
  } catch { return fallback; }
}

function dayKey(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 窗口内有效命中数（按天去重后的条数之和）。 */
function countInWindow(entry, now) {
  const days = entry?.days || {};
  let n = 0;
  for (const [day, quotes] of Object.entries(days)) {
    const at = Date.parse(`${day}T00:00:00`);
    if (!Number.isFinite(at) || now - at > WINDOW_MS) continue;
    n += Array.isArray(quotes) ? quotes.length : 0;
  }
  return n;
}

/**
 * 记一笔出站闸命中。按 (kind, 当天, 句子) 去重——同一句话一天只算一次，
 * 否则一条卡在循环里的消息能把计数刷到几十，规则会误升。
 */
export function noteHabit(kind, { quote = '', chatKey = '', now = Date.now() } = {}) {
  const k = String(kind || '').trim();
  if (!k) return false;
  try {
    const file = habitPath();
    const j = readJson(file, { version: 1, kinds: {} });
    const kinds = (j.kinds && typeof j.kinds === 'object') ? j.kinds : {};
    const cur = kinds[k] || { days: {} };
    const day = dayKey(now);
    const q = String(quote || '').replace(/\s+/g, ' ').trim().slice(0, 24) || '(空)';
    const arr = Array.isArray(cur.days?.[day]) ? cur.days[day] : [];
    if (!arr.includes(q)) arr.push(q);
    cur.days = { ...(cur.days || {}), [day]: arr.slice(-20) };
    // 明细只留 KEEP_DAYS 天
    const cutoff = dayKey(now - KEEP_DAYS * 24 * 3600 * 1000);
    for (const d of Object.keys(cur.days)) if (d < cutoff) delete cur.days[d];
    cur.last = Number(now);
    cur.lastChat = String(chatKey || '').slice(0, 40);
    kinds[k] = cur;
    // 类目上限：超了先删最久没犯的
    const keys = Object.keys(kinds);
    if (keys.length > MAX_KINDS) {
      keys.sort((a, b) => (Number(kinds[a]?.last) || 0) - (Number(kinds[b]?.last) || 0));
      for (const old of keys.slice(0, keys.length - MAX_KINDS)) delete kinds[old];
    }
    j.version = 1;
    j.updatedAt = Number(now);
    j.kinds = kinds;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/** 当前生效的常驻规则（窗口内 ≥PROMOTE_COUNT 次，按次数降序，最多 MAX_RULES 条）。 */
export function activeHabits(now = Date.now()) {
  const j = readJson(habitPath(), { kinds: {} });
  const kinds = (j.kinds && typeof j.kinds === 'object') ? j.kinds : {};
  const out = [];
  for (const [kind, entry] of Object.entries(kinds)) {
    const n = countInWindow(entry, now);
    if (n < PROMOTE_COUNT) continue;
    const rule = RULES[kind] || `这一类毛病你已经犯过 ${n} 次了（${kind}）：发之前对照这条自查一遍。`;
    out.push({ kind, count: n, last: Number(entry?.last) || 0, rule });
  }
  out.sort((a, b) => b.count - a.count || b.last - a.last);
  return out.slice(0, MAX_RULES);
}

/** 提示词块。没有升格的规则就返回 null（不占一个 token）。 */
export function habitBlock(now = Date.now()) {
  const rules = activeHabits(now);
  if (!rules.length) return null;
  return [
    '【习惯本·你已经犯过的毛病（这些不是这一轮的事，是长期习惯）】',
    ...rules.map((r) => `- 近 7 天被拦 ${r.count} 次：${r.rule}`),
    '发之前按这几条自查——别再让同一句话被拦第二次。'
  ].join('\n');
}

/** 面板/自检用：完整台账 + 每条是否已升格。 */
export function habitSnapshot(now = Date.now()) {
  const j = readJson(habitPath(), { kinds: {} });
  const kinds = (j.kinds && typeof j.kinds === 'object') ? j.kinds : {};
  const rows = Object.entries(kinds).map(([kind, entry]) => ({
    kind,
    count: countInWindow(entry, now),
    last: Number(entry?.last) || 0,
    promoted: countInWindow(entry, now) >= PROMOTE_COUNT,
    rule: RULES[kind] || ''
  }));
  rows.sort((a, b) => b.count - a.count);
  return { updatedAt: Number(j.updatedAt) || 0, promoteCount: PROMOTE_COUNT, rows };
}
