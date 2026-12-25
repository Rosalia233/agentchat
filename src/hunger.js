// hunger —— 饥饿值/食物营养/肥胖/锻炼/热值冷值（生活系统大版，2026-09-23，想法3 行18-26/35-37）
// ═════════════════════════════════════════════════════════════════════════════
// 本模块是生活系统的最大一块，四条线一个文件（同一个账本 hunger.json）：
//
// ① 饥饿值（行18）：饱食感 0-100，时间衰减（按三餐节奏：白天快夜里慢）；
//    低于饿线 → 想吃东西；她的作息表（schedule）里"吃好吃的/煮面"自然对上。
// ② 食物营养表（行19-24）：食物 → 甜/咸/油/肉/辣 属性 → 开心/满足/肥胖 增量。
//    她说了吃了什么（sender 出口观察）→ foodFromText 结算。口味加成（行18）：
//    命中人设偏好食物类型 → 开心满足额外 ×1.5。
// ③ 肥胖值（行25）：四档（0-24 无感：身上软了肚子有肉 / 25-49 一档：均匀长肉变懒嘴馋加速 /
//    50-74 二档：情绪失调易怒易内耗 / 75+ 三档：身材走样完全抑郁洗澡都磨蹭）。
//    锻炼（行26）：一至二档之间触发自律锻炼（作息表候选权重注入），锻炼日：
//    嘴馋加速+饮食清淡单调+心情变差；哥哥鼓励 → 鼓舞（负面减半）。肥胖只进不出？
//    不——锻炼日 结算 -3~5，慢但可逆。
//    FAT-TUNE（2026-09-23 一线调参，Nono："两三天才会稍微涨一小节"）：
//    旧版每口甜食 +6、烤肉 +12+8，一天吃四五次 → 一天 30+，当天档位跳两级。
//    改三刀：① 单口 fat 全线砍半；② 每日累计封顶 fatDailyCap（默认 4——
//    正常一天两三次进食≈2-3，两三天才涨"一小节"）；③ 想吃没吃不结算
//    （"好想吃蛋糕"是馋不是吃——与 thirst 的进行时门同款）。
// ④ 热值/冷值（行35-37）：体感 >30° 积热、<20° 积冷（温度越极端越快）；
//    热值高：开心增益 ×0.5（冷饮冷食例外 ×1.5）、不想出门、抗拒大面积接触、
//    宅空调房（室内积热 ×0.25、空调迅速退热）；冷值高：开心满足下降加速、
//    想贴着取暖、主动开暖气（慢慢退冷）。
//
// 落法铁律不变：数值只影响提示词（注入块），绝不拦消息；全部失败静默。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { socialDayKey } from './util.js';

