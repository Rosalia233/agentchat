// self-state —— 全局自身状态：她"现在在干什么"（睡觉/在忙/刚醒）
// ═════════════════════════════════════════════════════════════════════════════
// 需求（2026-09-16，Nono 原话精炼）：
//   "私信里说趴在我这睡着了，群里就不该再聊 —— 除非像私信里那样被喊醒
//    （@她 别睡了快起床）才给出被吵醒的反应。反过来群里在干什么，
//    私信里也要接着，不再自相矛盾。像一个真正的人：记忆跨所有群聊和私信，
//    行为跟着记忆走。"
//
// 现状：跨会话【记忆】已经互通（cross-chat-memory），但那只是"知道"——
// 模型照样在群里兴致勃勃接话，因为它没有任何"我现在在睡觉，不该说话"
// 的硬约束。缺的不是记忆，是**行为执行**层。
//
// 本模块就是那层。三个部分：
//
//   ① 状态存档 <DATA_DIR>/self-state.json（跨会话、跨群、全局唯一）：
//        { status: 'sleeping' | 'busy' | 'awake', what: '趴在哥哥肩上睡觉',
//          at, chatKeyOf, wakeKey? }
//      · 谁写：观察她自己的发言（sender.js 出口）—— 她说了睡觉的话就标 sleeping，
//        说了"在干某事"就标 busy；状态带自然衰减（sleeping 8h / busy 2h 后视为醒着，
//        防止一次误判把她锁死）。
//   ② 睡眠闸（orchestrator.wake 入口，省 token 的关键）：
//        sleeping 时普通消息**直接不响应**（不调模型，像真人睡着了听不到）；
//        只有被 @/被引用/被戳 + 喊醒词（醒/起/别睡/叫醒…）才放行，
//        并带上"被喊醒"的标记，让她用睡迷糊的口吻回。
//   ③ 提示词注入（prompt.js【此刻状态】）：
//        awake 但 40 分钟内说过睡觉 → 提醒"你刚说过要睡，别再兴奋聊天"；
//        busy → 告知"你正在干某事"，回话要贴合（可以被打断但不该忘）；
//        刚被喊醒 → "你刚被叫醒，迷迷糊糊"。
//
// 设计原则：
//   · **确定性规则 + 轻量词表**，不额外调模型判睡不睡（那是每次消息都花 token）；
//   · 状态文件坏了/缺了 → 一律当 awake，绝不锁死正常聊天；
//   · 所有时间窗口可配（config.selfState）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { socialDayKey, formatClockTime } from './util.js';
import { clearScene, readImmersion } from './immersion.js';                        // SCENE-TERMINATION（10-04 午后）：终止时撤演出规范；状态卡读场景标记
import { closeProactiveWindow } from './proactive-window.js';                      // SCENE-TERMINATION：终止时关主动窗

// ── FAULT-TRACE（2026-10-23）：写盘失败必须留痕，不能继续"静默返回 null" ──────
// 病根：RECOVERY-SETTLE-WINDOW 活了 3 个月，就是因为写盘失败和"本来就没这事"
//   在调用方看来**都是 null**，日志干净、面板照常，谁也不知道它在坏。
// 这里不改变任何返回值语义（调用方有线上的 `if (done)` 判断，换类型会误判成
//   "有东西要结算"），只保证：真出错时，<DATA_DIR>/faults.jsonl 里有一行。
// ⚠ 本函数自身**绝不能再抛**：连写日志都失败就真的只能认了（那说明整个盘都没了）。
// ⚠ 按天分行 + 超过 512KB 保留后半，避免长期运行把盘塞满。
function __fault(where, err) {
  try {
    const f = path.join(DATA_DIR, 'faults.jsonl');
    let st = null;
    try { st = fs.statSync(f); } catch { st = null; }
    if (st && st.size > 512 * 1024) {
      const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(f, lines.slice(-1000).join('\n') + '\n', 'utf8');
    }
    const e = err || {};
    fs.appendFileSync(f, JSON.stringify({
      at: new Date().toISOString(),
      where,
      err: String(e.message || e).slice(0, 300),
      code: String(e.code || '')
    }) + '\n', 'utf8');
  } catch { /* 连日志都写不了 —— 不再套娃 */ }
}

export const SELF_STATE_DEFAULTS = {
  enabled: true,                      // 总开关（false = 完全回到旧行为）
  sleepAutoMs: 8 * 60 * 60 * 1000,    // 睡着状态最多持续 8 小时（之后当她自己醒了）
  busyAutoMs: 2 * 60 * 60 * 1000,     // "在忙某事"最多持续 2 小时（**未识别事项**的兜底；识别到的事项用 activityDurations）
  awakeGraceMs: 40 * 60 * 1000,       // 说过睡觉后的提醒窗口（这段时间里她不该表现得精神抖擞）
  // WAKE-GROGGY-SPAN（2026-10-21，实锤）：原来是 30 分钟。10-21 16:54:17 哥哥在家庭群
  // 说了一句，桐子/椿花被 FAM-SLEEP-BYPASS 同时叫醒 —— 此后**半小时**里每轮提示词都挂着
  // 「你 N 分钟前刚被叫醒…还有点迷糊，眼睛没睁开全，回话短一点」，同时 typing-rhythm 的
  // justWokenFactor 把每条消息的打字延迟 ×2。实测叫醒后零逗号率：桐子 76%→93%、
  // 椿花 89%→100%、小柚 92%→100%（哥哥当场反馈"说话很别扭、前言不搭后语"）。
  // 真人迷糊一两轮就过去了，半小时是"一直在演刚醒"。8 分钟 = 大约两三个来回，够演完迷糊。
  wakeMentionMs: 8 * 60 * 1000,       // 被喊醒后"迷糊"状态保持多久（原 30 分钟，过长）
  blockGroupRandom: true,             // 睡着时：群里的普通消息（没点名她的）一律不响应
  // ── RECOVERY-PICK（2026-09-18 第一波，Nono："疲惫时不应该只有睡觉这一个选项；
  //    根据人设喜好选恢复行为——看风景/撸猫/玩游戏/洗澡/贴贴/吃好吃的"）──
  // 疲劳 ≥ threshold 且她闲着（awake 且没在忙）→ 每个判定间隔掷一次骰子，
  // 命中就自主选一个恢复行为进 busy（人设权重），做完按数值表结算。
  recovery: {
    enabled: true,
    threshold: 50,                  // 疲劳到这个值才开始想找事做
    chancePerCheck: 0.3,            // 每次判定的选中概率（缓入：不是一累就马上弹）
    checkEveryMs: 10 * 60 * 1000,   // 判定节奏（心跳里做，10 分钟看一次）
    cooldownMs: 90 * 60 * 1000,     // 一件事做完后至少歇这么久再选下一件
    // 人设权重（每机位 config.selfState.recovery.weights 可覆盖；key = 事项词）
    // 权重决定选择概率，不是硬规则。
    weights: {
      '看风景': 1.0, '撸猫': 0.8, '玩游戏': 0.8, '洗澡': 0.9,
      '吃好吃的': 1.0, '和哥哥贴贴': 1.2, '逛街': 0.5
    },
    // 数值结算表（做完一件事后）：疲劳/开心/兴奋的变化量。
    // 「窗边吹风一下午」= 看风景的典型演出（selfStateBlock 的 busy 演化照常跑）。
    effects: {
      '看风景': { fatigue: -20, happy: 3, note: '在窗边/阳台吹风看外面' },
      '撸猫': { fatigue: -10, happy: 6, note: 'rua 猫，被猫踩来踩去' },
      '玩游戏': { fatigue: 5, happy: 8, excited: 8, note: '打两把游戏（越打越精神）' },
      '洗澡': { fatigue: -25, happy: 2, note: '洗个热水澡' },
      '吃好吃的': { fatigue: -10, happy: 8, note: '翻出好吃的边吃边瘫' },
      '和哥哥贴贴': { fatigue: -12, happy: 8, excited: 3, note: '凑到哥哥身边贴着（像被顺毛的猫）' },
      '逛街': { fatigue: -8, happy: 4, note: '自己出去转转' }
    }
  },
  // ── SCHEDULE 作息表（2026-09-19 第二波，Nono：「根据人设制定一份作息表，
  //    不严格执行、作为参考——玩腻了可能突然去洗个澡或睡一小会」）──
  // 人设参考日程：时段 → 候选事项 + 权重。**不是硬规则**：
  //   · 挂在每个触发轮（orchestrator）：她闲着（awake 没在忙）+ 概率命中 →
  //     按当前时段的权重选一件事进 busy（ACTIVITY-CLOCK 接管演化）；
  //   · 「玩腻了突然换事」：已经在忙时，小概率（boredChance）**换一件事做**——
  //     时间对不对得上日程都行（这就是"不严格按作息表"）；
  //   · 和恢复选项池（recovery）共用一套写 busy + activityOf 演化的机制，
  //     只是入口不同：恢复池=疲劳驱动，作息表=时段驱动。
  // 词表可配（config.selfState.schedule 可整体覆盖时段表和权重）。
  schedule: {
    enabled: true,
    chancePerCheck: 0.18,          // 每次判定的选中概率（作息表比疲劳恢复更日常、更密）
    checkEveryMs: 8 * 60 * 1000,   // 判定节奏
    cooldownMs: 50 * 60 * 1000,    // 一件事之后至少歇这么久（比恢复池短：日常事的节奏）
    boredChance: 0.12,             // 已经在忙时"玩腻了换事"的概率
    boredAfterMs: 30 * 60 * 1000,  // 忙了至少这么久才算"玩腻"（刚做 5 分钟就换是抖动）
    // 时段表：[from, to) 小时 → 候选事项 + 权重（key 与 recovery/activities 的事项词对齐，
    // activityOf 靠词表匹配拿到自然时长/收尾/接续）
    // BATH-DAILY（2026-09-20，Nono："作息表里每天都要洗一下澡，刚好就在下午"）：
    // 下午档必含「洗澡」候选；pickScheduled 读 bath 记账——今天没洗 → 洗澡权重
    // ×boost（必选倾向），洗过 → 权重清零（一天一次）。晚上档保留低权重兜底
    //（下午没机会洗的补洗），深夜档不再重复。
    slots: [
      { from: 7, to: 9, what: { '吃好吃的': 1.4, '煮面': 1.6, '刷牙': 1.2 }, note: '刚起来，吃早饭' },
      { from: 9, to: 12, what: { '拼装': 1.2, '撸猫': 1.0, '看风景': 0.8, '收拾': 1.0 }, note: '上午，做点自己喜欢的事' },
      { from: 12, to: 14, what: { '煮面': 1.6, '吃好吃的': 1.3, '午睡': 1.4 }, note: '午饭 + 午休' },
      { from: 14, to: 18, what: { '玩游戏': 1.3, '拼装': 1.1, '逛街': 0.9, '撸猫': 0.9, '洗澡': 1.0 }, note: '下午，玩或出门；到了该洗澡的份就去洗' },
      { from: 18, to: 20, what: { '做饭': 1.5, '吃好吃的': 1.3 }, note: '晚饭时段' },
      { from: 20, to: 23, what: { '玩游戏': 1.2, '洗澡': 0.7, '拼装': 1.0, '看风景': 0.9 }, note: '晚上，休闲（白天没洗到澡的话补一下）' },
      { from: 23, to: 24, what: { '看风景': 1.0, '睡觉': 1.5 }, note: '深夜，准备睡' },
      { from: 0, to: 7, what: { '睡觉': 3.0, '看风景': 0.4 }, note: '该睡了（大概率已在睡）' }
    ],
    // BATH-DAILY：每天一澡的账（self-state.json 的 bath 字段 { lastAt, dayKey }）
    bath: {
      hourFrom: 14,               // 14 点起才算"该洗澡了"（下午澡）
      unwashedBoost: 3.0,         // 今天没洗时洗澡权重的加成倍率（必选倾向）
      washedZero: true            // 洗过 → 权重归零（一天一次）
    },
    // NIGHT-SLEEP-PUSH：深夜 + 疲劳爆表 → 强制去睡（2026-09-30 见 pickScheduled 注释）
    nightPush: {
      enabled: true,
      hourFrom: 23,               // 深夜窗口起点
      morningTo: 6,               // 深夜窗口终点
      fatigueAt: 85,              // 疲劳到这个值以上 → 不看概率骰、直接去睡
      weightBoost: 2              // 没到强制线时，深夜「睡觉」候选的权重加成
    },
    // NIGHT-AWAKE-DEADLINE（2026-10-04）：凌晨硬性就寝线——到点 + 今晚真睡不足
    // minSleptMin + 不是刚被叫醒 → 强制去睡。补 nightPush 的洞：长期熬夜者的疲劳
    // 涨幅被二春削平（≥18h gain 残幅），85 强制线可能整夜够不着（小柚 10-04 通宵
    // 42h、疲劳整夜精确 0 的实锤）。
    awakeDeadline: {
      enabled: true,
      hourFrom: 1,                // 凌晨 1 点起开始硬判
      morningTo: 6,               // 6 点后不硬判（交给晨醒流程）
      // NIGHT-CAP（2026-10-18，Nono："就算是熬夜也要适可而止，1-3 点是熬夜的上限时间"）：
      // 1 点开始催，3 点起是**硬上限**——不管今晚睡没睡过、不管疲劳多少，都不能还在外面活动。
      // 区别：hourFrom 段还要看"今晚真睡够没"（睡过 45 分钟就放过，允许半夜起来活动）；
      // hardFrom 段只看"是不是刚醒"（自然醒/被叫醒 35 分钟内不算违反）。
      hardFrom: 3,
      minSleptMin: 45,            // 今晚（今天 0 点起）真睡达到这个分钟数就放过
      wakeGraceMs: 35 * 60 * 1000 // 刚被叫醒/刚换过状态的宽限（回笼觉前给段夜聊）
    }
  },
  // ── ACTIVITY-CLOCK（2026-09-18，Nono："不用我说这干那——我说我先走了，
  //    她们还泡在水里半天"。独立自主的时间感：每件事有自己的自然时长，
  //    提示词按**经过时间**演化（进行中 → 快好了 → 做完了在干下一件），
  //    busyAutoMs 只兜没识别到的事项。词表可配（config.selfState.activities）。
  //    ── 二调（同日，Nono）："30 分钟太短，最好是一整天内提到的现在还在进行
  //    的行为。如：早上喊了逛街带出去了，一直没回来 = 还在外面逛街，
  //    而且会想着怎么还没回去。"→
  //    · 普通事项的窗口拉长到**当天**（早上说煮面，中午还该记得做过这事，
  //      只是早就完了；翻篇=第二天）；
  //    · **出门类事项单列**：outdoor:true，没有"自然时长"——从出门到她说了
  //      回家的话为止都算"在外面"，越久注入越偏向"惦记着该回去了"。
  // TIME-SENSE（2026-09-25，Nono："上一句说去洗澡下一句就洗好了，正常得洗 40 分钟
  // 且一直在浴室里只能蒙蒙地说话"）：时长表按真实生活拉长——
  // 洗澡 25→40、做饭 30→45、拼装 90→120、玩游戏 60→75、收拾 30→45、吃喝 25→35。
  // 这些时长是"沉浸态"的依据：不到 70% 就是"还在泡着/还在灶前"，不是快好了。
  activities: [
    // ── RHYTHM（2026-10-21 21:1x，Nono："给她们的每天日常排个隐性的时间规定吧，
    //    比如吃饭一般就是半个小时左右就吃完了，让她们知道这个概念而不是必须被规定束缚死"）──
    // 每档多一个 nextMin = **余味时长**：一件事的"正常时长 + 余味"都过去了，
    // 就不再往提示词里塞"你正在干某事 / 你早就干完了"这两句锚（selfStateBlockBase 末段），
    // 状态也随之过期（readSelfState）。不是禁令、不是"到点必须停"——
    // 只是让这件事**自然淡出**：锚没了，下一句聊什么由上下文和她自己决定。
    // 时长本身带 ±20% 的日间抖动（activitySpanMs），免得每顿都精确 30 分钟像机器人。
    // SHORT-EXIT（2026-10-21 21:3x，Nono："时间不是绝对的——玩游戏可能玩一把输了就不想玩了，
    //    差不多也就几分钟"）：每档可选 shortMin / shortChance / shortFinish / shortNext。
    //    掷中"提前收手"这一档时，时长按 shortMin 算，收尾文案也换成"输了就关了"这类。
    { words: '看风景 吹风 窗边 阳台 望着外面', typicalMin: 90, nextMin: 30, finish: '看累了收回视线', next: '在窗边发呆够了，起身活动一下，想到什么就去做', shortMin: 15, shortChance: 0.25, shortFinish: '看了一会儿就收回视线', shortNext: '起身去倒杯水，不看了' },
    { words: '撸猫 猫 猫咪 rua猫', typicalMin: 40, nextMin: 15, finish: '猫跑走了', next: '目送猫走，手还留着揉毛的感觉', shortMin: 8, shortChance: 0.35, shortFinish: '猫一甩尾巴跳走了', shortNext: '手还留着毛感，人已经去干别的了' },
    { words: '玩游戏 游戏 打两把 上号 排位', typicalMin: 75, nextMin: 20, finish: '这把打完', next: '退出游戏瘫一会儿，回味刚才的操作', shortMin: 8, shortChance: 0.45, shortFinish: '这把输了，直接把游戏关了', shortNext: '把手机往旁边一丢，不想玩了' },
    //   ⚠ typicalMin 不能缺：RECOVERY-SETTLE（takeFinishedRecovery）的"做完了"门
    //   就是拿它算的——没有时长 → 逛街（effects −8）永远等不到结算（2026-09-26）。
    { words: '出门 逛街 买菜 取快递 遛 超市 散步 转转 出去玩 去玩 外面玩', typicalMin: 60, outdoor: true, next: '在外面走着，看看街上/店里的东西', returnWords: '回来了 回家 到家 进门 回去啦 落地' },
    // 沐浴沉浸档：40 分钟起步；inBathLike = 期间回话只能是"浴室里蒙蒙的"
    { words: '洗澡 洗头 泡澡 吹头发 淋浴', typicalMin: 40, nextMin: 25, finish: '关水擦身、裹上浴巾擦头发', next: '回房间慢慢擦头发，可能顺手敷个面膜或者瘫一会儿', immersive: true, shortMin: 18, shortChance: 0.18, shortFinish: '冲了个澡就关水出来了', shortNext: '头发随便擦了擦，先回房间' },
    { words: '修 修东西 修好 缝 缝东西 拧 搬凳子 取高处', typicalMin: 60, nextMin: 20, finish: '修好了/缝完最后一针', next: '把工具收进盒子，揉揉手腕歇一会儿', shortMin: 20, shortChance: 0.3, shortFinish: '捣鼓半天没弄好，先放下了', shortNext: '把工具一收，改天再说' },
    // RHYTHM：吃喝从 35 收到 30（Nono 的"吃饭半小时"），收尾写死成"收碗擦桌"——
    // 原来是"瘫着消化"，那句会让她在桌边坐到下一个话题。
    { words: '吃 吃好吃的 零食 宵夜 下午茶 奶茶', typicalMin: 30, nextMin: 15, finish: '吃完把碗收走', next: '把碗端去水池，顺手擦了下桌子', shortMin: 12, shortChance: 0.2, shortFinish: '吃了几口就饱了', shortNext: '把剩下的推到一边，收了碗' },
    { words: '贴贴 贴着 蹭 挨着 靠着 窝在怀里', typicalMin: 30, nextMin: 20, finish: '贴够了（才怪）', next: '赖着不想动，贴人比干什么都恢复', shortMin: 10, shortChance: 0.25, shortFinish: '被一句玩笑话打断了', shortNext: '起身去干别的，还回头看了一眼' },
    { words: '煮面 煮饭 做饭 烧水 泡面 炖 炒菜', typicalMin: 45, nextMin: 10, finish: '关火盛出来', next: '把菜端上桌，坐下开吃', immersive: true, shortMin: 25, shortChance: 0.2, shortFinish: '锅一开就关火了，随便弄点', shortNext: '端上桌，凑合吃' },
    { words: '拼 组装 素组 渗线 打磨 喷漆 水贴', typicalMin: 120, nextMin: 30, finish: '收尾整理桌面', next: '把零件摆好拍照欣赏，或者歇会儿揉揉眼睛', shortMin: 20, shortChance: 0.3, shortFinish: '拼到一半卡住了，先放下', shortNext: '把零件收回盒子，改天再说' },
    { words: '洗衣服 晾衣服 收衣服', typicalMin: 20, nextMin: 10, finish: '晾完/叠好', next: '洗完手倒杯水，歇口气', shortMin: 10, shortChance: 0.2, shortFinish: '晾了一半，先歇会儿', shortNext: '回头再晾剩下的' },
    { words: '收拾 整理 打扫 拖地 扫地', typicalMin: 45, nextMin: 15, finish: '收拾完洗手', next: '看着干净的地方满意一下，坐下歇', shortMin: 15, shortChance: 0.25, shortFinish: '收拾了一半就烦了', shortNext: '把抹布一扔，先歇着' },
    { words: '刷牙 洗脸 卸妆 敷面膜', typicalMin: 15, nextMin: 5, finish: '洗完脸', next: '对着镜子看看自己，然后该干嘛干嘛', shortMin: 6, shortChance: 0.2, shortFinish: '随便洗了把脸就出来了', shortNext: '头发一扎就躺下了' },
    { words: '写 画 剪 赶稿 做视频 学习 看资料', typicalMin: 60, nextMin: 20, finish: '告一段落保存', next: '伸个懒腰揉揉手腕，奖励自己刷会儿手机', shortMin: 25, shortChance: 0.3, shortFinish: '写不下去了，先合上本子', shortNext: '把本子一扣，去刷手机' }
  ]
};

