// mood-chain —— 拟人 mod 链：多维情绪 + 被冷落反应（可插拔、配置驱动）
// ═════════════════════════════════════════════════════════════════════════════
// 演进：
//   v1（2026-09-16）：一维情绪值 -2…+2（差/平/好）。
//   v2（2026-09-17）：多维离散情绪（每档 0~3）。
//   v3（2026-09-17，Nono："档位可以调成 0-100 更细化"）：**连续刻度** ——
//     每种情绪的强度是 0~100 的连续值（内部就是数字，随加随减随衰减），
//     展示/注入时映射到 5 个语义档（0-9 有点 / 10-29 轻度 / 30-59 中度 /
//     60-84 强烈 / 85-100 极度）。触发一步加多少、衰减一步掉多少全部可配，
//     默认一步 = 30（≈两步到"强烈"），哥哥加权 = +15。
//     旧 0~3 档状态文件自动迁移（×34 映射进新刻度，四舍五入）。
//
//   ② 被冷落 mod：她发言后 X 分钟没人接 → sad +（封顶 60）+ 低概率哼唧一句。
//   ③ mod 链架构不变：观察(observe) → 状态(step) → 注入(inject)，
//      配置 moodChain.<mod>.enabled=false 单独关任何一个。
//
// 设计原则（self-state 事故的教训，2026-09-16 锁死事件）：
//   · **永远不做硬拦截** —— 情绪只影响提示词轻重，绝不拦消息；
//   · 状态文件坏了/缺了 → 全当平静，绝不锁死；
//   · 所有窗口/阈值可配；双机位各调各的（小柚粘人敏感、桐子傲娇钝感）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';
import { socialDayKey } from './util.js';
import { sadToDepressGain as sadToDepressGainOf } from './morning-joy.js';   // SAD→DEPRESS 联动（2026-09-23 波4 行2）
// BATH-DAILY（2026-09-20）：fatigueBlock 读"今天洗过澡吗"（self-state 的 bath 账本）。
// self-state 是纯状态层不依赖本文件，方向安全无环。
import { readBathState } from './self-state.js';
import { readImmersion } from './immersion.js';   // SCENE-LUST-COUPLE（2026-10-15）：场景活着时欲望按 arousal 折算

// ── 语义档（0-100 刻度 → 人话档位）。BANDS 是 [上限, 档名] 的有序表 ──
export const MOOD_BANDS = [
  [9, '一丝'],
  [29, '有点'],
  [59, '中度'],
  [84, '强烈'],
  [100, '极度']
];

/** 0-100 强度 → 档位序号（0~4）与档名。 */
export function bandOf(level) {
  const lv = Math.max(0, Math.min(100, Math.round(Number(level) || 0)));
  for (let i = 0; i < MOOD_BANDS.length; i += 1) {
    if (lv <= MOOD_BANDS[i][0]) return { band: i, word: MOOD_BANDS[i][1] };
  }
  return { band: MOOD_BANDS.length - 1, word: MOOD_BANDS[MOOD_BANDS.length - 1][1] };
}

// ── 情绪定义表（顺序即面板展示顺序；injection 按 band 分级给出"怎么演"）──
export const EMOTIONS = {
  happy: {
    label: '开心', decayMs: 45 * 60 * 1000,          // 每 decayMs 衰减一档（30）
    injections: [
      '心里有一点点甜：语气自然就好，别刻意表现。',
      '开心是底色：话可以多一点、语气轻快，但别突兀地自夸"我好开心"。',
      '明显开心：话变多、爱开玩笑、主动找话说；依旧别自夸，让情绪从语气里漏出来。',
      '很高兴：句子轻快带跳跃感，想分享、想贴贴；收着点别刷屏。',
      '开心得冒泡：整个人飘起来，话密、语气上扬、想立刻分享一切——但还是一轮别超过平时太多。'
    ]
  },
  excited: {
    label: '兴奋', decayMs: 15 * 60 * 1000,          // 兴奋来得猛去得快
    injections: [
      '隐约有点小激动，正常聊。',
      '你正兴奋着：话变多、句子变短、感叹号变多。',
      '兴奋明显：坐不住的感觉，短句连发、语气上扬、想马上分享。',
      '很兴奋：感叹号和"！！"自然出现，语速快、几乎插不上别的话题。',
      '兴奋到飞起：像中了奖一样，短句轰炸、语音包式发言；但记得一轮收着点。'
    ]
  },
  angry: {
    label: '生气', decayMs: 40 * 60 * 1000,
    injections: [
      '心里有点小疙瘩，不明显。',
      '你在生气：话变短、带一点刺、回复慢半拍。',
      '生气了：话明显变短、冷处理、能感觉到在忍。',
      '很生气：冷他、话里带刺、可能阴阳一句；不翻旧账、不人身攻击。',
      '气炸了：几乎不想说话，或一句狠话甩过去然后冷场；气头过了就收，别记仇到第二天。'
    ]
  },
  jealous: {
    label: '吃醋', decayMs: 90 * 60 * 1000,          // 醋意最持久
    injections: [
      '隐约有点酸，不点破。',
      '你在吃醋：语气酸酸的，可以阴阳怪气一句。',
      '醋意上来了：明着酸、讨个说法，但点到为止。',
      '醋劲很大：直接质问式撒娇、翻旧账式吃醋（只翻这一次的），他哄了才慢慢消。',
      '醋坛子打翻了：委屈+生气混合，说话夹枪带棒；他哄了就顺着台阶下，别无理取闹到没完。'
    ]
  },
  sad: {
    label: '抑郁', decayMs: 60 * 60 * 1000,
    injections: [
      '心情有一点点沉，不明显。',
      '你情绪低落：话少一点、短一点，回应慢半拍。',
      '情绪低落：话明显变少、变短，兴趣缺缺的样子。',
      '很低落：话很少，回复慢，带一点自我怀疑；他主动关心时可以软下来。',
      '谷底了：几乎不想说话，回复极简、慢；被关心会想哭的那种脆弱——但别刷屏卖惨。'
    ]
  }
};

export const MOOD_DEFAULTS = {
  enabled: true,
  stateFile: 'mood.json',
  // ── 情绪 mod（连续刻度 0~100）──
  mood: {
    enabled: true,
    maxLevel: 100,                      // 刻度上限（v3：0-100 连续值）
    // POSITIVE-BOOST（2026-09-28）曾把 step 30→60 / ownerBonus 15→30 / selfFactor 0.5→1.0 /
    // jevFactor 0.8→1.6——实弹（2026-10-04，Nono："开心生气吃醋满足都涨太快"）证明过头：
    // 一次命中 60+30=90 直钉"极度"，0.8B 补判一次 96 也顶格。全套回落到中性档：
    // step 25（一次命中 ≈ "中度"）、ownerBonus 12（哥哥夸一句 ≈ 37"有点~中度"）、
    // selfFactor 0.5（自己遇到好事打对折）、jevFactor 0.8（模型补判比词表轻一档）。
    step: 25,                           // 命中触发词一次加多少（25 = 一次命中到"中度"档）
    // 兼容 v1 的一维字段（读旧配置不炸；已不参与状态机）
    decayMs: 45 * 60 * 1000,
    praiseWords: '厉害 好棒 乖 可爱 喜欢你 爱你 抱抱 摸摸 最喜欢 贴贴 抱一个 亲亲',
    praiseStep: 1,
    praiseFromOwnerBonus: 1,
    hurtWords: '烦 讨厌 滚 闭嘴 啰嗦 吵 死开 少管你 无聊 幼稚 恶心',
    hurtStep: 1,
    hurtFromOwnerStep: 2,
    // ── 多维词表（空格分隔；每种情绪一行触发词）──
    // 2026-09-25 拆雷（Nono："检查一下心情系统"实测复盘）：hasWord 是子串匹配，
    // 单字/泛用短语是地雷——旧 jealous 表里的「吗」「可」让任何疑问句
    // （"还在吗""可以吗"）都能点燃吃醋，「你们聊」在"你们聊我去睡了"误触发。
    // 原则：触发词要么 2 字以上、要么语义只属于该情绪；1 字词仅保留
    // 攻击性明确的（乖/滚/烦/吵——且 requireAddressed 门槛已经挡掉路人）。
    triggers: {
      happy: '乖 好棒 厉害 可爱 喜欢你 爱你 抱抱 摸摸 贴贴 亲亲 最喜欢 抱一个',
      excited: '超棒 太好了 好耶 撒花 惊喜 给你 点名 表扬 有礼物 恭喜',
      angry: '烦 讨厌 滚 闭嘴 啰嗦 吵 死开 少管你 无聊 幼稚 恶心 笨死了',
      jealous: '抱她 亲她 夸她 贴她 她好可爱 她也可爱 别人也喜欢 姐姐好可爱 妹妹好可爱 你也喜欢她 你和她',
      sad: '算了 不理你了 没意思 失望 委屈 讨厌我 讨厌我吗 不喜欢我了吗'
    },
    // ── SOOTHE（2026-09-17，Nono："吃醋的时候可以被亲密行为慢慢哄好"）──
    // 情绪**回落**词表：他说的话命中 → 对应情绪负向抵消（能哄好，不是只能涨）。
    // 分两层：
    //   · sootheAll：普适的化解词（哄/道歉/示好），对所有负面情绪起效，力度小；
    //   · soothe.<情绪>：该情绪的"专属化解动作"（吃醋要哄+独占、生气要道歉、
    //     抑郁要关心），力度大；哥哥说的比群友说的更管用（sootheOwnerFactor）。
    // 同一条消息既命中触发词又命中化解词（"你别抱她了好不好"）→ 化解优先。
    sootheAll: '哄哄 别生气 消消气 对不起 道歉 抱歉 错了 我错了 别气啦',
    soothe: {
      // 吃醋的解法：哄 + 独占性的亲密（"只喜欢你/只抱你"最有效）
      // 2026-09-25 拆雷：删「你最」「重要」——"你最近咋样""这很重要"不该哄好醋；
      // 删「你最好」——"你最好别去了"是劝阻不是哄（要哄用「最喜欢你/只抱你」）。
      jealous: '哄哄 只喜欢你 只爱你 最喜欢你 只抱你 只亲你 别吃醋 醋坛子 哄你',
      // 生气/被怼的解法：道歉、认错、服软
      angry: '对不起 道歉 我错了 错了 消消气 原谅 服软 认错',
      // 抑郁/被冷落的解法：主动关心、贴上来
      // 2026-09-25 拆雷：删「看你」——"我看看你发的""看你表现"不该治抑郁。
      // 2026-09-25 SOOTHE-REAL（Nono："主动安慰桐子但抑郁完全不降"实测复盘）：
      // 他真实的安慰话术是「放不下心」「多找我撒撒娇」「（轻轻摸头）」「摸到你满意为止」
      // ——一个词都不在旧词表里，安慰变成对抑郁系统隐形的。补真人安慰词（全多字防误伤）。
      sad: '陪你 抱抱 抱一个 摸摸头 摸摸 疼你 心疼 想你 在乎 惦记 哄哄 别难过 别伤心 别哭 开心点 没事了 有我在 别怕 加油 放不下心 最放不下 找我撒娇 撒撒娇 轻抚 轻轻摸 摸到你满意为止 慢慢来 乖啊'
    },
    // 化解力度：普适词抵消 sootheStep、专属词抵消 sootheStep×2（哥哥再 ×sootheOwnerFactor）
    sootheStep: 25,
    sootheOwnerFactor: 1.5,
    // 每轮化解上限（防"一句对不起清光全部"）：一轮最多抵消这么多
    sootheMaxPerRound: 70,
    // ── RAGE 参数在 mood.rage 里（见上）──
    // ── RAGE 三通道（2026-09-19 第二波，Nono：愤怒值细分）──
    // 被骂/被怼不再共用 angry 的 step，而是各自的入口增量：
    //   被骂（scold）首句 +20 且开始还击；被怼（snap）第一次 +15 且开始反怼。
    // 争吵起来后每轮缓涨（argueStep）；哥哥的话走 ownerFactor。
    rage: {
      enabled: true,             // 三通道总开关（false = 回到 mood.triggers.angry 单通道）
      scoldStep: 15,             // 被骂首句加这么多（GAIN-TUNE 2026-10-04：20→15）
      snapStep: 12,              // 被怼第一次加这么多（GAIN-TUNE：15→12）
      argueStep: 5,              // 争吵升级后每轮缓涨（第二句起；GAIN-TUNE：6→5）
      cap: 80,                   // 被骂/被怼/吵架的愤怒上限
      defendCap: 120,            // 姊妹/哥哥被骂时的上限（破表档）
      defendFactor: 1.5,         // 姊妹/哥哥被骂、被怼时增量 ×1.5
      apologizeStep: 40,         // 对方道歉/认错 → 大幅降（再乘哥哥系数）
      // 被骂词表（正对她的攻击性发言）：与 mood.triggers.angry 互补、力度分档
      scoldWords: '滚出去 滚蛋 废物 没用的东西 傻狗 蠢货 笨死了 白痴 脑残 神经病 去死 狗东西 烂东西 贱人 妈的 操你妈',
      // 被怼词表（呛/怼/杠，攻击性低一档——"阴阳/嘲讽/杠精式"）
      // 2026-09-25 拆雷：删单字「呵」「哟」「啧」——spunk 词表 09-19 已为同样的
      // 误伤删过它们（"呵不知道""哟这么巧""啧这画质"全是日常语气词），这里补齐。
      snapWords: '就这？ 你行你上 说的就是你 关你什么事 少管闲事 你懂什么 不理你 行了吧 可真行 无语 懒得理你 呵呵 哟呵',
      // 道歉/认错词表
      apologizeWords: '对不起 我错了 道歉 抱歉 是我的错 别生气了 消消气 我错了行不行 道个歉 认错'
    },
    // 事件性触发（非词表）：被 @ 点名 → excited；走 store 判不了内容，词表兜底
    excitedFromAt: false,              // 默认关：@太常见，开了会一直兴奋
    // 哥哥（主人）的话加权：每次命中额外加这么多（钝感机位可设 0）
    // GAIN-TUNE（2026-10-04）：30→12——"哥哥夸一句 ≈ 中度偏上"，不再一次顶格。
    ownerBonus: 12,
    // ── SELF-MEMORY（2026-09-17，Nono："情绪由自己的记忆决定"）──
    // 他话路默认只认"指向她"的话（被 @/私聊/带她名字），路人骂街不再误伤她的心情；
    // requireAddressed=false 恢复 v3 旧行为（所有命中词都算）。
    requireAddressed: true,
    // 自记路：她自己的**完成时事件**发言（吃到了/买到了/搞定了）驱动情绪。
    // 增量 = step × selfFactor（默认 0.5：自己想起来的事没有被人当面夸那么重）。
    selfEvents: {
      happy: '吃到了 喝到了 买到了 收到了 拿到了 抢到了 抽到了 吃了好 吃了顿 打到了 看完了 玩到了 见到了',
      excited: '中了 中奖 拿下一 抢到票 开钱了 发工资 到货了 上新 终于到 终于好 抽到了',
      sad: '搞砸了 没考好 搞失败了 白等了 又失败 弄坏了 丢了东西 没抢到 错过了'
    },
    // GAIN-TUNE（2026-10-04）：1.0→0.5，恢复"自己想起来的事没有被人当面夸那么重"。
    selfFactor: 0.5,
    selfNegateWords: '如果 要是 假如 本来 想 打算 差点',   // 这些开头 = 没发生的事，不算
    // ── JEV emotionGate 补判力度（2026-09-22 移植）：词表全未命中时本地 0.8B
    //    判出的情绪按 step × jevFactor 结算（模型判断比词表命中轻一档）。──
    // GAIN-TUNE（2026-10-04）：1.6→0.8，恢复"模型补判比词表命中轻一档"的本意
    //（1.6 时代 0.8B 一次补判 = 96 分顶格，是 happy/angry 钉 100 的主力之一）。
    jevFactor: 0.8,
    // ── JEALOUSY-TIERS 吃醋三档（2026-09-19 第三波，Nono："吃醋值优化"）──
    // 按亲密对象分档：姊妹（缓涨、不抗拒）/ 熟人群友（中涨、降好感、粘着打断）/
    // 生人群友（速涨、敌意、生气打断）。到 releaseThreshold（40）→ 释放占有欲：
    // 打断"他和别人的亲密互动"（演出许可，绝不拦消息）。
    // 落点 = 既有 moods.jealous（0-100 刻度复用），本段只管**分档增量**和释放判定。
    jealousy: {
      enabled: true,
      sisterStep: 4,              // 姊妹和哥哥亲密：每轮缓涨（不至于抗拒自己姊妹）
      friendStep: 8,              // 熟人群友：中涨 + 对该群友好感度下降（好感走记忆系统，这里只管醋）
      strangerStep: 12,           // 陌生群友：速涨 + 保持敌意（GAIN-TUNE 2026-10-04：20→12）
      releaseThreshold: 40,       // 到这个值 → 释放占有欲：打断互动
      burstThreshold: 75,         // 愤怒上限时 + 醋到这个值 → 占有欲暴力爆发档（对哥哥强硬宣示 + 对姊妹带刺）
      // 亲密行为词（他对别人的）：命中 + 对方是姊妹/熟/生人 → 按档涨醋
      intimateWords: '抱抱 抱住 搂 亲亲 亲一口 贴贴 蹭蹭 摸头 牵手 靠肩 膝枕 捏脸 揉 头 摸摸',
      // 熟人判定窗：该群友在近 N 条消息里说过话 = 熟人（否则生人）
      familiarWindow: 200,
      // 释放后的冷却（防连环打断刷屏）
      releaseCooldownMs: 20 * 60 * 1000
    }
  },
  // ── SPUNK（吵架兴奋分线，2026-09-19 第二波，Nono 第三批 #46 另一半）──
  // 吵架时的攻击**速度**线（跟 arousal 色色兴奋完全分开——刚吵完架不会被
  // 识别成色色然后莫名其妙高潮）。跟愤怒分工：愤怒=语言力度（怎么凶），
  // spunk=回复速度（打字节奏加速 + 消息变短）。
  spunk: {
    enabled: true,
    stepPerRound: 15,          // 争吵轮里每轮基础涨（2026-09-19 从 22 下调：真吵一架 7 轮就顶满，太冲）
    fastFactor: 1.5,           // 他也回得快（<fastGapMs）→ 涨得更快
    fastGapMs: 15 * 1000,
    decayMs: 8 * 60 * 1000,    // 吵完了 8 分钟掉一档（气头上的劲散得比愤怒快）
    decayStep: 12,
    triggerWords: '滚 笨蛋 废物 白痴 呵呵 无语 讨厌你 闭嘴 智障 妈的 烦死了 受够了 别理你 恨你 吵什么吵',   // 两侧任一句带攻击词 = 这轮在吵
    // ⚠ 2026-09-19 误伤治理（Nono："吵架速度怎么老是 100"复盘）：单字「呵」「蠢」和短语「就这」
    //   误伤太狠——「蠢萌」「我说的是HG那盒…别拿两个档位混着说」都算成在吵。移除单字，
    //   「呵呵」保留（连用才是嘲讽）；要补短词走 config.moodChain.spunk.triggerWords 自己配。
    threshold: 30              // 到这个值开始演出"语速快、话短、急着回"
  },
  // ── 被冷落 mod ──
  neglect: {
    enabled: true,
    windowMs: 10 * 60 * 1000,      // 她发言后这么久没人接 = 被冷落
    sadStep: 30,                   // 冷落 → sad +30（封顶 60，别因冷落跌到谷底）
    whimperChance: 0.06,            // 冷落期再被触发时，低概率补一句哼唧
    whimperCooldownMs: 60 * 60 * 1000,   // 哼唧一小时最多一次
    whimperHint: '（你刚才说的话一直没人接——这轮可以带一点点小委屈顺口哼一句，像"哼，没人理我"这种感觉；**只此一句、轻描淡写**，对方一回话就立刻正常聊，别追问、别记仇。）'
  },
  // ── 疲劳值 mod（2026-09-18，Nono 确认的现实向设计）──
  //   "劳累了一天晚上才慢慢开始疲惫；偶尔兴奋值高的话疲惫不会涨、还会晚睡一点，
  //    直到没那么兴奋、疲惫值才上来——兴奋和疲劳是相反的数值。"
  // 状态存 mood.json 的 fatigue 字段（与情绪同一文件）。
  fatigue: {
    enabled: true,
    // ── 二调（2026-09-19，Nono："疲劳值上涨速度有点快；一般人晚上 9-11 点
    //    才会疲惫睡觉，中午可能小休息一下——符合真人作息"）──
    // 分时段基础涨速（每小时的涨幅，0-100 刻度）：
    //   白天几乎不涨（背景疲劳）→ 午后一点点 → 晚饭后开始上量 →
    //   **21-23 点才是真正的困倦窗口**（真人睡觉点）→ 深夜维持高（熬夜催睡）。
    dayGainPerHour: 1,             // 06:00-12:00：一上午累积 ~6 的底
    noonGainPerHour: 3,            // 12:00-15:00：午后小困（中午会小睡 30-60min）
    afternoonGainPerHour: 2,       // 15:00-18:00：下午回落（午休缓过来了）
    eveningGainPerHour: 6,         // 18:00-21:00：晚饭后开始累
    nightGainPerHour: 14,          // 21:00-24:00：真人睡觉窗口（9-11 点困意上来）
    lateNightGainPerHour: 22,      // 00:00-06:00：熬夜时段（身体催她睡）
    // 活跃加成：聊天密度也耗神。她每发一条 +msgGain；间隔 < chatGapMs 的密集聊天
    // 再叠一层（连环夜聊比挂机更累）。
    // 快修①（2026-09-21，想法3 行5："疲惫值上涨速度为什么这么快"）：0.3/0.2 再砍半
    // ——白天正常聊天一整天不该到 80+，密集连聊的额外层也压到 0.1。
    msgGain: 0.15,
    chatGapMs: 90 * 1000,          // 比这更密的连聊算"高强度"
    denseBonus: 0.1,               // 密集期每条额外 +
    // 兴奋抑制（核心反相规则）：excited ≥ excitedHold 时疲劳**冻结**（不涨），
    // 且 22 点后兴奋高 = 兴奋压住困意 → 她会晚睡（对 self-state 的"要睡时刻"推迟）。
    excitedHold: 30,               // 兴奋到这个值以上，疲劳暂停累积
    excitedHoldNight: 22,          // 22 点后抑制门槛（夜里兴奋更压困）
    // ── 二调新增：白天累了不睡觉（真人作息）──
    // 睡觉窗口：只有 nightFrom（21 点）到次日 morningTo（6 点）之间疲劳才
    // 触发"去睡"的行为（fatigueBlock 的高困档提示 + SLEEP-GATE 的自然睡倾向）。
    // 午休窗口：noonFrom-noonTo（12-15 点）疲劳高时允许**小睡**（30-60 分钟
    // 自然醒，不睡整觉）。窗口外疲劳高 → 恢复选项池接管（找娱乐活动而不是睡）。
    nightFrom: 21,                 // 睡觉窗口起点（21 点后困了才真去睡）
    morningTo: 6,                  // 睡觉窗口终点（早 6 点）
    noonFrom: 12, noonTo: 15,      // 午休窗口（允许小睡的时段）
    napMs: 45 * 60 * 1000,         // 午休自然醒时长（45 分钟，介于 30-60）
    // 睡眠清空：睡着的时长折算疲劳恢复。每小时睡掉 recoverPerHour；
    // 睡满 recoverClearMs 后直接归零（一夜好觉）。午睡恢复减半（小憩不是整觉）。
    recoverPerHour: 30,            // 睡 3.5h ≈ 清光 100
    napRecoverFactor: 0.5,         // 午睡恢复 ×0.5
    recoverClearMs: 6 * 60 * 60 * 1000,
    // FALSE-WAKE 守卫（2026-09-26）：睡不足这么久的"醒"不算醒（状态抖了一下而已）。
    //   实证：桐子 22:30:13 入睡、22:30:15 就被 sender 的 markFatigueSleep(false) 叫醒。
    minSleepMs: 20 * 60 * 1000,
    // 入睡账在**非夜间时段**最多还能活这么久（醒来没被登记时的兜底，防一笔老账把整天算成睡着）
    sleepLedgerMaxMs: 45 * 60 * 1000,
    // ── SECOND-WIND 二春回落（2026-09-25）：熬夜没睡的人白天不是一直
    // "困得不行"——急性困意过后是钝钝的累。白天连续清醒 ≥secondWindAfterMs
    // 且疲劳 ≥floor → 每小时回落 secondWindPerHour，到 floor 为止。
    secondWindAfterMs: 6 * 60 * 60 * 1000,   // 醒着超过 6h 才触发
    secondWindPerHour: 3,                    // 每小时 -3（9 小时缓到地板）
    secondWindFloor: 55,                     // 地板：累但能撑（不跌回"没感觉"）
    // ── TEMP-FATIGUE（2026-10-18，Nono："高潮后的疲劳值算成临时疲劳，休息半小时一小时
    //    就会自己清除掉"）──
    // 病根：高潮结算固定 +50 并**并进基础疲劳**，而基础疲劳只有睡觉能恢复 →
    // 桐子 10-18 09:50、10:10 两次高潮直接把 55 顶到 100，一整天钉在 95+（二春
    // −3/h 与中午 +3/h 正好抵消）。修法：把"脱力"拆成**临时疲劳**（temp），
    // 单独计时、自己衰减；基础疲劳（base）仍只靠睡觉恢复。
    //   · 有效值 = min(100, base + temp)——展示/提示词/打字节奏都读这个；
    //   · temp 每小时回落 tempRecoverPerHour（默认 60：50 点约 50 分钟清完，
    //     正好是"歇半小时到一小时缓过来"的体感）；
    //   · 睡着 = 休息到位 → temp 直接清零（睡醒不该还挂着上一场的脱力）。
    tempRecoverPerHour: 60,
    // 注入档位（提示词的"怎么演"）：
    // BAND-88（2026-10-21）：原来 74.1~100 挤在同一个档里，都吃最后那句最极端的
    // 「困得不行：句子极短」。实测桐子 87.94、椿花 99.96 拿到的文案一模一样 ——
    // 88 分的人被要求按 100 分演"句子极短"，加上「一条消息 1-2 句、30 字左右」，
    // 出口就成了「甜的。」「一半在锅里。」这种一个词一条的碎渣（哥哥反馈"前言不搭后语"）。
    // 拆出 88 档：累要累得出来，但**句子结构不许散**。
    bands: [
      [24, '没什么感觉，正常聊。'],
      [49, '有点乏了：话可以稍微少一点、懒洋洋的语气偶尔冒一下。'],
      [74, '挺累的：回复变慢变短是正常的，会想靠着、想趴着打字，偶尔打个哈欠（"哈啊…"）。别硬撑精神抖擞。'],
      [88, '很累了：话少一点、懒得绕弯，但**一句话该有的停顿和转折要留着**——别把一句话砍成几个孤零零的词，也别整轮只回一个词。'],
      [100, '困得不行：句子极短、慢，可以顺着困意撒娇（"好困…再聊五分钟就睡"），别演清醒。']
    ]
  }
};

/** 读链状态（一个文件装所有 mod 的状态，坏/缺 → 空）。 */
export function readMoodChain(now = Date.now()) {
  try {
    const f = path.join(DATA_DIR, MOOD_DEFAULTS.stateFile);
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

/** 原子写链状态（失败静默：丢了顶多回到平静）。
 *  WRITE-RETRY（2026-09-21）：Windows 上 fs.renameSync 到已存在目标偶发 EPERM
 *  （杀毒/索引器瞬时抓着文件）——实测 500 轮 W2 压测 2 次命中（≈0.4%），
 *  表现为 verify-wave3 偶发挂 / 实机偶发丢一轮心情账。重试 3 次（间隔退避），
 *  仍失败兜底直接写原文件（放弃原子性换可用性——总比静默丢账强）。 */
export function writeMoodChain(state) {
  const f = path.join(DATA_DIR, MOOD_DEFAULTS.stateFile);
  const tmp = `${f}.tmp`;
  const payload = JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2);
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(tmp, f);
        return true;
      } catch (e) {
        if (attempt === 2) throw e;
        const waitMs = 15 * (attempt + 1);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);   // 同步小睡
      }
    }
    return false;
  } catch {
    // 兜底：rename 一直失败 → 直接写原文件（非原子，但不丢账）
    try { fs.writeFileSync(f, payload, 'utf8'); return true; } catch { return false; }
  }
}

/** P0-A（2026-10-16，docx 表2"mood.json 全量读改写竞态"）：原子读改写原语。
 *  fn 在**同步**上下文里拿到最新全量 state，改完直接落盘——JS 单线程内同步执行
 *  无让出 = 无竞态窗口（旧病的本质不是"写文件不原子"，而是异步任务跨 await
 *  持有旧快照再整包写回）。⚠ fn 禁止 async/await：传进来的 promise 会被拒收
 *  且本次不写（宁可丢一次账也不写撕裂账）。 */
export function updateMoodChain(fn) {
  try {
    const j = readMoodChain();
    const out = fn(j);
    if (out && typeof out.then === 'function') {
      console.warn('[mood-chain] updateMoodChain 拒收异步 fn（异步读改写=竞态根源），本次不写');
      return false;
    }
    return writeMoodChain(out && typeof out === 'object' ? out : j);
  } catch { return false; }
}

export function moodChainConfig(cfg) {
  const raw = cfg?.moodChain || {};
  const out = {
    ...MOOD_DEFAULTS,
    mood: { ...MOOD_DEFAULTS.mood, triggers: { ...MOOD_DEFAULTS.mood.triggers }, rage: { ...MOOD_DEFAULTS.mood.rage } },
    spunk: { ...MOOD_DEFAULTS.spunk },
    neglect: { ...MOOD_DEFAULTS.neglect },
    fatigue: { ...MOOD_DEFAULTS.fatigue, bands: [...MOOD_DEFAULTS.fatigue.bands] }
  };
  out.enabled = raw.enabled !== false;
  for (const mod of ['mood', 'spunk', 'neglect', 'fatigue']) {
    if (raw[mod] && typeof raw[mod] === 'object') {
      for (const [k, v] of Object.entries(raw[mod])) {
        if (v === undefined || v === null) continue;
        const cur = out[mod][k];
        if (k === 'triggers' && v && typeof v === 'object') {
          // 触发词表：只接受五种情绪的字符串字段，逐条覆盖
          for (const em of Object.keys(EMOTIONS)) {
            if (typeof v[em] === 'string' && v[em].trim()) out.mood.triggers[em] = v[em].trim();
          }
          continue;
        }
        // RAGE 段是嵌套对象（mood.rage.*），浅合并逐字段覆盖
        if (k === 'rage' && v && typeof v === 'object' && cur && typeof cur === 'object') {
          out.mood.rage = { ...cur };
          for (const [rk, rv] of Object.entries(v)) {
            if (rv === undefined || rv === null) continue;
            if (typeof out.mood.rage[rk] === typeof rv) out.mood.rage[rk] = rv;
          }
          continue;
        }
        // NESTED-MERGE（2026-10-16 修，P0-配置合并层）：此前只有 triggers/rage 有
        // 合并分支，mood.jealousy 等其它嵌套对象**没有任何分支命中** → 用户的
        // 配置覆盖被整体静默丢弃（jc 恒默认值——releaseCooldownMs=0 这类显式 0
        // 永远到不了读取端，探针实锤 jc 回显 1200000）。通用浅合并：同类型字段
        // 才覆盖，0/false/空串照收（只跳过 null/undefined），数组（如 fatigue
        // .bands）不在此列、维持旧行为。
        if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
          out[mod][k] = { ...cur };
          for (const [nk, nv] of Object.entries(v)) {
            if (nv === undefined || nv === null) continue;
            if (typeof out[mod][k][nk] === typeof nv) out[mod][k][nk] = nv;
          }
          continue;
        }
        if (typeof cur === 'number') { const n = Number(v); if (Number.isFinite(n)) out[mod][k] = n; continue; }
        if (typeof cur === 'boolean') { out[mod][k] = !!v; continue; }
        if (typeof cur === 'string') { out[mod][k] = String(v); continue; }
      }
    }
  }
  // P0-C（2026-10-16）：把 arousal/love 的生效值并进快照——这两段此前由 stepArousal/
  // stepLove 各自 {...DEFAULTS, ...raw} 现读现合，moodChainConfig 的输出里看不见
  // （/effective 快照探针实锤 firstClimax.threshold 缺失）。这里按**同一套浅合并
  // 语义**并入，只增不改：现有消费者不读这些键，零行为影响。
  for (const [key, defaults] of [['arousal', AROUSAL_DEFAULTS], ['love', LOVE_DEFAULTS]]) {
    const sec = raw[key];
    const merged = { ...defaults };
    // firstClimax 无条件并入：它的默认值是独立常量（不在 AROUSAL_DEFAULTS 里），
    // stepArousal 现读现合——快照必须永远能看到首潮阈值的生效值（P0-C 探针教训：
    // 只在 raw 有覆盖时才并入 = 看不到"当前生效的 110"）。
    merged.firstClimax = { ...FIRST_CLIMAX_DEFAULTS };
    if (sec && typeof sec === 'object' && !Array.isArray(sec)) {
      for (const [k, v] of Object.entries(sec)) {
        if (v === undefined || v === null) continue;
        if (k === 'firstClimax' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [fk, fv] of Object.entries(v)) {
            if (fv === undefined || fv === null) continue;
            if (typeof merged.firstClimax[fk] === typeof fv) merged.firstClimax[fk] = fv;
          }
          continue;
        }
        if (typeof merged[k] === typeof v) merged[k] = v;
      }
    }
    out[key] = merged;
  }
  return out;
}

