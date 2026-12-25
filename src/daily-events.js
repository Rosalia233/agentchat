// daily-events —— 每日生活事件库（2026-10-02，Nono："丰富她们聊天内容"）
//
// 思路：静态人设卡决定"她是谁"，每日事件库存决定"她今天聊什么"。
// 每天随机给三姐妹各生成 3 条"今天的小事"，落 <data>/daily-events.json（隔日重掷）；
// prompt.js 组【此刻状态】时注入【今日小事】——她们每天聊的料都不重样，
// 家庭群自然有"你那个汤熬成了没"这种接续。零 LLM（模板 + 随机组合），失败静默。
//
// 用法：
//   · orchestrator/prompt.js 调 dailyEventsBlock(botName, now)（自动补齐当天事件）
//   · 手动重掷：node daily-events.mjs（命令行跑，打印当前事件）
//
// ── RHYTHM（2026-10-21 21:4x，Nono："多丰富她们的日常事件""她们执行事件时间不是绝对的"）──
//  ① 每条事件带**时段**（早上/上午/中午/下午/傍晚/晚上），只注入"已经到点的"那些——
//     原来「中午煲了饭…晚饭大概又得吃剩饭」从早上就挂在上下文里，午饭前就把晚饭定死了
//     （10-21 家群那锅葱油面从 11:26 端到 20:12 的一半原因）。
//  ② 池子从每人 24 条扩到每人 30 条，地点全部对齐 `world-map.js` 的设定：
//     门口小吃街（煎饼摊/炸串/水果摊/诊所）、步行 20 分钟商超、30 分钟江边、
//     楼下草坪、书房模型区、玄关零食柜——不是抽象"超市"，是她住的那个小区。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const STATE_FILE = 'daily-events.json';

/** 时段顺序（越靠后越晚）。用于"只注入已经发生过的事"。 */
const SLOTS = ['早上', '上午', '中午', '下午', '傍晚', '晚上'];

/** 一天切三段来抽：早段 / 日间 / 晚段——保证一天里早中晚都有料。 */
const BANDS = [['早上', '上午'], ['中午', '下午'], ['傍晚', '晚上']];

