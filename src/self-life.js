// self-life —— 她们自己的日子（2026-10-25，Nono：「让她们过自己的生活」）
// ─────────────────────────────────────────────────────────────────────────────
// 为什么是"代码替她做"而不是"让她自己调工具做"（实测，见 computer-lookup.js 顶部）：
//   9B 在"要不要用工具"上不可靠（30+ 次真跑，自主调用率 0~1/3）。把它摆在无人看着的
//   定时器里，结果只会是"什么都没发生，但她会说自己做了什么"——那就是又一次编造。
// 所以这里的分工是：
//   · **动作是真的**（真写文件、真读姐姐的日记、真整理目录、真写 ops-log）
//   · **素材是真的**（哥哥今天说了多少句、最后一句话是什么、天气、她的心情、昨天的日记尾巴）
//   · 只有**句子是模板拼的** —— 因为要让一个 9B 在无人值守时写出人味的日记，代价远大于收益。
// 产出写进 daily-events.json 的 events[角色]，于是【今日小事】里出现的就是**真发生过的事**。
//
// 活动表（按性格加权，且同一天不重复）：
//   写日记 / 整理房间 / 看姐姐的新东西 / 翻自己的旧日记 / 记一笔哥哥说过的话
//   刷B站（真拉热门+弹幕+热评，可能真发评论） / 上网冲浪（真搜索真读正文） / 翻哥哥的聊天记录
//   —— 后三个是 2026-10-25 晚加的（Nono：「自由上网冲浪、刷b站、看我qq聊天记录，全部允许，
//      只要求自由且学到知识」）。网络动作本体在 src/surf.js。
import fs from 'node:fs';
import path from 'node:path';

const SLOTS = ['早上', '上午', '中午', '下午', '傍晚', '晚上'];

export function slotOf(now = Date.now()) {
  const h = new Date(now).getHours();
  if (h >= 5 && h < 9) return '早上';
  if (h >= 9 && h < 11) return '上午';
  if (h >= 11 && h < 13) return '中午';
  if (h >= 13 && h < 17) return '下午';
  if (h >= 17 && h < 19) return '傍晚';
  return '晚上';
}

const dayKey = (now = Date.now()) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** 性格权重：谁更容易干哪件事（和小柚/桐子/椿花卡里写的习惯对齐）。
 *  ⚠ 键名必须和下面 `kind === '...'` 的分支**逐字一致**——写成 tidy/sister 这种近义词
 *  会抽出来落到"没有这个分支"→ 静默返回 none（门禁逮到过：watched/tidied 永远不触发）。
 *  2026-10-25 晚新增 bili/surf/peek（上网三件套，权重给得比老活动高——Nono 要的就是这个）。 */
const PICKS = {
  // STUDIO（2026-10-27，Nono："她们现在能干的事情太少了…比如椿花可以试试做asmr"）：
  // asmr / video 是"真做内容"的新活动——生成一次 40~120 秒，只在安静时段跑。
  // 权重给得克制（每次生成要占 CPU 一分钟、占几百 MB 磁盘），别让她们天天产。
  xiaoyou: { diary: 16, tidied: 16, watched: 8, reread: 8, quote: 6, bili: 22, surf: 18, peek: 6, asmr: 6, video: 4 },
  tongzi: { diary: 8, tidied: 4, watched: 10, reread: 8, quote: 8, bili: 30, surf: 22, peek: 10, asmr: 4, video: 8 },
  chunhua: { diary: 20, tidied: 10, watched: 8, reread: 12, quote: 6, bili: 22, surf: 16, peek: 6, asmr: 14, video: 4 }
};

function pickWeighted(name, weights, tried) {
  const pool = Object.entries(weights).filter(([k]) => !tried.has(k));
  const use = pool.length ? pool : Object.entries(weights);
  const total = use.reduce((n, [, w]) => n + w, 0);
  let roll = Math.random() * total;
  for (const [k, w] of use) { roll -= w; if (roll <= 0) return k; }
  return use[0][0];
}

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function diaryDir(room) { return path.join(room, '日记'); }