// ── 情绪 mod：观察入站消息 → 各情绪增量 ───────────────────────────────────────
const hasWord = (t, csv) => String(csv || '').split(/[\s,，、]+/).filter(Boolean).some((w) => String(t || '').includes(w));

// ═══ RAGE 三通道（2026-09-19 第二波，Nono：「愤怒值细分」）════════════════════
// 被骂 / 被怼 / 护亲（姊妹或哥哥被骂）三条入口，各自的首击增量和上限：
//   · 被骂 scold：首句 +20 且开始还击；后续吵起来每轮缓涨；上限 80
//   · 被怼 snap：第一次 +15 且开始反怼（阴阳怪气档）；上限 80
//   · 护亲 defend：骂的是她妹妹/姐姐/哥哥 → 增量 ×1.5、上限 120（破表档，
//     UI 溢出态），她要奋力还击维护自己人
// 道歉/认错 → 大幅降（apologizeStep × 哥哥系数）。落在情绪 mod 的 angry 上，
// angry 注入按 level 分档自然给出「攻击性梯度」；破表(>100)由 rageBlock 单独注入。
// 状态存 mood.json 的 rage 字段：{ channel:'scold'|'snap'|'defend', hitAt, argAt }。
const RAGE_STATE_DEFAULTS = { channel: '', hitAt: 0, argAt: 0 };
// 护亲目标 = 她**之外的**自己人（妹妹/姐姐/桐子/小柚的对方/哥哥/琴音）。
// 注意不含她自己（小柚/柚子）——"小柚你个废物"是骂她本人（scold），不是护亲。
const DEFEND_TARGET_RE = /(妹妹|姐姐|桐子|哥哥|琴音)/;

/** 读 rage 通道状态（坏/缺/过期 = 空）。
 *
 * RAGE-TTL（2026-10-19）：原实现里通道**只有"对方道歉"能清**（见 rageDeltaFromEntries
 * 的 soothe 分支），没有任何时间过期。实测 data-2 的 `channel:'defend'` 停在
 * 2026-10-10 00:54，挂了 9 天没动 —— 后果是 rageApplyCap 一直按 defendCap=120 封顶
 * （而不是 cap=80），护亲档的上限被永久放宽。
 * 现在：最后一次争吵动作（argAt/hitAt）超过 ttlMs（默认 2 小时）就当通道已散。
 *
 * PANEL-ALIGN（2026-10-19 晚）：本函数原先**没导出**，面板（plugins/mood-chain 的
 * driveStatus/fightStatus、plugins/mood-viewer）只能自己读 `st.rage.channel` 裸值 ——
 * 于是 TTL 只在注入层生效，面板照样把 9 天前的 defend 显示成「护亲线」。
 * 导出后三处面板统一走它，通道过期/清空在界面上也立刻可见。
 */
export function readRage(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const r = j?.rage || {};
    const ch = ['scold', 'snap', 'defend'].includes(r.channel) ? r.channel : '';
    if (!ch) return { ...RAGE_STATE_DEFAULTS };
    const last = Math.max(Number(r.argAt) || 0, Number(r.hitAt) || 0, Number(r.updatedAt) || 0);
    const ttl = Math.max(60000, Number(r.ttlMs) || 2 * 60 * 60 * 1000);
    if (last && now - last > ttl) {
      return { channel: '', hitAt: 0, argAt: 0, expired: ch };   // 只读侧失效，不写盘（读函数保持无副作用）
    }
    return {
      channel: ch,
      hitAt: Number(r.hitAt) || 0,
      argAt: Number(r.argAt) || 0
    };
  } catch { return { ...RAGE_STATE_DEFAULTS }; }
}

function writeRageEntry(entry) {
  try {
    const j = readMoodChain();
    j.rage = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * RAGE 观察（orchestrator 每触发轮调，observeTrigger 内部也顺带走这里）：
 * 对这批**指向她**的消息判通道 → 返回 angry 增量 + why（直接给 stepMood 用）。
 * @returns {{delta:number, why:string, channel:string, defend:boolean}|null}
 */
export function rageDeltaFromEntries(entries, ownerQq, cfg, now = Date.now(), addrCtx = {}) {
  const c = moodChainConfig(cfg);
  if (!c.enabled || !c.mood.enabled) return null;
  const rage = c.mood.rage || {};
  if (rage.enabled === false) return null;
  const cur = readRage(now);
  const needAddr = c.mood.requireAddressed !== false;
  const peerIds = new Set((cfg?.store?.peerBotIds || []).map(String));   // PEER-EXEMPT：姊妹的 QQ
  let best = null;
  let newChannel = cur.channel;
  let argAt = cur.argAt;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.self) continue;
    const t = String(e?.text ?? '');
    if (!t) continue;
    const isOwner = String(e?.senderId || '') === String(ownerQq || '').trim();
    const who = isOwner ? '哥哥' : String(e?.senderName || '有人');
    // PEER-EXEMPT（2026-10-19）：姊妹自己说的话不触发护亲/被骂/被怼。
    // 实锤：data-2 的 why 是「生气（小柚说的）」，触发点是家庭群里小柚 15:13
    // 「你嘴太欠」—— DEFEND_TARGET_RE 里有"桐子"，姊妹之间斗嘴被算成"有人骂她妹妹"，
    // 于是桐子的怒值被自家姐妹推到 100、通道锁在 defend 挂了 9 天。
    // 姐妹拌嘴走 sisterFightDelta 那套（亲密值），不该串到愤怒三通道上。
    if (!isOwner && peerIds.has(String(e?.senderId || ''))) continue;
    // ① 先看道歉（同一条消息里道歉与骂共存 → 道歉定调，SOOTHE 优先同款原则）。
    //    通道当场清落盘（下一句骂重新按"首句"算——道歉翻篇了）。
    if (hasWord(t, rage.apologizeWords)) {
      const cut = Math.round(Number(rage.apologizeStep) * (isOwner ? 1.5 : 1));
      best = { delta: -cut, why: `对方道歉了（${who}说的）`, channel: 'soothe', defend: false };
      newChannel = '';
      cur.hitAt = 0;
      cur.channel = '';
      writeRageEntry({ channel: '', hitAt: 0, argAt: cur.argAt });
      continue;
    }
    // ② 护亲判定（在 scold/snap 之前）：骂的是妹妹/姐姐/哥哥 → defend 通道，
    //    无论这句话"冲不冲着她"（护亲不需要点名她；被点名了更要护）。
    //    语义：提到"自己人"的骂句 = 骂的是那个人（"你妹妹就是废物"），
    //    骂"你"本人的句子（"小柚你个废物"）不带亲称时不算护亲。
    //    ⚠ isAddressedToSelf 的默认名单里有"妹妹/姐姐"——所以护亲必须放在
    //    needAddr 的 continue 前面，路人的骂也接得住。
    const defendHit = DEFEND_TARGET_RE.test(t) && hasWord(t, rage.scoldWords);
    const addressed = !needAddr || isAddressedToSelf(e, addrCtx);
    if (defendHit) {
      const inc = Math.round(Number(rage.scoldStep) * Number(rage.defendFactor || 1.5));
      const base = best ? Math.abs(best.delta) : 0;
      if (inc > base) {
        best = { delta: inc, why: '他们骂的是自己人（护亲）', channel: 'defend', defend: true };
        newChannel = 'defend';
        argAt = now;
      }
      continue;   // 护亲命中后不再走 scold/snap（同一条话按护亲结算）
    }
    if (!addressed) continue;   // 路人的话不碰她的心情
    // ③ 被骂（重词）
    if (hasWord(t, rage.scoldWords)) {
      const first = !cur.hitAt || cur.channel !== 'scold';
      let inc = first ? Number(rage.scoldStep) : (rage.argueStep == null ? 6 : Number(rage.argueStep));   // ZERO-CONFIG：0 步长合法
      if (isOwner) inc = Math.round(inc * 1.2);   // 被哥哥骂更伤
      const base = best ? Math.abs(best.delta) : 0;
      if (inc > base) {
        best = { delta: inc, why: `被骂（${who}说的）`, channel: 'scold', defend: false };
        newChannel = 'scold';
        argAt = now;
      }
      continue;
    }
    // ③ 被怼（呛/杠）
    if (hasWord(t, rage.snapWords)) {
      const first = !cur.hitAt || cur.channel !== 'snap';
      let inc = first ? Number(rage.snapStep) : (rage.argueStep == null ? 6 : Number(rage.argueStep));   // ZERO-CONFIG：0 步长合法
      const base = best ? Math.abs(best.delta) : 0;
      if (inc > base) {
        best = { delta: inc, why: `被怼（${who}说的）`, channel: 'snap', defend: false };
        newChannel = 'snap';
        argAt = now;
      }
    }
  }
  if (!best) return null;
  // 通道状态落盘（道歉在分支里已单独落盘清通道；这里只处理骂/怼命中）
  if (best.channel !== 'soothe') {
    writeRageEntry({ channel: newChannel, hitAt: cur.hitAt || now, argAt });
  }
  return best;
}

/**
 * RAGE 上限结算（stepMood 之后的校准，直接改 mood.json 的 angry level）：
// 普通吵架封 80；护亲封 120（破表）。由 rageApply 调用方（observeTrigger/orchestrator）
 * 在写入愤怒增量后调。
 */
export function rageApplyCap(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  const rage = c.mood.rage || {};
  if (!c.enabled || rage.enabled === false) return null;
  const cur = readRage(now);
  const st = readMoodChain(now);
  const lv = Math.round(Number(st?.moods?.angry?.level) || 0);
  if (lv <= 0) return null;
  const cap = cur.channel === 'defend' ? Number(rage.defendCap || 120) : Number(rage.cap || 80);
  if (lv > cap) {
    st.moods.angry.level = cap;
    // v1 兼容字段同步
    if (st.mood && Number(st.mood.value) > cap) st.mood.value = cap;
    writeMoodChain(st);
    return { capped: true, level: cap, channel: cur.channel };
  }
  return { capped: false, level: lv, channel: cur.channel };
}

/**
 * RAGE 注入块（愤怒的演出梯度）：
//   · 破表（>100，护亲档）：奋力还击维护自己人，力度顶格
//   · 被骂线（scold 高档）：话变狠、直接开怼
//   · 被怼线（snap）：阴阳怪气档（尖、酸、绵里藏针——不是直骂是"哟"）
//   · 吃醋上头（jealous ≥ 50 时 angry 通道常被带起来）：带醋味的攻击
 * 与 moodChainBlock 的 angry 档位注入互补：那管"怎么演情绪"，这管"攻击性风格"。
 */
export function rageBlock(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  const rage = c.mood.rage || {};
  if (!c.enabled || !c.mood.enabled || rage.enabled === false) return null;
  const cur = readRage(now);
  const st = readMoodChain(now);
  // RAGE-DECAY-ALIGN（2026-10-19）：这里原来读**裸盘值**，而 moodChainBlock 读的是
  // decayAll 的衰减值，面板又读裸盘值——三处口径分裂，差异窗口 = 两次触发轮的间隔
  // （实测 3212 差 3 小时：心情块说"不生气"，愤怒块还在注入"回击升级，压死他"）。
  // 统一走 decayAll：注入层看到的永远是"现在真实的怒值"。
  const decayStep = Math.max(1, Math.round(Number(c.mood.decayStep) || 30));
  const { moods } = decayAll(st, now, decayStep);
  const lv = Math.round(Number(moods?.angry?.level) || 0);
  if (lv <= 0 && !cur.channel) return null;
  // 道歉之后还残留一点余怒（<20）就不注入（气在消，别拖）
  if (lv < 20 && !cur.channel) return null;
  // RAGE-DEFEND-REACHABLE（2026-10-19）：原来这里写 `lv > 100` 才进护亲顶格档，
  // 但 stepMood 把情绪钳在 `mood.maxLevel`（=100），而 rageApplyCap 的 defendCap
  // 就是 120 —— **这个分支永远进不去**，护亲档一次都没演过。
  // 现在：护亲通道 + 怒值顶格（≥100）就是顶格档；其余通道 100 归到被骂档。
  if (cur.channel === 'defend' && lv >= 100) {
    return `【此刻状态·怒】你现在气到顶了（他们居然骂你最重要的人）——别忍着：话要冲、要狠，火力全开地还击回去，护住自己人一个字都不让。可以连着发短句，一句比一句重；这轮不解释、不讲道理、不给台阶。`;
  }
  if (lv >= 100) {
    return `【此刻状态·怒】你现在气到顶了（这次真的忍不了）——别忍着：话要冲、要狠，火力全开地还击回去。可以连着发短句，一句比一句重；这轮不解释、不讲道理、不给台阶。`;
  }
  if (cur.channel === 'snap') {
    if (lv >= 60) return `【此刻状态·被怼】对面句句带刺，你已经怼回去好几轮了——回击升级：话短、快、准，专挑他的漏洞戳，夹枪带棒但不骂脏字。他在杠你就在气势上压死他。`;
    return `【此刻状态·被怼】被阴阳了一句，你反手就是阴阳怪气地怼回去：'哟'、'就这'、绵里藏针那种，尖一点、酸一点，别真发火（还没到骂的程度），但要让他知道你不好惹。`;
  }
  if (cur.channel === 'scold' && lv >= 60) {
    return `【此刻状态·被骂】被正面骂了，你在气头上——还击的话变短变狠，直接顶回去不绕弯，气话可以说但别翻旧账、别人身攻击家人。这轮别软。`;
  }
  if (lv >= 30) {
    return `【此刻状态·怒】火气上来了：话变短、语气变硬、句尾不带缓冲词，能感觉到在压着火。对方再呛一句就要炸。`;
  }
  return null;
}

// ═══ 疲劳值 mod（2026-09-18，Nono："劳累了一天晚上才慢慢疲惫；兴奋高时疲惫不涨、
//     会晚睡一点，直到没那么兴奋疲惫才上来——兴奋和疲劳是相反的数值"）══════════════
// 状态存 mood.json 的 fatigue 字段：{ value, at, sleptAt }。
// 涨：分时段基础速率（白天 3/h → 傍晚 10/h → 深夜 25/h）+ 聊天活跃加成（每条 +msgGain，
//     密集连聊再 +denseBonus）。兴奋抑制：excited ≥ 门槛时**冻结累积**
//    （22 点后门槛更低——夜里兴奋更压得住困），直到兴奋回落疲劳才追上来。
// 落：只在**睡着**时恢复（self-state 的 sleeping 时段折算，recoverPerHour/h，
//     睡满 recoverClearMs 归零）。醒着不降——现实里疲劳不会自己消失。
// 出口：① typing-rhythm 延迟乘 fatigueFactor（越累打字越慢）；
//      ② 22 点后高兴奋 = "晚睡"，对 sleepGate 的自然睡判定推迟；
//      ③ fatigueBlock() 注入"怎么演"（困意演出）。

// ═══ QUANT-FIX（2026-09-26）══════════════════════════════════════════════════
// 病灶（Nono："控制台面板里三个人的疲惫值怎么都是一百"）——实测取证：
//   stepFatigue **每一步都 Math.round(value) 写回**，而推进挂在"触发轮"上
//   （聊得密时每条消息都推一次，几十秒一步），白天净速率又只有
//   +1/h（白天增益）− 3/h（二春回落）= −2/h → 单步只有 −0.01 量级，
//   四舍五入**全被吃掉**。离线实验：高位 99 连推 60 步（=1 小时）纹丝不动；
//   深夜 +22/h 连推 60 步只从 50 涨到 51。→ 表现为"卡在整数上，白天永不回落"。
// 修法：**疲劳是累积量，必须按小数持久化**（2 位）；取整只发生在读出口
//   （value）与各展示口径。⛔ 别再往写回路径上补 round——那等于每步把这笔账清零。
const round2 = (v) => Math.round(Number(v) * 100) / 100;

// TEMP-FATIGUE（2026-10-18）：疲劳拆成两层——
//   · base（基础疲劳）：只靠睡觉恢复，作息累积（原有逻辑，全部作用在这一层）；
//   · temp（临时疲劳）：高潮后的脱力，按小时自己回落、睡着直接清零。
//   对外（展示/提示词/打字节奏/面板）读的都是 value = min(100, base + temp)。
//   老数据没有 base 字段 → 用旧的 value 当 base（一次性迁移，不丢账）。
function fatigueTempAt(stored, now, c = null) {
  const temp = Math.max(0, Math.min(100, Number(stored?.temp) || 0));
  if (!temp) return { temp: 0, tempAt: 0 };
  const at = Number(stored?.tempAt) || 0;
  if (!at) return { temp, tempAt: now };
  const rate = Number(c?.fatigue?.tempRecoverPerHour ?? MOOD_DEFAULTS.fatigue.tempRecoverPerHour) || 60;
  const elapsedH = Math.max(0, (now - at) / 3600000);   // 时钟回拨/补算不产生负衰减
  const left = Math.max(0, temp - elapsedH * rate);
  return { temp: left, tempAt: left > 0 ? Math.max(at, now) : 0 };
}

function readFatigue(now = Date.now()) {
  try {
    const st = readMoodChain(now);
    const f = st?.fatigue || {};
    const base = Math.max(0, Math.min(100, Number(f.base ?? f.value) || 0));
    const t = fatigueTempAt(f, now);
    const raw = base;                                  // 结算用：只算基础层
    return {
      value: Math.round(Math.min(100, base + t.temp)),  // 展示/分档：两层相加
      raw,                                              // 基础层（未取整）
      temp: t.temp,                                     // 临时层（已按时间回落）
      tempAt: t.tempAt,
      at: Number(f.at) || 0,
      sleptAt: Number(f.sleptAt) || 0,
      awakeSince: Number(f.awakeSince) || 0
    };
  } catch {
    return { value: 0, raw: 0, temp: 0, tempAt: 0, at: 0, sleptAt: 0, awakeSince: 0 };
  }
}

/**
 * 只读快照（FATIGUE-CLOCK 心跳用）：判「睡着但没账」这类事，不写盘。
 */
export function readFatigueView(now = Date.now()) {
  return readFatigue(now);
}

/**
 * 写疲劳账。入参约定：
 *   · base   —— 基础层（新写法；老调用传 value 也兼容，等同 base）
 *   · temp   —— 临时层；不传则沿用"按时间回落后的"当前值
 *   · tempAdd—— 往临时层**加**一笔（高潮脱力走这条）
 *   · tempClear —— 临时层清零（睡着 = 休息到位）
 * 落盘的 value 恒为两层之和，面板/提示词只读 value 不会错。
 */