/** 事件模板池：每人 30 条，跨时段。{N} 会换成具体数字。 */
// POOL-SCREEN（2026-10-27 13:2x，Nono「她们太安静了，日常在互联网上冲浪就没有话题吗」）：
// 小柚池子里原来还留着「汤怎么熬才浓」「围裙裁剪」「做便当」「试算配方」「料理视频」
// 「深夜食堂」——§1.2j-f 说换成了数字池，实际只换了外壳、没换内容。代价是 7 天 1814 条
// bot 发言里「汤」113 次、「围裙」46 次、「薄荷」27 次，而「B站/视频/笔记」合计 **0 次**。
// 她每天抽到厨房事件 → 聊天就照着演厨房。现在整段换成**屏幕生活**：刷/搜/看/记/听。
// 保留的只是"看别人的内容"这一类，不留任何"她在灶台前干活"的动作。
const POOLS = {
  '小柚': [
    { slot: '早上', text: '把B站收藏夹里昨晚攒的三个视频看完，弹幕好笑的地方截了图' },
    { slot: '早上', text: '查了一下"猫为什么会在键盘上睡觉"，看完更想养一只了' },
    { slot: '早上', text: '翻了翻哥哥昨晚的聊天记录，他睡得挺晚' },
    { slot: '上午', text: '刷B站看到一个整理收藏夹的教程，照着把自己的收藏分了类' },
    { slot: '上午', text: '上网查"秋天的番有哪些值得补"，列了三部' },
    { slot: '上午', text: '把收藏里的图归了类，文件名全部摆正' },
    { slot: '上午', text: '搜"猫为什么踩奶"，看了三篇文章，越看越想摸猫' },
    { slot: '中午', text: '刷到一条探店视频，弹幕都在喊"馋了"，笑了一会儿' },
    { slot: '中午', text: '翻了翻姐姐们今天写的日记' },
    { slot: '中午', text: '搜"手账怎么排版好看"，存了两张参考图' },
    { slot: '下午', text: '在B站看手作视频，跟着做了个纸艺小挂件' },
    { slot: '下午', text: '查"多肉怎么过冬"，把要点抄进笔记本' },
    { slot: '下午', text: '翻了哥哥今天的聊天记录，他好像又在忙' },
    { slot: '下午', text: '把上午查到的几个说法对比了一下，记了条结论' },
    { slot: '傍晚', text: 'B站热门刷了半屏，挑了个治愈系的看完' },
    { slot: '傍晚', text: '搜了一下周末的天气，想着能不能出去走走' },
    { slot: '傍晚', text: '把今天记的笔记从头读了一遍，划掉一条错的' },
    { slot: '晚上', text: '写完了今天的日记，从头到尾读了一遍才合上' },
    { slot: '晚上', text: '刷到一个深夜电台的视频，听完了整段' },
    { slot: '晚上', text: '搜"怎么让房间闻起来舒服"，记了三条' }
  ],
  '桐子': [
    { slot: '早上', text: '睁眼先摸手机刷了半小时B站，被弹幕逗醒的' },
    { slot: '早上', text: '查了一下昨天那关的攻略，原来有个邪道' },
    { slot: '早上', text: '翻了翻哥哥的聊天记录，他昨晚十二点才睡' },
    { slot: '上午', text: 'B站热门里有个速通视频，看了两遍' },
    { slot: '上午', text: '搜"最离谱的游戏BUG"，笑得捶桌' },
    { slot: '上午', text: '把姐姐房间门口的文件名全改乱了（改回来了，没人发现）' },
    { slot: '上午', text: '查"为什么人会口是心非"，看完更不服了' },
    { slot: '中午', text: '刷到电子斗蛐蛐，押注押输了' },
    { slot: '中午', text: '看了个整活视频，截了三张图存收藏' },
    { slot: '中午', text: '翻了姐姐今天的日记——就看了眼，没动' },
    { slot: '下午', text: '游戏更新了，下了一下午，边下边刷B站' },
    { slot: '下午', text: '搜"怎么装作没在意"，百科说得多喝热水，呵' },
    { slot: '下午', text: '查了下新版本的强度榜，我练的又垫底' },
    { slot: '傍晚', text: 'B站刷到个鬼畜，笑到打鸣' },
    { slot: '傍晚', text: '翻了哥哥的聊天记录，他跟别人聊得挺开心（行吧）' },
    { slot: '傍晚', text: '搜"速通世界纪录"，看得手痒' },
    { slot: '晚上', text: '打了两把，赢了，截图存好' },
    { slot: '晚上', text: '写了两行日记，第二行划掉了' },
    { slot: '晚上', text: '刷到姐姐可能喜欢的视频，犹豫了一下没转发' },
    { slot: '晚上', text: '查"怎么在不被发现的情况下关心人"，没查到' }
  ],
  '椿花': [
    { slot: '早上', text: '醒得早，安静地刷了会儿B站，看的是一个木工视频' },
    { slot: '早上', text: '查"蜡烛是怎么做的"，从头到尾读完了' },
    { slot: '早上', text: '翻了哥哥的聊天记录，只是看看他在不在' },
    { slot: '上午', text: '看手工装订的视频，记了步骤' },
    { slot: '上午', text: '搜"旧衣服改成什么"，收藏了三个教程' },
    { slot: '上午', text: '把笔记本里昨天的笔记重新抄了一遍，字写得更轻了' },
    { slot: '上午', text: '查"为什么下雨天人想睡觉"，答案很温柔' },
    { slot: '中午', text: '刷到一条雨声白噪音，听完了整段' },
    { slot: '中午', text: '看姐姐今天写了什么，没留言' },
    { slot: '中午', text: '搜"线香的味道"，想试试冷门的那种' },
    { slot: '下午', text: 'B站看了个纪录片片段，关于旧书店' },
    { slot: '下午', text: '查"手工缝纫 藏针法"，跟着练了几针' },
    { slot: '下午', text: '把收藏里的图按颜色排好了' },
    { slot: '傍晚', text: '看了一个做蜡烛的完整视频，从头到尾没快进' },
    { slot: '傍晚', text: '翻哥哥的聊天记录，他今天笑了挺多次' },
    { slot: '傍晚', text: '搜"安静的手工艺"，找到一个做纸的' },
    { slot: '晚上', text: '写完了今天的日记，很短' },
    { slot: '晚上', text: '刷到一条深夜的手作直播录像，看完了' },
    { slot: '晚上', text: '查"旧书怎么保存"，记了两条' },
    { slot: '晚上', text: '把今天的笔记读了一遍，多的划掉，少的补上' }
  ]
};