export const HUNGER_DEFAULTS = {
  enabled: true,
  stateFile: 'hunger.json',
  // ── ① 饥饿 ──
  satietyStart: 70,            // 初始饱腹感
  // HUNGER-MATH（2026-09-30 晚，Nono："她们饱腹感是不是有问题，怎么老想着吃"）：
  // 病根是**衰减方程不可能被进食追平**：白天 7/h × 15h = 105 点/天，三餐全结算
  // 也只有 +48 → 三台 satiety 从 70 起步必见底，饿线（≤35）常驻 → 注入块
  // "肚子有点空了"天天挂着 → 她们满脑子都是吃（今天家群 119 条里 43 条在聊吃的）。
  // 改成生理上合理的节奏：
  //   · 白天 7/h → 2.8/h（15h 掉 42，三餐 +48 能追平还有余）；
  //   · 夜里 2.5/h → 1.0/h（睡觉消耗本来就慢）；
  //   · 饿线以下不再一路躺到 0——低于 hungryAt 时按 0.6/h 缓慢回升
  //     （饿过头动用储备，且"常驻 0"让注入块彻底失去信息量）。
  decayPerHourDay: 2.8,        // 白天（7-22 点）每小时掉
  decayPerHourNight: 1.0,      // 夜里（22-7 点）掉得慢（睡觉）
  // HUNGER-FIX（2026-09-30，Nono："椿花在家庭群怎么一直在喊饿"）：30→35。
  //   实证：三台 satiety 全砍到 0（衰减 7/h 见底，进食几乎没结算成功过），
  //   ≤30 就常驻注入"肚子有点空了"——她吃完一只鸭腿嘴上还喊饿。35 档稍宽，
  //   配合下面的词表扩充，让"吃了"真正回得来。
  hungryAt: 35,                // 低于 → 想吃（注入）
  mealWords: '吃 吃了 吃点 早餐 午饭 晚饭 煮面 泡面 零食 蛋糕 奶茶 好吃的',
  // ── ② 食物属性表（行19-22 的区间中值；行23 的"多属性取合理组合"= 命中多属性相加后封顶）──
  // FAT-TUNE：fat 全线砍半（原 sweet 6 / oily 12 / meat 8——一天四五口就 30+）。
  // done = 进行时门词表（只认动作完成："好想吃蛋糕"不结算——想 ≠ 吃；
  // 裸食物名不进 done，防止"今晚吃火锅还是烤肉"这种纠结句被算成吃了）。
  // HUNGER-FIX（2026-09-30）：补家常词（面/饭/粥/菜/鸭腿/鸡腿…）+ 完成词
  //   （吃完/下好/热了/端/盛/啃完/来了/进肚）——实证"鸭腿吃完了""糖糕热了"
  //   这类宣言一笔都没结算上（鸭腿/糖糕不在词表），satiety 掉 0 回不来。
  foods: {
    staple: { words: '面 面条 米饭 饭 粥 稀饭 馒头 包子 饺子 糖糕 年糕 鸭腿 鸡腿 排骨饭 盖饭 便当 汤', happy: 10, sat: 16, fat: 2.5, satisfy: 14, done: '吃了 吃完 下好 热了 热的 端 盛 啃 咬 来了 进肚 下肚 吃光 吃上 干了 煮好 买 送到' },
    sweet: { words: '甜 甜食 蛋糕 布丁 糖 奶茶 冰淇淋 巧克力 甜点', happy: 20, sat: 8, fat: 3, satisfy: 20, done: '吃了 吃完 买了 喝了 喝完 尝了 开了 拆了 热了 热的 端 盛 啃 咬 来了 进肚 下肚 吃光 吃上 送到' },
    salty: { words: '咸 咸味 咸的 饼干 薯片 咸菜 咸口', happy: 8, sat: 10, fat: 1.5, satisfy: 10, done: '吃了 吃完 买了 嚼了 拆了 来了 进肚 下肚 吃光 吃上 送到' },
    oily: { words: '油 油腻 炸 油炸 烧烤 红烧 肥肉 油的', happy: 12, sat: 12, fat: 6, satisfy: 12, done: '吃了 吃完 啃了 啃完 咬了 买了 来了 进肚 下肚 吃光 吃上 送到' },
    meat: { words: '肉 肉类 排骨 鸡肉 牛肉 猪肉 烤肉 汉堡 排 鸭腿 鸡腿', happy: 15, sat: 18, fat: 4, satisfy: 22, done: '吃了 吃完 啃了 啃完 咬了 买了 来了 进肚 下肚 吃光 吃上 送到' },
    spicy: { words: '辣 麻辣 火锅 变态辣 麻 咖喱 麻婆', happy: 14, sat: 10, fat: 2.5, satisfy: 16, done: '吃了 吃完 尝了 买了 来了 进肚 下肚 吃光 吃上 送到' },
    light: { words: '沙拉 蔬菜 清淡 水煮 青菜 粥 小菜', happy: 4, sat: 10, fat: -2, satisfy: 8, done: '吃了 吃完 喝了 喝完 盛了 端 来了 进肚 下肚 吃光 吃上 送到' }
  },
  // 口味加成（行18）：人设偏好类型命中 → 开心/满足 ×此倍（机位 config 覆盖 likes）
  likesFactor: 1.5,
  likes: '',                   // 机位各自填（如小柚 'sweet light'；桐子 'spicy meat'）
  maxGainPerMeal: 30,          // 单次进食总增量封顶（防一段描写一轮吃成大胖子）
  // FAT-TUNE：每日肥胖累计封顶——到顶后今天再吃也只结算饱腹/心情，不再长肉。
  fatDailyCap: 5,
  // MEAL-IDEMPOTENT（2026-10-04 午后"全修了"①）：同餐幂等窗（分钟）——窗口内不再结算
  // 第二顿。实锤：椿花等待刷屏 13:40~13:47 把同一顿午饭结算了 8 次（fatToday 顶满 5，
  // fat 虚增 5 点）。同一顿饭的后续提法（"碗也洗了""还撑着"）不是新的一餐。
  mealIdempotentMin: 90,
  // ── ③ 肥胖 ──
  fatStart: 0,
  fatDecayPerDay: 1.2,         // 基础代谢：每天自然掉一点（慢）
  exerciseFatCut: 4,           // 锻炼日多扣
  exerciseTriggerLow: 25,      // 肥胖值进入 [low, high] → 自律锻炼模式
  exerciseTriggerHigh: 50,
  // ── ④ 热值/冷值 ──
  heatTempAt: 30,              // 体感 > 此温度积热
  coldTempAt: 20,              // 体感 < 此温度积冷
  heatGainPerHour: 6,          // 基准积热速度（温度越高越快：每 +2° ×1.2）
  indoorsHeatMul: 0.25,        // 在家积热 ×（INDOORS 2026-09-23：屋里晒不着）
  coldGainPerHour: 6,          // 基准积冷速度（每 -2° ×1.2）
  indoorsHeatMul: 0.25,        // 在家积热 ×（ac开着时迅速退热：-15/h）
  acCoolPerHour: 15,
  heaterWarmPerHour: 12,       // 冷值高主动开暖气 → 退冷
  heatHighAt: 60,              // 热值到这 → 注入"热得无精打采抗拒接触宅空调房"
  coldHighAt: 60
};