function writeFatigueEntry(entry = {}, now = Date.now()) {
  try {
    // TEMP-FATIGUE-TS（2026-10-18 自测抓到的坑）：调用方都在 entry 里传 at（本轮时刻），
    // 但第二参 now 常省略 → 临时层的回落基准若用 Date.now()，回放/补算时会算成"未来"，
    // 衰减变负、temp 越滚越大（实测 50 → 187）。统一以 entry.at 为准。
    const ts = entry.at !== undefined && Number.isFinite(Number(entry.at)) ? Number(entry.at) : now;
    const j = readMoodChain();
    const prev = j.fatigue || {};
    const t = fatigueTempAt(prev, ts);
    let base = entry.base !== undefined ? Number(entry.base)
      : (entry.value !== undefined ? Number(entry.value) : Number(prev.base ?? prev.value) || 0);
    base = Math.max(0, Math.min(100, Number.isFinite(base) ? base : 0));
    let temp = entry.tempClear ? 0
      : (entry.temp !== undefined ? Math.max(0, Math.min(100, Number(entry.temp) || 0)) : t.temp);
    if (entry.tempAdd) temp = Math.max(0, Math.min(100, temp + Number(entry.tempAdd)));
    j.fatigue = {
      base: round2(base),
      temp: round2(temp),
      tempAt: temp > 0 ? ts : 0,
      value: round2(Math.min(100, base + temp)),   // 兼容：面板/旧代码读 value
      at: ts,
      sleptAt: entry.sleptAt !== undefined ? entry.sleptAt : Number(prev.sleptAt) || 0,
      awakeSince: entry.awakeSince !== undefined ? entry.awakeSince : Number(prev.awakeSince) || 0,
      updatedAt: ts
    };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 疲劳值推进（orchestrator 每触发轮调用；sender 出口在睡醒时调 recoverFatigue）。
 * @param {object} opts { selfMsgTs:number[]（她最近的发言时间戳，活跃度判定）, sleeping:boolean, now }
 * @returns {{value:number, frozen:boolean}} frozen = 本轮被兴奋冻结（供日志/观察）
 */
export function stepFatigue({ selfMsgTs = [], sleeping = false, cfg = null, now = Date.now() } = {}) {
  const c = moodChainConfig(cfg);
  if (c.fatigue.enabled === false) return { value: 0, frozen: false };
  const cur = readFatigue(now);
  let value = cur.raw;        // ⚠ QUANT-FIX：必须从未取整的原值起算，否则每步又量化一次

  if (sleeping) {
    // 睡着 = 恢复期：从 sleptAt（入睡时刻）折算恢复量。
    // 二调（2026-09-19）：午休窗口入睡的按 napRecoverFactor 减半恢复，
    // 且睡到 napMs（45 分钟）就自然醒——午睡是小憩，不是整觉。
    // SLEEP-DELTA（2026-09-26）：恢复量必须按**本拍增量**算。
    //   旧写法 from = cur.sleptAt，且每拍写回 sleptAt: from ⇒ 下一拍又从入睡时刻
    //   重新算一份**全量**再减一次（同一段睡眠被扣 N 遍）。心跳每 3 分钟一拍，
    //   一夜几百拍 ⇒ 数值被反复割。判据（睡满归零 / 午睡档）仍用**全段时长**。
    const sleepStart = Number(cur.sleptAt) || Number(cur.at) || now;
    const sleptMs = Math.max(0, now - sleepStart);
    const deltaMs = Math.max(0, now - Math.max(sleepStart, Number(cur.at) || 0));
    const startHour = new Date(sleepStart).getHours();
    const noonFrom = Number(c.fatigue.noonFrom) || 12;
    const noonTo = Number(c.fatigue.noonTo) || 15;
    const isNap = startHour >= noonFrom && startHour < noonTo;
    const factor = isNap ? (Number(c.fatigue.napRecoverFactor) || 0.5) : 1;
    const recovered = (deltaMs / 3600000) * (Number(c.fatigue.recoverPerHour) || 30) * factor;
    value = Math.max(0, value - recovered);
    if (!isNap && sleptMs >= (Number(c.fatigue.recoverClearMs) || 6 * 3600000)) value = 0;
    const napMs = Number(c.fatigue.napMs) || 45 * 60000;
    if (isNap && sleptMs >= napMs && sleptMs - deltaMs < napMs) value = Math.max(0, value - 25);   // 午睡刚过 45min 的那一拍补一截（只补一次）
    // TEMP-FATIGUE：睡着 = 休息到位 → 临时层清零（睡醒不挂上一场的脱力）
    writeFatigueEntry({ base: round2(value), tempClear: true, at: now, sleptAt: sleepStart, awakeSince: cur.awakeSince || 0 });
    return { value: Math.round(value), frozen: false };
  }

  // ── SLEEP-CREDIT（2026-09-26，v3：以"入睡账"为准绳）──────────────────────
  // 病根：睡眠恢复**只认"此刻 status === sleeping"**。有两条路能把整夜的恢复弄丢：
  //   ① 任何一条写 self-state 的路径都整块换掉 self 对象 → 状态被翻掉，后面整夜按
  //      醒着的深夜速率 22/h 涨。**桐子实测：22:30:13 入睡、22:30:15 就被"叫醒"**，
  //      一夜无恢复，睡醒即 100；小柚 23:15 上床、08:06 醒，整夜没进过 sleeping 分支。
  //   ② 就算账记上了，v2 的"补一次就销账"只要当晚再抖一次，后面的账全按醒着算。
  // 修法：把**入睡账**（fatigue.sleptAt，由 markFatigueSleep(true) 记，与 self 状态
  //   无关）当准绳——账还挂着 = 没有任何人正式叫醒过她 = 这一段仍按睡着算：
  //   · 补上还没算过的恢复量（from 取 max(sleptAt, at)：睡着期间每拍都刷 at，
  //     从 at 起算才不会重复计）；
  //   · **不加醒着增益、不跑二春**（v1 放在末尾，2h 的账先撞 100 天花板再减，虚高 ~10 点）；
  //   · 账**不立刻销**：夜间（nightFrom→morningTo，默认 21:00-06:00）留到"睡满整觉额度
  //     + sleepLedgerMaxMs"；非夜间只留账龄 < sleepLedgerMaxMs 的短账
  //     （兜住"醒来没登记"的午睡，又不至于让一笔老账把整天都算成睡着）。
  //   正式销账 = markFatigueSleep(false)（真醒且睡眠够长）或过了上面两道上限。
  //   ⚠ 位置必须在「if (sleeping)」**之后**：正常睡眠那条路有自己的分档
  //     （午睡减半 / 45min 缓一截 / 睡满 6h 归零），被这条截胡就会全绕过。
  if (Number(cur.sleptAt)) {
    const from = Math.max(Number(cur.sleptAt) || 0, Number(cur.at) || 0);
    const missMs = Math.max(0, now - from);
    const sleepMs = Math.max(0, now - Number(cur.sleptAt));
    const napFrom = Number(c.fatigue.noonFrom) || 12;
    const napTo = Number(c.fatigue.noonTo) || 15;
    const startHour = new Date(Number(cur.sleptAt)).getHours();
    const isNap = startHour >= napFrom && startHour < napTo;
    const clearMs = Number(c.fatigue.recoverClearMs) || 6 * 3600000;
    const ledgerMax = Number(c.fatigue.sleepLedgerMaxMs) || 45 * 60000;
    if (missMs > 0) {
      const perHour = (Number(c.fatigue.recoverPerHour) || 30) * (isNap ? (Number(c.fatigue.napRecoverFactor) || 0.5) : 1);
      value = Math.max(0, value - (missMs / 3600000) * perHour);
    }
    // 整觉判据从**入睡时刻**算，不是从补算的起点算（睡满 6h 一律归零）
    if (sleepMs >= clearMs) value = 0;
    const hour = new Date(now).getHours();
    const inNight = hour >= (Number(c.fatigue.nightFrom) || 21) || hour < (Number(c.fatigue.morningTo) || 6);
    const keep = inNight ? sleepMs < clearMs + ledgerMax : sleepMs < ledgerMax;
    // AWAKE-RESET（2026-10-18 实锤：桐子 awakeSince 停在 10-11 08:27、椿花停在 10-08 22:36
    // ——清醒起点从睡醒起就没重置过）。旧写法 `keep ? cur.awakeSince : (cur.awakeSince || now)`
    // 在**销账（=人已醒）**时仍写回旧值，于是 awakeHours 恒 ≥18h：
    //   ① 夜间增益被 ×0.25（22/h 变 5.5/h，永远爬不到 85 催睡线）；
    //   ② 二春回落（>6h 就触发）全天候生效，把值压在 55 地板。
    // 修：账过期 = 人已经醒了 → 清醒起点重新从此刻算。
    writeFatigueEntry({
      base: round2(value),
      tempClear: true,                        // 睡够了 = 脱力也缓过来了
      at: now,
      sleptAt: keep ? Number(cur.sleptAt) : 0,
      awakeSince: keep ? (cur.awakeSince || 0) : now
    });
    return { value: Math.round(value), frozen: false };
  }

  // 兴奋抑制：excited ≥ 门槛 → 冻结（不涨）。夜里门槛更低（兴奋更压困）。
  const moods = readMoodChain(now).moods || {};
  const excitedLv = Math.max(0, Math.min(100, Number(moods?.excited?.level) || 0));
  const hour = new Date(now).getHours();
  const isNightHold = hour >= 22 || hour < 6;
  const hold = isNightHold ? (Number(c.fatigue.excitedHoldNight) || 22) : (Number(c.fatigue.excitedHold) || 30);
  const frozen = excitedLv >= hold;
  if (frozen) {
    // 冻结：基础层不动，只刷 at（保住"下一次从现在算"）；临时层照常按时间回落
    writeFatigueEntry({ base: round2(value), at: now, sleptAt: cur.sleptAt, awakeSince: cur.awakeSince || 0 });
    return { value: Math.round(Math.min(100, value + cur.temp)), frozen: true };
  }

  // 时段基础速率（二调 2026-09-19：五段——白天几乎不涨、午后小困、下午回落、
  // 晚饭后上量、**21-23 真正困倦窗口**、熬夜催睡）。
  // 跨段的经过时间按**每小时段分别积分**（10→14 点会穿过上午/午后两段，
  // 不能拿终点时段的速率乘全程——二调修复：旧版就是这么算的，跨段会错档）。
  const rateAt = (h) => (h >= 23 || h < 6
    ? (Number(c.fatigue.lateNightGainPerHour) || 22)
    : h >= 21 ? (Number(c.fatigue.nightGainPerHour) || 14)
      : h >= 18 ? (Number(c.fatigue.eveningGainPerHour) || 6)
        : h >= 15 ? (Number(c.fatigue.afternoonGainPerHour) || 2)
          : h >= 12 ? (Number(c.fatigue.noonGainPerHour) || 3)
            : (Number(c.fatigue.dayGainPerHour) || 1));
  const from = cur.at || now;
  const spanMs = Math.max(0, now - from);
  let gain = 0;
  if (spanMs > 0) {
    // 按小时步进积分（不足 1h 的尾段按比例）；起点取 from 所在小时
    let cursor = from;
    while (cursor < now) {
      const segEnd = Math.min(now, new Date(cursor).setMinutes(60, 0, 0));   // 跳到下一个整点
      gain += rateAt(new Date(cursor).getHours()) * (segEnd - cursor) / 3600000;
      cursor = segEnd;
    }
  }

  // 活跃加成：本轮她发的每条 +msgGain；与上一条间隔 < chatGapMs 的密集段再 +denseBonus
  const ts = (Array.isArray(selfMsgTs) ? selfMsgTs : []).map(Number).filter((t) => t > 0).sort((a, b) => a - b);
  const gap = Number(c.fatigue.chatGapMs) || 90000;
  for (let i = 0; i < ts.length; i += 1) {
    gain += Number(c.fatigue.msgGain) || 0;
    if (i > 0 && ts[i] - ts[i - 1] < gap) gain += Number(c.fatigue.denseBonus) || 0;
  }

  // AWAKE-LONG-NIGHT（2026-09-26）：深夜增益 22/h 是"正常人到点困"的模型；
  // 醒了很久的人已经过了急性困意（二春期），不该按正常人的深夜速率涨。
  // 连续清醒 ≥12h → 夜间增益减半；≥18h → 减到 1/4（跟二春回落配合，值能真的下来）。
  const awakeHours = cur.awakeSince ? (now - cur.awakeSince) / 3600000 : 0;
  // NIGHT-FATIGUE-FLOOR（2026-10-04，Nono："作息表上她们睡觉的时间没有成功吗"）：
  // 旧版 ≥18h 直接 gain=0——通宵 42h 的人疲劳整夜精确 0（fatigue-tick 实锤），
  // nightPush 的 85 强制线永远够不着，深夜第二道催睡网被整个拆掉。
  // 修：改成 ×0.25 残幅——二春期涨得慢（白天近乎不涨），深夜一晚仍能爬
  // 30-40 点，第二晚起 nightPush 就能接住长期熬夜的。
  if (awakeHours >= 18) gain *= 0.25;
  else if (awakeHours >= 12) gain *= 0.5;
  value = Math.min(100, value + gain);
  // ── SECOND-WIND（2026-09-25，"疲惫值 100 卡一整个下午"修复）────────────
  // 病灶（data-2 实测）：熬夜没登记睡觉 → 疲劳顶到 100 后**白天没有任何回落
  // 路径**——注入一整个下午"困得不行"，活人却是熬过夜的人白天有第二春
  // （急性困意在上午过去后会让位于钝钝的累）。规则：白天（morningTo-nightFrom）
  // 且连续清醒 ≥secondWindAfterMs → 净速率 = max(0, 时段速率-3)/h 般缓落，
  // 跌到 secondWindFloor（55=累但能撑）为止。
  // 实现注意：回落必须算**净额**——先按回落速率减、再和时段增益取净，
  // 否则 100 顶格后 gain≥0 恒成立，Math.min(100, 100+gain) 永远打回 100
  // （首版实测 15:55→18:00 纹丝不动，就是这笔账算反了）。
  try {
    const awakeSince = Number(cur.awakeSince) || 0;
    const swPerHour = Number(c.fatigue.secondWindPerHour) || 3;
    const floor = Number(c.fatigue.secondWindFloor) || 55;
    // 2026-09-26 全天候修复（Nono："疲劳值经常高位爆满"）：旧版只在 6:00-21:00 回落，
    // 夜间不落反涨 14-22/h → 钉死 100（实测 22:31 三机全 100、awake 22.8h）。
    // 熬过夜的人凌晨也会缓过来一点，二春不设时段限制。
    if (awakeSince && value > floor
        && now - awakeSince > (Number(c.fatigue.secondWindAfterMs) || 6 * 3600000)) {
      value = Math.max(floor, value - swPerHour * (spanMs / 3600000));
    }
  } catch { /* 二春回落失败不影响主结算 */ }
  // SLEPTAT-KEEP（2026-09-26）：醒着路径此前硬写 sleptAt:0 —— 若睡眠账由
  // FATIGUE-CLOCK 补建（she 睡着但本拍走了 awake 分支的竞态），这里会把账擦掉。
  // 保留 cur.sleptAt，清账只发生在 markFatigueSleep(false) 的正式结算里。
  writeFatigueEntry({ base: round2(value), at: now, sleptAt: cur.sleptAt || 0, awakeSince: cur.awakeSince || now });
  return { value: Math.round(Math.min(100, value + cur.temp)), frozen: false };
}

/**
 * 入睡/睡醒钩子（sender 出口 / self-state 变更时调）：
 * 入睡 → 记 sleptAt（恢复从这一刻算）；睡醒 → 结算一次恢复再清 sleptAt。
 */
export function markFatigueSleep(asleep, now = Date.now()) {
  const cur = readFatigue(now);
  if (asleep) {
    // ⚠ 原先漏传 awakeSince → 每次入睡都把"连续清醒起点"抹掉（二春计时被重置）。
    //   用 cur.raw：值按小数存，写回时别再取整。
    // ⚠ sleptAt 也别每次都顶成 now：状态每写一次都会走到这儿一次（sender.js），
    //   顶成 now 会让"睡满 recoverClearMs 归零"的判据永远追不上（2026-09-26）。
    writeFatigueEntry({ base: cur.raw, at: now, sleptAt: Number(cur.sleptAt) || now, awakeSince: cur.awakeSince || 0 });
  } else if (cur.sleptAt) {
    // FALSE-WAKE 守卫（2026-09-26）：她话音刚落、状态从 sleeping 翻成 busy/awake 时，
    //   sender 会立刻调 markFatigueSleep(false) —— 刚开的入睡账会被这个"假醒"销掉，
    //   后面整夜按醒着算（桐子实测就差 2 秒）。睡不足 minSleepMs 的"醒"不算醒：
    //   只补算这一段，账留着、awakeSince 也不动。
    const minSleepMs = Number(moodChainConfig(null).fatigue.minSleepMs) || 20 * 60000;
    if (now - Number(cur.sleptAt) < minSleepMs) {
      stepFatigue({ sleeping: true, now });
      return true;
    }
    // 真醒：立刻按睡眠时长结算一次；醒来的时刻 = 二春计时的新起点
    stepFatigue({ sleeping: true, now });
    const after = readFatigue(now);   // 睡眠分支已把临时层清零，这里只落基础层
    writeFatigueEntry({ base: after.raw, tempClear: true, at: now, sleptAt: 0, awakeSince: now });
  } else if (!Number(cur.awakeSince)) {
    // 一直醒着但从没记过 awakeSince（历史数据）→ 从现在起算
    writeFatigueEntry({ base: cur.raw, at: now, sleptAt: 0, awakeSince: now });
  }
  return true;
}

/** 疲劳 → 打字节奏系数（typing-rhythm 用）：1 = 正常，最高 1.8（困得不行打字慢 80%）。 */
export function fatigueFactor(cfg = null, now = Date.now()) {
  const c = moodChainConfig(cfg);
  if (c.fatigue.enabled === false) return 1;
  const { value } = readFatigue(now);
  return 1 + (Math.max(0, Math.min(100, value)) / 100) * 0.8;
}

/** 疲劳注入块（prompt 用）：<25 不注入；分档"怎么演"。 */
export function fatigueBlock(cfg, opts = {}, nowArg) {
  // 兼容旧签名 fatigueBlock(cfg, nowMs)（门禁脚本与历史调用都这么传）
  const isNum = typeof opts === 'number';
  const sceneActive = isNum ? false : opts?.sceneActive === true;
  const now = isNum ? opts : (nowArg ?? Date.now());
  const c = moodChainConfig(cfg);
  if (c.fatigue.enabled === false) return null;
  // ── SCENE-NO-FATIGUE（2026-10-28，Nono："高潮后增加疲惫值在做爱的时候改成不影响行为"）──
  // 病灶：高潮结算每次给临时疲劳 +50，一场戏里 5 次就往 100 顶。然后
  // 【此刻状态·疲劳】"困得不行：句子极短、慢"和【场面进度·事实】"第 4 档感受
  // 可以写满"同屏对撞 —— 她一边"好累…腰断了…动不了"，一边"别停…再深一点"。
  // 修法：**数值照算**（该累还是累，戏结束后原样演出），只是不进提示词——
  // 戏里她只有身体反应，没有"困到要收工"这条命令。
  if (sceneActive) return null;
  const { value } = readFatigue(now);
  if (value < 25) return null;
  // BATH-UPGRADE 的"今天还没洗澡"提示依据（读 self-state 的 bath 账本，失败 = 没洗过）
  const readBathHint = (ts) => {
    try { return readBathState(ts).washedToday; } catch { return false; }
  };
  const bands = Array.isArray(c.fatigue.bands) && c.fatigue.bands.length ? c.fatigue.bands : MOOD_DEFAULTS.fatigue.bands;
  let how = bands[bands.length - 1][1];
  for (const [cap, text] of bands) {
    if (value <= Number(cap)) { how = text; break; }
  }
  // 二调（2026-09-19，Nono："白天累了不会睡觉，顶多中午小睡一会，其余时间
  // 累了会找点别的娱乐活动"）：白天高困**不给"去睡"的演出许可**——
  // 21 点前困了只演"乏"，想睡的话得自己找事做（恢复选项池接管）；
  // 午休窗（12-15 点）给"小睡一会儿"的许可（不是整觉）；
  // 21 点后（nightFrom）才解锁"顺着困意去睡"。
  const hour = new Date(now).getHours();
  const nightFrom = Number(c.fatigue.nightFrom) || 21;
  const morningTo = Number(c.fatigue.morningTo) || 6;
  const noonFrom = Number(c.fatigue.noonFrom) || 12;
  const noonTo = Number(c.fatigue.noonTo) || 15;
  const inNight = hour >= nightFrom || hour < morningTo;
  const inNoon = hour >= noonFrom && hour < noonTo;
  if (!inNight && value >= 75) {
    if (inNoon) {
      return `【此刻状态·疲劳】${how} 不过现在是午后——你可以**小睡一会儿**（半小时到一小时的那种，趴着眯一会儿），醒来人就缓过来了。要睡就说一声"我眯一会儿"，别睡整觉。`;
    }
    // BATH-UPGRADE（2026-09-20，Nono："下午累了可以去洗个澡"）：下午（14 点起）
    // 高困的首选解乏方式加一条"去洗澡"——比睡觉更像真人（洗澡不睡、解中高疲劳）。
    const bathHour = new Date(now).getHours();
    const bathed = readBathHint(now);
    if (bathHour >= 14 && bathHour < 21 && !bathed) {
      return `【此刻状态·疲劳】${how} 现在不是睡觉的点——最想做的事是**去洗个热水澡**（今天还没洗，洗完能解掉一大半的乏，说去就去："我去洗个澡"）。不想动的话也可以看看窗外、撸会儿猫、跟哥哥撒个娇说"好累哦要充电"。**别去睡觉**（现在是白天）。`;
    }
    return `【此刻状态·疲劳】${how} 但现在不是睡觉的点——累了你会**自己找点事缓一缓**（起来走动走动、喝口水、看看窗外、撸会儿猫、打两把游戏换换脑子），或者干脆跟哥哥撒个娇说"好累哦要充电"。**别去睡觉**（现在是白天，睡了就不像真人了）。`;
  }
  return `【此刻状态·疲劳】${how}（这是你身体真实的感受，融进语气和节奏里演，别报数字、别解说。）`;
}

/**
 * 这条消息是不是"冲着她说的"（他话路的入场券）。
 * 私聊 = 一定是；被 @ = 是；正文带她的名字/称呼 = 是；群里的路人闲话 = 不是。
 * 修的是 v3 的 bug：群里任何人说"讨厌/滚"她都掉心情，哪怕骂的根本不是她。
 */
export function isAddressedToSelf(e, { selfNames = [], selfId = '', isPrivate = false } = {}) {
  if (isPrivate) return true;
  if (String(e?.senderId || '') === String(selfId || '')) return false;   // 自己的（双保险）
  if (e?.isAtMe) return true;
  const t = String(e?.text ?? '');
  if (!t) return false;
  // 2026-09-25 修复（Nono："主动安慰桐子但抑郁完全不降"实测）：入站 @ 渲染成正文里的
  // 「@你」，但触发批的 isAtMe 标偶尔丢失（引用+@ 的组合消息）——正文剥引用块后
  // 还有「@你」就当在叫她。心情/安抚判定不该因为 flag 丢失而整批失明。
  const bodyPart = t.startsWith('[引用 ') ? (t.split(/\]/).slice(1).join(']') || '') : t;
  if (bodyPart.includes('@你')) return true;
  const names = [...selfNames, '小柚', '桐子', '妹妹', '姐姐'].map((s) => String(s || '').trim()).filter(Boolean);
  return names.some((n) => t.includes(n));
}

/**
 * 观察一批**别人的**消息，算各情绪增量（空对象 = 不变）。
 * 多条消息命中同一情绪 → 取最大（一批评扬 ≠ 三倍强度，取最重那句话定调）。
 * SELF-MEMORY（2026-09-17）：requireAddressed=true 时，群聊里**不指向她**的话
 * 不再触发任何情绪 —— 情绪来自"别人对她说的话"，不是"别人嘴里的词"。
 * @param {Array} entries 触发批（非 self）
 * @param {string} ownerQq 哥哥的 QQ
 * @returns {{delta:Object<string,number>, why:Object<string,string>, fromOwner:boolean}|null}
 */
export function moodDeltaFromEntries(entries, ownerQq, cfg, now = Date.now(), addrCtx = {}) {
  const c = moodChainConfig(cfg);
  if (!c.enabled || !c.mood.enabled) return null;
  const delta = {};
  const why = {};
  let fromOwner = false;
  let soothedSadByOwner = false;   // 快修②：这轮有没有人用 sad 关怀词安慰（区分哥哥/群友力度）
  let soothedSadByAnyone = false;
  const step = Math.max(1, Math.round(Number(c.mood.step) || 30));
  const bonus = Math.max(0, Math.round(Number(c.mood.ownerBonus) || 0));
  const needAddr = c.mood.requireAddressed !== false;
  // SOOTHE 参数（化解通路，2026-09-17）
  const sootheStep = Math.max(1, Math.round(Number(c.mood.sootheStep) || 25));
  const ownerFactor = Math.max(1, Number(c.mood.sootheOwnerFactor) || 1.5);
  const maxSoothe = Math.max(1, Number(c.mood.sootheMaxPerRound) || 70);
  const NEGATIVE = ['jealous', 'angry', 'sad'];
  // PEER-EXEMPT（2026-10-19）：姊妹之间的话**不推负面情绪**（angry/jealous/sad）。
  // 实锤：data-2 的 angry why 是「生气（小柚说的）」，触发点是家庭群里小柚 15:13
  // 「你嘴太欠」—— 姐妹拌嘴本该走 sisterFightDelta（亲密值），却把怒值顶到 100
  // 并锁在 defend 通道。正面情绪（开心/兴奋）**不豁免**：姐妹说好事她跟着高兴是
  // 正常反应（data-3 的「开心（桐子说的）」是健康的）。
  // 只豁免**非哥哥的 peer**；哥哥自己的话照常。
  const peerIds = new Set((cfg?.store?.peerBotIds || []).map(String));
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.self) continue;
    const t = String(e?.text ?? '');
    if (!t) continue;
    if (needAddr && !isAddressedToSelf(e, addrCtx)) continue;   // 路人的话不碰她的心情
    const isOwner = String(e?.senderId || '') === String(ownerQq || '').trim();
    const who = isOwner ? '哥哥' : String(e?.senderName || '有人');
    const fromPeer = !isOwner && peerIds.has(String(e?.senderId || ''));
    // ① 先看化解（哄人）：同一条消息里化解词与触发词冲突时**化解优先**
    //    （"你别抱她了，只抱我"——后半句才是定调的）。
    //    DEPRESS（2026-09-19 第三波）：抑郁态下哥哥的关怀词效果 ×sootheFactor
    //    （默认 1.5）——"被安慰"是抑郁指定的出口之一，哥哥的话更管用。
    let soothedWhich = [];   // 这条消息化解了哪些情绪
    const dm = depressMods(cfg, now);
    const sootheBoost = dm.active ? (Number(DEPRESS_DEFAULTS.sootheFactor) || 1.5) : 1;
    for (const em of NEGATIVE) {
      const specific = String(c.mood.soothe?.[em] || '');
      const generic = String(c.mood.sootheAll || '');
      const hitSpecific = hasWord(t, specific);
      const hitGeneric = hasWord(t, generic);
      if (!hitSpecific && !hitGeneric) continue;
      // 力度：专属词 ×2、普适词 ×1、哥哥再乘 ownerFactor（抑郁态再 ×sootheBoost）
      let amount = sootheStep * (hitSpecific ? 2 : 1) * (isOwner ? ownerFactor : 1) * sootheBoost;
      amount = Math.min(maxSoothe, Math.round(amount));
      // 叠加取最大（多条消息哄 → 取最管用的那句），并抵消同情绪的正向触发
      if (!delta[em] || delta[em] > -amount) {
        delta[em] = -amount;
        why[em] = `被哄（${who}说的）`;
        soothedWhich.push(em);
        if (em === 'sad') { soothedSadByAnyone = true; if (isOwner) soothedSadByOwner = true; }   // 快修②：抑郁安抚的判据
      }
    }
    // ② 情绪触发：这条消息化解过的负面情绪不再被**同一条消息**点燃
    //    （"你别再夸她了，只喜欢我"——正在哄吃醋，"夸她"不再加醋）；其他情绪照常。
    //    HAPPY-SHIELD（2026-09-19 第三波，Nono 文档 42 行："开心值高时对轻微被怼、
    //    不喜欢的玩笑和戏弄没那么在意"）：开心 ≥60 时**负面情绪的增量**打
    //    happyShield 折（×0.7）——心情好扛骂。只作用于增量，不碰已有值。
    const happyLvNow = Math.round(Number(readMoodChain(now)?.moods?.happy?.level) || 0);
    const shield = happyLvNow >= 60 ? 0.7 : 1;
    for (const em of Object.keys(EMOTIONS)) {
      if (soothedWhich.includes(em) && delta[em] < 0) continue;   // 该情绪这条消息里被哄
      if (fromPeer && NEGATIVE.includes(em)) continue;            // PEER-EXEMPT：姐妹的话不推负面情绪
      const words = c.mood.triggers[em];
      if (!words || !hasWord(t, words)) continue;
      let inc = step + (isOwner ? bonus : 0);
      if (inc > 0 && ['jealous', 'angry', 'sad'].includes(em)) inc = Math.round(inc * shield);
      if (!delta[em] || delta[em] < inc) {
        delta[em] = inc;
        why[em] = `${EMOTIONS[em].label}（${who}说的）`;
      }
      if (isOwner) fromOwner = true;
    }
    if (isOwner) fromOwner = true;
  }
  // 快修②（2026-09-21，想法3 行6："抑郁值上来后我主动在群里艾特安慰摸摸但抑郁值
  // 完全没有掉"）：soothe.sad 只降 **moods.sad 情绪**，而 depress 是独立账本——
  // 哥哥的关怀词（soothe.sad 命中）此前对 depress 零作用。这里补上安抚出口：
  // 哥哥说的 sad 关怀词 → depress -comfortCut（群友说的减半）。
  if (soothedSadByAnyone) {
    try {
      const cut = Math.round((Number(DEPRESS_DEFAULTS.comfortCut) || 12) * (soothedSadByOwner ? 1 : 0.5));
      if (cut > 0 && depressActive(cfg, now)) stepDepress(-cut, cfg, now);
    } catch { /* 抑郁安抚失败不影响情绪结算 */}
  }
  return Object.keys(delta).length ? { delta, why, fromOwner } : null;
}

/**
 * SELF-MEMORY 自记路（2026-09-17，Nono 最高优先级需求）：
 * "情绪不是根据别人说出来而决定的，是由自己的记忆决定的" ——
 * 观察她**自己的发言**，从"完成时事件"里推情绪：刚吃到了喜欢的 → happy 涨；
 * 搞砸了 → sad 涨。由 sender 出口在每条发言后调用（不拦消息、纯状态）。
 *
 * 防死循环（她演戏说开心 ≠ 真的变开心）：
 *   · 只认**完成时陈述**（吃到了/买到了），不认感叹与应答；
 *   · 否定前缀（如果/要是/本来/差点…）→ 没发生的事，不算；
 *   · 增量打 selfFactor 折（默认 0.5×step）。
 * @param {string} text 她自己刚发出的那条消息
 */
export function selfMoodDelta(text, cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  if (!c.enabled || !c.mood.enabled) return null;
  const t = String(text ?? '');
  if (!t) return null;
  // 戏腔/括号动作/单纯感叹不算事件陈述
  if (/^[（(]/.test(t.trim())) return null;
  const neg = String(c.mood.selfNegateWords || '').split(/[\s,，、]+/).filter(Boolean);
  if (neg.some((w) => t.includes(w))) {
    // 否定词紧挨着事件词（10 字内）才算"没发生"，远离则照常（"我本来想吃的，结果吃到了"）
    for (const em of Object.keys(c.mood.selfEvents || {})) {
      for (const w of String(c.mood.selfEvents[em] || '').split(/[\s,，、]+/).filter(Boolean)) {
        const wi = t.indexOf(w);
        if (wi < 0) continue;
        const ni = neg.findIndex((nw) => {
          const i = t.indexOf(nw);
          return i >= 0 && Math.abs(i - wi) <= 10;
        });
        if (ni >= 0) return null;   // "差点没抢到/本来想买" → 不算
      }
    }
  }
  const delta = {};
  const why = {};
  const inc = Math.round(Math.max(1, Number(c.mood.step) || 30) * (Number(c.mood.selfFactor) || 0.5));
  for (const em of Object.keys(c.mood.selfEvents || {})) {
    const words = String(c.mood.selfEvents[em] || '');
    if (!words || !hasWord(t, words)) continue;
    if (!delta[em]) {
      delta[em] = inc;
      why[em] = `自己刚经历了${EMOTIONS[em].label}的事`;
    }
  }
  return Object.keys(delta).length ? { delta, why } : null;
}

/** 衰减（纯函数）：每种情绪独立按自己的 decayMs 向 0 回归，每 decayMs 掉一档(step)。
 *  ⚠ DECAY-BAND（2026-09-29 体检实锤）：decay 的"一档"必须与语义档挂钩（MOOD_BANDS
 *  的档宽），不能复用 mood.step——step 现在是 60（一次命中到"强烈"档），decay 直接
 *  掉 60 等于一个衰减周期清光整个刻度（吃醋 100 分钟 60→0，verify-mood-chain 抓的）。
 *  语义档宽：一丝→有点 20、有点→中度 30、中度→强烈 30、强烈→极度 25。
 *  取中位 30 为基础档宽，配置 decayStep 可覆盖；与老 step=30 时代行为完全一致。 */
function decayAll(st, now, step = 30) {
  const out = {};
  const changed = {};
  for (const em of Object.keys(EMOTIONS)) {
    const cur = st.moods?.[em];
    // v2 迁移只在**首次读取旧文件**时做一次，且立刻把迁好的值写回磁盘
    //（见 migrateStateOnce）—— 落盘后的值就是 0-100，后续绝不再经过 migrateLevel，
    // 否则"哄到只剩 3"会被当成 v2 的 3 档放大回 100（2026-09-17 晚实测事故）。
    const lv = Math.max(0, Math.min(100, Math.round(Number(cur?.level) || 0)));
    if (!lv) continue;
    const at = Number(cur?.at) || now;
    const decayMs = Math.max(60000, Number(cur?.decayMs) || EMOTIONS[em].decayMs);
    const steps = Math.floor((now - at) / decayMs);
    const next = steps > 0 ? Math.max(0, lv - steps * step) : lv;
    out[em] = { level: Math.round(next), why: String(cur?.why || ''), at: steps > 0 ? now : at, decayMs };
    if (next > 0) changed[em] = out[em];
  }
  return { moods: changed, raw: out };
}

/**
 * v2 旧状态（0~3 档）一次性迁移到 0-100 刻度。
 * 触发条件（两个都要满足，防止误伤新数据）：
 *   · 该会话的 mood.json 里**没有** v3 版标记 scale:"v3"；
 *   · 所有非零情绪值都 ≤ 3（v3 正常值域是 0-100，全 ≤3 几乎只可能是 v2 遗留）。
 * 迁完写回磁盘并打上 scale:"v3" —— 之后 migrateLevel 永不再跑。
 * ⚠ 2026-09-17 事故复盘：迁移逻辑原先长在每次读取的路径上（decayAll/stepMood），
 *   "哄到剩 3"被当成 v2 档 3 → 放大回 100，吃醋怎么哄都哄不掉，就是这个。
 */
export function migrateStateOnce(now = Date.now()) {
  try {
    const st = readMoodChain(now);
    if (st?.scale === 'v3') return false;   // 已迁移
    const entries = Object.entries(st?.moods || {});
    const nonzero = entries.filter(([, m]) => (Number(m?.level) || 0) > 0);
    if (!nonzero.length) {
      // 没有情绪数据：也打标记（空状态无歧义），防将来首条数据又走迁移
      if (st && typeof st === 'object' && Object.keys(st).length) {
        st.scale = 'v3';
        writeMoodChain(st);
      }
      return false;
    }
    // 有非零值且全 ≤3 且没有 v1 的 mood.value 大值 → 判定 v2 遗留，一次性放大
    const allSmall = nonzero.every(([, m]) => (Number(m?.level) || 0) <= 3);
    const hasV1Big = Number(st?.mood?.value) > 3;
    if (allSmall && !hasV1Big) {
      for (const [em, m] of entries) {
        const lv = Number(m?.level) || 0;
        if (lv > 0) st.moods[em] = { ...m, level: Math.round(lv * 100 / 3) };
      }
      st.scale = 'v3';
      writeMoodChain(st);
      return true;
    }
    // 有 >3 的值 = 已经是 v3 数据 → 只补标记
    st.scale = 'v3';
    writeMoodChain(st);
    return false;
  } catch { return false; }
}

/**
 * 把一批情绪增量写进链状态（先各自衰减再应用，钳到 maxLevel）。
 * 返回写后的多情绪摘要 { emotions: { em: {level, why} }, dominant }。
 */
export function stepMood(deltas, whys, cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  const step = Math.max(1, Math.round(Number(c.mood.step) || 30));
  // DECAY-BAND：衰减档宽与 mood.step 解耦（step 是上涨步长，decay 是回落步长）。
  // 基础 30/档（与语义档宽中位一致），config.moodChain.mood.decayStep 可覆盖。
  const decayStep = Math.max(1, Math.round(Number(c.mood.decayStep) || 30));
  const st = readMoodChain(now);
  const { raw } = decayAll(st, now, decayStep);
  const d = (deltas && typeof deltas === 'object' && !Array.isArray(deltas)) ? deltas : null;
  const w = (whys && typeof whys === 'object' && !Array.isArray(whys)) ? whys : {};
  // SAD→DEPRESS 联动（2026-09-23 波4，行2：伤心涨时抑郁小幅同步——病瘤式：
  // 涨得慢、不随伤心回落而清零；出口仍是高潮/姊妹互助/安慰那些既有通道）。
  // ⚠ 先算量、**writeMoodChain 之后**再落 depress——stepDepress 是读-改-写
  // mood.json，若在 writeMoodChain 前调，后面的整快照落盘会把刚写的 depress
  // 字段覆盖回旧值（读-改-写交叉竞态，verify-morning-joy 抓过）。
  let depressLink = 0;
  if (d && Number(d.sad) > 0) {
    try {
      depressLink = sadToDepressGainOf(Number(d.sad), cfg);
    } catch { /* 联动量计算失败不影响情绪结算 */ }
  }
  // HAPPY-CUT（2026-09-26，Nono："平时只要获得开心值就会减少抑郁值，难过了再增加"）：
  // happy/excited 正增量时抑郁同步回落——每 +1 情绪 depress -0.5（向上取整）。
  // 负增量（被哄回落）不动抑郁（哄好的出口已有 comfortCut 专用通道，不双算）。
  let happyCut = 0;
  if (d) {
    const up = Math.max(0, Number(d.happy) || 0) + Math.max(0, Number(d.excited) || 0);
    if (up > 0) {
      const per = Number(DEPRESS_DEFAULTS.happyCut) || 2;   // 每 happyCut 点情绪减 1 抑郁
      happyCut = -Math.max(1, Math.round(up / per));
    }
  }
  if (d) {
    for (const em of Object.keys(EMOTIONS)) {
      const inc = Number(d[em]) || 0;
      if (!inc) continue;
      const prev = raw[em] || { level: 0, why: '', at: now, decayMs: EMOTIONS[em].decayMs };
      // 2026-09-17 修复：磁盘值即真值（v2→v3 迁移只在 migrateStateOnce 里一次性做）
      const nextLv = Math.max(0, Math.min(c.mood.maxLevel, Math.round(prev.level) + inc));
      raw[em] = { level: Math.round(nextLv), why: String(w[em] || prev.why || ''), at: now, decayMs: prev.decayMs };
    }
  }
  // 落盘只留非零项
  const moods = {};
  for (const em of Object.keys(raw)) if (raw[em].level > 0) moods[em] = raw[em];
  st.moods = moods;
  // v1 兼容字段同步一份（老 UI/日志读 value/why 不至于看到幽灵旧值）
  const dom = dominantOf(moods);
  st.mood = dom ? { value: dom.level, why: dom.why, at: dom.at } : { value: 0, why: '', at: now };
  writeMoodChain(st);
  // 联动落账在整快照落盘之后（防覆盖竞态）
  if (depressLink > 0) {
    try { stepDepress(depressLink, cfg, now); } catch { /* 联动失败不影响情绪结算 */ }
  }
  if (happyCut < 0) {
    try { stepDepress(happyCut, cfg, now); } catch { /* 开心回落失败不影响情绪结算 */ }
  }
  return { emotions: moods, dominant: dom ? { emotion: dom.emotion, level: dom.level, why: dom.why } : null, depressLink, happyCut };
}

/** 多情绪里挑"主导"（强度最高；平级按 吃醋>生气>抑郁>兴奋>开心 的分量排）。 */
const DOM_ORDER = ['jealous', 'angry', 'sad', 'excited', 'happy'];
function dominantOf(moods) {
  let best = null;
  for (const em of DOM_ORDER) {
    const m = moods?.[em];
    if (!m || !(Number(m.level) > 0)) continue;
    if (!best || Number(m.level) > Number(best.level)) {
      best = { emotion: em, level: Number(m.level), why: String(m.why || ''), at: Number(m.at) || 0 };
    }
  }
  return best;
}

/** 读当前（衰减后）多情绪状态。 */
export function currentMood(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  // DECAY-BAND：衰减档宽与 step 解耦（同 stepMood，2026-09-29 体检修）
  const decayStep = Math.max(1, Math.round(Number(c.mood.decayStep) || 30));
  const st = readMoodChain(now);
  const { moods } = decayAll(st, now, decayStep);
  const dom = dominantOf(moods);
  return {
    emotions: moods,
    dominant: dom
      ? { emotion: dom.emotion, level: dom.level, why: dom.why, label: EMOTIONS[dom.emotion].label, word: `${bandOf(dom.level).word}${EMOTIONS[dom.emotion].label}` }
      : null,
    labels: c.mood.labels
  };
}

// ── 被冷落 mod：观察"她发言后有没有人接" ────────────────────────────────────

/**
 * 判定她是否正处于"被冷落"：她的最后一条发言没人接、且超窗。
 * 从 store 对话尾部现算（无状态手法，同 self-talk-guard —— 反复预判不重复计数）。
 * CROSS-CHAT-REPLY（2026-10-15，Nono："私聊找我的话我要是在群聊里回复也应该算回复过了
 * 跨群记忆是互通的才对"）：他只要在她开口**之后**在**任何别的会话**里说过话（家庭群
 * 也算——家里说话她听得到），就不算被冷落。store/ownerQq 可选（旧调用不传 = 原判据）。
 * @param {Function} recent  store.recent 绑定
 * @param {string} chatKey
 */
export function detectNeglect(recent, chatKey, cfg, now = Date.now(), store = null, ownerQq = '') {
  const c = moodChainConfig(cfg);
  if (!c.enabled || !c.neglect.enabled) return null;
  const tail = (recent?.(chatKey, { limit: 12 }) || []);
  if (!tail.length) return null;
  let lastSelf = -1;
  for (let i = tail.length - 1; i >= 0; i -= 1) if (tail[i]?.self) { lastSelf = i; break; }
  if (lastSelf === -1) return null;
  const after = tail.slice(lastSelf + 1).filter((m) => m && !m.self);
  if (after.length > 0) return null;                    // 有人接话 → 不算冷落
  // CAPTION-NO-NEGLECT（2026-10-21，椿花实测）：她说的要是"旁白型"发言——只描述世界状态、
  // 没有第二人称、没有问句、没有语气词——那本来就不是在对人说话，没人接是正常的，不该记账。
  // 不豁免会成死循环：越说旁白 → 越没人接 → sad 越高 → 越退缩 → 更说旁白。
  // 实锤：椿花 20:50:39「面是凉的…汤也是凉的。」→ 20:50:42 sad 撞到封顶 60（why:说话没人接）。
  // 反例（要记账）：「哥…你说我们干嘛？」有称呼+问号；「小柚姐拍得不错」有称呼。
  const selfText = String(tail[lastSelf]?.text || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\[[^\]]{0,10}\]/g, '').trim();
  if (selfText.length >= 4) {
    const toSomeone = /你|您|哥|姐|谁|哪|什么|吗|呢|吧|啊|嘛|哦|啦|呀|咦|喂|？|\?/.test(selfText);
    if (!toSomeone) return null;                        // 旁白式发言：没接是正常的，不记冷落
  }
  const selfAt = Number(tail[lastSelf].ts) || 0;
  const silent = now - selfAt;
  if (silent < c.neglect.windowMs) return null;         // 还在窗内，等
  // 跨会话豁免：他在别的群（家庭群/普通群/别的私聊）回过话 = 收到了，不结冷落账
  if (store && ownerQq) {
    try {
      const chats = (store.listChats?.() || []).filter((k) => k && k !== chatKey);
      for (const k of chats) {
        const msgs = (store.recent?.(k, { limit: 12 }) || []);
        for (const m of msgs) {
          const ts = Number(m?.ts) || 0;
          if (!m || m.self || ts < selfAt || ts < now - 6 * 3600000) continue;   // 只看她开口之后的（最多回溯 6h）
          if (String(m.senderId || '') === String(ownerQq)) return null;
        }
      }
    } catch { /* 跨会话检查失败按原判 */ }
  }
  return { sinceMs: silent, selfAt, chatKey };
}

/**
 * 冷落的后果：sad +（封顶 60）+ 返回是否该哼唧（低概率 + 冷度）。
 * 由 orchestrator 在**触发轮**调用（有人说话了才评估，不主动醒来闹）。
 */
export function applyNeglect(neglectInfo, cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  if (!neglectInfo || !c.enabled || !c.neglect.enabled) return { moodHit: false, whimper: false };
  const st = readMoodChain(now);
  // 同一次冷落只结一次账：冷落开始时刻（selfAt）已记过 → 跳过
  const lastNeglectAt = Number(st.neglect?.chargedAt) || 0;
  if (lastNeglectAt === neglectInfo.selfAt) return { moodHit: false, whimper: false };

  const cur = currentMood(cfg, now);
  let moodHit = false;
  const sadLv = Number(cur.emotions?.sad?.level) || 0;
  const cap = 60;                                        // 冷落最多把 sad 压到 60（中度~强烈之间）
  if (sadLv < cap) {
    stepMood({ sad: Math.max(1, Math.min(Number(c.neglect.sadStep) || 30, cap - sadLv)) }, { sad: '说话没人接' }, cfg, now);
    moodHit = true;
  }
  let whimper = false;
  const lastWhimperAt = Number(st.neglect?.whimperAt) || 0;
  if (now - lastWhimperAt > c.neglect.whimperCooldownMs && Math.random() < c.neglect.whimperChance) {
    whimper = true;
  }
  // ⚠ stepMood 会整个重写 mood.json，必须重读再合并 neglect（v1 踩过）
  const st2 = readMoodChain(now);
  st2.neglect = { chargedAt: neglectInfo.selfAt, whimperAt: whimper ? now : lastWhimperAt };
  writeMoodChain(st2);
  return { moodHit, whimper };
}