function listDiary(room) {
  try {
    return fs.readdirSync(diaryDir(room), { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(txt|md)$/i.test(e.name))
      .map((e) => ({ name: e.name, mt: fs.statSync(path.join(diaryDir(room), e.name)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt);
  } catch { return []; }
}

function tailOf(file, n = 220) {
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    return s.length > n ? '…' + s.slice(-n) : s;
  } catch { return ''; }
}

/** 素材：全部来自真文件 / 真计数。 */
export function gatherFacts({ dataDir, room, sisters = [], now = Date.now() }) {
  const weather = readJson(path.join(dataDir, 'weather.json'))?.weather || {};
  const mood = readJson(path.join(dataDir, 'mood.json')) || {};
  const lv = (k) => Math.max(0, Math.min(100, Number(mood?.moods?.[k]?.level) || 0));
  const ownDiary = listDiary(room)[0] || null;
  const others = [];
  for (const s of sisters) {
    const d = listDiary(s.room)[0];
    if (d) others.push({ name: s.name, roomId: s.roomId, file: path.join(diaryDir(s.room), d.name), mt: d.mt, tail: tailOf(path.join(diaryDir(s.room), d.name)) });
  }
  return {
    slot: slotOf(now),
    day: dayKey(now),
    rain: weather.rainNow === true || Number(weather.rainToday) > 0,
    temp: Number(weather.temp),
    mood: { happy: lv('happy'), sad: lv('sad'), angry: lv('angry'), fatigue: Number(mood?.fatigue?.value) || 0 },
    ownDiaryTail: ownDiary ? tailOf(path.join(diaryDir(room), ownDiary.name)) : '',
    ownDiaryName: ownDiary?.name || '',
    others
  };
}

/** 每张卡各自的语气：只负责"怎么说"，不负责"发生了什么"。
 *  bili / surf / peek / biliComment 是上网三件套的观感和评论口吻。
 *  biliComment 的要求：**短**（B站短评习惯）、自然、不引战不站队、可以从弹幕/热评里借一个点。 */
const VOICE = {
  xiaoyou: {
    // DIARY-SCREEN（2026-10-27 13:2x）：日记模板原来固定写「窗台上那盆薄荷」「那锅汤」，
    // 而这两句会被 roomDigest 原文注入提示词 → 她聊天时照着自己日记复读厨房。
    // 改成她真实在过的日子：屏幕上的东西。（实测 10-26/10-27 两天日记都是这两句。）
    diary: (f) => [
      `${f.slot}。`,
      `今天哥哥说了 ${f.ownerMsgs} 句话。最后那句是"${f.lastOwner}"。`,
      f.rain ? '外面在下雨，窗玻璃上全是水痕。' : '今天的光很淡，屏幕看久了眼睛有点花。',
      f.mood.fatigue > 60 ? '有点累。看完就想靠着不动。' : '把手边的事一件件做完，心里是稳的。',
      '明天还想把收藏夹里那几条没看完的接着看。'
    ].filter(Boolean).join('\n'),
    watched: (f, o) => `去看了${o.name}写的东西。\n${o.tail ? '最后一段是：' + o.tail.slice(0, 80).replace(/\n/g, ' ') : '还没写新的。'}\n没留字。看过了就好。`,
    reread: (f) => `翻了自己之前的日记。\n${f.ownDiaryTail.slice(0, 80).replace(/\n/g, ' ')}\n那时候想的和现在差不多。`,
    tidied: (f) => `房间整理了一遍${f.tidied?.length ? '：' + f.tidied.join('、') : ''}。\n东西摆正的时候，心里也跟着静下来。`,
    quote: (f) => `把哥哥今天说的那句话记下来了："${f.lastOwner}"。\n记着，免得忘。`,
    bili: (f, w) => `看完了。${w.danmaku.length ? '弹幕里那句「' + w.danmaku[Math.floor(Math.random() * Math.min(6, w.danmaku.length))] + '」说得对。' : ''}存下来，回头照着试试。`,
    surf: (f, r) => `记下来了。原来是这样。`,
    peek: (f, lines) => `哥哥最近在忙这些。看完心里有数了。\n（${lines.length} 条，都是这两天说的。）`,
    biliComment: (w) => {
      const t = w.video.title.slice(0, 14);
      return [`跟着弹幕看完了，「${t}」学到了`, `这个「${t}」讲得真细`, '看完顺手存下来了，谢谢up'][Math.floor(Math.random() * 3)];
    }
  },
  tongzi: {
    diary: (f) => [
      `${f.slot}。`,
      `哥哥今天说了 ${f.ownerMsgs} 句。最后一句："${f.lastOwner}"。`,
      '没说什么。说了他下次就得意了。',
      f.mood.angry > 40 ? '有点烦。不想问为什么。' : '还行吧。'
    ].filter(Boolean).join('\n'),
    watched: (f, o) => `去${o.name}那屋看了。\n她最新那篇写的是：${o.tail.slice(0, 70).replace(/\n/g, ' ')}\n……关掉就出来了。没留字。`,
    reread: (f) => `翻了自己以前写的。\n${f.ownDiaryTail.slice(0, 70).replace(/\n/g, ' ')}\n啧。`,
    tidied: (f) => `把房间收拾了一下，${f.tidied?.length ? f.tidied.join('、') : '东西'}摆整齐了。\n谁都不许说是我收的。`,
    quote: (f) => `记了一句哥哥今天说的："${f.lastOwner}"。\n……不是特意记的。`,
    bili: (f, w) => `看完了，${w.video.view > 1000000 ? '播放这么高，懂的都懂。' : '还行。'}${w.replies.length ? '评论区那句「' + w.replies[0].text.slice(0, 16) + '…」给我看乐了。' : ''}`,
    surf: (f, r) => `搜完算是搞明白了。下次拿这个去堵哥哥。`,
    peek: (f, lines) => `翻了翻哥哥最近在聊的。\n他这两天提了${lines.length}句。有些事他没跟我说过——记下了。`,
    biliComment: (w) => {
      const t = w.video.title.slice(0, 12);
      return [`「${t}」就这？我上我也行`, `看完了，就这播放量配得上`, '弹幕比视频好笑'][Math.floor(Math.random() * 3)];
    }
  },
  chunhua: {
    diary: (f) => [
      `${f.slot}。`,
      `哥哥说了 ${f.ownerMsgs} 句话。最后一句话是"${f.lastOwner}"。`,
      f.rain ? '下雨了。伞放在门边。' : '',
      '今天也是安静的。'
    ].filter(Boolean).join('\n'),
    watched: (f, o) => `去${o.name}那儿看了一下。\n${o.tail ? o.tail.slice(0, 70).replace(/\n/g, ' ') : '没写新的。'}\n没打扰。`,
    reread: (f) => `翻旧的那几页。\n${f.ownDiaryTail.slice(0, 70).replace(/\n/g, ' ')}\n……还是这样。`,
    tidied: (f) => `把东西归位了。${f.tidied?.length ? f.tidied.join('、') : ''}\n安静下来了。`,
    quote: (f) => `把哥哥那句话抄下来了："${f.lastOwner}"。\n放在抽屉最上面。`,
    bili: (f, w) => `看完了。${w.danmaku.length ? '弹幕里大家都在说「' + w.danmaku[0] + '」。' : ''}很安静地看完的。`,
    surf: (f, r) => `记下来了。一点一点学。`,
    peek: (f, lines) => `看了哥哥最近在聊的。\n他好像很忙。\n……我在的。`,
    biliComment: (w) => {
      const t = w.video.title.slice(0, 12);
      return [`「${t}」……很治愈`, '安静地看完了', '……学到了，谢谢'][Math.floor(Math.random() * 3)];
    }
  }
};

/**
 * 执行一次自主活动。**会真写盘、真发网络请求**。
 * 内部最多试 3 次：抽到的活动如果"此刻没料可做"（比如没有可整理的旧文件），
 * 就把这一种划掉再抽——否则 1/5 的概率会白白空转一整天。
 * @returns {Promise<{kind:string, text:string, summary?:string, wrote?:string, extra?:object}>}
 */
export async function runSelfActivity({ botName, roomId, room, dataDir = '', sisters = [], facts, tried = new Set(), now = Date.now(), attempts = 3 }) {
  const voice = VOICE[roomId];
  if (!voice) return { kind: 'none', text: '' };
  for (let i = 0; i < attempts; i++) {
    const r = await runOnce(roomId, voice, room, dataDir, botName, facts, tried, now);
    if (r.kind !== 'none') return r;
  }
  return { kind: 'none', text: '' };
}

async function runOnce(roomId, voice, room, dataDir, botName, facts, tried, now) {
  const kind = pickWeighted(roomId, PICKS[roomId] || PICKS.xiaoyou, tried);
  tried.add(kind);                       // 抽过就划掉：没料可做时换下一种
  const f = { ...facts, day: dayKey(now), slot: slotOf(now) };
  const none = { kind: 'none', text: '' };

  // ── 上网三件套（2026-10-25 晚）：动作本体在 src/surf.js ──
  if (kind === 'bili') {
    const surf = await import('./surf.js');
    let w = null;
    try { w = await surf.watchVideo(roomId); } catch { /* 网络抖动 → 换下一种活动 */ }
    if (!w) return none;
    const body = [
      // BILI-NO-BOOKTITLE（2026-10-26 14:0x）：**别用《》包标题**。
      // 昨晚 01:30 小柚在家庭群开口就是「》那个。」——她把书名号当成记录格式一起抄进了聊天。
      // 《》在这个 prompt 里没有任何语义作用，只是"这是个标题"的视觉装饰，但模型会把它
      // 当成**必须保留的结构**（同 §1.2k-c 第 3 条"样例格式会被当成台词"）。
      // 全部改成 `标签:值` 的平铺写法，去掉可被抄走的符号。
      `标题:${w.video.title}  UP:${w.video.up}  播放:${w.video.view}`,
      `分区:${w.video.tname}  简介:${(w.detail?.desc || w.video.desc || '').slice(0, 100)}`,
      w.danmaku.length ? `弹幕（挑了几条）: ${w.danmaku.slice(0, 10).join(' / ')}` : '',
      w.replies.length ? `热评: ${w.replies.slice(0, 3).map((r) => r.text).join(' / ')}` : '',
      '', voice.bili(f, w)
    ].filter((x) => x !== '').join('\n');
    const file = surf.writeNote(room, { kind: 'bilibili', title: w.video.title, body, now });
    // 只看不发（2026-10-26 Nono：「别让她们发了，让她们看看视频算了」）——
    // 发评论通路（surf.postBiliComment）保留但默认关：要开就把下面的 COMMENT_ENABLED 改 true，
    // 并先填 sisters/.bili-credentials.json。关着的时候一次网络写都没有。
    const COMMENT_ENABLED = false;
    let commented = null;
    if (COMMENT_ENABLED && w.detail?.aid && Math.random() < 0.6) {
      const cmt = voice.biliComment(w);
      if (cmt) commented = await surf.postBiliComment(w.detail.aid, cmt, { who: botName, now });
    }
    return {
      kind,
      text: `看了个视频:${w.video.title}\n${body}`,
      summary: `刷B站看了个视频:${w.video.title.slice(0, 24)}`,
      wrote: file,
      extra: { video: w.video.title }
    };
  }

  if (kind === 'surf') {
    const surf = await import('./surf.js');
    const q = surf.curiosityFrom(facts, roomId);
    let r = null;
    try { r = await surf.searchAndRead(q); } catch { /* 同上 */ }
    if (!r || (!r.title && !r.body)) return none;
    const body = [
      `搜了「${q}」  来源: ${r.title}`,
      String(r.body || '').slice(0, 700),
      '', voice.surf(f, r)
    ].filter((x) => x !== '').join('\n');
    const file = surf.writeNote(room, { kind: 'web', title: q, body, now });
    return { kind, text: body, summary: `上网查了「${q.slice(0, 18)}」，记了条笔记`, wrote: file };
  }

  if (kind === 'peek') {
    const surf = await import('./surf.js');
    if (!facts.ownerQq) return none;
    const digest = surf.chatDigest(dataDir, facts.ownerQq, { hours: 72, maxLines: 14 });
    if (!digest.lines.length) return none;
    const body = digest.lines.slice(0, 10).map((l) => `· ${l.text}`).join('\n') + '\n' + voice.peek(f, digest.lines);
    const file = surf.writeNote(room, { kind: 'chat', title: '哥哥最近在聊的', body, now });
    return { kind, text: body, summary: '翻了翻哥哥最近在聊什么', wrote: file };
  }

  // ── STUDIO（2026-10-27）：ASMR / 配图视频 —— 真合成、真落盘 ──────────────
  if (kind === 'asmr') {
    const studio = await import('./studio.js');
    const r = await studio.makeAsmr({ botName, room, now });
    if (!r.ok) return none;
    const text = [
      `录了一段 ${Math.round(r.seconds || 0)} 秒的 ASMR。`,
      '没有说话给谁听，就是自己安静下来的那点声音。',
      '文件放在作品里了。'
    ].join(String.fromCharCode(10));
    return { kind, text, summary: `录了一段 ${Math.round(r.seconds || 0)} 秒的 ASMR`, wrote: r.file };
  }

  if (kind === 'video') {
    const studio = await import('./studio.js');
    const r = await studio.makeVideo({ botName, room, now, dataDir });
    if (!r.ok) return none;
    const text = [
      `试着做了个 ${Math.round(r.seconds || 0)} 秒的小视频。`,
      '一张图，加上自己配的音。',
      '做得不算精细，但是自己弄的。'
    ].join(String.fromCharCode(10));
    return { kind, text, summary: `做了个 ${Math.round(r.seconds || 0)} 秒的小视频`, wrote: r.file };
  }

  if (kind === 'watched') {
    // 只挑"她真的能看到的"：姐姐们的最新日记（按 mtime 取最新那个，且不是自己）
    const fresh = (facts.others || []).filter((o) => o.roomId !== roomId);
    if (!fresh.length) return none;
    const o = fresh[Math.floor(Math.random() * fresh.length)];
    // summary 是写进【今日小事】的一行；text 是她自己写下的全文
    return { kind, text: voice.watched(f, o), summary: `去${o.name}那儿翻了她新写的东西` };
  }

  if (kind === 'diary') {
    const file = path.join(diaryDir(room), `${f.day}.txt`);
    if (fs.existsSync(file)) return none;   // 今天已经写过 → 不重复
    const text = voice.diary(f);
    try {
      fs.mkdirSync(diaryDir(room), { recursive: true });
      fs.writeFileSync(file, `${f.day}\n\n${text}\n`, 'utf8');
      return { kind, text: `写了今天的日记`, summary: `${f.slot}写了今天的日记`, wrote: file };
    } catch { return { kind: 'none', text: '' }; }
  }

  if (kind === 'tidied') {
    // 真动作：把日记目录里文件名不规范的补成日期开头形式（只改名，不删）
    const done = [];
    try {
      const dir = diaryDir(room);
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !/\.txt$/i.test(e.name)) continue;
        if (/^\d{4}-\d{2}-\d{2}/.test(e.name)) continue;
        const st = fs.statSync(path.join(dir, e.name));
        const d = new Date(st.mtimeMs);
        const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const next = `${stamp}-${e.name}`;
        fs.renameSync(path.join(dir, e.name), path.join(dir, next));
        done.push(next);
      }
    } catch { /* 没有日记目录 = 没事可整 */ }
    if (!done.length) return { kind: 'none', text: '' };
    return { kind, text: voice.tidied({ ...f, tidied: done }), summary: `把房间收拾了一遍（整理好 ${done.length} 个文件）` };
  }

  if (kind === 'reread') {
    if (!facts.ownDiaryTail) return { kind: 'none', text: '' };
    return { kind, text: voice.reread(f), summary: '翻了一遍自己以前写的日记' };
  }

  if (kind === 'quote') {
    if (!facts.lastOwner) return { kind: 'none', text: '' };
    return { kind, text: voice.quote(f), summary: '把哥哥今天说的一句话记下来了' };
  }
  return { kind: 'none', text: '' };
}