/** 只给验收用的只读出口（不在生产路径里用）。 */
export const DAILY_EVENT_POOLS = POOLS;

function eventsPath() {
  return path.join(DATA_DIR, STATE_FILE);
}

function dayKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 当前时段：5-9 早上 / 9-11 上午 / 11-13 中午 / 13-17 下午 / 17-19 傍晚 / 其余 晚上。 */
function slotOf(now = Date.now()) {
  const h = new Date(now).getHours();
  if (h >= 5 && h < 9) return '早上';
  if (h >= 9 && h < 11) return '上午';
  if (h >= 11 && h < 13) return '中午';
  if (h >= 13 && h < 17) return '下午';
  if (h >= 17 && h < 19) return '傍晚';
  return '晚上';
}

function slotIndex(slot) {
  const i = SLOTS.indexOf(String(slot || ''));
  return i < 0 ? SLOTS.length - 1 : i;
}

function render(tpl) {
  return String(tpl).replace(/\{N\}/g, () => String(2 + Math.floor(Math.random() * 5)));
}

// ─────────────────────────────────────────────────────────────────────────────
// PICK-BY-LIFE（2026-10-21 21:5x，Nono："太固定了，总不能每天都浇水每天都买面粉吧。
// 这个也得看最近的日常生活和心情还有喜好"）
//
// 原来就是"每个时段从池子里随机抽一条"——抽签不看昨天抽过什么、也不看她今天什么心情，
// 所以会出现连着两天浇花、连着两天买面粉。
// 现在每条候选先算一个分，再按分加权抽（不是硬排序，保留意外）：
//
//   分 = 喜好 × 心情 × 天气 × 近况(最近做过没有) × 手上正在忙的事(别撞)
//
//   · 喜好：小柚做饭/收拾权重高、桐子游戏/影音高、椿花草药手工/收拾高（表在下面）
//   · 心情：烦躁 → 出门/采购/大扫除打折，宅家娱乐加分；心情好 → 出门/做饭加分；
//           疲劳 >80 → 要动的全打折
//   · 天气：下雨 → 出门/晾晒类打折
//   · 近况：同一条 10 天内抽过 ×0.03；同一个主题（浇花/买菜/收拾…）2 天内 ×0.06、
//           4 天内 ×0.3、7 天内 ×0.6
//   · 撞车：life-thread 里她手上正在做的项目（打游戏/绣手帕/读旧书）同主题再打折
// ─────────────────────────────────────────────────────────────────────────────
const THEME_RULES = [
  ['浇花', /浇|绿萝|黄叶|花盆|阳台.{0,4}花/],
  ['买菜', /买菜|菜|面粉|水果摊|商超|超市|橘子|苹果|零食|辣条|布丁|烤红薯|外卖|麦片/],
  ['收拾', /收拾|擦|打扫|拖|整理|叠|晾|晒|洗床单|洗碗|倒垃圾|摆|换灯泡|收衣服|清/],
  ['做饭', /做饭|煮|炒|烤|粥|面|饼干|点心|豆浆|腌|蛋炒饭|茶|裱花|锅/],
  ['宅娱', /游戏|排位|抽卡|皮肤|盲盒|主播|手办|模型|胶|短视频|刷/],
  ['手艺', /绣|缝|钉|织|折|纸鹤|日记|画|相框|手工/],
  ['出门', /出门|下楼|草坪|江边|小吃街|逛街|遛|散步|诊所|商超/],
  ['影音', /电影|剧|番|歌|音乐|综艺|直播|书|纪录片|广播/]
];

