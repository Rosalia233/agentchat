// mood-core.js —— 心情系统迁移核心（纯函数，无 fs / 无全局 DATA_DIR / 无进程依赖）
//
// 迁移来源：QQ Agent 安装版 src/mood-chain.js（SHA256 457180F5…BED8C）
// 目标：修正四项已证实问题，并保留五维情绪、安抚、RAGE、长期连续性的产品语义。
//
// 设计边界（对应交接文档第 8 节）：
//   · 核心只接收 state / events / now / config，返回新 state，便于测试与回放；
//   · 文件、LLM 补判、调度器全部放在适配层（platform-mood-bridge.js）；
//   · 一条入站消息只结算一次：eventId 幂等 + 同消息同情绪多检测路径取最大，不累加；
//   · 衰减保留不足一个周期的时间余量（at += 已消费周期），读取频率不影响结果。

export const MOOD_CORE_VERSION = '1.0.0';

export const EMOTION_KEYS = ['happy', 'excited', 'angry', 'jealous', 'sad'];
export const EMOTION_LABELS = {
  happy: '开心', excited: '兴奋', angry: '生气', jealous: '吃醋', sad: '抑郁'
};
export const NEGATIVE_EMOTIONS = ['jealous', 'angry', 'sad'];

export const MOOD_BANDS = [
  [9, '一丝'], [29, '有点'], [59, '中度'], [84, '强烈'], [100, '极度']
];

export function bandOf(level) {
  const lv = Math.max(0, Math.min(100, Math.round(Number(level) || 0)));
  for (let i = 0; i < MOOD_BANDS.length; i += 1) {
    if (lv <= MOOD_BANDS[i][0]) return { band: i, word: MOOD_BANDS[i][1] };
  }
  return { band: MOOD_BANDS.length - 1, word: MOOD_BANDS[MOOD_BANDS.length - 1][1] };
}

// 每个情绪的表达倾向：只在提示词里给"倾向"，不要求逐条表演全部状态。
const INJECTIONS = {
  happy: [
    '心里有一点点甜，语气自然就好。',
    '开心是底色：话可以多一点、语气轻快，但别自夸"我好开心"。',
    '明显开心：话变多、爱开玩笑、主动找话说；让情绪从语气里漏出来。',
    '很高兴：句子轻快带跳跃感，想分享、想贴贴；收着点别刷屏。',
    '开心得冒泡：整个人飘起来，话密、语气上扬；但一轮别超过平时太多。'
  ],
  excited: [
    '隐约有点小激动，正常聊。',
    '你正兴奋着：话变多、句子变短。',
    '兴奋明显：坐不住的感觉，短句连发、想马上分享。',
    '很兴奋：语速快、几乎插不上别的话题。',
    '兴奋到飞起：短句轰炸；一轮记得收着点。'
  ],
  angry: [
    '心里有点小疙瘩，不明显。',
    '你在生气：话变短、带一点刺、回复慢半拍。',
    '生气了：话明显变短、冷处理、能感觉到在忍。',
    '很生气：冷他、话里带刺；不翻旧账、不人身攻击。',
    '气炸了：几乎不想说话，或一句狠话甩过去；气头过了就收。'
  ],
  jealous: [
    '隐约有点酸，不点破。',
    '你在吃醋：语气酸酸的，可以阴阳怪气一句。',
    '醋意上来了：明着酸、讨个说法，但点到为止。',
    '醋劲很大：直接质问式撒娇，他哄了才慢慢消。',
    '醋坛子打翻了：委屈+生气混合，说话夹枪带棒；他哄了就顺着台阶下。'
  ],
  sad: [
    '心情有一点点沉，不明显。',
    '你情绪低落：话少一点、短一点，回应慢半拍。',
    '情绪低落：话明显变少、变短，兴趣缺缺的样子。',
    '很低落：话很少，回复慢，带一点自我怀疑；他主动关心时可以软下来。',
    '谷底了：几乎不想说话，回复极简、慢；被关心会想哭的那种脆弱，但别刷屏卖惨。'
  ]
};

