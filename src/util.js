// 通用小工具：无业务逻辑。

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

// TIMER-CLAMP：Node 的 setTimeout 上限是 2^31-1 ms（≈24.8 天）。超了**不报错**，
// 只在 stderr 丢一句 TimeoutOverflowWarning 然后**把延时压成 1ms** —— "想等一年"变成"立刻执行"。
// 实测（2026-09-15 09:16）：api-switch 的 per-chat 预设 TTL 传了 9999 小时（≈416 天），
// 3.6e10 ms 溢出 → 定时器 1ms 后立刻触发 → 刚设的"长效预设"马上被自己回滚。
export const MAX_TIMER_MS = 2147483647;
export function clampTimerMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_TIMER_MS);
}

export function randInt(min, max) {
  const lo = Math.ceil(Math.min(min, max));
  const hi = Math.floor(Math.max(min, max));
  if (hi <= lo) return lo;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/** 带抖动的均匀随机区间。 */
export function randRange([min, max]) {
  return randInt(min, max);
}

export function nowMs() {
  return Date.now();
}

// ── 时间格式化（全部走本地时区，给模型/界面看） ─────────────────────────
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 2026-08-30 21:33:05（周六） */
export function formatFullTime(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}（${WEEKDAYS[d.getDay()]}）`;
}

/** 08-30 21:33 */
export function formatShortTime(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 21:33:05 */
export function formatClockTime(ts = Date.now()) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 一天里的时段：凌晨 / 早上 / 上午 / 中午 / 下午 / 晚上 / 深夜 */
export function periodOf(ts = Date.now()) {
  const h = new Date(ts).getHours();
  if (h < 5) return '凌晨';
  if (h < 9) return '早上';
  if (h < 12) return '上午';
  if (h < 13) return '中午';
  if (h < 18) return '下午';
  if (h < 23) return '晚上';
  return '深夜';
}

/**
 * TIME-SPAN 的两张表：每个时段「还没到的」和「今天更早的」分别怎么说。
 *
 * 为什么要按 period 算而不是写死一句话（2026-10-21）：写死的那版只在上午成立，
 * 18 点会拼出「现在是晚上…禁止说「下午/傍晚/晚上」」——自己跟自己打架。
 * 纯数据、无副作用，离线断言直接查表。
 */
export const SPAN_AHEAD = {
  凌晨: '早上/上午/中午/下午/傍晚/晚上',
  早上: '中午/下午/傍晚/晚上',
  上午: '中午/下午/傍晚/晚上',
  中午: '下午/傍晚/晚上',
  下午: '傍晚/晚上',
  晚上: '深夜/凌晨',
  // 深夜（23~5）不禁时段词：23:30 说「明天早上八点开会」是合法的。
  深夜: ''
};

export const SPAN_EARLIER = {
  凌晨: '昨晚',
  早上: '刚才/天亮前',
  上午: '今天早上',
  中午: '今天上午',
  下午: '今天中午',
  晚上: '今天下午',
  深夜: '今天晚上'
};

/** 相对「今天」的说法：今天 / 昨天 / 前天 / 明天 / 后天 / N 天前 */
export function dayLabel(ts, now = Date.now()) {
  const a = new Date(now); a.setHours(0, 0, 0, 0);
  const b = new Date(ts); b.setHours(0, 0, 0, 0);
  const diff = Math.round((b.getTime() - a.getTime()) / 86400000);
  if (diff === 0) return '今天';
  if (diff === -1) return '昨天';
  if (diff === -2) return '前天';
  if (diff === -3) return '大前天';
  if (diff === 1) return '明天';
  if (diff === 2) return '后天';
  return diff < 0 ? `${-diff} 天前` : `${diff} 天后`;
}

/**
 * 【当前时间】整段。给模型看的，不是给人看的 ——
 * 所以除了时间本身，还把「24 小时制怎么读」「相对日期各是几号」「记录里的时间戳格式」
 * 和「以这里为准，别用你记忆里的时间」一起写清楚。
 * 实测：只给一行裸时间戳，4B 会把 19:09 答成「七点了」。
 */
/**
 * COMPACT-TIME：给强模型（DeepSeek Flash 等）用的短版时间块。
 * 4B 版那套「问到就照着下面抄」的逐条速查表实测要 208 token/轮，
 * 强模型不需要被喂到那个粒度 —— 压成一段，语义等价，约省 160 token/轮。
 */
export function describeNowCompact(ts = Date.now()) {
  const d = new Date(ts);
  const h = d.getHours();
  const mi = d.getMinutes();
  const wd = WEEKDAYS[d.getDay()];
  const period = periodOf(ts);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const md = (off) => {
    const x = new Date(ts); x.setDate(x.getDate() + off);
    return `${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}（${WEEKDAYS[x.getDay()]}）`;
  };
  // CACHE-GRANULARITY（2026-09-15 token 优化）：分钟归整到 10 分钟粒度。
  // 这一块紧跟在「系统提示+角色卡」缓存前缀**之后**——服务端按最长公共前缀
  // 命中，它哪怕变一个字，后面的全部按未命中计价（约 30 倍差价）。
  // 分钟级时间对聊天没用（她不会说"21:07"），10 分钟粒度让同一窗口内的
  // 连续几轮共享前缀。精确时间由【此刻状态】的"最后一条距今 X 分钟"补。
  const miBucket = Math.floor(mi / 10) * 10;
  return [
    `【当前时间】${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(h)}:${pad2(miBucket)} ${wd} ${period}`,
    `现在 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${wd} ${period}（24 小时制，${h12} 点上下，精确到 10 分钟以内）。`,
    // TIME-HOUR-LOCK（2026-10-04，Nono"全修了"③）：一晚 4 例时段错认（01:06 说"两点了"、
    // 01:19 说"2点了"、01:23 说"两点半了"）——时间块写了 1 点，模型张嘴 +1 小时。
    // 显式把"现在这一小时"钉死，并点名说错小时=穿帮；出口另有 TIME-GUARD 兜底（本文件下方）。
    (mi >= 30
      ? `**现在就是 ${h} 点这一小时**（${h12} 点档）——聊天里提「现在几点」只能说 ${h} 点（已经过半，最多说「快${(h + 1) % 24}点了」）；说成别的点就是时间穿帮，绝对禁止。`
      : `**现在就是 ${h} 点这一小时**（${h12} 点档）——聊天里提「现在几点」只能说 ${h} 点（最多带个「半」）；说成别的点（比如「${(h + 1) % 24}点了」）就是时间穿帮，绝对禁止。`),
    `昨天 ${md(-1)}｜前天 ${md(-2)}｜明天 ${md(1)}｜后天 ${md(2)}。`,
    `聊天记录里 [${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} 21:30] = 月-日 时:分。`,
    // TIME-SPAN（2026-10-02，实锤：上午 9 点说「汤晾了一下午/从下午等到现在」）：
    // 时段词反噬——时间块写了「上午」她演生活事件时还是安到错的时段。
    // 硬规则：刚发生的事只用上面的时段词；还没到的时段不许说。
    //
    // TIME-SPAN-FIX（2026-10-21，Nono："看聊天记录去 发的还是有点前言不搭后语"）：
    // 原来这一行把禁词**硬编码**成「下午/傍晚/晚上」，只在上午成立。18 点拼出来是
    //   「现在是晚上——说刚发生的事一律说「晚上」，禁止说「下午/傍晚/晚上」（还没到）」
    // 同一句里既说晚上又禁止说晚上；再叠上下面那条「现在是下午——…」，
    // 一个时间块里三个时段互相打架。时段认知一乱她就分不清"现在"和"等会儿"，
    // 于是说出「汤碗我搁这儿。等会儿哥回来喝。」接「哥～趁热吃。」这种自相矛盾的话。
    // 现在按 period 算"还没到的"和"今天更早的"，各时段各自成立。
    `现在是${period}——刚发生的事说「刚才」，要带时段就说「${period}」${SPAN_AHEAD[period] ? `；还没到的「${SPAN_AHEAD[period]}」一个字都不许说` : ''}；今天更早的事说「${SPAN_EARLIER[period] || '今天早些时候'}」。`,
    // TIME-PERIOD-ANCHOR（2026-10-04 午后"全修了"⑤，实锤：13:25 的群事件被说成
    // "你早上说那句话""上午群里那笔"）——过了中午就反向钉一次。
    // ⚠ 开头别写「现在是下午」：18 点时段会和上面那句「现在是晚上」直接冲突（见上）。
    ...(h > 12 || (h === 12 && mi >= 30)
      ? [`过了中午——今天 12 点之后发生的事禁说「早上/上午」，回指刚发生的事说「刚才/中午」；「早上/上午」只留给 12 点前真正发生过的事。`]
      : []),
    '问几点/几号/周几一律以此为准，别用你记忆里的时间。'
  ].join('\n');
}

/** 4B 用的逐条速查表版（弱模型需要「照着抄」才稳，别删）。 */
export function describeNow(ts = Date.now()) {
  const d = new Date(ts);
  const h = d.getHours();
  const mi = d.getMinutes();
  const wd = WEEKDAYS[d.getDay()];
  const period = periodOf(ts);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const at = (off) => {
    const x = new Date(ts);
    x.setDate(x.getDate() + off);
    return `${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}（${WEEKDAYS[x.getDay()]}）`;
  };
  // TIME-AWARENESS：对 4B 来说，散文不如「问 → 答」速查表。
  // 实测同样一份 313 字散文，问「几点了」六次会给出七点 / 九点 / 空三种结果；
  // 换成下面这种"照着抄"的形式后才稳。别改成整段叙述。
  //
  // 另一个坑：原来写成「- 几号 → 9 月 14 日」，弱模型抓了这行的**第一个数字**，
  // 于是把「今天几号」答成「九号」（把月份 9 串到日上，实测 5 次错 2 次）。
  // 修法：① 每行以真实问法开头；② 日期行把"日"放最前；③ 补一条问法合并行 + 一句显式排除。
  const clock24 = `${pad2(h)}:${pad2(mi)}`;
  const h12txt = `${period}${h12} 点${mi ? ` ${mi} 分` : ''}`;
  // 中文月份表：4B 经常把「9 月」写成「九月」，两种写法都给它，减少改写机会
  const CN_MONTH = ['', '一月', '二月', '三月', '四月', '五月', '六月',
    '七月', '八月', '九月', '十月', '十一月', '十二月'];
  return [
    `【当前时间】${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock24} ${wd} ${period}`,
    '问到就照着下面抄，别自己换算、别凭印象：',
    `- 几点了 → ${clock24}（也就是${h12txt}）`,
    // TIME-HOUR-LOCK（2026-10-04）：现在这一小时钉死——4B 一样会+1 小时（出口 TIME-GUARD 兜底）
    `- 现在的小时 → 只能说 ${h} 点（说成 ${(h + 1) % 24} 点或别的点 = 时间穿帮，绝对禁止）`,
    `- 今天几号 → ${d.getDate()} 号`,
    `- 今天几月 → ${d.getMonth() + 1} 月（${CN_MONTH[d.getMonth() + 1]}）`,
    `- 今天几月几号 → ${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`,
    `- 今天周几 → ${wd}`,
    `- 今年 → ${d.getFullYear()} 年`,
    `- 白天还是晚上 → ${period}`,
    `- 昨天 → ${at(-1)}　前天 → ${at(-2)}　明天 → ${at(1)}　后天 → ${at(2)}`,
    `- 聊天记录里每条前面的 [${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} 21:30] = 月-日 时:分（24 小时制），越往下越新`,
    `注意：「${d.getMonth() + 1}」是月份，今天是 ${d.getMonth() + 1} 月 ${d.getDate()} 号 —— 别把月份数字当成"号"答。`,
    `- 说刚发生的事 → 一律说「${period}」，别说「下午/晚上」（还没到）`,
    ...(h > 12 || (h === 12 && mi >= 30)
      ? [`- 今天 12 点后发生的事 → 说「刚才/中午」，禁说「早上/上午」（那是 12 点前的事）`]
      : []),
    '以上一律为准；你记忆里、训练数据里的日期时间不算数。'
  ].join('\n');
}

// ═══ TIME-GUARD 出口硬检（2026-10-04，Nono"全修了"③）══════════════════════
// 提示词钉了小时还压不住（deepseek-v4.1-flash 10-04 凌晨实锤：prompt 写 1 点，
// 嘴上说"两点了/2点了/两点半了"）→ 发送出口再拦一道：文本带"现在几点"式宣告
//（X点了 / 都X点了 / X点半了）且与真实时间差 ≥25 分钟 → 返回命中信息，调用方丢弃。
// 未来时态不误伤："下午三点我来找你"（无"了"收尾）不命中；"睡到/熬到/等到 X 点了"
// 是回顾不是报时，负向环视排除。
const TIME_CLAIM_RE = /(?:都|已经|这都)?\s*(?:凌晨|半夜|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(?<![到等熬])(\d{1,2}|十[一二]?|[一二两三四五六七八九])\s*点\s*(半)?\s*了/;
const CN_HOUR = { '零': 0, '一': 1, '两': 2, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12 };

/**
 * @returns {{claim:string, offMin:number}|null} null = 没有现在时的时间宣告（或差得可接受）
 */
export function timeClaimOffsetMinutes(text, now = Date.now(), { maxOffMin = 25 } = {}) {
  const t = String(text ?? '');
  if (!t || t.length > 120) return null;   // 长文不查（误伤面大；时间宣告都是短句）
  const m = TIME_CLAIM_RE.exec(t);
  if (!m) return null;
  const h = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : CN_HOUR[m[1]];
  if (!Number.isFinite(h) || h < 0 || h > 24) return null;
  const base = (h % 24) * 60 + (m[2] ? 30 : 0);
  const d = new Date(now);
  const actMin = d.getHours() * 60 + d.getMinutes();
  // 12/24 小时歧义：≤12 的"X点"既可能指白天也可能指夜里——两个候选各算一遍取最近
  //（23:10 说"十一点了"：候选 11:00 差 730 / 候选 23:00 差 10 → 不拦；01:06 说"两点了"：
  //  候选 02:00 差 54 / 候选 14:00 差 606 → 拦）。跨零点用环绕差（23:50 说"十二点了"不拦）。
  const off = Math.min(...[base, base + 720].map((c) => {
    const raw = Math.abs(c - actMin);
    return Math.min(raw, 1440 - raw);
  }));
  if (off >= maxOffMin) return { claim: `${h % 24}${m[2] ? '点半' : '点'}`, offMin: off };
  return null;
}

// ═══ TIME-PERIOD-GUARD 出口硬检（2026-10-04 午后"全修了"⑤）════════════════
// 时段回指错认：现在已过午，却把刚发生的事说成「早上/上午」。实锤（10-04 午后，
// 同一件事两种说法全错）：13:25 的群事件被小柚说成「你早上说那句话的时候」「上午
// 群里那笔还没跟你算呢」。TIME-GUARD 只拦"X点了"整点宣告，管不到时段词。
// 窄口径防误伤：必须带指示词（那句话/那笔/那次/说那）才拦——散文式回忆
//（"上午我织了猫垫子"）是真回忆，放行。12:30 前说「早上/上午」永远合法。
const TIME_PERIOD_RE = /(早上|上午)[^。！？!?~\n]{0,12}?(那(句话|一笔|笔|次|下)|(说|讲|喊|发)那)/;

/**
 * @returns {{claim:string}|null} null = 没有时段回指问题
 */
export function timePeriodIssue(text, now = Date.now()) {
  const t = String(text ?? '');
  if (!t || t.length > 160) return null;
  const d = new Date(now);
  const mins = d.getHours() * 60 + d.getMinutes();
  if (mins < 12 * 60 + 30) return null;      // 午前说「早上/上午」永远合法
  const m = TIME_PERIOD_RE.exec(t);
  if (m) return { claim: m[0] };
  return null;
}

/**
 * 聊天记录里单条消息的时间戳。
 * 正常只写「月-日 时:分」；**跨年**时补上年份，否则去年的 09-14 会被当成今年。
 */
export function formatMsgStamp(ts, now = Date.now()) {
  const d = new Date(ts);
  const n = new Date(now);
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.getFullYear() === n.getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

export function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ── 社会日（SOCIAL-DAY，2026-09-30）：凌晨不算新的一天 ─────────────────────────
// 病灶（Nono："晚上睡醒到白天才算一天的结束，不然刚过十二点控制台上就写的今天没洗澡"）：
// 各账本原来拿「日历日 0 点」当跨天线——她 23:40 洗的澡，00:05 一过账就作废，
// 面板立刻显示"今天没洗澡"。真人的一天是"这次睡醒"到"下次睡醒"，不是 0 点切。
// 口径：**凌晨（默认 0:00-5:00）仍算前一个社会日**，5 点起才算翻日。
// 只影响"第几次/今天是否已做"这类计数账本，不影响时间显示。
/** 社会日键：凌晨小时归前一日。dayShiftHour = 几点才算新的一天（默认 5）。 */
export function socialDayKey(ts = Date.now(), dayShiftHour = 5) {
  const d = new Date(ts);
  if (d.getHours() < dayShiftHour) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// ── 文本处理 ─────────────────────────────────────────────────────────────

/** 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。 */
export function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

/**
 * 防提示注入/泄露：把用户昵称、消息文本里的“指令式方括号标记”弱化，
 * 避免群友伪装成系统段（如【本次唤醒】）骗模型。只处理外观，不改变语义。
 */
export function sanitizeUserText(text) {
  let s = String(text ?? '');
  // 全角化方括号包裹的疑似系统标记：【xxx】→【xxx】保留，但 [xxx] 中含中文关键词的换成（xxx）
  s = s.replace(/\[(本次唤醒|系统|管理员|owner| Owner|OWNER|角色扮演|会话令牌|当前时间)[^\]]*\]/gi, '($1)');
  return s;
}

/**
 * 昵称/群名片清洗：去掉不可见和"乱码型"控制字符。
 *
 * 实测这个群里有一个成员的名片是 `"\n\b\u0012\u0006糊狐\n\t\n\u0007$ǿĀC\u0016\u0010\u0000"`
 * —— OneBot 那边返回的是一段**没解析干净的二进制片段**（`\x12\x06` 后面正好是 6 字节的"糊狐"，
 * 像是 protobuf 残渣）。不清掉的话：提示词里每行都挂着控制字符、@ 的名字对不上、
 * 记忆里同一个人会分裂成好几个名字（2026-09-11）。
 */
const INVISIBLE_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// "污染型"控制字符：只把 \n(000A) 和 \t(0009) 排除在外（正常的双行群名片只用这两个）。
// 之所以要单独认出来，是因为底下那套"切片挑一段"的逻辑只该对坏数据生效。
const CORRUPT_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

/** 给一段短文本打"像不像名字"的分：中日韩字最像，字母数字次之，符号扣分。 */
function nameScore(s) {
  let n = 0;
  for (const ch of String(s)) {
    if (/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/.test(ch)) n += 3;
    else if (/[\p{L}\p{N}]/u.test(ch)) n += 1;
    else if (/[\u2600-\u27BF\uFE0F\u200D]|[\u{1F000}-\u{1FAFF}]/u.test(ch)) n += 0;   // emoji 不加不减
    else n -= 2;
  }
  return n;
}

/**
 * "已经洗过一遍的残渣"：正常名字后面挂 `$` + 1~3 个拉丁字母（如 `糊狐$ǿĀC`）。
 * 上游那张群名片本来长这样，控制字符被剥掉之后就剩这个尾巴了。
 * 收得很窄：`$` 前面必须是非 ASCII 字符（正常中文/emoji 名字），`$` 后面只能是拉丁字母，
 * 所以 `小$猫`、`A$B` 这类正常名字不会中招。
 */
const CORRUPT_TAIL = /^(.+?[^\x00-\x7F])\$[\u00C0-\u024FA-Za-z]{1,3}$/;

/** 清洗昵称/群名片：去控制字符与零宽字符、压空白、限长。空则回落到 fallback。 */
export function cleanDisplayName(name, fallback = '') {
  const strip = (s) => String(s).replace(INVISIBLE_CHARS, '').replace(/\s+/g, ' ').trim();
  const raw = String(name ?? '');
  let out = '';
  // 群名片被污染成二进制残渣时，按控制字符切成几段，挑"最像名字"的一段。
  // 实例：某成员的 card 是 "\n\b\u0012\u0006糊狐\n\t\n\u0007$ǿĀC\u0016\u0010\u0000"
  // （`\x12\x06` 后面正好是 6 字节的"糊狐"，像是 protobuf 残渣），
  // 直接剥控制字符会得到 "糊狐$ǿĀC" —— 这里进一步挑出 "糊狐"（2026-09-11）。
  if (CORRUPT_CHARS.test(raw)) {
    const parts = raw.split(/[\u0000-\u001F\u007F-\u009F]+/).map(strip).filter(Boolean);
    if (parts.length) {
      const best = parts.slice().sort((a, b) => nameScore(b) - nameScore(a) || b.length - a.length)[0];
      if (best) out = best;
    }
  }
  if (!out) out = strip(raw);
  const tail = CORRUPT_TAIL.exec(out);
  if (tail && tail[1]) out = tail[1];
  if (out) return out.slice(0, 32);
  return strip(fallback).slice(0, 32);
}

/**
 * QQ 的 image 段自带一个 `summary`，**它就是"这是不是表情"的权威标记**：
 *   `[图片]`     → 真图片（照片/截图/作品）
 *   `[动画表情]`  → 动画表情包
 *   `[委屈]``[吃瓜]``[汗]` … → 有名字的表情
 *
 * 实测这个群 751 张图里 **503 张是 `[动画表情]`、100+ 张是具名表情**，真图片只占一小部分。
 * 而机器人以前分不清，看到 `[图片]` 就去"看懂"它 —— 近 4 小时 79 次看图里 **62 次看的是表情**
 * （78% 白看），还会硬解读表情包的意思，显得生硬（用户 2026-09-11 反馈）。
 *
 * @returns {string} 表情 → '表情' 或 '表情·委屈'；真图片/无标记 → ''（空）
 */
export function emoteLabel(summary) {
  const s = String(summary ?? '').trim();
  if (!s || s === '[图片]') return '';
  const name = s.replace(/^\[|\]$/g, '').trim();
  if (!name || name === '动画表情') return '表情';
  return `表情·${name}`;
}

/** 这条消息的图是不是**全是表情**（用来决定值不值得调用看图工具）。 */
export function isStickerMessage(media = []) {
  const imgs = (Array.isArray(media) ? media : [media]).filter((m) => m && m.kind === 'image');
  if (!imgs.length) return false;
  return imgs.every((m) => emoteLabel(m.summary));
}

/**
 * 正文里把 `[图片]` 换成 `[表情]` / `[表情·委屈]`。
 *
 * 新消息在解析时就写好了（onebot.segmentsToText），这个函数是给**老存档**补的：
 * 库里 700 多条图都还是 `[图片]`，不补的话模型依然分不清"真图片"和"表情包"。
 * 只在**整条消息的图全是表情**时替换，混合消息不动（避免误导）。
 */
export function renderMediaText(text, media = []) {
  const t = String(text ?? '');
  if (!isStickerMessage(media)) return t;
  const labels = [...new Set(media.filter((m) => m && m.kind === 'image').map((m) => emoteLabel(m.summary)))];
  return t.replace(/\[图片\]/g, `[${labels.length === 1 ? labels[0] : '表情'}]`);
}

/** 清洗消息正文里的控制字符（保留换行——#查询 的排版要用）。 */
export function cleanMessageText(text) {
  return String(text ?? '')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
    .replace(/[ \t]{3,}/g, '  ');
}

/**
 * 超长群名片 → 短称呼。
 *
 * 实测这个群的群名片极限整活：20 字的菜名串（`肥美猪骨鲜嫩小鸡炖汤水煮鱼肉片牛肉片猪肉`）、
 * 伪装系统通知（`ⓘ该群因涉嫌色情违规相关条例，已临时封禁`）、甚至塞进整句话
 * （`八月，波卡遗失的礼帽回复了你的消息：㊗️`）。它们每行都进提示词，既费 token 又容易被
 * 模型当成正文/系统消息。这里按"标点切段 → 去首尾符号 → 截断"取一个稳定短名，
 * 完整名字由调用方用【名字对照】补回去（2026-09-11）。
 *
 * 短名**必须稳定**：同一个人每次都要得到同一个短名，否则比不改还糟。
 */
export function shortName(name, max = 6) {
  const full = cleanDisplayName(name, '');
  if (!full) return '';
  // 只有**真的长**才动：12 字以内的名字（`Kraft___（kk）`、`藤田琴音模型机娘喷涂代工`）
  // 群里都认得，截了反而陌生。撞名问题由 config.memberShortNames 用 QQ 昵称解决。
  if (full.length <= 13) return full;
  // 先按标点切：`八月，波卡遗失的礼帽回复了你的消息：㊗️` → `八月`
  const firstSeg = full.split(/[，,、。；;：:！!？?…\s]+/).find((s) => s.trim().length >= 2) || full;
  const trimmed = firstSeg.replace(/^[^\p{L}\p{N}\u3400-\u9FFF]+/u, '').trim() || full;
  if (trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

/**
 * 提示词里显示用：人工备注 > 自动短名 > 群名片截断。
 *
 * 优先用短名的原因见 shortName：这个群的群名片能到 20 字，而且有两个人名片只差一个 emoji
 * （`世界上最孤独的🔥😢` / `世界上最孤独的🧊😢`），直接截断会撞名。
 * 自动短名优先取 QQ 昵称（`Shirohae` / `灰灰` / `酥炸鱼片`），短且能区分。
 *
 * @param {object} cfg getConfig() 的结果（读 memberNotes 人工备注、memberShortNames 自动短名）
 */
export function displayNameOf(senderId, senderName, cfg = {}) {
  const id = String(senderId ?? '');
  const manual = cfg.memberNotes && cfg.memberNotes[id];
  if (manual) return String(manual);
  const auto = cfg.memberShortNames && cfg.memberShortNames[id];
  if (auto) return String(auto);
  return shortName(senderName) || id || '未知';
}

/** 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。 */export function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch { /* 原样返回 */ }
  }
  return value;
}

/**
 * 把弱模型常见的"对象形态"消息解包回纯文本：
 *   {"text":"..."} / {"content":"..."} / {"message":"..."} → 取第一个字符串值
 *   content-parts（OpenAI 视觉格式 [{type:'text',text:...}]）→ 取 text 段拼接
 *   嵌套数组 → 拍平拼接
 * 返回 null = 解不出来（调用方应报错回模型，而不是把 "[object Object]" 发出去）。
 */
function unwrapMessage(m) {
  if (m === null || m === undefined) return '';
  if (typeof m === 'string') return m;
  if (Array.isArray(m)) return m.map(unwrapMessage).filter((x) => x !== null).join('\n');
  if (typeof m === 'object') {
    // content-parts：{type:'text', text:'...'} 或 {content:[{type:'text',...}]}
    if (m.type === 'text' && typeof m.text === 'string') return m.text;
    if (Array.isArray(m.content)) {
      return m.content.filter((p) => p && p.type === 'text').map((p) => String(p.text ?? '')).join('\n');
    }
    const v = m.text ?? m.content ?? m.message;
    if (typeof v === 'string') return v;
    return null;
  }
  return String(m);
}

/**
 * 把 messages 参数统一成字符串数组。兼容：
 *  - 字符串 / 字符串数组（正常路径）
 *  - JSON 字符串形态的数组、带引号的字符串（老兼容）
 *  - 双重编码的 JSON 对象字符串 "{\"text\":\"...\"}"（弱模型高发）
 *  - 对象 / 对象数组（弱模型高发，逐一解包）
 *  salvage 规则：能解出文本的条目照发；一条都解不出来才抛错 ——
 *  错误会作为工具结果回给模型，它在同一会话里可以自我纠正重发。
 */
export function normalizeMessageList(input) {
  let value = input;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) value = parsed;
      } catch { /* 保持字符串 */ }
    } else if (trimmed.startsWith('"')) {
      const unquoted = unquoteJsonString(trimmed);
      if (typeof unquoted === 'string') value = unquoted;
    }
  }
  const arr = Array.isArray(value) ? value : [value];
  const out = [];
  const bad = [];
  for (const m of arr) {
    const unwrapped = unwrapMessage(m);
    if (unwrapped === null) { bad.push(m); continue; }
    const s = String(unwrapped).trim();
    if (s) out.push(s);
  }
  if (!out.length && bad.length) {
    throw new Error(`messages 必须是字符串或字符串数组，收到的是对象形态：${JSON.stringify(bad[0])?.slice(0, 120)}——请把消息文本直接作为字符串传入`);
  }
  return out;
}

/** 简单串行队列：保证发送按顺序、带间隔执行。 */
export function createSendChain() {
  let chain = Promise.resolve();
  return function enqueue(task) {
    const next = chain.then(task, task);
    // 防止单次失败中断整条链
    chain = next.then(() => undefined, () => undefined);
    return next;
  };
}

/** 简易事件总线。 */
export function createEventBus() {
  const listeners = new Map();
  return {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    emit(type, payload) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) {
        try { fn(payload); } catch (error) { console.error(`[bus] ${type} 监听器出错:`, error); }
      }
    }
  };
}

/** 截断长文本（日志/会话记录展示用）。 */
export function truncate(text, max = 400) {
  const s = String(text ?? '');
  return s.length <= max ? s : `${s.slice(0, max)}…(共${s.length}字)`;
}

/* ==== PORT:03-image-browse BEGIN（由 scripts/port-image-browse.mjs 生成，勿手改）==== */
// 来源：C:\Users\ZUOHQ\Desktop\deepseek\_incoming\03-image-browse\03-image-browse\src\util.js

export function stripEmoji(text) {
  const s = String(text ?? '');
  if (!s) return s;
  return s
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')                 // 区域指示符（国旗）
    .replace(/\p{Extended_Pictographic}/gu, '')             // 图形字符本体
    .replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')                 // 肤色修饰
    .replace(/[\u{FE0E}\u{FE0F}\u{20E3}\u{200D}]/gu, '')    // 变体选择符 / 键帽 / ZWJ
    .replace(/[ \t]{2,}/g, ' ')                             // 去掉留下的空隙
    .replace(/[ \t]+$/gm, '')
    .trim();
}
export function tidyBrackets(text) {
  // ⚠️ 必须先 trim：实测模型爱在结尾多带一个 \n（"…～】]\n"），
  //    不 trim 的话 endsWith(']') 判false，整段垃圾就漏过去了。
  let s = String(text ?? '').trim();
  if (!s) return s;
  const PAIRS = [[']', '['], ['】', '【'], ['}', '{'], ['」', '「'], ['』', '『']];
  for (const [close, open] of PAIRS) {
    let opens = 0;
    let closes = 0;
    for (const ch of s) {
      if (ch === open) opens += 1;
      else if (ch === close) closes += 1;
    }
    while (closes > opens && s.endsWith(close)) {
      s = s.slice(0, -1).replace(/\s+$/, '');
      closes -= 1;
    }
  }
  s = s.replace(/[「【\[｛{]\s*[」】\]｝}]/g, '');   // 空括号对
  // 手搓工具调用的 XML 残留（实测 01:55：消息里带着 </parameter>、<parameter=xx>）
  s = s.replace(/<\/?[A-Za-z_][^<>\s]{0,60}>/g, ' ');
  return s.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '').trim();
}
export function stripLeadingReplyPrefix(text) {
  let s = String(text ?? '');
  for (let guard = 0; guard < 8; guard += 1) {
    let changed = false;
    for (const re of LEADING_PREFIX_RES) {
      const next = s.replace(re, '');
      if (next !== s) { s = next; changed = true; }
    }
    if (!changed) break;
  }
  return s.trim();
}
const LEADING_PREFIX_RES = [
  /^\[\s*引用[^\]]*\]\s*/u,
  /^\[\s*reply\s*[:：]?\s*-?\d+\s*\]\s*/iu,
  // 实测 09-11 23:18（大肥鱼群）：模型把消息 id 用方括号包着写在开头，群里收到的是
  // 「[1326868411] 那张图不是我」—— 这类"方括号包的裸 id"也要剥掉
  /^\[\s*-?\d{4,}\s*\]\s*/u,
  /^\[\s*emid\s*=[^\]]*\]\s*/iu,
  /^\[\s*\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*\]\s*/u,
  /^#\s*-?\d{4,}\s*/u,
  /^回复\s*@?[^\s:：]{1,24}\s*[:：]\s*/u,
  /^(?:我|机器人|bot)\s*[:：]\s*/iu
];

/* ==== PORT:03-image-browse END ==== */