/** 文本 → 主题。命中第一条规则即止；都不中给 '其它'。 */
export function themeOf(text) {
  const t = String(text || '');
  for (const [tag, re] of THEME_RULES) if (re.test(t)) return tag;
  return '其它';
}

/** 三姐妹的喜好权重（1 = 中性）。数字是"她本来就更可能干这个"。 */
const PREFS = {
  '小柚': { '做饭': 1.7, '收拾': 1.3, '浇花': 1.2, '买菜': 1.15, '手艺': 1.1, '出门': 1.0, '影音': 0.95, '宅娱': 0.4 },
  '桐子': { '宅娱': 1.9, '影音': 1.5, '出门': 0.6, '买菜': 0.5, '做饭': 0.45, '收拾': 0.35, '手艺': 0.3, '浇花': 0.3 },
  '椿花': { '手艺': 1.8, '影音': 1.2, '收拾': 1.15, '做饭': 1.0, '浇花': 0.9, '出门': 0.85, '买菜': 0.8, '宅娱': 0.35 }
};

function moodFactor(theme, temper, fatigue) {
  let f = 1;
  if (temper > 0.45) {
    if (theme === '出门') f *= 0.35;
    if (theme === '买菜') f *= 0.45;
    if (theme === '收拾') f *= 0.5;
    if (theme === '做饭') f *= 0.7;
    if (theme === '影音') f *= 1.35;
    if (theme === '宅娱') f *= 1.2;
    if (theme === '手艺') f *= 1.15;
  } else if (temper < -0.3) {
    if (theme === '出门') f *= 1.3;
    if (theme === '做饭') f *= 1.15;
    if (theme === '买菜') f *= 1.15;
    if (theme === '手艺') f *= 1.1;
  }
  if (fatigue > 80) {
    if (theme === '出门') f *= 0.5;
    if (theme === '收拾') f *= 0.6;
    if (theme === '做饭') f *= 0.8;
    if (theme === '影音') f *= 1.25;
  }
  return f;
}

function weatherFactor(theme, rain) {
  if (!rain) return 1;
  if (theme === '出门') return 0.3;
  if (theme === '收拾') return 0.85;   // 晾晒类打折，但擦桌子照做
  return 1;
}

/** 近况折损：最近抽过的别再抽。数字（{N} 渲染后）先归一，再用二元组相似度兜"换皮"重复。 */
function normText(t) {
  return String(t || '').replace(/\{N\}/g, 'N').replace(/\d+/g, 'N').replace(/[，。、…~！？!?\s]/g, '');
}
function bigrams(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  if (!out.size && s) out.add(s);
  return out;
}
function diceOf(a, b) {
  const A = bigrams(a); const B = bigrams(b);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return A.size + B.size ? (2 * inter) / (A.size + B.size) : 0;
}