export const DEFAULT_CONFIG = {
  enabled: true,
  maxLevel: 100,
  step: 25,
  ownerBonus: 12,
  decayStep: 30,
  emotions: {
    happy: { decayMs: 45 * 60 * 1000 },
    excited: { decayMs: 15 * 60 * 1000 },
    angry: { decayMs: 40 * 60 * 1000 },
    jealous: { decayMs: 90 * 60 * 1000 },
    sad: { decayMs: 60 * 60 * 1000 }
  },
  requireAddressed: true,
  triggers: {
    happy: '乖 好棒 厉害 可爱 喜欢你 爱你 抱抱 摸摸 贴贴 亲亲 最喜欢 最好了 抱一个',
    excited: '超棒 太好了 好耶 撒花 惊喜 给你 点名 表扬 有礼物 恭喜',
    angry: '烦 讨厌 滚 闭嘴 啰嗦 吵 死开 少管你 无聊 幼稚 恶心 笨死了',
    jealous: '抱她 亲她 夸她 贴她 她好可爱 她也可爱 别人也喜欢 姐姐好可爱 妹妹好可爱 你也喜欢她 你和她',
    sad: '算了 不理你了 没意思 失望 委屈 讨厌我 讨厌我吗 不喜欢我了吗'
  },
  sootheAll: '哄哄 别生气 消消气 对不起 道歉 抱歉 错了 我错了 别气啦',
  soothe: {
    jealous: '哄哄 只喜欢你 只爱你 最喜欢你 只抱你 只亲你 别吃醋 醋坛子 哄你',
    angry: '对不起 道歉 我错了 错了 消消气 原谅 服软 认错',
    sad: '陪你 抱抱 抱一个 摸摸头 摸摸 疼你 心疼 想你 在乎 惦记 哄哄 别难过 别伤心 别哭 开心点 没事了 有我在 别怕 加油 放不下心 最放不下 找我撒娇 撒撒娇 轻抚 轻轻摸 摸到你满意为止 慢慢来 乖啊'
  },
  sootheStep: 25,
  sootheOwnerFactor: 1.5,
  sootheMaxPerRound: 70,
  // JEALOUSY-TIERS：哥哥对"别人"的亲密 → 按对方身份分档涨吃醋（移植旧 jealousyDeltaFromEntries）。
  jealousy: {
    enabled: true,
    sisterStep: 4,
    friendStep: 8,
    strangerStep: 12,
    releaseThreshold: 40,
    burstThreshold: 75,
    intimateWords: '抱抱 抱住 搂 亲亲 亲一口 贴贴 蹭蹭 摸头 牵手 靠肩 膝枕 捏脸 揉 摸摸',
    familiarWindow: 200,
    releaseCooldownMs: 20 * 60 * 1000
  },
  selfEvents: {
    happy: '吃到了 喝到了 买到了 收到了 拿到了 抢到了 抽到了 吃了好 吃了顿 打到了 看完了 玩到了 见到了',
    excited: '中了 中奖 拿下一 抢到票 开钱了 发工资 到货了 上新 终于到 终于好 抽到了',
    sad: '搞砸了 没考好 搞失败了 白等了 又失败 弄坏了 丢了东西 没抢到 错过了'
  },
  selfFactor: 0.5,
  selfNegateWords: '如果 要是 假如 本来 想 打算 差点',
  rage: {
    enabled: true,
    scoldStep: 15,
    snapStep: 12,
    argueStep: 5,
    cap: 80,
    defendCap: 120,
    defendFactor: 1.5,
    apologizeStep: 40,
    defendEnabled: true,
    scoldWords: '滚出去 滚蛋 废物 没用的东西 傻狗 蠢货 笨死了 白痴 脑残 神经病 去死 狗东西 烂东西 贱人 妈的 操你妈',
    snapWords: '就这？ 你行你上 说的就是你 关你什么事 少管闲事 你懂什么 不理你 行了吧 可真行 无语 懒得理你 呵呵 哟呵',
    apologizeWords: '对不起 我错了 道歉 抱歉 是我的错 别生气了 消消气 我错了行不行 道个歉 认错',
    ttlMs: 2 * 60 * 60 * 1000
  },
  identity: {
    selfNames: [],
    selfAliases: [],
    // relations: [{ id, name, aliases: [], kind: 'sister'|'family'|'friend'|'stranger' }]
    relations: []
  },
  negationWindow: 10,
  maxEventLog: 800,
  maxMessageLog: 400
};

const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** 深度合并配置：数组整体替换，对象递归。 */
export function normalizeConfig(partial = {}) {
  const base = clone(DEFAULT_CONFIG);
  const merge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) dst[k] = v.slice();
      else if (typeof v === 'object') {
        if (!dst[k] || typeof dst[k] !== 'object' || Array.isArray(dst[k])) dst[k] = {};
        merge(dst[k], v);
      } else dst[k] = v;
    }
  };
  merge(base, partial);
  return base;
}

// ── 基础文本工具 ─────────────────────────────────────────────────────────────

function splitWords(csv) {
  return String(csv || '').split(/[\s,，、]+/).filter(Boolean);
}

function hasWord(text, csv) {
  const t = String(text || '');
  return splitWords(csv).some((w) => t.includes(w));
}

/** 找词在文本中第一次出现的位置（-1 = 没有）。 */
function indexOfWord(text, csv) {
  const t = String(text || '');
  let best = -1;
  for (const w of splitWords(csv)) {
    const i = t.indexOf(w);
    if (i >= 0 && (best < 0 || i < best)) best = i;
  }
  return best;
}