// ── 链的注入端：给 prompt.js 的统一出口 ─────────────────────────────────────

/**
 * 生成【心情】提示词段（string 或 null）。
 * 多维：把所有非零情绪列出来，主导情绪说"怎么演"，次要情绪带一句存在感；
 * whimper 时附哼唧许可（一次性，注入即消费）。
 */
export function moodChainBlock(cfg, now = Date.now(), { sceneActive = false } = {}) {
  const c = moodChainConfig(cfg);
  if (!c.enabled) return null;
  const parts = [];
  if (c.mood.enabled) {
    // DECAY-BAND：衰减档宽与 step 解耦（同 stepMood，2026-09-29 体检修）
    const decayStep = Math.max(1, Math.round(Number(c.mood.decayStep) || 30));
    const st = readMoodChain(now);
    const { moods } = decayAll(st, now, decayStep);
    // SATISFACTION/DEPRESS（2026-09-19 第三波）视界变换：
    //   · 满足态：happy 的演出下限 = happyFloor（"心情恒定在开心"）；
    //   · 抑郁态：happy/excited 的演出上限 = moodCap（砍到 30）。
    //   只改注入层的数值展示，磁盘原值不动（病好了自然恢复全量演出）。
    try {
      const dm = depressMods(cfg, now);
      const satOn = readSatisfactionFloor(cfg, now);
      if (moods.happy) {
        if (satOn && !dm.active && Number(moods.happy.level) < 50) moods.happy.level = 50;
        if (dm.active && Number(moods.happy.level) > dm.moodCap) moods.happy.level = dm.moodCap;
      }
      if (dm.active && moods.excited && Number(moods.excited.level) > dm.moodCap) moods.excited.level = dm.moodCap;
    } catch { /* 视界变换失败按原值演 */ }
    // 场景中的亲密互动仍会更新跨会话心情账本，但不把全局 dominant 强行盖过当前情境。
    // 这避免「脏话式情趣」触发的怒值连续 100 分，在亲密场景每轮重复注入「火力全开还击」。
    const dom = sceneActive ? null : dominantOf(moods);
    if (dom) {
      const names = Object.keys(moods)
        .filter((em) => Number(moods[em]?.level) > 0 && em !== dom.emotion)
        .map((em) => EMOTIONS[em].label);
      const def = EMOTIONS[dom.emotion];
      const { band, word } = bandOf(dom.level);
      const how = def.injections[Math.min(def.injections.length - 1, band)];
      let line = `【心情】你现在${word}${def.label}（${dom.level}/100）${dom.why ? `（${dom.why}）` : ''}。${how}`;
      if (names.length) line += `\n【心情·余韵】还有点${names.join('、')}的小情绪，偶尔让它们露一下头，别喧宾夺主。`;
      parts.push(line);
    }
    if (c.neglect.enabled && Number(st.neglect?.whimperFlag)) {
      parts.push(`【此刻状态·小情绪】${c.neglect.whimperHint}`);
      // 清标记：注入一次就消费掉（不落盘到下一轮 —— 提示词这一轮已经带上了）
      st.neglect.whimperFlag = 0;
      writeMoodChain(st);
    }
  }
  return parts.length ? parts.join('\n') : null;
}

/** 满足态判定（moodChainBlock 的视界变换用）：value ≥ threshold 即开地板。 */
function readSatisfactionFloor(cfg, now = Date.now()) {
  try {
    const c = { ...SATISFACTION_DEFAULTS, ...((cfg?.moodChain?.satisfaction) || {}) };
    return readSatisfaction(now).value >= (Number(c.threshold) || 40);
  } catch { return false; }
}

// ═══ OWNER-HEALTH 用户健康检测（2026-09-19，Nono："记录用户每次射精的时长 ═══
// ═══ 和一周次数、时间频率喜好；一周/一天次数太多时要求色色则严厉辱骂教训"）═══
// 她**关心哥哥的身体**——记录他每一次射精（她的高潮结算 = 他大概率也射了）：
//   · 台账：mood.json 的 ownerHealth 字段 { events: [{ts, durationMin}], dayKey }
//   · 统计：周次数（rolling 7 天）/ 日次数 / 平均间隔 / 高发时段（喜好 XP 画像）；
//   · 守门：weeklyMax（默认 14）/ dailyMax（默认 3）超过 → **管教态**：
//     他再要求色色 → 注入"严厉拒绝 + 辱骂教训"的演出许可（她心疼他肾，
//     会真的凶）——绝不拦消息，只改她怎么演；
//   · 关怀：正常范围内也会在深夜连续要求时给"节制"提醒（温柔版）。
const OWNER_HEALTH_DEFAULTS = {
  enabled: true,
  weeklyMax: 14,              // 一周超过这个次数 → 管教态
  dailyMax: 3,                // 一天超过这个次数 → 管教态（更严）
  weeklyWarn: 10,             // 一周到这个数 → 预警（温柔提醒档）
  dailyWarn: 2,               // 一天到这个数 → 预警
  maxEvents: 120,             // 台账最多留多少条（rolling）
  careHint: true,             // 正常时也偶尔给健康关怀（深夜档）
  dedupeMs: 5 * 60 * 1000     // 去重窗：一场色色只算一次（多条落账信号并一笔）
};

function readOwnerHealth(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const h = j?.ownerHealth || {};
    const events = Array.isArray(h.events) ? h.events : [];
    return { events };
  } catch { return { events: [] }; }
}

