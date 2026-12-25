// life-thread —— 她自己的日子（2026-10-19 晚，Nono："我想要她们有自己的一生"）
//
// ── 为什么要有这一层 ────────────────────────────────────────────────────
// 之前的病：主动开口是**时钟驱动**的。
//   proactive-chat 每 90~240 分钟随机到点 → wake(proactive) → 提示词说
//   「这是一次主动开口的机会，**不是可选项**」「不要用'没特别想说的'这类理由推掉」
//   → 她必须说点什么 → 可她手上没有任何"正在发生的日子"，唯一抓手是记忆里的物件
//   → 于是 3 天 17 次主动开口全在报物件状态（汤还温着/饼干刚出炉/工具收好了）。
//
// ── 为什么不能用"抽签" ──────────────────────────────────────────────────
// 第一版写成了「池子 + pickN + 概率推进」——被 Nono 一眼看穿："还是抽签式"。
// 抽签的问题不是随机，是**行为没有理由**：
//   · 昨天浇花、今天画简笔画、明天绣花，彼此无关；
//   · 抽到"做坏三炉饼干"，心情不会变；
//   · 抽到什么都行，所以抽到什么都很假。
//
// ── 现在的模型：推导，不是抽取 ──────────────────────────────────────────
// 一个行为会不会发生，由四件事决定（**全部可解释**）：
//   ① 她是谁        —— trait：性格给这件事的倾向分（小柚软→照顾/手工高；桐子闹→游戏/挑战高）
//   ② 她现在的状态  —— fatigue/sad/happy 决定"做不做得了"（累到 80 不会去拼模型）
//   ③ 现在几点      —— 硬过滤（凌晨不会逛街，早上不会开一局游戏）
//   ④ 她昨天做到哪  —— 惯性（正在做的事有加成）+ 重复惩罚（刚做过的不再来）
// 四项算出一个分数，**加权采样**（不是均匀随机：分高的更可能，但不会每次都一样）。
//
// 行为还带因果与后果：
//   · leads：做完 A 更可能接着做 B（拼完模型 → 想拍照 → 想给人看）
//   · yields：做完改变数值（打游戏 → happy+8 / fatigue+5）
//   · threads：跨天延续的进度（绣到第几片叶子），不是每天重掷
//
// 边界：只产出"她在过什么日子 + 有没有想说的冲动"，**不写台词**。
//       任何一步失败 → 返回 null，退回旧行为，绝不影响正常回复。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { applyRecoveryEffect, stepMood } from './mood-chain.js';

const STATE_FILE = 'life-thread.json';

/* ────────────────────────────────────────────────────────────────────────
 * 一、性格倾向（trait）
 *
 * 这不是"随机权重"，是**她是谁**。三台各一份，直接写死在这里，
 * 因为它比配置更稳定：性格不会因为改配置而变。
 *   小柚（20，软，会让着别人）：照顾人 0.95 / 手工 0.85 / 安静 0.8 / 闹腾 0.15
 *   桐子（20，闹，爱逗人）：    闹腾 0.9  / 挑战 0.85 / 手工 0.5  / 安静 0.25
 *   椿花（19，接，安静兜底）：  照顾人 0.9 / 手工 0.8  / 安静 0.85 / 闹腾 0.2
 * ──────────────────────────────────────────────────────────────────────── */
const TRAITS = {
  小柚: { care: 0.95, craft: 0.85, quiet: 0.80, lively: 0.15, challenge: 0.25 },
  桐子: { care: 0.40, craft: 0.50, quiet: 0.25, lively: 0.90, challenge: 0.85 },
  椿花: { care: 0.90, craft: 0.80, quiet: 0.85, lively: 0.20, challenge: 0.30 }
};

/* ────────────────────────────────────────────────────────────────────────
 * 二、行为库
 *
 * 每个行为是一条"她真的会做的事"，字段：
 *   trait     该行为吃哪一维性格（决定基础分）
 *   hours     [起, 止) 小时区间；跨零点写两段。空 = 全天
 *   fatigue   做这件事的疲劳上限（太累做不了）
 *   mood      'low' 只在心情低时 / 'good' 只在心情好时 / null 不限
 *   span      持续几天（1 = 当天做完）
 *   units     进度单位（做 span 天，每天一个 stage）
 *   stages    每天做到哪（长度 = span）
 *   yields    完成后的数值变化
 *   leads     做完更可能接着做的事（因果链）
 *   thoughts  做的时候会冒出来的念头（**长在事上的**，不是凭空想的）
 *   why       为什么做这件事（给模型一个"理由"，而不是"我抽到了"）
 *   fallback  兜底行为（只在别的都做不了时出现，分数会被压）
 *   asleep    这件事是"睡着"——睡着时不会有想开口的由头
 *   gap       冷却天数：做过的这么多天内不再做（买菜三天一次、晒被子五天一次）
 *   takes     这件事占几小时（不写就按窗口的一半估，夹在 1~3 小时）
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * 日常骨架：吃饭、睡觉这些**每天都发生、不占"手头的事"**的部分。
 * 单独抽出来，因为它们是三个人共有的，写三遍会漂移。
 * ⚠ 它们 span 都是 1、trait 中性，靠"时段独占"进场：
 *   半夜除了睡觉没别的，中午除了吃饭没别的——这不是抽签，是日子本身。
 */
const ROUTINE = {
  小柚: [
    {
      key: '睡了', trait: 'quiet', hours: [[23, 8]], fatigue: 100, mood: null, asleep: true,
      span: 1, units: '夜',
      stages: ['睡下了'],
      yields: { fatigue: -10 },
      leads: [], thoughts: [], why: '困了'
    },
    {
      key: '起来收拾', trait: 'care', hours: [[7, 9]], fatigue: 100, mood: null,
      span: 1, units: '遍',
      stages: ['洗了脸，把头发扎起来，屋里开窗通了通风'],
      yields: { happy: 2, fatigue: -2 },
      leads: [],
      thoughts: ['今天天气还行', '昨晚好像做梦了'],
      why: '醒了，得动起来'
    },
    {
      key: '做饭吃', trait: 'care', hours: [[11, 13], [17, 20]], fatigue: 80, mood: null,
      span: 1, units: '顿',
      stages: ['随便弄了点吃的，一个人吃也没什么意思'],
      yields: { happy: 3, fatigue: -4 },
      leads: [],
      thoughts: ['一个人吃就懒得做', '这个点他吃了吗'],
      why: '到点了，得吃'
    },
    {
      key: '午后发懒', trait: 'quiet', hours: [[13, 15]], fatigue: 100, mood: null,
      span: 1, units: '阵',
      stages: ['吃完饭靠着沙发，眼皮打架，迷糊了一会儿'],
      yields: { happy: 2, fatigue: -5 },
      leads: [],
      thoughts: ['就躺十分钟', '一躺就起不来'],
      why: '吃过饭就困'
    }
  ],
  桐子: [
    {
      key: '睡了', trait: 'quiet', hours: [[1, 9]], fatigue: 100, mood: null, asleep: true,
      span: 1, units: '夜',
      stages: ['熬不住，睡了'],
      yields: { fatigue: -10 },
      leads: [], thoughts: [], why: '眼睛睁不开了'
    },
    {
      key: '熬夜刷手机', trait: 'lively', hours: [[23, 2]], fatigue: 100, mood: null,
      span: 1, units: '阵',
      stages: ['明明困了，还是躺着刷到很晚'],
      yields: { happy: 3, fatigue: 3 },
      leads: [],
      thoughts: ['再刷五分钟', '这个点了居然还有人在线'],
      why: '不想睡，睡了今天就结束了'
    },
    {
      key: '起来收拾', trait: 'care', hours: [[7, 10]], fatigue: 100, mood: null,
      span: 1, units: '遍',
      stages: ['赖了半天才起，头发随便一扎'],
      yields: { happy: 2, fatigue: -2 },
      leads: [],
      thoughts: ['再睡五分钟', '姐姐肯定早就起了'],
      why: '不得不起'
    },
    {
      key: '觅食', trait: 'lively', hours: [[11, 13], [17, 20]], fatigue: 80, mood: null,
      span: 1, units: '顿',
      stages: ['翻冰箱翻了半天，最后煮了包面'],
      yields: { happy: 3, fatigue: -4 },
      leads: [],
      thoughts: ['姐姐不在就吃这个', '要不要点个外卖'],
      why: '饿了'
    },
    {
      key: '午后瘫着', trait: 'lively', hours: [[13, 15]], fatigue: 100, mood: null,
      span: 1, units: '阵',
      stages: ['吃饱了往沙发上一摊，什么都不想干'],
      yields: { happy: 2, fatigue: -4 },
      leads: [],
      thoughts: ['饭气攻心', '就这么瘫着挺好'],
      why: '吃太饱了'
    }
  ],
  椿花: [
    {
      key: '睡了', trait: 'quiet', hours: [[22, 7]], fatigue: 100, mood: null, asleep: true,
      span: 1, units: '夜',
      stages: ['早早就睡了'],
      yields: { fatigue: -10 },
      leads: [], thoughts: [], why: '这个点该睡了'
    },
    {
      key: '起来收拾', trait: 'care', hours: [[6, 9]], fatigue: 100, mood: null,
      span: 1, units: '遍',
      stages: ['起得早，把屋里归置了一遍，水烧上了'],
      yields: { happy: 2, fatigue: -2 },
      leads: [],
      thoughts: ['天还没大亮', '这个时间最安静'],
      why: '习惯了早起'
    },
    {
      key: '煮点东西', trait: 'care', hours: [[11, 13], [17, 20]], fatigue: 80, mood: null,
      span: 1, units: '顿',
      stages: ['煮了碗面，加了个蛋'],
      yields: { happy: 3, fatigue: -4 },
      leads: [],
      thoughts: ['简单吃点就行', '他们俩吃了吗'],
      why: '到饭点了'
    },
    {
      key: '午后静一会儿', trait: 'quiet', hours: [[13, 15]], fatigue: 100, mood: null,
      span: 1, units: '阵',
      stages: ['泡了杯茶，坐着看窗外，没开灯'],
      yields: { happy: 2, fatigue: -4 },
      leads: [],
      thoughts: ['下午的光最好', '这么坐着也不闷'],
      why: '吃完饭想静一会儿'
    }
  ]
};