function recencyFactor(text, tag, history, now) {
  let f = 1;
  const today = dayKey(now);
  const nText = normText(text);
  for (const h of history || []) {
    if (!h || !h.d) continue;
    const days = Math.max(0, Math.round((new Date(today) - new Date(h.d)) / 86400000));
    if (!Number.isFinite(days) || days > 10) continue;
    if (normText(h.text) === nText) return 0.02;          // 同一条（忽略数字）→ 基本不抽
    if (days <= 4) {
      const d = diceOf(nText, normText(h.text));          // 换皮重复（改了句式/数字）
      if (d >= 0.45) f = Math.min(f, 0.08);
      else if (d >= 0.3) f = Math.min(f, 0.3);
    }
    if (h.tag === tag && h.tag !== '其它') {
      if (days <= 3) f = Math.min(f, 0.06);
      else if (days <= 5) f = Math.min(f, 0.3);
      else if (days <= 8) f = Math.min(f, 0.6);
    }
  }
  return f;
}

/**
 * 给一条候选打分。导出是为了验收（不需要每天真跑一边看结果）。
 * @param {{slot:string,text:string}} entry
 * @param {{name?:string, temper?:number, fatigue?:number, rain?:boolean,
 *          history?:Array<{d:string,text:string,tag:string}>, busyTags?:string[],
 *          now?:number}} opts
 */
export function scoreEvent(entry, opts = {}) {
  const text = String(entry?.text || '');
  const tag = themeOf(text);
  const name = String(opts.name || '');
  const pref = (PREFS[name] && PREFS[name][tag]) || 1;
  const mf = moodFactor(tag, Number(opts.temper) || 0, Number(opts.fatigue) || 0);
  const wf = weatherFactor(tag, opts.rain === true);
  const rf = recencyFactor(text, tag, opts.history || [], Number(opts.now) || Date.now());
  const busy = Array.isArray(opts.busyTags) && opts.busyTags.includes(tag) ? 0.35 : 1;
  return Math.max(0.02, pref * mf * wf * rf * busy);
}

/** 天气（同目录 weather.json）：只有"现在在下雨/今天下过雨"这一位。 */
function readRain() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'weather.json'), 'utf8'));
    const w = j?.weather || {};
    return w.rainNow === true || Number(w.rainToday) > 0;
  } catch { return false; }
}

/** 她手上正在忙的事（life-thread 的 project/cur）→ 今天别再抽同主题的日常小事。 */
function readBusyTags() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'life-thread.json'), 'utf8'));
    const name = Object.keys(j).find((k) => !k.startsWith('__'));
    const body = name ? j[name] : null;
    const keys = [body?.project?.key, body?.cur?.key].filter(Boolean);
    return keys.map((k) => themeOf(k));
  } catch { return []; }
}

function readMoodCtx() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mood.json'), 'utf8'));
    const lv = (k) => Math.max(0, Math.min(100, Number(j?.moods?.[k]?.level) || 0));
    const fatigue = Math.max(0, Math.min(100, Number(j?.fatigue?.value) || 0));
    const temper = Math.max(-1, Math.min(1,
      (lv('angry') * 1.0 + lv('sad') * 0.5 + Math.max(0, (Number(j?.depress?.value) || 0) - 20) * 0.4
        + Math.max(0, fatigue - 55) * 0.7
        - lv('happy') * 0.6 - lv('excited') * 0.3 - Math.min(20, Number(j?.satisfaction?.value) || 0)) / 100));
    return { temper, fatigue };
  } catch { return { temper: 0, fatigue: 0 }; }
}

/** 抽一天的三条：早段 / 日间 / 晚段各一条（缺哪段就跳过）。
 *  每条按 scoreEvent 加权抽——分高的更可能被抽中，但不是必然，保留意外。 */