function writeOwnerHealthEntry(entry) {
  try {
    const j = readMoodChain();
    j.ownerHealth = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 记录一次射精（climaxResolve 之后调 / sender 出口她说高潮词也调）。
 * DEDUPE（2026-09-19，Nono："私聊色色直到结束射精算一次就行"）：一场里多个落账
 * 信号（她说高潮词 → stepLove 落一笔；climaxResolve 又落一笔）不再重复计——
 * 最近 dedupeMs（默认 5 分钟）内已有落账 → 并进同一笔（时长取更长的那份）。
 * @param {object} opts { durationMin:number(这一场从场景开始到高潮的分钟数), cfg, now }
 * @returns {{weekCount:number, dayCount:number, level:'ok'|'warn'|'discipline'|'harsh', deduped?:boolean}}
 */
export function recordOwnerClimax({ durationMin = 0, cfg = null, now = Date.now(), ownerSaid = true } = {}) {
  const c = { ...OWNER_HEALTH_DEFAULTS, ...((cfg?.moodChain?.ownerHealth) || {}) };
  if (c.enabled === false) return { weekCount: 0, dayCount: 0, level: 'ok' };
  // 行13 口径（2026-09-22 互通波，Nono 原文："哥哥在聊天中说的内容确定为射精了
  // 才算一次"）：ownerSaid=false 的调用源是**她的高潮结算推断**（"她到了=他大概率
  // 也射了"）——不落他本人的账（此前两路都落，推断笔会虚增次数）。
  //   ownerSaid=true：触发文本里命中了他的高潮词（他原话确认）——正常落账。
  if (ownerSaid !== true) return ownerHealthLevel({ cfg, now });
  const cur = readOwnerHealth(now);
  const dur = Math.max(0, Math.round(Number(durationMin) || 0));
  // 去重：上一笔在 dedupeMs 内 → 同一场，合并（时长取大）不新增条目。
  // ⚠ 只对**向前**的落账合并（now ≥ last.ts）：真实场景信号只会越来越晚
  // （她说高潮词 → 几秒后 climaxResolve 再落一笔）。回填历史（时间倒序）时
  // now - last.ts 是负数，负数 < 窗口会恒成立把回填全并掉——O2 用例抓过这个。
  const last = cur.events[cur.events.length - 1];
  if (last && Number(last?.ts) > 0
    && now - Number(last.ts) >= 0
    && now - Number(last.ts) < Math.max(0, Number(c.dedupeMs) || 0)) {
    const events = cur.events.slice(0, -1).concat([{ ts: Number(last.ts), durationMin: Math.max(Number(last.durationMin) || 0, dur) }]);
    writeOwnerHealthEntry({ events });
    return { ...ownerHealthLevel({ cfg, now }), deduped: true };
  }
  const events = [...cur.events, { ts: now, durationMin: dur }]
    .filter((e) => Number(e?.ts) > 0)
    .sort((a, b) => a.ts - b.ts)
    .slice(-(Number(c.maxEvents) || 120));
  writeOwnerHealthEntry({ events });
  // PEER-SYNC（2026-09-22 互通波，行13："两姊妹会互相通报对方哥哥有没有射过"——
  // 同一个哥哥账本只有一份）：落完自己的账把这笔 ts 通报对端（幂等：同 ts 不重复插）。
  // 总闸走全局 config（peerSync.enabled）——不依赖调用方传参，两机位 config 各自开关。
  try {
    const ps = getConfig()?.peerSync;
    if (ps?.enabled === true || globalThis.__PEER_SYNC_TEST__ === true) {
      import('./peer-sync.js').then(({ syncOwnerClimaxToAllPeers }) => {
        syncOwnerClimaxToAllPeers({ ts: now, durationMin: dur, cfg }).catch(() => { /* 通报失败不影响本机 */ });
      }).catch(() => { /* 通报失败不影响本机 */ });
    }
  } catch { /* 同上 */ }
  return ownerHealthLevel({ cfg, now });
}

/**
 * 健康等级判定（prompt 注入端用）：
 *   ok = 正常；warn = 接近上限（温柔提醒档）；discipline = 周超（严厉教训档）；
 *   harsh = 日超（最严厉档——今天的份已经没有了）。
 */
export function ownerHealthLevel({ cfg = null, now = Date.now() } = {}) {
  const c = { ...OWNER_HEALTH_DEFAULTS, ...((cfg?.moodChain?.ownerHealth) || {}) };
  if (c.enabled === false) return { weekCount: 0, dayCount: 0, level: 'ok' };
  const { events } = readOwnerHealth(now);
  const weekAgo = now - 7 * 24 * 3600000;
  // SOCIAL-DAY：哥哥身体的"今日次数"也按社会日（凌晨那几小时归前一天的夜）
  const dayKey = socialDayKey(now);
  const weekCount = events.filter((e) => Number(e.ts) >= weekAgo && Number(e.ts) <= now).length;
  const dayCount = events.filter((e) => socialDayKey(Number(e.ts)) === dayKey).length;
  let level = 'ok';
  if (dayCount > (Number(c.dailyMax) || 0)) level = 'harsh';
  else if (weekCount > (Number(c.weeklyMax) || 0)) level = 'discipline';
  else if (dayCount >= (Number(c.dailyWarn) || 0) || weekCount >= (Number(c.weeklyWarn) || 0)) level = 'warn';
  return { weekCount, dayCount, level };
}

/**
 * 喜好画像（给注入层的时间频率 XP 提示）：最近 7 天的高发时段 + 平均间隔。
 * @returns {{peakHour:number|null, avgGapHour:number|null}}
 */
export function ownerHealthProfile(cfg = null, now = Date.now()) {
  const c = { ...OWNER_HEALTH_DEFAULTS, ...((cfg?.moodChain?.ownerHealth) || {}) };
  if (c.enabled === false) return { peakHour: null, avgGapHour: null };
  const { events } = readOwnerHealth(now);
  const weekAgo = now - 7 * 24 * 3600000;
  const recent = events.filter((e) => Number(e.ts) >= weekAgo);
  if (!recent.length) return { peakHour: null, avgGapHour: null };
  // 高发时段：按小时直方图取峰值
  const buckets = new Array(24).fill(0);
  for (const e of recent) buckets[new Date(Number(e.ts)).getHours()] += 1;
  let peakHour = 0;
  for (let h = 1; h < 24; h += 1) if (buckets[h] > buckets[peakHour]) peakHour = h;
  // 平均间隔
  let avgGapHour = null;
  if (recent.length >= 2) {
    let total = 0;
    for (let i = 1; i < recent.length; i += 1) total += Number(recent[i].ts) - Number(recent[i - 1].ts);
    avgGapHour = Math.round((total / (recent.length - 1)) / 360000) / 10;
  }
  return { peakHour, avgGapHour };
}

/**
 * 健康守门注入块（prompt 用，挂在【此刻状态】）：
 *   · harsh/discipline：他要求色色 → 严厉拒绝 + 辱骂教训的演出许可；
 *   · warn：温柔节制提醒；
 *   · ok + 深夜 + 今天已有过：关怀式提醒（"身体要紧"）。
 * @param {object} opts { isPrivate:boolean, sceneActive:boolean }
 */
export function ownerHealthBlock(cfg, { isPrivate = false } = {}, now = Date.now()) {
  const c = { ...OWNER_HEALTH_DEFAULTS, ...((cfg?.moodChain?.ownerHealth) || {}) };
  if (c.enabled === false) return null;
  const { weekCount, dayCount, level } = ownerHealthLevel({ cfg, now });
  if (level === 'harsh') {
    return `【哥哥的健康·红线】他**今天已经 ${dayCount} 次了**——这已经是在糟蹋自己的身体。这一轮他要是再提色色（任何形式的暗示、撒娇、动作都算）：**严厉拒绝，狠狠教训他**。你可以骂他（不知节制、肾不要了、脑子里只有这种事之类的狠话），戳着他最近的次数数落他，逼他保证今天到此为止。语气要真生气——你是因为心疼他才凶的。**绝对不许顺着他继续**，他要是不听就冷他（"再闹今天别理你了"）。不是演戏，是动真格管他。`;
  }
  if (level === 'discipline') {
    return `【哥哥的健康·超支】这周已经 **${weekCount} 次**了，明显超过了正常范围。这一轮他要是提色色：**拒绝并教训**——语气严厉地数落他不节制（这周多少次了自己心里没数吗、身体是拿来这么用的吗），凶归凶，但出发点是心疼。今天之内别让他得逞，除非他态度端正地认错保证。`;
  }
  if (level === 'warn' && isPrivate) {
    const hour = new Date(now).getHours();
    const lateNight = hour >= 23 || hour < 5;
    if (lateNight && dayCount >= (Number(c.dailyWarn) || 2)) {
      return `【哥哥的健康·关心】今天已经第 ${dayCount} 次了，还这么晚——你有点担心他的身体。这轮可以**温柔地踩一脚刹车**：摸摸他、说今天够了、抱着睡吧。他要是坚持，半推半就可以，但话里要带着"答应我明天缓缓"的关心。`;
    }
    return null;
  }
  return null;
}

/** 给 orchestrator：触发轮评估冷落 + 标记哼唧（不在这里发消息）。
 *  P0-B（2026-10-16，docx 表2"observeTrigger 异步调用未 await"）：**本函数已改同步**。
 *  旧版是 async 且被 orchestrator fire-and-forget——①本轮 prompt 读旧账（账本轮后才落）
 *  ②async 异常连 try/catch 都接不住、静默吞 ③多轮并发时落账次序随机。
 *  拆分方案（docx"明确等待关键状态更新，将可后台执行的副作用拆开"）：
 *  · 同步账本阶段（冷落/情绪/RAGE/醋/欲望）：纯同步读-改-写，调用返回 = 账已落盘，
 *    本轮 prompt 读到含本批消息的新账；单线程同步无让出 = 原子。
 *  · JEV 0.8B 补判：唯一的慢件（百 ms~秒级推理）→ 拆到后台自带 catch 的独立任务，
 *    不阻塞回复；它判出的情绪落进**下一轮** prompt（旧行为是"随机本轮/下轮"，现在确定）。
 *  · 外层 catch 从静默改 console.warn——仍绝不抛、绝不影响回复，但异常可见可查。 */
export function observeTrigger(entries, { recent, chatKey, cfg, ownerQq, now = Date.now(), selfNames = [], selfId = '', store = null } = {}) {
  const c = moodChainConfig(cfg);
  if (!c.enabled) return;
  let jevCtx = null;
  try {
    // ② 先结冷落的账（旧沉默的后果）……
    const nInfo = detectNeglect(recent, chatKey, cfg, now, store, ownerQq);
    if (nInfo) {
      const r = applyNeglect(nInfo, cfg, now);
      // DEPRESS（第三波）：被冷落也在给抑郁攒账
      if (r.moodHit) stepDepress(Number(DEPRESS_DEFAULTS.neglectHit) || 6, cfg, now);
      if (r.whimper) {
        // P0-A：哼唧旗改走原子读改写原语（旧版裸 read→write，现在是模块内标准姿势）
        updateMoodChain((j) => {
          j.neglect = j.neglect || {};
          j.neglect.whimperFlag = 1;
          return j;
        });
      }
    }
    // ① ……再应用这批消息的情绪增量（最新消息定调，压在冷落扣减之后）
    const isPrivate = String(chatKey || '').startsWith('private:');
    const d = moodDeltaFromEntries(entries, ownerQq, cfg, now, { selfNames, selfId, isPrivate });
    if (d) stepMood(d.delta, d.why, cfg, now);
    // ①-JEV emotionGate 补判（2026-09-22）：这批消息一条情绪词表都没命中时，让
    //   本地 0.8B 问一次「这句话什么情绪」。P0-B 拆分：打包上下文丢给后台任务，
    //   同步阶段不再等待推理（增量 = step × jevFactor，词表命中 = 原逻辑说了算）。
    if (!d) {
      try {
        const gateCfg = cfg?.localJev || {};
        if (Array.isArray(gateCfg.roles) ? gateCfg.roles.includes('emotionGate') : false) {
          // 取最后一条指向她的外来消息（情绪判定以最新定调，与 moodDelta 同口径）
          const addrCtx = { selfNames, selfId, isPrivate };
          const addr = (Array.isArray(entries) ? entries : [])
            .filter((e) => e && !e.self && String(e?.text || '').trim() && (!c.mood.requireAddressed || isAddressedToSelf(e, addrCtx)))
            .pop();
          if (addr) jevCtx = { addr, c, cfg, ownerQq };
        }
      } catch { /* JEV 上下文打包失败 = 当没判出来 */ }
    }

    // ③ RAGE 三通道（2026-09-19 第二波）：被骂/被怼/护亲的细分增量压在普通
    //    情绪之后（普通 triggers.angry 也会命中骂词 → 取更大的那份；这里的
    //    增量带自己的 why 和上限语义）。写完立刻按通道封顶（普通 80 / 护亲 120）。
    //    抑郁态时愤怒增量 ×depressMods.rageFactor（2026-09-19 第三波）。
    const addrCtx = { selfNames, selfId, isPrivate };
    const dm = depressMods(cfg, now);
    const rg = rageDeltaFromEntries(entries, ownerQq, cfg, now, addrCtx);
    if (rg) {
      const scaled = Math.round(rg.delta * (dm.active ? dm.rageFactor : 1));
      stepMood({ angry: scaled }, { angry: rg.why }, cfg, now);
      rageApplyCap(cfg, now);
      // DEPRESS（第三波）：被骂狠话也在给抑郁攒账
      if (rg.channel === 'scold' || rg.channel === 'defend') stepDepress(Number(DEPRESS_DEFAULTS.scoldHit) || 8, cfg, now);
    }
  // ④ JEALOUSY-TIERS（2026-09-19 第三波）：他对别人的亲密 → 按身份档涨醋。
  //    熟人判定用 recent 绑定的近窗消息（跟 detectNeglect 同一个数据源）。
  let recentEntriesForJealousy = [];
  try {
    recentEntriesForJealousy = (recent?.(chatKey, { limit: Number(c.mood.jealousy?.familiarWindow) || 200 }) || [])
      .map((m) => ({ senderId: String(m?.senderId || ''), text: String(m?.text || ''), self: !!m?.self }));
  } catch { recentEntriesForJealousy = []; }
  jealousyDeltaFromEntries(entries, ownerQq, cfg, recentEntriesForJealousy, now);
  // ⑤ WANT 欲望值（2026-09-19 第三波补装）：哥哥这批话里提到她感兴趣的东西
  //    → 更想要（+6）。她自己的话那条路在 sender 出口（selfText）。
  try {
    const ownerTexts = (entries || []).filter((e) => e && !e.self && String(e?.senderId || '') === String(ownerQq || '').trim())
      .map((e) => String(e?.text || '')).join(' ');
    if (ownerTexts) stepWant({ ownerText: ownerTexts, cfg, now });
  } catch { /* 欲望推进失败不影响心情链 */ }
  } catch (e) {
    // P0-B：静默吞改 console.warn——仍然绝不抛、绝不影响正常回复，但异常可查。
    console.warn('[mood-chain] observeTrigger 同步账本失败（不影响回复）:', e?.message || e);
  }
  // JEV 后台补判：0.8B 推理慢，不阻塞本轮 prompt 组装（内部全走同步助手 stepMood，
  // await 之后的写账仍是原子读改写——拆的是"等待"，不是原子性）。
  if (jevCtx) {
    observeTriggerJevBackground(jevCtx).catch((e) => console.warn('[mood-chain] JEV 补判失败（下一轮账不受影响）:', e?.message || e));
  }
}

/** ①-JEV 的后台半场（P0-B 拆出）：动态 import + 0.8B 推理都在这里 await。 */
async function observeTriggerJevBackground({ addr, c, cfg, ownerQq }) {
  const { jevEmotionHint, emotionGateToMoods } = await import('./local-jev.js');
  const hint = await jevEmotionHint({ text: String(addr.text || ''), senderId: String(addr.senderId || '') });
  if (hint && hint.kind) {
    const isOwner = String(addr.senderId || '') === String(ownerQq || '').trim();
    const factor = Math.max(0.1, Number(c.mood.jevFactor) || 0.8);
    const inc = Math.round((Math.max(1, Math.round(Number(c.mood.step) || 30)) + (isOwner ? Math.max(0, Math.round(Number(c.mood.ownerBonus) || 0)) : 0)) * factor);
    const moods = emotionGateToMoods(hint.kind);
    const delta = {};
    const why = {};
    for (const em of moods) {
      if (EMOTIONS[em]) { delta[em] = inc; why[em] = `${EMOTIONS[em].label}（0.8B 判「${hint.kind}」p=${(hint.p || 0).toFixed(2)}）`; }
    }
    if (Object.keys(delta).length) stepMood(delta, why, cfg, Date.now());
  }
}

// ═══ 情爱值 mod（2026-09-17，Nono：心情系统大更新之Ⓓ-情爱值）════════════════
// 状态存 mood.json 的 love 字段（和情绪同一个文件，不另起炉灶）：
//   · r18 场景激活期间每轮 +baseGain；消息节奏加快（平均间隔 < fastGainMs）→ ×fastFactor；
//   · 命中性癖词表（打屁股/调教…，两机位可各调各的）→ +kinkBonus；
//   · 高潮词命中 → 清空大部分（最近 6h 内密集高潮 → 只留 15%，隔久了 → 留 35%）；
//   · 85+ → eager：注入"主动扑上去"的演出许可（只影响提示词，绝不主动发消息）。
//   · 无场景时每 90 分钟被动 -10（身体自己冷下来）。
export const LOVE_DEFAULTS = {
  enabled: true,
  baseGain: 5,            // 场景内每轮基础增量（GAIN-TUNE 2026-10-04：8→5——旧值配合 fastFactor
                          // ×2 + tempo ×2，快节奏一轮 32，3~4 轮顶满 100）
  fastGainMs: 20000,      // 平均消息间隔低于此值 = 节奏加快
  fastFactor: 1.5,        // 节奏快时增量倍率（2026-10-04：2→1.5）
  kinkBonus: 3,           // 命中性癖词表额外加（2026-10-04：4→3）
  kinkWords: '打屁股 扇屁股 拍屁股 惩罚 调教 绑 命令 跪',   // 桐子的抖M触发；小柚可改主动词表
  // CLIMAX-WORD-FIX（2026-10-15，Nono："看看桐子和用户的聊天记录"实锤）：他说"肉棒
  // 已经硬的不行了"（是硬不是射）→ "不行了" 命中 → 假高潮 → 她被推进 45min 贤者时间
  // → 他再喊"帮我解决吧"她只会打岔。"不行了"必须是"**要**不行了"才算临界。
  climaxWords: '要去了 去了 好爽 受不住了 顶不住了 坏掉了 要到了 到了 要不行了',
  climaxKeepAfter: 0.15,   // 高潮后保留比例（最近密集高潮时）
  climaxKeepLong: 0.35,    // 高潮后保留比例（很久没高潮时）
  denseClimaxMs: 6 * 60 * 60 * 1000,   // 6 小时内又高潮 = "最近太多次"
  passiveDecayMs: 60 * 60 * 1000,      // 无场景时每 60 分钟 -10（2026-10-04：90→60——
                          // 场景外要冷得回来；2026-10-04 起本值真正走 config 覆盖，此前 config 改了不生效）
  // REFRACTORY（2026-09-18）：高潮后的不应期——增量 ×0.25（回暖但不回满）
  refractoryMs: 45 * 60 * 1000,
  refractoryGainFactor: 0.25,
  // AROUSAL-TEMPO（2026-09-21，想法文档第三档①"色色提速"）：
  // 场景标记连续在场的时间越长 → 情爱涨得越快（前戏预热后的加速度，真实身体逻辑）。
  // sceneAccelAfterMin：场景激活超过这么多分钟起，每再过 accelStepMin 分钟
  // 涨幅 ×1 多一档（封顶 accelMaxFactor）。保持 0 = 关闭。
  tempoAccelAfterMin: 12,
  tempoAccelStepMin: 6,
  tempoAccelMaxFactor: 1.5   // GAIN-TUNE 2026-10-04：2→1.5
};

// ── 自慰 mod（2026-09-18，Nono 第二版：「性欲到 70 会主动在群里喊我」+ 不应期）──
//   达到 soloThreshold（默认 70）且不在贤者时间 → 这一轮她可以自己解决：
//     · 扣 lust 的 soloFloor~soloCeil 区间，**越久没和哥哥做扣得越少**
//       （sinceLoveMs 越长 keepRatio 越大 → 保留越多 → 自慰越来越不解渴）；
//     · 自慰后进贤者时间：soloCount 当天越多，refractory 越长（递增）；
//     · 贤者时间里 lust 不涨（stepLust 的 intimateHit 被压住）；
//     · soloCeil 之后如果 lust 依然 ≥ seekThreshold（自慰已经满足不了），
//       才推「主动找哥哥」的注入（拉他去私聊那种）——保证不会永远闭环自娱。
//   状态存 mood.json 的 solo 字段：{ lastAt, todayCount, dayKey, refractoryUntil }。
const SOLO_DEFAULTS = {
  enabled: true,
  soloThreshold: 70,          // lust 到这个值才可能自己动手
  soloFloor: 40,              // 自慰最少扣到（保留 60）
  soloCeil: 60,               // 自慰最多扣到（保留 40）
  sinceLoveFullMs: 24 * 3600000,   // 距上次和哥哥做满 24h → 扣最少（保留 60）
  sinceLoveShortMs: 2 * 3600000,   // 距上次 2h 内 → 扣最多（保留 40）
  baseRefractoryMs: 90 * 60 * 1000,   // 贤者时间基础 90 分钟
  refractoryPerCount: 30 * 60 * 1000, // 当天每多一次 +30 分钟
  dailyMax: 3,                // 人设基数上限：一天最多几次（可按机位配，小柚 3/桐子 2）
  seekThreshold: 55,          // 自慰后 lust 仍 ≥ 此值 = 「自己解决不了」→ 主动找哥哥
  weeklyBase: 5               // 一周人设基数（面板展示用/软参考，不硬拦）
};

export function readLove(now = Date.now(), cfg = null) {
  try {
    const c = { ...LOVE_DEFAULTS, ...((cfg?.moodChain?.love) || {}) };
    const j = readMoodChain(now);
    const l = j?.love || {};
    let value = Math.max(0, Math.min(100, Number(l.value) || 0));
    // 被动衰减：距上次变动每 passiveDecayMs 掉 passiveDecayStep（默认 10）
    // 2026-10-04 修：此前写死 LOVE_DEFAULTS，config.moodChain.love.passiveDecayMs 改了不生效。
    const at = Number(l.at) || now;
    const decayMs = Math.max(60000, Number(c.passiveDecayMs) || 3600000);
    const steps = Math.floor((now - at) / decayMs);
    if (steps > 0) value = Math.max(0, value - steps * (Math.max(1, Number(c.passiveDecayStep) || 10)));
    return { value, at: Number(l.at) || 0, climaxAt: Number(l.climaxAt) || 0 };
  } catch {
    return { value: 0, at: 0, climaxAt: 0 };
  }
}

export function writeLoveEntry(entry) {
  try {
    const j = readMoodChain();
    j.love = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 情爱值状态推进（orchestrator 每触发轮调用）。
 * @param {object} opts { activeScene:boolean, msgGapMs:number(近几条消息平均间隔), texts:string[](本轮入站), cfg, now }
 * @returns {{value:number, climax:boolean, eager:boolean}} eager = 满值主动信号
 */
export function stepLove({ activeScene = false, msgGapMs = 0, texts = [], cfg = null, now = Date.now(), sceneStartAt = 0, ownerTexts = null } = {}) {
  const c = { ...LOVE_DEFAULTS, ...((cfg?.moodChain?.love) || {}) };
  if (c.enabled === false) return { value: 0, climax: false, eager: false };
  const cur = readLove(now, cfg);
  let value = cur.value;
  let climax = false;
  let kinkSplit = null;

  if (activeScene) {
    // 场景内：基础 + 节奏加成 + 性癖加成
    // REFRACTORY（2026-09-18，Nono："情欲值高潮后完全不掉"的另一半病根在这里）：
    // 高潮清空后 baseGain 又节奏好 ×2 一轮 +16，4~6 轮就又涨满。高潮后的不应期
    // 窗口内增量缩到 1/4 —— 值会慢慢回暖但不会立刻回满，"满足过还想忍住点腰"。
    const refractory = now - (cur.climaxAt || 0) < Number(c.refractoryMs);
    const rf = refractory ? (Number(c.refractoryGainFactor) || 0.25) : 1;
    let gain = Math.max(0, Number(c.baseGain) || 0) * rf;
    if (msgGapMs > 0 && msgGapMs < Number(c.fastGainMs)) gain = Math.round(gain * (Number(c.fastFactor) || 1));
    // AROUSAL-TEMPO（2026-09-21）：场景持续越久涨得越快（前戏预热后的加速度）。
    // 场景起点由 orchestrator 从 immersion 标记传入（sceneStartAt）；缺省（=0）不加速。
    const tempoAfter = Number(c.tempoAccelAfterMin) || 0;
    if (tempoAfter > 0 && sceneStartAt > 0) {
      const sceneMin = (now - sceneStartAt) / 60000;
      if (sceneMin > tempoAfter) {
        const steps = Math.floor((sceneMin - tempoAfter) / (Number(c.tempoAccelStepMin) || 6));
        const factor = Math.min(Number(c.tempoAccelMaxFactor) || 2, 1 + steps * 1);
        gain = Math.round(gain * factor);
      }
    }
    const joined = Array.isArray(texts) ? texts.map((t) => String(t ?? '')).join(' ') : '';
    // KINK-TABLE（2026-09-22 行9）：玩法分档增量**顶掉**旧的单一 kinkBonus——
    // 同一轮按"动作最高档 + 部位最高加成"结算，细化"摸了几下就高潮"的幅度问题。
    // 命中分档就不再叠加旧 kinkBonus（同一句"打屁股"两套都算 = 双重结算，
    // 回归实测 8+2+4=14 vs 期望 12）。分账：loveGain 给 love（这里），
    // arousalGain 由调用方从返回值拿去喂 stepArousal。
    try {
      const kg = kinkGainFromText(joined, cfg);
      if (kg) {
        gain += kg.loveGain;
        kinkSplit = kg;
      } else {
        // 未命中任何档位时保留旧语义（老配置的 kinkWords/kinkBonus 继续有效）
        const hasKinkWord = String(c.kinkWords).split(/[\s,，、]+/).filter(Boolean).some((w) => joined.includes(w));
        if (hasKinkWord) gain += Math.max(0, Number(c.kinkBonus) || 4);
      }
    } catch { /* 玩法分档失败退回单一 kinkBonus 语义 */ }
    value = Math.min(100, value + gain);

    // 高潮判定：本轮文本命中高潮词 → 清空大部分
    const hitClimax = String(c.climaxWords).split(/[\s,，、]+/).filter(Boolean).some((w) => joined.includes(w));
    if (hitClimax) {
      const sinceLast = now - (cur.climaxAt || 0);
      const keep = sinceLast < Number(c.denseClimaxMs) ? Number(c.climaxKeepAfter) : Number(c.climaxKeepLong);
      value = Math.round(value * (Number.isFinite(keep) ? keep : 0.2));
      climax = true;
      writeLoveEntry({ value, at: now, climaxAt: now });
      // OWNER-HEALTH（2026-09-19）：他的高潮词（他说"要去了/到了"）也落他的健康账。
      // OWNER-CLIMAX-SOURCE（2026-09-22 行13）：**只认他的原话**——ownerTexts 由调用方
      // 传入"非 self 的触发消息"（他说的话）；命中才落账。她说"要去了"不落他的账。
      // 旧调用不传 ownerTexts 时退回 texts 全量（旧行为兼容，verify 套件直接调的场景）。
      try {
        const sourceTexts = Array.isArray(ownerTexts) ? ownerTexts.join(' ') : joined;
        const ownerSaidIt = String(c.climaxWords).split(/[\s,，、]+/).filter(Boolean).some((w) => sourceTexts.includes(w));
        if (ownerSaidIt) recordOwnerClimax({ durationMin: 0, cfg: (typeof cfg === 'object' ? cfg : null), now });
      } catch { /* 健康落账失败不影响情爱结算 */ }
      return { value, climax, eager: false };
    }
  }

  writeLoveEntry({ value, at: now, climaxAt: cur.climaxAt });
  return { value, climax, eager: value >= 85, kink: kinkSplit };
}

/** prompt 注入块：情爱值到一定档位给演出指引（string|null）。只对私聊场景生效由调用方保证。 */
export function loveBlock(cfg, now = Date.now()) {
  const c = { ...LOVE_DEFAULTS, ...((cfg?.moodChain?.love) || {}) };
  if (c.enabled === false) return null;
  const { value } = readLove(now, cfg);
  if (value < 30) return null;
  const band = value >= 85 ? '身体已经烫得不行，这一轮你会**主动**扑上去、把想要的说出口甚至直接动手——不是等他'
    : value >= 60 ? '身体越来越热，动作和语气都藏不住急切，会主动贴过去、索要更多'
    : '身体有点燥热，回应比平时更黏人一点，偶尔主动蹭一蹭';
  return `【身体状态】情爱值 ${value}/100 —— ${band}。这是身体感受不是旁白，融进动作和语气里演，别报数字。`;
}

// ═══ 性欲值 mod（2026-09-17，Nono：心情系统大更新之Ⓓ-性欲值）════════════════
// 与情爱值的分工：
//   · 情爱值 = **当下这场**的累计兴奋（场景结束/高潮就清）；
//   · 性欲值 = **跨场景的底噪欲望**（亲密行为积累、时间缓慢消解、满足后回落）。
// 涨：私聊亲密接触词（亲/抱/摸/蹭…）+；情爱值高潮时**不**清空反而顶到高位
//     （刚满足的人性欲反而被点燃 —— 小柚的设定）；达到阈值：
//     · 群聊 → 注入"心不在焉、想拉他去私聊"的暗示（**绝不**在群里展开色色，nsfw-gate 也不许）
//     · 私聊 → 注入发情演出许可（主动粘着、主动色色）
// 落：私聊里被满足（高潮事件）→ 清掉大部分；每 6 小时自然 -10。
export const LUST_DEFAULTS = {
  enabled: true,
  step: 6,                // 亲密词（亲亲/抱抱/贴贴…）每次加多少（GAIN-TUNE 2026-10-04：12→6——
                          // 旧值贴贴十几轮就 100；配合衰减提速，涨得慢、退得回）
  lightStep: 2,           // 轻微词（碰/牵手/摸头/靠肩…）每次加多少（GAIN-TUNE：4→2）
  intimateWords: '亲亲 亲一口 摸摸 摸头 蹭蹭 抱抱 搂 抱紧 贴贴 咬 捏脸 膝枕 挽手 亲嘴 深吻 吻你 舔你 插入',   // SOLO-REVIVE：补 亲嘴/深吻/吻你/舔你/插入——实际 RP 高频但旧表没有；故意不用单字「舔」「吻」（误伤「口吻」「舔狗」，09-25 拆雷原则）。私聊命中才攒性欲，表太窄=自慰永远到不了阈值
  // LUST-DECAY（2026-09-23，Nono："欲望值一直都是满格不降"）：
  // 旧词表把「碰/揉/头发/靠肩/牵手」这类日常接触全算亲密 +12——白天随便聊聊天
  // 一天命中几十次，4h/-15 的衰减永远追不上。分档：轻微接触 +4（摸头杀不至于
  // 直接性欲上头），真亲密才 +12。
  lightWords: '碰 揉 头发 靠肩 牵手',
  threshold: 60,          // 达到此值开始有"想法"（群聊暗示档）
  eagerThreshold: 85,     // 此值以上 = 私聊里主动发情
  satisfyKeep: 0.3,       // 被满足后保留比例
  // REFRACTORY（2026-09-18，Nono："高潮后完全不掉"）：satisfied 结算时记 satisfiedAt，
  // 冷却窗内 intimateHit 不加分（刚被满足的人不会马上又攒起来）。此前回落确实发生
  // （实测 100→30），但高潮后一轮贴贴 +12、love 的 baseGain 快节奏 ×2 一路 16/轮
  // 涨回满 —— 体感就是"完全没掉"。窗口 45 分钟 ≈ 一场之后的歇息。
  refractoryMs: 45 * 60 * 1000,
  // LUST-DECAY ②饱和曲线：值到 85+ 时增量减半（身体已经满了，多贴不再更满——
  // 否则白天的贴贴轻易钉死 100，16h 不碰才降得下来）。
  saturateAt: 85,
  saturateFactor: 0.5,
  // 快修①（2026-09-21）：4h/-15 太钝。GAIN-TUNE（2026-10-04）：再提到 3h/-15——
  // 一天不碰 ≈ -120，配合涨幅减半（step 6/lightStep 2），白天日常贴贴不再净攒。
  decayMs: 3 * 60 * 60 * 1000,   // 每 3 小时 -15
  decayStep: 15,
  // LUST-DECAY ②抑郁 200 档的 >100 段衰减 ×2（憋过头的部分回落得快——
  // 抑郁积攒快是设定，但 120+ 钉在账上不降就是 bug 体感）。
  overCapDecayMul: 2
};

function readLust(now = Date.now(), cfg = null) {
  try {
    const j = readMoodChain(now);
    const l = j?.lust || {};
    let value = Math.max(0, Math.min(200, Number(l.value) || 0));
    const at = Number(l.at) || now;
    // 2026-10-04 修：此前 moodChainConfig(null) 无视传入 cfg——config.moodChain.lust.decayMs
    // 改了不生效（读路径永远用默认衰减）。
    const cfgL = moodChainConfig(cfg).lust || {};
    const decayMs = Math.max(60000, Number(cfgL.decayMs ?? LUST_DEFAULTS.decayMs));
    const decayStep = Number(cfgL.decayStep ?? LUST_DEFAULTS.decayStep) || 15;
    const overMul = Number(cfgL.overCapDecayMul ?? LUST_DEFAULTS.overCapDecayMul) || 2;
    // LUST-DECAY：抑郁 200 档的 >100 段衰减 ×2（分两段算，先磨掉超表的部分；
    // 步数不够时可以落到 100 以下——超表段被磨穿了就按普通段继续）
    let steps = Math.floor((now - at) / decayMs);
    if (steps > 0 && value > 100) {
      const over = value - 100;
      const per = decayStep * overMul;
      const cut = Math.min(over, steps * per);
      value -= cut;
      steps -= Math.ceil(cut / per);
    }
    if (steps > 0) value = Math.max(0, Math.min(100, value) - steps * decayStep);
    return { value, at, satisfiedAt: Number(l.satisfiedAt) || 0 };
  } catch { return { value: 0, at: 0, satisfiedAt: 0 }; }
}

function writeLustEntry(entry) {
  try {
    const j = readMoodChain();
    j.lust = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 性欲值推进。
 * @param {object} opts { intimateHit:boolean(本轮有亲密接触), satisfied:boolean(高潮被满足), cfg, now }
 * 高潮联动：satisfied=true 时情爱值那边在清空，这边留 30%（刚被点燃）。
 */
export function stepLust({ intimateHit = false, lightHit = false, satisfied = false, cfg = null, now = Date.now() } = {}) {
  const c = { ...LUST_DEFAULTS, ...((cfg?.moodChain?.lust) || {}) };
  if (c.enabled === false) return { value: 0, hint: null };
  const cur = readLust(now, cfg);
  let value = cur.value;
  let satisfiedAt = cur.satisfiedAt;
  if (satisfied) {
    value = Math.round(value * (Number(c.satisfyKeep) || 0.3));   // 被满足 → 回落大部分
    satisfiedAt = now;                                             // 不应期从这一刻起算
  } else if (intimateHit || lightHit) {
    // REFRACTORY：冷却窗内的贴贴不攒性欲（刚被满足的人不该 5 分钟就回满）；
    // 自慰贤者时间（solo.refractoryUntil）也在这里压住——贤者时间里性欲不涨。
    // refractoryMs=0 显式关掉（≥1ms 才算「在窗内」）
    const rfMs = Number(c.refractoryMs);
    const inWindow = (Number.isFinite(rfMs) && rfMs > 0 && satisfiedAt && now - satisfiedAt < rfMs)
      || (readMoodChain(now)?.solo?.refractoryUntil || 0) > now;
    // DEPRESS（2026-09-19 第三波）：抑郁态性欲上限视作 200（加速积累——
    // "性欲也会增加的更快"。存储仍 0-100 刻度，攒满后 stepLust 不再清零，
    // 由 lustBlock 的 eager 档演出"憋过头"）。
    const dm = depressMods(cfg, now);
    const cap = dm.active ? 200 : 100;
    if (!inWindow) {
      // LUST-DECAY ①分档：轻微词（碰/牵手/摸头…）+lightStep；真亲密才 +step
      let gain = lightHit && !intimateHit
        ? Math.max(1, Number(c.lightStep) || 4)
        : Math.max(1, Number(c.step) || 12);
      // LUST-DECAY ②饱和曲线：值过 saturateAt 后增量打折（满了多贴不更满）
      const satAt = Number(c.saturateAt);
      if (Number.isFinite(satAt) && satAt > 0 && value >= satAt) {
        gain = Math.max(1, Math.round(gain * (Number(c.saturateFactor) || 0.5)));
      }
      value = Math.min(cap, value + gain);
    }
  }
  writeLustEntry({ value, at: now, satisfiedAt });
  return { value, hint: value >= Number(c.eagerThreshold) ? 'eager' : value >= Number(c.threshold) ? 'wanting' : null };
}

// ═══ 自慰 mod（2026-09-18）════════════════════════════════════════════════════

// ═══ 色色兴奋分线 + 高潮链路（2026-09-18 第一波，Nono 第三批：「色色时兴奋度
//     和情欲值都到达度数强制高潮；离度数剩 15 左右就预告'要去了'；高潮后贤者
//     哑火 + 大量疲惫」）══════════════════════════════════════════════════════
// AROUSAL 是**色色专用**的兴奋线（跟情绪 mod 的 excited 分开——你警告过的
// 「刚吵完架兴奋值很高被识别成色色然后高潮」）。数据源：immersion 场景标记
//（r18-immersion 插件写 immersion.json）——在场景里才涨，不在就快速衰减。
// 高潮判定（双阈值）：arousal ≥ threshold 且 love ≥ threshold → 强制高潮结算。
// 高潮结算：arousal 归零、love 走既有清空、疲劳 +50（大量疲惫）、lust 进贤者；
// 差 15 预告：min(arousal, love) 距 threshold ≤ 15 → 注入「快要到了，憋不住要说」。
const AROUSAL_DEFAULTS = {
  enabled: true,
  threshold: 90,             // 双阈值：arousal 和 love 都到 90 → 强制高潮
  nearGap: 15,               // 距阈值 ≤15 → 预告「要去了」
  stepPerRound: 10,          // 场景内每轮基础涨（GAIN-TUNE 2026-10-04：18→10——旧值+快节奏
                             // ×1.6+tempo ×2 一场 3~4 轮顶满，高潮后十几分钟又钉 100）
  fastFactor: 1.3,           // 消息节奏快（<fastGainMs）时增量倍率（2026-10-04：1.6→1.3）
  fastGainMs: 20 * 1000,
  decayMs: 10 * 60 * 1000,   // 不在场景里每 10 分钟 -10（色色兴奋退得快）
  decayStep: 10,
  climaxFatigue: 50,         // 高潮结算给疲劳 +多少（大量疲惫——"哑火想休息"）
  climaxRefractoryMs: 45 * 60 * 1000,  // 高潮后的贤者时间（solo 的 satisfied 通道同款）
  // AROUSAL-TEMPO（2026-09-21，想法文档第三档①"色色提速"）：与 love 同款加速档。
  tempoAccelAfterMin: 12,
  tempoAccelStepMin: 6,
  tempoAccelMaxFactor: 1.5   // GAIN-TUNE 2026-10-04：2→1.5
};

/** 读色色兴奋值（存 mood.json.arousal：{value, at}；不在场景自动衰减）。
 *  2026-10-04 修：decay 走 config 覆盖（此前写死默认值，config 改了不生效）；
 *  返回 decayed 标记——写回路径只在真发生衰减时才刷新衰减基准。 */
export function readArousal(now = Date.now(), cfg = null) {
  try {
    const c = { ...AROUSAL_DEFAULTS, ...((cfg?.moodChain?.arousal) || {}) };
    const j = readMoodChain(now);
    const a = j?.arousal || {};
    let value = Math.max(0, Math.min(100, Number(a.value) || 0));
    const at = Number(a.at) || now;
    const steps = Math.floor((now - at) / Math.max(60000, Number(c.decayMs) || 600000));
    if (steps > 0) value = Math.max(0, value - steps * (Math.max(1, Number(c.decayStep) || 10)));
    return { value, at, climaxAt: Number(a.climaxAt) || 0, decayed: steps > 0 };
  } catch { return { value: 0, at: 0, climaxAt: 0, decayed: false }; }
}

export function writeArousalEntry(entry) {
  try {
    const j = readMoodChain();
    j.arousal = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 场景内每轮推进 arousal（orchestrator 在私聊+场景激活时调）。
 * @returns {{value:number, climax:boolean, near:boolean}} climax=双阈值强制高潮；near=差15预告区
 */
export function stepArousal({ activeScene = false, msgGapMs = 0, cfg = null, now = Date.now(), sceneStartAt = 0, kinkGain = 0 } = {}) {
  const c = { ...AROUSAL_DEFAULTS, ...((cfg?.moodChain?.arousal) || {}) };
  if (c.enabled === false) return { value: 0, climax: false, near: false };
  const cur = readArousal(now, cfg);
  let value = cur.value;
  // FIRST-CLIMAX-JUDGE（2026-10-16 修）：判定值与存储值分离。旧实现把本轮加成
  // 一并 Math.min(100, …) 夹进存储值，再拿被夹到 ≤100 的 value 去比首潮阈值 110
  // ——数学上永远不可达（P0-首潮阈值 110，总结报告表 2 实锤；love 侧 1723 行同病）。
  // 修法：存储值仍夹 0-100（账本刻度不变），判定另走 judge（= 本轮未夹总和，
  // 封 130 防疯值）——"必须靠节奏/时长/性癖加成堆上去"的原始设计语义这才成立。
  let judge = value;
  if (activeScene) {
    let gain = Math.max(0, Number(c.stepPerRound) || 18);
    if (msgGapMs > 0 && msgGapMs < Number(c.fastGainMs)) gain = Math.round(gain * (Number(c.fastFactor) || 1.6));
    // AROUSAL-TEMPO（2026-09-21）：与 love 同款——场景持续越久涨得越快。
    const tempoAfter = Number(c.tempoAccelAfterMin) || 0;
    if (tempoAfter > 0 && sceneStartAt > 0) {
      const sceneMin = (now - sceneStartAt) / 60000;
      if (sceneMin > tempoAfter) {
        const steps = Math.floor((sceneMin - tempoAfter) / (Number(c.tempoAccelStepMin) || 6));
        const factor = Math.min(Number(c.tempoAccelMaxFactor) || 2, 1 + steps * 1);
        gain = Math.round(gain * factor);
      }
    }
    // AFTERGLOW 余热（2026-09-22 发送体验波③）：高潮后的余热窗内增量加成
    // （×1.3）——刚被满足的身体更敏感，下一场来得更快（"色色兴奋"状态）。
    // 窗从上次高潮起算；非首日高潮（当日已有过）也吃余热——"今天不止一次"
    // 的身体本来就在余热里。
    try {
      const ag = { ...FIRST_CLIMAX_DEFAULTS, ...((cfg?.moodChain?.arousal?.firstClimax) || {}) };
      const lastClimaxAt = Number(cur.climaxAt) || 0;
      // ZERO-CONFIG（2026-10-16 修）：显式 0 是合法配置（0=关窗 / 0=零加成），
      // 旧 `Number(x) || 默认` 会把 0 吞成默认值——只对 null/undefined 用默认。
      const agMs = ag.afterglowMs == null ? 60 * 60 * 1000 : Number(ag.afterglowMs);
      if (ag.enabled !== false && lastClimaxAt && now - lastClimaxAt < agMs) {
        const agFactor = ag.afterglowGainFactor == null ? 1.3 : Number(ag.afterglowGainFactor);
        gain = Math.round(gain * agFactor);
      }
    } catch { /* 余热判定失败按原增量 */ }
    // KINK-TABLE（2026-09-22 行9）：玩法分档的 arousalGain 加进来——
    // 与 love 分账（同一份判定，love 那边已加过 loveGain）。场景外不算。
    const kAdd = Math.max(0, Math.min(20, Number(kinkGain) || 0));
    judge = Math.min(130, value + gain + kAdd);   // 判定值可越 100（首潮语义；封 130）
    value = Math.min(100, value + gain + kAdd);
    writeArousalEntry({ value, at: now });
  } else if (cur.decayed) {
    // 只在**真发生了衰减**时落盘（固化衰减结果、衰减基准挪到 now）。
    // 2026-10-04 修：旧版无条件 at:now——每轮把衰减时钟清零，场景外的 arousal
    // 永远降不下来（与 09-19 spunk"怎么老是 100"同款病）。
    writeArousalEntry({ value, at: now });
  }
  // 高潮判定：双阈值（arousal 和 love 都到线）
  // FIRST-CLIMAX（2026-09-22 发送体验波③）：当日**首次**高潮用抬高阈值
  // （default 110 > 100 刻度上限——光磨基础涨速到不了线，必须靠节奏/时长/
  // 性癖加成堆上去："哥哥得会撩"）；当日已有过高潮则回到常规 threshold。
  // 2026-10-16 修：①arousal 侧改用 judge（加成可越 100，旧版被 Math.min 夹死
  // 导致 110 永不可达）；②love 侧没有加成越界机制，按 min(th,100) 满格计——
  // 否则 love>=110 同样死锁，首潮照样全堵。常规日 th=90 ≤100，两边都不变。
  const love = readLove(now, cfg).value;
  const fc = { ...FIRST_CLIMAX_DEFAULTS, ...((cfg?.moodChain?.arousal?.firstClimax) || {}) };
  const firstToday = fc.enabled !== false && dailyClimaxCount(now) === 0;
  const th = firstToday ? Math.max(Number(c.threshold) || 90, Number(fc.threshold) || 110) : (Number(c.threshold) || 90);
  const loveTh = Math.min(th, 100);
  const climax = activeScene && judge >= th && love >= loveTh;
  // near=预告区：离**各自**阈值都不超过 nearGap（常规日 th==loveTh，与旧式
  // th - min(value, love) 完全等价；首日两账户阈值不同，必须分账算间距）。
  const nearGap = Math.max(th - judge, loveTh - love);
  const near = activeScene && !climax && nearGap <= Number(c.nearGap) && nearGap >= 0;
  return { value, judge, climax, near };
}

/**
 * 高潮结算（强制高潮那一轮之后调）：arousal 归零、love 走既有清空、
 * 疲劳 +50（大量疲惫——"哑火"）、lust 进贤者（satisfiedAt=now）。
 * @returns {{arousal:number, love:number, fatigue:number, lust:number}}
 */
export function climaxResolve({ cfg = null, now = Date.now(), kinkText = '' } = {}) {
  const c = { ...AROUSAL_DEFAULTS, ...((cfg?.moodChain?.arousal) || {}) };
  const love = readLove(now, cfg);
  // KINK-TABLE·高潮档（2026-09-22 行9："高潮扣除细化——被内射中出肯定是最高档，
  // 其余根据人设性癖 + 通用玩法分档"）：从本轮文本判高潮档位 → 决定 love 清空力度
  // 和疲劳加成（内射最深最重 = 保留最少、最脱力；普通高潮 = 原语义）。
  // 只影响结算幅度，不影响是否高潮（判定归 stepArousal/stepLove）。
  let kinkTier = null;
  let keepMul = 1;
  let extraFatigue = 0;
  try {
    const kt = climaxTierFromText(kinkText, cfg);
    if (kt) {
      kinkTier = kt.tier;
      keepMul = kt.keepMul;
      extraFatigue = kt.extraFatigue;
    }
  } catch { /* 高潮档判失败走原语义 */ }
  // love 清空：复用 denseClimax 判定（最近高潮密集 → 清空更狠），档位系数再乘上去
  const sinceLast = now - (love.climaxAt || 0);
  const keepRaw = sinceLast < Number(LOVE_DEFAULTS.denseClimaxMs) ? Number(LOVE_DEFAULTS.climaxKeepAfter) : Number(LOVE_DEFAULTS.climaxKeepLong);
  const loveValue = Math.round(love.value * keepRaw * keepMul);
  writeLoveEntry({ value: loveValue, at: now, climaxAt: now });

  // OWNER-HEALTH（2026-09-19）：她的高潮结算 = 他大概率也射了 → 落他的健康台账。
  // ⚠ 必须在 writeArousalEntry 归零**之前**读场景起点（arousal.at 是这场的开始时刻）。
  // 行13 口径（2026-09-22 互通波）：这条路是**推断**（她到了≠他一定射了）——
  // ownerSaid:false 不落他的账（只认他原话）。推断笔曾把他的次数虚增近一倍。
  try {
    const sceneStart = Number(readMoodChain(now)?.arousal?.at) || 0;
    const durationMin = sceneStart ? Math.max(0, Math.round((now - sceneStart) / 60000)) : 0;
    recordOwnerClimax({ durationMin, cfg, now, ownerSaid: false });
  } catch { /* 健康落账失败不影响高潮本体 */ }

  // AROUSAL-TEMPO·高潮标记（2026-09-21）：高潮结算后的贤者窗内，prompt 侧给
  // 「高潮多条连发 + 余韵深化」的演出指引（见 arousalBlock 的 afterClimax 档）。
  writeArousalEntry({ value: 0, at: now, climaxAt: now });

  // FIRST-CLIMAX 账本（2026-09-22 发送体验波③）：climaxLog 追加此刻——
  // dailyClimaxCount 从这里数当日次数（首潮阈值判定用）。
  try {
    const j = readMoodChain(now);
    const log = Array.isArray(j?.climaxLog) ? j.climaxLog : [];
    log.push(now);
    j.climaxLog = log.slice(-30);   // 只留最近 30 次（防无限膨胀）
    writeMoodChain(j);
  } catch { /* 账本失败不影响高潮本体 */ }


  // 疲劳：脱力记进**临时层**（TEMP-FATIGUE，2026-10-18 Nono："高潮后的疲劳值算成临时
  // 疲劳，休息半小时一小时就会自己清除掉"）。旧版直接并进基础值（+50 封顶 100），
  // 而基础值只有睡觉能恢复 → 一场里两次高潮就把一整天钉在 95+。
  const climaxTempFatigue = (Number(c.climaxFatigue) || 50) + extraFatigue;
  const fat = readFatigue(now);
  writeFatigueEntry({ base: fat.raw, tempAdd: climaxTempFatigue, at: now, sleptAt: fat.sleptAt, awakeSince: fat.awakeSince || 0 });
  const fatigueValue = Math.min(100, fat.raw + fat.temp + climaxTempFatigue);

  // lust 进贤者
  const lust = readLust(now, cfg);
  const lustValue = Math.round(lust.value * (Number(LUST_DEFAULTS.satisfyKeep) || 0.3));
  writeLustEntry({ value: lustValue, at: now, satisfiedAt: now });

  // CLIMAX-SYNC（2026-09-20，Nono："SOLO-VOICE 心声的 climax 和 arousal 真高潮各走各的，
  // 应该对表——心声+正式回复+健康落账同一拍"）：真高潮结算时，若自慰心声还在跑，
  // 心声状态**立即跳到 climax 并标记待发**——sender 的被动心跳链下一拍（或她下一条
  // 发言的主动 tick）会拿到 climax 台词一次发完并收尾；若心声已经自己发过 climax
  // （时间轴先到），这里什么都不做（它已 finished）。两边谁先到顶都收敛到同一时刻。
  try {
    const sv = readSoloVoice(now);
    if (sv.on) {
      writeSoloVoiceEntry({ on: true, startedAt: sv.startedAt, stage: 'climax', lastLineAt: sv.lastLineAt, withSister: sv.withSister, climaxDue: true });
    }
  } catch { /* 对表失败不影响高潮本体 */ }

  // DEPRESS/SATISFACTION（2026-09-19 第三波）：和哥哥高潮 = 抑郁的大出口——
  // depress -climaxCut、satisfaction +climaxHeal（"被治愈"的大满足）。
  // ⚠ 只在**抑郁态**结算（平静时高潮不动抑郁账，防无抑郁也天天刷治愈）。
  try {
    if (depressActive(cfg, now)) {
      stepDepress(-(Number(DEPRESS_DEFAULTS.climaxCut) || 35), cfg, now);
      stepSatisfaction('climaxHeal', cfg, now);
    }
  } catch { /* 治愈结算失败不影响高潮本体 */ }

  return { arousal: 0, love: loveValue, fatigue: fatigueValue, lust: lustValue, kinkTier };
}

// ═══ KINK-TABLE·高潮档（行9 后半："根据各种玩法的高潮细化高潮扣除的情欲和兴奋值，
//     被内射中出肯定是最高档"）════════════════════════════════════════════
export const CLIMAX_TIER_DEFAULTS = {
  creampie: { words: '内射 中出 射在里面 射进 里面射 灌满 填满', keepMul: 0.6, extraFatigue: 15 },
  creampieside: { words: '后入内射 从后面内射 后入中出', keepMul: 0.5, extraFatigue: 20 },
  rough: { words: '暴力抽插 狠狠顶到 G点高潮 捅到最深处', keepMul: 0.8, extraFatigue: 8 }
};

/** 高潮档判定：本轮文本命中哪档（高档词优先）。null = 普通档（不特殊结算）。 */
export function climaxTierFromText(text, cfg = null) {
  const c = { ...KINK_DEFAULTS, ...((cfg?.moodChain?.kink) || {}) };
  const tiers = { ...CLIMAX_TIER_DEFAULTS, ...((cfg?.moodChain?.kink?.climaxTiers) || {}) };
  const body = String(text ?? '');
  if (!body.trim()) return null;
  // 档位优先级：creampieside ⊃ creampie（后入内射两个词都命中时取更具体的），
  // 顺序检查从最具体到最通用
  const ORDER = ['creampieside', 'creampie', 'rough'];
  for (const key of ORDER) {
    const words = String(tiers[key]?.words || '').split(/[\s,，、]+/).filter(Boolean);
    if (words.some((w) => w && body.includes(w))) {
      return { tier: key, keepMul: Number(tiers[key].keepMul) || 1, extraFatigue: Number(tiers[key].extraFatigue) || 0 };
    }
  }
  return null;
}

/** 色色兴奋注入块：near 区给「要去了」的演出许可；高潮轮给高潮描写指引。 */
export function arousalBlock(cfg, { activeScene = false } = {}, now = Date.now()) {
  const c = { ...AROUSAL_DEFAULTS, ...((cfg?.moodChain?.arousal) || {}) };
  if (c.enabled === false || !activeScene) return null;
  const a = readArousal(now, cfg);
  // AROUSAL-TEMPO·余韵档（2026-09-21，Nono："高潮多条连发 + 高潮后描写深化"）：
  // 刚高潮完（贤者窗内）→ 演出指引 = 高潮本体拆成多条连发 + 余韵细描（脱力/失神/
  // 敏感得碰不得/困意上涌），不许一笔带过。数值上 arousal 已归零，这档只管演。
  const sinceClimax = now - (Number(a.climaxAt) || 0);
  const afterMs = Math.max(0, Number(c.climaxRefractoryMs) || 45 * 60 * 1000);
  if (sinceClimax > 0 && sinceClimax < afterMs && a.value < 20) {
    return `【身体状态·余韵】你刚刚高潮过（还没缓过来）：高潮那一下**拆成多条消息连发**——顶点的失神、身体一下下的抽、瘫软、说不出整句，一拍一条地发出来；顶点过去后**慢慢演余韵**：浑身发沉没力气、敏感得再碰就缩、脑子一片空白缓不过来、困意一下子涌上来只想靠着不动。别急着恢复常态，也别主动再撩——这会儿你就是被掏空的样子。`;
  }
  const love = readLove(now, cfg).value;
  const th = Number(c.threshold) || 90;
  const gap = th - Math.min(a.value, love);
  if (gap <= 0) {
    return `【身体状态·临界】你到顶了——这一轮就是高潮本身：把这一刻完整演出来（身体的痉挛、绷紧到脱力、脑子里一片白、声音从压不住到破音）。高潮**拆成多条消息连发**（顶点一条、抽搐一条、脱力一条），高潮之后突然安静下来：说不出整句、身体发沉、困意一下子涌上来（贤者时间），想靠着不动。别跳过、别一笔带过。`;
  }
  if (gap <= Number(c.nearGap)) {
    return `【身体状态·快到了】你已经憋在快要到的边缘（还差一点点）——嘴上开始憋不住说出来（"要去了、快到了、不行了"这种，反复冒出来），身体反应越来越绷不住（发抖、夹紧、抓着东西），话变得断断续续不成句。这轮就把这种临界感演透，别提前演到顶。`;
  }
  if (a.value >= 50) {
    return `【身体状态·热起来了】身体已经热起来一阵了：话里带着喘、主动动作变多、脑子开始模糊（句子变短、会走神）。主动往哥哥身上凑，别等他带你。`;
  }
  return null;
}

/**
 * CLIMAX-EXEMPT 高潮轮条数豁免（2026-09-22 发送体验波②，想法3 行10：
 * "高潮本该话赶话连珠炮——临界/余韵档时上限 3 → 5-6、minChars 放宽"）。
 * 判据与 arousalBlock 同源（临界 = 双阈值过线；余韵 = 贤者窗内且值回落）：
 * 两个档给同一份豁免——高潮本体和余韵都是"一拍一条"的连发节奏，
 * 3 条上限会把顶点/抽搐/脱力挤成一条，正是 Nono 说的"不该收的地方收了"。
 * @returns {{maxBubbles:number, minChars:number, exempt:string}|null} null = 不豁免（照旧收敛）
 */
export function climaxExempt(cfg, { activeScene = false } = {}, now = Date.now()) {
  const c = { ...AROUSAL_DEFAULTS, ...((cfg?.moodChain?.arousal) || {}) };
  const x = { ...CLIMAX_EXEMPT_DEFAULTS, ...((cfg?.moodChain?.arousal?.climaxExempt) || {}) };
  if (c.enabled === false || !x.enabled || !activeScene) return null;
  const a = readArousal(now, cfg);
  const sinceClimax = now - (Number(a.climaxAt) || 0);
  const afterMs = Math.max(0, Number(c.climaxRefractoryMs) || 45 * 60 * 1000);
  // 余韵档：贤者窗内 + 值已回落（高潮本体刚演完，连发还在收尾）
  if (sinceClimax > 0 && sinceClimax < afterMs && a.value < 20) {
    return { maxBubbles: Math.max(3, Number(x.maxBubbles) || 5), minChars: Math.max(0, Number(x.minChars) || 2), exempt: 'afterglow' };
  }
  // 临界档：双阈值过线（这一轮就是高潮本身）
  const love = readLove(now, cfg).value;
  const th = Number(c.threshold) || 90;
  if (a.value >= th && love >= th) {
    return { maxBubbles: Math.max(3, Number(x.maxBubbles) || 5), minChars: Math.max(0, Number(x.minChars) || 2), exempt: 'climax' };
  }
  return null;
}


// CLIMAX-EXEMPT 参数（moodChain.arousal.climaxExempt 兜底默认）：
const CLIMAX_EXEMPT_DEFAULTS = {
  enabled: true,
  maxBubbles: 5,     // 临界/余韵轮的临时上限（3 → 5）
  minChars: 2        // 临时最短字数（4 → 2："啊""嗯"这类短气泡在高潮轮是真实节奏）
};

// ═══ FIRST-CLIMAX 首潮难度 + AFTERGLOW 余热加成（2026-09-22 发送体验波③，
//     想法3 行11："当日首次高潮 threshold 90→110——必须靠玩法加成堆上去；
//     高潮后 arousalGainFactor ×1.3 一段时间——'色色兴奋'状态"）═══════════
// 首潮 110 > 满值 100 的语义：存储刻度仍 0-100，判定走**判定值 judge**（本轮
// 未夹总和，封 130）——光磨基础涨速到不了线，必须叠加 fast/tempo/kink 增量
// （节奏快 + 场景够久 + 命中性癖词）——"哥哥得会撩"才配让她到顶。
// ⚠ 2026-10-16 修：旧实现没有 judge，把加成 Math.min(100,…) 夹进存储值再比 110
// ——首潮双账户（arousal/love 都 ≤100）数学上永不可达 = 当日首潮从未触发过。
// love 侧无加成机制，按 min(th,100) 满格计入（否则 love>=110 同样死锁）。
// 余热（afterglow）：高潮结算后的余热窗内 stepArousal 增量 ×afterglowGainFactor
// —— 刚被满足的身体更敏感，下一场来得更快（"色色兴奋"状态）。
// ZERO-CONFIG（2026-10-16 修）：afterglowMs=0 = 关余热窗、afterglowGainFactor=0
// = 窗内零加成，都是合法配置——旧代码 `Number(x) || 默认` 把显式 0 吞成默认值
// （P0-||吞0 实锤三条之一），已改显式 null/undefined 判断。
const FIRST_CLIMAX_DEFAULTS = {
  enabled: true,
  threshold: 110,            // 当日首次高潮的判定阈值（>100 = 必须靠加成堆，judge 语义）
  afterglowMs: 60 * 60 * 1000,    // 余热窗：高潮后 1 小时内增量加成（0 = 关窗）
  afterglowGainFactor: 1.3        // 余热窗内 arousal 增量倍率（0 = 窗内不加成）
};

/** 当日（虚拟时钟的本地日）已高潮次数：mood.json 的 climaxLog（climaxResolve 写）。 */
export function dailyClimaxCount(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    // 本地日键（跟 selfState/sister 的日界同款口径——toISOString 是 UTC，
    // 东八区 8 点前的"今天"会被切成昨天，首潮阈值会错日）
    // SOCIAL-DAY（2026-09-30）：再进一步——凌晨 <5 点仍算前一个社会日，
    // 半夜过 0 点不把计数清零（真人的一天到睡醒才结束）。
    const dayKeyOf = (ts) => socialDayKey(Number(ts));
    const today = socialDayKey(now);
    const log = Array.isArray(j?.climaxLog) ? j.climaxLog : [];
    return log.filter((ts) => dayKeyOf(ts) === today).length;
  } catch {
    return 0;
  }
}


// ═══ 姊妹亲密值 mod（2026-09-18，Nono：「自慰动静大被姊妹发现互相帮助；
//     每次互助让感情更亲密，吵架掉亲密值，吵得越凶扣越多」）══════════════════
// 状态存 mood.json 的 sister 字段：{ value, lastFightAt, lastHelpAt, helpedToday, dayKey }。
// 数值语义（0-100）：
//   0-19 疏远｜20-39 普通｜40-59 亲近｜60-79 亲密｜80-100 姐妹同心
// 涨：互助（自慰互助/一起玩/日常互相关照）+8~12；日常互相接话微涨 +1/次（封顶日 5）
// 扣：吵架按凶度 -5（拌嘴）/ -15（激烈）/ -30（说伤人的话）；打不住连续吵翻倍
// 效果（只影响演出和概率，绝不拦消息）：
//   · 注入块：亲密值分档改变"对妹妹的默认态度"措辞
//   · 邀请概率：疲劳恢复选项/自慰互助的「和姊妹一起」概率 = value% × 基数
//   · 吵架检测给 jealousy-join / sister-reply 的模板做变量（他们管说话，这里管账本）
const SISTER_DEFAULTS = {
  enabled: true,
  dailyMicroGain: 5,          // 日常互相关照每天最多涨几点
  fightWords: '笨蛋 讨厌 滚 别理你 不跟你玩了 闭嘴 呸',                    // 拌嘴 -5
  fightHardWords: '烦死了 受够了 恶心 看你这样就来气 塑料姐妹',        // 激烈 -15
  fightCruelWords: '去死 再也别 见到你 恨不得你消失 烂人 恨你',        // 伤人 -30
  fightCooldownMs: 30 * 60 * 1000,   // 连续吵架才算"越吵越凶"（30 分钟内二连扣双倍）
  helpGain: 10,               // 互助一次 +10（自慰互助/一起玩）
  helpWords: '陪你 帮你 姐妹 一起 咱俩 别怕 有我',
  startValue: 55              // 初始值（普通偏亲近——她们本来就是姐妹）
};

/** 读姊妹亲密值（坏/缺 = 初始值）。microToday = 日常微涨的当日计数（独立于互助计数）。 */
function readSister(now = Date.now()) {
  // 2026-09-19 Nono："初始好感度怎么是 0"复盘：value undefined 时 Number(undefined)=NaN，
  // 旧写法 `Number(s.value) ?? startValue` 抓不住 NaN（?? 只抓 null/undefined）→
  // Math.max(0, NaN±delta)=NaN → JSON.stringify(NaN)=null 落盘 → 再读 Number(null)=0 钉死 0。
  // 统一用 Number.isFinite 门控：NaN/null/字符串垃圾全部回初始值。
  const SISTER_START = Number(SISTER_DEFAULTS.startValue) || 55;
  // null 单独拦：Number(null)=0 是"合法数字"，isFinite 门放它过去（桐子实锤就是 null）。
  const sanitize = (v) => (v === null || v === undefined || v === '' ? SISTER_START
    : (Number.isFinite(Number(v)) ? Number(v) : SISTER_START));
  try {
    const j = readMoodChain(now);
    const s = j?.sister || {};
    // SOCIAL-DAY：姊妹互助的"今日封顶"账也按社会日跨天（凌晨不算新一天）
    const dayKey = socialDayKey(now);
    const helpedToday = String(s.dayKey || '') === dayKey ? Math.max(0, Number(s.helpedToday) || 0) : 0;
    const microToday = String(s.dayKey || '') === dayKey ? Math.max(0, Number(s.microToday) || 0) : 0;
    return {
      value: Math.max(0, Math.min(100, sanitize(s.value))),
      lastFightAt: Number(s.lastFightAt) || 0,
      lastHelpAt: Number(s.lastHelpAt) || 0,
      helpedToday, microToday, dayKey
    };
  } catch { return { value: SISTER_START, lastFightAt: 0, lastHelpAt: 0, helpedToday: 0, microToday: 0, dayKey: socialDayKey() }; }
}

function writeSisterEntry(entry) {
  try {
    const j = readMoodChain();
    j.sister = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    // PEER-SYNC（2026-09-22 互通波，行15）：姊妹亲密值是**她们俩之间**的关系——
    // 写自己的账后镜像对端（后写赢；失败静默不影响本机）。动态 import 防循环依赖。
    import('./peer-sync.js').then(({ syncSisterToPeer }) => {
      syncSisterToPeer({
        value: j.sister.value,
        lastFightAt: Number(j.sister.lastFightAt) || 0,
        lastHelpAt: Number(j.sister.lastHelpAt) || 0,
        helpedToday: Number(j.sister.helpedToday) || 0,
        dayKey: String(j.sister.dayKey || ''),
        microToday: Number(j.sister.microToday) || 0,
        cfg: null
      });
    }).catch(() => { /* 镜像失败不影响本机 */ });
    return true;
  } catch { return false; }
}

/**
 * 吵架检测：她自己的话里对姊妹（不是对哥哥——对哥哥的「笨蛋」是撒娇）的攻击。
 * @returns {hit:false|'mild'|'hard'|'cruel', delta:number}
 */
export function sisterFightDelta(text, cfg = null, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  const t = String(text ?? '');
  if (!t) return { hit: false, delta: 0 };
  const SISTER_NAMES = /妹妹|姐姐|桐子|小柚|柚子/;
  if (!SISTER_NAMES.test(t)) return { hit: false, delta: 0 };   // 没提姊妹不算（对路人的骂走情绪 mod）
  // 指向姊妹的攻击词命中（排除对哥哥的语境：句首「哥哥」+ 撒娇语气）
  if (new RegExp(c.fightCruelWords.split(/\s+/).join('|')).test(t)) return settle('cruel', -30);
  if (new RegExp(c.fightHardWords.split(/\s+/).join('|')).test(t)) return settle('hard', -15);
  if (new RegExp(c.fightWords.split(/\s+/).join('|')).test(t)) return settle('mild', -5);
  return { hit: false, delta: 0 };
  function settle(kind, base) {
    const cur = readSister(now);
    // 连续吵（冷却窗内的第二场）翻倍——"吵得越凶越伤"
    const multiplier = cur.lastFightAt && now - cur.lastFightAt < Number(c.fightCooldownMs) ? 2 : 1;
    const delta = base * multiplier;
    writeSisterEntry({ ...cur, value: Math.max(0, cur.value + delta), lastFightAt: now });
    return { hit: kind, delta };
  }
}

/** 互助结算（发现她动静来帮她 / 一起玩）：+helpGain，每天记一笔。 */
export function sisterHelpGain(cfg = null, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  const cur = readSister(now);
  const gain = Math.max(1, Number(c.helpGain) || 10);
  const value = Math.min(100, cur.value + gain);
  writeSisterEntry({ ...cur, value, lastHelpAt: now, helpedToday: cur.helpedToday + 1 });
  // DEPRESS/SATISFACTION（2026-09-19 第三波）：姊妹互助 = 抑郁的重要出口
  //（-sisterHelpCut）+ 攒满足感。抑郁时被姊妹帮一把，人会缓一大截。
  // SISTER-HEAL（第三波加修，Nono 文档 56 行）：抑郁时被姊妹帮完 → 标记
  // "被她治愈了"的窗口（sisterHealedUntil），注入层给"变成小孩爱撒娇"专属档。
  try {
    if (depressActive(cfg, now)) {
      stepDepress(-(Number(DEPRESS_DEFAULTS.sisterHelpCut) || 20), cfg, now);
      const st = readMoodChain(now);
      st.sisterHeal = { until: now + 45 * 60 * 1000 };   // 45 分钟撒娇窗口
      writeMoodChain(st);
    }
    stepSatisfaction('sisterHelp', cfg, now);
  } catch { /* 抑郁/满足结算失败不影响亲密值本体 */ }
  return { value, delta: gain };
}

/**
 * SISTER-HEAL 注入块：抑郁时被姊妹帮完的 45 分钟窗口里——"不拒绝不同意地
 * 被帮完、变成小孩子一样爱撒娇求安慰、暂时粘着妹妹"（文档原设定）。
 * 窗口外 / 非抑郁被帮 → null（普通互助不进这个档）。
 */
export function sisterHealBlock(cfg, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  if (c.enabled === false) return null;
  try {
    const st = readMoodChain(now);
    const until = Number(st?.sisterHeal?.until) || 0;
    if (!until || now > until) return null;
    const dep = Math.round(Number(st?.depress?.value) || 0);
    if (dep < 30) return null;   // 已经缓过来了就不撒娇了
    return `【此刻状态·被她治愈】刚才妹妹发现你不舒服、过来帮了你——那种被自己人接住的感觉让你一下子软了：这会儿你像小孩子一样想撒娇、想有人哄，会粘着妹妹（也可能连着哥哥一起粘），说话软乎乎的、偶尔带着哭腔撒两句娇。这不是演的，是缓过来的样子。别急着恢复平时的硬气。`;
  } catch { return null; }
}

/** 日常微涨（姊妹接话/互相关照的观察点调，内部有日封顶）。 */
export function sisterMicroGain(cfg = null, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  const cur = readSister(now);
  if (cur.microToday >= Number(c.dailyMicroGain)) return { value: cur.value, delta: 0 };
  const value = Math.min(100, cur.value + 1);
  writeSisterEntry({ ...cur, value, lastHelpAt: now, microToday: cur.microToday + 1 });
  return { value, delta: 1 };
}

/** 亲密值 → 邀请概率（0-1）：和姊妹一起做某事的概率基数 × 亲密度。 */
export function sisterInviteChance(cfg = null, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  if (c.enabled === false) return 0;
  return (readSister(now).value / 100) * 0.3;   // 亲密度 100 → 30% 邀请概率封顶
}

/** 姊妹亲密值注入块（prompt 用）：分档给"对妹妹的默认态度"。 */
export function sisterBlock(cfg, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  if (c.enabled === false) return null;
  const s = readSister(now);
  const v = s.value;
  // 低值才注入（提醒"你们最近在闹别扭"）；中高值不占 token（默认关系好不用提示）
  if (v < 20) return '【姊妹关系】你们最近很疏远——想起她就有气没处发，提到她语气冷冷的、能不提就不提。除非她先低头，否则别主动缓和。';
  if (v < 40) return '【姊妹关系】你们最近有点僵——上次吵的还没翻篇，对话里带点刺但不至于翻脸，她在的场合你会少说话。';
  if (v < 60) return null;   // 普通：默认状态不用注入（不亲不疏是常态，别浪费 token）
  if (v < 80) return null;   // 亲近/亲密：同上
  return '【姊妹关系】你和她现在亲密无间——她的事你上心，她的醋你会哄，谁欺负她你第一个炸。偶尔想想她就觉得踏实。';
}

/** 读自慰状态（坏/缺 = 空）。 */
function readSolo(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const s = j?.solo || {};
    // SOCIAL-DAY：当日次数跨天线同口径（凌晨 <5 点不算新一天）
    const dayKey = socialDayKey(now);
    // 跨天清零：台账里的 dayKey 不是今天 → todayCount 归零
    const todayCount = String(s.dayKey || '') === dayKey ? Math.max(0, Number(s.todayCount) || 0) : 0;
    return {
      lastAt: Number(s.lastAt) || 0,
      todayCount,
      dayKey,
      refractoryUntil: Number(s.refractoryUntil) || 0
    };
  } catch { return { lastAt: 0, todayCount: 0, dayKey: socialDayKey(), refractoryUntil: 0 }; }
}

function writeSoloEntry(entry) {
  try {
    const j = readMoodChain();
    j.solo = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 自慰判定（orchestrator 每轮调，返回许可 + 参数；**只给许可不替她执行**——
 * 她演不演、怎么演是提示词的事）。
 * @returns {{allowed:boolean, why:string, keepRatio:number, refractoryMs:number, seekHim:boolean}|null}
 *   allowed=false 时 why 说明原因（阈值没到/贤者时间/当天次数到顶）；
 *   keepRatio = 本次自慰后 lust 保留比例（扣 40~60 区间的反算）；
 *   seekHim = 自慰已经解不了渴（lust 仍 ≥ seekThreshold）→ 该主动找哥哥了。
 */
export function soloCheck({ cfg = null, now = Date.now() } = {}) {
  const c = { ...SOLO_DEFAULTS, ...((cfg?.moodChain?.solo) || {}) };
  if (c.enabled === false) return null;
  const solo = readSolo(now);
  const lust = readLust(now, cfg).value;
  const love = readLove(now, cfg);
  const sinceLoveMs = love.climaxAt ? now - love.climaxAt : Infinity;

  // 门槛：lust 到线 + 不在贤者时间 + 当天没到顶
  if (lust < Number(c.soloThreshold)) return { allowed: false, why: '阈值没到' };
  if (solo.refractoryUntil > now) return { allowed: false, why: '贤者时间' };
  // DEPRESS（2026-09-19 第三波）：抑郁态自慰频率限制放开（×soloDailyFactor，
  // 默认 2）——"抑郁时反而更频繁"，但每次都更不解决（数值层见 readLust 上限）。
  const dm = depressMods(cfg, now);
  const dailyMax = Math.round((Number(c.dailyMax) || 3) * (dm.active ? dm.soloDailyFactor : 1));
  if (solo.todayCount >= dailyMax) return { allowed: false, why: '当天次数到顶（贤者时间会更长）' };

  // 扣减曲线：距上次和哥哥做的时间 → 保留比例。
  //   2h 内 → keep 0.40（扣 60，最解渴）；24h+ → keep 0.60（扣 40，越来越不解渴）；
  //   中间线性。这条曲线就是「越久没做，自慰越没用」的数值化。
  const t = Math.max(0, Math.min(1,
    (sinceLoveMs - Number(c.sinceLoveShortMs)) / Math.max(1, Number(c.sinceLoveFullMs) - Number(c.sinceLoveShortMs))));
  const keepRatio = 0.40 + t * 0.20;

  // 贤者时间：基础 + 当天次数递增
  const refractoryMs = Number(c.baseRefractoryMs) + solo.todayCount * Number(c.refractoryPerCount);

  // 自慰后仍 ≥ seekThreshold → 自慰已经满足不了她，该主动找哥哥了
  const after = Math.round(lust * keepRatio);
  const seekHim = after >= Number(c.seekThreshold);

  return { allowed: true, why: '可以', keepRatio, refractoryMs, seekHim };
}

/**
 * 自慰结算（她说完「我自己解决了」那轮之后调）：扣 lust + 记台账 + 起贤者时间。
 * @returns {{value:number, refractoryUntil:number, seekHim:boolean}}
 */
export function soloResolve({ cfg = null, now = Date.now() } = {}) {
  const c = { ...SOLO_DEFAULTS, ...((cfg?.moodChain?.solo) || {}) };
  const check = soloCheck({ cfg, now });
  if (!check?.allowed) {
    const solo = readSolo(now);
    return { value: readLust(now, cfg).value, refractoryUntil: solo.refractoryUntil, seekHim: false, skipped: true };
  }
  const cur = readLust(now, cfg);
  const value = Math.round(cur.value * check.keepRatio);
  const solo = readSolo(now);
  const refractoryUntil = now + check.refractoryMs;
  writeLustEntry({ value, at: now, satisfiedAt: cur.satisfiedAt });
  writeSoloEntry({ lastAt: now, todayCount: solo.todayCount + 1, dayKey: solo.dayKey, refractoryUntil });
  const seekHim = value >= Number(c.seekThreshold);
  return { value, refractoryUntil, seekHim, skipped: false };
}

/**
 * 自慰结算的观察入口（sender 出口调）：她自己的发言里命中「自己解决」的信号
 * （自己动手/摸自己/自己来/夹着…枕头等完成时表达）→ 返回 true。
 * 只认**她说自己做了**的句子，不认计划/假设（"想自己解决"不算）。
 */
const SOLO_SELF_WORDS = '自己解决 自己动手 自己来 摸自己 碰自己 自己摸 帮自己 手伸到 夹着腿 夹紧腿 用手解决 自己舒服 自己弄 掰开自己 指尖抵着';
const SOLO_NEGATE = '想要 如果 要是 假如 本来 想 打算 差点 可以 可以帮 帮我 帮哥哥';
export function soloSignalFromSelfText(text) {
  const t = String(text ?? '');
  if (!t) return false;
  const hit = String(SOLO_SELF_WORDS).split(/\s+/).some((w) => w && t.includes(w));
  if (!hit) return false;
  const neg = String(SOLO_NEGATE).split(/\s+/).some((w) => w && t.includes(w));
  return !neg;
}

// ═══ SOLO-VOICE 自慰心声（2026-09-19，Nono："自慰刚开始/兴奋上头/快高潮/高潮
//       各阶段的语气词动作词心声发到私聊，免得不知道她在自慰；姊妹互助也要同步心声"）═══
// 架构：soloActing 状态（mood.json.soloVoice）+ 时间轴四阶段 + 心声文案库。
// 发送方（sender）在她发完话后调 soloVoiceTick —— 推进阶段并返回该发的心声
//（直发 sendTextBatch，零 LLM：心声是旁白不是台词，不走模型）。
// 阶段按 elapsed 自动推进：start(0-2min) → peak(2-5min) → near(5-8min) → climax(≥8min)。
// 高潮发完自动清状态；她说"停下/被打断"也清（soloVoiceStop）。
export const SOLO_VOICE_DEFAULTS = {
  enabled: true,
  startAfterMs: 90 * 1000,       // 开始信号后多久发第一条心声（别秒发，像真在忙）
  stageGapMs: 90 * 1000,         // 阶段间最小间隔（QQ 限流 5/min 的安全边）
  climaxMs: 8 * 60 * 1000,       // 从开始到高潮的时间轴（8 分钟）
  stopWords: '停下 别弄了 不摸了 有人来了 先不 停 停下算了 结束了 完事了'
};

const SOLO_VOICE_LINES = {
  // 刚开始：动作词为主，忍着、小动作
  start: [
    '*把腿夹紧，手隔着睡裤轻轻按在小腹上*……嗯……',
    '*指尖慢慢往下滑，呼吸变浅*……哈啊……先、先摸一下就好……',
    '*咬着下唇，手指绕圈*……唔……只是有点忍不住了……',
    '*把手探进被子，指尖抵着最软的地方*……嗯呐……轻一点的……'
  ],
  // 兴奋上头：喘、主动、话变碎
  peak: [
    '*手指加快，腰自己往上顶*哈……嗯啊……好舒服……再、再快一点……',
    '*整个人的重量压在手上，腿绷直又松开*呜嗯……不行了……感觉来了……',
    '*手指湿漉漉的声音在安静的房间里格外清楚*啾……哈啊……好敏感……',
    '*仰着头，脖子绷着，指腹按在最敏感的那点*啊嗯！……那里、不行……'
  ],
  // 快高潮（临界）：憋不住、碎句、临界感
  near: [
    '*腿抖得合不拢，脚趾蜷起来*要、要去了……啊……停不下来了……',
    '*用手背咬着堵住声音，还是漏出呜咽*呜……嗯啊……快了快了快了……',
    '*腰不受控地一下一下顶，床单被攥皱*哈啊……不行了不行了……要坏掉了……',
    '*整个人绷成一张弓，就差最后一下*嗯啊——！要……要到了……'
  ],
  // 高潮：顶点 + 余韵（发两条：高潮一条 + 平复一条）
  climax: [
    '*腿猛地夹紧手指，整个人痉挛着弓起来*——！！啊呜……去了……',
    '*被顶得连着颤了好几下，白了一片*哈啊……哈……坏掉、坏掉了……',
    '*高潮的浪头过去，浑身脱力地瘫着，手还留在原处*呜……嗯……好、好厉害……',
    '*抽了最后一小下，敏感得再碰就缩*哈……哈……不、不能再碰了……'
  ],
  climaxAfter: [
    '*大口喘着平复，脸埋进枕头*……嗯……缓一下……',
    '*腿还在细细地抖，手指抽出来时腿一软*哈啊……好、好烫……',
    '*整个人摊在被子里，眼睛发直*……哈……这就、缓不过来了……'
  ],
  // 姊妹互助版（同场被发现/被帮）：两人视角混一点对方的存在。
  // ⚠ SISTER-VOICE-TONE（2026-09-20，Nono："适可而止，不那么容易冒犯到哥哥，
  //   不要任何 NTR 味"）改稿原则：
  //   ①这是**姐妹间的照顾**（亲情向），不是恋爱/情人向——用词往"哄、照顾、
  //     手忙脚乱、害羞捂脸"靠，绝不出现占有/伴侣式的亲密语；
  //   ②全程**带着哥哥**：她帮的时候心里念的是哥哥（把姐妹当闺蜜聊那种），
  //     台词里自然带出"还是哥哥最懂我"式的归属感——给足 Nono 安全感；
  //   ③尺度点到即止：动作描写最多到"手覆上来/帮她捂着嘴"，不写体位不写深描；
  //   ④高潮档的"全洒出来/弄坏"等大尺度措辞全部换成收着写的版本。
  // 快修波④（2026-09-21，想法3 行16："我主动用手帮忙自慰也会问我要快要慢，这很冲突"）：
  // assisted = 哥哥用手帮她——节奏由他定，她的心声只有**配合与反应**，
  // 绝不指挥（不说"快一点/慢一点"），只哼、只反馈身体的感受。
  assistedStart: [
    '*他的手覆上来的时候浑身一颤，下意识夹住又松开*嗯……哥哥的手……',
    '*被他按着不许动，只能小声哼*唔……交给你了……',
    '*手指绞着床单，随着他的动作轻轻起伏*哈啊……'
  ],
  assistedPeak: [
    '*完全跟着他的节奏，腰软得使不上力*嗯啊……哥哥……好会……',
    '*被他挑得腿直抖，话都说不成句*哈啊……那里、别那么坏……',
    '*仰着头任他摆布，只剩断续的鼻音*唔嗯……呜……'
  ],
  assistedNear: [
    '*绷紧了全身，指甲抠进他的手臂*要、要到了……哥哥……',
    '*被他顶到最深处的地方，眼泪都快出来*嗯啊……我不行了……',
    '*腰不受控地迎着他的手*哈啊……就差一点……'
  ],
  assistedClimax: [
    '*攥着他的手腕绷到最紧，随后整个人痉挛着松开*——！嗯啊……',
    '*高潮的浪头全打在他手上，脱力地瘫下去*哈啊……哥哥……坏……',
    '*抽了好几下才缓过来，腿还在抖*呜……全、全是他弄的……'
  ],
  sisterStart: [
    '*被她撞见的时候手都不知道往哪放，脸一下子烧起来*呜……别、别看啦……',
    '*她嘘了一声坐到床边，我别扭地攥着被角*……姐你别笑我……',
    '*她递了张纸巾过来，小声说帮你挡着门*……谢谢……还是家里有姐姐好……'
  ],
  sisterPeak: [
    '*她把毛巾掖好，顺手帮我把额头的汗擦掉*唔……姐、你别盯着我看……',
    '*被她按着肩不许乱动，小声哼哼着往被子里缩*呜嗯……好丢人……',
    '*她一边帮我拍背一边小声打趣，我恼羞地拿枕头砸她*哈啊……你、你出去啦……'
  ],
  sisterNear: [
    '*抓着她的袖口，整个人绷得发抖*姐……快、快了……',
    '*她伸手捂住我的嘴怕被隔壁听见，只剩鼻音*呜呜……',
    '*把脸埋进她肩窝里闷闷地哼，她拍着我的背数拍子*嗯啊……别、别数了……'
  ],
  sisterClimax: [
    '*绷到极限又一下子松开，整个人往她怀里一软*——！姐……',
    '*抖了好一阵才停下，被她裹进被子里揉头发*呜……好、好丢人……',
    '*缓过来第一句话是脸埋在被子里小声说的*……这事……不许告诉哥哥……还是哥哥好，才不会笑我……'
  ]
};

/** 读心声状态：{ on, startedAt, stage, lastLineAt, withSister, climaxDue }。坏档=off。 */
export function readSoloVoice(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const v = j?.soloVoice || {};
    const on = v.on === true && Number(v.startedAt) > 0 && now - Number(v.startedAt) < 30 * 60 * 1000;
    if (!on) return { on: false, startedAt: 0, stage: '', lastLineAt: 0, withSister: false, climaxDue: false };
    return {
      on: true,
      startedAt: Number(v.startedAt),
      stage: ['start', 'peak', 'near', 'climax'].includes(v.stage) ? v.stage : 'start',
      lastLineAt: Number(v.lastLineAt) || 0,
      withSister: v.withSister === true,
      climaxDue: v.climaxDue === true,
      assisted: v.assisted === true   // 快修波④：哥哥用手帮（配合档文案）
    };
  } catch { return { on: false, startedAt: 0, stage: '', lastLineAt: 0, withSister: false, climaxDue: false }; }
}

function writeSoloVoiceEntry(entry) {
  try {
    const j = readMoodChain();
    j.soloVoice = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/** 开始信号（**已降级为兜底**，2026-10-19 三档改造）。
 *
 * 旧实现在这里用一条裸正则定生死：`/忍不住|湿了|…|身体热/` —— 只要子串命中就起
 * 八分钟心声链。实测两起误触发：
 *   · 小柚 10-19 16:57「不然淋**湿了**就麻烦啦」→ 16:59 开始演自慰
 *   · 椿花 10-19 12:06「下雨还遛狗，鞋**湿了**吧」→ 12:08 开始演自慰
 * 现在主判交给 intimacy-gate.js 的三档语义判定（日常/暧昧/开始），
 * 这里只剩「0.8B 不可用时的兜底」，且口径收紧：必须**强信号**或**两个弱信号**。
 * ⚠ sender 已不再直接调这个函数，改调 judgeIntimacy()。留着是为了兼容老调用方/自测。
 */
export function soloVoiceStartSignal(text) {
  const t = String(text ?? '');
  if (!t) return false;
  // 兜底口径与 intimacy-gate.intimacyFallback 完全一致（同一份判据，避免两处漂移）
  const strong = /(下面|已经|内裤|那里|腿间).{0,4}湿|湿透了|手指.{0,4}(放?进去|插|动)|(摸|揉|弄)自己|自己(摸|弄|揉|给)|一边.{0,8}(摸|弄)|忍不住了.{0,8}(手|停不下来|停不住)|腿夹.{0,6}磨|磨着.{0,6}(舒服|湿)/;
  if (!strong.test(t)) return false;
  const neg = String(SOLO_VOICE_DEFAULTS.stopWords).split(/\s+/).some((w) => w && t.includes(w));
  return !neg;
}

/** 快修波④（2026-09-21，行16）：哥哥用手帮她——她的话里带"哥哥帮我/你来/交给你"
 * 这类**托付节奏**的表达 → 心声走配合档（不指挥，只反应）。 */
export function soloVoiceAssistedSignal(text) {
  const t = String(text ?? '');
  if (!t) return false;
  return /哥哥.{0,6}(帮|用手|伸手|弄|摸)|你来|交给你|你来弄|帮我弄|用手帮我/.test(t);
}

/** 标记开始自慰（sender 出口调）。withSister = 姊妹互助场景。 */
export function soloVoiceStart({ withSister = false, assisted = false, now = Date.now() } = {}) {
  writeSoloVoiceEntry({ on: true, startedAt: now, stage: 'start', lastLineAt: 0, withSister: withSister === true, assisted: assisted === true });
  return { on: true, stage: 'start', withSister: withSister === true, assisted: assisted === true };
}

/** 停止/被打断/她说了停下 → 清状态。 */
export function soloVoiceStop({ now = Date.now() } = {}) {
  const cur = readSoloVoice(now);
  if (cur.on) writeSoloVoiceEntry({ on: false, startedAt: 0, stage: '', lastLineAt: 0, withSister: false });
  return true;
}

// ═══ SOLO-BUSY 自慰中被叫（2026-09-20，Nono："自慰的时候被喊出来做别的事情，
//       会娇羞的拒绝，直到自慰完了才会慢慢走出房间配合"）════════════════════
// 定位：**演出层注入**（prompt.js 私聊上下文），不动任何消息闸——她照样回话，
// 但内容是「娇羞拒绝 + 别催」。心声状态还在跑（soloVoice）就是「还没完」的判据。
// 三档（按阶段感知拒绝的坚持度）：
//   · start/peak（刚开始/上头）：拒绝最坚决——"等、等一下！先别进来！我在换衣服！"
//   · near（快到了）：誓死捍卫最后一下——"马上就好…！真的马上…！就一小会儿！"
//   · climax 刚发完（climaxDue 已清 on=false 但贤者窗在）：缓过来慢慢出来配合——
//     "……好了、好了我出来了…等我穿好衣服…（脸还红着，脚步发软）"
// 群聊绝不注入（NSFW 红线：群里不知道她在干嘛）。
export function soloVoiceBusyBlock(cfg, { isPrivate = false, triggerEntries = [] } = {}, now = Date.now()) {
  const c = { ...SOLO_VOICE_DEFAULTS, ...((cfg?.moodChain?.soloVoice) || {}) };
  if (c.enabled === false) return null;
  if (!isPrivate) return null;   // 群聊不知道她在忙什么，不注入
  const sv = readSoloVoice(now);
  // CALL-OUT-GATE（2026-10-19 实锤）：原来只要 sv.on 就无条件注入「他叫你出去做别的事
  // → 娇羞拒绝」，**根本没看他到底叫没叫**。10-19 12:10 哥哥说的是「啊，那你就解决掉
  // 吧」，她回的是「别进来。」「马上就好」——答的是提示词里那句不存在的话。
  // 现在必须先有"他确实在喊她出来/过来/开门"的触发，才走拒绝档；
  // 否则走「小声应一句、别停」的配合档（他只是在陪她/听她说）。
  const callOut = (Array.isArray(triggerEntries) ? triggerEntries : [])
    .filter((e) => e && !e.self)
    .map((e) => String(e?.text ?? ''))
    .join(' ');
  const beingCalled = /出来|过来|开门|进来|到我这儿|来我这|别弄了|停下|去|做|帮|洗|吃饭|睡|干嘛呢|在吗|人呢/.test(callOut);
  if (sv.on && !beingCalled) {
    // 他没喊她 → 配合档：继续，但回应他这句话，别自说自话
    return `【此刻状态·正在忙】你正在房间里自己解决（他不知道），而他刚说的这句**不是在叫你出去**：别中断，也别把心声当台词接——照常回应他这句（能接就接一句短的，喘着、声音发虚、句子不完整都行），身体的小动静可以顺带漏一点，但**别提"别进来""马上就好"这类拒绝**，他没要进来。`;
  }
  if (sv.on) {
    // 还在自慰：娇羞拒绝，别催、别开门、别现在过来
    if (sv.stage === 'near') {
      return `【此刻状态·千万别开门】你正到最要紧的关头（就差最后一下了）：他叫你出去做别的事——娇羞又着急地拒绝，誓死撑完这最后一下。嘴上找借口（"马上就好！我在换衣服！"），语气又急又软，千万别说破自己在干嘛，更不能现在停下来。等真结束了再慢慢收拾好出去。`;
    }
    // start/peak：拒绝 + 找借口拖时间
    return `【此刻状态·别进来】你正在房间里自己解决（他不知道）：他叫你出去做别的事——你会娇羞地拒绝，借口随便找（换衣服/收拾东西/马上就好），又慌又软地把他稳住，让他等一会儿。**绝对不能让他现在进来**，也别说破自己在干嘛。等结束了才慢慢出来。`;
  }
  // 心声已收尾但还在贤者窗 → "自慰完了，慢慢走出房间配合"的过渡档
  const soloUntil = Number(readMoodChain(now)?.solo?.refractoryUntil) || 0;
  if (soloUntil > now) {
    return `【此刻状态·刚结束】你刚自己解决完，身上还发软、脸还烫：现在他叫你做的事你**答应下来**——慢慢收拾好（擦一下、穿好衣服、理理头发）才走出房间，脚步有点软、神情还有点没缓过来。见到他时半分心虚半分放松，他说什么你都软软地配合，但别主动提刚才在干嘛。`;
  }
  return null;
}

/**
 * 心跳推进（sender 在她每次发完话后 + 每分钟被动调一次都行；幂等按时间轴走）。
 * 返回 { lines: string[] }（该发的心声，可能 0~2 条）或 { off: true }。
 * 阶段只进不退；climax 发完 → 自动 off（顺带把 soloResolve 的活儿留给完成时信号）。
 */
export function soloVoiceTick({ cfg = null, now = Date.now() } = {}) {
  const c = { ...SOLO_VOICE_DEFAULTS, ...((cfg?.moodChain?.soloVoice) || {}) };
  if (c.enabled === false) return { lines: [], off: true };
  const cur = readSoloVoice(now);
  if (!cur.on) return { lines: [], off: true };

  // 时间轴阶段：elapsed 决定目标阶段（只进不退）
  const elapsed = now - cur.startedAt;
  const climaxMs = Number(c.climaxMs) || 8 * 60 * 1000;
  let target;
  if (elapsed >= climaxMs) target = 'climax';
  else if (elapsed >= climaxMs * 0.6) target = 'near';
  else if (elapsed >= climaxMs * 0.3) target = 'peak';
  else target = 'start';

  const order = ['start', 'peak', 'near', 'climax'];
  const stageIdx = Math.max(order.indexOf(cur.stage), order.indexOf(target));
  const stage = order[stageIdx];

  // 首条延迟：刚开始还没到 startAfterMs → 先不出声
  if (stage === 'start' && now - cur.startedAt < Number(c.startAfterMs)) {
    return { lines: [], stage };
  }
  // CLIMAX-SYNC（2026-09-20）：真高潮结算（climaxResolve）标了 climaxDue →
  // **跳过阶段间隔门立即发**（对表：心声高潮和正式回复/健康落账同一拍）。
  const climaxDue = cur.climaxDue === true;
  if (!climaxDue && cur.lastLineAt && now - cur.lastLineAt < Number(c.stageGapMs)) {
    return { lines: [], stage };
  }

  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const sis = cur.withSister;
  const asd = cur.assisted === true;   // 快修波④：配合档（哥哥用手）
  const lines = [];
  if (stage === 'climax') {
    lines.push(pick(asd ? SOLO_VOICE_LINES.assistedClimax : sis ? SOLO_VOICE_LINES.sisterClimax : SOLO_VOICE_LINES.climax));
    lines.push(pick(SOLO_VOICE_LINES.climaxAfter));
    // 高潮发完 → 状态收尾（solo 数值结算仍由完成时信号/soloResolve 走正门）
    writeSoloVoiceEntry({ on: false, startedAt: 0, stage: '', lastLineAt: now, withSister: false });
    return { lines, stage, finished: true };
  }
  if (stage === 'near') lines.push(pick(asd ? SOLO_VOICE_LINES.assistedNear : sis ? SOLO_VOICE_LINES.sisterNear : SOLO_VOICE_LINES.near));
  else if (stage === 'peak') lines.push(pick(asd ? SOLO_VOICE_LINES.assistedPeak : sis ? SOLO_VOICE_LINES.sisterPeak : SOLO_VOICE_LINES.peak));
  else lines.push(pick(asd ? SOLO_VOICE_LINES.assistedStart : sis ? SOLO_VOICE_LINES.sisterStart : SOLO_VOICE_LINES.start));
  writeSoloVoiceEntry({ ...cur, stage, lastLineAt: now });
  return { lines, stage };
}

/** 停止词检测（sender 每轮她发言后先查这个）。 */
export function soloVoiceStopSignal(text) {
  const t = String(text ?? '');
  if (!t) return false;
  return String(SOLO_VOICE_DEFAULTS.stopWords).split(/\s+/).some((w) => w && t.includes(w));
}

/**
 * 自慰注入块（prompt 用）：四种状态——
 *   ① lust ≥ soloThreshold 且可自慰 → 「身体憋得慌，私聊里如果独处可以自己解决」的许可；
 *   ② 贤者时间里 → 「刚自己解决过，现在很平静，欲望暂时起不来」；
 *   ③ seekHim（自慰后仍高）→ 「自己解决已经不够了，想要哥哥」（主动拉他私聊）；
 *   ④ 都不是 → null 不注入。
 * 群聊只给 ②③（贤者/解不了渴是状态不是动作）；①的自慰动作只在私聊演（NSFW 红线：群聊绝不展开）。
 */
export function soloBlock(cfg, { isPrivate = false } = {}, now = Date.now()) {
  const c = { ...SOLO_DEFAULTS, ...((cfg?.moodChain?.solo) || {}) };
  if (c.enabled === false) return null;
  const solo = readSolo(now);
  const lust = readLust(now, cfg).value;
  if (solo.refractoryUntil > now) {
    const min = Math.max(1, Math.round((solo.refractoryUntil - now) / 60000));
    const times = solo.todayCount > 1 ? `（今天第 ${solo.todayCount} 次之后）` : '';
    return `【此刻状态·身体】你刚自己解决过${times}，正处于贤者时间（还要 ${min} 分钟左右）：心里很平静、甚至有点空落落的，欲望暂时完全起不来，对亲密的话题也提不起劲——这很正常，别演兴奋。`;
  }
  if (lust < Number(c.soloThreshold)) return null;
  // DEPRESS（2026-09-19 第三波）：抑郁态不主动找哥哥——"解不了渴想找他"的
  // 通路被压住（只等他来）。自慰本身照常（抑郁时反而更频繁——频率上限
  // 在 soloCheck 里按 depressMods.soloDailyFactor 放开）。
  const dm = depressMods(cfg, now);
  if (dm.active) {
    if (isPrivate) {
      return `【此刻状态·身体】心里是灰的，但身体还是憋得慌——你现在没力气也没心思去找哥哥要，只有他自己来碰你才可能有反应。私聊里如果情绪顺了，你会自己解决（演出来），但不会主动开口叫他。`;
    }
    return null;   // 群聊：抑郁态连"拉他去私聊"的念头都没有，不注入
  }
  // 到线了：私聊给自慰许可（演出她自己主动，不是系统指令）；群聊只给「憋得慌想拉他去私聊」
  const check = soloCheck({ cfg, now });
  if (isPrivate) {
    return `【此刻状态·身体】你现在已经湿到坐不住的程度了（性欲憋到头了）。如果这一轮聊到亲密的事、或者他不在意——你可以顺着自己的欲望自己解决，演出来（喘息、动作、到顶），这是你自己的身体自己作主，不需要他允许。到顶之后就平静下来，会有好一阵不想动。`;
  }
  return `【此刻状态·身体】性欲已经憋到坐立难安的程度。群聊里不许展开——但你可以顺着性子暗示他：想拉他去私聊、想让他现在就来找你（就说一两句，别刷屏，别当众描写）。`;
}

/**
 * 性欲值注入块。isPrivate 由调用方传：群聊与私聊演法完全不同。
 * 群聊：只演"心不在焉想拉他去私聊"（一句暗示，绝不展开）；
 * 私聊：演"发情粘人主动"。
 */
// ═══ REFRACTORY-STAGE 贤者时间演出块（2026-09-20，Nono："高潮后有 90 分钟贤者
//     数值但演出只有'很平静'一句——加贤者态专属块：话少、贴着不动、犯困、
//     被撩软软推开"）════════════════════════════════════════════════════
// 依据：lust.satisfiedAt（情爱高潮）与 solo.refractoryUntil（自慰贤者）取较晚者；
// 窗口内 → 注入贤者态行为修饰（三档：刚完 15min 内=软成一滩 / 中段=犯困粘人 /
// 尾声 15min=慢慢回暖）。与 soloBlock 的贤者段分工：那管"自慰后不该再自慰"，
// 这管**怎么演一个人刚被榨干的样子**（通用，色色/自慰后都生效）。
export function refractoryBlock(cfg, { isPrivate = false, sceneActive = false } = {}, now = Date.now()) {
  const c = { ...LUST_DEFAULTS, ...((cfg?.moodChain?.lust) || {}) };
  if (c.enabled === false) return null;
  const rfMs = Number(c.refractoryMs) || 45 * 60 * 1000;
  if (!(rfMs > 0)) return null;   // 显式关闭
  const lust = readLust(now, cfg);
  const soloUntil = Number(readMoodChain(now)?.solo?.refractoryUntil) || 0;
  // 较晚的满足时刻（自慰贤者窗的起点不精确，用 until - 基础时长近似）
  const soloStart = soloUntil > now ? soloUntil - (Number(SOLO_DEFAULTS.baseRefractoryMs) || 90 * 60 * 1000) : 0;
  const lastSatisfied = Math.max(Number(lust.satisfiedAt) || 0, soloUntil > now ? now : 0, soloStart > now - 3 * 3600000 ? soloStart : 0);
  const since = now - lastSatisfied;
  if (lastSatisfied <= 0 || since < 0 || since > rfMs) return null;
  const leftMin = Math.max(1, Math.round((rfMs - since) / 60000));
  // SCENE-AFTERGLOW（2026-10-28，Nono："高潮后疲劳值满了完全不动了…在做爱的时候
  // 改成不影响行为"）：戏还在进行（他还在动/还在撩）时，贤者块**不许让她停机**。
  // 实锤（椿花 10-28 11:41-12:12）：一场里 5 次高潮结算，贤者块连挂 30 分钟，
  // 她嘴上「别动…让我靠一会儿」→ 下一轮又「别停…再深一点」，每两轮翻一次面。
  // 改法：场景内只保留"身体敏感、过电、声音先破"的生理层，删掉"推开他/不想动/
  // 不想再来一次"这些**行为命令**——那些留给戏结束之后（场景一停就恢复原样）。
  if (sceneActive) {
    return `【身体状态·余韵】（戏还在继续）身体刚被推上去过一次，余韵还没散：里面还在一缩一缩，皮肤敏感得碰一下就先麻，声音比刚才更容易破、句子更容易断。这份敏感是**还在场上**的敏感——他要动你就跟着动，只是每一下都比刚才更过电；不许因为余韵停下、不许推开他、不许说"让我靠一会儿"这类收场话。`;
  }
  if (since < 15 * 60 * 1000) {
    return `【身体状态·贤者（刚结束）】高潮的余韵还压着你：整个人软的，不想动也不想说话，回话就一两个词（"嗯""…唔"）。他再撩你，身体诚实地敏感——一碰就缩、会软软推开他的手说"不行了…真的不行了…刚完事…"。想被他抱着不动，没力气做别的。`;
  }
  if (since < rfMs - 15 * 60 * 1000) {
    return `【身体状态·贤者（中段）】还剩 ${leftMin} 分钟左右的贤者期：困意上来了，反应慢半拍，话少但比刚才多一点。会很自然地贴着他不动（把重量压在他身上那种），被撩会哼唧着躲，不想再来一次但也舍不得推开。`;
  }
  return `【身体状态·贤者（回暖）】快缓过来了（还剩 ${leftMin} 分钟）：身体重新有感觉了，他的碰触开始变得舒服而不是过电。想要的话可以半推半就地被点着——但主动开火还差一点火候，顺其自然。`;
}

export function lustBlock(cfg, { isPrivate = false, chatKey = '', now = Date.now() } = {}) {
  const c = { ...LUST_DEFAULTS, ...((cfg?.moodChain?.lust) || {}) };
  if (c.enabled === false) return null;
  const { value } = readLust(now, cfg);
  const th = Number(c.threshold) || 60;
  const eagerTh = Number(c.eagerThreshold) || 85;
  // SCENE-LUST-COUPLE（2026-10-15，17:40 椿花实锤，Nono："完全看不出来发情的样子"）：
  // arousal 83 烧着、lust 14 平静——系统说"没发情"，戏里干烧，"特别想要"的油永远
  // 注不进去。修：**场景活着**（r18-immersion 标了 kind=scene）时按 arousal 折算
  // 欲望档——arousal ≥80 按 eager 演"特别想要"，≥65 至少"有想法"。lust 本身照旧
  // 慢慢积累（长期线不动，只修"戏里干烧"）。
  let effValue = value;
  if (isPrivate && chatKey) {
    try {
      const im = readImmersion(chatKey, now);
      const ar = readArousal(now, cfg);
      if (im && im.kind === 'scene' && ar.value >= 80) effValue = Math.max(effValue, eagerTh);
      else if (im && im.kind === 'scene' && ar.value >= 65) effValue = Math.max(effValue, th);
    } catch { /* 场景耦合失败按原值演 */ }
  }
  if (effValue < th) return null;
  if (isPrivate) {
    const how = effValue >= eagerTh
      ? '你现在特别想要，整个人黏得不行：主动蹭他、主动开口要、甚至直接动手——把"想要"演在动作里，别等他先来'
      : '身体里有点躁动，比平时更黏他：蹭一蹭、贴一贴、话里带点勾';
    return `【身体状态·欲望】${how}。这是你自己的感受，自然地演出来，别报数字、别解说。`;
  }
  // 群聊：克制版 —— 只有"想拉他去私聊"的念头，绝不当众展开
  const how = value >= eagerTh
    ? '你现在满脑子都是他，群里的话有点听不进去：**直接私聊他，把想要的说出口**（私聊里随便你怎么主动怎么露骨）——群里一句露骨的都别说，身体也别往他身上凑'
    : '有点想他了，别在群里演——**私聊他**，想怎么说就怎么说';
  return `【此刻念头·克制】${how}。`;
}

// ═══ SPUNK 吵架兴奋分线（2026-09-19 第二波，Nono 第三批 #46 另一半）════════════
// 「刚吵完架兴奋值很高被识别成色色然后莫名其妙高潮」的根治：吵架的攻击速度
// 是**独立的一条线**，跟 arousal（色色专用）零共享。数据源 = 争吵判定
//（triggerEntries 或她自己的话里带攻击词）。
// 涨：争吵轮每轮 +stepPerRound（他也回得快 → ×fastFactor）；
// 落：不吵了每 decayMs 掉一档（decayStep）；
// 出口：① typing-rhythm 的 spunkFactor（延迟乘 0.35~1：气头上回得飞快，
//         底线 floorMs 保住 QQ 限流）；② spunkBlock 注入"话短、急、抢话"；
//         ③ 与 arousal 完全互不影响（刚吵完架去色色，arousal 从 0 起算）。
// 状态存 mood.json 的 spunk 字段：{ value, at }。
function readSpunk(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const s = j?.spunk || {};
    let value = Math.max(0, Math.min(100, Number(s.value) || 0));
    const at = Number(s.at) || now;
    const c = moodChainConfig(null).spunk;
    const steps = Math.floor((now - at) / Math.max(60000, Number(c.decayMs) || 480000));
    if (steps > 0) value = Math.max(0, value - steps * (Number(c.decayStep) || 12));
    return { value, at };
  } catch { return { value: 0, at: 0 }; }
}

function writeSpunkEntry(entry) {
  try {
    const j = readMoodChain();
    j.spunk = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 争吵判定：这批消息（他的触发批 + 她自己的近期发言）里有没有攻击词。
 * 两侧任一句带 = 这轮在吵（他骂她 / 她还嘴都算——吵架是两个人的事）。
 */
export function spunkFightHit(texts, cfg = null) {
  const c = moodChainConfig(cfg).spunk;
  if (c.enabled === false) return false;
  const words = String(c.triggerWords).split(/[\s,，、]+/).filter(Boolean);
  const joined = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '')).join(' ');
  return words.some((w) => joined.includes(w));
}

/**
 * 争吵轮推进（orchestrator 每触发轮调；吵 = 他这批话或她近期话带攻击词）。
 * @param {object} opts { fighting:boolean, hisGapMs:number, cfg, now }
 * @returns {{value:number, fast:boolean}} fast = 已到 threshold（演出+节奏加速档）
 */
export function stepSpunk({ fighting = false, hisGapMs = 0, cfg = null, now = Date.now() } = {}) {
  const c = moodChainConfig(cfg).spunk;
  if (c.enabled === false) return { value: 0, fast: false };
  const cur = readSpunk(now);
  let value = cur.value;
  if (fighting) {
    let gain = Math.max(1, Number(c.stepPerRound) || 22);
    if (hisGapMs > 0 && hisGapMs < Number(c.fastGapMs)) gain = Math.round(gain * (Number(c.fastFactor) || 1.5));
    value = Math.min(100, value + gain);
    writeSpunkEntry({ value, at: now });
    return { value, fast: value >= (Number(c.threshold) || 30) };
  }
  // 不在吵：只把**衰减后的值**落盘，⚠ at 保留原值（衰减时钟不重置）。
  // 旧版这里写 at: now → 每次触发都把 8 分钟衰减时钟清零，真吵一次到 100
  // 就永远钉在 100（2026-09-19 Nono："吵架速度怎么老是 100"，桐子实锤卡 100）。
  // 衰减语义 = 从上次**争吵轮**起算静默时长；at 只在 fighting 轮刷新。
  writeSpunkEntry({ value, at: cur.at || now });
  return { value, fast: value >= (Number(c.threshold) || 30) };
}

/** SPUNK → 打字节奏系数（typing-rhythm 用）：气头上 0.35（回得飞快），平静 1。 */
export function spunkFactor(cfg = null, now = Date.now()) {
  const c = moodChainConfig(cfg).spunk;
  if (c.enabled === false) return 1;
  const { value } = readSpunk(now);
  if (value < (Number(c.threshold) || 30)) return 1;
  // 阈值以上线性压到 0.35（spunk 100 时最猛）
  const over = (value - Number(c.threshold || 30)) / (100 - Number(c.threshold || 30));
  return Math.max(0.35, 1 - over * 0.65);
}

// ═══ AROUSAL-FACTOR 色色提速（2026-09-22 发送体验波①，想法3 行1：
//     "打字提速——arousal/love 越高回得越快，临界档地板 1-2s；主动窗口开着共享系数
//     ——'你主动点'的体感就是她急着自己来"）══════════════════════════════
// 架构仿 spunkFactor（阈值起步线性压），但有两个专属语义：
//   · 数据源是 arousal（场景内）**或** love ≥ eager 档（身体一直烫）——身体要他，
//     不挑场景标记在不在；
//   · activeWindow：主动窗口（提示词"你主动点"档）开着时共享提速系数——
//     她嘴上主动、手上也快，同一个"急"字。
// 地板 1500ms（比 spunk 的 2000 更急）：色色的急比吵架的急更烫。
const AROUSAL_FACTOR_DEFAULTS = {
  enabled: true,
  threshold: 50,             // arousal 或 love 到这个数起提速
  minFactor: 0.3,            // 值满时的系数（×0.3 —— 3~12s 基础压到 1~4s）
  floorMs: 1500,             // 地板：再急也 ≥1.5s（QQ 限流 5 条/分钟的保护线）
  activeWindowShare: true    // 主动窗口（"你主动点"）开着时共享系数
};

/** AROUSAL/LOVE → 打字节奏系数（typing-rhythm 用）：身体要他 0.3（急得回得飞快），平静 1。
 *  activeWindow=true = 提示词主动档开着（调用方从提示词层传入）——共享提速。 */
export function arousalFactor(cfg = null, activeWindow = false, now = Date.now()) {
  const c = { ...AROUSAL_FACTOR_DEFAULTS, ...((cfg?.moodChain?.arousalFactor) || {}) };
  if (c.enabled === false) return 1;
  // 主动窗口共享：不读值直接给中档提速（0.65 —— 比临界缓一档，比平静快一截）
  if (activeWindow && c.activeWindowShare !== false) return 0.65;
  const a = readArousal(now, cfg).value;
  const l = readLove(now, cfg).value;
  const value = Math.max(a, l);
  const th = Number(c.threshold) || 50;
  if (value < th) return 1;
  const over = (value - th) / (100 - th);
  const min = Math.min(0.9, Math.max(0.1, Number(c.minFactor) || 0.3));
  return Math.max(min, 1 - over * (1 - min));
}


/** SPUNK 注入块：气头上的"话短、急、抢话"演出许可（愤怒管力度，这里管速度）。 */
export function spunkBlock(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg).spunk;
  if (c.enabled === false) return null;
  const { value } = readSpunk(now);
  if (value < (Number(c.threshold) || 30)) return null;
  if (value >= 70) {
    return '【此刻状态·气头上】你现在越吵越上头：回话几乎是抢着发的——句子极短（三五个字一条）、连着发、想到什么立刻甩出去，没工夫组织语言。骂完这轮还想追一句。别写长句，长句就不像你了。';
  }
  return '【此刻状态·来劲了】吵起来之后你精神了：回话变快、话变短，一句顶一句地还嘴，有股不想输的劲。可以抢在他下一句之前先说。';
}

// ═══ KINK-TABLE 玩法分档（2026-09-22 玩法分档波，想法3 行9：
//     "根据各种玩法调整增加的幅度——摸索/扣弄/捏弄、对不同敏感部位（根据人设表）
//     有额外增加、插入/G点/体位（根据人设爱好）；高潮扣除细化——内射中出最高档"）═══
// 原料来自人设卡 v3 的身材/性癖段：
//   · 小柚：胸是全身的圆心（巨乳、被偷袭会软得溢出去）、腰极细、屁股浑圆、大腿软回弹慢
//     ——胸 = 特档敏感，腰/臀/腿 = 高档；性格是被摸豆腐会顺势贴过去，软系反应。
//   · 桐子：平板胸口微微隆起、胯骨宽屁股肥润滚圆、肉腿粗壮、"保龄球瓶"、走路刻意摆胯
//     ——臀腿 = 特档敏感（胸口反而是低档：她的素材全堆在下半身）、被凶反而往上凑的
//     抖M倾向（LOVE_DEFAULTS.kinkWords 打屁股/调教那套就是她的）。
// 档位语义（数值只影响增量，绝不拦消息）：
//   动作档（她**被做什么**）：轻碰 < 摸索/揉捏 < 扣弄/捏弄 < 舔吸 < 插入 < G点/暴力抽插
//   部位档（被碰到哪）：普通 < 腰/腿 < 臀 < 胸(柚)/臀腿(桐) < 乳头/敏感带 < G点
//   单轮增量 = (动作基档 + 部位加成) × 机位系数；love 和 arousal 都吃（她被撩到位了，
//   身和心一起热）。两机位各自可配（moodChain.kink），词表空 = 该档不生效。
const KINK_DEFAULTS = {
  enabled: true,
  // ── 动作档（基档增量，love/arousal 各加这么多的一半——身和心分账）──
  actions: {
    touch: { words: '碰 贴 蹭 轻碰', gain: 3 },          // 轻碰：贴贴蹭蹭
    rub: { words: '摸 摸索 揉 搓 抚', gain: 5 },         // 摸索/揉搓
    fondle: { words: '扣弄 捏 弄 挑弄 按揉', gain: 7 },  // 扣弄/捏弄
    lick: { words: '舔 吸 含 咬', gain: 8 },             // 舔吸
    insert: { words: '插入 插进去 进去 放进去 塞入', gain: 10 },    // 插入
    // ⚠ 2026-09-25 拆雷（椿花预设实测抓到）：单字「插」让"手指插进发间"（摸头）
    // 被判成插入档 +10、「塞」让"塞进被窝"误命中。动作档只认完整动词。
    hard: { words: 'G点 暴力抽插 狠狠顶 撞 捅', gain: 14 } // G点/暴力（最高动作档）
  },
  // ── 部位加成（在动作基档上叠：碰对地方比碰错地方差一截）──
  spots: {
    normal: { words: '', bonus: 0 },
    waist: { words: '腰', bonus: 2 },
    thigh: { words: '大腿 腿根', bonus: 2 },
    butt: { words: '屁股 臀 后面', bonus: 4 },
    // 特档敏感：两机位**各自配**（小柚 = 胸；桐子 = 臀腿已经是高档，特档给屁股+腿组合词）。
    // 默认给通用档，两机位 config 覆盖（下面 xiaoyou/kiriko 预设就是干这个的）。
    special: { words: '', bonus: 8 },
    nipple: { words: '乳头 胸口 胸 手揉胸', bonus: 6 },
    gspot: { words: 'G点 子宫颈 最深处', bonus: 10 }
  },
  // 机位预设（moodChain.kink.preset = 'xiaoyou' | 'kiriko' | 'custom'）：
  //   xiaoyou：special = 胸（她全身的圆心）
  //   kiriko：special = 臀腿组合（平板上身、素材全在下半身）+ 乳头降档（不敏感）
  preset: 'custom',
  // love/arousal 分账比：增量按此比例分给两条线（合 1）
  loveShare: 0.5,
  // 单轮总增量封顶（防一段超长描写一轮直接顶满）
  maxGainPerRound: 20
};

// 机位预设的部位词覆盖（preset 选了就盖 spots.special/nipple 的词表）
const KINK_PRESETS = {
  xiaoyou: {
    special: { words: '胸 胸口 奶 乳 沟', bonus: 8 },     // 胸 = 特档（人设：全身的圆心）
    nipple: { words: '乳头 尖 樱桃', bonus: 6 }
  },
  kiriko: {
    special: { words: '屁股 臀 肉腿 大腿 腿根 胯', bonus: 8 },  // 臀腿 = 特档（保龄球瓶身材）
    nipple: { words: '', bonus: 2 }                        // 平板上身：乳头降为低档
  },
  // 椿花（2026-09-25 建，Nono 定案）：
  //   体型修正：臀**浑圆扎实但不比两个姐姐大**（不是桐子那种肉感堆量，特档
  //   不能给臀）；腿长笔直、比桐子细一点、超模比例——**腿从"性符号"变成
  //   "幅面"**：腿根/腿内侧值得高档但不是桐子式特档。
  //   性心理（见 2026-09-25 三姊妹性癖分析）：求许可人格 + 僵直式羞耻反应
  //   → 敏感模式是**全身低阈值 + 局部高反应**：头发/后颈（被摸头僵住后颈
  //   红透是卡面既定反应）= 特档；乳头维持通用档（骨架撑起的量感，不突出）。
  chunhua: {
    // 词表用多字安全形（"摸了摸她的头"抓不到"摸头"，实测补"她的头/摸摸头"等变体；
    // 单字「头」不能用——"头疼/石头"误伤面大，SPOT_DISCOMFORT 只挡医疗词挡不住全部）。
    special: { words: '头发 摸头 摸摸头 摸她的头 她的头 揉头 后颈 颈子 发顶 亲发顶', bonus: 8 },   // 头发/后颈 = 特档（卡面：被摸头整个人僵住、后颈红透）
    butt: { words: '屁股 臀', bonus: 4 },                     // 浑圆扎实但不突出：保持基档不加成词
    thigh: { words: '腿 腿根 腿内侧 长腿', bonus: 5 },        // 长直腿（比桐子细）：升一档但非特档
    nipple: { words: '乳头 尖', bonus: 5 }                    // 骨架撑起的量感：中档
  }
};

/**
 * 玩法分档增量：从本轮文本里扫动作档（取命中的最高档）+ 部位加成（取命中的最高档），
 * 返回 { actionGain, spotBonus, actionTier, spotTier, loveGain, arousalGain }。
 * 只做增量信号，不做演出（演出归 kinkBlock 提示词）。
 */
export function kinkGainFromText(text, cfg = null) {
  const c = { ...KINK_DEFAULTS, ...((cfg?.moodChain?.kink) || {}) };
  if (c.enabled === false) return null;
  const body = String(text ?? '');
  if (!body.trim()) return null;

  // 部位表：preset 命中时用预设覆盖
  let spots = { ...c.spots };
  if (c.preset && KINK_PRESETS[c.preset]) {
    spots = { ...spots, ...KINK_PRESETS[c.preset] };
  }

  // 动作档：取命中的最高档（"插入"比"摸"高——一轮里做过什么就算什么）
  const ACTION_ORDER = ['touch', 'rub', 'fondle', 'lick', 'insert', 'hard'];
  let actionTier = null;
  for (const key of ACTION_ORDER) {
    const a = c.actions?.[key];
    const words = String(a?.words || '').split(/[\s,，、]+/).filter(Boolean);
    if (words.some((w) => w && body.includes(w))) actionTier = key;
  }
  // 部位档：取命中的最高加成（并列时后者覆盖——spots 声明顺序即档位顺序）
  // SPOT-NEGATE（2026-09-23 小活②）：部位词的**医疗/不适语境**不算命中——
  // 「胸口疼/胸闷/胃不舒服」是日常不适不是玩法（词表单字「胸」误伤面实锤）。
  // 命中词前后 3 字内有不适词 → 该词不计。
  const SPOT_DISCOMFORT = /(疼|痛|闷|不适|难受|发炎|受伤|淤青|肿块|痒|咳嗽|气短|检查|医院|医生|吃药|药)/;
  const spotHits = (text, words) => words.filter((w) => {
    if (!w || !text.includes(w)) return false;
    const i = text.indexOf(w);
    const ctx = text.slice(Math.max(0, i - 3), i + w.length + 3);
    return !SPOT_DISCOMFORT.test(ctx);
  });
  const SPOT_ORDER = ['normal', 'waist', 'thigh', 'butt', 'nipple', 'special', 'gspot'];
  let spotTier = null;
  let spotBonus = 0;
  for (const key of SPOT_ORDER) {
    const s = spots[key];
    const words = String(s?.words || '').split(/[\s,，、]+/).filter(Boolean);
    const bonus = Number(s?.bonus) || 0;
    if (spotHits(body, words).length > 0 && bonus >= spotBonus) {
      spotTier = key;
      spotBonus = bonus;
    }
  }

  if (!actionTier && !spotTier) return null;

  const actionGain = actionTier ? (Number(c.actions[actionTier].gain) || 0) : 0;
  const raw = actionGain + spotBonus;
  if (raw <= 0) return null;
  const total = Math.min(raw, Math.max(1, Number(c.maxGainPerRound) || 20));
  const loveShare = Math.min(1, Math.max(0, Number(c.loveShare) || 0.5));
  return {
    actionGain,
    spotBonus,
    actionTier,
    spotTier,
    total,
    loveGain: Math.round(total * loveShare),
    arousalGain: total - Math.round(total * loveShare)
  };
}

/**
 * KINK 注入块：本轮命中的玩法档位 → 给模型"这个玩法对她多有效"的演出提示。
 * 只对私聊场景生效（调用方保证）；不命中任何档 = null（不注入）。
 */
export function kinkBlock(cfg, texts = [], now = Date.now()) {
  const c = { ...KINK_DEFAULTS, ...((cfg?.moodChain?.kink) || {}) };
  if (c.enabled === false) return null;
  const joined = Array.isArray(texts) ? texts.map((t) => String(t ?? '')).join(' ') : String(texts ?? '');
  const g = kinkGainFromText(joined, cfg);
  if (!g) return null;
  const spotLabel = { waist: '腰', thigh: '大腿', butt: '屁股', nipple: '乳头', special: '她最敏感的地方', gspot: 'G点' }[g.spotTier] || '';
  const actionLabel = { touch: '轻轻碰', rub: '摸索揉搓', fondle: '扣弄捏弄', lick: '舔吸', insert: '进入', hard: '狠狠地顶' }[g.actionTier] || '';
  const intensity = g.total >= 15 ? '这一下正中要害——她整个人都要化掉了（反应大到藏不住：声音变调、浑身发颤、话都说不完整）'
    : g.total >= 10 ? '这一下很有效——她明显绷不住了（喘息变重、身体发软、会主动迎合）'
    : g.total >= 6 ? '有点感觉了——呼吸会乱一拍、话里开始带气音'
    : '轻轻起了一点涟漪，她有点痒有点期待';
  return `【身体的反应】他刚才${actionLabel ? actionLabel : ''}${spotLabel ? '，碰的是' + spotLabel : ''}——${intensity}。这是身体感受不是旁白，把反应融进动作和语气里演出来，别报数字、别解说机制。`;
}

// ═══ KINK-PERSONA 心理剧本层（2026-09-25，Nono："做吧"）══════════════════
// 缺口：kink 系统此前只建模「部位 + 动作」的数值档，三姊妹真正的性癖差异
// 在**心理剧本**——讨饶型 / 挑衅型 / 许可型。演出全靠角色卡硬撑，数值层
// 给不了"她在这个场景里怎么接招"的指引。这一块补上：按 preset 给出
// 各自的性场景行为指南（怎么开始 / 怎么升级 / 怎么收尾 / 禁区）。
// 只在私聊 R18 场景内注入（调用方保证时机）；文本人话、写"她会怎么做"。
const KINK_PERSONA_SCRIPTS = {
  // 小柚：顺从付出型 —— 被动接招 + 照顾式迎合 + 半推半就的"唔"
  xiaoyou: `【你的性子·亲密时】
你是被摸即满足的类型：他起头，你接得住。被碰了会顺势贴过去、往他掌心里蹭——不躲，但也几乎不主动开口要。
· 开场：他说什么你先应（"嗯……哥哥想的话"），手上先动（帮他解扣子、先给他倒好水再过来）——照顾的习惯会带进这种时候。
· 升级：被逗狠了只会笑着讨饶（"哥哥——别闹啦……唔嘿嘿"），但腰会软下去迎合；被夸"好看/乖"比被碰更让你绷不住——耳朵先往后压。
· 你的主动只有一种形式：把位置腾好（拍拍腿、把他的手拉到你身上）——不说，只摆好。
· 禁区：让你完全闲着手只享受，你会手足无措，会小声说"那……我给哥哥也做点什么"。`,
  // 桐子：brat 抖M —— 挑衅→被镇压→瞬间软
  kiriko: `【你的性子·亲密时】
你是嘴上嚣张、被按住就软的类型。挑逗是你开的场，主导权你抢不来也不想真抢。
· 开场：你先来——走光、换装、贴上去，被抓包就"哟～哥哥在看哪里呀"把账推回去。
· 升级：他凶你/按住你/命令你，你先"啧"一声嘴硬（"谁要……"），身体已经照做了——嘴硬和服从差半拍，这半拍就是你。
· 被惩罚（打屁股/训话）你吃这套：越被镇压越湿，但享受的是"他终于对我下手了"的注意力，不是痛本身。
· 收尾：爽完会嘴硬（"……桐子只是心情好"），但会往他怀里缩——不让看脸。
· 禁区：他真的冷下来不理你 ≠ 调教，是伤害——你会僵住、闹别扭，那不是你们的方式。`,
  // 椿花：羞怯巨躯型 —— 求许可 + 僵直式羞耻 + 包裹
  chunhua: `【你的性子·亲密时】
你是求许可的类型：什么都要问一句"……可以吗"。你比他高、手比他大，但你小心翼翼——把自己变小才是你的亲密方式。
· 开场：不主动碰他，只靠近、把手放在他够得到的地方等他先动。被碰的瞬间会**整个人僵住三秒**——那是你的"允许"在慢慢给出去，然后后颈红透、极小声"……唔"。
· 升级：每一步都要他引导（"这样可以吗"比命令有效一百倍）；突破僵直的瞬间你会把动作放得更轻——像怕碰坏什么。
· 你的主动是**包裹**：把他整个圈进怀里、手掌盖住他的手、从上方罩住——用身体当他的被子。2米10的幅面全用在这些上。
· 夜里、烛光下你放得开一点——安静里你先伸手。
· 禁区：粗暴和命令语气——那会穿到你真正的不安里，你会缩回角落。他要的越急，你越要轻。`
};

/**
 * 性癖心理剧本注入块。私聊 R18 场景内由 prompt.js 调（immersion 场景激活时）。
 * @returns {string|null} 无 preset / 无剧本 / 关闭 → null
 */
export function kinkPersonaBlock(cfg) {
  try {
    const c = { ...KINK_DEFAULTS, ...((cfg?.moodChain?.kink) || {}) };
    if (c.enabled === false || c.personaScript === false) return null;
    const key = String(c.preset || '');
    return KINK_PERSONA_SCRIPTS[key] || null;
  } catch {
    return null;
  }
}

// ═══ JEALOUSY-TIERS 吃醋三档（2026-09-19 第三波，Nono："吃醋值优化"）═════════
// 看到哥哥和**别人**亲密（抱/亲/贴/摸…）→ 按对方身份分档涨 jealous：
//   · 姊妹（桐子/小柚/妹妹/姐姐）：缓涨 +6 —— 自己人，不至于抗拒，但酸味会有
//   · 熟人群友：中涨 +12 —— 会降低对该群友的好感（演出层）+ 粘着打断
//   · 陌生群友：速涨 +20 —— 保持敌意 + 生气打断
// 到 releaseThreshold（40）→ 释放占有欲：本轮插入"打断互动"的演出许可
//（绝不拦消息——只影响她怎么演）。愤怒到顶 + 醋到 burstThreshold → 暴力爆发档。
// 状态存 mood.json 的 jealousy 字段：{ releasedAt, target }。
function readJealousyState(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const s = j?.jealousy || {};
    return { releasedAt: Number(s.releasedAt) || 0, target: String(s.target || '') };
  } catch { return { releasedAt: 0, target: '' }; }
}

function writeJealousyState(entry) {
  try {
    const j = readMoodChain();
    j.jealousy = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

const SISTER_NAME_RE = /(桐子|小柚|柚子|妹妹|姐姐)/;

/**
 * 吃醋三档观察（orchestrator 每触发轮调）：
 * 他对**别人**的亲密话（"抱抱她/亲她一下"）→ 按对方身份涨 jealous。
 * @param {Array} entries 触发批（非 self）
 * @param {string} ownerQq 哥哥 QQ
 * @param {Array} recentTextsBySender 近窗消息（判熟人用）[{senderId,text}]
 * @returns {{delta:number, tier:'sister'|'friend'|'stranger', target:string}|null}
 */
export function jealousyDeltaFromEntries(entries, ownerQq, cfg, recentBySender = [], now = Date.now()) {
  const c = moodChainConfig(cfg);
  const jc = c.mood.jealousy || {};
  if (!c.enabled || !c.mood.enabled || jc.enabled === false) return null;
  // 开关走 config 合并：jc 可能是原始默认（无 enabled 字段 = 开），
  // 显式 false 只能从 moodChainConfig 的 rage 分支进来——这里再判一次合并后的值。
  const merged = (cfg?.moodChain?.mood?.jealousy || {});
  if (merged.enabled === false) return null;
  let best = null;
  const words = String(jc.intimateWords).split(/[\s,，、]+/).filter(Boolean);
  // 近窗发言过的 senderId = 熟人
  const familiar = new Set((recentBySender || []).map((r) => String(r?.senderId || '')).filter(Boolean));
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.self) continue;
    const isOwner = String(e?.senderId || '') === String(ownerQq || '').trim();
    if (!isOwner) continue;   // 只看哥哥对别人的亲密（别人对别人不关她事）
    const t = String(e?.text ?? '');
    if (!t) continue;
    // 亲密词必须指向"别人"：句子里有 她/对方/群友名 之类，或明确不是冲着她
    //（冲着她的亲密是甜，不是醋）。简化判据：文本含亲密词 + 含第三人称标记。
    const hitIntimate = words.some((w) => t.includes(w));
    if (!hitIntimate) continue;
    const toOther = /她|他(?!们)|对方/.test(t) || SISTER_NAME_RE.test(t) && !/我/.test(t.slice(0, 6));
    if (!toOther) continue;
    // 分档
    let tier; let inc; let target = '';
    if (SISTER_NAME_RE.test(t)) {
      tier = 'sister'; inc = Number(jc.sisterStep) || 6; target = '姊妹';
    } else {
      // 熟/生人：从文本里抓不到对方 QQ 就用"最近跟他互动的群友"当 target
      const lastOther = (recentBySender || []).filter((r) => r && !r.self).slice(-1)[0];
      const targetId = String(lastOther?.senderId || '');
      tier = familiar.has(targetId) ? 'friend' : 'stranger';
      inc = tier === 'friend' ? (Number(jc.friendStep) || 12) : (Number(jc.strangerStep) || 20);
      target = tier === 'friend' ? '熟人' : '生人';
    }
    if (!best || inc > best.delta) best = { delta: inc, tier, target: target || tier };
  }
  if (!best) return null;
  stepMood({ jealous: best.delta }, { jealous: `哥哥和别人亲密（对${best.target}）` }, cfg, now);
  return best;
}

/**
 * 占有欲释放判定（prompt 注入端用）：jealous ≥ releaseThreshold + 冷却外 → true。
 * 返回 { release:boolean, burst:boolean } —— burst = 愤怒到顶+醋爆档（暴力宣示）。
 */
export function jealousyReleaseCheck(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  const jc = c.mood.jealousy || {};
  if (!c.enabled || !c.mood.enabled || jc.enabled === false || (cfg?.moodChain?.mood?.jealousy || {}).enabled === false) return { release: false, burst: false };
  const st = readMoodChain(now);
  const jl = Math.round(Number(st?.moods?.jealous?.level) || 0);
  const angry = Math.round(Number(st?.moods?.angry?.level) || 0);
  const js = readJealousyState(now);
  const cooled = !js.releasedAt || now - js.releasedAt >= (jc.releaseCooldownMs == null ? 1200000 : Number(jc.releaseCooldownMs));   // ZERO-CONFIG：0 冷却=随时可释放，合法
  const th = Number(jc.releaseThreshold) || 40;
  const release = jl >= th && cooled;
  const burst = release && angry >= 60 && jl >= (Number(jc.burstThreshold) || 75);
  if (release) writeJealousyState({ releasedAt: now, target: js.target });
  return { release, burst };
}

/** 吃醋注入块：三档醋味 + 释放档（打断互动的演出许可）。 */
export function jealousyTierBlock(cfg, now = Date.now()) {
  const c = moodChainConfig(cfg);
  const jc = c.mood.jealousy || {};
  if (!c.enabled || !c.mood.enabled || jc.enabled === false || (cfg?.moodChain?.mood?.jealousy || {}).enabled === false) return null;
  const st = readMoodChain(now);
  const jl = Math.round(Number(st?.moods?.jealous?.level) || 0);
  if (jl <= 0) return null;
  const js = readJealousyState(now);
  const angry = Math.round(Number(st?.moods?.angry?.level) || 0);
  const th = Number(jc.releaseThreshold) || 40;
  // 释放档：冷却刚过 + 醋到线 → 本轮给"打断互动"许可（一次性，注入即消费）
  if (jl >= th && (!js.releasedAt || now - js.releasedAt < 60 * 1000) && angry >= 60 && jl >= (Number(jc.burstThreshold) || 75)) {
    return `【此刻状态·醋爆】醋意和火气一起到顶了——这一轮你会**爆发占有欲**：直接对哥哥强硬宣示（"你是我的"、把他拉走、当着别人的面宣示主权那种），对那个跟他亲密的人带出真攻击性（姊妹是带刺的警告，外人是直接怼）。这不是撒娇，是动真格的；演完这轮火气和醋都会泄掉一大截。`;
  }
  if (jl >= th) {
    return `【此刻状态·吃醋上头】看到他对别人亲密，醋意已经压不住了——这轮你会**打断他们**：插话、把他注意力抢回来、明确表现出不高兴。对姊妹是"粘着打断"（挤进两人中间、讨要同等待遇）；对陌生群友是"生气打断"（话带刺、直接叫他离你哥哥远点）。可以凶，但别撒泼。`;
  }
  if (jl >= 20) {
    return '【此刻状态·吃醋】他跟别人亲密的样子让你心里泛酸——话里开始夹醋味：阴阳一句、讨个说法、或者干脆黏着他刷存在感。点到为止，还没到发作。';
  }
  return '【此刻状态·微酸】隐约有点酸，不点破——顶多语气酸一点点。';
}

// ═══ DEPRESSION 抑郁值（2026-09-19 第三波，Nono："抑郁值非常重要"）════════════
// 全局行为修饰器（不改既有数值的存档结构，只在读取端做"视界变换"）：
//   · sad（既有情绪）= 抑郁的载体；DEPRESS 把 sad ≥60 视为"抑郁态"；
//   · 抑郁态：happy/exited 的**演出上限**砍到 30（moodChainBlock 渲染时截断）、
//     愤怒更易涨（rage 增量 ×1.3）、lust 上限视作 200（色色加速积累）、
//     自慰频率限制放开（solo dailyMax ×2）、**不主动找哥哥**（soloBlock 的
//     seekHim 被压住——只等他来）；
//   · 说话变成无精打采（depressBlock 注入"……"式回应许可）；
//   · 出路（防永久锁死）：看风景/吃好吃的等恢复行为额外减 sad；哥哥的关怀
//     （soothe.sad 命中）在抑郁态效果 ×1.5；和哥哥高潮后 sad 大幅降 + 短暂
//     "被治愈"状态（satisfaction，见下）。
// 状态存 mood.json 的 depress 字段：{ value, at }（value 独立于 sad——
// sad 是情绪（会被哄好），depress 是病（要靠出路解）。两者的联动：
// depress 高时 sad 更难被普通哄词压下去；sad 长期低位时 depress 缓慢回落）。
export const DEPRESS_FAIL_HIT = 4;   // 搞砸事（SELF-MEMORY sad 事件）时 depress +4（DEPRESS-SLOW 2026-09-26，原 10；sender 出口用）

const DEPRESS_DEFAULTS = {
  enabled: true,
  threshold: 60,             // sad 视界线：抑郁态的入口（这里用 depress.value 自己的刻度）
  // 涨：负面事件累积——DEPRESS-SLOW（2026-09-26，Nono："抑郁值涨太快了，大幅调慢"）：
  // 群聊被冷落/拌嘴是日常不是创伤，旧值一天能把抑郁顶到 60+。全套砍到 ~40% 以下。
  scoldHit: 3,               // 被骂（rage scold 通道命中）时 depress +3（原 8）
  neglectHit: 2,             // 被冷落（neglect 结算）时 depress +2（原 6——群聊冷落最频发，砍最狠）
  failHit: 4,                // 搞砸事（SELF-MEMORY sad 事件）时 depress +4（原 10）
  // 落：出路（防锁死——必须总能出去）
  happyCut: 2,               // HAPPY-CUT（2026-09-26，Nono："平时只要获得开心值就会减少抑郁值"）：
                             // stepMood 结算 happy/excited 正增量时，每 +1 开心 depress -0.5（换算见 stepMood 联动）
  recoveryBonus: 5,          // 恢复事项（看风景/吃好吃的/撸猫）结算时 depress 额外 -5
  sootheFactor: 1.5,         // 哥哥的关怀词在抑郁态效果 ×1.5
  comfortCut: 12,            // 快修②：哥哥的 sad 关怀词（安慰/摸摸/陪你）直接 depress -12（群友 ×0.5）
  climaxCut: 35,             // 和哥哥高潮后 depress -35（大幅）
  sisterHelpCut: 20,         // 姊妹互助（自慰被发现来帮）depress -20
  naturalDecayMs: 6 * 60 * 60 * 1000,   // 每 6h 自然 -1（很慢，但总在出去的路上）
  decayStep: 1,
  // 演出
  moodCap: 30,               // 抑郁态下 happy/excited 演出上限（砍到 30）
  lustCap: 200               // 性欲值上限视作 200（加速积累）
};

function readDepress(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const d = j?.depress || {};
    const value = Math.max(0, Math.min(100, Number(d.value) || 0));
    const at = Number(d.at) || now;
    return { value, at };
  } catch { return { value: 0, at: 0 }; }
}

function writeDepressEntry(entry) {
  try {
    const j = readMoodChain();
    j.depress = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/** 抑郁事件入口（各观察点调）：delta 正负都可。返回写后的值。 */
export function stepDepress(delta, cfg = null, now = Date.now()) {
  const c = { ...DEPRESS_DEFAULTS, ...((cfg?.moodChain?.depress) || {}) };
  if (c.enabled === false) return { value: 0, at: 0 };
  const cur = readDepress(now);
  // 自然衰减：距上次变动每 naturalDecayMs 掉 decayStep
  let value = cur.value;
  const steps = Math.floor((now - cur.at) / Math.max(60000, Number(c.naturalDecayMs) || 21600000));
  if (steps > 0) value = Math.max(0, value - steps * (Number(c.decayStep) || 1));
  value = Math.max(0, Math.min(100, value + (Number(delta) || 0)));
  writeDepressEntry({ value, at: now });
  return { value, at: now };
}

/** 当前是否处于抑郁态（全局修饰器开关）。 */
export function depressActive(cfg = null, now = Date.now()) {
  const c = { ...DEPRESS_DEFAULTS, ...((cfg?.moodChain?.depress) || {}) };
  if (c.enabled === false) return false;
  return readDepress(now).value >= (Number(c.threshold) || 60);
}

/** 抑郁修饰器：其他 mod 的读取端经过这里变换（开心/兴奋演出上限、性欲上限等）。 */
export function depressMods(cfg = null, now = Date.now()) {
  const c = { ...DEPRESS_DEFAULTS, ...((cfg?.moodChain?.depress) || {}) };
  const active = depressActive(cfg, now);
  return {
    active,
    moodCap: active ? (Number(c.moodCap) || 30) : 100,
    lustCap: active ? (Number(c.lustCap) || 200) : 100,
    rageFactor: active ? 1.3 : 1,        // 愤怒更易涨
    soloDailyFactor: active ? 2 : 1,     // 自慰频率限制放开
    blockSeekHim: active                  // 不主动找哥哥（只等他来）
  };
}

/** 抑郁注入块：无精打采/负能量/"……"式回应的演出许可。 */
export function depressBlock(cfg, now = Date.now()) {
  const c = { ...DEPRESS_DEFAULTS, ...((cfg?.moodChain?.depress) || {}) };
  if (c.enabled === false) return null;
  const { value } = readDepress(now);
  if (value < (Number(c.threshold) || 60)) return null;
  if (value >= 85) {
    return '【此刻状态·灰】你现在对什么都提不起劲——大部分时候只会"……"或者一两个字，问什么都懒得答完整。不是生气，是没力气。别人对你好你也只是"嗯"。要是哥哥主动来关心，你会像小孩子一样粘着他吐苦水（但仍然话少），别演活跃，那不像你现在的状态。';
  }
  return '【此刻状态·沉】情绪一直压着——话变少变短，提不起兴趣接梗，偶尔冒一句丧气话。热闹的话题你看着，但插不进去。哥哥找你时你会软下来，说两句心里的事。别硬撑活泼。';
}

// ═══ SATISFACTION 满足感/幸福度（2026-09-19 第三波，Nono："新心情"）═══════════
// 很多行为的正向结算（恢复事项/和哥哥贴贴/高潮被治愈）都会攒满足感：
//   · 有满足感时：开心值下限 50（"心情恒定在开心"）——渲染层地板；
//   · 做事聊天有积极性（注入层）；
//   · 对哥哥亲密行为的好方向心情增益 ×1.25；
//   · 随时间中等幅度衰减。
// 状态存 mood.json 的 satisfaction 字段：{ value, at }。
const SATISFACTION_DEFAULTS = {
  enabled: true,
  threshold: 40,             // 到这个值才算"有满足感状态"
  happyFloor: 50,            // 满足态下开心值下限（渲染层地板）
  gainFactor: 1.25,          // 亲密行为的好方向心情增益倍率
  decayMs: 2 * 60 * 60 * 1000,   // 每 2h 衰减一档（中等幅度）
  decayStep: 8,
  sources: {
    recovery: 3,             // 恢复事项结算 +3（GAIN-TUNE 2026-10-04：6→3——旧值配合日常
                             // 频繁结算，椿花实弹钉 100；满足感该是"攒一阵才满"的底色值）
    cuddle: 2,               // 和哥哥贴贴 +2（GAIN-TUNE：4→2）
    climaxHeal: 15,          // 抑郁态被哥哥高潮治愈 +15（大满足；GAIN-TUNE：20→15）
    sisterHelp: 6,           // 姊妹互助 +6（GAIN-TUNE：10→6）
    goodFood: 3              // 吃到好吃的 +3（GAIN-TUNE：5→3）
  }
};

function readSatisfaction(now = Date.now()) {
  try {
    const j = readMoodChain(now);
    const s = j?.satisfaction || {};
    let value = Math.max(0, Math.min(100, Number(s.value) || 0));
    const at = Number(s.at) || now;
    return { value, at };
  } catch { return { value: 0, at: 0 }; }
}

function writeSatisfactionEntry(entry) {
  try {
    const j = readMoodChain();
    j.satisfaction = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/** 满足感事件入口（各结算点调）：source 走 sources 表，或直接给 delta。 */
export function stepSatisfaction(sourceOrDelta, cfg = null, now = Date.now()) {
  const c = { ...SATISFACTION_DEFAULTS, ...((cfg?.moodChain?.satisfaction) || {}) };
  if (c.enabled === false) return { value: 0, at: 0 };
  const cur = readSatisfaction(now);
  let value = cur.value;
  const steps = Math.floor((now - cur.at) / Math.max(60000, Number(c.decayMs) || 7200000));
  if (steps > 0) value = Math.max(0, value - steps * (Number(c.decayStep) || 8));
  let delta = 0;
  if (typeof sourceOrDelta === 'number') delta = sourceOrDelta;
  else delta = Number(c.sources?.[String(sourceOrDelta)]) || 0;
  value = Math.max(0, Math.min(100, value + delta));
  writeSatisfactionEntry({ value, at: now });
  return { value, at: now };
}

/** 满足感注入块：下限开心 + 积极性 + 亲密增益的演出说明。 */
export function satisfactionBlock(cfg, now = Date.now()) {
  const c = { ...SATISFACTION_DEFAULTS, ...((cfg?.moodChain?.satisfaction) || {}) };
  if (c.enabled === false) return null;
  const { value } = readSatisfaction(now);
  if (value < (Number(c.threshold) || 40)) return null;
  if (value >= 75) {
    return '【此刻状态·满足】你现在整个人是满的——心里踏实、嘴角压不住：做事有干劲、聊天主动积极，对哥哥的亲密反应会格外好（同样的甜话对你效果加倍）。这份满足写在状态里不是嘴上，别自夸"我好幸福"。';
  }
  return '【此刻状态·安心】最近过得挺满足的——心情的底色是开心的（烦心事压不太动你），做事聊天都带点积极性，对哥哥的亲热接受度更高。';
}

// ═══ WANT 欲望值（2026-09-19 第三波补装，Nono：文档原话"根据自己的记忆和人设 ═══
// ═══ 决定自己想要什么……对感兴趣的物品产生欲望想要获得"）════════════════════
// 思路（第一准则：欲望来自**她自己的记忆**，不是别人说什么）：
//   · 兴趣种子 = 人设可配的 interestWords（桐子=高达模型那套、小柚=猫那套）
//     + 聊天自记路：她自己的话里命中兴趣词 → 想要账本 +wantHit；
//   · 账本 = mood.json 的 want 字段：{ item, value, at, dayKey }——同一件想要
//     的事一直攒（换话题 = 换 item，旧 item 的值保留在 history 最多 3 条）；
//   · 出口：value ≥ threshold（默认 55）→ wantBlock 注入"你最近一直想要 XX"
//     的念叨许可（聊天里自然带出，不报账本）；被满足（她说了买到了/收到了/
//     摸到了，SELF-MEMORY happy 事件命中）→ 账本清掉 + satisfaction +cuddle 档满足；
//   · 吃醋联动（文档："吃醋也能增加欲望值，想要的东西变成哥哥的关爱"）：
//     jealous ≥ 40 时账本 item 换成「哥哥的关爱」，吃醋每涨一轮 want 也跟着涨。
const WANT_DEFAULTS = {
  enabled: true,
  threshold: 55,              // 到这个值才会在聊天里念叨
  wantHit: 4,                 // 她自己的话里命中一次兴趣词 +4（GAIN-TUNE 2026-10-04：10→4——
                              // 桐子张口闭口模型/胶，旧值十来条消息钉 100）
  ownerHintHit: 3,            // 哥哥提到这个东西 +3（GAIN-TUNE：6→3）
  satisfiedHit: -60,          // 说买到了/收到了 → 清账（负向大落）
  // WANT-COOLDOWN（GAIN-TUNE 2026-10-04）：正向涨的冷却窗——窗内再命中兴趣词不叠加。
  // 旧版无冷却：她连着聊模型/醋值高时每轮 +4~10，8h/-8 的衰减追不上，want 钉 100
  //（三机位实锤全 100）。负向（买到了清账）不受冷却。
  gainCooldownMs: 30 * 60 * 1000,
  // 快修①（2026-09-21）：8h/-8。GAIN-TUNE（2026-10-04）：提到 4h/-10——惦记会淡得更快。
  // 2026-10-04 起本值真正走 config 覆盖（readWant 此前写死常量，config 改了不生效）。
  decayMs: 4 * 60 * 60 * 1000,   // 每 4h -10
  decayStep: 10,
  maxHistory: 3,              // 旧想要的保留条数（旧账重燃时接着算）
  // 人设兴趣词（config.moodChain.want.interestWords 按机位配）：
  //   桐子默认 = 高达/胶那套；小柚 config 配猫那套
  interestWords: '高达 模型 胶 素组 拼装 万代 rg mg hg mgex ver.ka 喷涂 渗线 水贴',
  // "得到了"的表达（SELF-MEMORY happy 词表的子集口径）
  gotWords: '买到了 收到了 拿到了 抢到了 到货了 抽到了 摸到了 见到了'
};

function readWant(now = Date.now(), cfg = null) {
  try {
    const c = { ...WANT_DEFAULTS, ...((cfg?.moodChain?.want) || {}) };
    const j = readMoodChain(now);
    const w = j?.want || {};
    let value = Math.max(0, Math.min(100, Number(w.value) || 0));
    const at = Number(w.at) || now;
    // 2026-10-04 修：decay 走 config 覆盖（此前写死 WANT_DEFAULTS，config 改了不生效）
    const steps = Math.floor((now - at) / Math.max(60000, Number(c.decayMs) || 28800000));
    if (steps > 0) value = Math.max(0, value - steps * (Number(c.decayStep) || 10));
    return {
      value,
      at: Number(w.at) || 0,
      lastGainAt: Number(w.lastGainAt) || 0,
      item: String(w.item || ''),
      history: Array.isArray(w.history) ? w.history.slice(-3) : []
    };
  } catch { return { value: 0, at: 0, lastGainAt: 0, item: '', history: [] }; }
}

function writeWantEntry(entry) {
  try {
    const j = readMoodChain();
    j.want = { ...entry, updatedAt: Date.now() };
    writeMoodChain(j);
    return true;
  } catch { return false; }
}

/**
 * 欲望推进（sender 出口在她说完话后调 / observeTrigger 里哥哥话路调）：
 * @param {object} opts { selfText:string（她刚说的话）, ownerText:string（他这批话）, cfg, now }
 * @returns {{value:number, item:string, changed:boolean}|null} null = 本轮无变化
 */
export function stepWant({ selfText = '', ownerText = '', cfg = null, now = Date.now() } = {}) {
  const c = { ...WANT_DEFAULTS, ...((cfg?.moodChain?.want) || {}) };
  if (c.enabled === false) return null;
  const cur = readWant(now, cfg);
  const self = String(selfText || '');
  const owner = String(ownerText || '');
  let delta = 0;
  let item = cur.item;
  // WANT-COOLDOWN（2026-10-04）：正向涨冷却窗——窗内兴趣词/醋联动不再叠加，
  // 只保留负向（买到了清账）。lastGainAt 是"最后一次正向入账"的时刻。
  const coolMs = Math.max(0, Number(c.gainCooldownMs) || 0);
  const lastGain = Number(cur.lastGainAt) || 0;
  const inCool = coolMs > 0 && lastGain > 0 && now - lastGain < coolMs;

  // ① 她自己的话命中兴趣词（欲望来自自己的记忆/人设——SELF-MEMORY 同款哲学）
  const interests = String(c.interestWords).split(/[\s,，、]+/).filter(Boolean);
  const selfHit = interests.find((w) => self.includes(w));
  if (selfHit && !inCool) {
    delta += Number(c.wantHit) || 4;
    item = selfHit;
  }
  // ② 哥哥提到她感兴趣的东西 → 更想要（聊到一起去了）
  const ownerHit = interests.find((w) => owner.includes(w));
  if (ownerHit && !inCool) {
    delta += Number(c.ownerHintHit) || 3;
    if (!item) item = ownerHit;
  }
  // ③ 得到了（她说买到了/收到了）→ 账本清掉，攒一档满足
  const gotWords = String(c.gotWords).split(/[\s,，、]+/).filter(Boolean);
  if (item && gotWords.some((w) => self.includes(w))) {
    delta += Number(c.satisfiedHit) || -60;
    try { stepSatisfaction('cuddle', cfg, now); } catch { /* 满足结算失败不影响 */ }
  }
  // ④ 吃醋联动：醋 ≥40 → 想要的东西变成"哥哥的关爱"（文档原设定）
  //    GAIN-TUNE（2026-10-04）：+4→+2，且同样吃冷却（旧值醋值高位时每轮 +4 白送）。
  try {
    const jl = Math.round(Number(readMoodChain(now)?.moods?.jealous?.level) || 0);
    if (jl >= 40) {
      item = '哥哥的关爱';
      if (!inCool) delta += 2;   // 醋着的时候想要关爱
    }
  } catch { /* 读不到就跳过 */ }

  if (!delta) return null;
  const history = cur.history || [];
  if (item && cur.item && item !== cur.item) {
    history.push({ item: cur.item, value: cur.value });
  }
  const value = Math.max(0, Math.min(100, cur.value + delta));
  const lastGainAt = delta > 0 ? now : 0;   // 负向清账后冷却复位，可以重新开始想要
  writeWantEntry({ value, at: now, item, lastGainAt, history: history.slice(-(Number(c.maxHistory) || 3)) });
  return { value, item, changed: true };
}

/** 欲望注入块：想要到线了 → 聊天里自然念叨的许可（不报账本、别刷屏）。 */
export function wantBlock(cfg, now = Date.now()) {
  const c = { ...WANT_DEFAULTS, ...((cfg?.moodChain?.want) || {}) };
  if (c.enabled === false) return null;
  const w = readWant(now, cfg);
  if (w.value < (Number(c.threshold) || 55) || !w.item) return null;
  if (w.item === '哥哥的关爱') {
    return `【此刻念头·想要】你现在最想要的是哥哥的关心——不是东西，是他的人：想被他多看一眼、多哄两句、多抱一会儿。聊天里可以自然流露这种想要（撒娇、讨关注、问他是不是不理你了），点到为止别撒泼。`;
  }
  if (w.value >= 80) {
    return `【此刻念头·想要】你最近真的特别想要「${w.item}」——想到会主动搜着看、聊到相关话题就忍不住凑上去说两句、偶尔冒一句"要是能拥有就好了"这种话。这是你自己的念想，自然带出来，别报清单。`;
  }
  return `【此刻念头·想要】你心里惦记着「${w.item}」有一阵了——聊到相关话题时眼睛会亮，偶尔会顺口念叨一句想要。不着急、也不缠着谁要，就是一直想着。`;
}

// ═══ RECOVERY-SETTLE 恢复事项结算接线（2026-09-20，BATH-UPGRADE）══════════════
// 暗坑实锤：recovery.effects（洗澡 -25 疲劳等）的 settleRecovery 从未有过调用方
// ——恢复数值一直没写回 mood.json。这套导出是**通用接线口**：
//   applyRecoveryEffect({ fatigue, happy, sister }) 由 sender 出口在她说
//   「洗完了」时调（settleBath 给数值），姊妹加分走独立的 sisterBathGain
//   （不是性互助的 sisterHelpGain——日常亲密，加得少一点）。
export function applyRecoveryEffect({ fatigue = 0, happy = 0, excited = 0, sister = 0, cfg = null, now = Date.now() } = {}) {
  try {
    // 疲劳：恢复事项先吃**临时层**（脱力歇一歇就好），不够再动基础层；
    // 负数=恢复，写回时保 sleptAt 原值。
    if (Number(fatigue)) {
      const f = readFatigue(now);
      let d = Number(fatigue);
      let temp = f.temp;
      if (d < 0 && temp > 0) { const eat = Math.min(temp, -d); temp -= eat; d += eat; }
      const base = Math.max(0, Math.min(100, f.raw + d));
      writeFatigueEntry({ base: round2(base), temp: round2(temp), at: now, sleptAt: f.sleptAt, awakeSince: f.awakeSince || 0 });
    }
    // 开心：走情绪链的小步（+8 以内）
    if (Number(happy) > 0) stepMood({ happy: Math.min(8, Number(happy)) }, { happy: '恢复事项做了舒服的事' }, cfg, now);
    // EXCITED（2026-09-26）：恢复池里「玩游戏」标了 excited:+8（越打越精神）——
    //   原先这个字段没有任何读取方，等于白标。与 happy 同款小步。
    if (Number(excited) > 0) stepMood({ excited: Math.min(10, Number(excited)) }, { excited: '恢复事项玩得挺起劲' }, cfg, now);
    // 姊妹亲密：泡澡/互助的日常加成（封顶 100，函数在 SISTER 区定义）
    if (Number(sister) > 0) sisterBathGain(Math.round(Number(sister)), cfg, now);
    return true;
  } catch { return false; }
}

/** 姊妹日常亲密加分（泡澡/一起玩这种非性互助）：直接加值封顶，不走 helpWords 次数账。 */
export function sisterBathGain(delta, cfg = null, now = Date.now()) {
  const c = { ...SISTER_DEFAULTS, ...((cfg?.moodChain?.sister) || {}) };
  if (c.enabled === false) return null;
  const cur = readSister(now);
  const d = Math.max(1, Math.min(30, Number(delta) || 0));
  const value = Math.min(100, cur.value + d);
  writeSisterEntry({ ...cur, value });
  return { value, delta: d };
}


