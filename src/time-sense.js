// time-sense —— 时间观念核心（2026-09-25，Nono："我觉得可以写一个时间观念的插件了"）
//
// 起因是「吃自助→到家了人呢」事故的另一半病根：她的记忆是**无时间标签的堆**——
// 检索只看关键词，「上次」「昨天」「刚刚」翻出来的东西全是同一个新鲜度，
// 弱模型还老把将来时读成完成时。describeNow 只管「现在几点」，
// 这里补的是**相对时间感**：上次是什么时候、这事过去了多久、今天第几次。
//
// 三个能力（全部零 LLM，纯本地）：
//   ① 上轮对话摘要：你们上一轮聊到什么、隔了多久（从消息存档现算）
//   ② 今天次数统计：她今天已经说过的高频话头（饿/困/想贴贴…），重复到
//     出戏的程度就提醒「今天已经说过 N 次了」
//   ③ 时间指涉对齐：他这轮说了「昨天/上次/那天」→ 换算成具体日期注入，
//      她接话时不用猜「上次」是哪次
//   ④ 节律反常识：弱模型高频翻车点写死（明天≠几小时后、洗过澡不会再洗…）
//
// 注入形态：stateLines 一员（【时间感】），owner-whereabouts 同款模式。
// 失败静默：任何异常 = 没有这块，绝不影响正常回复。
import { DATA_DIR } from './config.js';

// ── ② 高频话头观察表：词 → 今天说过几次就提醒 ──────────────────────────
// 词表刻意小：只盯「重复了会出戏」的刚需话头。
const TODAY_REPEATS = [
  { re: /(饿|想吃|想吃东西|肚子叫)/, tag: '喊饿' },
  // 2026-09-25 点心执念（水执念修复当晚实锤新变体）：20:27-20:41 十四分钟里
  // 三个机位把「半盘/那块/灶台/留给你」翻来覆去说了 30+ 条。
  { re: /(半盘|点心|那块点心|点心那块|留给你|谁先下来谁拿|搁桌上|桌角那块)/, tag: '翻来覆去说点心' },
  { re: /(困|想睡|犯困|眼皮)/, tag: '喊困' },
  { re: /(贴贴|抱抱|要抱|蹭蹭)/, tag: '要贴贴' },
  { re: /(洗澡|冲澡|去洗)/, tag: '说洗澡' },
  { re: /(好热|热死了|好冷|冷死了)/, tag: '抱怨天气' },
  // 2026-09-25 水执念（Nono："对喝水的执念这么深，和以前疯狂喊我吃零食的 bug 一样"）：
  // 实测家庭群 27% 消息在聊水（倒水/嗓子干/水杯）。thirstBlock 没触发（value 65>45），
  // 病灶是姊妹互相复读——一个说"嗓子干"其他两个跟着念叨一下午。
  { re: /(倒杯水|倒水|喝水|水杯|嗓子干|渴|那杯水|端水)/, tag: '念叨喝水' }
];

// ── ③ 时间指涉词 → 相对天数 ─────────────────────────────────────────────
const TIME_REFS = [
  { re: /(大前天)/, days: -3, label: '大前天' },
  { re: /(前天)/, days: -2, label: '前天' },
  { re: /(昨天|昨儿)/, days: -1, label: '昨天' },
  { re: /(今天|今儿)/, days: 0, label: '今天' },
  { re: /(明天|明儿)/, days: 1, label: '明天' },
  { re: /(后天)/, days: 2, label: '后天' },
  { re: /(上周|上礼拜)/, days: -7, label: '上周' },
  { re: /(上次|那(次|回)|前(一)?阵子|之前那)/, days: null, label: '上次' }   // null = 不定指，按近一次同话题聊天的
];

function pad2(n) { return String(n).padStart(2, '0'); }
function dayKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * 距今的人话表述。
 */