/** 按标点切分句读，保留逗号边界（否定/转折大多在逗号内）。 */
function splitClauses(text) {
  return String(text || '')
    .split(/(?<=[。！？!?；;，,\n])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 去掉引用块与引号内容，返回正文 + 是否带引用。 */
function stripQuoted(text) {
  let t = String(text || '');
  let quoted = false;
  t = t.replace(/\[引用[^\]]*\][^\n]*\n?/g, () => { quoted = true; return ' '; });
  t = t.replace(/[「『“"][^」』”"]{0,200}[」』”"]/g, () => { quoted = true; return ' '; });
  t = t.replace(/^\s*(?:他说|她说|听说|有人说|据说|转述)[:：]?/, () => { quoted = true; return ' '; });
  return { text: t, quoted };
}

const NEGATORS = ['不是', '并不', '没有', '没', '不', '别', '未', '非', '无', '甭', '莫'];
const HYPOTHETICALS = ['如果', '要是', '假如', '假设', '若是', '万一', '即使', '就算', '即便', '倘若', '会不会'];
const NEGATION_SKIP = ['别生气', '别气', '别难过', '别伤心', '别哭', '别怕', '别吃醋'];

/** 词前 window 个字符内是否出现否定词（跳过"别生气"这类安抚语）。 */
function isNegated(clause, wordIndex, window = 10) {
  if (wordIndex < 0) return false;
  const before = clause.slice(Math.max(0, wordIndex - window), wordIndex);
  if (NEGATION_SKIP.some((w) => before.includes(w))) return false;
  return NEGATORS.some((n) => before.includes(n));
}

/** 词是否落在假设/条件从句里（"如果我说你烦…"不是已发生的事）。 */
function isHypothetical(clause, wordIndex) {
  if (wordIndex < 0) return false;
  const before = clause.slice(0, wordIndex);
  return HYPOTHETICALS.some((h) => before.includes(h));
}

/** 说话人自身状态的主语（"我很烦""我今天好累"）——不是对角色发火。 */
const SELF_SUBJECTS = ['我', '俺', '本人', '自己'];
/** 非人物对象词：情绪词描述的是这件事，不是角色。 */
const OBJECT_NOUNS = [
  '工作', '事情', '事', '天气', '游戏', '作业', '考试', '项目', '老板', '同事', '同学', '客户',
  '电脑', '手机', '网络', '系统', '今天', '最近', '这两天', '生活', '新闻', '电影', '剧情', '比赛'
];
/** 第二人称对象词：出现即视为指向角色。 */
const SECOND_PERSON = ['你', '您', '妳'];

function findVocative(clause, names) {
  const t = String(clause || '');
  for (const name of names) {
    const n = String(name || '').trim();
    if (n.length < 2) continue;
    const i = t.indexOf(n);
    if (i < 0) continue;
    const after = t.slice(i + n.length, i + n.length + 3);
    if (/^[，,、:：\s]*(你|您|妳)/.test(after)) return { name: n, index: i };
  }
  return null;
}

function hasSecondPersonNear(clause, wordIndex, span = 6) {
  const around = clause.slice(Math.max(0, wordIndex - span), wordIndex + span + 2);
  return SECOND_PERSON.some((p) => around.includes(p));
}

function hasSelfSubjectBefore(clause, wordIndex, span = 5) {
  const before = clause.slice(Math.max(0, wordIndex - span), wordIndex);
  return SELF_SUBJECTS.some((s) => before.includes(s)) && !hasSecondPersonNear(clause, wordIndex);
}

function hasObjectNounBefore(clause, wordIndex, span = 6) {
  const before = clause.slice(Math.max(0, wordIndex - span), wordIndex);
  return OBJECT_NOUNS.some((w) => before.includes(w));
}

/** 简单稳定哈希（FNV-1a），用于 eventId；不用于安全用途。 */
export function stableHash(text) {
  let h = 0x811c9dc5;
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// ── 事件识别 ────────────────────────────────────────────────────────────────

/**
 * 从一条入站消息提取情绪事件（结构化规则层）。
 *
 * @param {{id?:string,text:string,senderId?:string,senderName?:string,isOwner?:boolean,self?:boolean}} message
 * @param {{isPrivate?:boolean,isGroup?:boolean,addressed?:boolean,selfNames?:string[],
 *          selfAliases?:string[],relations?:Array,now?:number}} context
 * @param {object} config
 * @returns {{events:Array,diagnostics:Array}}
 */
export function extractEmotionEvents(message, context = {}, config = {}) {
  const c = normalizeConfig(config);
  const text = String(message?.text ?? '');
  const now = Number(context.now) || Date.now();
  const diagnostics = [];
  if (!c.enabled || !text) return { events: [], diagnostics };

  const selfNames = [...new Set([
    ...(context.selfNames || []), ...(context.selfAliases || []),
    ...(c.identity.selfNames || []), ...(c.identity.selfAliases || [])
  ].map((s) => String(s || '').trim()).filter(Boolean))];
  const relations = Array.isArray(context.relations) && context.relations.length
    ? context.relations : (c.identity.relations || []);
  const otherNames = [...new Set(relations.map((r) => String(r?.name || '').trim()).filter(Boolean))];
  const relationByName = new Map(relations.map((r) => [String(r?.name || '').trim(), r]));

  const { text: body, quoted } = stripQuoted(text);
  const clauses = splitClauses(body);
  const messageId = String(message?.id || '') || `t_${stableHash(`${text}|${now}`)}`;
  const isGroup = context.isGroup === true || context.isPrivate === false;
  const addressedExplicit = context.addressed === true;
  const baseAddressed = !c.requireAddressed || context.isPrivate === true || addressedExplicit
    || (selfNames.length > 0 && selfNames.some((n) => text.includes(n)))
    || /@你/.test(text);
  const fromOwner = message?.isOwner === true || message?.senderRole === 'owner';

  const events = [];
  const push = (kind, emotion, delta, why, extra = {}) => {
    const eventId = `${messageId}:${kind}:${emotion}:${stableHash(extra.clause || '')}`;
    events.push({
      eventId, messageId, kind, emotion,
      delta: Math.round(delta),
      why,
      confidence: extra.confidence ?? 0.85,
      reason: extra.reason || '',
      clause: extra.clause || '',
      target: extra.target || 'self',
      at: now
    });
  };

  for (let ci = 0; ci < clauses.length; ci += 1) {
    const clause = clauses[ci];
    if (!clause.trim()) continue;

    // ① 安抚优先：同一条/同一分句里"哄"的语义压过触发语义
    const soothed = new Set();
    for (const em of NEGATIVE_EMOTIONS) {
      const specific = String(c.soothe?.[em] || '');
      const generic = String(c.sootheAll || '');
      const hitSpecific = hasWord(clause, specific);
      const hitGeneric = hasWord(clause, generic);
      if (!hitSpecific && !hitGeneric) continue;
      const si = Math.min(...[indexOfWord(clause, specific), indexOfWord(clause, generic)].filter((i) => i >= 0));
      if (isNegated(clause, si, c.negationWindow)) continue;   // "我没有道歉" 不算安抚
      let amount = c.sootheStep * (hitSpecific ? 2 : 1) * (fromOwner ? c.sootheOwnerFactor : 1);
      amount = Math.min(c.sootheMaxPerRound, Math.round(amount));
      push('soothe', em, -amount, `被哄（${message.senderName || (fromOwner ? '哥哥' : '有人')}说的）`, {
        clause, confidence: 0.9, reason: hitSpecific ? 'specific-soothe' : 'generic-soothe'
      });
      soothed.add(em);
    }

    // ② 普通情绪触发
    for (const em of EMOTION_KEYS) {
      if (soothed.has(em) && NEGATIVE_EMOTIONS.includes(em)) continue;   // 这条分句已安抚
      const words = c.triggers?.[em];
      const wi = indexOfWord(clause, words);
      if (wi < 0) continue;
      const word = splitWords(words).find((w) => clause.includes(w)) || '';

      if (quoted) {
        diagnostics.push({ clause, emotion: em, word, skip: 'quoted', reason: '引用/转述里的情绪词不计入' });
        continue;
      }
      if (isNegated(clause, wi, c.negationWindow)) {
        diagnostics.push({ clause, emotion: em, word, skip: 'negated', reason: '否定范围内的情绪词不计入' });
        continue;
      }
      if (isHypothetical(clause, wi)) {
        diagnostics.push({ clause, emotion: em, word, skip: 'hypothetical', reason: '假设/条件从句，不是已发生的事' });
        continue;
      }
      if (hasObjectNounBefore(clause, wi)) {
        diagnostics.push({ clause, emotion: em, word, skip: 'object', reason: '描述的是工作/事情等对象，不是角色' });
        continue;
      }
      // 其他角色被直呼：桐子你太烦了 —— 不直接伤当前角色，走护亲另算
      const voc = findVocative(clause, otherNames);
      if (voc && !selfNames.some((n) => clause.includes(n))) {
        const rel = relationByName.get(voc.name);
        if (NEGATIVE_EMOTIONS.includes(em) && c.rage.defendEnabled && ['sister', 'family'].includes(String(rel?.kind || ''))) {
          const defendDelta = Math.round(c.rage.scoldStep * c.rage.defendFactor);
          push('defend', 'angry', defendDelta, `护亲（有人对${voc.name}说重话）`, {
            clause, target: voc.name, confidence: 0.7, reason: 'defend-vocative'
          });
        } else {
          diagnostics.push({ clause, emotion: em, word, skip: 'other-target', reason: `指向${voc.name}，不是当前角色` });
        }
        continue;
      }
      if (isGroup && c.requireAddressed && !baseAddressed) {
        diagnostics.push({ clause, emotion: em, word, skip: 'not-addressed', reason: '群聊里没有指向当前角色' });
        continue;
      }
      if (NEGATIVE_EMOTIONS.includes(em) && hasSelfSubjectBefore(clause, wi)) {
        diagnostics.push({ clause, emotion: em, word, skip: 'speaker-state', reason: '说话人在描述自己的状态，不是对角色发火' });
        continue;
      }
      let inc = c.step + (fromOwner ? c.ownerBonus : 0);
      push('mood', em, inc, `${EMOTION_LABELS[em]}（${message.senderName || (fromOwner ? '哥哥' : '有人')}说的）`, {
        clause, confidence: 0.8, reason: `trigger:${word}`
      });
    }

    // ③ RAGE 三通道：被骂 / 被怼 / 道歉（与普通 angry 同消息同情绪，结算时取最大，不叠加）
    if (c.rage.enabled) {
      const ap = indexOfWord(clause, c.rage.apologizeWords);
      if (ap >= 0 && !isNegated(clause, ap, c.negationWindow)) {
        push('rage', 'angry', -Math.round(c.rage.apologizeStep * (fromOwner ? 1.5 : 1)), `对方道歉了（${message.senderName || '有人'}说的）`, {
          clause, confidence: 0.9, reason: 'apologize'
        });
        continue;
      }
      const scold = indexOfWord(clause, c.rage.scoldWords);
      const snap = indexOfWord(clause, c.rage.snapWords);
      const hit = scold >= 0 ? { i: scold, kind: 'scold' } : (snap >= 0 ? { i: snap, kind: 'snap' } : null);
      if (hit) {
        const word = splitWords(hit.kind === 'scold' ? c.rage.scoldWords : c.rage.snapWords)
          .find((w) => clause.includes(w)) || '';
        if (isNegated(clause, hit.i, c.negationWindow)) {
          diagnostics.push({ clause, emotion: 'angry', word, skip: 'negated', reason: '否定的骂句不计入 RAGE' });
          continue;
        }
        if (isHypothetical(clause, hit.i)) {
          diagnostics.push({ clause, emotion: 'angry', word, skip: 'hypothetical', reason: '假设句不计入 RAGE' });
          continue;
        }
        const voc = findVocative(clause, otherNames);
        if (voc && !selfNames.some((n) => clause.includes(n))) {
          const rel = relationByName.get(voc.name);
          if (c.rage.defendEnabled && ['sister', 'family'].includes(String(rel?.kind || ''))) {
            push('defend', 'angry', Math.round(c.rage.scoldStep * c.rage.defendFactor), `护亲（有人骂${voc.name}）`, {
              clause, target: voc.name, confidence: 0.75, reason: 'defend-scold'
            });
          }
          continue;
        }
        if (isGroup && c.requireAddressed && !baseAddressed) continue;
        if (hasSelfSubjectBefore(clause, hit.i) && !hasSecondPersonNear(clause, hit.i, 8)) continue;
        // ARGUE-STEP：同一通道连续命中（吵架第二轮起）用 argueStep 缓涨；
        // 只有首句（上一轮通道不是同一条）才用 scoldStep/snapStep 的大幅增量。
        const prevChannel = String(context.rageChannel || '');
        const isFirst = !prevChannel || prevChannel !== hit.kind;
        const step = isFirst ? (hit.kind === 'scold' ? c.rage.scoldStep : c.rage.snapStep)
          : (c.rage.argueStep == null ? 6 : Number(c.rage.argueStep));
        push('rage', 'angry', Math.round(step * (fromOwner ? 1.2 : 1)), `${hit.kind === 'scold' ? '被骂' : '被怼'}（${message.senderName || '有人'}说的）`, {
          clause, confidence: 0.85, reason: `rage:${hit.kind}${isFirst ? ':first' : ':argue'}`
        });
      }
    }
  }

  return { events, diagnostics };
}

// ── 状态 ────────────────────────────────────────────────────────────────────

export function createState(now = Date.now()) {
  return {
    schemaVersion: 1,
    coreVersion: MOOD_CORE_VERSION,
    moods: {},
    rage: { channel: '', hitAt: 0, argAt: 0, updatedAt: 0 },
    processed: {},
    messages: {},
    stats: { turns: 0, events: 0, suppressed: 0 },
    createdAt: now,
    updatedAt: now
  };
}

/** 宽容读取：坏数据/旧版本 → 空状态；绝不抛错、绝不锁死聊天。 */
export function normalizeState(raw, now = Date.now()) {
  const base = createState(now);
  if (!raw || typeof raw !== 'object') return base;
  const out = { ...base, ...raw };
  out.schemaVersion = 1;
  out.moods = {};
  for (const em of EMOTION_KEYS) {
    const m = raw.moods?.[em];
    const level = Math.max(0, Math.min(100, Number(m?.level) || 0));
    if (!level) continue;
    out.moods[em] = {
      level: Math.round(level),
      why: String(m?.why || ''),
      at: Number(m?.at) || now,
      decayMs: Math.max(60000, Number(m?.decayMs) || DEFAULT_CONFIG.emotions[em].decayMs)
    };
  }
  out.rage = {
    channel: ['scold', 'snap', 'defend'].includes(raw.rage?.channel) ? raw.rage.channel : '',
    hitAt: Number(raw.rage?.hitAt) || 0,
    argAt: Number(raw.rage?.argAt) || 0,
    updatedAt: Number(raw.rage?.updatedAt) || 0
  };
  out.processed = raw.processed && typeof raw.processed === 'object' ? { ...raw.processed } : {};
  out.messages = raw.messages && typeof raw.messages === 'object' ? { ...raw.messages } : {};
  out.jealousyReleasedAt = Number(raw.jealousyReleasedAt) || 0;
  out.stats = { turns: 0, events: 0, suppressed: 0, ...(raw.stats || {}) };
  return out;
}

function trimLog(obj, max) {
  const keys = Object.keys(obj);
  if (keys.length <= max) return obj;
  const sorted = keys.sort((a, b) => (Number(obj[a]) || 0) - (Number(obj[b]) || 0));
  for (const k of sorted.slice(0, keys.length - max)) delete obj[k];
  return obj;
}

// ── 衰减（P1-D 修复）────────────────────────────────────────────────────────

/**
 * 纯函数衰减：返回 moods 视图（不改原 state）。
 * 关键：at 推进为「原 at + 已消费周期数 × decayMs」，余量保留；
 * 读取/推进频率不同不会改变同一时间线的结果。
 */
export function decayMood(state, now = Date.now(), config = {}) {
  const c = normalizeConfig(config);
  const st = normalizeState(state, now);
  const moods = {};
  for (const em of EMOTION_KEYS) {
    const cur = st.moods[em];
    if (!cur) continue;
    const lv = Math.max(0, Math.min(100, Number(cur.level) || 0));
    if (!lv) continue;
    const at = Number(cur.at) || now;
    const decayMs = Math.max(60000, Number(cur.decayMs) || c.emotions[em].decayMs);
    if (now <= at) {
      moods[em] = { ...cur, level: lv, at };
      continue;
    }
    const steps = Math.floor((now - at) / decayMs);
    if (!steps) {
      moods[em] = { ...cur, level: lv, at };
      continue;
    }
    const next = Math.max(0, lv - steps * c.decayStep);
    if (next <= 0) continue;
    moods[em] = { ...cur, level: Math.round(next), at: at + steps * decayMs };
  }
  return moods;
}

// ── 结算 ────────────────────────────────────────────────────────────────────

function dominantOf(moods) {
  const order = ['jealous', 'angry', 'sad', 'excited', 'happy'];
  let best = null;
  for (const em of order) {
    const m = moods?.[em];
    if (!m || !(Number(m.level) > 0)) continue;
    if (!best || Number(m.level) > Number(best.level)) {
      best = { emotion: em, level: Number(m.level), why: String(m.why || ''), at: Number(m.at) || 0 };
    }
  }
  return best;
}

/**
 * 把事件合并为「同消息同情绪只算一次」的最终增量。
 * 同一消息里：普通 angry + RAGE angry → 取绝对值最大者；
 * 同消息里出现安抚（负向）→ 安抚优先。
 */
export function mergeEvents(events = []) {
  const byEmotion = new Map();
  const dropped = [];
  for (const e of events) {
    if (!e || !EMOTION_KEYS.includes(e.emotion) || !Number(e.delta)) continue;
    const cur = byEmotion.get(e.emotion);
    if (!cur) { byEmotion.set(e.emotion, e); continue; }
    const prefer = (a, b) => {
      // 负向（安抚/道歉）优先；否则取绝对值更大的识别路径
      if (a.delta < 0 && b.delta >= 0) return a;
      if (b.delta < 0 && a.delta >= 0) return b;
      return Math.abs(a.delta) >= Math.abs(b.delta) ? a : b;
    };
    const win = prefer(cur, e);
    const lose = win === cur ? e : cur;
    byEmotion.set(e.emotion, win);
    dropped.push({ emotion: e.emotion, kept: win.reason, dropped: lose.reason, delta: lose.delta });
  }
  return { merged: [...byEmotion.values()], dropped };
}

/**
 * 统一结算（唯一写入口）。返回 { state, applied, suppressed }。
 *
 * @param {object} state
 * @param {Array} events   extractEmotionEvents 产出的原始事件
 * @param {number} now
 * @param {object} config
 * @param {{messageId?:string}} options
 */
export function reduceMood(state, events = [], now = Date.now(), config = {}, options = {}) {
  const c = normalizeConfig(config);
  const st = normalizeState(state, now);
  const messageId = String(options.messageId || events[0]?.messageId || '');
  const diagnostics = [];

  // 1) 幂等：整条消息已结算过 → 不再动任何数值
  if (messageId && st.messages[messageId]) {
    return { state: st, applied: [], suppressed: [{ messageId, reason: 'duplicate-message' }], diagnostics };
  }

  // 2) 先按"消息内合并"去重，再按 eventId 去重（覆盖重试/重复投递）
  const { merged, dropped } = mergeEvents(events);
  const fresh = [];
  for (const e of merged) {
    if (e.eventId && st.processed[e.eventId]) {
      diagnostics.push({ eventId: e.eventId, skip: 'duplicate-event' });
      continue;
    }
    fresh.push(e);
  }

  // 3) 衰减（保留余量）后应用增量
  const moods = decayMood(st, now, c);
  const applied = [];
  for (const e of fresh) {
    const prev = moods[e.emotion] || {
      level: 0, why: '', at: now, decayMs: c.emotions[e.emotion].decayMs
    };
    let next = Math.round(Number(prev.level) || 0) + Number(e.delta);
    // RAGE 通道上限只约束 RAGE/护亲路径（普通情绪触发仍可到 maxLevel，
    // 与旧系统"普通生气不设 80 上限、只有 RAGE 通道封顶"的行为一致）。
    if (e.emotion === 'angry' && e.delta > 0 && (e.kind === 'rage' || e.kind === 'defend')) {
      const cap = e.kind === 'defend' ? Number(c.rage.defendCap) : Number(c.rage.cap);
      next = Math.min(next, Math.max(cap, Number(prev.level) || 0));
    }
    next = Math.max(0, Math.min(c.maxLevel, next));
    moods[e.emotion] = {
      level: next,
      why: e.why || prev.why || '',
      at: now,
      decayMs: Number(prev.decayMs) || c.emotions[e.emotion].decayMs
    };
    applied.push({ ...e, before: Number(prev.level) || 0, after: next });
    if (e.eventId) st.processed[e.eventId] = now;
  }

  // 4) 通道状态：护亲/被骂/被怼（用于后续 argueStep 与注入）
  // 消息内合并后，rage 通道状态从**原始事件**（合并前）判定：
  // 同一句"你笨死了"既命中普通 angry（37）又命中 RAGE（18），合并后只剩 mood 事件，
  // 但 RAGE 通道语义仍要记录（长期低落/还击演出要用）。这里回看事件里是否含 rage/defend。
  const rawAngerEvent = (Array.isArray(events) ? events : []).find((e) => e && (e.kind === 'rage' || e.kind === 'defend'));
  const angerEvent = rawAngerEvent || fresh.find((e) => e.kind === 'rage' || e.kind === 'defend');
  if (angerEvent) {
    if (angerEvent.delta > 0) {
      st.rage = {
        channel: angerEvent.kind === 'defend' ? 'defend' : (String(angerEvent.reason).includes('snap') ? 'snap' : 'scold'),
        hitAt: st.rage.hitAt || now,
        argAt: now,
        updatedAt: now
      };
    } else if (angerEvent.delta < 0) {
      st.rage = { channel: '', hitAt: 0, argAt: 0, updatedAt: now };
    }
  }
  // 通道过期（只读语义：过期后不再影响注入）
  if (st.rage.channel && now - Math.max(st.rage.hitAt, st.rage.argAt, st.rage.updatedAt) > c.rage.ttlMs) {
    st.rage = { channel: '', hitAt: 0, argAt: 0, updatedAt: st.rage.updatedAt };
  }

  // 5) 只保留非零情绪
  const kept = {};
  for (const em of EMOTION_KEYS) {
    if (moods[em] && moods[em].level > 0) kept[em] = moods[em];
  }
  st.moods = kept;
  if (messageId) st.messages[messageId] = now;
  st.stats.turns += 1;
  st.stats.events += applied.length;
  st.stats.suppressed += dropped.length;
  trimLog(st.processed, c.maxEventLog);
  trimLog(st.messages, c.maxMessageLog);
  st.updatedAt = now;
  return { state: st, applied, suppressed: dropped, diagnostics };
}

/** 自身发言的事件观察（只认完成时陈述；防止演戏变成真情绪）。 */
export function extractSelfEvents(text, now = Date.now(), config = {}) {
  const c = normalizeConfig(config);
  const t = String(text || '').trim();
  if (!t || /^[（(]/.test(t)) return [];
  const events = [];
  const neg = splitWords(c.selfNegateWords);
  for (const em of Object.keys(c.selfEvents || {})) {
    const words = c.selfEvents[em];
    if (!hasWord(t, words)) continue;
    const wi = indexOfWord(t, words);
    const wiStr = splitWords(words).find((w) => t.includes(w)) || '';
    const wi2 = t.indexOf(wiStr);
    const negHit = neg.some((nw) => {
      const i = t.indexOf(nw);
      return i >= 0 && Math.abs(i - (wi2 >= 0 ? wi2 : wi)) <= 10;
    });
    if (negHit) continue;
    events.push({
      eventId: `self:${stableHash(`${t}|${em}`)}`,
      messageId: `self:${stableHash(t)}`,
      kind: 'self', emotion: em,
      delta: Math.round(Math.max(1, c.step) * (Number(c.selfFactor) || 0.5)),
      why: `自己刚经历了${EMOTION_LABELS[em]}的事`,
      confidence: 0.7, reason: 'self-event', at: now
    });
  }
  return events;
}

// ── 吃醋三档（JEALOUSY-TIERS）──────────────────────────────────────────────
// 移植旧 jealousyDeltaFromEntries：只看**哥哥对别人**的亲密 → 按对方身份分档涨醋。
// 返回事件（供 reduceMood 统一结算），不直接改 state。
const SISTER_NAME_RE = /(桐子|小柚|柚子|妹妹|姐姐|椿花)/;

/**
 * @param {Array} entries 触发批（非 self）
 * @param {{ownerId:string, familiarSenders?:Set<string>|string[], relations?:Array, now?:number}} ctx
 * @returns {{event:object, tier:string, target:string}|null}
 */
export function extractJealousyEvent(entries, ctx = {}, config = {}) {
  const c = normalizeConfig(config);
  const jc = c.jealousy || {};
  if (!jc.enabled || !c.enabled) return null;
  const ownerId = String(ctx.ownerId || '');
  const familiar = new Set((Array.isArray(ctx.familiarSenders) ? ctx.familiarSenders : [...(ctx.familiarSenders || [])]).map(String));
  const relations = Array.isArray(ctx.relations) ? ctx.relations : (c.identity.relations || []);
  const otherNames = relations.map((r) => String(r?.name || '').trim()).filter(Boolean);
  const words = splitWords(jc.intimateWords);
  let best = null;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.self) continue;
    if (ownerId && String(e.senderId || '') !== ownerId) continue;   // 只看哥哥对别人的亲密
    const t = String(e.text || '');
    if (!t) continue;
    if (!words.some((w) => t.includes(w))) continue;
    // 必须指向"别人"：含第三人称/姊妹名/关系名，且不是冲着她的
    const hitSister = SISTER_NAME_RE.test(t) || otherNames.some((n) => t.includes(n));
    const toOther = /她|他(?![们])|对方/.test(t) || hitSister;
    if (!toOther) continue;
    let tier; let inc; let target;
    if (hitSister) { tier = 'sister'; inc = Number(jc.sisterStep) || 4; target = '姊妹'; }
    else {
      const lastOther = (Array.isArray(ctx.recentBySender) ? ctx.recentBySender : []).filter((r) => r && !r.self).slice(-1)[0];
      const targetId = String(lastOther?.senderId || '');
      tier = familiar.has(targetId) ? 'friend' : 'stranger';
      inc = tier === 'friend' ? Number(jc.friendStep) : Number(jc.strangerStep);
      target = tier === 'friend' ? '熟人' : '生人';
    }
    if (!best || inc > best.delta) best = { delta: inc, tier, target };
  }
  if (!best) return null;
  const now = Number(ctx.now) || Date.now();
  return {
    tier: best.tier, target: best.target,
    event: {
      eventId: `jealousy:${stableHash(`${ownerId}|${best.tier}|${now}`)}`,
      messageId: `jealousy:${stableHash(JSON.stringify((entries || []).map((e) => e?.text || '')))}`,
      kind: 'jealousy', emotion: 'jealous', delta: best.delta,
      why: `哥哥和别人亲密（对${best.target}）`, confidence: 0.8, reason: `jealousy:${best.tier}`, at: now
    }
  };
}

/**
 * 占有欲释放判定（只读 + 可选消费冷却）。返回 {release, burst}。
 * @param {object} state
 * @param {{consume?:boolean}} opts consume=true 时把释放时刻写进 state.jealousyReleasedAt
 */
export function jealousyRelease(state, now = Date.now(), config = {}, opts = {}) {
  const c = normalizeConfig(config);
  const jc = c.jealousy || {};
  if (!jc.enabled || !c.enabled) return { release: false, burst: false, state };
  const st = normalizeState(state, now);
  const jl = Number(st.moods?.jealous?.level) || 0;
  const angry = Number(st.moods?.angry?.level) || 0;
  const releasedAt = Number(st.jealousyReleasedAt) || 0;
  const cooldown = jc.releaseCooldownMs == null ? 1200000 : Number(jc.releaseCooldownMs);
  const cooled = !releasedAt || now - releasedAt >= cooldown;
  const th = Number(jc.releaseThreshold) || 40;
  const release = jl >= th && cooled;
  const burst = release && angry >= 60 && jl >= (Number(jc.burstThreshold) || 75);
  if (release && opts.consume) st.jealousyReleasedAt = now;
  return { release, burst, state: st };
}

/** 吃醋三档提示词块：微酸 / 吃醋 / 上头 / 爆发。无醋返回 null。 */
export function jealousyBlock(state, now = Date.now(), config = {}) {
  const c = normalizeConfig(config);
  const jc = c.jealousy || {};
  if (!jc.enabled || !c.enabled) return null;
  const st = normalizeState(state, now);
  const jl = Math.round(Number(st.moods?.jealous?.level) || 0);
  if (jl <= 0) return null;
  const angry = Number(st.moods?.angry?.level) || 0;
  const th = Number(jc.releaseThreshold) || 40;
  if (jl >= th && angry >= 60 && jl >= (Number(jc.burstThreshold) || 75)) {
    return '【此刻状态·醋爆】醋意和火气一起到顶了——这一轮你会**爆发占有欲**：直接对哥哥强硬宣示（"你是我的"、把他拉走、当着别人的面宣示主权），对那个跟他亲密的人带出真攻击性（姊妹是带刺的警告，外人是直接怼）。这不是撒娇，是动真格的；演完这轮火气和醋都会泄掉一大截。';
  }
  if (jl >= th) {
    return '【此刻状态·吃醋上头】看到他对别人亲密，醋意压不住了——这轮你会**打断他们**：插话、把他注意力抢回来、明确表现出不高兴。对姊妹是"粘着打断"（挤进两人中间、讨要同等待遇）；对陌生群友是"生气打断"（话带刺、叫他离你哥哥远点）。可以凶，但别撒泼。';
  }
  if (jl >= 20) {
    return '【此刻状态·吃醋】他跟别人亲密的样子让你心里泛酸——话里开始夹醋味：阴阳一句、讨个说法、或者黏着他刷存在感。点到为止，还没到发作。';
  }
  return '【此刻状态·微酸】隐约有点酸，不点破——顶多语气酸一点点。';
}

// ── 提示词渲染 ──────────────────────────────────────────────────────────────

/**
 * 渲染心情上下文（只给"当前状态 + 有限表达倾向"，不要求逐条表演）。
 * 返回 string 或 null。
 */
export function renderMoodContext(state, now = Date.now(), config = {}, options = {}) {
  const c = normalizeConfig(config);
  if (!c.enabled) return null;
  const moods = decayMood(state, now, c);
  const dom = dominantOf(moods);
  if (!dom) return null;
  const def = INJECTIONS[dom.emotion];
  const { band, word } = bandOf(dom.level);
  const how = def[Math.min(def.length - 1, band)];
  const parts = [];
  parts.push(`【心情】你现在${word}${EMOTION_LABELS[dom.emotion]}（${dom.level}/100）${dom.why ? `（${dom.why}）` : ''}。${how}`);
  const others = Object.keys(moods)
    .filter((em) => em !== dom.emotion && Number(moods[em]?.level) > 0)
    .map((em) => `${EMOTION_LABELS[em]}${moods[em].level}`);
  if (others.length) parts.push(`【心情·余韵】${others.join('、')}；偶尔让它们露一下头，别喧宾夺主。`);
  if (options.rage && ['scold', 'snap', 'defend'].includes(options.rage.channel)) {
    parts.push(`【此刻状态·怒】${options.rage.channel === 'defend' ? '他们骂的是你最重要的人——护住自己人。' : '被正面顶上了——话可以短、可以硬，但不翻旧账、不人身攻击家人。'}`);
  }
  return parts.join('\n');
}

/** 面板/调试视图：原始值 + 衰减后值 + 原因，便于审计。 */
export function moodView(state, now = Date.now(), config = {}) {
  const c = normalizeConfig(config);
  const st = normalizeState(state, now);
  const decayed = decayMood(st, now, c);
  const out = {};
  for (const em of EMOTION_KEYS) {
    if (!st.moods[em] && !decayed[em]) continue;
    out[em] = {
      raw: Number(st.moods?.[em]?.level) || 0,
      effective: Number(decayed?.[em]?.level) || 0,
      why: String(decayed?.[em]?.why || st.moods?.[em]?.why || ''),
      at: Number(st.moods?.[em]?.at) || 0,
      decayMs: Number(st.moods?.[em]?.decayMs) || c.emotions[em].decayMs
    };
  }
  return {
    moods: out,
    dominant: dominantOf(decayed),
    rage: st.rage,
    stats: st.stats,
    updatedAt: st.updatedAt
  };
}