function readHunger(now = Date.now()) {
  // HUNGER-RECOVER（2026-09-30，Nono："她们饱腹感是不是有问题，怎么老想着吃"）：
  // 字段缺失/NaN 不再回落到"初始 70"——那会把**没读到**当成**刚吃饱**：
  // 文件里 satiety 有效值被一个 NaN 字段连坐清掉 → 下一次 tick 又从 70 起步，
  // 看起来像"跳回 70 然后瞬间归零"的震荡。缺什么补什么，有效值一律保留。
  const EMPTY = { satiety: null, fat: null, heat: null, cold: null, exerciseDay: null, fatToday: 0, fatDayKey: '', lastMealAt: 0, at: null };
  let j = { ...EMPTY };
  try {
    const f = path.join(DATA_DIR, HUNGER_DEFAULTS.stateFile);
    j = { ...EMPTY, ...JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) };
  } catch { /* 文件不存在/损坏：全字段走 null 兜底 */ }
  const num = (v, dflt) => (Number.isFinite(Number(v)) ? clamp(Number(v), 0, 100) : dflt);
  return {
    satiety: num(j.satiety, Number(HUNGER_DEFAULTS.satietyStart) || 70),   // 只有文件本身缺失才用初始值
    fat: num(j.fat, 0),
    heat: num(j.heat, 0),
    cold: num(j.cold, 0),
    exerciseDay: String(j.exerciseDay || '') || null,
    fatToday: Number(j.fatToday) || 0,
    fatDayKey: String(j.fatDayKey || '') || '',
    lastMealAt: Number(j.lastMealAt) || 0,
    at: Number(j.at) || now
  };
}

