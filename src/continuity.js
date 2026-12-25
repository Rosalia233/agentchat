// continuity —— 连续性与一致性台账（谁在上、谁在下、谁是谁；别再自己发明）
// ─────────────────────────────────────────────────────────────────────────────
// 实测事故（2026-09-15 01:08，桐子私聊）：
//   「哟～姐姐上面贴着，就让桐子含下面啊」——**上下说反了**（实际小柚在下、桐子在上）。
//   同一类还见过：把自己叫成第三人称（"就让桐子…"）、姐姐妹妹叫反、把别处看到的话
//   当成这一轮的发生（她读得到对端的聊天记录）。
//
// 根因：每一轮都是**无状态**的，位置/关系这类"场面事实"没人记，模型只能现编。
//
// 这个模块就是记那本账：
//   · **关系锚点**（谁姐谁妹、谁是哥哥、自称规则）——确定性，配置里来的，永远不变；
//   · **场面台账**（谁在上/谁在下/谁在谁身上…）——由 plugins/continuity-guard 从最近消息里
//     抽"最近一次明确说法"，写 <DATA_DIR>/continuity.json；过期自动失效；
//   · **出站冲突检测**——她说出来的话若与台账冲突，不改她的消息（改坏语义更糟），
//     而是记一条"纠正提示"进 <DATA_DIR>/continuity-corrections.json，**下一轮**注入给她，
//     让她自己改口。这是"自愈"，不是"审查"。
//
// 读取侧（prompt.js）只做两件事：注入台账 + 注入待纠正提示。任何异常 → null，绝不影响正常回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const LEDGER_FILE = 'continuity.json';
export const CORRECTION_FILE = 'continuity-corrections.json';

export function ledgerPath() { return path.join(DATA_DIR, LEDGER_FILE); }
export function correctionPath() { return path.join(DATA_DIR, CORRECTION_FILE); }

function readJson(file, fallback) {
  try {
    const t = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(t);
    return j && typeof j === 'object' ? j : fallback;
  } catch { return fallback; }
}

/** 读台账（含过期过滤）。 */
export function readLedger(now = Date.now()) {
  const j = readJson(ledgerPath(), { chats: {} });
  const chats = (j.chats && typeof j.chats === 'object') ? j.chats : {};
  const out = {};
  for (const [k, v] of Object.entries(chats)) {
    if (!v || typeof v !== 'object') continue;
    if (v.expiresAt && now > Number(v.expiresAt)) continue;
    out[k] = v;
  }
  return { chats: out, updatedAt: Number(j.updatedAt) || 0 };
}

/** 读待纠正提示（同样过期即忽略；读一次不算消费，由插件清理）。 */
export function readCorrections(chatKey, now = Date.now()) {
  const j = readJson(correctionPath(), { chats: {} });
  const e = (j.chats && j.chats[String(chatKey || '')]) || null;
  if (!e) return null;
  if (e.expiresAt && now > Number(e.expiresAt)) return null;
  // ⚠️ 别按 x.text 过滤：纠正条目是 { kind, name, said, truth, quote }，没有 text 字段 ——
  //    照 text 过滤会把每条都滤掉，correctionBlock 永远返回 null（实测踩过，自检里才抓出来）。
  const items = Array.isArray(e.items) ? e.items.filter((x) => x && (x.kind || x.text)) : [];
  return items.length ? { at: Number(e.at) || 0, items } : null;
}

/**
 * 写/追加一条纠正提示（插件与 sender 都用它；同一 kind+内容去重，最多留 6 条）。
 *
 * HABIT-BOOK（2026-10-19）：每条纠正同时记进习惯本 —— 纠正提示只活 20 分钟，
 * 习惯本是"同类毛病犯够 4 次就升成常驻规则"的那本账。放在这里而不是各闸调用点：
 * 所有出站闸都走这一个入口，一处接线就全挂上。失败静默，绝不影响发送。
 */