/**
 * 手边小事：一整天里那些**不构成"项目"、但确实占掉一段时间**的事。
 *
 * 为什么要单独有这一层：
 *   只有 ROUTINE（吃饭睡觉）+ 长期项目时，她的白天是这样的——
 *   9 点绣手帕、12 点吃饭、13 点午睡、14 点接着绣……中间没有任何"随便干点什么"。
 *   实测 30 天推演里，小柚 9-11 点 / 15-17 点 / 20-23 点**只有兜底可做**，
 *   于是她一天里大半时间在"靠着窗歇着"，`__recent` 被兜底刷满 6 条。
 *
 *   真实的人不是这样：上午买菜洗衣服，下午擦个桌子看会儿手机，
 *   晚上跟姐妹说会儿话。这些事没有进度、不值得汇报，但**它们就是日子**。
 *
 * ⚠ 这一层的分数普遍低于项目：手上的活有引力，闲下来会想弄两针。
 *   它们的作用是"填空"，不是"抢戏"。
 * ⚠ 三人的差异不靠"谁的池子大"，靠**同一段空白里各自会做什么**：
 *   同样下午三点没事干，小柚擦桌子，桐子下楼买雪糕，椿花搬凳子坐门口。
 */
const CHORES = {
  小柚: [
    {
      key: '买菜', trait: 'care', hours: [[8, 10]], fatigue: 80, mood: null,
      span: 1, units: '趟', gap: 3, takes: 1,
      stages: ['下楼买了点菜，顺手带了两个橘子回来'],
      yields: { happy: 2, fatigue: 2 },
      leads: [],
      thoughts: ['这个菜看着还行', '他爱吃的那种今天没有'],
      why: '冰箱空了'
    },
    {
      key: '洗衣服', trait: 'care', hours: [[9, 12]], fatigue: 85, mood: null,
      span: 1, units: '遍', gap: 2, takes: 1.5,
      stages: ['把衣服洗了晾出去，屋里有点潮'],
      yields: { happy: 2, fatigue: 3 },
      leads: [],
      thoughts: ['这件是不是该收了', '阴天不知道干不干得了'],
      why: '攒了两天了'
    },
    {
      key: '看会儿手机', trait: 'quiet', hours: [[15, 17], [20, 22]], fatigue: 100, mood: null,
      span: 1, units: '阵', gap: 0, takes: 2,
      stages: ['躺着刷了会儿手机，看到一条好笑的也没人说'],
      yields: { happy: 3, fatigue: -2 },
      leads: [],
      thoughts: ['这个想给他看', '算了，不打扰他'],
      why: '手上没事，随手就点开了'
    },
    {
      key: '下楼走走', trait: 'quiet', hours: [[16, 18]], fatigue: 60, mood: null,
      span: 1, units: '圈', gap: 1, takes: 1,
      stages: ['下去走了一圈，风比想的凉'],
      yields: { happy: 3, fatigue: 3 },
      leads: [],
      thoughts: ['外面比屋里舒服', '那家店好像关了'],
      why: '闷了一天，想透透气'
    },
    {
      key: '擦桌子', trait: 'care', hours: [[15, 17]], fatigue: 75, mood: null,
      span: 1, units: '遍', gap: 2, takes: 1,
      stages: ['把桌子擦了一遍，擦到角落才发现落了灰'],
      yields: { happy: 2, fatigue: 2 },
      leads: [],
      thoughts: ['这里怎么也擦不干净', '擦完看着舒服多了'],
      why: '看见了就受不了'
    },
    {
      key: '跟她们说话', trait: 'care', hours: [[19, 22]], fatigue: 90, mood: null,
      span: 1, units: '阵', gap: 0, takes: 2,
      stages: ['跟桐子椿花在客厅说了会儿话，说的都是没用的'],
      yields: { happy: 5, fatigue: -2 },
      leads: [],
      thoughts: ['桐子又在胡说', '这样挺好的'],
      why: '都在家，就凑一起了'
    }
  ],
  桐子: [
    {
      key: '赖床', trait: 'lively', hours: [[9, 11]], fatigue: 100, mood: null,
      span: 1, units: '阵', gap: 0, takes: 2,
      stages: ['醒了也不起，裹着被子刷手机'],
      yields: { happy: 4, fatigue: -3 },
      leads: [],
      thoughts: ['再躺五分钟', '姐姐怎么起那么早'],
      why: '起来了也没事干'
    },
    {
      key: '翻柜子', trait: 'challenge', hours: [[14, 17]], fatigue: 80, mood: null,
      span: 1, units: '通', gap: 4, takes: 2,
      stages: ['翻柜子找上次买的东西，翻出一堆没用的'],
      yields: { happy: 3, fatigue: 3 },
      leads: [],
      thoughts: ['这个原来在这儿', '我什么时候买的这个'],
      why: '找不到东西，越翻越乱'
    },
    {
      key: '下楼买雪糕', trait: 'lively', hours: [[15, 18]], fatigue: 70, mood: null,
      span: 1, units: '趟', gap: 1, takes: 1,
      stages: ['下楼买了个雪糕，站在店门口吃完才上来'],
      yields: { happy: 5, fatigue: 2 },
      leads: [],
      thoughts: ['这个味道新出的', '不给她们带'],
      why: '想吃'
    },
    {
      key: '抢遥控', trait: 'lively', hours: [[19, 21]], fatigue: 80, mood: null,
      span: 1, units: '次', gap: 0, takes: 1,
      stages: ['跟小柚抢遥控器，最后谁也没看成'],
      yields: { happy: 5, excited: 3, fatigue: 1 },
      leads: [],
      thoughts: ['她要看那种没意思的', '算了让她吧'],
      why: '无聊'
    },
    {
      key: '看人直播', trait: 'lively', hours: [[20, 24]], fatigue: 100, mood: null,
      span: 1, units: '阵', gap: 0, takes: 2,
      stages: ['看人打游戏直播，比自己打还急'],
      yields: { happy: 4, fatigue: -2 },
      leads: [],
      thoughts: ['这操作也太菜了', '我上我也行'],
      why: '自己懒得开'
    },
    {
      key: '吃夜宵', trait: 'lively', hours: [[22, 24]], fatigue: 100, mood: null,
      span: 1, units: '顿', gap: 0, takes: 1,
      stages: ['半夜饿了，煮了包泡面，蹲在厨房吃完'],
      yields: { happy: 4, fatigue: 2 },
      leads: [],
      thoughts: ['明天肯定后悔', '汤要不要喝完'],
      why: '饿得睡不着'
    }
  ],
  椿花: [
    {
      key: '晒被子', trait: 'care', hours: [[9, 11]], fatigue: 75, mood: null,
      span: 1, units: '床', gap: 5, takes: 1.5,
      stages: ['把被子抱出去晒，拍了拍灰'],
      yields: { happy: 3, fatigue: 3 },
      leads: [],
      thoughts: ['今天太阳好', '晒过的被子晚上睡着舒服'],
      why: '连着阴了好几天'
    },
    {
      key: '择菜', trait: 'care', hours: [[10, 12], [16, 18]], fatigue: 90, mood: null,
      span: 1, units: '把', gap: 1, takes: 1,
      stages: ['把菜择了洗好，摆在盆里'],
      yields: { happy: 2, fatigue: 2 },
      leads: [],
      thoughts: ['这个有点老了', '等会儿炒一下就行'],
      why: '买回来放着会蔫'
    },
    {
      key: '擦窗台', trait: 'care', hours: [[15, 17]], fatigue: 80, mood: null,
      span: 1, units: '遍', gap: 3, takes: 1,
      stages: ['把窗台擦了一遍，玻璃透亮了'],
      yields: { happy: 3, fatigue: 2 },
      leads: [],
      thoughts: ['外面看得清了', '这盆花该转个方向'],
      why: '积了一层灰'
    },
    {
      key: '泡茶', trait: 'quiet', hours: [[15, 17], [20, 22]], fatigue: 100, mood: null,
      span: 1, units: '壶', gap: 0, takes: 1.5,
      stages: ['泡了壶茶，慢慢喝完'],
      yields: { happy: 3, fatigue: -3 },
      leads: [],
      thoughts: ['这个茶叶快没了', '一个人喝也够了'],
      why: '想喝点热的'
    },
    {
      key: '坐门口', trait: 'quiet', hours: [[16, 19]], fatigue: 100, mood: null,
      span: 1, units: '阵', gap: 0, takes: 1.5,
      stages: ['搬了张凳子坐在门口，看外面的人来人往'],
      yields: { happy: 2, fatigue: -3 },
      leads: [],
      thoughts: ['那家小孩放学了', '天黑得比前几天早'],
      why: '屋里待久了'
    },
    {
      key: '收拾厨房', trait: 'care', hours: [[20, 22]], fatigue: 80, mood: null,
      span: 1, units: '遍', gap: 1, takes: 1.5,
      stages: ['把厨房从上到下擦了一遍，碗也刷了'],
      yields: { happy: 2, fatigue: 4 },
      leads: [],
      thoughts: ['油污有点厚', '明天做点什么吃'],
      why: '做完饭就顺手收拾了'
    }
  ]
};

