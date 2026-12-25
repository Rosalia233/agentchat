// people-roster.js —— 【本群的人】对照表：把"名字"和"QQ 号 / 是不是哥哥"对上
//
// ── 为什么需要 ────────────────────────────────────────────────────────
//   人设卡里写着「管理员哥哥有且只有一位就是 QQ：3292181367」，
//   但提示词里的聊天记录**只显示名字，不显示 QQ 号**（见 prompt.js 的 formatEntry）。
//   于是 4B 拿到的是两套对不上的信息：
//       人设：「哥哥 = QQ 3292181367」
//       记录：「藤田琴音模型机娘喷涂代工：…」「明日の花は昨日咲いていた：关我什么事」
//   —— 它没法把名字映射到"哥哥"，就出现了"把群友当哥哥""引用无关的人"。
//
//   这张表就是把两套信息焊在一起：每一行 = 名字（QQ 号）[别名] [← 你的哥哥]。
//   本地数据，零 token 成本以外的开销就是表本身的几十个字。
import { displayNameOf } from './util.js';

const ROSTER_HEAD = '【本群的人】（名字 ↔ QQ 号对照，用来认人）';

/**
 * 组装人物对照表。
 * @param {object} o
 * @param {object} o.store    ChatStore
 * @param {object} o.memory   MemoryStore
 * @param {string} o.chatKey
 * @param {object} o.cfg      全量 config
 * @param {string} o.ownerQq  管理员/哥哥的 QQ（人设卡里那个人）
 * @param {string[]} o.hintIds 本轮最相关的人（触发批 + 过去状态里出现的 senderId），排前面
 * @param {number} o.maxPeople
 * @param {number} o.maxChars
 * @returns {string}
 */
