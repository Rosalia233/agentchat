// ADDRESS-GUARD —— 「他这句话是说给谁的」
// ---------------------------------------------------------------------------
// 2026-10-21 01:1x，Nono 的原话：
//   「只要我说话的话她们回复就会乱调……识别我在和谁说话，另外的人就不要抢话，
//     或者直说简单顺着话题，尤其是像刚刚我一个个回答她们的问题就容易乱起来」
//
// 家群实测（00:59~01:10，11 分钟）复现得很干净：
//   01:00:18 他 [引用 小柚：…]@小柚「吵醒你啦？」
//   01:00:30 桐子「没有…才没有！」          ← 抢话（她答的是 00:59:22 那句「你们都睡了吗」）
//   01:01:03 椿花「刚醒的时候听到你发消息…」  ← 抢话，晚了 105 秒
//   01:01:37 他 @小柚「是啊，好久没找你了」
//   01:02:28 椿花「嗯…想我？」              ← 抢话，答的是他问小柚的话
//   01:03:10 他 @小柚「你还不困吗」
//   01:04:12 椿花「嗯。是想你了。」+ 自己起新话题 ← 抢话
// 六次抢话里四次是同一个形状：**他明明 @/引用了某一个，另外两个照样接**。
//
// 为什么现成的 PEER-AT（prompt.js）没兜住？因为它只在**唤醒时**判一次。
// 三台是被「你们都睡了吗」一起唤醒的，各自生成 10~100 秒；等它们生成完，
// 他早就换成 @小柚 了 —— 判决用的是旧批，草稿却是现在才发。
// 所以要在**出站前**再判一次：拿群里「他最新那条」重新算一遍收件人。
//
// 判据（只认明确指向，不猜语气）：
//   · [引用 X：…] 的头 → 他在回 X
//   · @X            → 他在叫 X
//   · X + 召唤词     → 他在叫 X（「小柚，过来」）
//   · 都没有         → 'all'（「你们都睡了吗」是喊所有人，谁都能接）
// 返回 'me' | 'peer' | 'all'。只有 'peer' 才丢草稿。
//
// ⚠ 判成 'peer' 不等于立刻丢（这一步在 sender.js 里）：先让 18~25 秒看她接不接，
//   她接上了才闭嘴，没人接照发。理由见 sender.js 里 ADDRESS-GUARD 执行段的注释 ——
//   「他说话没人理」比「多接一句」严重得多。

/** 名字后面跟这些词 = 在叫她（和 orchestrator 的 NAME-CALL-STRICT 同一套口径）。 */
const CALL_AFTER = /(过来|来一下|来嘛|来帮|帮我|你来|你去|你看看|你听|你说|你呢|在吗|在不在|出来|上楼|下楼|到我这)/;

/** 剥掉开头的 [引用 X：…] 块，返回 { body, quoteName }。 */
export function splitQuote(text) {
  let body = String(text || '');
  let quoteName = '';
  if (body.startsWith('[引用 ')) {
    const m = /^\[引用\s+([^：:\]]{1,24})[：:]/.exec(body);
    if (m) quoteName = m[1].trim();
    let depth = 0;
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '[') depth++;
      else if (body[i] === ']') { depth--; if (!depth) { body = body.slice(i + 1); break; } }
    }
  }
  return { body, quoteName };
}

/**
 * 这句话指向谁。
 * @param {string} text 他发的消息原文（可能带 [引用 X：…] 头）
 * @param {{myNames?:string[], peerNames?:string[]}} opts
 * @returns {'me'|'peer'|'all'}
 */
export function ownerAddressee(text, { myNames = [], peerNames = [] } = {}) {
  const { body, quoteName } = splitQuote(text);
  const mine = myNames.map((x) => String(x || '').trim()).filter(Boolean);
  const peers = peerNames.map((x) => String(x || '').trim()).filter((n) => n && !mine.includes(n));
  // 连"我是谁"都不知道就别下判决：否则任意一句 @别人 都会被判成 peer，
  // 三台一起闭嘴 → 「他说话没人理」，比抢话难看得多。宁可放行。
  if (!mine.length) return 'all';

  const hits = (names) => names.some((n) => {
    // 引用头里点到名字 = 在回她
    if (quoteName && quoteName === n) return true;
    // 正文里 **所有** 出现位置都要看 —— 只看 indexOf 第一处会被引用头里的名字骗过去
    // （2026-10-21 实测：`[引用 小柚：…]@小柚 …` 的第一次出现在引用头，没有 @ 也没有召唤词，
    //   于是判成"没点名"，@小柚 那处永远检查不到 —— 这就是抢话的直接原因）
    let i = body.indexOf(n);
    while (i >= 0) {
      if (i > 0 && body[i - 1] === '@') return true;
      if (CALL_AFTER.test(body.slice(i + n.length, i + n.length + 12))) return true;
      i = body.indexOf(n, i + n.length);
    }
    return false;
  });

  // 「你」是 app.js 把"@我自己"渲染出来的样子（见 app.js resolveAtName）。
  // ⚠ 不能把它当普通名字丢进 hits()：「你」在中文里满地都是，
  //   「@小柚 你过来一下」「好久没找你了」都会误判成"在叫我"——
  //   实测这条 bug 让桐子把 @小柚 的话认成自己的（verify 第 5、6 项）。
  //   所以只认两种精确形态：正文里的 `@你`、引用头 `[引用 你：`。
  const atMeLiteral = quoteName === '你' || body.includes('@你');

  if (atMeLiteral || hits(mine)) return 'me';
  if (hits(peers)) return 'peer';
  return 'all';
}

/**
 * 出站前判一次：这条草稿该不该丢。
 * @param {{text:string, ts:number}|null} ownerLast 群里他最新的那条消息
 * @param {{myNames?:string[], peerNames?:string[], maxAgeMs?:number, now?:number}} opts
 * @returns {{drop:boolean, why:string, addressee:string}}
 */
export function shouldDropForAddressee(ownerLast, opts = {}) {
  const maxAge = Number(opts.maxAgeMs) || 180000;
  const now = Number(opts.now) || Date.now();
  if (!ownerLast || !ownerLast.text) return { drop: false, why: 'no-owner-msg', addressee: 'all' };
  const ts = Number(ownerLast.ts) || 0;
  // 太老的旧话不能一直挡着别人 —— 他 10 分钟前 @过小柚，不代表桐子现在不能说话
  if (ts && now - ts > maxAge) return { drop: false, why: 'owner-msg-too-old', addressee: 'all' };
  const addressee = ownerAddressee(ownerLast.text, opts);
  if (addressee !== 'peer') return { drop: false, why: `addressee=${addressee}`, addressee };
  return { drop: true, why: 'owner-is-talking-to-a-peer', addressee };
}