function agoText(ts, now) {
  const min = Math.max(0, Math.round((now - Number(ts || 0)) / 60000));
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时${min % 60 ? ' 多' : ''}前`;
  const d = Math.floor(h / 24);
  if (d === 1) return '昨天';
  if (d < 7) return `${d} 天前`;
  if (d < 30) return `${Math.floor(d / 7)} 周前`;
  return '很久以前';
}

/**
 * ① 上轮对话摘要 + ② 今天话头次数 + ③ 时间指涉对齐 + ④ 节律常识
 * → 组装【时间感】块。没有可说的 → null。
 *
 * @param {object} opts
 *   recent     (k,{limit}) => msgs   消息存档读取（prompt 侧已有 ctx.store.recent）
 *   chatKey    当前会话
 *   triggerEntries  本轮触发消息（观察「他」的时间指涉）
 *   selfName   她的名字（渲染她自己消息用）
 */
export function timeSenseBlock({ recent, chatKey, triggerEntries = [], selfName = '我', now = Date.now() } = {}) {
  const lines = [];
  try {
    // ── ① 上轮对话摘要：从存档尾巴上找「上一段」──────────────────────
    // 上一段 = 最近的几条里，他说的最后一句 + 她说的最后一句 + 那是多久前。
    if (typeof recent === 'function') {
      const msgs = recent(chatKey, { limit: 40 }) || [];
      // ② 的话头计数要看得更远：40 条窗在家庭群只够一小时——「念叨喝水」这种
      // 执念跨整天（2026-09-25 实测 27%/天），单独拉 200 条宽窗来数。
      const wideMsgs = typeof recent === 'function' ? (recent(chatKey, { limit: 200 }) || []) : msgs;
      let lastHis = null;
      let lastMine = null;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || !m.ts) continue;
        if (!lastHis && !m.self) lastHis = m;
        if (!lastMine && m.self) lastMine = m;
        if (lastHis && lastMine) break;
      }
      const parts = [];
      if (lastMine) {
        parts.push(`你最后一句是 ${agoText(lastMine.ts, now)}（「${String(lastMine.text || '').replace(/\s+/g, ' ').slice(0, 40)}」）`);
      }
      if (lastHis && (!lastMine || lastHis.ts >= lastMine.ts)) {
        parts.push(`他最后一句是 ${agoText(lastHis.ts, now)}（「${String(lastHis.text || '').replace(/\s+/g, ' ').slice(0, 40)}」）`);
      }
      if (parts.length) {
        // 距今超过 3 天的旧尾巴没必要提（那不是"上轮"，是"很久以前"）
        const refTs = Math.max(Number(lastHis?.ts) || 0, Number(lastMine?.ts) || 0);
        if (refTs && now - refTs < 3 * 24 * 60 * 60 * 1000) {
          lines.push(`· ${parts.join('；')}——接话先想想隔了多久，隔得久就别当刚才的事聊。`);
        }
      }

      // ── ② 今天话头次数：她的消息按"今天"过滤后数重复（宽窗）────────
      const todayKey = dayKeyOf(now);
      const mine = wideMsgs.filter((m) => m && m.self && dayKeyOf(m.ts) === todayKey);
      for (const { re, tag } of TODAY_REPEATS) {
        const n = mine.filter((m) => re.test(String(m.text || ''))).length;
        if (n >= 3) lines.push(`· 你今天已经 ${n} 次提「${tag}」了——真人不会一直念叨同一件事，这轮换个说法或者干脆不提。`);
      }
    }

    // ── ③ 时间指涉对齐：本轮他消息里的「昨天/上次/那天」换算成日期 ──
    const refHits = [];
    for (const m of (triggerEntries || [])) {
      if (!m || m.self) continue;
      const text = String(m.text || '');
      for (const { re, days, label } of TIME_REFS) {
        if (!re.test(text)) continue;
        if (days === null) {
          refHits.push(`「${label}」= 更早之前的事（不是今天、也别当刚发生——想不起来就说想不起来）`);
        } else if (days !== 0) {
          const d = new Date(now);
          d.setDate(d.getDate() + days);
          refHits.push(`「${label}」= ${dayKeyOf(d.getTime())}（他指的是这一天，别算错）`);
        }
        break;   // 一条消息只认一个指涉词（"昨天"和"上次"同现时取先命中的）
      }
      if (refHits.length >= 2) break;
    }
    for (const h of refHits) lines.push(`· 他说的${h}。`);

    // ── ④ 节律反常识（弱模型高频翻车点，写死）────────────────────────
    // 只在有上面①②③任一内容时附带，独占一行不划算。
    if (lines.length) {
      lines.push('· 时间只往前走：「明天」= 下一天（不是几小时后）；答应过的事没做就是还没做；今天洗过澡/吃过饭就不会再来一遍。');
    }
  } catch { /* 时间感失败 = 没有这块 */ }

  if (!lines.length) return null;
  return `【时间感】\n${lines.join('\n')}`;
}