const BEHAVIORS = {
  小柚: [
    {
      key: '绣手帕', trait: 'craft', hours: [[9, 12], [14, 18], [20, 22]], fatigue: 70, mood: null,
      span: 5, units: '片叶子',
      stages: ['起针，只绣了两片叶子', '绣到第三片，线换了两次', '花的部分开了头，颜色比想的深', '快收边了，只剩右下角', '收针，洗过晾在窗台'],
      yields: { happy: 5, fatigue: 3 },
      leads: ['烤点心'],
      thoughts: ['针脚好像有点歪', '这块布的颜色配她', '手指被扎了一下'],
      why: '前几天翻出这块布，想起小时候看人绣过，就想自己试试'
    },
    {
      key: '烤点心', trait: 'care', hours: [[14, 18], [19, 22]], fatigue: 65, mood: null,
      span: 3, units: '炉',
      stages: ['第一炉塌了，面糊太稀', '第二炉成了，形状有点丑', '第三炉像样了，留了最好的两个'],
      yields: { happy: 7, fatigue: 5 },
      leads: ['绣手帕'],
      thoughts: ['糖是不是放多了', '下次该少烤一点', '哥哥会不会嫌甜'],
      why: '冰箱里那盒黄油快过期了，扔了可惜'
    },
    {
      key: '拼拼图', trait: 'quiet', hours: [[10, 12], [15, 18], [21, 23]], fatigue: 60, mood: null,
      span: 4, units: '块边角',
      stages: ['边框拼完了，中间还是一片空', '中间那块蓝天最难，试了半天', '差最后十几块，形状都认得出来了', '拼完，压在玻璃板下面'],
      yields: { happy: 6, fatigue: 2 },
      leads: [],
      thoughts: ['这块蓝跟别的蓝不一样', '拼图比想的费眼睛'],
      why: '想找件不用动脑子的事，手上忙着心里就静了'
    },
    {
      key: '整理阳台', trait: 'care', hours: [[9, 11], [16, 18]], fatigue: 55, mood: null,
      span: 2, units: '遍',
      stages: ['把枯的叶子掐了，土翻松', '换了个盆，摆到能晒到太阳的位置'],
      yields: { happy: 4, fatigue: 4 },
      leads: [],
      thoughts: ['这盆是不是该换大一点的盆', '土有点板结了'],
      why: '看它蔫了两天，心里过不去'
    },
    {
      key: '学新菜', trait: 'care', hours: [[10, 12], [15, 17]], fatigue: 60, mood: 'good',
      span: 2, units: '次',
      stages: ['跟着视频切好了，火候没掌握住', '第二次成了，味道对了'],
      yields: { happy: 8, fatigue: 5 },
      leads: [],
      thoughts: ['这个火是不是太大了', '要不要多放点糖'],
      why: '刷到一个菜谱，看着不难，想试试'
    },
    {
      // 歇着也是日子的一部分。没有这条，累到做不了任何事时她会「不存在」——
      // 而真实的人累了不是没候选，是**什么都不做**。分数给得低（quiet .8 里最弱的一档
      // 也要靠硬过滤才会轮到它），只在别的都做不了时兜住。
      key: '靠着窗歇着', trait: 'quiet', hours: [], fatigue: 100, mood: null, fallback: true,
      span: 1, units: '阵',
      stages: ['靠着窗坐了一会儿，什么也没做'],
      yields: { happy: 2, fatigue: -6 },
      leads: [],
      thoughts: ['外面有点风', '什么都不做也挺好', '眼皮有点沉'],
      why: '今天没什么力气，就先歇着'
    },
    {
      // mood:'low' —— 只有真的低落时才做得出来。平时这条不出现，
      // 所以「她难过」不是一句台词，是她那天**真的去翻了旧照片**。
      key: '翻旧照片', trait: 'quiet', hours: [[13, 18], [20, 24]], fatigue: 80, mood: 'low',
      span: 1, units: '遍',
      stages: ['把相册翻了一遍，有几张看了很久'],
      yields: { sad: -4, happy: 3 },
      leads: [],
      thoughts: ['那时候还小', '这张是谁拍的', '翻着翻着就有点想哭'],
      why: '心里堵着，想找点旧的东西看看'
    }
  ],
  桐子: [
    {
      key: '拼模型', trait: 'challenge', hours: [[10, 13], [15, 19], [21, 24]], fatigue: 75, mood: null,
      span: 4, units: '个部件',
      stages: ['骨架搭起来了，还站不稳', '头部装甲扣上了，眼睛贴歪一点', '背包推进器装对位了，比想的难', '全部完工，摆在柜子最上层'],
      yields: { happy: 9, excited: 8, fatigue: 6 },
      leads: ['打游戏'],
      thoughts: ['这个水贴怎么老是卷边', '说明书第 12 步画得真烂', '这地方是不是该补个色'],
      why: '柜子里那盒放了半个月了，再不拼就落灰'
    },
    {
      key: '打游戏', trait: 'lively', hours: [[13, 17], [20, 24]], fatigue: 70, mood: null,
      span: 3, units: '关',
      stages: ['卡在第三个 Boss，死了十几次', '换了个打法，过了', '通关了，结局有点想哭'],
      yields: { happy: 8, excited: 9, fatigue: 7 },
      leads: ['拼模型'],
      thoughts: ['这关设计得真缺德', '队友太菜了', '再一把就睡（每次都这么说）'],
      why: '昨天卡在那关，心里不服'
    },
    {
      key: '攒盲盒', trait: 'lively', hours: [[12, 22]], fatigue: 50, mood: 'good',
      span: 2, units: '个',
      stages: ['连开五个全是重复的', '凑齐一套，就差隐藏款'],
      yields: { happy: 6, excited: 5 },
      leads: [],
      thoughts: ['这个月的钱又没了', '下次不买了'],
      why: '路过那家店，橱窗里摆着新的一套'
    },
    {
      key: '逗姐姐', trait: 'lively', hours: [[9, 12], [14, 18], [19, 23]], fatigue: 40, mood: null,
      span: 1, units: '次',
      stages: ['把小柚的东西藏起来，看她找'],
      yields: { happy: 7, excited: 4 },
      leads: ['打游戏'],
      thoughts: ['她等会儿肯定要问', '看她急的样子真好玩'],
      why: '闲着也是闲着'
    },
    {
      key: '学做饭', trait: 'care', hours: [[16, 19]], fatigue: 65, mood: 'good',
      span: 2, units: '次',
      stages: ['辣椒放多了，呛得直咳', '第二次收着放了，能吃'],
      yields: { happy: 6, fatigue: 5 },
      leads: [],
      thoughts: ['是不是该少放半勺', '姐姐会不会说太辣'],
      why: '总吃姐姐做的，想自己也弄一次'
    },
    {
      key: '摊着刷手机', trait: 'lively', hours: [], fatigue: 100, mood: null, fallback: true,
      span: 1, units: '阵',
      stages: ['摊在沙发上刷了半天的短视频，越刷越困'],
      yields: { happy: 3, fatigue: -4 },
      leads: [],
      thoughts: ['再看一个就起来', '这个视频看了三遍了', '肚子有点饿但懒得动'],
      why: '实在不想动'
    },
    {
      key: '翻旧视频', trait: 'quiet', hours: [[19, 24], [13, 17]], fatigue: 90, mood: 'low',
      span: 1, units: '遍',
      stages: ['翻到以前的聊天记录，看了好一会儿'],
      yields: { sad: -3, happy: 2 },
      leads: [],
      thoughts: ['那时候说话怎么这么傻', '他以前回得比现在快'],
      why: '心里不舒服，找点旧的东西垫着'
    }
  ],
  椿花: [
    {
      key: '织围巾', trait: 'craft', hours: [[9, 12], [14, 17], [20, 23]], fatigue: 70, mood: null,
      span: 5, units: '行',
      stages: ['起了头，织了十几行', '织到一半发现漏了一针，拆回去重织', '又织到一半，这次数得仔细', '快收尾了，剩最后几行', '织完，边角压平了'],
      yields: { happy: 5, fatigue: 4 },
      leads: ['读旧书'],
      thoughts: ['这颜色他戴会不会太素', '漏针那处拆了好久'],
      why: '天要凉了，去年那条起球了'
    },
    {
      key: '种薄荷', trait: 'care', hours: [[8, 11], [16, 18]], fatigue: 50, mood: null,
      span: 3, units: '次',
      stages: ['种子埋下去了，还没动静', '冒了两片小芽，嫩得很', '长开了，掐了一片闻，味道很冲'],
      yields: { happy: 6, fatigue: 2 },
      leads: [],
      thoughts: ['浇水是不是太勤了', '阳台的光够不够'],
      why: '想在窗台上养点能用的东西'
    },
    {
      key: '读旧书', trait: 'quiet', hours: [[13, 16], [21, 24]], fatigue: 60, mood: null,
      span: 4, units: '章',
      stages: ['读到第三章，折了个角', '读到一半，那段话看了三遍', '快读完了，舍不得', '读完，把那页折起来收好'],
      yields: { happy: 4, fatigue: -3 },
      leads: ['织围巾'],
      thoughts: ['这句写得真好', '这个人怎么这么傻'],
      why: '书架上那本一直没读完'
    },
    {
      key: '收拾家里', trait: 'care', hours: [[9, 11], [15, 17]], fatigue: 55, mood: null,
      span: 2, units: '遍',
      stages: ['把换季的衣服理出来，该收的收了', '柜子擦了一遍，鞋摆整齐'],
      yields: { happy: 3, fatigue: 6 },
      leads: [],
      thoughts: ['桐子的东西又乱扔', '这灯泡该换了'],
      why: '看不下去，顺手就做了'
    },
    {
      key: '做点心', trait: 'craft', hours: [[14, 17], [20, 22]], fatigue: 65, mood: 'good',
      span: 2, units: '次',
      stages: ['第一炉火大了，边有点焦', '第二炉刚好，晾着等凉'],
      yields: { happy: 7, fatigue: 4 },
      leads: [],
      thoughts: ['是不是该少烤两分钟', '这盘留着给他们'],
      why: '牛奶快过期了，不想浪费'
    },
    {
      key: '坐着发呆', trait: 'quiet', hours: [], fatigue: 100, mood: null, fallback: true,
      span: 1, units: '阵',
      stages: ['坐在那儿发了会儿呆，脑子里空空的'],
      yields: { happy: 1, fatigue: -5 },
      leads: [],
      thoughts: ['窗外的声音有点远', '不知道在想什么'],
      why: '累了，就坐着'
    },
    {
      key: '写点东西', trait: 'quiet', hours: [[21, 24], [14, 17]], fatigue: 80, mood: 'low',
      span: 1, units: '页',
      stages: ['在本子上写了两页，写完撕掉了'],
      yields: { sad: -5 },
      leads: [],
      thoughts: ['写出来好像好一点', '这些话不能给他看'],
      why: '心里堵，写下来才散得掉'
    }
  ]
};