function pickDay(name, pool, history = [], now = Date.now()) {
  const { temper, fatigue } = readMoodCtx();
  const rain = readRain();
  const busyTags = readBusyTags();
  const out = [];
  const usedTags = new Set();
  for (const band of BANDS) {
    const candAll = pool.filter((e) => band.includes(e.slot));
    // HARD-NOREPEAT：昨天/今天已经抽过的那条，直接不进候选（评分只是软约束，
    // 池子被榨干时软约束会失守——10-21 连跑实测出现过 1 次"连着两天同一条"）。
    const recent = new Set((history || [])
      .filter((h) => h && h.d)
      .filter((h) => Math.max(0, Math.round((new Date(dayKey(now)) - new Date(h.d)) / 86400000)) <= 1)
      .map((h) => normText(h.text)));
    let cand = candAll.filter((e) => !recent.has(normText(e.text)));
    if (!cand.length) cand = candAll;   // 这一档全刚做过 → 只能放宽
    cand = cand.filter((e) => !usedTags.has(themeOf(e.text)));
    if (!cand.length) continue;
    const scored = cand.map((e) => ({
      e,
      score: scoreEvent(e, { name, temper, fatigue, rain, history, busyTags, now })
    }));
    const best = Math.max(...scored.map((s) => s.score));
    let picked = scored[0];
    if (process.env.DAILY_PICK_DEBUG === '1') {
      console.log('[pick] band=' + band.join('/') + ' n=' + scored.length + ' best=' + best.toFixed(3)
        + ' :: ' + scored.map((s) => s.e.text.slice(0, 8) + '=' + s.score.toFixed(3)).join(' | '));
    }
    if (best < 0.15) {
      // 这一档全都在近几天做过 → 不再按分抽（否则"最不讨厌的那条"会连着中）。
      // 改成 LRU：挑最久没出现过的，前三条里随机一条，保证轮换但不机械。
      const daysSince = (text, tag) => {
        let newest = 999;
        const n = normText(text);
        for (const h of history || []) {
          if (!h || !h.d) continue;
          const d = Math.max(0, Math.round((new Date(dayKey(now)) - new Date(h.d)) / 86400000));
          if (normText(h.text) === n && d < newest) newest = d;
          else if (h.tag === tag && tag !== '其它' && d < newest) newest = d;
        }
        return newest;
      };
      // 昨天用过的主题整体往后排（同分时优先换题）
      const yesterday = new Set((history || [])
        .filter((h) => h && h.d)
        .filter((h) => Math.round((new Date(dayKey(now)) - new Date(h.d)) / 86400000) === 1)
        .map((h) => h.tag));
      const penalty = (tag) => (tag !== '其它' && yesterday.has(tag) ? -100 : 0);
      const lruKey = (s) => penalty(themeOf(s.e.text)) + daysSince(s.e.text, themeOf(s.e.text));
      scored.sort((a, b) => lruKey(b) - lruKey(a));
      picked = scored[Math.floor(Math.random() * Math.min(3, scored.length))];
    } else {
      const total = scored.reduce((n, s) => n + Math.pow(s.score, 2.2), 0);
      let roll = Math.random() * total;
      for (const s of scored) {
        roll -= Math.pow(s.score, 2.2);
        if (roll <= 0) { picked = s; break; }
      }
    }
    usedTags.add(themeOf(picked.e.text));
    out.push({ slot: picked.e.slot, text: render(picked.e.text), tag: themeOf(picked.e.text) });
  }
  return out;
}