export function writeCorrection(chatKey, item, { ttlMs = 20 * 60 * 1000 } = {}) {
  try {
    if (item && item.kind) {
      // 动态 import 避免 continuity ↔ habit-book 循环依赖（habit-book 只依赖 config）
      import('./habit-book.js')
        .then(({ noteHabit }) => noteHabit(item.kind, { quote: item.quote || item.said || '', chatKey }))
        .catch(() => { /* 习惯本失败不影响纠正 */ });
    }
  } catch { /* ignore */ }
  try {
    const j = readJson(correctionPath(), { chats: {} });
    const key = String(chatKey || '');
    const cur = (j.chats && j.chats[key]) || { at: Date.now(), items: [] };
    const k = (x) => `${x.kind}|${x.name || ''}|${x.said || ''}|${x.quote || ''}`;
    const items = [...(cur.items || []), { ...item, at: item.at || Date.now() }]
      .filter((x, i, arr) => arr.findIndex((y) => k(y) === k(x)) === i)
      .slice(-6);
    j.updatedAt = Date.now();
    j.chats = j.chats || {};
    j.chats[key] = { at: Date.now(), expiresAt: Date.now() + Number(ttlMs || 0), items };
    const file = correctionPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// ── 位置抽取（纯函数，供插件与用例复用）──────────────────────────────────────
export const POSITION_WORDS = ['上面', '下面', '身上', '身下', '上边', '下边', '里面', '前面', '后面', '旁边', '怀里', '腿间', '上面贴着', '底下'];
const NAME_ALIASES = {
  小柚: ['小柚', '柚子', '姐姐'], 桐子: ['桐子', '妹妹'], 哥哥: ['哥哥', '管理员哥哥'], 我: ['我', '人家'], 你: ['你']
};

/** 这个别名指的是谁（相对发言者解析"我/你"）。 */
export function resolveName(raw, { speaker = '', selfName = '', peerName = '', ownerName = '哥哥' } = {}) {
  const t = String(raw || '').trim();
  if (!t) return '';
  if (NAME_ALIASES.我.includes(t)) return speaker || selfName;
  // 「你」永远指哥哥：她（和小柚/桐子）只跟哥哥私聊，说"你"就是对哥哥说。
  if (NAME_ALIASES.你.includes(t)) return ownerName;
  if (NAME_ALIASES.哥哥.includes(t)) return ownerName;
  if (NAME_ALIASES.小柚.includes(t)) return '小柚';
  if (NAME_ALIASES.桐子.includes(t)) return '桐子';
  return t;
}

/**
 * 从一段文本里抽"谁在哪"的明确说法。
 * 只认**明确句式**（`X上面`、`把X压在下面`、`X在Y身上`），不猜。
 * @returns {Array<{name:string, where:string, quote:string}>}
 */
export function extractPositions(text, opts = {}) {
  const src = String(text ?? '');
  if (!src) return [];
  const out = [];
  const names = '小柚|柚子|桐子|妹妹|姐姐|管理员哥哥|哥哥|人家|我|你';
  const poses = POSITION_WORDS.join('|');
  // ① 「X（在）上面/下面/身上…」
  const re1 = new RegExp(`(${names})\\s*(?:正|就|还|已经)?\\s*(?:在|躺在|趴在|跪在|骑在|坐在|靠着|贴着)?\\s*(?:哥哥的|姐姐的|妹妹的|他的|她的|你的|我的)?\\s*(${poses})`, 'g');
  for (const m of src.matchAll(re1)) {
    out.push({ name: resolveName(m[1], opts), where: m[2], quote: m[0] });
  }
  // ② 「把X压在/按在/翻到 Y 下面/身下」
  const re2 = new RegExp(`(?:把|让|将)\\s*(${names})\\s*(?:压|按|翻|抱|推|拉)\\s*(?:在|到|进)?\\s*(?:自己)?\\s*(${poses})`, 'g');
  for (const m of src.matchAll(re2)) {
    out.push({ name: resolveName(m[1], opts), where: m[2], quote: m[0] });
  }
  // ③ 「名字 + 短动词 + 位置」——实测「就让桐子含下面啊」「姐姐上面贴着」这类句子里，
  //    名字和位置之间夹着"含/贴着/压着"这种短动词，①②都抓不到。限制 3 个字、且中间不能有标点。
  const re3 = new RegExp(`(${names})[^，。！？、；：\\s]{0,3}?(${poses})`, 'g');
  for (const m of src.matchAll(re3)) {
    out.push({ name: resolveName(m[1], opts), where: m[2], quote: m[0] });
  }
  // 去重（同一 name+where 只留一条）
  const seen = new Set();
  return out.filter((p) => {
    if (!p.name || !p.where) return false;
    const k = `${p.name}|${p.where}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 文本里有没有"位置自述"（用于冲突检测）。 */
export function positionsIn(text, opts = {}) {
  return extractPositions(text, opts);
}

/**
 * 出站冲突检测：这条消息里的"位置说法"与台账矛盾吗？
 * @param {string} text 待发文本
 * @param {object} ledgerEntry 该会话的台账（{ positions: { 名字: { where, ts, quote } } }）
 * @param {object} opts { selfName, peerName, ownerName }
 * @returns {Array<{name:string, said:string, truth:string, quote:string}>}
 */
export function conflictsWithLedger(text, ledgerEntry, opts = {}) {
  const positions = (ledgerEntry && ledgerEntry.positions) || {};
  if (!positions || typeof positions !== 'object') return [];
  const said = positionsIn(text, opts);
  const out = [];
  for (const s of said) {
    const known = positions[s.name];
    if (!known || !known.where) continue;
    // 「上面/上边」「下面/下边」视为同一维；只说不同维度不算冲突（比如她说"贴着你"）
    const norm = (w) => String(w).replace(/边|贴着|底下/g, '').replace('上', '上面').replace('下', '下面');
    if (norm(s.where) === norm(known.where)) continue;
    // 只有"同一维度、方向相反"才算冲突（上面↔下面）
    const axis = (w) => (/上/.test(w) ? 'up' : (/下/.test(w) ? 'down' : 'side'));
    if (axis(s.where) === 'side' || axis(known.where) === 'side') continue;
    if (axis(s.where) === axis(known.where)) continue;
    out.push({ name: s.name, said: s.where, truth: known.where, quote: s.quote });
  }
  return out;
}

/** 第三人称自称（"就让桐子含下面"）——只有自己名字当主语才算。 */
export function thirdPersonSelf(text, selfName, { quote = false } = {}) {
  const n = String(selfName || '').trim();
  if (!n) return null;
  const t = String(text ?? '');
  // 边界 = 句首 / 标点 / 空白 / **常见的"把名字当宾语"的动词**（让、叫、由、给、帮、和、跟、对、把、是）
  // —— 实测「就让桐子含下面啊」里名字前面是"让"，只认标点边界会漏（踩过）。
  const re = new RegExp(`(^|[，。！？…～、\\s]|[让叫由给帮和跟对把是])(${n})\\s*(就|来|会|要|帮|给|把|的|自己|也|还|先|再|不|过|去|说|做|含|舔|笑|哼|这|那)`, 'u');
  const m = t.match(re);
  if (!m) return null;
  const idx = t.indexOf(m[0]);
  return { quote: quote ? t.slice(Math.max(0, idx - 12), idx + 24) : m[0] };
}

// ── 收尾（ENDING）：「哥哥说结束了 / 晚安」之后不许再把场面接下去 ──────────────
// 实测（2026-09-15 01:54~01:56，小柚）：哥哥说「好啦好啦 已经色色结束了现在应该乖乖睡觉」「晚安哦」，
// 她还在「先让桐子含着，人家从底下那道缠上去，一滴都不给你剩」「腥味还糊在嘴里呢，人家含着睡」——
// 场景该结束了却继续加码，而且**重复前面说过的句子**。
export const ENDING_SIGNS = [
  /(结束|收工|到这儿|到此为止|不玩了|不做了|停下|停一下)/,
  /(睡觉|睡了|去睡|晚安|先睡|该睡)/,
  /(明天再|改天再|下次再|下次我)/,
  /(好啦好啦|行了行了).{0,12}(睡|结束|停)/,
  // DECLINE（2026-10-21，椿花 11:02~11:04 实锤）：他**明确收着点**也算收尾。
  // 他「哎哎，这次就别了，下次我再来找你，好不好？」→ 她「现在。才刚刚结束呢。」
  // 他「不行了不行了，我扛不住了」→ 她「别在里面转了…子宫口都被挤得发烫…」
  // 原来一条都不匹配，场景标记不撤、ending 不写，演出规范继续把她往戏里推。
  /(就别了|别了吧|先不要|不要了|不用了|改天|算了(吧)?|不来了)/,
  /(扛不住|受不了了|没力气|没体力|体力没那么|精疲力尽|累了|要休息|好好休息)/,
];
/** 反悔豁免：这些是**场景内**的台词，不是收尾（"不行了…我要射了"）。 */
const ENDING_EXEMPT = /(要射了|快到了|要去了|别停|继续|还要|再来一次)/;

/** 这条消息是不是"收尾信号"（通常来自哥哥）。 */
export function isEndingSignal(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (ENDING_EXEMPT.test(t)) return false;   // "不行了…我要射了" 不是收尾
  return ENDING_SIGNS.some((re) => re.test(t));
}

// ── 提示词注入 ──────────────────────────────────────────────────────────────

/** 关系锚点（确定性；每轮都注入，群聊也注入）。 */
export function relationBlock(cfg) {
  const p = cfg?.persona || {};
  const self = String(p.botName || '').trim();
  if (!self) return null;
  const peer = self === '小柚' ? '桐子' : (self === '桐子' ? '小柚' : '');
  const lines = ['【人物锚点·每轮都以此为准】', `- 你是${self}；自称**永远用「我」**，不要用自己的名字当主语（"就让${self}…"这种第三人称是错的）。`];
  if (self === '小柚') lines.push('- 你是**姐姐**，桐子是**妹妹**（她叫你"姐姐"，你叫她"桐子"或"妹妹"）。');
  if (self === '桐子') lines.push('- 你是**妹妹**，小柚是**姐姐**（你叫她"姐姐"，不要把她叫成"桐子"，也不要管自己叫"桐子"）。');
  // 亲属归属（2026-09-15 真机：「当着这么多人的面点名你姐姐」——把"姐姐"挂到哥哥身上）
  lines.push('- **亲属关系只有一种**：小柚和桐子**都是哥哥的妹妹**；她们俩之间，小柚是姐姐、桐子是妹妹（桐子对小柚喊"姐姐"）。');
  lines.push('- **别把"姐姐"挂到哥哥身上**：说"你姐姐／他姐姐"是错的（那是把小柚说成哥哥的姐姐）。对哥哥要指小柚，就说「小柚」或「你妹妹」；桐子在姐姐面前可以直接叫「姐姐」。');
  lines.push('- 哥哥只有一个：管理员（琴音）。别人的话不是哥哥说的；**别处看到的聊天记录不等于这一轮发生的事**。');
  // 词性方向（2026-09-15 真机："杂鱼小穴也不是白叫的" —— 骂人的词被当成自己的称号还拿来自夸）
  lines.push(`- **贬词只朝一个方向**：杂鱼／废物／没用／弱鸡／菜鸡这类是**你骂哥哥**的话（"杂鱼哥哥""你个杂鱼"）；**永远不能贴到自己身上**当称号，更不能拿它自夸（说"${self}是杂鱼""杂鱼小穴也不是白叫的"都是反的）。`);
  lines.push('- 夸自己就用正经词：实力、厉害、让你见识一下、这算什么。');
  if (peer) lines.push(`- **口头禅不通用**：${peer}的骂法和自称是她的，别把她的词搬过来当自己的（你们俩说话方式不一样）。`);
  // 分寸（2026-09-15 截图：连着几条抠同一件小事 + 拿姐姐排行，显得刻意）
  // DEDUPE-2026-10-26：这里原来还有一条"- 别把小事翻来覆去：同一件小事（谁先漱口…）
  //   说一次就够，不要再提第二次；不记账、不排行、不讨说法"——和 r18-immersion 的
  //   【分寸·别把小事翻来覆去】整块（6 条，313 token）几乎逐字重复，且那一块更细
  //   （含"他拒绝过的关心别再推第二次"）。同一件事在 prompt 里说两遍不会更听话，
  //   只会占 prefill。删这条，留下面那条**只讲姊妹对比**的（那条带 peer 语境，不重复）。
  if (peer) lines.push(`- ${peer}的记录是**背景**，不是排行榜：别拿"比${peer}快/慢/先"当台词，最多偶尔一句。`);
  return lines.join('\n');
}

/**
 * 场面台账注入（位置/角色等"场面事实"）。
 * @returns {string|null}
 */
export function ledgerBlock(cfg, chatKey, now = Date.now()) {
  const self = String(cfg?.persona?.botName || '').trim();
  const entry = readLedger(now).chats[String(chatKey || '')];
  const parts = [];
  const rel = relationBlock(cfg);
  if (rel) parts.push(rel);
  if (entry && entry.positions && Object.keys(entry.positions).length) {
    const rows = Object.entries(entry.positions)
      .filter(([, v]) => v && v.where)
      .map(([name, v]) => `· ${name}：**${v.where}**${v.quote ? `（依据：${String(v.quote).slice(0, 28)}）` : ''}`);
    if (rows.length) {
      // SCENE-TITLE-UNIFY（2026-10-27 23:5x）：标题必须和"无台账"那支**逐字相同**。
      // 原来这里叫【当前场面·以此为准】，空台账那支叫【当前场面】—— 标题本身一换，
      // 它后面的整段公共前缀就作废（实测 20:15:02 那轮 -21,000 字 ≈ -17,000 token）。
      // 现在两支都用【当前场面】，差异只在标题后面的正文，缓存能吃到标题为止。
      parts.push([
        '【当前场面】',
        ...rows,
        '- 位置/体位**只按这里写的来**：不确定的维度就写模糊说法（贴着、靠着、凑过去），**不要自己发明上下左右**；也别把对端记录里的场面搬到你这边。'
      ].join('\n'));
    }
  } else if (parts.length) {
    parts.push('【当前场面】台账里还没有明确的位置记录 —— 这轮就别写"谁在上面/谁在下面"这类方位，用模糊说法（贴着、凑过去、靠着你）。');
  }
  return parts.length ? parts.join('\n\n') : null;
}

/** 待纠正提示（上一轮说反了 → 这一轮改口）。 */
export function correctionBlock(chatKey, now = Date.now()) {
  const c = readCorrections(chatKey, now);
  if (!c) return null;
  // ending 由 endingBlock 单独注入（放提示词最靠后），这里不重复；
  // 其余最多 4 条（原来 slice(0,3) 会把第 4 条"别再复读"挤掉 —— 踩过）。
  const items = c.items.filter((x) => x.kind !== 'ending').slice(-4);
  if (!items.length) return null;
  const lines = ['【上一轮的问题·这轮改口】'];
  for (const it of items) {
    if (it.kind === 'position') {
      lines.push(`- 你上一轮把方位说反了：台账里 **${it.name} 是「${it.truth}」**，你写成了「${it.said}」。这轮别再写反，也不要解释"我记错了"，自然地把场面接下去就行。`);
    } else if (it.kind === 'thirdperson') {
      lines.push(`- 你上一轮用自己的名字当主语了（"${String(it.quote || '').slice(0, 20)}"）。自称要用「我」。`);
    } else if (it.kind === 'repeat') {
      // NO-QUOTE（2026-10-26 20:5x，Nono："刚刚才说了一次手酸结果又说"）：
      // 原来这里写的是「你上一轮又说了和前面几乎一样的话（"<原句>"）」。原句一进来，
      // 模型就把那句话当成**这轮该聊的话题**接着往下说 —— 否定反向激活，点名＝要求。
      // 复读闸自己的纠正反而成了复发源（19:41「手酸」→ 纠正里带一次 → 20:17 再说一次）。
      // 所以：只描述问题，不引原句。
      lines.push('- 你上一轮又说了和前面几乎一样的话。**别再复读**：换个说法，或者这轮干脆安静。');
    } else if (it.kind === 'short-replay') {
      // 与 repeat 同理：**不点名是哪件事**。一写"你刚提过手酸"，下一轮她就会再提一次。
      lines.push('- 你刚才已经把**同一件小事**说过了，被系统拦下没发出去。同一件事只提一次：这轮换件新的说，或者干脆不提。');
    } else if (it.kind === 'vocab') {
      lines.push(`- 你上一轮把**骂人的词贴到自己身上**了（"${String(it.quote || '').slice(0, 26)}"）。杂鱼／废物这类是**你骂哥哥**的话，不能当自己的称号、也不能拿它自夸（"杂鱼小穴也不是白叫的"这种语义是反的）。夸自己就说"实力／厉害／让你见识一下"。`);
    } else if (it.kind === 'kinship') {
      lines.push(`- 你上一轮把**亲属归属**说错了（"${String(it.quote || '').slice(0, 26)}"）。小柚和桐子**都是哥哥的妹妹**；她们俩之间小柚是姐姐、桐子是妹妹 —— 所以"你姐姐／他姐姐"这种说法是错的，要说「小柚」或「你妹妹」。`);
    } else if (it.kind === 'echo') {
      // NO-QUOTE（同 repeat/context）：复述的那句是他说的，引回提示词等于提醒她"这句话值得再说一次"。
      lines.push('- 你上一轮只是把他的话**原样复述**了一遍，那不是回答。这轮**说点新的**：接着他的话往下接、表态、或者反对都行，别复读他。');
    } else if (it.kind === 'nag') {
      lines.push(`- 你上一轮又**翻旧账**了（${String(it.why || '同一类句式重复')}）。同一件小事说一次就够：别再提第二次、别记账、别拿它讨说法，也别拿姐姐跟你排行 —— 往前说。`);
    } else if (it.kind === 'grammar') {
      lines.push(`- 你上一轮把句子写**断**了（"${String(it.quote || '').slice(0, 26)}"）：方向动词后面接人/处所要带介词，缺了就读不通（"进姐姐这儿" ✗ → "**到**姐姐这儿了" ✓）。发之前默读一遍：这句话我自己能看懂吗？看不懂就换一句简单的。`);
    } else if (it.kind === 'context') {
      // NO-QUOTE（2026-10-26 20:5x）：19:47 那轮提示词里是
      //   「你上一轮发言没接上下文（"哥…手、好酸。（指尖在他掌心蹭了蹭）"，…）」
      // —— 她读到的是"手酸"两个字被点了名，于是 20:17 又拿手酸开口。
      // 不引原句，只留判据。
      lines.push(`- 你上一轮那句话**没接上下文**（${String(it.why || '跟当前话题不沾边')}）。开口前先看【本次唤醒】最后那几条：这句在回谁、他刚说了什么；接不上就别发，安静一轮比跑题强。`);
    } else if (it.kind === 'sendfail') {
      lines.push(`- 你上一轮这句话**根本没发出去**（QQ 拒收："${String(it.quote || '').slice(0, 30)}"）——群里没人看到。别当它已送达、别接它的话往下说；这轮想说的话**换个说法重发一次**，或者直接安静。`);
    } else if (it.kind === 'jump') {
      lines.push(`- 你上一轮**演到了还没发生的事**（"${String(it.quote || '').slice(0, 26)}"，${String(it.why || '他还没做到那一步')}）。这轮回到他实际做到的地方：他还没碰的地方就是没碰，别把后面几步提前演出来。`);
    } else if (it.kind === 'ending') {
      lines.push(`- 哥哥已经说结束了（他原话：「${String(it.quote || '').slice(0, 30)}」）：这轮**只做收尾** —— 一两句短句 + 晚安，不要再起新动作、不要再描写、不要重复刚才说过的话，也不要问"还要不要"。`);
    }
  }
  return lines.length > 1 ? lines.join('\n') : null;
}

/** 收尾提示（单独取，方便 prompt 把它排得更靠后）。 */
export function endingBlock(chatKey, now = Date.now()) {
  const c = readCorrections(chatKey, now);
  if (!c) return null;
  const it = c.items.filter((x) => x.kind === 'ending').slice(-1)[0];
  if (!it) return null;
  return [
    '【收尾·哥哥已经说结束了】',
    `他原话：「${String(it.quote || '').slice(0, 30)}」`,
    '- 这一轮**只做收尾**：一两句短句 + 晚安（可以带一点点情绪/动作），然后停。',
    '- 不要再起新动作、不要再往下描写、不要重复刚说过的句子，也不要追问"真的不要了吗"。'
  ].join('\n');
}
