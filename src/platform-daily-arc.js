import fs from 'node:fs';
import path from 'node:path';

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, payload, 'utf8');
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonObjectFromModel(rawText) {
  const cleaned = String(rawText || '')
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('DailyArc model reply contained no JSON object');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

export function beijingDateHour(now = Date.now()) {
  const d = new Date(now);
  const date = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const hh = Number(d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit' }).slice(0, 2));
  const mm = Number(d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' }).slice(3, 5));
  return {
    date,
    hour: Number.isFinite(hh) ? hh % 24 : 0,
    minute: Number.isFinite(mm) ? mm : 0,
  };
}

// Per-sister authentic daily micro-events (zero preachy/kitchen-chore clichés).
const SISTER_CURATED_POOLS = {
  '小柚': {
    morning: [
      '把昨晚B站收藏夹里的几个短片看完，顺便整理了分类',
      '刚醒没多久，靠在床头刷了会儿手机里的猫猫视频',
      '给自己泡了杯热牛奶，顺手把小房间桌面的文件归正',
      '对着镜子把粉白头发重新扎了低马尾，理好猫耳发夹',
      '翻了翻自己前几天记的手账和收藏图，给文件改了对齐命名',
      '网上刷到几家看着挺甜的小点心测评，随手存进了收藏夹',
    ],
    afternoon: [
      '窝在懒人沙发里看新番剪辑，顺便啃了半袋小饼干',
      '挑了两张好看的壁纸，正在对比哪一张更耐看',
      '被桐子抢着点了个搞笑视频，笑得抱着抱枕揉肚子',
      '趁午后阳光暖洋洋的，在窗边伸了个懒腰放空了会儿',
      '在网上搜了搜新到的耳机或鼠标小配件测评',
      '给椿花房间里快见底的小香薰顺手添了个备忘提醒',
    ],
    evening: [
      '把房间灯光调暗了点，听着轻音乐刷晚间动态',
      '拿小本本补了两句今天的随手小日记',
      '靠在窗边看外面的夜景灯光，等着家里人随时冒泡',
      '刷到条深夜小众甜品视频，看得有点嘴馋又忍住了',
      '把白天下下来的图片和资料按日期收进文件夹',
      '套着宽松针织睡衣窝在枕头堆里刷手机',
    ],
  },
  '桐子': {
    morning: [
      '睡懒觉刚睁眼就摸手机刷了二十分钟B站搞笑剪辑',
      '上线打了一局热身，结果队友菜得让人直呼离谱',
      '把姐姐桌面上几个文件夹名偷偷打乱看她反应（又改回去了）',
      '查了查昨天卡住的关卡冷门逃课打法，原来有邪道',
      '光着脚晃进客厅翻了一圈，挑了个草莓味零食拆开',
      '对着电脑屏研究新版本角色强度榜，嘴上吐槽数值策划',
    ],
    afternoon: [
      '连打了两局高强度排位，赢完一局得意翘起二郎腿',
      '踮起脚想拍椿花肩膀结果还是差点，干脆赖在她背上晃',
      '在B站找了个离谱游戏BUG合集，笑得差点咬到舌头',
      '挑了双新短袜试试手感，觉得白色那双最好看',
      '翻到一个游戏实况主翻车名场面，截图存进了表情包库',
      '闲着没事干，把小房间桌面图标摆成奇怪的形状',
    ],
    evening: [
      '开着高帧率画质连刷几把副本，终于出了想要的那件装备',
      '窝在椅子里把脚搭在椅垫边上，慢悠悠刷晚间新帖',
      '顺手记了两行乱七八糟的小吐槽，第二行划掉了',
      '刷到姐姐应该会喜欢的沙雕视频，犹豫了两秒才丢给她',
      '戴着耳机打音游差点全连，最后两个键失误气得捶桌',
      '洗完澡披着宽松外套吹头发，顺便刷手机看看群里',
    ],
  },
  '椿花': {
    morning: [
      '醒得很早，趁屋里还没吵起来安静看了会儿书',
      '窗外风声很轻，在房间角落听了一段白噪音发呆',
      '把前几天记下的零碎想法重新抄写得更工整',
      '桐子跑来闹着比身高，只是低头安静配合她闹了一会儿',
      '给房间桌面擦了一遍灰，把所有小物件摆成对齐的直线',
      '上网看了一个老书店修复手工的短视频，没快进看完了',
    ],
    afternoon: [
      '拉了半边窗帘让屋里暗一点，挑了首低沉纯音乐单曲循环',
      '翻看了几条旧书保存和线香味道的小文章',
      '小柚顺手递来一杯热饮，接过后小声说了句谢谢',
      '把收藏夹里的图片按冷暖色调重新归了一遍顺序',
      '在笔记里删掉两句多余的废话，只留下觉得重要的一句',
      '坐在靠近阴凉的一侧发了会儿呆，留意着屋里的动静',
    ],
    evening: [
      '没开客厅大灯，只留一盏暖黄小夜灯陪着看夜色',
      '在很安静的角落写完两行很短的今日小记',
      '听着雨声或风声白噪音，把抱枕抱在胸前静静坐着',
      '把晚上想做的小手工步骤又看了一遍，记在纸边上',
      '把房间里的东西再次摆正位置，等着家里安静下来',
      '戴着耳机听完了半场深夜手作直播录像',
    ],
  },
};

const PERSONA_ARC_FLAVOR = {
  '小柚': '20岁软糯温柔的大姐，粉白长发、猫耳，爱看烘焙/甜品/猫猫视频、整理收藏夹和陪姐妹',
  '桐子': '20岁身高1米49的小恶魔雌小鬼二姐，爱打游戏/速通/整蛊姐姐和椿花、看搞笑BUG视频',
  '椿花': '19岁身高2米10安静低气压的三妹，喜欢拉半窗帘、雨声白噪音、手工/线香/整理物品对齐',
};

function pickFromPool(arr, seed) {
  if (!Array.isArray(arr) || !arr.length) return '';
  return arr[Math.abs(seed) % arr.length];
}

export class DailyArcStore {
  #dataDir;
  #getBot;
  #inflight = new Set();

  constructor(dataDir, opts = {}) {
    this.#dataDir = String(dataDir || '');
    this.#getBot = typeof opts.getBot === 'function' ? opts.getBot : () => null;
  }

  #filePath(botId) {
    return path.join(this.#dataDir, 'apibots', safeId(botId), 'daily-arc.json');
  }

  ensureToday(botId, botName = '', now = Date.now()) {
    const file = this.#filePath(botId);
    const { date } = beijingDateHour(now);
    const prev = readJsonSafe(file, null);
    if (prev && prev.date === date && Array.isArray(prev.beats) && prev.beats.length >= 3) {
      return prev;
    }

    const name = String(botName || this.#getBot(botId)?.name || '小柚');
    const pool = SISTER_CURATED_POOLS[name] || SISTER_CURATED_POOLS['小柚'];
    const daySeed = Number(date.replace(/-/g, '')) || 1;
    const idBias = safeId(botId).split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    const randMix = Math.floor(Math.random() * 17);
    const seed = daySeed + idBias + randMix;

    const carryover = prev && prev.date !== date
      ? String(prev.carryover || prev.beats?.at(-1)?.text || '').trim().slice(0, 40)
      : '';

    const arc = {
      version: 1,
      date,
      botName: name,
      enriched: false,
      updatedAt: now,
      carryover,
      beats: [
        { slot: 'morning', hourFrom: 6, text: pickFromPool(pool.morning, seed + 1) },
        { slot: 'afternoon', hourFrom: 12, text: pickFromPool(pool.afternoon, seed + 3) },
        { slot: 'evening', hourFrom: 18, text: pickFromPool(pool.evening, seed + 5) },
      ],
    };
    atomicWriteJson(file, arc);
    return arc;
  }

  async enrichToday(botId, { force = false } = {}) {
    const key = safeId(botId);
    const bot = this.#getBot(botId);
    const now = Date.now();
    const current = this.ensureToday(botId, bot?.name || '', now);
    if (!bot) return current;
    if (current.enriched === true && !force) return current;
    if (this.#inflight.has(key)) return current;

    this.#inflight.add(key);
    try {
      const name = String(bot.name || current.botName || '小柚');
      const flavor = PERSONA_ARC_FLAVOR[name] || PERSONA_ARC_FLAVOR['小柚'];
      const baseUrl = String(bot.baseUrl || 'http://127.0.0.1:18088/v1').replace(/\/+$/, '');
      const endpoint = `${baseUrl}/chat/completions`;
      const prevLine = current.carryover ? `昨天的余韵/小延续：${current.carryover}` : '昨天没有特殊遗留小事。';

      const payload = {
        id_slot: 3,
        model: bot.model || 'gemma-4-26b-a4b',
        temperature: 0.7,
        max_tokens: 300,
        cache_prompt: false,
        chat_template_kwargs: { enable_thinking: false },
        reasoning_budget_tokens: 0,
        messages: [
          {
            role: 'system',
            content: [
              '你为聊天角色生成今天的三段真实小日常（早/午/晚），只输出严格合法 JSON，不要任何解释、前缀或 Markdown 代码块。',
              '格式：{"morning":"...","afternoon":"...","evening":"...","carryover":"..."}',
              '要求：',
              '1. 每条不超过32个中文字，口吻像自己随手记录的小进展（电子屏幕日常、小爱好、房间里与姐妹的可爱小事）。',
              '2. 严禁灶台做饭、熬汤、说教，严禁成人擦边或病娇黑暗恐怖梗。',
              '3. carryover 用 <=24字写一件适合留到明天继续的小念想（如“那个纸挂件还没贴好”）。',
            ].join('\n'),
          },
          {
            role: 'user',
            content: `角色：${name}（${flavor}）\n日期：${current.date}\n${prevLine}\n请生成今天的 JSON：`,
          },
        ],
      };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const parsed = parseJsonObjectFromModel(data?.choices?.[0]?.message?.content || '');

      const pickClean = (val, fallback) => {
        const s = String(val || '').trim().replace(/\s+/g, ' ');
        return s.length >= 4 ? s.slice(0, 36) : fallback;
      };

      const nextArc = {
        ...current,
        enriched: true,
        updatedAt: Date.now(),
        carryover: pickClean(parsed.carryover, current.carryover).slice(0, 32),
        beats: [
          { slot: 'morning', hourFrom: 6, text: pickClean(parsed.morning, current.beats[0].text) },
          { slot: 'afternoon', hourFrom: 12, text: pickClean(parsed.afternoon, current.beats[1].text) },
          { slot: 'evening', hourFrom: 18, text: pickClean(parsed.evening, current.beats[2].text) },
        ],
      };
      atomicWriteJson(this.#filePath(botId), nextArc);
      return nextArc;
    } catch {
      return current;
    } finally {
      this.#inflight.delete(key);
    }
  }

  currentBeats(botId, botName = '', now = Date.now()) {
    const { hour } = beijingDateHour(now);
    if (hour < 6) return [];
    const arc = this.ensureToday(botId, botName, now);
    const happened = (arc.beats || []).filter((b) => Number(b.hourFrom) <= hour);
    return happened;
  }

  contextTag(botId, botName = '', now = Date.now()) {
    const happened = this.currentBeats(botId, botName, now);
    if (!happened.length) return '';
    let text = happened.slice(-2).map((b) => b.text).join('；');
    if (text.length > 110) text = text.slice(0, 107) + '...';
    return `[你今天自己的小日常：${text}（仅作你心里有数的背景，平时别主动硬播报；只有对方问“在干嘛/今天干嘛了”或聊到相关话题时再自然带出来）]\n`;
  }

  view(botId, botName = '', now = Date.now()) {
    const arc = this.ensureToday(botId, botName, now);
    return {
      ...arc,
      currentBeats: this.currentBeats(botId, botName, now),
      tag: this.contextTag(botId, botName, now),
    };
  }
}