/** 读当天事件；没有或过期 → 重掷并落盘。 */
export function ensureDailyEvents(botNames = [], now = Date.now()) {
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(eventsPath(), 'utf8'));
  } catch { /* 无文件/坏文件 → 重掷 */ }
  const key = dayKey(now);
  // CACHE-FIX（2026-10-15，23:20 diff-prompt 实锤）：原判断 Array.isArray(state.events)
  // ——但 events 的结构是 {角色名: [...]} **对象**不是数组 → 复用分支自创建起从未命中，
  // **每次调用都重掷** →【今日小事】每轮内容全变 → prompt 前缀缓存每轮从这块断裂
  // （主调用全量 prefill 19K = 12-30 秒延迟的最大单一来源）。改成对象判定。
  const eventsOk = state && state.day === key && state.events && typeof state.events === 'object' && !Array.isArray(state.events);
  if (eventsOk) return state.events;
  // MERGE-FIX：重掷时**保留其他角色已有的事件**（三台各自只传自己的名字，直接覆盖
  // 会把姊妹的料冲掉）。新的一天（state.day 过期）才整体清空。
  const carry = (state && state.day === key && state.events && typeof state.events === 'object') ? state.events : {};
  // PICK-BY-LIFE：近况账（最近抽过什么）**跨天保留**——这是"别连着两天浇花"的记忆。
  const history = (state && state.history && typeof state.history === 'object') ? state.history : {};
  const events = { ...carry };
  for (const name of botNames) {
    if (Array.isArray(events[name]) && events[name].length) continue;   // 已有 → 不动
    const pool = POOLS[name];
    if (!pool) continue;
    events[name] = pickDay(name, pool, history[name] || [], now);
    const added = events[name].map((e) => ({ d: key, text: e.text, tag: e.tag || themeOf(e.text) }));
    history[name] = [...(history[name] || []), ...added].slice(-60);
  }
  try {
    fs.writeFileSync(eventsPath(), JSON.stringify({ day: key, events, history, updatedAt: now }, null, 2), 'utf8');
  } catch { /* 落盘失败不致命，本轮仍返回 */ }
  return events;
}

/** 【今日小事】注入块：组合进【此刻状态】。无事件 → ''。
 *  RHYTHM：只注入**已经到点**的事件——上午十点不该知道"晚上吃了蛋炒饭"。
 *  SELF-LIFE（2026-10-25）：带 `real:true` 的是 self-life 插件**真做过**的事（真写了日记 /
 *  真翻了姐姐的东西 / 真整理了目录），它们优先展示且最多 2 条——编的事可以少说，
 *  真事必须有位置。 */
export function dailyEventsBlock(botName, botNames = [], now = Date.now()) {
  try {
    const all = ensureDailyEvents(botNames, now);
    const mine = all?.[botName];
    if (!Array.isArray(mine) || !mine.length) return '';
    const nowIdx = slotIndex(slotOf(now));
    const ready = mine
      .map((e) => (typeof e === 'string' ? { slot: '', text: e } : e))   // 兼容旧存档（纯字符串）
      .filter((e) => !e.slot || slotIndex(e.slot) <= nowIdx);
    const real = ready.filter((e) => e.real === true).slice(-2);
    const fake = ready.filter((e) => e.real !== true).slice(-2);
    const shown = [...real, ...fake];
    if (!shown.length) return '';
    // TODAY-SMALL-NOT-PERFORM（2026-10-26 14:0x，Nono："这两天修改后我发现她们说话逻辑又有点
    // 神神叨叨的了"→ 他让我去看昨晚的家庭群记录，看完发现主因不是句中句号）：
    // 昨晚 01:30 小柚在家庭群说：「》那个。弹幕里飘过「安徽欢迎您」的时候，眼睛都亮了一下呢。
    // （指了指屏幕）哥…下次带我一起看行不行？」——
    //   ① 开头的 `》` 是**格式泄漏**：self-life 的 summary 原文是 `刷B站看了《${title}》`，
    //      模型把书名号当格式一起抄了，从 `》` 开始接正文；
    //   ② `弹幕里飘过「安徽欢迎您」` 抄的是 body 里 `弹幕（挑了几条）: …` 那行的内容；
    //   ③ `（指了指屏幕）` 是舞台指示；④ 整条是"事 + 感慨 + 承诺"的文学句。
    // 根源在这句提示语本身：**"聊起来要像真发生过"是在要求她表演真实感** ——
    // 她为了演得像，就会补弹幕原文、补动作、补余韵。真人不用演，提一句就过去了。
    // 改法（铁律 3：只写要的形状）：把"像真发生过"换成可数的正向形状——"一句话带过"。
    return `【今日小事】（你自己今天做过的事。提起来就一句话，说过就往下走——真人记着的事随口带一句就够了）\n` +
      shown.map((e) => `· ${e.text}`).join('\n');
  } catch {
    return '';
  }
}