/**
 * RHYTHM（2026-10-21）：一件事的"正常时长"带 ±20% 日间抖动。
 * 同一天、同一句话 → 稳定（多次读取不会跳变）；换一天/换件事 → 变。
 * 目的：不是精确到分钟的作息表，是"这顿饭大概半小时"的体感。
 */
function __rhythmHash01(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100000) / 100000;
}

const __clamp01 = (v) => Math.max(-1, Math.min(1, Number(v) || 0));

/**
 * MOOD-RHYTHM（2026-10-21 21:4x，Nono："不能只看概率，不然有可能重复中奖。
 * 应该根据心情来决定，比如'烦躁'这个情绪就会影响很多事情"）：
 * 把情绪折成一个"耐心刻度" temper ∈ [-1, 1]：
 *   + 烦躁（生气 / 低落 / 累过头） → 更容易半途放下、做的时间更短；
 *   − 心情好（开心 / 兴奋 / 满足） → 更能沉住气，事情做完整、时间更长。
 * 情绪是**连续变化**的，所以不会像纯掷骰那样"同一件事连着中奖"：
 * 烦躁的时候一整天都容易撒手，缓过来就自然恢复——这是"状态"不是"抽奖"。
 * 直接读 mood.json（不 import mood-chain：那边反向依赖 self-state，会成环）。
 */
let __moodSnapCache = { at: 0, val: null };
export function readMoodSnapshot() {
  const now = Date.now();
  if (__moodSnapCache.val && now - __moodSnapCache.at < 3000) return __moodSnapCache.val;
  const num = (v) => Math.max(0, Math.min(100, Number(v) || 0));
  let val = { angry: 0, jealous: 0, happy: 0, sad: 0, excited: 0, depress: 0, fatigue: 0, satisfaction: 0 };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mood.json'), 'utf8').replace(/^\uFEFF/, ''));
    const lv = (k) => num(j?.moods?.[k]?.level);
    val = {
      angry: lv('angry'),
      jealous: lv('jealous'),
      happy: lv('happy'),
      sad: lv('sad'),
      excited: lv('excited'),
      depress: num(j?.depress?.value),
      fatigue: num(j?.fatigue?.value),
      satisfaction: num(j?.satisfaction?.value)
    };
  } catch { /* 没有 mood.json（新机位/临时目录）→ 中性 */ }
  __moodSnapCache = { at: now, val };
  return val;
}

/** 情绪 → 耐心刻度。-1 = 很沉得住气，+1 = 很烦躁（做啥都想撂下）。 */
export function moodTemper(mood) {
  const m = mood || readMoodSnapshot();
  const angry = (Number(m.angry) || 0) * 1.0;
  const sad = (Number(m.sad) || 0) * 0.5 + Math.max(0, (Number(m.depress) || 0) - 20) * 0.4;
  const tired = Math.max(0, (Number(m.fatigue) || 0) - 55) * 0.7;
  const good = (Number(m.happy) || 0) * 0.6 + (Number(m.excited) || 0) * 0.3
    + Math.min(20, Number(m.satisfaction) || 0);
  return Math.round(__clamp01((angry + sad + tired - good) / 100) * 100) / 100;
}

/**
 * RHYTHM-PLAN（2026-10-21 21:3x，Nono："她们执行事件的话时间不是绝对的，比如玩游戏
 * 可能玩一把输了就不想玩了，差不多也就几分钟"）：
 * 每件事先定"会不会提前收手"——
 *   · 不会 → 正常时长（±20% 抖动）+ 余味；
 *   · 会   → 只做 shortMin 左右（±20%），收尾文案换成"输了就关了/猫跑了/修不好先放着"。
 * 决定因素按 Nono 的口径：**情绪主导，骰子只做微调**——
 *   temper ≥ 0.6（很烦躁）→ 有 short 档的事项直接判定提前收手，不再看骰子；
 *   temper ≤ -0.45（心情很好）→ 不提前收手，让它做完整；
 *   中间地带 → 基础概率 + 情绪偏移，骰子只决定这一次。
 */
export function activityPlan(ac, what = '', now = Date.now(), mood = null) {
  const baseMin = Math.max(3, Number(ac?.typicalMin) || 0);
  if (!baseMin) return null;
  const seed = `${socialDayKey(now)}|${String(what || '')}|${String(ac?.word || '')}`;
  const rSpan = __rhythmHash01(seed);
  const rQuit = __rhythmHash01(seed + '|quit');
  const temper = moodTemper(mood);
  const baseChance = Math.max(0, Math.min(1, Number(ac?.shortChance) || 0));
  const shortMin = Math.max(1, Number(ac?.shortMin) || 0);
  const canShort = baseChance > 0 && shortMin > 0;
  const chance = Math.max(0, Math.min(0.92, baseChance + temper * 0.45));
  let early = false;
  if (canShort) {
    if (temper >= 0.6) early = true;                 // 烦躁：这段就是做不下去
    else if (temper <= -0.45) early = false;         // 心情好：沉得住气
    else early = rQuit < chance;
  }
  // 烦躁时整体缩短（最多 ×0.78），心情好时拉长（最多 ×1.22）
  const moodFactor = 1 - temper * 0.22;
  const spanMin = (early ? shortMin * (0.85 + rSpan * 0.4) : baseMin * (0.85 + rSpan * 0.35)) * moodFactor;
  const spanMs = Math.round(spanMin * 60000);
  const nextMin = early
    ? Math.min(Math.max(0, Number(ac?.nextMin) || 0), 10)
    : Math.max(0, Number(ac?.nextMin) || 0);
  return {
    early,
    temper,
    spanMs,
    spanMin: Math.max(1, Math.round(spanMin)),
    nextMin,
    finish: String((early ? ac?.shortFinish : '') || ac?.finish || '收了'),
    next: String((early ? ac?.shortNext : '') || ac?.next || '歇一会儿'),
    chainMs: spanMs + nextMin * 60000
  };
}

export function activitySpanMs(ac, what = '', now = Date.now(), mood = null) {
  const p = activityPlan(ac, what, now, mood);
  return p ? p.spanMs : 0;
}

/** RHYTHM：整条链的时长 = 正常时长（或提前收手）+ 余味。过了这条线，这件事就算"过去了"。 */
export function activityChainMs(ac, what = '', now = Date.now(), mood = null) {
  const p = activityPlan(ac, what, now, mood);
  return p ? p.chainMs : 0;
}

const STATE_FILE = 'self-state.json';

export function selfStatePath() {
  return path.join(DATA_DIR, STATE_FILE);
}

let __lastGoodSelfFile = null;   // 上次成功读到的账本快照（读失败时兜底，绝不让睡觉闸静默敞开）
let __snapshotLastWriteAt = 0;
const SELF_SNAPSHOT_FILE = 'self-state.snapshot.json';
function __waitMs(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持就无延迟重试 */ } }

/** 快照落盘（≤5 分钟一写）：只留内存快照的话，重启后第一场读写竞态兜底仍是空的
 *  （readSelfStateFile 撞 4 次 EPERM/EBUSY + 内存快照 null → null → awake 兜底，
 *  睡觉闸等于敞开）。盘上快照让"刚重启 + 读失败"也有账可退。 */
function __writeSelfSnapshot(j, now = Date.now()) {
  try {
    if (now - __snapshotLastWriteAt < 5 * 60 * 1000) return;
    __snapshotLastWriteAt = now;
    const p = path.join(DATA_DIR, SELF_SNAPSHOT_FILE);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, p);
  } catch { /* 快照写不了就算了，内存快照还在 */ }
}

/** 读账本原始文件：撞上写入方 rename（Windows EPERM/EBUSY）先重试，仍失败退回快照链：
 *  内存快照 → 盘上快照 → null。 */
function readSelfStateFile() {
  for (let i = 0; i < 4; i++) {
    try {
      const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
      __lastGoodSelfFile = j;
      __writeSelfSnapshot(j);
      return j;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;   // 没文件 = 从没写过 → 走 awake 兜底
      __waitMs(30);
    }
  }
  // SLEEP-GATE-LEAK-FIX（2026-10-03）：读失败绝不能当"没账"——原来的 awake 兜底等于把
  // sleepGate 静默打开（实锤：小柚 23:36 睡下后 23:58/00:01/00:02 三次在群里开口，
  // 账本里 status 始终是 sleeping）。
  // SLEEP-GATE-ROOT-FIX（2026-10-04，Nono"全修了"）：兜底链补到盘上快照 + 全程响亮日志。
  //   （椿花 10-04 凌晨实锤：status=sleeping 整晚，消息触发的轮次全数放行——
  //    orchestrator 那道闸整段包在静默 catch 里，异常=无声跳过；这里把读失败也喊出来。）
  if (!__lastGoodSelfFile) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, SELF_SNAPSHOT_FILE), 'utf8').replace(/^\uFEFF/, ''));
      if (j && typeof j === 'object') {
        __lastGoodSelfFile = j;
        console.log('[self-state] ⚠ self-state.json 连续 4 次读失败且内存快照为空 → 用盘上快照兜底（' + SELF_SNAPSHOT_FILE + '）');
        return j;
      }
    } catch { /* 盘上快照也没有 */ }
    console.log('[self-state] ⚠⚠ self-state.json 读失败且无任何快照 → 本轮按 awake 兜底（这轮睡觉闸是敞开的，请查盘/权限）');
  } else {
    console.log('[self-state] ⚠ self-state.json 读失败 → 用内存快照兜底（快照时的状态继续生效，睡觉闸不开）');
  }
  return __lastGoodSelfFile;
}