function clamp(v, lo, hi) { return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; }

function writeHunger(st, now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, HUNGER_DEFAULTS.stateFile);
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...st, at: now, updatedAt: now }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* ignore */ }
}

function feelsLikeOf() {
  try {
    const f = path.join(DATA_DIR, 'weather.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const v = Number(j?.current?.temp ?? j?.current?.feelsLike ?? j?.temp);
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}

/** 今天是不是她的锻炼日（肥胖值在触发带内 + 作息表能配上"锻炼"）。 */
export function isExerciseDay(cfg = null, now = Date.now()) {
  const c = { ...HUNGER_DEFAULTS, ...((cfg?.selfState?.hunger) || {}) };
  const st = readHunger(now);
  return st.fat >= (Number(c.exerciseTriggerLow) || 25) && st.fat < (Number(c.exerciseTriggerHigh) || 50);
}

/**
 * 她此刻在不在家（读 self-state 的 what + status）。INDOORS（2026-09-23 小活①）：
 * 热值天气驱动时室内 ×0.25（原版设想在家吹空调积热慢）——判定源 = self-state.json
 * 的 status 不是 sleeping（睡着也不出门）且 what 不含出门类词。
 */
function isIndoors() {
  try {
    const f = path.join(DATA_DIR, 'self-state.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const s = j?.self || {};
    if (String(s.status || '') === 'sleeping') return true;   // 睡着=在家
    const what = String(s.what || '');
    // 出门类事项（activityOf 的 outdoor 同族关键词取子集）
    return !/出门|买菜|逛街|散步|遛|上班|下课|取快递|外出|出门转转/.test(what);
  } catch { return true; }   // 读不到状态当在家（保守：热值少积不误伤）
}

/**
 * 时间推进（orchestrator 每触发轮）：饱腹衰减（昼夜分档）+ 肥胖代谢 +
 * 热值/冷值按天气积退。锻炼日标记自动进（isExerciseDay 判定写账本）。
 */
export function stepHunger(cfg = null, now = Date.now()) {
  const c = { ...HUNGER_DEFAULTS, ...((cfg?.selfState?.hunger) || {}) };
  if (c.enabled === false) return null;
  const cur = readHunger(now);
  const hours = Math.max(0, (now - cur.at) / 3600000);
  const h = new Date(now).getHours();
  const isNight = h >= 22 || h < 7;
  let satiety = clamp(cur.satiety - (Number(c.decayPerHourDay) || 7) * hours * (isNight ? 0.35 : 1), 0, 100);
  // HUNGER-MATH（2026-09-30 二修，Nono："老想着吃"实测复盘）：饿线以下回升速率
  // 0.6/h → 8/h。0.6/h 意味着从 0 爬回饿线要 58 小时——一旦掉进去就是"常驻饥饿
  // 注入"，她说什么都会往吃上靠。8/h = 饿过头 4 小时缓过来（生理上合理：饿过头
  // 动用储备血糖回升），注入块恢复信息量。
  const hungryLine = Number(c.hungryAt) || 35;
  if (satiety < hungryLine) {
    satiety = Math.min(hungryLine, satiety + (Number(c.recoverPerHour) || 8) * hours);
  }
  const dayFrac = hours / 24;
  let fat = clamp(cur.fat - (Number(c.fatDecayPerDay) || 1.2) * dayFrac, 0, 100);
  const exDay = isExerciseDay(cfg, now);
  if (exDay) fat = clamp(fat - (Number(c.exerciseFatCut) || 4) * dayFrac, 0, 100);

  // 热值/冷值：天气驱动
  let heat = cur.heat;
  let cold = cur.cold;
  const temp = feelsLikeOf();
  if (temp !== null) {
    if (temp > (Number(c.heatTempAt) || 30)) {
      const over = temp - (Number(c.heatTempAt) || 30);
      const mul = Math.pow(1.2, Math.floor(over / 2));
      // INDOORS（2026-09-23）：在家积热 ×indoorsHeatMul（0.25）——屋里晒不着太阳
      const indoorMul = isIndoors() ? (Number(c.indoorsHeatMul) || 0.25) : 1;
      heat = clamp(heat + (Number(c.heatGainPerHour) || 6) * mul * hours * indoorMul, 0, 100);
      cold = clamp(cold - 3 * hours, 0, 100);
    } else if (temp < (Number(c.coldTempAt) || 20)) {
      const under = (Number(c.coldTempAt) || 20) - temp;
      const mul = Math.pow(1.2, Math.floor(under / 2));
      cold = clamp(cold + (Number(c.coldGainPerHour) || 6) * mul * hours, 0, 100);
      heat = clamp(heat - 3 * hours, 0, 100);
    } else {
      heat = clamp(heat - 2 * hours, 0, 100);
      cold = clamp(cold - 2 * hours, 0, 100);
    }
  }
  // MEAL-IDEMPOTENT：stepHunger 重建对象时必须把 lastMealAt 带上——否则一次 tick
  // 就把同餐幂等窗抹掉（10-04 午后验收实锤：重启后首次 tick 把回滚写的 lastMealAt 冲没）。
  const st = { satiety: round1(satiety), fat: round1(fat), heat: round1(heat), cold: round1(cold), exerciseDay: exDay ? dayKeyOf(now) : null, fatToday: cur.fatDayKey === dayKeyOf(now) ? cur.fatToday : 0, fatDayKey: cur.fatDayKey, lastMealAt: Number(cur.lastMealAt) || 0, at: now };
  writeHunger(st, now);
  return { ...st, hungry: satiety <= (Number(c.hungryAt) || 30), exerciseDay: exDay };
}

// SOCIAL-DAY：每日封顶（fatToday）的跨天线改社会日——凌晨 0-5 点吃东西
// 仍算"昨天的份"，半夜加餐不会顶掉新一天的封顶额度。
function dayKeyOf(now) {
  return socialDayKey(now);
}

function round1(v) { return Math.round(v * 10) / 10; }

/**
 * 吃东西结算（sender 出口观察她的发言）：食物属性 → 开心/满足/肥胖/饱腹。
 * FAT-TUNE：① 只认进行时（"好想吃蛋糕"是馋不是吃，done 词表没命中就过）；
 * ② fat 受每日封顶 fatDailyCap 管——今天肉涨够了就不再涨（饱腹/心情照结）。
 * @returns {{food:string, satiety:number, fat:number, happy:number, satisfy:number}|null}
 */
export function foodFromText(text, cfg = null, now = Date.now()) {
  const c = { ...HUNGER_DEFAULTS, ...((cfg?.selfState?.hunger) || {}) };
  if (c.enabled === false) return null;
  const t = String(text ?? '');
  if (!t.trim()) return null;
  const cur = readHunger(now);
  // 命中的属性（多个可叠加，行23：综合计算）——先过"真吃了"门
  // HUNGER-DONE-GLOBAL（2026-09-30，Nono："老想着吃"实测复盘）：done 词表改为
  // **全局共用 ∪ 该类专属**——"吃这个动作完成了"跟食物类型无关："汤喝完了"因为
  // "喝完了"只写在 sweet/light.done 而"汤"归 staple，整句落空（桐子今天 0 笔结算
  // 的直接原因）。全局表收拢所有类的完成表达，各类自己的 done 仍额外生效。
  const GLOBAL_DONE = ['吃了', '吃完', '吃完了', '吃光', '吃上', '干了', '喝了', '喝完', '喝完了',
    '啃了', '啃完', '咬了', '尝了', '盛了', '端', '下好', '煮好', '热了', '热的', '来了', '进肚',
    '下肚', '买', '送到', '收了', '扒了', '垫了', '填了', '热着了', '熬上', '蒸上', '炖上', '温上', '焖上',
    '咽了', '咽完', '咽完了', '扒完', '搞定'];
  // MEAL-IDEMPOTENT·分句局部匹配（2026-10-04 午后"全修了"①）：食物词和完成词原先在
  // **整条消息**里各自找——「我水喝了，饭也咽完了」= 饭(后半句) × 喝了(前半句) 误配成
  // "吃了饭"。改成同分句内匹配；另外问句/想吃/别人的饭所在子句永远不算
  // （实锤 13:47「你中午那口饭到底吃了没」被结算成她自己又吃了一顿）。
  const NEG_CLAUSE_RE = /(吃了?(没|么|吗|未)|要不要吃|吃不吃|吃啥|吃什么|想吃什么|还没吃|没吃过|请你吃|给你吃|让你吃|帮你吃|等你吃|看你吃|别吃|[你他她它哥姐弟妹爸妈][^，。！？\n]{0,8}(吃了|吃完|喝了|喝完|啃了|尝了))/;
  const clauses = t.split(/[，。；！？、\n!?;,\s～~]+/).filter((x) => x && x.trim());
  const hits = [];
  for (const [key, f] of Object.entries(c.foods || {})) {
    const words = String(f.words || '').split(/[\s,，、]+/).filter(Boolean);
    const doneWords = [...GLOBAL_DONE, ...String(f.done || '').split(/[\s,，、]+/).filter(Boolean)];
    for (const cl of clauses) {
      if (NEG_CLAUSE_RE.test(cl)) continue;                       // 问句/馋/别人的饭：这个子句不算数
      if (!words.some((w) => w && cl.includes(w))) continue;      // 这个子句没有食物词 → 跳过
      if (doneWords.some((w) => w && cl.includes(w))) {           // 同一个子句里"吃"这个动作完成了
        hits.push([key, f]);
        break;                                                    // 同类食物只记一次
      }
    }
  }
  if (!hits.length) return null;
  // 同餐幂等窗：一餐结算过，mealIdempotentMin 分钟内再提"吃"都算同一顿的余韵
  const idemMin = Number(c.mealIdempotentMin);
  const __lastMealAt = Number(cur.lastMealAt) || 0;
  if (Number.isFinite(idemMin) && idemMin > 0 && __lastMealAt > 0 && now - __lastMealAt < idemMin * 60000) {
    console.log(`[hunger] 同餐幂等窗（${Math.round((now - __lastMealAt) / 60000)} 分钟前刚结算过一餐）→ 跳过「${t.slice(0, 24)}」`);
    return null;
  }
  // 口味加成（行18）：命中人设偏好 → happy/satisfy ×1.5
  const likes = String(c.likes || '').split(/[\s,，、]+/).filter(Boolean);
  const liked = hits.some(([key]) => likes.includes(key));
  const lf = liked ? (Number(c.likesFactor) || 1.5) : 1;
  let satGain = 0, fatGain = 0, happy = 0, satisfy = 0;
  for (const [, f] of hits) {
    satGain += Number(f.sat) || 0;
    fatGain += Number(f.fat) || 0;
    happy += Number(f.happy) || 0;
    satisfy += Number(f.satisfy) || 0;
  }
  // 封顶（行24：零食增量适量）——按 maxGainPerMeal 比例缩
  // HUNGER-FIX（2026-09-30）：satiety **不参与缩放**——maxGainPerMeal 防的是
  // "一段描写吃成胖子"（fat/happy 才该被压），而"吃饱"是确定的生理事实：
  // 一只鸭腿就是一只鸭腿，短句"鸭腿吃完了"被缩成 satiety+16 她照样喊饿
  //（verify HF③ 实锤）。饱腹按词表全量结，肥胖/开心照旧封顶。
  const raw = Math.max(Math.abs(fatGain) + happy, 1);
  const scale = Math.min(1, (Number(c.maxGainPerMeal) || 30) / raw);
  fatGain = Math.round(fatGain * scale * 10) / 10;
  happy = Math.round(happy * scale * lf);
  satisfy = Math.round(satisfy * scale * lf);
  // FAT-TUNE：每日肥胖封顶（跨日窗口在 stepHunger 侧清零，这里兜底切日）
  const todayKey = dayKeyOf(now);
  let fatToday = cur.fatDayKey === todayKey ? cur.fatToday : 0;
  const fatCap = Number(c.fatDailyCap);
  if (Number.isFinite(fatCap) && fatGain > 0) {
    const room = Math.max(0, fatCap - fatToday);
    fatGain = Math.round(Math.min(fatGain, room) * 10) / 10;
    fatToday = Math.round((fatToday + fatGain) * 10) / 10;
  }
  const st = { ...cur, satiety: clamp(cur.satiety + satGain, 0, 100), fat: clamp(cur.fat + fatGain, 0, 100), fatToday, fatDayKey: todayKey, lastMealAt: now, at: now };
  writeHunger(st, now);
  return { food: hits.map(([k]) => k).join('+'), satiety: st.satiety, fat: st.fat, happy, satisfy, liked, snack: hits.length === 1 && hits[0][1].sat <= 10 };
}

/** 肥胖档位（行25）：0 无感 / 1 软了有肉 / 2 变形变懒 / 3 失调 / 4 走样。 */
export function fatTier(cfg = null, now = Date.now()) {
  const st = readHunger(now);
  const v = st.fat;
  if (v >= 75) return 4;
  if (v >= 50) return 3;
  if (v >= 25) return 2;
  if (v >= 10) return 1;
  return 0;
}

/**
 * 提示词注入块：饿/胖档/锻炼日/热/冷（各一行素材，人话不报数字）。
 */
export function hungerBlock(cfg = null, now = Date.now()) {
  const c = { ...HUNGER_DEFAULTS, ...((cfg?.selfState?.hunger) || {}) };
  if (c.enabled === false) return null;
  const st = readHunger(now);
  const lines = [];
  if (st.satiety <= (Number(c.hungryAt) || 30)) {
    lines.push('肚子有点空了，想吃点东西（看见别人吃会更馋）。');
  }
  const tier = fatTier(cfg, now);
  if (tier === 1) lines.push('最近身上好像软了一圈，肚子摸得到肉了——自己没太在意。');
  else if (tier === 2) lines.push('整个人圆润了些，也变懒了：更愿意窝着，嘴里总有点馋。');
  else if (tier === 3) lines.push('身材走形不少——情绪也跟着不稳定，容易烦、容易低落、容易内耗。');
  else if (tier === 4) lines.push('胖得很明显了，整个人提不起劲，连洗澡这种日常都开始磨蹭，心情很低。');
  if (isExerciseDay(cfg, now)) {
    lines.push('你下狠心自律起来了：今天要锻炼（锻炼让你饮食变清淡单调、心情变差、嘴更馋——这股拧劲是真的）。哥哥鼓励的话你会好受很多。');
  }
  if (st.heat >= (Number(c.heatHighAt) || 60)) {
    lines.push('热得难受：无精打采、话都懒得说，不太想被人抱（大面积接触更热），只想窝在空调房里不动。');
  } else if (st.heat >= 30) {
    lines.push('有点热，话少了些，想找个凉快的地方待着。');
  }
  if (st.cold >= (Number(c.coldHighAt) || 60)) {
    lines.push('冷得受不了：手脚冰凉，特别想贴着人取暖、想开暖气，缩着不想动。');
  } else if (st.cold >= 30) {
    lines.push('有点凉，想喝口热的、缩紧一点。');
  }
  if (!lines.length) return null;
  return `【身体状态】${lines.join('')}（身体感受不是旁白，融进行为和语气，别报数值。）`;
}