// 把日常骨架、手边小事并进行为库。
// ⚠ 跳过 asleep 那几条：睡眠由 sleepWindow() **覆盖**处理（见 ensureThread），
//   留在这里当候选会让"她在绣手帕"和"她睡了"同时成立，互相打架。
// ⚠ 顺序有意义：BEHAVIORS（项目/情绪事/兜底）在前，CHORES 在后。
//   weightedPick 用分数加权，不看顺序，但调试输出按顺序读更清楚。
for (const n of Object.keys(ROUTINE)) {
  const extra = ROUTINE[n].filter((b) => !b.asleep).map((b) => ({ ...b, routine: true }));
  BEHAVIORS[n] = [...(BEHAVIORS[n] || []), ...extra, ...(CHORES[n] || [])];
}

/* ────────────────────────────────────────────────────────────────────────
 * 三、状态读取
 * ──────────────────────────────────────────────────────────────────────── */
function statePath() { return path.join(DATA_DIR, STATE_FILE); }

function readAll() {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(), 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function writeAll(obj) {
  try { fs.writeFileSync(statePath(), JSON.stringify(obj, null, 2), 'utf8'); return true; }
  catch { return false; }
}

/** 读她此刻的身体/情绪（从 mood.json；坏/缺 → 中性值）。 */
function readVibe() {
  try {
    const f = path.join(DATA_DIR, 'mood.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const moods = j?.moods || {};
    return {
      fatigue: Math.max(0, Math.min(100, Math.round(num(j?.fatigue?.value)))),
      happy: num(moods?.happy?.level),
      sad: num(moods?.sad?.level),
      excited: num(moods?.excited?.level),
      angry: num(moods?.angry?.level)
    };
  } catch {
    return { fatigue: 30, happy: 50, sad: 0, excited: 0, angry: 0 };
  }
}

/* ────────────────────────────────────────────────────────────────────────
 * 四、推导：这件事此刻会不会做（分数）
 * ──────────────────────────────────────────────────────────────────────── */
function inHours(hours, hour) {
  if (!Array.isArray(hours) || !hours.length) return true;
  for (const [a, b] of hours) {
    if (a <= b ? (hour >= a && hour < b) : (hour >= a || hour < b)) return true;
  }
  return false;
}

/** 日种子：同一天内结果稳定（不会每 60 秒换一件事），跨天才变。 */
function daySeed(name, now) {
  const d = new Date(now);
  const key = `${d.getFullYear()}${d.getMonth() + 1}${d.getDate()}`;
  let h = 0;
  const s = `${name}:${key}`;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 100000;
  return h;
}

/**
 * 给一个行为打分。返回 null = 此刻做不了（硬过滤）。
 * 分数越高 = 越可能。
 */
function scoreBehavior(b, ctx) {
  const { trait, vibe, hour, current, recentKeys, leadsFrom, lastDone, now } = ctx;

  // ── 硬过滤 ──
  // ⚠ ignoreHours：选**项目**时不该问"此刻在不在时段内"。
  //   项目是跨天的事，她可以早上决定"今天开始拼模型"，下午才真正动手。
  //   旧写法按此刻过滤，桐子 9 点醒来时项目池（拼模型 10 点起、打游戏 13 点起、
  //   攒盲盒 12 点起）**一个都不在窗口里**，于是她连着两天手上没活。
  //   时段管的是"什么时候去弄"，不是"什么时候决定开始"。
  if (!ctx.ignoreHours && !inHours(b.hours, hour)) return null;
  if (b.fatigue != null && vibe.fatigue > b.fatigue) return null;
  // mood 门槛对齐情绪档（0-100 五档：20/40/60/80）。
  //   'low'  真的在低档才做（sad 到第 2 档 40，或气到 50 以上）
  //   'good' 要到第 3 档 60 才算"心情好"——50 是平，不是好。
  if (b.mood === 'low' && !(vibe.sad >= 40 || vibe.angry >= 50)) return null;
  if (b.mood === 'good' && !(vibe.happy >= 60 || vibe.excited >= 50)) return null;

  // ── 冷却：有些事做过一次，短期内**确实不需要再做** ──
  // 这不是概率，是事实：冰箱刚填满，明天不会又去买菜；衣服刚洗过，后天才有得洗。
  // 没有这一条，她的日子会变成排班表——每天 8 点买菜、10 点洗衣服，
  // 比抽签还假：抽签至少不会天天同一个点。
  // gap 用"天"写，因为家务的节奏是按天算的。
  //
  // ⚠ 但冷却**不能把人逼到无事可做**。9 点这个时段，小柚能做的只有
  //   买菜（3 天一次）和洗衣服（2 天一次）；两天都做过，她就只能"靠着窗歇着"。
  //   所以冷却分两档：正常时候硬挡；实在没别的可做了（relaxGap）就放开，
  //   但分数打到 0.35——"刚做过又做一遍"是可能的，只是不太像。
  const gap = Number(b.gap) || 0;
  let gapPenalty = 1;
  if (gap > 0 && lastDone && lastDone[b.key]) {
    const since = Number(now) - Number(lastDone[b.key]);
    if (since >= 0 && since < gap * 86400000) {
      if (!ctx.relaxGap) return null;
      gapPenalty = 0.35;
    }
  }

  // ── 分数 ──
  let score = Number(ctx.traits?.[b.trait]) || 0.3;

  // 惯性：正在做的就是这件事 → 大幅加成（她不会每天换一件事）
  if (current && current.key === b.key) score += 2.2;

  // 因果：上一件事 leads 到它 → 加成
  if (leadsFrom && leadsFrom.includes(b.key)) score += 0.9;

  // 重复惩罚：按"多久以前做的"分级，而且是**乘法**不是减法。
  //   减法（-1.5/-1.0/-0.55）在池子薄的角色上会把所有正事压成 0，
  //   那时 weightedPick 只剩兜底可选 —— 等于又变抽签。
  //   乘法保证"做过"只是概率变低，永远不会归零：她隔几天照样会重做同一件事。
  const ri = recentKeys.indexOf(b.key);
  if (ri === 0) score *= 0.15;        // 刚做完 → 今天基本不碰
  else if (ri === 1) score *= 0.45;   // 上一件 → 大概不会立刻
  else if (ri === 2) score *= 0.75;   // 再往前 → 只是不优先

  // 身体状态微调：很累时偏好安静的事，精神好时偏好热闹的
  if (vibe.fatigue >= 60) {
    if (b.trait === 'quiet' || b.trait === 'craft') score += 0.35;
    if (b.trait === 'lively' || b.trait === 'challenge') score -= 0.5;
  }
  if (vibe.happy >= 60 || vibe.excited >= 55) {
    if (b.trait === 'lively' || b.trait === 'challenge') score += 0.3;
  }
  if (vibe.sad >= 40) {
    if (b.trait === 'quiet') score += 0.4;
    if (b.trait === 'lively') score -= 0.3;
  }

  if (gapPenalty !== 1) score *= gapPenalty;

  return Math.max(0, score);
}

/**
 * 加权采样：分高的更可能，但不是必然（避免"每天一模一样"）。
 *
 * FLOOR：正事的最低权重不低于 max 的 MIN_ODDS。没有这个，一旦某件分数是别人的
 *   10 倍，她就永远只做那一件——同样是假。真实的"偏好"是概率上偏，不是绝对。
 *
 * ⚠ 地板**只给正事**。给兜底也铺地板，会把 FALLBACK-DAMP 压下去的 0.096
 *   又抬回 0.25×max，兜底立刻占到 24-35%——白压了。
 */
const MIN_ODDS = 0.25;
function weightedPick(items, seed) {
  if (!items.length) return null;
  const reals = items.filter((x) => !x.b?.fallback);
  const maxReal = reals.length ? Math.max(...reals.map((x) => x.score)) : 0;
  const w = items.map((x) => {
    if (x.b?.fallback) return x.score;                 // 兜底：不铺地板
    return Math.max(MIN_ODDS * maxReal, x.score);
  });
  const total = w.reduce((s, v) => s + v, 0);
  if (total <= 0) return items[0] || null;
  let r = (((seed * 9301 + 49297) % 233280) / 233280) * total;
  for (let i = 0; i < items.length; i += 1) {
    r -= w[i];
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

/* ────────────────────────────────────────────────────────────────────────
 * 五、线程推进
 * ──────────────────────────────────────────────────────────────────────── */
const DAY_MS = 86400000;
const QUIET_MS = 10 * 3600 * 1000;          // 做完之后留的空窗（收尾/回味，这期间不换新的事）
const DONE_WINDOW_MS = 8 * 3600 * 1000;     // 「刚做完」这个由头有效多久
const PROGRESS_WINDOW_MS = 14 * 3600 * 1000; // 「今天有进展」这个由头有效多久

// 开新项目的时段：白天。晚上十点后不会"决定开始绣一件要做五天的活"。
const PROJECT_START_HOUR = 8;
const PROJECT_LAST_HOUR = 21;

/** 'YYYY-M-D'（本地时区）。用日历天而不是滚动 24 小时——人过的是日子，不是秒表。 */
function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function dayDiff(a, b) {
  const p = (s) => {
    const [y, m, d] = String(s || '').split('-').map(Number);
    return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
  };
  return Math.round((p(b) - p(a)) / DAY_MS);
}

/**
 * 这件事要占多久。
 *
 * ⚠ 这里踩过一个坑：早期拿「时段长度」当耗时——洗衣服的窗口是 9-12 点，
 *   于是它一启动就占满三小时，10 点开始洗，午饭（11-13）被整个盖掉。
 *   实测一天里她经常吃不上饭。
 *
 *   时段是「**什么时候可以做**」，不是「**要做多久**」。真实的洗衣服是
 *   扔进洗衣机、等、晾出去——一个半小时。洗完到中午之间还有空。
 *
 * 多天的事（span>1）→ 一天一步，用日历天推进（见 stageFor）。
 */
function tickMsFor(b) {
  if ((Number(b.span) || 1) > 1) return DAY_MS;
  const hs = Array.isArray(b.hours) ? b.hours : [];
  const len = hs.length ? Math.max(...hs.map(([a, z]) => (z > a ? z - a : 24 - a + z))) : 2;

  // 睡觉要占满整段——截短了她会"睡一半就睡完了"，然后再睡一次。
  if (b.asleep) return Math.max(2, Math.min(10, len)) * 3600000;

  // 显式写了 takes 就用它（小时）
  const takes = Number(b.takes) || 0;
  if (takes > 0) return Math.max(0.5, Math.min(6, takes)) * 3600000;

  // 没写：按窗口的一半估，夹在 1~3 小时之间
  return Math.max(1, Math.min(3, len * 0.5)) * 3600000;
}

/**
 * 她今天做到第几个 stage。
 *
 * ⚠ 多天的事（span>1）不能简单地 stage = 日历天差。
 *   旧写法 stage = dayDiff(startDay, today)：跨过零点，stage 立刻 +1，
 *   于是"做完了"永远发生在当天她第一次进入时段的那个整点——实测 30 天里
 *   所有 done 都卡在 09/10/13 时，一眼就是机器。
 *
 *   真人不是这样的：**一天的活要到那天后半段才见分晓**。
 *   所以第 d 天的工作在 settleHourFor(d) 那一刻才算完成，之前都还停在昨天的进度上。
 */
function stageFor(thread, now) {
  if (!thread || !thread.startedAt) return 0;
  const span = Number(thread.span) || 1;
  let stage;
  if (span > 1) {
    const d = Math.max(0, dayDiff(thread.startDay || dayKey(thread.startedAt), dayKey(now)));
    const settle = settleHourFor(thread, d);
    stage = d + (new Date(now).getHours() >= settle ? 1 : 0);
  } else {
    const tick = Number(thread.tickMs) || tickMsFor(thread);
    stage = Math.floor((now - thread.startedAt) / tick);
  }
  return Math.max(0, Math.min(span, stage));
}

/**
 * 第 d 天的活几点算做完。
 *
 * 从 (项目 + 起始日 + 第几天) 派生一个落在她时段**后半段**的钟点。
 * 稳定（同一天问多少次都一样）、但每天不同（不会天天同一个点收尾）。
 */
function settleHourFor(t, d) {
  const s = `${t.key}:${t.startDay || ''}:${d}:settle`;
  const hs = Array.isArray(t.hours) && t.hours.length ? t.hours : null;
  if (!hs) return 12 + (hashOf(s) % 8);          // 没时段的事：午后到傍晚
  const flat = [];
  for (const [a, b] of hs) {
    const len = b > a ? b - a : 24 - a + b;
    for (let i = 0; i < len; i += 1) flat.push((a + i) % 24);
  }
  if (!flat.length) return 17;
  // 一天里的活是"做到后半段才收尾"——从前 40% 之后挑，别让收尾落在刚开工那一小时
  const tail = flat.slice(Math.floor(flat.length * 0.4));
  return tail[hashOf(s) % tail.length];
}

/**
 * 做完一件事的后果结算。
 * 「抽到什么都行，所以抽到什么都很假」——这里补上另一半：**做完会改变她**。
 * 打游戏 +happy +excited +fatigue，读旧书 happy+ 疲劳−，翻旧照片 sad−，
 * 都是真的写进 mood.json，不是台词。
 *
 * 分两路：疲劳走 applyRecoveryEffect（它会先吃临时层，逻辑已很细）；
 * 情绪走 stepMood（applyRecoveryEffect 只收正数，这里要能减 sad）。
 * 失败静默（life-thread 不许影响主链路）。
 */
function settleYields(thread, now) {
  try {
    const y = thread?.yields;
    if (!y || typeof y !== 'object') return;
    const fatigue = Number(y.fatigue) || 0;
    if (fatigue) applyRecoveryEffect({ fatigue, now });
    // 情绪：单次不超过 ±8——做完一件事，不该把情绪拉爆。
    const clamp8 = (v) => Math.max(-8, Math.min(8, Math.round(Number(v) || 0)));
    const d = {};
    const why = {};
    for (const em of ['happy', 'excited', 'sad']) {
      const v = clamp8(y[em]);
      if (!v) continue;
      d[em] = v;
      why[em] = `做了${thread.key}`;
    }
    if (Object.keys(d).length) stepMood(d, why, null, now);
  } catch { /* 结算失败不影响推进 */ }
}

/**
 * 睡眠窗口：**覆盖**，不是备选。
 *
 * 之前的错：睡觉只是行为库里的一条候选，她正在绣手帕（span=5）时，
 * 凌晨两点仍然在"绣手帕"——因为手头的事没做完就不会换。
 * 可人是会睡的。
 *
 * 返回 null = 这个点不睡。
 */
function sleepWindow(name, hour) {
  const list = ROUTINE[name] || [];
  const s = list.find((b) => b.asleep);
  if (!s) return null;
  return inHours(s.hours, hour) ? s : null;
}

/* ── 状态结构 ─────────────────────────────────────────────────────────────
 * 一个人有两层：
 *
 *   project —— **手上的长期项目**（span>1，绣手帕/拼模型/织围巾）。
 *              跨天推进，不因睡觉吃饭中断。这是"她想跟你说的事"的来源。
 *
 *   cur     —— **此刻这一小段**（span=1：做饭、收拾、歇着、或者正在做项目）。
 *              按自己的时段长度换。
 *
 * 为什么要拆：
 *   旧结构只有一个 thread。绣手帕是 5 天的事，于是她 5 天里"一直在绣手帕"，
 *   不吃饭、不收拾、不睡觉——因为没做完就不换。120 天推演里"做饭吃"一次没出现。
 *   真实的她是：手上有件在做的活，每天照常吃饭睡觉，有空就去弄两针。
 * ──────────────────────────────────────────────────────────────────────── */

/** 兼容旧扁平结构 / 空状态。 */
function normState(raw) {
  if (!raw || typeof raw !== 'object') return { project: null, cur: null };
  if (raw.key) return { project: null, cur: raw };   // 旧版扁平 thread
  return { project: raw.project || null, cur: raw.cur || null };
}

/** 把一个行为定义变成一条可推进的 thread 记录。 */
function makeThread(b, now, extra = {}) {
  return {
    key: b.key, trait: b.trait, span: Number(b.span) || 1, units: b.units,
    stages: b.stages, thoughts: b.thoughts, yields: b.yields, leads: b.leads, why: b.why,
    hours: b.hours,                      // 存时段：判断"她此刻是否正在做这件事"
    gap: Number(b.gap) || 0,             // 冷却天数（做过的短期内不再做）
    asleep: !!b.asleep, fallback: !!b.fallback,
    startedAt: now, startDay: dayKey(now), tickMs: tickMsFor(b),
    stage: 0, stageAt: now, lastAt: now, doneAt: 0,
    ...extra
  };
}

/** 确保她有正在做的事；没有就按"推导"选一件。 */
function ensureThread(name, now) {
  const all = readAll();
  const st = normState(all[name]);
  const pool = BEHAVIORS[name] || [];
  const vibe = readVibe();
  const hour = new Date(now).getHours();
  const sleep = sleepWindow(name, hour);
  const recentKeys = Array.isArray(all.__recent?.[name]) ? all.__recent[name] : [];
  // 「这件事上次是什么时候做的」——冷却用（见 scoreBehavior 里的 gap）
  const lastDone = (all.__lastDone && all.__lastDone[name]) || {};
  let dirty = false;

  // ── ① 推进长期项目（先推进，再决定此刻做什么）──
  if (st.project && st.project.key && !st.project.doneAt) {
    const p = st.project;
    const span = Number(p.span) || 1;
    const stage = stageFor(p, now);
    // ⚠ 只在她**做这件事的时段**里推进。
    //   旧写法在跨天那一刻（午夜）就把 stage 推到 span、标 doneAt，
    //   于是所有"做完了"都发生在 00:00 —— 她那时在睡觉。
    //   真人是在手上的活收尾那一刻完成的，不是午夜钟声一响。
    const inWindow = !Array.isArray(p.hours) || !p.hours.length || inHours(p.hours, hour);
    if (inWindow) {
      if (stage >= span) {
        st.project = { ...p, stage: span, doneAt: now };
        dirty = true;
        settleYields(p, now);                     // 做完真的改变她
      } else if (stage !== Number(p.stage || 0)) {
        st.project = { ...p, stage, stageAt: now };
        dirty = true;
      }
    }
  }
  // 项目做完 → 空窗过后收起来（这段时间她不会立刻开新项目）
  if (st.project && st.project.doneAt && now - st.project.doneAt > QUIET_MS) {
    st.project = null;
    dirty = true;
  }

  // ── ② 睡眠覆盖：这个点该睡就先睡，项目原样留着 ──
  if (sleep) {
    const c = st.cur;
    if (!(c && c.asleep)) {
      st.cur = makeThread(sleep, now, { asleep: true, justWoke: 0 });
      dirty = true;
    }
    if (dirty) { all[name] = st; writeAll(all); }
    return { thread: st.cur, project: st.project, all, st };
  }

  // ── ③ 醒来了：记一下"刚醒"，让提示词知道她还没完全清醒 ──
  if (st.cur && st.cur.asleep) {
    st.cur = { ...st.cur, asleep: false, doneAt: now, justWoke: now };
    dirty = true;
  }

  // ── ④ 此刻这一小段还活着 → 继续 ──
  if (st.cur && st.cur.key && !st.cur.doneAt && !st.cur.asleep) {
    // ⚠ 「正在做项目」这一小段和项目本身的进度**不是一回事**。
    //   项目按天推进（见 stageFor 的 span>1 分支），可她不会一整天不动地方。
    //   旧写法让 cur 直接挂项目、tickMs 取一天，于是她 9 点坐下绣手帕，
    //   直到夜里 23 点才"做完这一段"——中间不吃午饭、不收拾、不跟人说话。
    //   实测第 1 天：08 买菜 → 09 绣手帕 → 直接跳到 23 点睡觉。
    //   真实的她是：弄两针，手酸了就起来倒水做饭，晚上再接着弄两针。
    if (st.cur.isProject) {
      // 这一段的进度**不归它管**（归 project，① 里已推进）。
      // 它只负责"她在这个位置坐了多久"——坐满 1~3 小时就起身去做别的。
      const sitMs = Math.max(1, Math.min(3, Number(st.cur.takes) || 2)) * 3600000;
      const sitAt = Number(st.cur.sitAt) || Number(st.cur.lastAt) || now;
      if (now - sitAt < sitMs) {
        // ⚠ 这里必须把 ① 里推进的进度落盘。
        //   漏了这一步会造成：内存里 stage 已经到 span、doneAt 也设了，
        //   readUrge 当场判"做完了"，可文件里还停在上一格 → 下次又"做完"一次。
        //   实测：10/14 23 时发一次 done，10/15 10 时又发一次，同一个拼模型。
        if (dirty) { all[name] = st; writeAll(all); }
        return { thread: st.cur, project: st.project, all, st };
      }
      st.cur = { ...st.cur, doneAt: now, lastAt: now };
      dirty = true;
      // 不 return：让她接着选下一小段（可能又回去弄两针，也可能去做饭）
    } else {
      const span = Number(st.cur.span) || 1;
      const stage = stageFor(st.cur, now);
      if (stage < span) {
        if (stage !== Number(st.cur.stage || 0)) {
          st.cur = { ...st.cur, stage, stageAt: now, lastAt: now };
          dirty = true;
        }
        if (dirty) { all[name] = st; writeAll(all); }
        return { thread: st.cur, project: st.project, all, st };
      }
      st.cur = { ...st.cur, stage: span, doneAt: now, lastAt: now };
      dirty = true;
    }
  }

  // ── ⑤ 该开新的项目了？ ──
  // ⚠ 项目用**独立的** __recentProject，不跟短事共用 __recent。
  //   共用时：短事每几小时就写一次 recent，项目刚做完立刻被挤出 6 条窗口，
  //   重复惩罚完全失效 → 40 天推演里连着 4 轮都是「绣手帕」。
  //
  // ⚠ 开新项目有**两个前提**，缺一个就宁可不做（手上空着也是日子）：
  //   a. 得是白天。真实的人不会在 22:00 决定开始一件要做五天的绣活——
  //      可旧逻辑是"空窗一到期就开"，而 QUIET_MS 的空窗常常正好结束在深夜，
  //      那时全池只剩「拼拼图」（21-23）在时段内，于是连着五轮都是它。
  //   b. 此刻至少有两件事可挑。只剩一个候选时"选择"等于抽签，没有推导可言。
  if (!st.project && hour >= PROJECT_START_HOUR && hour < PROJECT_LAST_HOUR) {
    const longPool = pool.filter((b) => !b.asleep && (Number(b.span) || 1) > 1);
    const projRecent = Array.isArray(all.__recentProject?.[name]) ? all.__recentProject[name] : [];
    const scored = [];
    for (const b of longPool) {
      const sc = scoreBehavior(b, {
        traits: TRAITS[name], vibe, hour, current: null, recentKeys: projRecent,
        leadsFrom: [], lastDone, now, ignoreHours: true
      });
      if (sc != null) scored.push({ b, score: sc });
    }
    if (scored.length >= 2) {
      const picked = weightedPick(scored, daySeed(name, now) + 7919);
      if (picked) {
        st.project = makeThread(picked.b, now);
        all.__recentProject = { ...(all.__recentProject || {}), [name]: [picked.b.key, ...projRecent].slice(0, 4) };
        dirty = true;
      }
    }
  }

  // ── ⑥ 选此刻这一小段 ──
  // 候选 = 所有 span=1 的行为 + 「接着做项目」（如果项目还在、时段对、身体允许）
  const shortPool = pool.filter((b) => !b.asleep && (Number(b.span) || 1) === 1);

  /**
   * 收一遍候选。relaxGap=true 时把"还在冷却期"的事也放进来（分数打折）。
   * 分两遍跑：先按规矩来；规矩下来只剩兜底（或者干脆没有），再放宽。
   * 这样"买菜三天一次"这种节奏保得住，又不会让她 9 点真的无事可做。
   */
  function collect(relaxGap) {
    const list = [];
    for (const b of shortPool) {
      const sc = scoreBehavior(b, { traits: TRAITS[name], vibe, hour, current: null, recentKeys, leadsFrom: [], lastDone, now, relaxGap });
      if (sc != null) list.push({ b, score: sc });
    }
    if (st.project && !st.project.doneAt) {
      const def = pool.find((b) => b.key === st.project.key);
      if (def) {
        const sc = scoreBehavior(def, {
          traits: TRAITS[name], vibe, hour, current: st.project, recentKeys, leadsFrom: [], lastDone, now, relaxGap
        });
        if (sc != null) list.push({ b: def, score: sc, isProject: true });
      }
    }
    return list;
  }

  let cands = collect(false);
  // 严格档下只剩兜底（或什么都没有）→ 放宽冷却再收一遍
  if (!cands.some((x) => !x.b.fallback)) {
    const wide = collect(true);
    if (wide.some((x) => !x.b.fallback)) cands = wide;
  }

  if (!cands.length) {
    if (dirty) { all[name] = st; writeAll(all); }
    return { thread: st.cur || null, project: st.project, all, st };
  }

  // ── ROUTINE-FIRST：到点了就得吃饭，这不是选项 ──
  // 日常骨架（起来收拾/做饭吃/午后发懒）和"手边小事"不是同一类东西：
  //   小事是"闲着可以干"，日常是"到点了就得干"。
  // 不加这一条，11:00 时「做饭吃」(0.95) 会和「买菜」(0.95)、「绣手帕」(0.85+2.2 惯性)
  // 平起平坐地抽——于是她会在饭点饿着肚子绣花，一天吃不上饭。
  // 用 ×4 而不是硬覆盖：忙起来真的会晚点吃，那是真的，但不是常态。
  for (const x of cands) if (x.b.routine) x.score *= 4;

  // FALLBACK-DAMP：兜底行为（歇着/发呆/摊着刷手机）只要还有正事能做就几乎不选。
  const hasReal = cands.some((x) => !x.b.fallback);
  if (hasReal) for (const x of cands) if (x.b.fallback) x.score *= 0.12;

  const picked = weightedPick(cands, daySeed(name, now));
  if (!picked) {
    if (dirty) { all[name] = st; writeAll(all); }
    return { thread: st.cur || null, project: st.project, all, st };
  }

  if (picked.isProject) {
    // 接着做项目：不重置 startedAt（进度要连续），只记"这一次坐下来了"。
    st.cur = {
      ...st.project,
      isProject: true, doneAt: 0,
      sitAt: now, lastAt: now,
      takes: Number(picked.b.takes) || 0,
      justWoke: st.cur?.justWoke || 0
    };
  } else {
    st.cur = makeThread(picked.b, now, { justWoke: st.cur?.justWoke || 0 });
    const rec = Array.isArray(all.__recent?.[name]) ? all.__recent[name] : [];
    all.__recent = { ...(all.__recent || {}), [name]: [picked.b.key, ...rec].slice(0, 6) };
    // 记「这件事什么时候做的」——下次的冷却从这一刻算起（见 scoreBehavior 的 gap）。
    all.__lastDone = { ...(all.__lastDone || {}), [name]: { ...lastDone, [picked.b.key]: now } };
  }
  all[name] = st;
  writeAll(all);
  return { thread: st.cur, project: st.project, all, st };
}

/* ────────────────────────────────────────────────────────────────────────
 * 六、出口
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * 她此刻有没有"想跟他说句话"的由头。
 *
 * **没由头就返回 null** —— 她这一轮不开，不是失职，是在过自己的日子。
 * 一天不找你也正常。
 *
 * 由头只来自**日子本身**（不是时钟）：
 *   · done     —— 刚做完一件事（最强的"想给你看"）
 *   · progress —— 今天有了新进展（想说说）
 *   · 都没有   —— null
 *
 * ⚠️ 本函数**幂等**：反复调用结果一样，不会"读一次就消耗掉"。
 *    真开口之后由调用方 markUrgeUsed() 记账，同一个由头不会说第二遍。
 *
 * @returns {{kind:string, thread:object, hint:string}|null}
 */
export function readUrge(name, now = Date.now()) {
  try {
    const { thread, project } = ensureThread(name, now);

    // 睡着的时候不会有"想跟他说句话"的由头。人睡着了不会发消息。
    if (thread && thread.asleep) return null;

    // 由头只从**项目**来，不从"此刻这一小段"来。
    //   「我在吃面」不是想跟你说的事；「绣到第三片了」才是。
    //   日常那点事（吃饭、收拾、发呆）本来就不该变成主动消息——那正是旧版
    //   3 天 17 次全在报「汤还温着」的病根。
    const t = project;
    if (!t || !t.key) return null;

    const stage = Number(t.stage) || 0;
    const span = Number(t.span) || 1;
    const stageText = (t.stages || [])[Math.min(stage, (t.stages || []).length - 1)] || '';
    const thought = (t.thoughts || [])[Math.min(stage, (t.thoughts || []).length - 1)] || '';
    const hour = new Date(now).getHours();

    // ① 刚做完 → 最强。做完 8 小时内有效，说过一次就不再提。
    //    ⚠ 这里**不加时段过滤**：做完的那一刻往往已经过了它自己的时段
    //      （绣到收尾都晚上十点了），过滤会把 done 全吃掉——实测 16 次变 0 次。
    //      睡着的情况在函数开头已经挡掉了（asleep 直接 return null）。
    if (t.doneAt && now - t.doneAt < DONE_WINDOW_MS) {
      if (Number(t.toldDoneAt) === Number(t.doneAt)) return null;
      return {
        kind: 'done', thread: t,
        hint: `「${t.key}」今天做完了（${stageText}）。${t.why ? `（当初做它是因为：${t.why}）` : ''}`
      };
    }

    // ② 今天有进展 → 但**进展不等于想说**，而且必须落在她真的在做这件事的时候。
    //    ⚠ 之前的错：stage 一推进就想说，而她每天 8 点醒 → 所有开口都卡在 08:00。
    //       "每天 8 点准时汇报进度"是最假的规律，比不开口还假。
    //    三道门：
    //      a. 此刻正是她这一格"想起来要说"的那个钟点（每格不同，见 tellHourFor）
    //      b. 分享欲够（心情好 / 攒久了）
    //      c. 这一格本身"值得说"——5 天的事不是每天都有新鲜的可讲
    const at = Number(t.stageAt) || 0;
    if (stage > 0 && at && now - at < PROGRESS_WINDOW_MS) {
      if (Number(t.toldStageAt) === at) return null;
      if (hour !== tellHourFor(name, t)) return null;
      if (!stageWorthTelling(name, t, now)) return null;
      if (!wantToTell(name, now)) return null;
      return {
        kind: 'progress', thread: t,
        hint: `「${t.key}」今天做到第 ${stage}/${span} ${t.units || '步'}：${stageText}。${thought ? `做的时候你想到：${thought}。` : ''}`
      };
    }

    // ③ 没进展 → 没由头
    return null;
  } catch {
    return null;
  }
}

/**
 * 这一格值不值得说。
 *
 * 「每天推进一格 → 每天汇报一次」是最机械的。真实的她：绣到第三片那天可能
 * 什么都不想说（就是两针而已），收尾那天才特别想给人看。
 *
 * 用 (项目名 + stage) 派生一个稳定的 0~1，只有低于阈值才"这一格有话讲"。
 * 稳定 = 同一个 stage 反复问结果一致（不会一会儿想说一会儿不想）。
 * 这不是抽签：**做什么是推导的，想不想说才是心情的**。
 */
const TELL_STAGE_THRESHOLD = 0.42;
function hashOf(s) {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 100000;
  return h;
}
function stageWorthTelling(name, t, now) {
  const s = `${name}:${t.key}:${t.startDay || ''}:${Number(t.stage) || 0}`;
  return (hashOf(s) % 1000) / 1000 < TELL_STAGE_THRESHOLD;
}

/**
 * 这一格她"想起来要说"的钟点。
 *
 * 之前所有开口都卡在时段起点（绣手帕 9 点开始 → 每天 9 点说），
 * 一眼就是假的。真实的她：今天上午想到，明天晚饭后想到。
 *
 * 从 (项目 + 这一天) 派生一个落在她时段内的钟点——稳定（同一天同一格问多少次都一样，
 * 幂等），但每格不同（不会天天同一个点）。
 */
function tellHourFor(name, t) {
  const s = `${name}:${t.key}:${t.startDay || ''}:${Number(t.stage) || 0}:hour`;
  const hs = Array.isArray(t.hours) && t.hours.length ? t.hours : null;
  if (!hs) return 12 + (hashOf(s) % 8);
  const flat = [];
  for (const [a, b] of hs) {
    const len = b > a ? b - a : 24 - a + b;
    for (let i = 0; i < len; i += 1) flat.push((a + i) % 24);
  }
  if (!flat.length) return 12;
  return flat[hashOf(s) % flat.length];
}

/**
 * 分享欲：这件事的进展，她此刻想不想说。
 *
 * 不说的理由比说的理由多——这才对。一整天不找你也正常。
 *   · 心情好/兴奋 → 想分享
 *   · 好久没跟他说话了（≥ 18h）→ 攒了点话
 *   · 刚说过（< 6h）→ 不说了，没什么新鲜的
 *   · 心情差、很累 → 自己待着
 */
const TELL_COOLDOWN_MS = 6 * 3600 * 1000;      // 刚说过就别再说
const TELL_HUNGRY_MS = 18 * 3600 * 1000;       // 太久没说话，攒出话来了
function wantToTell(name, now) {
  try {
    const all = readAll();
    const last = Number(all.__lastOpen?.[name]) || 0;
    const gap = last ? now - last : TELL_HUNGRY_MS;   // 从没说过 = 已经攒够了
    const v = readVibe();
    if (last && gap < TELL_COOLDOWN_MS) return false;
    if (v.fatigue >= 78) return false;                       // 累得不想说话
    if (v.sad >= 50 && v.happy < 40) return false;           // 低落时自己待着
    if (v.happy >= 55 || v.excited >= 45) return true;       // 心情好，想分享
    if (gap >= TELL_HUNGRY_MS) return true;                  // 攒久了，想说
    return false;                                            // 其余：自己消化
  } catch { return false; }
}

/**
 * 记账：这个由头她真的说出口了。下次不再提同一件。
 * 调用方（门卫）在**唤醒之后**调；唤醒失败/跳过就别调。
 */
export function markUrgeUsed(name, now = Date.now()) {
  try {
    const all = readAll();
    const st = normState(all[name]);
    const t = st.project;
    // 记"上次开口时间"：分享欲的门槛要用它（刚说完 6 小时内不会再想开口）。
    all.__lastOpen = { ...(all.__lastOpen || {}), [name]: now };
    if (!t || !t.key) { writeAll(all); return false; }
    if (t.doneAt && now - t.doneAt < DONE_WINDOW_MS) {
      st.project = { ...t, toldDoneAt: Number(t.doneAt) };
    } else if (t.stageAt) {
      st.project = { ...t, toldStageAt: Number(t.stageAt) };
    }
    all[name] = st;
    return writeAll(all);
  } catch { return false; }
}

/**
 * 她的日子注入块（普通回复轮也用）。
 * 他问"在干嘛"时，她得答得出来，而且要**有连续感**（这件事做了好几天了）。
 *
 * opts.skipCurrent（LIFE-SELF-CONFLICT，2026-10-29）：self-state 已经有明确的"正在做"
 * 状态（洗澡/做饭…）时，不要再把 life-thread 的【你此刻】一起塞进去——两套系统各说
 * 各的，实测同一份提示词里同时出现「你正在洗澡」和「你此刻 煮点东西：煮了碗面」，
 * 她只能挑一个演，另一个变成"我刚才到底在干嘛"的噪声。项目（跨天的那件事）不受影响，
 * 因为它回答的是另一个问题（这几天在做什么）。
 */
export function lifeThreadBlock(name, now = Date.now(), opts = {}) {
  try {
    const { thread, project } = ensureThread(name, now);
    const lines = [];

    // 睡着：不是"手头的事"，是他这个点找过来时她的真实状态。
    if (thread && thread.asleep) {
      const st = (thread.stages || [])[0] || '睡了';
      return `【你现在】这个点你已经睡下了（${st}）。他要是这时候找你，你是被吵醒的——回得慢、话短、有点迷糊，是正常的。别装作精神很好。`;
    }

    // 刚睡醒（2 小时内）：说话比平时慢半拍，这比"她在绣手帕"更真实。
    if (thread && thread.justWoke && now - thread.justWoke < 2 * 3600 * 1000) {
      lines.push('【你刚醒】你刚睡醒没多久，脑子还钝着，说话会比平时慢半拍、短一些。别一上来就精神抖擞。');
    }

    // ① 手上的项目（跨天的，这是"她想跟你说的事"）
    if (project && project.key) {
      const stage = Number(project.stage) || 0;
      const span = Number(project.span) || 1;
      const done = !!project.doneAt;
      const stageText = (project.stages || [])[Math.min(stage, (project.stages || []).length - 1)] || '';
      const days = project.startedAt
        ? dayDiff(project.startDay || dayKey(project.startedAt), dayKey(now)) + 1
        : 1;
      lines.push(`【你手头的事】${project.key}${done ? '（做完了）' : `（第 ${stage}/${span} ${project.units || '步'}）`}：${stageText}`);
      if (!done && days > 1) {
        lines.push(`（这件事你已经做了 ${days} 天了，中间停过、也接着做过——聊起来要有"之前做过一截"的连续感，别说成今天刚开始）`);
      }
      if (project.why) lines.push(`（当初想做它，是因为${project.why}）`);
    }

    // ② 此刻在做什么（短事：吃饭/收拾/发呆/或者正在做项目）
    //     ⚠ 这一层**只供上下文**，不是"她有事要说"。
    //     和 self-state 的 busy 撞车时（skipCurrent）让位——见函数头注释。
    if (thread && thread.key && !thread.isProject && !opts.skipCurrent) {
      const st = (thread.stages || [])[Math.min(Number(thread.stage) || 0, (thread.stages || []).length - 1)] || '';
      lines.push(`【你此刻】${thread.key}：${st}`);
      lines.push('（这只是你手边正在做的事，不用主动汇报它。他问起再答。）');
    }

    return lines.length ? lines.join('\n') : null;
  } catch {
    return null;
  }
}

/** 调试/重置。 */
export function resetThread(name) {
  const all = readAll();
  if (name) {
    delete all[name];
    if (all.__recent) delete all.__recent[name];
    if (all.__recentProject) delete all.__recentProject[name];
    if (all.__lastDone) delete all.__lastDone[name];
    if (all.__lastOpen) delete all.__lastOpen[name];
  }
  else for (const k of Object.keys(all)) delete all[k];
  writeAll(all);
  return true;
}

export const LIFE_BEHAVIORS = BEHAVIORS;
export const LIFE_TRAITS = TRAITS;
export const LIFE_ROUTINE = ROUTINE;
/** 调试用：让验证脚本能直接算「此刻各行为的分数与理由」，不必猜。 */
export const _scoreBehavior = scoreBehavior;
export const _inHours = inHours;
export const _tickMsFor = tickMsFor;
export const _sleepWindow = sleepWindow;