export function buildPeopleRoster({
  store, memory, chatKey, cfg,
  ownerQq = '', hintIds = [], maxPeople = 12, maxChars = 700,
  // PLATFORM-OWNER（2026-10-31）：自有平台的"主人"不是用 QQ 认的，是账号 ID。
  // 群里丢了 QQ 号这条线就断，所以平台会话把 ownerId / groupOwnerId 直接传进来。
  ownerId = '', ownerName = '', groupOwnerId = '', groupOwnerName = ''
} = {}) {
  if (!store || !chatKey) return '';
  const people = new Map();   // uid -> { uid, name, aliases, impressions, lastTs, hits }

  const touch = (uid, name, ts = 0) => {
    const k = String(uid || '');
    if (!k) return;
    if (!people.has(k)) people.set(k, { uid: k, name: '', aliases: [], impressions: 0, lastTs: 0, hits: 0 });
    const p = people.get(k);
    if (name) p.name = String(name);
    if (ts > p.lastTs) p.lastTs = ts;
    p.hits += 1;
  };

  // ⓪ NAME-INDEX：对照表只放 12 行，但"这个人叫什么"要查得到。
  //   ① 的窗口只有 80 条 —— 477 人的大群 ≈ 几分钟的流水，被 @ 的人、主人的名字都可能落在窗口外。
  //   这里单独扫一个更宽的窗口做"名字字典"，只用于解析名字，不参与占行数决策。
  const nameIndex = new Map();   // uid -> 最近一次群名片
  try {
    for (const m of (store.recent(chatKey, { limit: 400 }) || [])) {
      if (!m || m.self || !m.senderId) continue;
      const nm = String(m.senderName || '').trim();
      if (nm) nameIndex.set(String(m.senderId), nm);
    }
  } catch { /* ignore */ }

  // 平台会话用账号 ID 认主人；QQ 家庭群还是看 QQ 号。两个都留，谁在就用谁。
  const owner = String(ownerQq || '').trim();
  const platformOwner = String(ownerId || '').trim();
  const platformOwnerLabel = String(ownerName || '').trim();

  // ① 最近聊天记录里出现的人（这是"本群的人"最真实的来源）
  try {
    for (const m of (store.recent(chatKey, { limit: 80 }) || [])) {
      if (!m || m.self) continue;
      touch(m.senderId, m.senderName, Number(m.ts) || 0);
    }
  } catch { /* ignore */ }

  // ② 印象库里的人（哪怕最近没说话，有档案就说明认识）
  try {
    for (const mem of (memory?.members?.(chatKey) || [])) {
      const uid = String(mem.userId || '');
      if (!uid || uid === '_meta') continue;
      touch(uid, mem.name);
      const p = people.get(uid);
      if (p) {
        p.aliases = (mem.aliases || []).map(String).filter(Boolean).slice(0, 3);
        p.impressions = (mem.impressions || []).length;
      }
    }
  } catch { /* ignore */ }

  // ②.5 OWNER-PIN：**主人一定要在表里**。哪怕他一天没说话、也没有印象档案。
  //   修的是一个实测事故（2026-09-15）：主人忙起来没在最近 80 条里出现 → 表里没有他那一行，
  //   但收口句照旧说"除了标★的那一位，别人都不是你哥哥" —— ★ 根本不存在，模型只能自己猜谁是我哥。
  //   2026-09-28 二修（Nono："乱认人乱喊别人哥哥"实锤）：nameIndex 只有 400 条窗口——
  //   他半天没在大群说话 → OWNER-PIN 摸不到他的群名片 → 那行渲染成「3292181367（QQ
  //   3292181367；★…）」——名字栏是裸 QQ 号。聊天记录里只显示名片（"藤田琴音大魔王"），
  //   模型拿着"3292181367"对不上"藤田琴音大魔王"→ 不知道谁是哥哥 → 对玖璃/小青蛙喊哥哥。
  //   修：主人名字三级兜底（nameIndex 400 → 专扫 2000 条深窗 → 记忆档案别名）。
  const pinOwner = (uid, label) => {
    if (!uid) return;
    let nm = nameIndex.get(uid) || '';
    if (!nm) {
      try {
        for (const m of (store.recent(chatKey, { limit: 2000 }) || [])) {
          if (m && !m.self && String(m.senderId || '') === uid && String(m.senderName || '').trim()) { nm = String(m.senderName).trim(); break; }
        }
      } catch { /* 深窗失败继续 */ }
    }
    if (!nm) {
      try {
        for (const mem of (memory?.members?.(chatKey) || [])) {
          if (String(mem.userId || '') === uid) { nm = String(mem.name || (mem.aliases || [])[0] || '').trim(); break; }
        }
      } catch { /* 记忆失败继续 */ }
    }
    touch(uid, nm || label || '');
  };
  // 平台会话：主人按账号 ID 钉进表里（QQ 号那套在这里用不上）。
  if (platformOwner && platformOwner !== owner) pinOwner(platformOwner, platformOwnerLabel);
  if (groupOwnerId && String(groupOwnerId) !== platformOwner) pinOwner(String(groupOwnerId), groupOwnerName);
  if (owner) {
    let ownerName = nameIndex.get(owner) || '';
    if (!ownerName) {
      try {
        for (const m of (store.recent(chatKey, { limit: 2000 }) || [])) {
          if (m && !m.self && String(m.senderId || '') === owner && String(m.senderName || '').trim()) {
            ownerName = String(m.senderName).trim();
            break;
          }
        }
      } catch { /* 深窗失败继续 */ }
    }
    if (!ownerName) {
      try {
        for (const mem of (memory?.members?.(chatKey) || [])) {
          if (String(mem.userId || '') === owner) {
            ownerName = String(mem.name || (mem.aliases || [])[0] || '').trim();
            break;
          }
        }
      } catch { /* 记忆失败继续 */ }
    }
    touch(owner, ownerName);
  }

  // ③ 本轮最相关的人提权（正在跟她说话的人）
  const hint = new Set((hintIds || []).map(String));
  for (const uid of hint) if (uid && !people.has(uid)) touch(uid, nameIndex.get(uid) || '');

  const rows = [...people.values()]
    // HINT-KEEP：名字解析不到的人**不许被静默丢掉** —— 正在跟她说话的那位没名字，
    // 也必须有行（渲染成"正在跟你说话的这位"），否则她根本不知道在跟谁讲。
    .filter((p) => p.name || p.aliases.length || p.impressions || (owner && p.uid === owner) || (platformOwner && p.uid === platformOwner) || hint.has(p.uid))
    .sort((a, b) => {
      // CACHE-STABLE（2026-10-28）：原来第三级按 lastTs（最近发言时间）排 —— 谁刚说了话谁就往上跳，
      // 一行位移 = 整段【本群的人】重写 = 后面 7,000+ 字用户提示全部退出前缀缓存。
      // 实测同一群相邻两轮 cp 只剩 602~704 字，9.6s 变 86s。
      // 现在只留两级：哥哥永远第一（固定），本轮相关的人提权（本来就该看本轮）。
      // 其余按 QQ 号升序 —— 绝对稳定，跨轮跨天都不变。
      if (owner || platformOwner) {
        const pin = owner || platformOwner;
        if (a.uid === pin) return -1;
        if (b.uid === pin) return 1;
      }
      const ha = hint.has(a.uid) ? 1 : 0, hb = hint.has(b.uid) ? 1 : 0;
      if (ha !== hb) return hb - ha;
      return String(a.uid).localeCompare(String(b.uid));
    });

  const lines = [];
  let used = ROSTER_HEAD.length + 1;
  const isPlatform = Boolean(platformOwner || groupOwnerId);
  for (const p of rows.slice(0, Math.max(1, maxPeople))) {
    const isQqOwner = Boolean(owner) && p.uid === owner;
    const isPlatformOwner = Boolean(platformOwner) && p.uid === platformOwner;
    const isOwner = isQqOwner || isPlatformOwner;
    const isGroupOwner = Boolean(groupOwnerId) && p.uid === String(groupOwnerId);
    // 名字解析不出来也要给个能读懂的身份标签（不能空着，更不能因此丢掉这行）
    const who = displayNameOf(p.uid, p.name, cfg) || p.name
      || (isOwner ? (isPlatformOwner ? '你的主人' : '管理员哥哥') : (hint.has(p.uid) ? '（正在跟你说话的这位）' : p.uid));
    // 平台账号不是 QQ 号：写「QQ xxxx」会让模型以为那是 QQ，认人时对不上。
    const bits = [isPlatform ? `ID ${p.uid}` : `QQ ${p.uid}`];
    const alias = (p.aliases || []).filter((a) => a && a !== who && a !== p.name).slice(0, 2);
    if (alias.length) bits.push(`也叫 ${alias.join('、')}`);
    if (isOwner) bits.push(isPlatformOwner ? '★你的主人（唯一）' : '★你的管理员哥哥（唯一）');
    if (isGroupOwner) bits.push('群主');
    // CACHE-KILL（2026-10-28）：这里原来会拼 `有 ${p.impressions} 条印象`。
    // 条数会随每次记忆整理 ±1 —— 一个数字的变化让【本群的人】整段位移，
    // 后面 7,000+ 字的用户提示全部失去前缀缓存（实测同群相邻两轮 cp=602/8133，
    // 9.6s 变 86s）。条数本身对她毫无用处：她知道谁是谁就够了，
    // 具体印象在【对群友的印象】里本来就会给。删掉这条，只剩稳定字段。
    const line = `- ${who}（${bits.join('；')}）`;
    if (used + line.length > maxChars && lines.length) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return '';
  // ★-TAIL-GUARD：收口句说的是"标★的那位"，那**必须真的有一行 ★**。
  // 没有★行还这么说，等于告诉模型"你哥在表里"而表里根本没有他 —— 它只能猜（2026-09-15 实测）。
  const hasOwnerRow = !!owner && lines.some((l) => l.includes(`QQ ${owner}`));
  const hasPlatformOwnerRow = !!platformOwner && lines.some((l) => l.includes(`ID ${platformOwner}`));
  // ── KIN-SCOPE（2026-10-29，Nono："经常分不清该怎么说话"）──────────────────
  // 病灶：原来无论表里有什么人，收口句都写「对其他人用普通群友分寸」。
  // 家庭群实测（小柚 group:873450564）：桐子 1273407019、椿花 1366742864 明明是她
  // 一个代码跑出来的亲妹妹，却被这句话降级成"普通群友"——于是她对妹妹用群友腔
  // （客套、「您」、生分），对真群友又用家人腔（乱撒娇、乱喊哥）。
  // 修：把姊妹单独点名，分寸分层写清楚。名单从 cfg.store.peerBots（名字）+ 人设卡
  // roleText 里的 QQ 推导，两条都有才标——不猜。
  const kin = [];
  const selfName = String(cfg?.persona?.botName || '').trim();
  try {
    const peerNames = new Set((Array.isArray(cfg?.store?.peerBots) ? cfg.store.peerBots : []).map((x) => String(x || '').trim()).filter(Boolean));
    if (peerNames.size) {
      const roleText = String(cfg?.persona?.roleText || '');
      for (const p of rows) {
        if (owner && p.uid === owner) continue;
        const nm = String(p.name || '').trim();
        if (!nm || !peerNames.has(nm)) continue;
        // SELF-SKIP（2026-10-29）：peerBots 里有她自己，原来会把"椿花（QQ …）"
        // 写成她自己的妹妹——椿花读到的就是「你自己是你妹妹」，排行更乱。
        if (selfName && nm === selfName) continue;
        // 只认人设卡里真写着这个 QQ 的（防止同名的群友被误认成妹妹）
        if (roleText && !roleText.includes(p.uid)) continue;
        kin.push({ name: nm, uid: p.uid });
      }
    }
  } catch { /* 推导失败就退回老收口句，绝不误伤 */ }
  // ADDRESS-CARD（2026-10-29）：两处一起修。
  //   ① 原来收口句写的是"直呼名字"——椿花卡里明明叫"大姐/二姐"，这句等于给她
  //      发了一张"随便叫名字"的许可（实锤家群里她开口就是「小柚，…」）。
  //   ② 更硬的一处：句子里写死了"亲妹妹"——椿花的提示词因此变成
  //      「桐子、小柚 是你同一个代码跑出来的亲妹妹」，排行整个倒过来。
  //      她照着这句平辈化，叫名字反而"合理"了。
  //   分寸是"家里人"，排行和称呼都交回人设卡；这里只报到"谁跟你是同源姐妹"。
  const SISTER_ORDER = ['小柚', '桐子', '椿花'];
  const botIdx = SISTER_ORDER.indexOf(String(cfg?.persona?.botName || '').trim());
  const relOf = (nm) => {
    const i = SISTER_ORDER.indexOf(String(nm || '').trim());
    if (botIdx < 0 || i < 0 || i === botIdx) return '';
    return i < botIdx ? '姐姐' : '妹妹';
  };
  const kinLine = kin.length
    ? `\n（**家里人**：${kin.map((k) => { const rel = relOf(k.name); return `${k.name}（QQ ${k.uid}${rel ? `，你${rel}` : ''}）`; }).join('、')} 是你同一个代码跑出来的亲姐妹——对她们用**家里人**的分寸：按你自己人设卡里的叫法叫（卡里写大姐就叫大姐，写姐姐就叫姐姐，没写排行才叫名字）、有话直说、可以拌嘴撒娇，不用客套、不称「您」、不把她们当外人。）`
    : '';
  // 平台群：主人是账号，不是"哥哥"——收口句另外写一套，别把 QQ 家群那套称呼带过来。
  const groupOwnerBit = groupOwnerId && String(groupOwnerId) !== platformOwner
    ? `群主 ${groupOwnerName || '另一位'}（ID ${groupOwnerId}）只是群的管理者，也不是你的主人。`
    : '';
  const tail = (platformOwner || groupOwnerId)
    ? (hasPlatformOwnerRow
      ? `\n（**除了上面标★的那一位，别人都不是你的主人**${groupOwnerBit ? `；${groupOwnerBit}` : '。'}对其他人用普通群友的分寸。）`
      : (platformOwner
        ? `\n（**你的主人是 ID ${platformOwner}${platformOwnerLabel ? `（${platformOwnerLabel}）` : ''}** —— 这轮他不在上面这些人里；除了他，谁都不是你的主人。${groupOwnerBit}）`
        : `\n（${groupOwnerBit}）`))
    : hasOwnerRow
      ? `\n（**除了上面标★的那一位，别人都不是你哥哥**${kin.length ? '；家里人见下一行，剩下的才是普通群友' : '；对其他人用普通群友分寸'}。）${kinLine}`
      : (owner ? `\n（**你哥哥是 QQ ${owner}** —— 他这轮不在上面这些人里；除了他，谁都不是你哥。）${kinLine}` : kinLine);
  // 平台会话的表头不能写「QQ 号对照」—— 那里根本没有 QQ 号，写了会让她拿 QQ 去对 ID。
  const head = isPlatform ? '【本群的人】（名字 ↔ ID 对照，用来认人）' : ROSTER_HEAD;
  return `${head}\n${lines.join('\n')}${tail}`;
}