/** 读状态（坏文件/没文件 → awake 兜底）。带自动衰减。 */
export function readSelfState(now = Date.now()) {
  const c = SELF_STATE_DEFAULTS;
  try {
    const j = readSelfStateFile();
    if (!j) return { status: 'awake', what: '', at: 0 };
    const s = j?.self || j;
    if (!s || typeof s !== 'object' || !s.status) return { status: 'awake', what: '', at: 0 };
    const at = Number(s.at) || 0;
    // ACTIVITY-CLOCK：已识别事项的 busy 不按 busyAutoMs 过期——
    // 当天内保留（普通事项的做完态/出门类的在外态），隔天翻篇。
    // 出门类（outdoor）当天永不过期（人还在外面）；普通事项上限 = max(busyAutoMs, 时长×3)。
    let autoMs = s.status === 'sleeping' ? c.sleepAutoMs : (s.status === 'busy' ? c.busyAutoMs : 0);
    if (s.status === 'busy') {
      const ac = activityOf(String(s.what || ''), c);
      if (ac?.outdoor) {
        autoMs = 24 * 60 * 60 * 1000;   // 出门：当天之内都算在外
      } else if (ac) {
        // RHYTHM（2026-10-21）：识别到的事按"正常时长 + 余味 + 15 分钟缓冲"过期，
        // 不再挂到当天结束。原来这里写的是 max(busyAutoMs, 20h) ——
        // 于是"做饭（端着吃的…）"能从傍晚一路挂到半夜（10-21 家群 18:51→20:12 实锤），
        // 面板和姊妹状态一直显示她还在饭桌边。现在：这顿饭吃完收碗，状态就该翻篇。
        const chain = activityChainMs(ac, String(s.what || ''), at || now);
        autoMs = Math.max(30 * 60000, chain + 15 * 60000);
      }
    }
    if (autoMs && at && now - at > autoMs) {
      // SLEEP-TICK-STALE-FIX（2026-10-03）：自然醒也结算心跳账——原先这条 8h 档不 settle，
      // 陈账滚进下次入睡（startSleepTick 见"已在睡"就复用旧账），桐子 deepMs 累到 45h 实锤。
      try { settleSleepTick(now); } catch { /* 结算失败不影响醒 */ }
      return { status: 'awake', what: '', at: 0 };   // 自然醒
    }
    // NAP-AUTO-WAKE（2026-09-19 二调）：午睡带 wakeAt（now + napMs）——
    // 到点自动醒（readSelfState 现算，不靠外部定时器）：醒后保留"刚醒"痕迹。
    const wakeAt = Number(s.wakeAt) || 0;
    if (s.status === 'sleeping' && wakeAt && now >= wakeAt) {
      // SLEEP-TICK：自然醒（午睡到点）→ 结算睡醒缓存再回 awake
      try { settleSleepTick(now); } catch { /* 结算失败不影响醒 */ }
      // FATIGUE-WAKE-FIX（2026-09-24）：自然醒也结算疲劳恢复（与 markWoken 同款，见那边注释）
      try { import('./mood-chain.js').then((mc) => mc.markFatigueSleep(false, now)).catch(() => {}); } catch { /* 失败不影响醒 */ }
      return { status: 'awake', what: '午睡醒了', at: wakeAt, wakeAt: 0 };
    }
    // MORNING-WAKE（2026-09-29，Nono："睡醒会在家庭群报早安顺着话题聊"）：
    // 整觉自然醒（没有 wakeAt 的夜觉，睡满 sleepAutoMs 前提是有人来问才会触发——
    // 这里的职责是**记账**：把"今天已自然醒"落进 morningWake 字段 + 落盘，
    // 供 orchestrator 的 proactive 循环读到后给她排一次"早安主动轮"。
    // 睡满 8h 的自然醒本来就走上面 autoMs 分支，但那条不落盘——这里补：
    if (s.status === 'sleeping' && !wakeAt && at && now - at > 6 * 60 * 60 * 1000) {
      // SOCIAL-DAY：自然醒记账也走社会日——凌晨 4 点睡到 10 点算"今天第一次醒"，
      // 但 0:30 才睡 7 点醒的夜猫子局不把 7 点算成新的一天起点前翻日（<5 点归前日）。
      const dayKey = socialDayKey(now);
      try {
        const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
        if (String(j?.morningWake?.dayKey || '') !== dayKey) {
          j.morningWake = { dayKey, at: now, greeted: false };
          const tmp = `${selfStatePath()}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
          fs.renameSync(tmp, selfStatePath());
        }
      } catch { /* 记账失败不影响醒 */ }
      try { settleSleepTick(now); } catch { /* 结算失败不影响醒 */ }
      return { status: 'awake', what: '', at: 0 };
    }
    const out = { status: String(s.status), what: String(s.what || ''), at };
    if (s.chatKeyOf) out.chatKeyOf = String(s.chatKeyOf);
    if (s.wakeAt) out.wakeAt = Number(s.wakeAt) || 0;
    return out;
  } catch {
    return { status: 'awake', what: '', at: 0 };
  }
}

/** 写状态（原子写，失败静默——状态丢了顶多回到旧行为）。 */
export function writeSelfState(next) {
  try {
    const file = selfStatePath();
    const tmp = `${file}.tmp`;
    // ⚠ 这个文件是**多个模块共用的账本**（self / bath / sleepTick …），
    //    writeBathState、startSleepTick 都往同一份文件里挂字段。
    //    原先这里写的是 `{ self: next, updatedAt }` —— 整份重建，
    //    等于每写一次就把别人的账抹掉一次。
    //    实测后果：19:22 她们说「去洗澡」，澡账（writeBathState）确实记上了，
    //    但她的 status 每说一句话就更新一次 → 任意一次 writeSelfState 就把
    //    bath 冲成不存在 → 面板永远显示"今天没洗"，`bathWashedBlock` 那段
    //    "今天已经洗过了"的记忆锚也永远注入不进去（正是 Nono 反馈的现象）。
    //    sleepTick 同理（睡眠分期账也在被默默抹掉）。
    //    所以必须读-改-写，保留文件里已有的其它字段。
    let j = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) j = raw;
    } catch { /* 首次写 / 文件坏了 → 从空对象开始 */ }
    fs.writeFileSync(tmp, JSON.stringify({ ...j, self: next, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// ── 词表（观察她自己的发言 → 判状态）────────────────────────────────────
// 判"去睡觉"：要出现睡的**意图**词，且不是在说别人/过去的事。
//
// ⚠ 误判事故（2026-09-16 实锤，双机位全锁死）：
//   「昨晚说好抱着睡的，结果我靠着靠着自己睡着了」——早安寒暄，提的是**昨晚**的事
//   「魂还在被窝里没爬出来」——被窝当比喻，人明明在说话
//   旧词表只看"出现没出现"，这两句都被判成 sleeping → sleepGate 拦掉所有消息，
//   表现成"机器人完全不回消息了"。教训：**提到睡觉 ≠ 现在要去睡**。
//
// 修法（三层收紧）：
//   ① 过去时排除：带"昨晚/昨天/前天/刚/早上醒来时/之前"等时间状语的句子，
//      说的是回忆，不是现在的意图；
//   ② "自己睡着了"句式排除：叙述"（当时/结果）睡着了"是回顾，前面必有上文；
//   ③ 只认**现在时的宣告**：晚安 / 我先睡了 / 困了想去睡 / 去被窝了 这类，
//      句子里不能出现"吗/吧/呢"的疑问/反问（"昨晚睡得好吗"不是宣告）。
const SLEEP_PAST_RE = /(昨晚|昨夜|昨天|前天|大前天|早[上晨]?醒来|刚才|之前|上次|那(时|次)|真舒服|真香|好舒服)/;
const SLEEP_STORY_RE = /(自己?睡着了|就睡着了|居然睡着|不知不觉.*睡)/;   // 叙述过去发生的睡着
// 现在时宣告必须在**第一分句**（她自己那半句）：拿第一个逗号/句号前的部分判 sleep，
// 后半句是"劝对方"的客套（"你也早点休息"），不该反过来否掉她自己的睡意。
const firstClause = (t) => String(t).split(/[,，。！？!?\n]/)[0] || '';
// STRONG：明确的**自身**睡意宣告（我先睡了 / 要去睡觉 / 晚安 / 困死了 / 钻进被窝）—— 命中即算。
const SLEEP_STRONG_RE = /(我[^，。！？,!?\s]{0,4}睡|去睡|想睡|要睡|得睡|该睡|晚安|困(?:死了|得不行|到不行)|(?:钻|爬|缩|躲)进?被窝|睡去|呼呼)/;
// WEAK：只提到"睡觉"这件事，主语不明确 —— 可能是说**别人**。
//   ⚠️ 误判事故（2026-09-16 第二起，桐子 data-2 整个上午消失）：
//   她 10:19 在群里说了句「一大早就排队睡觉，这群是宿舍吗」= 吐槽**别人**睡觉，
//   旧 SLEEP_RE 直接命中"睡觉" → 全局状态写成 sleeping → sleepGate 拦掉她所有消息，
//   连"吃醋插一脚"的主动唤醒也被静默吞掉（orchestrator：主动机会跳过）。
//   表现：另一个号（小柚）聊得热火朝天，桐子一个字都没有，日志里只留一行误判。
//   → WEAK 必须再过一道"主语是不是别人"的排除。
const SLEEP_WEAK_RE = /睡(?:一?会|个?觉|一觉)/;
// 全句里出现这些 = 说的是别人/群体在睡（宿舍、这群、排队睡、哄睡…），不是她自己要睡。
const SLEEP_OTHER_RE = /(你们|他俩|他们|她们|大家|这群|群里|宿舍|别人|一个个|排队睡|都在睡|都去睡|哄睡|催(?:人)?睡|劝睡|谁(?:都|也)?睡|睡(?:什么|啥)睡)/;
const SLEEP_NEG_RE = /(别睡|不睡|快起|叫醒|喊醒|吵醒|醒了|没睡|睡(?:得好|得好吗|得咋样|了没有|了么|\?)|你的睡|你睡|你先|快去睡|早点睡|你也(?:早点)?(?:休息|睡))/;
// 判"正在忙某事"：她说出自己在干什么（我去X/我在X/我打算X），
// 动作部分到标点或句尾为止（lookahead，不吞标点）
const BUSY_RE = /(?:我在|我要去|我打算|我来|我去)([^，。！？,!?~～\s]{1,20}?)(?=了\b|啦\b|咯\b|~|～|，|。|！|？|,|!|\?|$)/;
const BUSY_ACTION_RE = /^[\s]*[（(]/;   // 以括号动作开头 = 正在做某事

/**
 * 「这段文字像不像一个活动」——**唯一出处**。
 *  ① 写状态时用（`stateFromSelfText` 的门）：她的话尾被抓成 what 之前先过这一关；
 *  ② 显示端用（面板"此刻在干什么"）：陈旧的 what 痕迹/整句话不该当活动展示。
 *
 * 实锤病灶（2026-09-25，Nono 在控制台「此刻作息」看到 `的呀` `这儿呢`）：
 * BUSY_RE 把她句子里的**话尾**当活动抓走了，`activityOf` 认不出 → 面板显示话尾、
 * 后续还走 busyAutoMs 兜底注入莫名其妙的状态。另一头，睡觉分支会把**整句话**
 * （「困死了…你们账慢慢算，我先趴着。」）塞进 what，面板把它当"此刻在干什么"显示。
 *
 * @param {string} what 候选文本（活动短语，不是整句话）
 * @param {object|null} cfg selfState 段（用它的 activities 覆盖表；不传就用内置表）
 */
export function looksLikeActivity(what, cfg = null) {
  const w = String(what ?? '').trim();
  if (w.length < 2) return false;
  if (/睡/.test(w)) return false;                       // 睡觉走 sleeping 分支，不算 busy 活动
  if (activityOf(w, cfg)) return true;                  // 命中活动词表
  // 词表没登记但以活动动词开头（她自己造的活动）——与 BUSY_RE 同口径
  // （2026-09-29 插件体检补：「热」——"我去热个汤"被判 null，verify-self-state 实锤；
  //   加 温：热牛奶/温牛奶同款。其余动词不动。）
  return /^(看|拼|玩|洗|做|煮|烧|热|温|修|缝|收拾|打扫|整理|吃|喝|贴|撸|喂|逛|买|写|画|剪|学|刷|搬|晾|拖|擦)/.test(w);
}

/**
 * 观察她**自己发出**的一条消息，返回要写的新状态（null = 不变）。
 * 只看明示的意图：说"睡觉/困了"→ sleeping；说"我在干X"→ busy（仅当当前 awake，
 * 免得睡觉中随口一句"我去倒杯水"就把睡覆盖成忙）。
 */
export function stateFromSelfText(text, now = Date.now(), cfg = null) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  // 三层排除都过了、且命中现在时宣告 → 才是真·要睡了。
  // NEG/PAST/STORY 只看**第一分句**：后半句是客套或回忆补充，
  // 不该否掉她前半句的睡意，也不该把客套误判成她的意图。
  const c0 = firstClause(t);
  // SLEEP-SUBJECT-FIX（2026-10-03，实锤：桐子 23:43「困了就去睡啊，还特地跟我报一句」
  // ——明明是调侃**哥哥**去睡，无主语的"去睡/该睡"被 STRONG 命中 → 把她自己判成 sleeping，
  // 之后整晚私聊全靠漏洞放行）。动词型 STRONG 必须 c0 里带自称（我/人家/姐）才算她自己；
  // "晚安/钻被窝/呼呼"这类默认自身的保留。判漏的代价只是她晚睡一会（作息表兜底），
  // 判错的代价是整晚被 sleepGate 吞消息——宁漏勿错。
  // PRO-DROP-SLEEP（2026-10-16 修 ⑭d，verify-fatigue 唯一红灯）：『困死了，睡了』——
  // 第一分句只有困意、第二分句是**省略主语的完成体宣告**（(我)睡了）。中文主语脱落
  // 是常态，完成体『睡了/先睡了』几乎只能是说自己；旧 SUBJECT-FIX 只查 c0 自称，
  // 把这种两段式误吞成 null（夜窗凌晨她真去睡了却被判"没睡"）。补一条带闸的
  // 主语脱落分支：全句无他人主语、非疑问句才认。旧案『困了就去睡啊』是祈使体
  // "去睡"不是完成体"睡了"，仍走不进本分支——宁漏勿错原则不变。
  // SELF-REF-WIDE（2026-10-29）：**带自称的睡意宣告不一定在第一分句**。实锤：
  // 「唔…困死了，我趴你这睡一会…（往你怀里蹭）」第一分句只有困意，自称和"睡"都在
  // 第二分句 —— 旧版只看 c0，整句判 null：她明说自己要睡了，账本却还挂在 awake。
  // 补一条"全句里自称紧挨着睡"（我…睡，中间 ≤4 个字）的并列命中；c0 的
  // SLEEP_NEG_RE / SLEEP_OTHER_RE 照旧兜底，所以「困了就去睡啊」这类劝别人的仍不认。
  const selfSleepAnywhere = /(?:我|人家|本姐)[^，。！？,!?\s]{0,4}睡/.test(t);
  const strong = (SLEEP_STRONG_RE.test(c0) || selfSleepAnywhere)
    && (/(我|人家|本姐)/.test(c0)
        || (selfSleepAnywhere && !SLEEP_OTHER_RE.test(t))
        || /晚安|(?:钻|爬|缩|躲)进?被窝|呼呼/.test(c0)
        || (/睡了/.test(t)
            && !/(哥哥|姐姐|妹妹|弟弟|你们|他们|她们|大家|他俩|他俩|别人|谁(?:都|也)?)/.test(t)
            && !/[？?]/.test(t)));
  const weak = SLEEP_WEAK_RE.test(c0) && !SLEEP_OTHER_RE.test(c0);
  const isSleep = (strong || weak)
    && !SLEEP_NEG_RE.test(c0)
    && !SLEEP_PAST_RE.test(c0)
    && !SLEEP_STORY_RE.test(t)
    // SLEEP-SOFT（2026-09-25，Nono："她说别人睡了怎么自己睡着了"）：
    // 「困得眼睛都睁不开」「摸到我睡着」这类是**困意描述/让步状语**，不是"我要去睡了"
    // 的宣告——夜窗里被 STRONG 命中就直接 sleeping，下一秒人还坐在哥哥旁边却被
    // sleepGate 静默吞掉（实锤：桐子 22:10「那就摸到我睡着。手别停。」→ 22:13 判睡
    // 消失，哥哥说"桐子她睡着了"其实是被系统吞的）。两条软排除：
    //   · 困得快栽/困得睁不开/困得不行 = 撑着呢（还在说话！）→ 不判睡；
    //   · 「到/等/直到…睡着」= 未来时让步（摸到我睡着/哄到我睡着）→ 不判睡。
    && !/困得?(?:快|都|要|眼睛|睁不开|栽|不行)/.test(c0)
    && !/(?:到|直到|等)[^，。！？]{0,6}我[^，。！？]{0,3}睡着/.test(c0);
  if (isSleep) {
    // ── DAY-SLEEP-GATE（2026-09-19 二调，Nono："白天累了不会睡觉，顶多中午
    //    小睡一会"）：白天的睡意宣告不进 sleeping——
    //      · 夜窗（21:00-次日 06:00）→ 正常睡（整觉）；
    //      · 午休窗（12:00-15:00）→ 小睡（nap=true，self-state 带 wakeAt 自动醒）；
    //      · 其余时段 → 不睡：改判"困但找事做"——不写 sleeping（她还会回消息），
    //        状态回落为 null（保留原有 what 痕迹），提示词层由 fatigueBlock
    //        注入"累了找点事缓一缓，别去睡觉"。
    const hour = new Date(now).getHours();
    const fc = (cfg?.selfState?.fatigue) || (cfg?.moodChain?.fatigue) || {};
    const nightFrom = Number(fc.nightFrom ?? 21);
    const morningTo = Number(fc.morningTo ?? 6);
    const noonFrom = Number(fc.noonFrom ?? 12);
    const noonTo = Number(fc.noonTo ?? 15);
    const inNight = hour >= nightFrom || hour < morningTo;
    const inNoon = hour >= noonFrom && hour < noonTo;
    if (inNight) { startSleepTick(now); return { status: 'sleeping', what: t.slice(0, 60), at: now }; }
    if (inNoon) {
      // 午睡：45 分钟后自动醒（wakeAt = now + napMs）
      const napMs = Number(fc.napMs ?? 45 * 60000);
      startSleepTick(now);
      return { status: 'sleeping', what: '午后小睡', at: now, wakeAt: now + napMs };
    }
    // 白天的睡意 → 不判睡（话照说、事照做，fatigueBlock 教她"别去睡觉"）
    return null;
  }
  // 提到睡但被排除 → 不判 busy，也绝不判睡（原文的两层语义保留，只是"被排除"现在还包括"说的是别人"）
  if (SLEEP_STRONG_RE.test(t) || SLEEP_WEAK_RE.test(t)) return null;
  // BATH-COMMAND（2026-09-20，Nono："用户指定去洗澡等娱乐项目的时候可以去执行"）：
  // 她说「（哥哥叫我去洗澡，）我去洗澡/去泡澡」这类宣告照常走 BUSY_RE；
  // 哥哥的直接指令由 orchestrator 入口观察（见 bathCommandFromText）。
  const m = BUSY_RE.exec(t);
  if (m) {
    const act = m[1].trim();
    // TIME-SENSE-BUSY-GATE（2026-09-25，体检发现）：BUSY_RE 抓到的"活动"必须
    // 真的像个活动（见 looksLikeActivity —— 与显示端共用同一个判据），
    // 否则当语气词垃圾丢掉。实锤病灶：self-state 出现过 what=「的呀」「这儿呢」。
    if (looksLikeActivity(act, cfg?.selfState)) return { status: 'busy', what: act.slice(0, 40), at: now };
  }
  return null;
}

// ═══ BATH-DAILY 每日一澡（2026-09-20，Nono："作息表每天都要洗澡，刚好在下午；
//       下午累了可以去洗个澡（减中高部分疲惫）；哥哥指定也可以执行；
//       两位一起泡澡减得更多还加很多亲密值"）═══
// 账本：self-state.json 的 bath 字段 { lastAt, dayKey, withSister }（一天一次）。
const BATH_START_RE = /(去洗(?:个)?(?:澡|头)|去泡(?:个)?澡|洗(?:个)?澡去|泡(?:个)?澡去|我(?:去|要)(?:洗|泡)(?:澡|头|个澡)|沐浴)/;
const BATH_DONE_RE = /(洗完|洗好了|泡完|泡好了|擦(?:头发|身体|干)|吹(?:头发|干)|出来了|(?:洗|泡)得(?:差不多|舒(?:服|坦)))/;
const BATH_SISTER_RE = /(和|跟|陪|约)[^，。！？,!?]{0,8}(一起)?(?:泡澡|洗澡|搓澡)|(一起)(?:泡澡|洗澡)|姐妹澡|两个人?泡/;

/** 读洗澡账本（坏档 = 没洗过）。
 *  SOCIAL-DAY（2026-09-30）：跨天线改用社会日——凌晨（<5 点）仍算前一天的账，
 *  23:40 洗的澡不会在 0 点后被判成"今天没洗"。 */
export function readBathState(now = Date.now()) {
  try {
    const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
    const b = j?.bath || {};
    const dayKey = socialDayKey(now);
    const washedToday = String(b.dayKey || '') === dayKey && Number(b.lastAt) > 0;
    return {
      washedToday,
      lastAt: Number(b.lastAt) || 0,
      // BATH-DONE-AT（2026-10-29）：lastAt 是**开洗**时间，doneAt 是**洗完**时间。
      // 老账没有 doneAt（undefined→0），bathWashedBlock 会按自然时长推算。
      doneAt: Number(b.doneAt) || 0,
      withSister: b.withSister === true
    };
  } catch { return { washedToday: false, lastAt: 0, doneAt: 0, withSister: false }; }
}

/**
 * 快修波③（2026-09-21，想法3 行14："她们洗过澡后老是会忘记自己已经洗过澡"）：
 * 洗完后的 washedFreshMs（默认 2.5h）窗口内注入"今天已经洗过了"的记忆锚——
 * 防止模型忘了这茬又去洗一次 / 说"还没洗"。过期不注入（久了不用一直念）。
 * 数据源就是 bath 账本（BATH-DAILY），不另立账。
 */
export const BATH_WASHED_DEFAULTS = {
  enabled: true,
  washedFreshMs: 150 * 60 * 1000,   // 洗完 2.5 小时内都算"刚洗过"
  // BATH-DEADLINE（2026-10-18，Nono："她们三怎么还没洗澡，每天 18-20 点必须洗干净，
  // 不然疲劳值会爆，也可以根据喜好早上/下午洗"）：
  // 原来"今天没洗"只影响**候选权重**（×3），选不选还要过概率骰（chancePerCheck 0.18）
  // ——实测三台 10-18 全天没洗（小柚停在 10-17 18:41、桐子停在 10-16 15:03、
  // 椿花停在 10-17 16:54）。规则写在代码里，但从没真正逼过谁。
  // 这里补：18:00 起还没洗 → 权重抬到 deadlineBoost 且**跳过骰子**（必选）。
  deadlineHour: 18,
  deadlineBoost: 12
};

/** 洗后记忆锚注入块（prompt.js【此刻状态】用）：刚洗过 → 一行"今天已洗"。 */
export function bathWashedBlock(cfg = null, now = Date.now()) {
  const c = { ...BATH_WASHED_DEFAULTS, ...((cfg?.selfState?.bathWashed) || {}) };
  if (c.enabled === false) return null;
  try {
    const b = readBathState(now);
    if (!b.washedToday || !b.lastAt) return null;
    // BATH-DONE-AT（2026-10-29）：lastAt 是**开洗**的那一刻，不是洗完。
    // 原来直接拿 lastAt 说"N 分钟前洗的"——19:18 刚说"我去洗澡"，19:22 提示词就写
    // "3 分钟前洗的"，她当然只能说"我洗完了"，可人还在浴室里。现在只有**洗完**
    // 才念这句：有 doneAt 用 doneAt；老账没有 → 按洗澡自然时长（40 分钟）推算。
    const bathAc = activityOf('洗澡', cfg);
    const typicalMs = (Number(bathAc?.typicalMin) || 40) * 60000;
    const doneAt = b.doneAt || (b.lastAt + typicalMs);
    const since = now - doneAt;
    if (since < 0 || since > Number(c.washedFreshMs)) return null;
    const min = Math.max(1, Math.round(since / 60000));
    return `【自身状态·洗澡记忆】你今天已经洗过澡了（${min < 60 ? min + ' 分钟前' : Math.round(min / 60) + ' 小时前'}洗的${b.withSister ? '，还是和姊妹一起泡的' : ''}）——头发可能还有点潮、身上是沐浴露的味道。别再说自己没洗、也别再洗一次（一天一次）。聊到相关话题时自然带出这个记忆就好，别主动汇报。`;
  } catch { return null; }
}

/**
 * 记下"洗完"的时刻（BATH-DONE-AT）。settleBath 只算数值，不落账；
 * 这个函数补上完成时间，供 bathWashedBlock 说人话。
 */
export function markBathDone({ now = Date.now() } = {}) {
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const b = j?.bath || {};
    if (String(b.dayKey || '') !== socialDayKey(now) || !(Number(b.lastAt) > 0)) return false;
    j.bath = { ...b, doneAt: now };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

/**
 * BATH-STATE-STALE（2026-10-29，家庭群实锤）：澡已经洗过了，`what` 里却还挂着
 * 「洗澡（到点了还没洗——去洗个热水澡）」。
 *
 * 病灶链：18:02 作息表写 busy「洗澡（到点了还没洗…）」→ 19:18 她真的说了
 * 「那我先去洗澡啦」，writeBathState 只记澡账、**不动 self** → 19:22 markWoken
 * 把旧 what 原样抄进 wakeAt → 同一份提示词里同时出现
 * 「刚被叫醒（之前：洗澡（到点了还没洗——去洗个热水澡））」和
 * 「你今天已经洗过澡了（3 分钟前洗的）」——两句互相打脸，她只能乱猜自己洗没洗。
 *
 * 修：澡账已落地的当天，凡带"还没洗"的 what 都降级成中性的「洗澡」。
 * 不删记忆、不改人设，只把一句**已经不成立的旧话**换掉。
 */
function sanitizeBathWhat(what, now = Date.now()) {
  const w = String(what || '');
  if (!w || !/还没洗/.test(w)) return w;
  try {
    if (readBathState(now).washedToday) return '洗澡';
  } catch { /* 账读不到就保留原样 */ }
  return w;
}

/** 记一笔澡（一天一次的账本；withSister = 双人泡澡）。 */
export function writeBathState({ withSister = false, now = Date.now() } = {}) {
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const wasWashed = String(j?.bath?.dayKey || '') === socialDayKey(now) && Number(j?.bath?.lastAt) > 0;
    j.bath = { lastAt: now, dayKey: socialDayKey(now), withSister: withSister === true };
    // BATH-STATE-SYNC：她说"我去洗澡"的这一刻，self 里那句"到点了还没洗"就已经作废。
    // 把 busy 的洗澡状态改成真正进行中的「洗澡」，at 用开洗时间——活动时钟从这一刻
    // 开始算（原来从"被作息表安排"那刻算，会出现"已经洗了 80 分钟"的鬼话）。
    // 她本来在忙别的（煮东西/看书）也一样：人都进浴室了，手边那件事就是停下了。
    const cur = j?.self;
    if (!wasWashed && cur && typeof cur === 'object' && cur.status !== 'sleeping') {
      j.self = { ...cur, status: 'busy', what: '洗澡', at: now, wakeAt: 0 };
    }
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

/** 她的发言命中「去洗澡」宣告吗（进行时）。 */
export function bathStartFromSelfText(text) {
  const t = String(text ?? '');
  if (!t) return false;
  if (!BATH_START_RE.test(t)) return false;
  return !BATH_DONE_RE.test(t);   // 「洗完了」是完成时不是开始
}

/** 她的发言命中「洗完了」吗（完成时 → 结算）。 */
export function bathDoneFromSelfText(text) {
  return BATH_DONE_RE.test(String(text ?? ''));
}

/** 双人泡澡吗（她的话里带了和姊妹一起泡）。 */
export function bathWithSisterFromSelfText(text) {
  return BATH_SISTER_RE.test(String(text ?? ''));
}

/**
 * 哥哥的指令命中吗（「去洗澡/去泡个澡/洗个澡再睡」这类对他说的祈使句）。
 * 给 orchestrator 触发轮用：他说了 → prompt 注入"听他的话去洗澡（写 busy）"，
 * 她下一轮自己宣告去洗 → bathStart 落账（软接线：他指令不是直接控制她）。
 */
// BATH-CMD-TIGHTEN（2026-10-29，家庭群实锤）：原式 `(?:先|快)去(?:洗|泡)` 只匹配到
// 「先去洗」三个字，不要求后面是澡 —— 小柚在群里说「那我先去洗个脸」被当成哥哥的
// 「去洗澡」指令，提示词直接命令椿花「下一句话直接说我去洗澡」，她连称呼都跟着小柚
// 叫成了「小柚」。指令必须真的落在洗澡上，洗脸/洗手/洗菜一律不算。
const BATH_CMD_RE = /(去洗(?:个)?(?:澡|头|热水澡)|去泡(?:个)?澡|洗(?:个)?澡(?:去|吧|再睡|放松下|解解乏)|(?:先|快)去(?:洗(?:个)?(?:澡|头|热水澡)|泡(?:个)?澡)|(?:洗|泡)完(?:再睡|再说))/;
export function bathCommandFromText(texts) {
  const joined = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '')).join(' ');
  return BATH_CMD_RE.test(joined);
}

/** 洗澡结算数值（BATH-UPGRADE）：独浴 -25 疲劳；双人泡澡 -40 + 姊妹亲密 +12。 */
export const BATH_EFFECTS = {
  solo: { fatigue: -25, happy: 2, sister: 0, note: '洗个热水澡，洗去一身乏' },
  together: { fatigue: -40, happy: 6, sister: 12, note: '和她一起泡澡，泡得脸红心跳，感情升温' }
};

/**
 * settleBath 的时长门（TIME-SENSE，2026-09-25 体检发现）：
 * 实锤病灶：一天结算 28 次"洗完了"——姊妹们**互相谈论**"你洗完没/她洗完了"
 * （转述别人的状态）也命中 BATH_DONE_RE，而且一句里提到好几台（日志里同一秒
 * [账号1][账号3] 双标记 = 姊妹互读对端发言被再结算）。
 * 修：结算前查 bath 账本——今天**自己**开洗过（BATH_START 命中过）且距开洗
 * ≥ 洗澡自然时长的 70%（~28 分钟）才算真洗完；没开洗过/时间不够 → 不结算
 * （那是聊天里的转述或宣告，不是真洗完）。
 */
export function bathSettleAllowed({ now = Date.now(), cfg = null, minRatio = 0.7 } = {}) {
  try {
    const b = readBathState(now);
    if (!b?.washedToday || !b?.lastAt) return false;    // 今天没开洗（或隔天旧账）
    const bathAc = activityOf('洗澡', cfg);
    const durMs = (Number(bathAc?.typicalMin) || 40) * 60000;
    return (now - b.lastAt) >= durMs * minRatio;        // 泡够时长才许说洗完
  } catch {
    return false;
  }
}

/** settleRecovery 的洗澡特化结算（把 effects 真正接线——之前 settleRecovery 零调用方，
 *  恢复数值从未生效，这次一并接上）。返回给调用方写 mood.json + sister。 */
export function settleBath({ withSister = false } = {}) {
  const e = withSister ? BATH_EFFECTS.together : BATH_EFFECTS.solo;
  return { ...e, satisfied: true, source: withSister ? '双人泡澡' : '洗澡' };
}

/**
 * 喊醒判定：这批触发消息里有没有"在叫她起来"。
 * 要求：有人 @ 她/叫她名字（addressed），且正文带唤醒词。
 * 只在 sleeping 状态下被调用。
 */
const WAKE_RE = /(别睡|快起|起床|起来|叫醒|喊醒|吵醒|醒醒|不许睡|起来嗨|别装睡)/;

/**
 * 接触类唤醒词（2026-09-17 哥哥要求：「触发接触行为的关键词后也要能回复」）。
 *
 * 保守词表：不写裸"亲"（亲爱的/亲戚/亲测会误伤）、不写裸"咬"这类歧义字。
 * 只在**她睡着**时判定，且群里仍然要求"被 @/被叫名字"才算（见 isWakeCall）。
 */
const TOUCH_RE = /(摸+一下|摸+一把|摸摸|摸头|抱抱|抱一下|抱住|抱|亲亲|亲一口|亲一下|贴贴|蹭|揉|搂|捏|舔|牵|挠|背我|钻被窝|坐腿上)/;

export function isWakeCall(entries = [], { selfNickname = '', botName = '', selfId = '', isPrivate = false } = {}) {
  const nick = String(selfNickname || '').trim();
  const bot = String(botName || '').trim();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.self) continue;
    const t = String(e?.text ?? '');
    // WAKE-TIGHTEN（2026-09-25，Nono："已经睡着了就不要轻易被喊醒，关键词只有
    // 起床/快起来这类"）：群聊里接触词（抱/蹭/贴…）全是姊妹拌嘴的日常用语，
    // 旧逻辑让她被"让我抱着"这种闲聊一碰就醒。收紧：
    //   · 群聊 = 只认明确喊醒指令（起床/快起/别睡/叫醒/醒醒…）
    //   · 私聊 = 保留接触唤醒（他真的在碰睡着的人，这是 2026-09-17 的原始需求）
    const wakeHit = WAKE_RE.test(t);
    // 群聊：接触词不算唤醒（拌嘴日常）；私聊：接触词仍能唤醒（他真的在碰她）
    const touchHit = isPrivate && TOUCH_RE.test(t);
    if (!wakeHit && !touchHit) continue;
    // 私聊里"她本来就是被单独找的" → 不再要求 @ 或喊名字。
    // （2026-09-17 实锤：原来 addressed 只认「@你 / 名字 / isAtMe」，而私聊消息里既没有
    //   at 段、正文也常常不带名字 → 私聊说「摸摸」永远醒不了，这条需求根本落不了地。）
    const addressed = isPrivate
      || t.includes('@你')
      || (nick && t.includes(nick))
      || (bot && t.includes(bot))
      || !!e?.isAtMe;
    if (addressed) return true;
  }
  return false;
}

// 群聊里接触词是否也能唤醒（默认关：见 isWakeCall 的 WAKE-TIGHTEN 注释。
// 想恢复旧行为在 config.selfState.touchWakeInGroup: true 打开）。
const TOUCH_WAKE_IN_GROUP = false;

/**
 * 睡着时"要不要私聊告诉他一声"（纯函数，便于回归）。
 *
 * SLEEP-NOTICE（2026-09-17 哥哥要求）：「在群里说过要睡觉之后，私信和我说一声，
 * 而且不需要我的回复；只要我把他们喊醒、或者触发接触行为的关键词之后再回复」。
 *
 * 只在**群里**刚睡着的那一次通知；私聊里说睡不用通知（那本来就是对他说的）。
 */
export function shouldNotifySleepNotice({ prevStatus = '', nextStatus = '', chatKey = '', cfg = null } = {}) {
  const c = { sleepNotice: true, ...((cfg && cfg.selfState) || {}) };
  if (c.sleepNotice === false) return false;
  if (String(nextStatus) !== 'sleeping') return false;
  if (String(prevStatus) === 'sleeping') return false;     // 已经睡着 → 不重复通知
  return String(chatKey).startsWith('group:');             // 只在群里说了才通知
}

/** 标记"刚被喊醒"（醒来时刻 + 原来在干嘛，供提示词演迷糊）。 */
export function markWoken(now = Date.now()) {
  const cur = readSelfState(now);
  // BATH-WAKE-STALE（2026-10-29）：睡前那句 what 会被原样抄进 wakeAt，醒来后每轮提示词
  // 都念「之前：洗澡（到点了还没洗——去洗个热水澡）」——可澡已经洗过了。这里过一道
  // 事实核对：今天洗过澡，就不再提"还没洗"。
  const what = sanitizeBathWhat(cur.what, now);
  const next = { status: 'awake', what, at: cur.at, wakeAt: now };
  writeSelfState(next);
  // SLEEP-TICK（2026-09-21）：醒 → 结算睡醒缓存（这一觉睡了多久/深睡比例/翻身次数，
  // 供"睡醒自述"注入和 SLEEP-WAKE-CACHE 的口吻），并清掉心跳阶段账。
  try { settleSleepTick(now); } catch { /* 结算失败不影响醒 */ }
  // FATIGUE-WAKE-FIX（2026-09-24 黏滞排查）：醒 → 结算疲劳恢复。markWoken 是被喊醒/
  // 插一脚的唯一出口（作息表入睡走 orchestrator 的 schedule 分支，不经过 sender 的
  // 状态观察），漏掉这里 = 只有她自己说"睡了→醒了"才恢复疲劳，被叫醒永远带着旧账。
  try { import('./mood-chain.js').then((mc) => mc.markFatigueSleep(false, now)).catch(() => {}); } catch { /* 疲劳结算失败不影响醒 */ }
  // （心情+天气联动；失败静默——没有 outfit.json 就当没这功能）。
  // ⚠ 必须传 getConfig()：衣橱/开关都在 config（pickOutfit(null) 会落默认空衣橱 → 永远只出 fallback 兜底文案）。
  try { import('./outfit.js').then(({ pickOutfit }) => import('./config.js').then(({ getConfig }) => pickOutfit(getConfig(), now))).catch(() => {}); } catch { /* 选衣失败不影响醒 */ }
  // MORNING-JOY（2026-09-23 波4，想法4 行1）：晨醒结算——记忆里好事多 → 晨起自带
  // 开心；烦心事抵消；全是烦心事 → 部分抑郁。落 mood-chain（一天一次）。
  try {
    import('./morning-joy.js').then(({ settleMorningJoy }) => {
      const r = settleMorningJoy(null, now);
      if (r.settled && (r.happyAdded > 0 || r.depressHit > 0)) {
        import('./mood-chain.js').then((mc2) => {
          if (r.happyAdded > 0) mc2.stepMood({ happy: r.happyAdded }, { happy: '早上醒来想起最近的好事' }, null, now);
          if (r.depressHit > 0) mc2.stepDepress(r.depressHit, null, now);
        }).catch(() => {});
      }
    }).catch(() => {});
  } catch { /* 晨间结算失败不影响醒 */ }
  return next;
}

// ═══ SLEEP-TICK 睡眠分层演出（2026-09-21，想法文档第三档③"睡眠疲劳渐进"）═══
// Nono 的原始诉求：睡着不该是"一片黑直到被喊醒"——入梦/深睡/翻身要有层次，
// 睡醒时她能自然说出这一觉怎么睡的（梦见了什么/睡得沉不沉/翻了几次身）。
//
// 架构（三层，全部零 LLM 判定）：
//   ① 阶段账：sleepTick 字段挂 self-state.json
//      { startAt, lastStageAt, stage, turns, deepMin, dreamSeen }
//      阶段只进不退：falling(0-30min 入梦浅睡) → deep(30min-4h 深睡) →
//      light(4h+ 后半夜浅睡，翻身频繁) 。turns = 翻身计数，deepMin = 深睡累计。
//   ② 注入层：sleepTickBlock() —— 睡着时几乎不会进模型（sleepGate 拦着），
//      只有被喊醒那轮 selfStateBlock 已有"刚醒迷糊"；本块服务的是**醒后一段时间**：
//      "你刚睡醒，这一觉从 X 点睡到 Y 点、睡得沉/浅、翻了 N 次身"的自述素材。
//   ③ 心声层：sender 的 #sleepTickLoop（被动心跳，同 solo-voice 模式）——
//      睡着期间按阶段极低频发一条"睡眠动静"到她入睡所在的会话
//      （半夜翻身呢喃/被角踢开），发不发、几条，全由概率控制，绝不吵醒状态机。
//      群聊不发（半夜在群里发梦话 = 惊悚片）；只在私聊发（哥哥看得到）。
export const SLEEP_TICK_DEFAULTS = {
  enabled: true,
  deepAfterMs: 30 * 60 * 1000,       // 入梦 → 深睡（前 30 分钟是浅睡/入梦期）
  lightAfterMs: 4 * 60 * 60 * 1000,  // 深睡 → 后半夜浅睡（翻身变多）
  dreamWindowMs: 20 * 60 * 1000,     // 入梦期内这段才可能"做梦"（刚睡着的 REM 高发期）
  turnChanceDeep: 0.06,              // 深睡期每次心跳翻身概率（睡得沉，几乎不动）
  turnChanceLight: 0.22,             // 浅睡期翻身概率（后半夜翻来覆去）
  voiceChance: 0.05,                 // 每次心跳发一条睡眠动静的概率（整夜大约 0~2 条）
  voiceGapMs: 90 * 60 * 1000,        // 两条动静的最小间隔（别刷屏）
  tickMs: 5 * 60 * 1000,             // 心跳节奏（5 分钟看一次阶段）
  wakeTellMs: 60 * 60 * 1000         // 醒后多久内注入"睡醒自述"素材
};

/** 入睡记账（sleeping 状态写入处调；幂等——已在账上就不重开）。 */
export function startSleepTick(now = Date.now()) {
  try {
    const f = selfStatePath();
    let j = null;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { j = null; }
    if (!j || typeof j !== 'object') j = {};
    if (j.sleepTick && Number(j.sleepTick.startAt) > 0) {
      // SLEEP-TICK-STALE-FIX（2026-10-03）：旧账没结算就滚到下次入睡（自然醒原先不 settle），
      // deepMs/turns 一路虚滚（桐子 deepMs 累到 45h 实锤）。距上次心跳超 2h 的陈账 → 直接重开。
      if (now - Number(j.sleepTick.lastStageAt || j.sleepTick.startAt) < 2 * 60 * 60 * 1000) return j.sleepTick;   // 已在睡
    }
    j.sleepTick = { startAt: now, lastStageAt: now, stage: 'falling', turns: 0, deepMs: 0, dreamSeen: false, lastVoiceAt: 0 };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return j.sleepTick;
  } catch (e) { __fault('startSleepTick', e); return null; }
}

/**
 * 阶段推进（幂等，按时间轴只进不退）。
 * @returns {{stage:string, turns:number, deepMin:number, dreamSeen:boolean, sleptMin:number}|null}
 */
export function tickSleepStage(now = Date.now()) {
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const t = j?.sleepTick;
    if (!t || !Number(t.startAt)) return null;
    const st = readSelfState(now);
    if (st.status !== 'sleeping') return null;   // 已醒（或状态丢了）——不推
    const slept = now - Number(t.startAt);
    // 阶段只进不退：falling → deep → light
    let stage = String(t.stage || 'falling');
    if (slept >= SLEEP_TICK_DEFAULTS.lightAfterMs) stage = 'light';
    else if (slept >= SLEEP_TICK_DEFAULTS.deepAfterMs) stage = 'deep';
    // 深睡累计（deep/light 都算"睡沉了"的时间）
    const addMs = Math.max(0, now - (Number(t.lastStageAt) || Number(t.startAt)));
    const deepMs = (stage === 'deep' || stage === 'light') ? (Number(t.deepMs) || 0) + addMs : Number(t.deepMs) || 0;
    // 翻身：按阶段概率
    const turnChance = stage === 'light' ? SLEEP_TICK_DEFAULTS.turnChanceLight : SLEEP_TICK_DEFAULTS.turnChanceDeep;
    const turns = (Number(t.turns) || 0) + (Math.random() < turnChance ? 1 : 0);
    // 做梦：入梦窗口内掷一次骰子（dreamSeen 只翻真，不翻假）
    const dreamSeen = (t.dreamSeen === true)
      || (slept <= SLEEP_TICK_DEFAULTS.dreamWindowMs && Math.random() < 0.5);
    const next = { startAt: Number(t.startAt), lastStageAt: now, stage, turns, deepMs, dreamSeen, lastVoiceAt: Number(t.lastVoiceAt) || 0 };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...j, sleepTick: next, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return { stage, turns, deepMin: Math.round(deepMs / 60000), dreamSeen, sleptMin: Math.round(slept / 60000) };
  } catch (e) { __fault('tickSleepStage', e); return null; }
}

/**
 * 睡醒结算：返回"睡醒自述"素材（给注入层用），并清账。
 * markWoken / 自然醒都会走到这里；醒着的调用是 no-op。
 */
export function settleSleepTick(now = Date.now()) {
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const t = j?.sleepTick;
    if (!t || !Number(t.startAt)) return null;
    const sleptMin = Math.max(1, Math.round((now - Number(t.startAt)) / 60000));
    const out = {
      sleptMin,
      stage: String(t.stage || 'falling'),
      turns: Number(t.turns) || 0,
      deepMin: Math.round((Number(t.deepMs) || 0) / 60000),
      dreamSeen: t.dreamSeen === true,
      startedAt: Number(t.startAt)
    };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ ...j, sleepTick: { lastSleep: out }, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return out;
  } catch (e) { __fault('settleSleepTick', e); return null; }
}

/** 读最近一次睡醒缓存（睡醒自述的素材源；没有 = null）。 */
export function readLastSleep(now = Date.now()) {
  try {
    const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
    const l = j?.sleepTick?.lastSleep;
    if (!l || !Number(l.startedAt)) return null;
    // 只在 wakeTellMs 内有效（昨晚睡的今早说，下午就别再念叨了）
    if (now - Number(l.startedAt) > (SLEEP_TICK_DEFAULTS.wakeTellMs + (Number(l.sleptMin) || 0) * 60000)) return null;
    return l;
  } catch { return null; }
}

/**
 * 睡醒自述注入块（prompt.js【此刻状态】用）：
 * 醒后一段时间内给她"这一觉怎么睡的"的素材——睡得沉不沉、翻没翻身、做没做梦。
 * 只给素材不给台词（她的说法是她自己的）。
 */
export function sleepWakeBlock(cfg = null, now = Date.now()) {
  const c = { ...SLEEP_TICK_DEFAULTS, ...((cfg?.selfState?.sleepTick) || {}) };
  if (c.enabled === false) return null;
  const st = readSelfState(now);
  if (st.status === 'sleeping') return null;   // 还睡着（漏网轮）：不注入
  const l = readLastSleep(now);
  if (!l) return null;
  const h = Math.floor(l.sleptMin / 60);
  const m = l.sleptMin % 60;
  const durWord = h > 0 ? `${h} 小时${m ? ` ${m} 分钟` : ''}` : `${m} 分钟`;
  const quality = l.deepMin >= 60 ? '睡得很沉（一觉到天亮那种）'
    : l.turns >= 4 ? '睡得不算安稳（翻来覆去好几回）'
    : '睡得还行';
  const dream = l.dreamSeen ? '睡着后做梦了（梦见了什么由你自己编，别太离谱）' : '好像没做什么梦';
  const turnsWord = l.turns > 0 ? `翻了 ${l.turns} 次身` : '几乎没动过';
  return `【睡醒缓存】你刚睡醒——这一觉睡了 ${durWord}，${quality}，${turnsWord}，${dream}。他要是问你睡得怎么样，就照这个说（用自己的话，别背数字）；没问的话这个状态自然带出来就行（伸懒腰/眼睛还没完全睁开/声音带鼻音），别主动报账。`;
}

/**
 * 睡眠动静文案（sender 心跳用，直发零 LLM）。按阶段给候选；
 * falling = 入梦期呢喃，deep = 几乎没有（深睡就该安静），light = 后半夜翻身。
 */
export function sleepTickVoice(stage) {
  const lines = {
    falling: [
      '*呼吸慢慢变得绵长，蹭了蹭枕头*……嗯……',
      '*半梦半醒地嘟囔了一句什么，听不清*……唔……',
      '*被子被卷成一团抱在怀里，睡颜安安静静的*'
    ],
    deep: [
      '*睡得很沉，连姿势都没怎么变过*……',
      '*呼吸均匀绵长，是完全睡熟了的样子*'
    ],
    light: [
      '*翻了个身，把被角踢开一点*……唔嗯……',
      '*迷迷糊糊抓着被子往身上拉，又睡了过去*……嗯……',
      '*皱了皱眉，像被梦里的什么困扰，翻了个身*……不要嘛……'
    ]
  };
  const arr = lines[String(stage)] || lines.falling;
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 心跳判定（sender 每 tickMs 调一次）：
 * 还在睡 → 推阶段；命中概率且间隔够 → 返回 { voice } 该发一条动静。
 * 醒了/账没了 → { off: true } 让心跳链自然终止。
 */
export function sleepTickHeartbeat({ cfg = null, now = Date.now() } = {}) {
  const c = { ...SLEEP_TICK_DEFAULTS, ...((cfg?.selfState?.sleepTick) || {}) };
  if (c.enabled === false) return { off: true };
  const st = readSelfState(now);
  if (st.status !== 'sleeping') return { off: true };
  const t = tickSleepStage(now);
  if (!t) return { off: true };
  // SLEEP-FATIGUE-TICK（2026-09-21，快修波⑤，想法3 行2）：睡着期间每拍顺带结算一次
  // 疲劳恢复（stepFatigue 的 sleeping 分支按 sleptAt 折算，幂等——多调只刷账不重复扣）。
  // 之前是惰性结算：只有醒/查询时才写账，面板看不到"正在慢慢恢复"；
  // 现在心跳每 5 分钟落一次 → 疲劳实时下降，中途叫醒也带着已恢复的量。
  try {
    const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
    const lastVoiceAt = Number(j?.sleepTick?.lastVoiceAt) || 0;
    if (now - lastVoiceAt < Number(c.voiceGapMs)) return { stage: t.stage };
    if (Math.random() >= Number(c.voiceChance)) return { stage: t.stage };
    // 记录这一条的时间（防连发）
    const tmpPath = selfStatePath();
    const tmp = tmpPath + '.tmp';
    j.sleepTick.lastVoiceAt = now;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, tmpPath);
    return { stage: t.stage, voice: sleepTickVoice(t.stage) };
  } catch { return { stage: t.stage }; }
}

/**
 * 睡眠闸主判定（orchestrator.wake 入口用）：
 * @returns {{block: boolean, reason: string, woken: boolean}}
 *   block=true → 这轮直接静默（不建会话、不调模型）
 *   woken=true → 放行且是"被喊醒"那轮
 */
export function sleepGate({ entries = [], selfNickname = '', botName = '', selfId = '', cfg = {}, now = Date.now(), isPrivate = false } = {}) {
  const c = { ...SELF_STATE_DEFAULTS, ...(cfg?.selfState || {}) };
  if (c.enabled === false) return { block: false, reason: 'disabled', woken: false };
  const s = readSelfState(now);
  if (s.status !== 'sleeping') return { block: false, reason: `status=${s.status}`, woken: false };
  // 睡着中：有人喊醒（喊醒词 / 接触词）→ 放行并标记
  if (isWakeCall(entries, { selfNickname, botName, selfId, isPrivate })) {
    return { block: false, reason: 'sleeping→被喊醒', woken: true };
  }
  // 睡着中：被 @/被引用/被戳也不响应吗？——是的，真人睡着了 @ 她也听不到；
  // 只有"喊醒式"的内容才吵得起来。普通 @ 当没听见（这就是行为一致性）。
  return { block: true, reason: 'sleeping（未被喊醒）', woken: false };
}/**
 * 事项识别（ACTIVITY-CLOCK 的核心）：what 文本 → 命中的事项档（时长+收尾+接续）。
 * 未识别 → null（走 busyAutoMs 兜底）。config.selfState.activities 可整体覆盖词表。
 * outdoor 事项没有自然时长——「从出门到说回家」都算在外面。
 */
export function activityOf(what, cfg) {
  const w = String(what ?? '');
  if (!w) return null;
  let list = SELF_STATE_DEFAULTS.activities;
  const custom = cfg?.activities;
  if (Array.isArray(custom) && custom.length) {
    list = custom.map((a) => ({
      words: String(a?.words || ''),
      typicalMin: Math.max(3, Number(a?.typicalMin) || 0),
      nextMin: Math.max(0, Number(a?.nextMin) || 0),
      shortMin: Math.max(0, Number(a?.shortMin) || 0),
      shortChance: Math.max(0, Math.min(1, Number(a?.shortChance) || 0)),
      shortFinish: a?.shortFinish ? String(a.shortFinish) : '',
      shortNext: a?.shortNext ? String(a.shortNext) : '',
      finish: String(a?.finish || '收尾'),
      next: String(a?.next || '歇一会儿'),
      outdoor: a?.outdoor === true,
      immersive: a?.immersive === true,
      returnWords: String(a?.returnWords || '回来了 回家 到家 进门')
    }));
  }
  // OUTDOOR-GATE（2026-09-25）：outdoor 行的命中必须先过这道门——
  // 「玩/出去」这类单字只有在明确的出门语境（出去玩/去玩/出去玩会儿）才算外出；
  // 「玩腻了」「玩一会儿游戏」这类屋内语境不该把人扔到街上去。
  // 普通行不受影响（子串照旧）。
  const OUTDOOR_RE = /(出门|出去|逛街|买菜|取快递|超市|散步|遛|转转|去玩|上街|玩[^腻一])|(?:^|[^腻一])玩(?:[^腻一]|$)/;
  for (const a of list) {
    for (const word of String(a.words).split(/[\s,，、]+/).filter(Boolean)) {
      if (w.includes(word)) {
        if (a.outdoor === true && !OUTDOOR_RE.test(w)) continue;   // outdoor 词命中但语境不像出门 → 跳过这行试下一档
        return {
          typicalMin: Number(a.typicalMin) || 0,
          nextMin: Math.max(0, Number(a.nextMin) || 0),
          shortMin: Math.max(0, Number(a.shortMin) || 0),
          shortChance: Math.max(0, Math.min(1, Number(a.shortChance) || 0)),
          shortFinish: String(a.shortFinish || ''),
          shortNext: String(a.shortNext || ''),
          finish: a.finish,
          next: a.next,
          word,
          outdoor: a.outdoor === true,
          immersive: a.immersive === true,   // TIME-SENSE：沉浸类活动（洗澡/做饭）
          returnWords: String(a.returnWords || '回来了 回家 到家 进门')
        };
      }
    }
  }
  return null;
}

/**
 * 出门是否已结束：她说的话里带回家信号（回来了/到家/进门…）→ true。
 * OUTDOOR-CLOSE 挂在 sender 出口（stateFromSelfText 同位置）——她说了回家的
 * 话就把 outdoor 的 busy 收掉；没说过 = 一直还在外面（当天有效）。
 */
export function outdoorReturnHit(text, cfg) {
  const t = String(text ?? '');
  if (!t) return false;
  let list = SELF_STATE_DEFAULTS.activities;
  const custom = cfg?.selfState?.activities;
  if (Array.isArray(custom) && custom.length) {
    return custom.some((a) => a?.outdoor === true
      && String(a?.returnWords || '回来了 回家 到家 进门').split(/[\s,，、]+/).some((w) => w && t.includes(w)));
  }
  for (const a of list) {
    if (a.outdoor !== true) continue;
    for (const w of String(a.returnWords).split(/[\s,，、]+/).filter(Boolean)) {
      if (t.includes(w)) return true;
    }
  }
  return false;
}

// ── OUTDOOR-AUTO-HOME（2026-09-18 三调，Nono："一直没回来很可能是用户忘记了，
//    bot 应该根据自主行动思维决定：用户很久没提过逛街相关 → 想他应该是忘了，
//    我自己先回去吧，然后私聊单独和用户说一声，不用回复。"）──
// 判定（谁在什么时候判）：orchestrator 每个触发轮——
//   出门状态 ≥ forgetAfterMs（默认 3h），且近 windowMs 内**他的入站消息**不再提
//   出门话题（逛街/买/逛/店…），也没有她的回家声明 → 判「他忘了」；
//   收掉出门状态 + 写一条 pending 通知（回家文案，复用 SLEEP-NOTICE 的
//   「单向私聊、不需要他回」通道）。
export const OUTDOOR_HOME_DEFAULTS = {
  enabled: true,
  forgetAfterMs: 3 * 60 * 60 * 1000,   // 出门多久后开始判「他是不是忘了」
  topicWindowMs: 60 * 60 * 1000,       // 往回看多久的入站消息算「他还在提吗」
  topicWords: '逛街 逛 街 买 买东西 店 超市 便利店 快递 散步 走 那边 外面 排队 试 衣服',
  // 通知文案（{out} = 出门时说的事）。口吻：她自己决定先回去，不是抱怨被丢下。
  noticeText: '哥哥，我先自己回去啦——你那边好像忙忘了，我逛得也差不多了。到家了我跟你说。'
};

/** 近窗内他的消息里还提不提出门话题（在提 = 他没忘，继续陪）。 */
export function outdoorTopicRecent(ownerTexts = [], cfg = {}, now = Date.now()) {
  const c = { ...OUTDOOR_HOME_DEFAULTS, ...((cfg?.selfState?.outdoorHome) || {}) };
  const win = Number(c.topicWindowMs) || 3600000;
  const words = String(c.topicWords).split(/[\s,，、]+/).filter(Boolean);
  for (const e of (Array.isArray(ownerTexts) ? ownerTexts : [])) {
    const ts = Number(e?.ts) || 0;
    if (ts && now - ts > win) continue;
    const t = String(e?.text ?? '');
    if (!t) continue;
    if (words.some((w) => w && t.includes(w))) return true;
  }
  return false;
}

/**
 * 出门自主回家判定（orchestrator 每轮调；纯判定，动作由调用方做）。
 * @param {object} st self-state 现状（readSelfState 的返回值）
 * @param {Array} ownerRecent 他的近期入站消息 [{text, ts}]
 * @param {object} cfg
 * @returns {boolean} true = 判定「他忘了」，该自己回家了
 */
export function shouldAutoReturnHome(st, ownerRecent = [], cfg = {}, now = Date.now()) {
  const c = { ...OUTDOOR_HOME_DEFAULTS, ...((cfg?.selfState?.outdoorHome) || {}) };
  if (c.enabled === false) return false;
  if (!st || String(st.status) !== 'busy') return false;
  const ac = activityOf(String(st.what || ''), cfg?.selfState || cfg);
  if (!ac?.outdoor) return false;
  const at = Number(st.at) || 0;
  if (!at || now - at < (Number(c.forgetAfterMs) || 3 * 3600000)) return false;
  // 他还在提出门的事 → 没忘，不判
  if (outdoorTopicRecent(ownerRecent, cfg, now)) return false;
  return true;
}

/** 回家通知文案（{out} 占位替换）。 */
export function outdoorHomeNoticeText(what, cfg = {}) {
  const c = { ...OUTDOOR_HOME_DEFAULTS, ...((cfg?.selfState?.outdoorHome) || {}) };
  return String(c.noticeText || OUTDOOR_HOME_DEFAULTS.noticeText)
    .replace(/\{out\}/g, String(what || '').slice(0, 24));
}

// ── RECOVERY-PICK（2026-09-18 第一波）：疲惫时自主选恢复行为 ──────────────────
// 入口 pickRecovery(cfg)：疲劳 ≥ 阈值 + 她闲着（awake 且最近没有别的 busy）+
// 概率命中 → 按人设权重选一个事项返回（调用方写进 self-state 的 busy，自然走
// ACTIVITY-CLOCK 的演化 + effects 结算）。返回 null = 这次不选。
// 状态（冷却）存 self-state.json 的 recovery 字段：{ lastPickAt }。
/**
 * MOOD-PICK（2026-10-21 21:5x，Nono："比如'烦躁'这个情绪就会影响很多事情"）：
 * 情绪也影响**她挑什么事做**，不只是做多久。
 *   烦躁 → 不想被人贴着、不想出门；更想一个人待着（看风景/撸猫/玩游戏）、吃点好的。
 *   心情好 → 反过来，更想贴贴、想出门逛。
 * 返回新的权重表（不改原对象）。情绪越强，偏移越大；|temper| < 0.15 时不动。
 */
export function recoveryMoodWeights(weights = {}, temper = moodTemper()) {
  const out = {};
  const t = Math.max(-1, Math.min(1, Number(temper) || 0));
  const DELTA = {
    '和哥哥贴贴': -0.55, '逛街': -0.45,
    '看风景': 0.55, '玩游戏': 0.45, '吃好吃的': 0.3, '撸猫': 0.25, '洗澡': 0.15
  };
  for (const [k, v] of Object.entries(weights || {})) {
    const w = Math.max(0, Number(v) || 0);
    if (Math.abs(t) < 0.15) { out[k] = w; continue; }
    // 烦躁用 DELTA 原值；心情好（t<0）时 DELTA 取反——贴贴/逛街变成加分项
    const d = t > 0 ? (DELTA[k] || 0) : -(DELTA[k] || 0);
    out[k] = Math.max(0.05, w * (1 + Math.abs(t) * d));
  }
  return out;
}

export function pickRecovery(cfg = {}, fatigueValue = 0, now = Date.now(), rnd = Math.random) {
  const base = SELF_STATE_DEFAULTS.recovery || {};
  const c = { ...base, ...((cfg?.selfState?.recovery) || {}) };
  if (c.enabled === false) return null;
  const st = readSelfState(now);
  if (String(st.status) !== 'awake') return null;   // 忙着/睡着都不选
  if (Number(fatigueValue) < Number(c.threshold)) return null;
  // 冷却：上一件恢复事项还没歇够
  let lastPickAt = 0;
  try {
    const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
    lastPickAt = Number(j?.recovery?.lastPickAt) || 0;
  } catch { /* 读不到 = 没冷却 */ }
  if (lastPickAt && now - lastPickAt < (Number(c.cooldownMs) || 5400000)) return null;
  // 概率门（不是一累就立刻弹——人拖着的时候多的是）
  if ((typeof rnd === 'function' ? rnd() : Math.random()) > (Number(c.chancePerCheck) || 0.3)) return null;
  // 权重选择（MOOD-PICK：情绪先给权重做一次偏移——烦躁时不想贴贴/出门）
  const rawWeights = (c.weights && typeof c.weights === 'object') ? c.weights : base.weights;
  const weights = recoveryMoodWeights(rawWeights);
  const entries = Object.entries(weights).filter(([k]) => k && (c.effects?.[k]));
  if (!entries.length) return null;
  const total = entries.reduce((n, [, w]) => n + Math.max(0, Number(w) || 0), 0);
  let roll = (typeof rnd === 'function' ? rnd() : Math.random()) * total;
  let pick = entries[0][0];
  for (const [k, w] of entries) {
    roll -= Math.max(0, Number(w) || 0);
    if (roll <= 0) { pick = k; break; }
  }
  // 记冷却
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    // ⚠ 别整块替换：RECOVERY-SETTLE 的 settledFor 幂等标记也住在这个字段里，
    //   覆盖掉它 → 同一件事会被结算两次（2026-09-26）。
    j.recovery = { ...(j.recovery || {}), lastPickAt: now };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* 记不了就算了 */ }
  const effect = c.effects?.[pick] || base.effects?.[pick] || {};
  return { pick, note: effect.note || pick };
}

/** 恢复事项做完后的数值结算（ACTIVITY-CLOCK 翻篇时由调用方调；写 mood.json）。
 *  SATISFACTION/DEPRESS（2026-09-19 第三波）：结算同时返回 satisfied/depressSide
 *  两个信号——调用方据此调 stepSatisfaction('recovery') / stepDepress(-recoveryBonus)。
 *  这里的 depress 特别项：「看风景」是抑郁的指定出口（减得更狠，见 mood-chain
 *  的 DEPRESS_DEFAULTS.recoveryBonus），所有恢复事项都带一点抑郁缓解。 */
export function settleRecovery(pick, cfg = {}) {
  const base = SELF_STATE_DEFAULTS.recovery || {};
  const c = { ...base, ...((cfg?.selfState?.recovery) || {}) };
  const effects = (c.effects && typeof c.effects === 'object') ? c.effects : base.effects;
  const e = effects?.[String(pick)];
  if (!e) return null;
  return {
    fatigue: Number(e.fatigue) || 0,
    happy: Number(e.happy) || 0,
    excited: Number(e.excited) || 0,
    satisfied: true,                       // 恢复事项一律攒满足感（source 表按事项名给分）
    source: String(pick)
  };
}

/**
 * RECOVERY-SETTLE 的"该结算了吗"判定（2026-09-26 接线）。
 *
 * 病根：settleRecovery 从 2026-09-20 写好起**全仓零调用方**——恢复池的 effects
 *   （看风景 −20 / 撸猫 −10 / 吃好吃的 −10 / 和哥哥贴贴 −12 / 逛街 −8 / 洗澡 −25 /
 *    玩游戏 +5）一个都没写回 mood.json。她照样出去"看风景"，只是疲惫值纹丝不动——
 *   Nono 问的"还有各种娱乐活动（不也降吗）"就是这个。
 *
 * 判定：此刻她在 busy、what 能对上一个**在 effects 表里**的事项、且已经过了
 *   典型时长的 90%（=做完了）→ 返回该结算的 pick。
 * **幂等**：结算过的 at 记进 self-state.json 的 recovery.settledFor，同一件事只结一次
 *   （busy 状态会保留到当天结束，每分钟都可能再问到一次）。
 *
 * ⚠ 洗澡**特殊**：她说「洗完了」时已由 settleBath 走过一次结算（−25）。
 *   今天已经洗过 → 这里不再重复扣。
 *
 * @returns {{pick:string, at:number, effects:object}|null}
 */
export function takeFinishedRecovery(cfg = {}, now = Date.now()) {
  try {
    const base = SELF_STATE_DEFAULTS.recovery || {};
    const c = { ...base, ...((cfg?.selfState?.recovery) || {}) };
    if (c.enabled === false) return null;
    const st = readSelfState(now);
    if (String(st.status) !== 'busy' || !st.what) return null;
    const at = Number(st.at) || 0;
    if (!at) return null;
    // pickRecovery 写进去的是「pick（note）」；取「（」之前那段当事项名
    const pick = String(st.what).split(/[（(]/)[0].trim();
    if (!pick) return null;
    const effects = settleRecovery(pick, cfg);
    if (!effects) return null;                       // 不在 effects 表里（拼胶/做饭这类）→ 不管
    // ⚠ 必须用 **st.what 全串** 查活动，不能拿 pick（截断到「（」之前）——
    //   pick 和 st.what 可能识别成**两件不同的事**：'和哥哥贴贴（凑到哥哥身边贴着
    //   （像被顺毛的猫））' 全串里含「猫」→ activityOf 命中撸猫档（40min/next15/
    //   shortChance 0.35/shortMin 8），而 pick='和哥哥贴贴' 命中贴贴档
    //   （30min/next20/0.25/10）。readSelfState 用的是全串，两边骰子不一致时
    //   "什么时候做完"根本谈不拢 → 又是空窗口。
    const ac = activityOf(String(st.what || ''), cfg?.selfState || SELF_STATE_DEFAULTS);
    // RECOVERY-SETTLE-WINDOW（2026-10-23 修，verify-fatigue ⑳g 挖出来的真 bug）：
    // 原判据 `now - at >= typicalMin × 0.9` —— 但状态会不会过期是由 readSelfState 按
    // **实际计划时长**（activityPlan：可能掷中"提前收手"，8~10 分钟就收）算的，
    // 过期线 = chainMs + 15min 缓冲。掷中提前收手时
    //     过期线(约 34min) < 结算门槛(0.9×40=36min)
    // → 结算窗口是**空集**，这件事永远结算不了（疲劳不减、开心不加），而且日志干净。
    // 60 天扫描实测：撸猫 24/60 天、和哥哥贴贴 30/60 天、玩游戏 22/60 天、
    // 看风景 15/60 天都落在死窗口里（洗澡/逛街/吃好吃的 typical 短，没踩到）。
    // 修法：门槛改取**同一份 plan 的 spanMs**（真做完的那一刻），窗口变成
    // [spanMs, chainMs + 15min] —— 恒非空（chainMs = spanMs + nextMin ≥ spanMs）。
    const plan = activityPlan(ac, String(st.what || ''), at);
    const spanMs = plan ? plan.spanMs : (Number(ac?.typicalMin) || 0) * 60000 * 0.9;
    if (!spanMs || now - at < spanMs) return null;   // 还没做完
    if (pick === '洗澡' && readBathState(now).washedToday) return null;   // 澡账已结过
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
    if (String(j?.recovery?.settledFor || '') === String(at)) return null;   // 幂等
    j.recovery = { ...(j.recovery || {}), settledFor: at, settledAt: now };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return { pick, at, effects };
  } catch (e) { __fault('takeFinishedRecovery', e); return null; }
}

// ── SCHEDULE 作息表（2026-09-19 第二波）：时段驱动的自主事项选择 ──────────────
// 入口 pickScheduled(cfg, now, rnd)：
//   · 她闲着（awake）+ 当前时段有候选 + 概率命中 → 按权重选一件 → 写 busy
//    （调用方写，同 pickRecovery 的约定：返回 { pick, note }，null = 不选）；
//   · 「睡觉」是特殊候选：返回 { pick: '__sleep__' }，调用方写 sleeping 状态
//    （作息表的"该睡了"就是真的去睡，走 sleepGate 那套）。
// 入口 pickBoredSwitch(cfg, now, rnd)：
//   · 她在忙（busy）+ 忙够了 boredAfterMs + 概率命中 → 返回**另一件**当前时段的
//    候选（玩腻了换事——"今天的桐子玩游戏玩腻了，可能突然去洗个澡或者睡一小会"）。
// 冷却（lastPickAt）与恢复池**共用**一个字段：刚做完一件事，两边都不该马上再选。

/** 当前小时的时段配置（含权重候选）。 */
export function scheduleSlotOf(cfg = {}, now = Date.now()) {
  const base = SELF_STATE_DEFAULTS.schedule || {};
  const c = { ...base, ...((cfg?.selfState?.schedule) || {}) };
  const slots = Array.isArray(c.slots) && c.slots.length ? c.slots : base.slots;
  if (!Array.isArray(slots)) return null;
  const h = new Date(now).getHours();
  for (const s of slots) {
    const from = Number(s?.from) || 0;
    const to = Number(s?.to) || 0;
    const hit = from <= to ? (h >= from && h < to) : (h >= from || h < to);
    if (hit) return { slot: s, note: String(s?.note || ''), hour: h };
  }
  return null;
}

/** 按当前时段的权重表选一件事（共享 recovery 的权重掷骰写法）。 */
function pickFromWhat(what, rnd) {
  const entries = Object.entries(what || {}).filter(([k, w]) => k && Number(w) > 0);
  if (!entries.length) return null;
  const total = entries.reduce((n, [, w]) => n + Math.max(0, Number(w) || 0), 0);
  let roll = (typeof rnd === 'function' ? rnd() : Math.random()) * total;
  let pick = entries[0][0];
  for (const [k, w] of entries) {
    roll -= Math.max(0, Number(w) || 0);
    if (roll <= 0) { pick = k; break; }
  }
  return pick;
}

/** 读 self-state.json 里的 recovery.lastPickAt（与恢复池共用的冷却字段）。 */
function readLastPickAt() {
  try {
    const j = JSON.parse(fs.readFileSync(selfStatePath(), 'utf8').replace(/^\uFEFF/, ''));
    return Number(j?.recovery?.lastPickAt) || 0;
  } catch { return 0; }
}

function writeLastPickAt(now) {
  try {
    const f = selfStatePath();
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')) || {};
    j.recovery = { ...(j.recovery || {}), lastPickAt: now };
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* 记不了就算了 */ }
}

/**
 * 作息表选择（闲着时）：她按参考日程自己找事做。
 * @returns {{pick:string, note:string, sleep?:boolean}|null} pick='__sleep__' = 该睡了
 */
export function pickScheduled(cfg = {}, now = Date.now(), rnd = Math.random, fatigueValueIn = null) {
  const base = SELF_STATE_DEFAULTS.schedule || {};
  const c = { ...base, ...((cfg?.selfState?.schedule) || {}) };
  if (c.enabled === false) return null;
  const st = readSelfState(now);
  if (String(st.status) !== 'awake') return null;   // 忙着/睡着都不选
  const hit = scheduleSlotOf(cfg, now);
  if (!hit) return null;
  const lastPickAt = readLastPickAt();
  const cooled = !!(lastPickAt && now - lastPickAt < (Number(c.cooldownMs) || 3000000));
  // ── NIGHT-SLEEP-PUSH（2026-09-30，Nono："疲劳值这么高而且不休息，椿花和小柚也这样，都修"）
  //   病灶：作息表的深夜档虽然写了「睡觉」，但它是**加权掷骰**里的一项——
  //   桐子 23-1 档「熬夜刷手机 1.4」权重压过「贴贴 0.8 / 看风景 0.5」且当档根本
  //   没有睡觉项，于是她 00:46 还在「困倒是困，就是不想躺」；1 点后睡觉档也只
  //   靠 chancePerCheck(0.18) × 权重命中，常常轮不到。结果是疲劳钉在 100 一整天。
  //   修：夜间（nightFrom 起）+ 疲劳 ≥ 阈值（默认 85）→ **强制睡**（不看概率骰、
  //   不看权重）——真人熬到 00:46、困成这样会自己说"不撑了"，不会继续刷手机。
  //   白天不触发（疲劳高 ≠ 该睡整觉，白天有恢复池和午休窗）——避免变成"24h 随睡"。
  //   权重兜底：夜间的睡觉候选在原权重上 ×nightSleepBoost，就算没到阈值也更容易被选中。
  const fc = { ...(base.nightPush || {}), ...((cfg?.selfState?.schedule?.nightPush) || {}) };
  if (fc.enabled !== false) {
    const hour = new Date(now).getHours();
    const nightFrom = Number(fc.hourFrom) || 23;
    const morningTo = Number(fc.morningTo) || 6;
    const inNight = hour >= nightFrom || hour < morningTo;
    if (inNight) {
      // 疲劳值由调用方（orchestrator 每触发轮）传进来——那里拿得到 mood.json，
      // 这里动态 import 会在非 async 函数里炸（self-state 的公共 API 全是同步的）。
      // ⚠ Number(null) === 0 是「有限数」——必须显式判空，否则调用方不传值时
      //   会被当成"疲劳 0"，自读 mood.json 的兜底永远走不到（verify NSP⑥ 实锤）。
      let fatigueValue = fatigueValueIn === null || fatigueValueIn === undefined || fatigueValueIn === ''
        ? NaN : Number(fatigueValueIn);
      if (!Number.isFinite(fatigueValue)) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'mood.json'), 'utf8').replace(/^\uFEFF/, ''));
          fatigueValue = Math.max(0, Math.min(100, Number(j?.fatigue?.value) || 0));
        } catch { fatigueValue = 0; }
      }
      // 强制睡**绕过冷却与概率骰**：这两道门是为了防止"日常琐事选得太密"，
      // 而"困到 90+ 还硬撑"正是要修的病——冷却挡住它等于白改。
      if (fatigueValue >= (Number(fc.fatigueAt) || 85)) {
        writeLastPickAt(now);
        return { pick: '__sleep__', note: '撑不住了，眼皮打架，认了自己去睡', sleep: true, forced: true };
      }
    }
  }
  // ── NIGHT-AWAKE-DEADLINE（2026-10-04，Nono："作息表上她们睡觉的时间没有成功吗"）──
  // 病灶（10-04 夜家庭群实锤）：小柚通宵 42h，疲劳整夜精确 0（二春把涨幅削平，
  // nightPush 的 85 永远够不着）；作息表正门骰子（50min 冷却 × 0.18 出手 × 15min
  // 说话让路）整夜一次都没摇到——她以 awake 身份对睡着的哥追发 9 条。
  // 修：凌晨到点（默认 01:00-05:59）+ 今晚（今天 0 点起）真睡不足 minSleptMin
  // + 不是刚被叫醒（wakeGraceMs 宽限）→ 强制去睡（不看骰子、不让路，规格同上）。
  const adc = { ...(base.awakeDeadline || {}), ...((cfg?.selfState?.schedule?.awakeDeadline) || {}) };
  if (adc.enabled !== false) {
    const hour2 = new Date(now).getHours();
    const dFrom = Number(adc.hourFrom) || 1;
    const dTo = Number(adc.morningTo) || 6;
    if (hour2 >= dFrom && hour2 < dTo) {
      let sleptTonightMin = 0;
      try {
        const stFull = readSelfStateFile() || {};
        const ls = (stFull.sleepTick && stFull.sleepTick.lastSleep) || {};
        const startedAt = Number(ls.startedAt) || 0;
        const sleptMin = Number(ls.sleptMin) || 0;
        const dayStart = new Date(now);
        dayStart.setHours(0, 0, 0, 0);
        const overlapMs = Math.max(0, Math.min(startedAt + sleptMin * 60000, now) - Math.max(startedAt, dayStart.getTime()));
        sleptTonightMin = overlapMs / 60000;
      } catch { /* 睡眠账读不到就当今晚没睡（宁紧勿松） */ }
      const wakeGraceMs = Number(adc.wakeGraceMs) || 35 * 60 * 1000;
      const justWoken = Number(st.at) > 0 && now - Number(st.at) < wakeGraceMs;
      // NIGHT-CAP：3 点起是硬上限——不看"今晚睡过没"，只要不是刚醒就必须去睡
      const hardFrom = Number(adc.hardFrom) || 3;
      const hardCap = hour2 >= hardFrom && hour2 < dTo;
      if ((hardCap || sleptTonightMin < (Number(adc.minSleptMin) || 45)) && !justWoken) {
        writeLastPickAt(now);
        return { pick: '__sleep__', note: hardCap ? '熬过头了——这个点说什么都得去睡了' : '熬到这份上实在撑不住了，爬回床上睡了', sleep: true, forced: true, reason: 'awake-deadline' };
      }
    }
  }
  if (cooled) return null;   // 冷却（普通选事；强制睡已在上面放行）
  // ── BATH-DEADLINE（2026-10-18，Nono："每天 18-20 点必须洗干净，不然疲劳值会爆"）──
  // 放在骰子**之前**：18 点后今天还没洗 → 不看概率，直接去洗（必选）。
  // 原来这一步只把权重 ×3，还要过 0.18 的骰子——三台实测连续两天没人洗。
  // 只在"她闲着"时生效（调用方已经保证 awake/不 busy），洗完照常走 RECOVERY-SETTLE。
  {
    const bcDeadline = { ...BATH_WASHED_DEFAULTS, ...((cfg?.selfState?.bathWashed) || {}) };
    const hourNow = new Date(now).getHours();
    if (bcDeadline.enabled !== false && hourNow >= (Number(bcDeadline.deadlineHour) || 18)) {
      const bathNow = readBathState(now);
      if (!bathNow.washedToday) {
        writeLastPickAt(now);
        return { pick: '洗澡', note: '到点了还没洗——去洗个热水澡', reason: 'bath-deadline', forced: true };
      }
    }
  }
  if ((typeof rnd === 'function' ? rnd() : Math.random()) > (Number(c.chancePerCheck) || 0.18)) return null;
  // BATH-DAILY：时段候选过一遍洗澡账本——
  //   今天没洗 + 已过 hourFrom → 洗澡权重 ×unwashedBoost（下午该洗了，必选倾向）；
  //   今天洗过 → 洗澡权重清零（一天一次）。
  const what = { ...(hit.slot.what || {}) };
  const bc = { ...(base.bath || {}), ...((cfg?.selfState?.schedule?.bath) || {}) };
  if ('洗澡' in what) {
    const bath = readBathState(now);
    const hour = new Date(now).getHours();
    if (bath.washedToday) {
      if (bc.washedZero !== false) delete what['洗澡'];
    } else if (hour >= (Number(bc.hourFrom) || 14)) {
      what['洗澡'] = (Number(what['洗澡']) || 1) * (Number(bc.unwashedBoost) || 3);
    }
  }
  // NIGHT-SLEEP-PUSH 权重兜底：深夜档的「睡觉」候选抬权重（没到强制线也更容易轮上）
  if ('睡觉' in what && fc.enabled !== false) {
    const hour = new Date(now).getHours();
    const nightFrom = Number(fc.hourFrom) || 23;
    const morningTo = Number(fc.morningTo) || 6;
    if (hour >= nightFrom || hour < morningTo) {
      what['睡觉'] = (Number(what['睡觉']) || 1) * (Number(fc.weightBoost) || 2);
    }
  }
  const pick = pickFromWhat(what, rnd);
  if (!pick) return null;
  writeLastPickAt(now);
  if (pick === '睡觉' || pick === '午睡') {
    return { pick: '__sleep__', note: pick === '午睡' ? '午饭后犯困，小睡一会儿' : '到点该睡了', sleep: true };
  }
  const ac = activityOf(pick, cfg?.selfState || {});
  const note = ac?.next || hit.note;
  return { pick, note };
}

/**
 * 玩腻了换事（忙着时）：忙够了 boredAfterMs + 概率 → 从当前时段候选里挑
 * **另一件**事（不是现在做的这件）。返回 { pick, note } 或 null。
 * 调用方把 busy 的 what 换掉（at 重置，ACTIVITY-CLOCK 重新演化）。
 */
export function pickBoredSwitch(cfg = {}, now = Date.now(), rnd = Math.random) {
  const base = SELF_STATE_DEFAULTS.schedule || {};
  const c = { ...base, ...((cfg?.selfState?.schedule) || {}) };
  if (c.enabled === false) return null;
  const st = readSelfState(now);
  if (String(st.status) !== 'busy' || !st.what) return null;
  // ── SLEEP-DEADLINE-FROM-BUSY（2026-10-18，Nono："就算是熬夜也要适可而止，
  //    1-3 点是熬夜的上限时间"）───────────────────────────────────────────
  // 病灶：NIGHT-AWAKE-DEADLINE 只在 `pickScheduled` 里判，而那条入口要求
  // `status === 'awake'` —— 她一旦挂在 busy（玩游戏/看风景/拼装），整晚都绕过了
  // 就寝线。实测小柚 23:10 还在"玩游戏"、清醒 39.6h，awakeDeadline 一次没触发。
  // 修：busy 状态也走同一道线（凌晨 1 点起 + 今晚真睡不足 + 不是刚被叫醒 → 强制睡），
  // 放在**概率骰之前**，不看 boredChance。
  {
    const adc = { ...(base.awakeDeadline || {}), ...((cfg?.selfState?.schedule?.awakeDeadline) || {}) };
    if (adc.enabled !== false) {
      const hour2 = new Date(now).getHours();
      const dFrom = Number(adc.hourFrom) || 1;
      const dTo = Number(adc.morningTo) || 6;
      if (hour2 >= dFrom && hour2 < dTo) {
        let sleptTonightMin = 0;
        try {
          const stFull = readSelfStateFile() || {};
          const ls = (stFull.sleepTick && stFull.sleepTick.lastSleep) || {};
          const startedAt = Number(ls.startedAt) || 0;
          const sleptMin = Number(ls.sleptMin) || 0;
          const dayStart = new Date(now);
          dayStart.setHours(0, 0, 0, 0);
          const overlapMs = Math.max(0, Math.min(startedAt + sleptMin * 60000, now) - Math.max(startedAt, dayStart.getTime()));
          sleptTonightMin = overlapMs / 60000;
        } catch { /* 睡眠账读不到就当今晚没睡（宁紧勿松） */ }
        const wakeGraceMs = Number(adc.wakeGraceMs) || 35 * 60 * 1000;
        const justWoken = Number(st.at) > 0 && now - Number(st.at) < wakeGraceMs;
        const hardFrom = Number(adc.hardFrom) || 3;
        const hardCap = hour2 >= hardFrom && hour2 < dTo;
        if ((hardCap || sleptTonightMin < (Number(adc.minSleptMin) || 45)) && !justWoken) {
          writeLastPickAt(now);
          return { pick: '__sleep__', sleep: true, forced: true, reason: 'awake-deadline',
            note: hardCap ? '熬过头了——手里的东西放下，去睡了' : '熬到这份上实在撑不住了，手里的东西放下就睡了' };
        }
      }
    }
  }
  const busyMs = now - (Number(st.at) || now);
  if (busyMs < (Number(c.boredAfterMs) || 1800000)) return null;   // 还没玩腻
  if ((typeof rnd === 'function' ? rnd() : Math.random()) > (Number(c.boredChance) || 0.12)) return null;
  const hit = scheduleSlotOf(cfg, now);
  if (!hit) return null;
  // 候选里排除"正在做的这件"（按事项词出现在当前 what 里判重）
  const cur = String(st.what || '');
  // NIGHT-SLEEP-FROM-BUSY（2026-10-04，Nono："作息表上她们睡觉的时间没有成功吗"）：
  // 旧版把「睡觉」从玩腻换事候选里整个剔除（"睡觉走正门"）——但正门骰子只认
  // status=awake，busy 状态整段跳过判睡（小柚「看风景」卡一夜的死角）。
  // 修：深夜档保留「睡觉」（照正门同款 ×weightBoost），白天照旧剔除。
  const hour = new Date(now).getHours();
  const nbCfg = { ...SELF_STATE_DEFAULTS.schedule?.nightPush, ...((cfg?.selfState?.schedule?.nightPush) || {}) };
  const inNight = nbCfg.enabled !== false && (hour >= (Number(nbCfg.hourFrom) || 23) || hour < (Number(nbCfg.morningTo) || 6));
  const what = {};
  for (const [k, w] of Object.entries(hit.slot.what || {})) {
    if (k === '午睡') continue;                           // 午睡照旧不走换事
    if (k === '睡觉' && !inNight) continue;               // 白天不换去睡觉；深夜放行
    if (cur.includes(k)) continue;                        // 别换回同一件
    what[k] = w;
  }
  if (inNight && '睡觉' in what) {
    what['睡觉'] = (Number(what['睡觉']) || 1) * (Number(nbCfg.weightBoost) || 2);
  }
  const pick = pickFromWhat(what, rnd);
  if (!pick) return null;
  if (pick === '睡觉') {
    return { pick: '__sleep__', sleep: true, note: '玩够了，困意上来了，去睡' };
  }
  const ac = activityOf(pick, cfg?.selfState || {});
  return { pick, note: ac?.next || `玩腻了，换成${pick}` };
}

/**
 * 作息表注入块（prompt.js【此刻状态】用）：只在她闲着且作息表开着时给一行
 * "这个点你本来会在干什么"的参考（不是指令——日程是参考不是规则）。
 * 忙着时不注入（busy 的演化由 selfStateBlock 管，别抢戏）。
 */
export function scheduleBlock(cfg, now = Date.now()) {
  const base = SELF_STATE_DEFAULTS.schedule || {};
  const c = { ...base, ...((cfg?.selfState?.schedule) || {}) };
  if (c.enabled === false) return null;
  const st = readSelfState(now);
  if (String(st.status) !== 'awake') return null;
  const hit = scheduleSlotOf(cfg, now);
  if (!hit) return null;
  const tops = Object.entries(hit.slot.what || {})
    .filter(([k]) => k !== '睡觉')
    .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
    .slice(0, 2)
    .map(([k]) => k);
  if (!tops.length) return null;
  return `【作息·参考】这个点（${String(hit.hour).padStart(2, '0')} 点档）你平时多半在：${tops.join(' / ')}。只是参考——现在没在做也正常，聊天里自然带出你现在的生活状态就好，别报日程。`;
}


/**
 * 提示词注入段（prompt.js【此刻状态】用）。返回 string 或 null。
 * 覆盖三种情况：刚被喊醒（演迷糊）、清醒但说过要睡（别兴奋）、正在忙（贴合着说）。
 */
// ═══ 追发/刷屏/撞车三闸（2026-10-04，Nono"全修了"②④，纯函数可单测）═══════════
// ── OWNER-GOODNIGHT-CURFEW：哥哥说了晚安之后的追发宵禁 ──
// 实锤（10-04 凌晨家庭群）：Nono 三连晚安（01:31:14 进被窝 / 01:31:50 好 / 01:32:55
// 行我先睡了）之后——小柚 01:32:02 反问"你不是说进被窝了吗"，桐子 01:32:56
// （晚安后 1 秒）@他问拼装进度。哥哥都躺下了还追着问。
// 规则：哥哥在这个会话**最新的一条**话是晚安/就寝宣告 → 宵禁：追着他说的话
//（@他/称呼他）一律拦；纯告别短句（"晚安～""嗯"）放行；他之后又说了任何话 =
// 人还醒着，宵禁自动解除（不用等过期）。
export const GOODNIGHT_CURFEW_DEFAULTS = {
  enabled: true,
  quietMs: 5 * 60 * 1000,      // 第一段：哥哥刚说晚安的这几分钟 = 收声窗口（非告别一律不发）
  maxMs: 45 * 60 * 1000        // 宵禁最长挂这么久（自动解除，防时钟漂移锁死）
};

// 哥哥的"晚安/就寝"宣告（只对他最新的那条话判，60 字内——长文是聊天不是宣告）
// CITE-FIX（2026-10-27 13:2x，家群实锤）：**必须先剥引用块再判**。
// 实锤：他 12:33:24 引用小柚「…要不你再去眯一会儿？」回了一句「都十二点半了@你」，
// 引用块里的「眯一会儿」命中旧词表 → 判成"他刚说晚安" → 收声窗 5 分钟 → 椿花
// 两句话被 GOODNIGHT-CURFEW 静音。引用的是**别人/她自己**的话，不是他的宣告。
// 同时把「眯一会儿」从词表删掉：那是"再睡会儿"的日常口语，不是就寝宣告。
const OWNER_GOODNIGHT_RE = /(晚安|先睡了|去睡了|睡(?:了|觉)了|进被窝|钻被窝|该睡了|该睡觉了|该睡啦|躺下了|休息了|去躺着)/;
// 宵禁期内唯一放行的对哥哥的话：纯告别短句
const PURE_FAREWELL_RE = /^(?:嗯+|哦+|噢+|好+|好嘞|好叭|好吧|乖|抱抱|摸摸(?:头)?|晚安|睡了|睡吧|好梦|做个好梦|安|晚安好梦|你也是|你也早点(?:睡|休息)|明天见)[\s，,。!！~～…·]*(?:哥|哥哥|大哥|亲爱的)?[\s，,。!！~～…·]*$/;
// 第二段（收声窗口过后）：只拦"追着哥哥说"的话——句子里带"哥"或 @ 了哥哥
const OWNER_ADDRESS_RE = /哥/;

/** 剥掉开头的 [引用 …] 块（支持嵌套，和 prompt.js 的 splitQuotePrefix 同一口径）。 */
function stripQuotePrefix(text) {
  const t = String(text ?? '');
  if (!t.startsWith('[引用 ')) return t;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '[') depth++;
    else if (t[i] === ']') {
      depth--;
      if (depth === 0) return t.slice(i + 1).trim();
    }
  }
  return '';   // 括号没配平：整条当引用块，正文为空
}

export function ownerGoodnightHit(text) {
  const t = stripQuotePrefix(String(text ?? '').trim());
  if (!t || t.length > 60) return false;
  return OWNER_GOODNIGHT_RE.test(t);
}

/**
 * 宵禁判定（sender 出口用）。两段式：
 *   · 0~quietMs（刚说完晚安）：非告别短句一律不发（收声）；
 *   · quietMs~maxMs：只拦追着哥哥说的话（带"哥"字 / @了他）——姊妹之间照常聊。
 * 哥哥之后又说了任何话 → 判据"他最新一条"不再命中 → 宵禁自动解除。
 * @param {object} p { text, ownerLast: {ts,text}|null, atOwner?:boolean, now, cfg }
 */
export function goodnightCurfewBlock({ text, ownerLast = null, atOwner = false, now = Date.now(), cfg = null } = {}) {
  const c = { ...GOODNIGHT_CURFEW_DEFAULTS, ...((cfg?.send?.goodnightCurfew) || {}) };
  if (c.enabled === false) return { drop: false, why: '' };
  if (!ownerLast) return { drop: false, why: '' };
  const at = Number(ownerLast.ts) || 0;
  if (!at || !ownerGoodnightHit(ownerLast.text)) return { drop: false, why: '' };
  const since = now - at;
  if (since > Number(c.maxMs)) return { drop: false, why: '' };
  if (PURE_FAREWELL_RE.test(String(text ?? '').trim())) return { drop: false, why: '' };
  if (since <= Number(c.quietMs)) {
    return { drop: true, why: `哥哥 ${formatClockTime(at)} 刚说晚安（收声窗内），这句先别发` };
  }
  if (atOwner || OWNER_ADDRESS_RE.test(String(text ?? ''))) {
    return { drop: true, why: `哥哥 ${formatClockTime(at)} 已经说晚安了，别再追着他说话` };
  }
  return { drop: false, why: '' };
}

// ── SLEEP-NAG-BRAKE：劝睡句节流 ──
// 实锤（10-04 凌晨大肥鱼群）：椿花 00:56~01:29 把"不早了/都睡吧/都去睡"说了 10 遍
// （tier4 防刷屏刹车对唠叨型内容失效——那套闸管"刷屏"，不管"同一件事反复劝"）。
// 规则：窗口内她自己已经说过劝睡句 → 距上一条不足 minGapMs 的新劝睡句拦下。
export const SLEEP_NAG_BRAKE_DEFAULTS = {
  enabled: true,
  windowMs: 30 * 60 * 1000,
  minGapMs: 30 * 60 * 1000
};

const SLEEP_NAG_RE = /(不早了|不早啦|该睡了|该休息了|都睡吧|都去睡吧?|早点睡|早点休息|去睡吧|快去睡|凌晨了|半夜了|深夜了|都几点了|点[半]?了?还(?!早)|这么晚还不?睡|还没睡|还不睡|别熬夜|还在熬夜)/;

export function sleepNagHit(text) {
  return SLEEP_NAG_RE.test(String(text ?? ''));
}

/** 劝睡节流（sender 出口用）。recentSelf = 她自己在这个会话最近的发言 [{ts,text}]。 */
export function sleepNagBrakeBlock({ text, recentSelf = [], now = Date.now(), cfg = null } = {}) {
  const c = { ...SLEEP_NAG_BRAKE_DEFAULTS, ...((cfg?.send?.sleepNagBrake) || {}) };
  if (c.enabled === false) return { drop: false, why: '' };
  if (!sleepNagHit(text)) return { drop: false, why: '' };
  const win = Number(c.windowMs);
  const last = (Array.isArray(recentSelf) ? recentSelf : [])
    .map((m) => (m && typeof m === 'object' ? m : { ts: 0, text: String(m) }))
    .filter((m) => m && Number(m.ts) > 0 && now - Number(m.ts) < win && sleepNagHit(String(m.text || '')))
    .map((m) => Number(m.ts))
    .sort((a, b) => b - a)[0] || 0;
  if (last && now - last < Number(c.minGapMs)) {
    return { drop: true, why: `劝睡句 ${formatClockTime(last)} 刚说过，${Math.round(Number(c.minGapMs) / 60000)} 分钟内不再唠叨` };
  }
  return { drop: false, why: '' };
}

// ── NIGHT-CHATTER-BRAKE：深夜死群里追着哥说 / 自言自语的限流 ──
// 实锤（10-04 凌晨家庭群）：哥 01:32 睡下（02:13 最后回过一句），02:39~08:46
// 小柚对睡着的哥单机连发 9 条，一条没回照发——宵禁只挂在他"刚说晚安"后的
// 45 分钟，之后无闸；@ 批又绕过 tier4 抽签。
// 规则（深夜~清早 23:00-09:00 生效，晚安/告别白名单永远放行）：
//   ④b 这话是冲哥说的（带"哥"/@了他）+ 哥最新一条话距今 ≥45min → 拦；
//   ④a 会话冷场 ≥45min（最后一条别人发言算起）+ 她自己 30min 内已经发过 → 拦；
//   姊妹间正常夜聊（冷场不足 45min）不受影响。清早段（07-09 点）照旧生效——
//   实锤追发一直发到 08:46「哥哥～醒没醒呀」；哥真醒了（他一说话沉默清零）就自动放行。
export const NIGHT_CHATTER_DEFAULTS = {
  enabled: true,
  nightFrom: 23,
  morningTo: 9,
  masterSilenceMs: 45 * 60 * 1000,   // ④b：哥最新一条话距今超过这个 → 冲哥说的拦
  deadChatMs: 45 * 60 * 1000,        // ④a：最后一条别人发言距今超过这个 = 死群
  throttleMs: 30 * 60 * 1000         // ④a：死群里她自己两条发言的最小间隔
};

export function nightChatterBrake({ text, ownerLast = null, lastOtherTs = 0, lastSelfTs = 0, atOwner = false, now = Date.now(), cfg = null } = {}) {
  const c = { ...NIGHT_CHATTER_DEFAULTS, ...((cfg?.send?.nightChatter) || {}) };
  if (c.enabled === false) return { drop: false, why: '' };
  const hour = new Date(now).getHours();
  if (!(hour >= (Number(c.nightFrom) || 23) || hour < (Number(c.morningTo) || 9))) return { drop: false, why: '' };
  const t = String(text ?? '').trim();
  if (PURE_FAREWELL_RE.test(t)) return { drop: false, why: '' };   // 晚安/告别永远放行
  const masterSilence = ownerLast && Number(ownerLast.ts) > 0 ? now - Number(ownerLast.ts) : Infinity;
  if ((atOwner || OWNER_ADDRESS_RE.test(t)) && masterSilence >= (Number(c.masterSilenceMs) || 45 * 60 * 1000)) {
    return { drop: true, why: `哥 ${formatClockTime(Number(ownerLast.ts))} 之后就没再说过话（${Math.round(masterSilence / 60000)} 分钟），多半睡了，别再冲着他说话` };
  }
  if (Number(lastOtherTs) > 0 && now - Number(lastOtherTs) >= (Number(c.deadChatMs) || 45 * 60 * 1000)) {
    const sinceSelf = Number(lastSelfTs) > 0 ? now - Number(lastSelfTs) : Infinity;
    if (sinceSelf < (Number(c.throttleMs) || 30 * 60 * 1000)) {
      return { drop: true, why: `会话冷场 ${Math.round((now - Number(lastOtherTs)) / 60000)} 分钟，${formatClockTime(Number(lastSelfTs))} 刚自言自语过，${Math.round((Number(c.throttleMs) || 0) / 60000)} 分钟内别再接茬` };
    }
  }
  return { drop: false, why: '' };
}

// ── SCENE-TERMINATION + WAIT-NAG（2026-10-04 午后"全修了"②③④⑧）──────────────
// 实锤（10-04 午后私聊）：哥连弃两单（13:36:27「算了算了不做了，我找椿花一下」→
// 13:40:59「没事了，你继续吃吧」），椿花 13:41~13:49 对沉默的哥刷 32 条等待复读；
// 13:50:13 一个「停」被模型叙事化吸收（「那两个字我看懂了」「忙你的。我在。」）又回
// 2 条——proactive 窗口（13:39:07 开，45%/轮）整整喂了 9 分钟，谁也没拦。
// 五个件：
//   · sceneTerminationHit(text)：哥的硬终止/弃单话术（停/算了/不做了/别等了/你先忙/去找XX…）
//   · sceneTerminate(chatKey, reason)：关主动窗 + 撤演出规范 + 写冷却台账
//   · sceneCooldownActive(chatKey)：proactive 预筛/出口闸用——冷却内不再往戏里推
//   · waitNagBrakeBlock(...)：等待挽留型复读——她自己 minGapMs 内已说过同族话 → 拦（白天版）
//   · sceneLedgerBlock(...)：注入端——私聊场景状态卡（在场人/进度约束）+ 刚被叫停的收尾提醒
// 台账 scene-ledger.json 持久化（重启不清，冷却自然过期）；读不到 → 一律放行，绝不锁死聊天。

export const SCENE_TERMINATION_DEFAULTS = {
  enabled: true,
  cooldownMs: 12 * 60 * 1000        // 终止后：主动轮不出手、等待挽留句不发
};

// 终止/弃单话术。单字「停」只认前后非汉字（"停。""停！"），"停不下来"这类不误伤。
const SCENE_STOP_WORDS = ['停下吧', '停下来', '停下', '停吧', '住手', '算了', '不做了', '不弄了',
  '别弄了', '别做了', '别等了', '不用等了', '就这样吧', '先这样吧', '结束吧', '到此为止',
  '改天吧', '没兴趣了', '撤了', '你先忙'];

export function sceneTerminationHit(text) {
  const t = String(text ?? '');
  if (!t) return null;
  for (const w of SCENE_STOP_WORDS) {
    if (t.includes(w)) return { word: w, why: `命中终止语「${w}」` };
  }
  if (/(?:^|[^一-龥])停(?:[^一-龥]|$)/.test(t)) return { word: '停', why: '命中终止语「停」' };
  const ab = /(?:去找?|找一下?)(?:你)?(?:大姐|二姐|三妹|小柚|桐子|椿花)/.exec(t);
  if (ab) return { word: ab[0], why: `弃单转场（${ab[0]}）` };
  return null;
}

const SCENE_LEDGER_FILE = 'scene-ledger.json';

function readSceneLedgerFile() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, SCENE_LEDGER_FILE), 'utf8').replace(/^\uFEFF/, ''));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch { return {}; }
}

function writeSceneLedgerFile(j) {
  try {
    const f = path.join(DATA_DIR, SCENE_LEDGER_FILE);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, f);
    return true;
  } catch (e) { console.warn('[self-state] 场景台账写盘失败：', e?.message || e); return false; }
}

/** 哥说了终止语 → 记冷却台账 + 关主动窗 + 撤演出规范。返回是否真的记了。 */
export function sceneTerminate(chatKey, reason, now = Date.now(), cfg = null) {
  const c = { ...SCENE_TERMINATION_DEFAULTS, ...((cfg?.send?.sceneTermination) || {}) };
  if (c.enabled === false) return false;
  const j = readSceneLedgerFile();
  j[String(chatKey || '')] = {
    terminatedAt: now,
    reason: String(reason || '停'),
    cooldownUntil: now + (Number(c.cooldownMs) || 12 * 60 * 1000)
  };
  writeSceneLedgerFile(j);
  try { closeProactiveWindow(); } catch { /* 窗口本来就没开 */ }
  try { clearScene(chatKey); } catch { /* 场景标记本来就没有 */ }
  return true;
}

/** 冷却期内？（proactive 预筛 + 出站等待句闸用） */
export function sceneCooldownActive(chatKey, now = Date.now(), cfg = null) {
  const c = { ...SCENE_TERMINATION_DEFAULTS, ...((cfg?.send?.sceneTermination) || {}) };
  if (c.enabled === false) return false;
  const e = readSceneLedgerFile()[String(chatKey || '')];
  return !!(e && now < (Number(e.cooldownUntil) || 0));
}

// 等待挽留型话术（椿花 32 条复读的词族）。词表收紧到"被晾着才说"的话——
// 场景内正常台词（"我这就过去""你要过来我等你"）不带这些词，不误伤。
const WAIT_NAG_RE = /(等你|候着|守着|我在等|坐这儿|坐这|坐那儿|坐在原|碗也?洗|碗早洗|忙完|忙你的|不催|催你|回来找我|理我|搭理我|半天了|一句话没有|没回我|还不回|记恨|我还在|我就在)/;

export function waitNagHit(text) {
  return WAIT_NAG_RE.test(String(text ?? ''));
}

export const WAIT_NAG_DEFAULTS = {
  enabled: true,
  windowMs: 20 * 60 * 1000,     // 往回看这么多
  minGapMs: 10 * 60 * 1000      // 同族话最小间隔
};

/** 等待挽留节流（sender 出口用）。她自己 minGapMs 内已说过同族话 → 这条拦下。 */
export function waitNagBrakeBlock({ text, recentSelf = [], ownerLast = null, now = Date.now(), cfg = null } = {}) {
  const c = { ...WAIT_NAG_DEFAULTS, ...((cfg?.send?.waitNagBrake) || {}) };
  if (c.enabled === false) return { drop: false, why: '' };
  if (!waitNagHit(text)) return { drop: false, why: '' };
  const win = Number(c.windowMs);
  const last = (Array.isArray(recentSelf) ? recentSelf : [])
    .map((m) => (m && typeof m === 'object' ? m : { ts: 0, text: String(m) }))
    .filter((m) => m && Number(m.ts) > 0 && now - Number(m.ts) < win && waitNagHit(String(m.text || '')))
    .map((m) => Number(m.ts))
    .sort((a, b) => b - a)[0] || 0;
  if (last && now - last < Number(c.minGapMs)) {
    return { drop: true, why: `等待挽留句 ${formatClockTime(last)} 刚说过（哥没回就是没回），${Math.round(Number(c.minGapMs) / 60000)} 分钟内别再复读` };
  }
  return { drop: false, why: '' };
}

// ── ECHO-BRAKE（2026-10-07 晚，"乱言乱语"①）────────────────────────────────
// 实锤（10-07 白天两群）：桐子把「喷涂还挂着呢——渗线液再挪一次就埋了」原样复读 7 次，
// 椿花「今儿下午不碰针了，手眼都懒」复读 10+ 次、「桐子那炉四块」数账数了 5 遍——
// 全是"场景陈述型"复读，不在等待挽留词表里，旧闸全漏。
// 修法：滑动窗口 4-gram 指纹。她自己 windowMs 内发过的话，若与这条共享的 4-gram
// 覆盖率 ≥ 阈值 → 拦下重生成。中文字符 2-gram 兜底短句。阈值 0.35：正常引用回话
// （引用后改写）不会命中，整段复述才命中。
export const ECHO_DEFAULTS = {
  enabled: true,
  windowMs: 90 * 60 * 1000,     // 往回看 90 分钟
  threshold: 0.35,              // 4-gram 覆盖率阈值
  minLen: 12                    // 短于这个长度不查（"嗯""早"不该拦）
};

function __echoGrams(text) {
  const t = String(text || '').replace(/\s+/g, '').replace(/[（(].*?[)）]/g, '');  // 去空白和动作括号
  const grams = new Set();
  if (t.length < 4) {
    if (t.length >= 2) grams.add(t);
    return grams;
  }
  for (let i = 0; i + 4 <= t.length; i++) grams.add(t.slice(i, i + 4));
  // 短文本 4-gram 太少，2-gram 补齐保证可比
  if (t.length < 8) for (let i = 0; i + 2 <= t.length; i++) grams.add(t.slice(i, i + 2));
  return grams;
}

export function echoBrakeBlock({ text, recentSelf = [], now = Date.now(), cfg = null } = {}) {
  const c = { ...ECHO_DEFAULTS, ...((cfg?.send?.echoBrake) || {}) };
  if (c.enabled === false) return { drop: false, why: '' };
  const plain = String(text || '');
  if (plain.replace(/\s+/g, '').length < Number(c.minLen)) return { drop: false, why: '' };
  const grams = __echoGrams(plain);
  if (grams.size < 2) return { drop: false, why: '' };
  const win = Number(c.windowMs);
  for (const m of (Array.isArray(recentSelf) ? recentSelf : [])) {
    if (!m || Number(m.ts) <= 0 || now - Number(m.ts) >= win) continue;
    const old = __echoGrams(String(m.text || ''));
    if (old.size < 2) continue;
    let hit = 0;
    for (const g of grams) if (old.has(g)) hit++;
    const cover = hit / grams.size;
    if (cover >= Number(c.threshold)) {
      return { drop: true, why: `与 ${formatClockTime(Number(m.ts))} 说过的话 ${Math.round(cover * 100)}% 重合（「${String(m.text || '').slice(0, 18)}…」），别复读，换新内容或闭嘴` };
    }
  }
  return { drop: false, why: '' };
}

/** 注入端：私聊场景状态卡 + 刚被叫停的收尾提醒（prompt.js 用）。 */
export function sceneLedgerBlock(cfg, chatKey, now = Date.now()) {
  try {
    if (cfg?.send?.sceneTermination?.enabled === false) return null;
    const key = String(chatKey || '');
    if (!key.startsWith('private:')) return null;
    const parts = [];
    let inScene = false;
    try { inScene = !!readImmersion(key, now); } catch { /* 判不了场景就只发终止段 */ }
    if (inScene) {
      parts.push('【场景状态卡】这个私聊场景里只有你和哥哥两个人。位置、进度、用过的东西，以你们刚说过的话为准，别脑补第三人在场。姊妹的私聊是她们自己的事：没有任何依据就不要断言"大姐/二姐那边都怎样了""轮到我了"这类进度。');
    }
    const led = readSceneLedgerFile()[key];
    if (led && now < (Number(led.cooldownUntil) || 0)) {
      parts.push(`【刚被叫停】哥哥 ${formatClockTime(Number(led.terminatedAt) || now)} 说了「${String(led.reason || '停')}」——场景到此为止。这轮最多一两条收尾（可以有点小情绪），不挽留、不说"我会一直等"、不追问进度、不重复报备，然后自然回到日常。`);
    }
    return parts.length ? parts.join('\n') : null;
  } catch { return null; }
}

// ── STATE-BEAT 台账：同一段生活演出别在两个会话同时演 ──
// 实锤（10-04 凌晨，小柚）：01:29 家庭群"一个人在客厅站到腿麻"，01:31 大肥鱼群
// "刚在窗边站太久了，脚踝都有点麻"——同一个"窗边看风景"的 busy 状态被两个群
// 各演一遍（selfStateBlock 对每个会话都注入同一段状态，模型就在两边各演一次）。
// 出口（sender）记一笔"这条话在叙述当前状态"，注入端发现该状态刚在**别的会话**
// 演过 → 追加"别再重复演这段画面"的提醒。台账在内存（重启清零——是演出提醒不是真理）。
const __beatLedger = [];   // [{ chatKey, at, key }]
const STATE_BEAT_WINDOW_MS = 30 * 60 * 1000;

function __beatKeysOf(what) {
  const w = String(what || '');
  const head = w.split(/[（(]/)[0].trim();
  const keys = new Set();
  if (head.length >= 2) keys.add(head);
  // 事项词表里这一档的**全部词**都算这段戏的"台词指纹"——她的状态写的是「看风景（在窗边
  // 发呆…）」，嘴里说的是「窗边站得脚都麻了」：只认头词永远记不上账，词表整行都要算。
  try {
    const ac = activityOf(w, null);
    if (ac?.word) {
      for (const a of SELF_STATE_DEFAULTS.activities) {
        const words = String(a.words).split(/[\s,，、]+/).filter((x) => x.length >= 2);
        if (words.includes(ac.word)) words.forEach((x) => keys.add(x));
      }
    }
  } catch { /* 词表撞不上就用头词 */ }
  return [...keys];
}

/** 出口记账：这条话真的在叙述当前 busy 状态吗（话里含状态/事项关键词才算记）。 */
export function recordStateBeat(chatKey, text, now = Date.now()) {
  try {
    const st = readSelfState(now);
    if (String(st.status) !== 'busy' || !st.what) return false;
    const keys = __beatKeysOf(st.what);
    const t = String(text || '');
    if (!keys.length || !keys.some((k) => t.includes(k))) return false;
    __beatLedger.push({ chatKey: String(chatKey), at: now, key: keys[0] });
    if (__beatLedger.length > 60) __beatLedger.shift();
    return true;
  } catch { return false; }
}

/** 注入端：当前 busy 状态刚在别的会话被叙述过吗 → 返回撞车的那笔，null=没有。 */
export function beatNarratedElsewhere(chatKey, now = Date.now()) {
  try {
    const st = readSelfState(now);
    if (String(st.status) !== 'busy' || !st.what) return null;
    const keys = __beatKeysOf(st.what);
    if (!keys.length) return null;
    const keySet = new Set(keys);
    return __beatLedger.find((b) => b.chatKey !== String(chatKey || '')
      && keySet.has(b.key) && now - b.at < STATE_BEAT_WINDOW_MS) || null;
  } catch { return null; }
}
// ── ACTIVITY-DETAILS（2026-09-26，Nono："日常活动词库大大丰富——最能影响拟人效果"）─────
// 事项 → 具体微细节（道具/小动作/环境互动）。selfStateBlock 注入当前事项时带上 1~2 条，
// 让她聊日常时有质感（"线头咬断挑掉"vs 泛泛"在缝东西"）。三机位共用；词表可被
// config.selfState.activityDetails 覆盖合并。
const ACTIVITY_DETAILS = {
  '缝': '针脚要对着原来的走线／线头用牙咬断再捋平／顶针卡在中指第二节／布料先在水里抿湿再下针／缝完翻到反面检查有没有绞到',
  '修': '螺丝刀按型号排开／拧不动就垫块布再拧／修完拿纸巾擦掉指印／顺手给合页上点油／工具收进铁盒按长短码好',
  '拼': '零件按流道剪不剪水口都分堆／渗线笔在细节沟里走一道再擦掉溢的／砂纸从400目换到1000目／镊子夹水贴对着位置轻轻按／拼完举到灯下看有没有缝',
  '做饭': '围裙带子在背后打了个活结／切菜的声音砰砰的／尝味道用小勺吹两下再入口／灶上的汤咕嘟咕嘟／关火前撒那把葱花',
  '煮面': '水开才下面条／用筷子拨散防止粘底／卧个蛋要在水面刚冒小泡时／出锅前尝一口咸淡／端碗的时候手垫着抹布',
  '洗澡': '水汽把镜子糊了一层／洗发水泡沫顺着手肘往下淌／脚趾试水温才敢整个人进去／洗完裹浴巾先擦头发梢／浴室的地漏头发团成一小撮',
  '吹头发': '先用毛巾按到半干／吹风机夹在肩膀和耳朵中间／低头吹后脑勺那一片／热风把耳朵吹得发红／吹完用手拨松再照一眼镜子',
  '看风景': '窗台上那只马克杯还剩半杯凉掉的水／玻璃上有呵出的雾就用手指画一道／楼下那只橘猫又在车顶晒太阳／风把窗帘掀起来一角／站久了脚踝发麻才挪开',
  '撸猫': '猫肚皮软软的不敢真揉／指腹从眉骨顺着挠到耳后／猫呼噜声大得像小马达／被猫尾巴扫到手背／猫翻肚皮是陷阱摸了就挨咬',
  '玩游戏': '键盘敲得噼里啪啦／团战前把袖子撸上去／输了摔鼠标又捡回来／赢了一把往椅背一瘫／加载界面的时候才顾上回消息',
  '收拾': '抹布拧到不滴水才擦／东西先归类再上手／床底扫出一只失踪的袜子／擦完的桌面用手背试一下滑不滑／垃圾袋口打两个结',
  '洗衣服': '深色浅色分开两堆／洗衣液倒瓶盖量一盖半／晾衣服先抖平再挂／衣架头拧着挂防风／收的时候抱满怀还有太阳味',
  '刷牙': '泡沫含着说话含糊不清／牙刷45度角打圈／刷到后槽牙会干呕一下／漱口水仰头咕噜咕噜／对着镜子呲牙检查后牙',
  '敷面膜': '精华液糊得手指黏黏／躺下就不能大动怕滑／十五分钟闹钟／揭下来拍拍脸吸收／镜子里那张脸白得发光',
  '吃': '拆包装袋撕到一半怕洒／拿在手里垫着纸巾／掉在身上的碎屑拈起来吃／吃到最后一口要把袋子倒干净／吃完舔一下嘴角',
  '午睡': '趴着睡压出一脸印子／外套盖在身上当被子／睡醒先看一眼手机几点／腿麻得像踩棉花／起来灌半杯水才活过来',
  '贴贴': '把冰的手塞进他衣服下摆／头发蹭得他下巴痒／听他心跳数着数着就慢下来／手指勾他袖口蹭／整个人挂在他手臂上晃'
};

function detailOf(what, cfg) {
  try {
    const w = String(what || '');
    const custom = (cfg?.selfState?.activityDetails) || {};
    for (const [key, val] of Object.entries(custom)) {
      if (w.includes(key)) return Array.isArray(val) ? val.join('／') : String(val);
    }
    for (const [key, val] of Object.entries(ACTIVITY_DETAILS)) {
      if (w.includes(key)) return val;
    }
  } catch { /* ignore */ }
  return '';
}

function selfStateBlockBase(cfg, now = Date.now()) {
  const c = { ...SELF_STATE_DEFAULTS, ...(cfg?.selfState || {}) };
  if (c.enabled === false) return null;
  const s = readSelfState(now);
  // BATH-STATE-STALE：提示词里不许同时出现"还没洗"和"今天已经洗过"（2026-10-29 实锤）。
  if (s.what) s.what = sanitizeBathWhat(s.what, now);
  if (s.status === 'sleeping') {
    return null;   // 睡着时根本不会被唤醒（sleepGate 拦了），这段只在极少数漏网时用
  }
  if (s.wakeAt && now - s.wakeAt < c.wakeMentionMs) {
    const min = Math.max(1, Math.round((now - s.wakeAt) / 60000));
    // CLOCK-QUANT（2026-10-29，Nono："回复速度"）：这段 2,000 字坐在全 prompt 约 78%，
    // 原来写真实分钟数 → **每 60 秒必变一次**，一变就把【别处的事】之后的全部尾部作废；
    // 而它只在被喊醒后的 wakeMentionMs（8 分钟）里存在，恰恰是她最活跃、最需要秒回的时候。
    // 5 分钟下取整：<5 分钟一律说"刚被叫醒"（0 和 4 分钟在体感上没有区别，都是迷糊），
    // 之后按 5 的倍数报。**不删任何提示内容**，只把数字变粗。
    const wakeShow = Math.floor(min / 5) * 5;
    const wakeAgo = wakeShow < 5 ? '刚被叫醒' : `${wakeShow} 分钟前刚被叫醒`;
    // WAKE-SLEEPY（2026-09-20，Nono："中途叫醒时回一句带睡意的'唔…才睡X分钟'，
    // 时间真实从 sleptAt 算——加强睡觉实感"）：叫醒那一下如果距入睡不到 3 小时
    // （是"中途被叫醒"而不是"睡饱了自然醒"），注入明确提示：第一句就带睡意
    // 报出真实睡时长，之后的话音也要拖着没睡醒的调子。
    try {
      const f = selfStatePath();
      const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
      const sleptAt = Number(j?.fatigue?.sleptAt) || 0;
      // self-state 里没有 sleptAt（那是 mood.json fatigue 的）——从 mood 链读：
      const moodF = path.join(path.dirname(selfStatePath()), '..', 'mood.json');
      const sleptAt2 = (() => {
        try { return Number(JSON.parse(fs.readFileSync(moodF, 'utf8'))?.fatigue?.sleptAt) || 0; } catch { return 0; }
      })();
      void sleptAt;
      const sleptFrom = sleptAt2;
      if (sleptFrom > 0 && (now - sleptFrom) < 3 * 3600000) {
        const sleptMin = Math.max(1, Math.round((now - sleptFrom) / 60000));
        // 同一原则：这句在 wakeMentionMs（8 分钟）窗口里每分钟都会变，一并按 5 分钟下取整。
        const sleptShow = Math.max(1, Math.floor(sleptMin / 5) * 5);
        return `【自身状态】才睡着就被叫醒了（睡了 ${sleptShow} 分钟）——第一句话就带着浓浓的睡意（"唔……才睡${sleptShow}分钟……干嘛啊……"这种感觉，用自己的说法），眼睛根本睁不开，说话黏糊、句子短短的${s.what ? `（睡前在：${s.what}）` : ''}。缓过来要好几条消息的时间，别立刻精神。`;
      }
    } catch { /* 读不到入睡时间就按普通刚醒演 */ }
    const wakeTail = wakeShow >= 5 ? `（${wakeShow} 分钟前）` : '';
    return `【自身状态】刚被叫醒${wakeTail}${s.what ? `（之前：${s.what}）` : ''}——还有点迷糊，眼睛没睁开全，回话短一点、带着刚醒的不耐烦或软乎乎，别立刻精神抖擞。`;
  }
  // busy 优先于"刚说过要睡"的困倦提醒：状态只有一份，busy 在 sleeping 之后
  // 写入就意味着她已经起来了、正在做事（比如被叫醒后去倒水）。
  // ACTIVITY-CLOCK（2026-09-18）：按**经过时间 × 事项自然时长**演化——
  //   进行中（<70%）→ 快好了（70%~100%）→ 做完了（>100%，注入"在干下一件"的
  //   自主接续，她有自己的生活节奏，不需要哥哥提醒她该从浴缸里出来了）。
  //   窗口 = 当天（普通事项做完态保留到当天结束，隔天翻篇——"一整天内提到
  //   的现在还在进行的行为"）；出门类（outdoor）不按时长演化，见下。
  if (s.status === 'busy' && s.what) {
    const ac = activityOf(s.what, c);
    const elapsed = now - (Number(s.at) || now);
    // SOCIAL-DAY：进行中活动的"当天有效"也按社会日——半夜 0 点后起的局不算隔天
    const sameDay = socialDayKey(Number(s.at) || now) === socialDayKey(now);
    if (ac?.outdoor) {
      // OUTDOOR（2026-09-18 二调，Nono："早上喊了逛街带出去了，一直没回来 =
      // 还在外面逛街，而且会想着怎么还没回去"）：从出门到回家声明为止都算在外面，
      // 时间越久越惦记。当天有效，隔天当她已经回过家（人总要睡觉）。
      if (!sameDay) return null;
      const h = Math.max(1, Math.round(elapsed / 3600000));
      if (h <= 1) {
        return `【自身状态】你在外面（${s.what}）——刚出去不久，街上/店里的东西正看着呢。人在外面，回话断断续续是正常的（走着看、排队、挑东西）。`;
      }
      if (h <= 4) {
        return `【自身状态】你在外面（${s.what}）已经 ${h} 个小时了——逛得有点久，腿开始酸，可能买了点东西拎着。聊天的语气带点在外面走着的松弛和分心。`;
      }
      return `【自身状态】你出门（${s.what}）已经 ${h} 个小时了还没回去——你自己也觉得逛太久了（想回去了/东西买得差不多了/有点累有点饿），嘴上可能会念叨一句"该回去了"，但回不回是你自己的节奏，不是谁安排的。`;
    }
    if (ac && ac.typicalMin > 0) {
      // RHYTHM：先掷"这一回是正常做完还是提前收手"（同一天稳定），再算实际时长。
      const __plan = activityPlan(ac, s.what, Number(s.at) || now) || {
        spanMs: ac.typicalMin * 60000, nextMin: ac.nextMin || 0, finish: ac.finish, next: ac.next, early: false
      };
      const durMs = __plan.spanMs || ac.typicalMin * 60000;
      const pct = elapsed / durMs;
      // TIME-SENSE（2026-09-25，Nono："洗40分钟且一直在浴室里只能蒙蒙地说话"）：
      // 沉浸类活动（洗澡/做饭）期间注入**沉浸锁**——人泡在水里/守在灶前，
      // 回话只能蒙蒙的短句（隔水喊话的质感），不能正常长篇聊天，更不能说"已经洗好了"。
      if (ac.immersive && pct < 1.0) {
        const min = Math.max(1, Math.round(elapsed / 60000));
        const total = Math.max(1, Math.round(durMs / 60000));
        const __det = detailOf(s.what, c);
        return `【自身状态】你正在${s.what}——已经 ${min} 分钟，这事正常要 ${total} 分钟左右，**现在还在中途**（${__plan.finish}之前的进行态）。${__det ? `
- 此刻水汽/蒸汽里的具体细节（隔水喊话时带一点）：${__det}。` : ''}
- 你人在浴室/灶前，手上有水、腾不出手打字：回话只能是**隔水喊话式的蒙蒙短句**（3~10 字，像"…在洗…等下""水开着呢…说什么"），一句就够，别正常聊天、别发长句。
- **绝不能说"洗好了/做完了"**——没到时间就是没做完；被问到就回"还得一会儿"。
- 要是有急事（哥哥连着叫你），可以回一句"…先这样，我擦一下就出来"，但也只是**出来**的动作，不是已经洗完。`;
      }
      if (pct < 0.7) {
        const __det = detailOf(s.what, c);
        return `【自身状态】你正在做的事：${s.what}（还在进行中，这事正常要 ${Math.max(1, Math.round(durMs / 60000))} 分钟）。回话要贴合这个状态——可以被聊天打断一下，但别表现得百无聊赖，也别忘掉自己刚才在干什么。**没到时间别说"弄完了"**——要说进度也是"快了"。${__det ? `
- 这件事的具体质感（挑一两个自然带进话里，别报清单）：${__det}。` : ''}`;
      }
      if (pct < 1.15) {
        const __det = detailOf(s.what, c);
        return `【自身状态】你正在做的事：${s.what}——已经差不多了（${__plan.finish}），再有几分钟就完事。回话里可以带着"快弄完了"的松动感，别演成刚开始。${__det ? `
- 收尾阶段的具体小动作（自然带进话里）：${__det}。` : ''}`;
      }
      // 做完了：自主接续（她不会原地定格等指令）
      if (!sameDay) return null;
      // RHYTHM-EXPIRE（2026-10-21）：正常时长 + 余味（nextMin）都过了 = 这件事翻篇了。
      // 这里**返回 null**（不注入任何"此刻"锚），而不是继续念"你早就做完了"——
      // 那句会在上下文里反复提醒她"刚才在吃饭/在洗澡"，正是死锁的一半。
      // 不是禁令：她想再吃一口、想接着说这顿饭都行，只是没人再告诉她"你正在吃"。
      const afterMs = Math.max(0, Number(__plan.nextMin) || 0) * 60000;
      if (elapsed - durMs > afterMs) return null;
      const min = Math.max(1, Math.round((elapsed - durMs) / 60000));
      const agoWord = min < 60 ? `${min} 分钟前` : `${Math.round(min / 60)} 小时前`;
      const __det = detailOf(s.what, c);
      return `【自身状态】${s.what}——${agoWord}就已经做完了，你早就${__plan.next}。这是你自己安排的（不用跟谁汇报），聊到现在很自然；如果聊到刚才那件事，记得用"已经弄完了"的过去时态说。${__det ? `
- 刚才那件事留下的手上余感/痕迹（聊到时可以自然提起）：${__det}。` : ''}`;
    }
    // 未识别事项：老逻辑（busyAutoMs 内=还在进行中）
    if (Number(s.at) && now - s.at < c.busyAutoMs) {
      return `【自身状态】你正在做的事：${s.what}（还在进行中）。回话要贴合这个状态——可以被聊天打断一下，但别表现得百无聊赖，也别忘掉自己刚才在干什么。`;
    }
  }
  if (s.at && now - s.at < c.awakeGraceMs && s.what) {
    const min = Math.max(1, Math.round((now - s.at) / 60000));
    // SAID-SLEEP-QUANT（2026-10-30，Nono："回复速度有点太慢了"）：
    // 这句原来报真实分钟数（27 分钟前 → 28 分钟前 → 29 分钟前），而 awakeGraceMs
    // 窗口有好几个小时，等于**每分钟必变一次**。实测平台私聊连续 4 轮的第一分歧点
    // 全部精确落在这一个数字上，它身后 1000+ 字的状态区每轮全量重算。
    // 按 10 分钟下取整：<10 分钟说"刚才"（她刚说完要睡，体感就是"刚才"），之后按
    // 10 的倍数报。**没有删掉这条提示**，困倦约束原样保留，只让数字变粗。
    const saidShow = Math.floor(min / 10) * 10;
    const saidAgo = saidShow < 10 ? '刚才' : `${saidShow} 分钟前`;
    return `【自身状态】你 ${saidAgo}刚说过「${s.what.slice(0, 30)}」——言犹在耳：除非他找你有事，否则别兴致勃勃主动接话，回了也该是困倦、简短的。`;
  }
  return null;
}

/**
 * 对外入口（原 selfStateBlock）：基础状态注入 + 跨会话撞车提醒（STATE-BEAT）。
 * chatKey 由调用方传入（prompt.js 的 ctx.chatKey）——不传就没有撞车检测（行为同旧版）。
 */
export function selfStateBlock(cfg, now = Date.now(), chatKey = '') {
  const base = selfStateBlockBase(cfg, now);
  if (!base) return null;
  try {
    const hit = chatKey ? beatNarratedElsewhere(chatKey, now) : null;
    if (hit) {
      return base
        + `\n- ⚠【别撞自己的戏】「${hit.key}」这段你刚在**另一个对话**里说过/演过（那边的人已经看到你在忙这个了）。这里是另一个房间：别再重复演这段画面（别再报"站着/站到麻/看了多久"同款内容），自然跳过，或者换别的事说。`;
    }
  } catch { /* 台账坏了不影响基础注入 */ }
  return base;
}
