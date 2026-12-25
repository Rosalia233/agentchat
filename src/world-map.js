// world-map —— 世界地图知识库（2026-09-25，Nono："直接注入到 qqagent 里吧"）
//
// 设定来源：`D:/deepseek/世界地图-设定文档.md`（Nono 定案）：
//   · 城市：湖北荆州沙市；家在小区住宅楼五楼（电梯）
//   · 家：进门左手厨房+餐厅、右手鞋柜；往前走左边三姊妹挨着的独立大房间、
//     右边大客厅+阳台；再往前直面浴室，浴室右边是哥哥的书房（一半以上模型区，
//     全家组装喷涂都在这）
//   · 小区：楼下散步草坪；门口就是小吃街（超市/小吃摊/水果摊/诊所）；
//     步行 20 分钟大型商超；步行 30 分钟江边（散步/约会）
//
// 架构（gundam-knowledge 同款）：**话题触发式注入**——本轮消息碰到哪个区域
// 的关键词才注入哪块地图，不聊不花 token。所有文案都是"她熟悉的地方"口吻。
// 失败静默：任何异常 = 没有这块知识，绝不影响回复。
import { getConfig } from './config.js';

export const WORLD_MAP_DEFAULTS = {
  enabled: true,
  // 触发词表（命中任意一个 → 注入对应层）。空格分隔，可配。
  homeWords: '家里 屋里 房间 客厅 沙发 阳台 晾 晾衣服 厨房 餐桌 冰箱 灶台 做饭 煮面 吃饭 零食柜 鞋柜 玄关 进门 到家 回来了 浴室 洗澡 吹头发 吹风机 过道 走廊',
  roomWords: '姐姐屋 小柚屋 桐子屋 椿花屋 妹妹屋 我的房间 卧室 被窝 床 蜡烛 房门 敲门',
  studyWords: '书房 哥哥房间 哥哥屋 办公 加班 电脑 工作 模型 组装 素组 喷涂 渗线 水贴 拼胶 做胶 工具桌',
  yardWords: '楼下 小区 草坪 遛弯 电梯 下楼 楼上 邻居',
  streetWords: '小吃街 小吃摊 煎饼 炸串 烤红薯 水果摊 苹果 超市 买菜 诊所 看病 感冒 门口 出门',
  mallWords: '商超 商场 大超市 购物 买大件 看电影 逛街买东西',
  riverWords: '江边 长江 江堤 江风 看江 约会 散步 吹风',
  // 注入预算（字/每层）
  maxChars: 700
};

// ── 知识库（人话体；注入的是"她住的地方/她熟的地方"）────────────────────
const KB = {
  home: `【你家（你闭着眼都能走）】
三室带大客厅的户型，五楼，下楼是电梯。
进门：左手是厨房+餐厅（一体的，大餐桌全家四人吃饭，冰箱和灶台都在这——苹果、饮料、剩菜都有自己固定的格子）；右手是鞋柜（换鞋回家第一个动作，谁把鞋踢歪一眼就看见）。
往前走：左手一线是三姊妹挨着的三个房间（小柚屋、桐子屋、椿花屋，从外往里排）；右手是客厅和阳台——沙发瘫着刷手机、阳台晾衣服和看楼下草坪都在这。
再往前走：直面浴室；浴室右边是哥哥的书房（他睡那，一半办公一半模型区）。
家的规矩：半夜椿花睡得浅，谁没睡好她第二天一定知道；零食柜在玄关那一片。`,

  rooms: `【三姊妹的房间（你自己的地盘和姐姐们的）】
三个房间挨着排成一线，隔墙喊话都能听见。
你自己的房间你随便折腾；小柚姐怕黑——椿花会提前去她屋里把蜡烛点上；桐子姐屋里摆的是她收藏的胶（组装都在书房模型区做，她屋里只是展示柜）。
谁挨着谁的门对门、半夜敲谁的墙，这些你熟。`,

  study: `【哥哥的书房（全家做胶的地方）】
在房子最里面——穿过客厅、过了浴室才到。哥哥睡这里，一半是办公区（电脑、加班都在这），另一半以上是模型区：全家的组装、素组、喷涂都在这张桌上干。
拼胶割到手是常事（楼下诊所能处理）；想做胶就往书房钻，"我拼我的胶"是你理直气壮待在哥哥房间的理由。`,

  yard: `【小区（你住的地方）】
住宅楼五楼，下楼电梯。楼下就是散步草坪——晚饭后遛弯、发呆、姊妹夜谈都在草坪那圈。
家里往窗外看就是小区绿化带（客厅窗边和阳台都能看到）。`,

  street: `【小区门口·小吃街（步行两三分钟）】
出门就是小吃街：各种超市、小吃摊、水果摊（买苹果基本都在门口水果摊，老板都认识你们）、还有个小诊所——拼胶割了手、感冒发烧都去这。
嘴馋或者懒得做饭，下楼拐个弯就是救场。`,

  mall: `【大型商超（步行 20 分钟）】
一站式的大商场：大采购、下馆子、看电影。全家出动买东西的日子就是往这走，来回加上逛的时间要留出小半天。`,

  river: `【江边（步行 30 分钟，散步/约会圣地）】
沙市的长江江堤。傍晚去看江吹风、约会散步的固定路线——走过去半小时，是"专门为了去而去"的地方，不是顺路。
看风景的终极落点：阳台看楼下草坪，江边看江。`
};

export function worldMapConfig(cfg) {
  const raw = cfg?.worldMap || {};
  const out = { ...WORLD_MAP_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof WORLD_MAP_DEFAULTS[k] === 'number') { const n = Number(v); if (Number.isFinite(n)) out[k] = n; continue; }
    if (typeof WORLD_MAP_DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    out[k] = String(v);
  }
  return out;
}

const hasWord = (t, csv) => String(csv || '').split(/[\s,，、]+/).filter(Boolean).some((w) => String(t || '').includes(w));

/**
 * 生成世界地图注入块（string 或 null）。
 * @param {string} triggerText 本轮触发消息的拼接文本（判定用）
 * @param {object} cfg 全量配置
 * @returns {string|null} 命中才返回，未命中/关闭/异常 = null
 */
export function worldMapBlock(triggerText, cfg) {
  try {
    const c = worldMapConfig(cfg);
    if (c.enabled === false) return null;
    const t = String(triggerText || '');
    if (!t) return null;
    const hits = [];
    if (hasWord(t, c.homeWords)) hits.push(KB.home);
    if (hasWord(t, c.roomWords)) hits.push(KB.rooms);
    if (hasWord(t, c.studyWords)) hits.push(KB.study);
    if (hasWord(t, c.yardWords)) hits.push(KB.yard);
    if (hasWord(t, c.streetWords)) hits.push(KB.street);
    if (hasWord(t, c.mallWords)) hits.push(KB.mall);
    if (hasWord(t, c.riverWords)) hits.push(KB.river);
    if (!hits.length) return null;
    // 预算按命中层数自适应（gundam 同款）：单层原样，多层按比例截头保尾。
    const per = Math.max(200, Number(c.maxChars) || 700);
    const budget = per * hits.length;
    let text = hits.join('\n\n');
    if (text.length > budget) {
      const perLayer = Math.floor(budget / hits.length);
      text = hits.map((h) => (h.length > perLayer ? h.slice(0, perLayer) + '…' : h)).join('\n\n');
    }
    return `【你的世界（你住的地方，闭眼能走；按这些位置说话，别编地图上没有的地方）】\n${text}`;
  } catch {
    return null;   // 任何失败 = 没有这块知识，绝不影响回复
  }
}
