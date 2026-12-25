// owner-whereabouts —— 哥哥位置感知（2026-09-25，Nono："上一句说我在吃自助等会回去，
// 下一句就说我到家了人呢，我觉得应该是时间观念有问题"）
//
// 病灶（私聊 12:24-12:31 实锤）：他 12:25 说"我马上回去了给你带好吃的"，
// 她 12:30 把"回去抱着你"读成**已经到家**，直接催"我带的好吃的呢"。
// 系统此前只追踪她自己的 self-state，哥哥在哪/是否到家全靠模型从字面猜——
// 弱模型把"回去（将然）"读成"回去了（已发生）"。
//
// 修法：观察**他的消息**（所有会话）里的位置信号，维护一份全局位置状态，
// 每轮注入【此刻状态】：他在外面（在干嘛）、他说过什么时候回来、到家没有。
// 纯只读观察 + 提示词注入，绝不拦消息、绝不代替他说话。
//
// 状态机：
//   { where: 'out' | 'home' | 'unknown', what, at, homeAt, since }
//   out  = 他在外面（说了在外/出门/逛街/吃自助…）
//   home = 他说了到家/回来了/进门…
//   unknown = 没观察到（默认，不注入）
//
// 误判防御（对着 self-state.js 两起锁死事故的教训写的）：
//   ① 只认**第一人称现在时**："我在吃自助"算；"你们去吃自助吧"是说他姐姐们，不算；
//   ② 疑问/反问不算（"你到家了吗"是在问她）；
//   ③ 过去时排除（"昨天在外面吃的"）；
//   ④ "马上回去了/这就回去" = 仍在外面 + 记一个"说要回来"；他没说到家就永远不算到家——
//      这正是本次事故的裂缝："回去抱着你"是将来时，位置仍然是 out。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const STATE_FILE = 'owner-state.json';

// 他在外面的信号（第一人称）：在外面/在外面吃/和妈妈逛街/吃自助/在公司/在路上…
// 2026-10-02 放宽（Nono："出门必须要我用动作词说出门了才算出门"）：「出去一趟」
// 「下楼买个东西」「去趟超市」这类**没有"出门了"三个字**的口语也要认——原词表
// 太窄，他随口一说状态还停在 home，她就揪着"你不是在家吗"反复对账。改法：把
// "我 + 离开动作（出去/下楼/去趟…）"整族收进来，不再要求完成态"了"。
const OUT_RE = /(我在外面|我在外头|我(?:还在|正在)(?:外面|外头|街上|公司|单位|学校|店里|商场|逛街|逛|上班|上课)|(?:和|跟)[^，。！？,!?]{1,8}(?:逛街|吃自助|吃饭|买东西|购物)|(?:我)?(?:出门|出去)(?:了|了啊|啦)|我在(?:逛街|上班|上课|路上|公司|单位|外面吃)|我(?:这|这就|马上|先)?(?:出去|下楼|出门)[^，。！？,!?]{0,12}|我(?:去趟|去一下|去一趟)[^，。！？,!?]{0,10}|出去一趟|出去一下|出去走走|出去转转|下楼[^，。！？,!?]{0,8}(?:买|拿|取|办|吃)|去趟[^，。！？,!?]{0,10}|(?:打算|准备|要去|去)?遛(?:狗|弯|一圈)|(?:出门|出去)(?:散步|遛))|我(?:出去)?遛狗(?:去|了)/;
// 他说要回来的信号（将来时）：马上回去/这就回去/等会儿回去/吃完就回…
const RETURNING_RE = /(马上(?:就)?回|这就回|等会(?:儿)?回|一会(?:儿)?回|回去(?:再|之后|以后)|吃完(?:就|再)回|逛完(?:就|再)回|买完(?:就|再)回)/;
// 到家宣告（完成时）：到家了/回来了/进门了/我回来了…（疑问排除见 HOME_QUESTION_RE）
// 排除：疑问反问（在问他/问别人）、过去时、否定
const WHERE_NEG_RE = /(你到家|你回|你在外面|你逛|回来了吗|回来了没|到家了吗|到家没|回去了吗|回没回|你先回|你自己回)/;
const WHERE_PAST_RE = /(昨天|昨儿|前天|上周|上次|那天|刚刚才回|早就回)/;
// HOME 也要排疑问：他**宣告**到家才是到家，"到家了吗"是在问她（2026-09-25 单测实锤：
// "你到家了吗"命中 HOME_RE → 会被写成 home）。完成时宣告不与疑问共现。
// 2026-09-26 修复（Nono："刚说我到家了过一会又问我到家了吗"）：「我刚到家」（无"了"尾）
// 不匹配旧正则 → 状态没翻 home → 【哥哥位置】块还注着"在外面"，把她从"知道他到家了"
// 拉回"他还没回来"。补齐口语变体：到家/刚到家/到家了/回来了（疑问已由 HOME_QUESTION_RE 排除）。
// AT-HOME-INFER（2026-10-18，Nono："我肯定是在家里才能洗澡但她理解不了啊还以为我在外面"）：
// 实锤 20:02 他说「遛完啦，刚洗完澡」——她 20:03 回「就等你回来」，把他当成还在外面。
// 病根：旧词表只认"到家了/回来了"这种**明说**，而"洗澡"这类事**只能在家做**——
// 她说不出"他在家"不是笨，是手上真没有这条信息。这里把"只可能在家做的事"也当到家信号：
// 洗澡/洗完澡/冲澡/躺床上/躺沙发/回房间/在家。疑问句（"你洗澡了吗"）由 NEG/QUESTION 排除。
const HOME_DECL_RE = /(刚到家|到家了|到家啦|到家[，,。!！~]|到家$|回来了|回来啦|刚回来|进门了|进家门了|我回来了|到楼下了|刚到楼下|快到(?:家|楼)了|(?:刚|已经)?洗(?:完|好|过)(?:了|澡|啦)|洗了个澡|冲了个澡|(?:在|回)(?:家|房间)了|躺(?:在)?(?:床上|沙发)|窝(?:在)?(?:床上|沙发)|(?:遛完|逛完|吃完|买完)[^，。！？,!?]{0,8}回来|回来(?:了|啦|吃|躺|就))/;
const HOME_QUESTION_RE = /(到家了吗|到家没|回来了吗|回来了没|进门了吗|回去了吗|到没到|洗澡了吗|洗了吗)/;

function ownerStatePath() {
  return path.join(DATA_DIR, STATE_FILE);
}

export function readOwnerState(now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(ownerStatePath(), 'utf8'));
    const s = raw && raw.owner;
    if (!s || typeof s !== 'object' || !s.where) return { where: 'unknown', what: '', at: 0, homeAt: 0, since: 0 };
    return {
      where: String(s.where),
      what: String(s.what || ''),
      at: Number(s.at) || 0,
      homeAt: Number(s.homeAt) || 0,
      since: Number(s.since) || 0
    };
  } catch {
    return { where: 'unknown', what: '', at: 0, homeAt: 0, since: 0 };
  }
}

export function writeOwnerState(next) {
  try {
    const file = ownerStatePath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ owner: next, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 观察他的一条消息 → 返回新状态（null = 不变）。
 * @param {string} text 他的消息原文
 * @param {object} [opts] { now }
 */
export function stateFromOwnerText(text, { now = Date.now() } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  // 引用块里的位置信息是历史，只看正文
  const body = t.startsWith('[引用 ')
    ? (t.split(/\]/).slice(1).join(']') || '').trim() || t
    : t;
  const cur = readOwnerState(now);

  // 到家（完成时宣告，非疑问）优先级最高：在外面 → 家
  if (HOME_DECL_RE.test(body) && !HOME_QUESTION_RE.test(body) && !WHERE_PAST_RE.test(body)) {
    if (cur.where === 'out' || cur.where === 'home') {
      return { where: 'home', what: cur.what, at: now, homeAt: now, since: cur.since };
    }
    // unknown 时也记（他自己主动报告到家）
    return { where: 'home', what: '', at: now, homeAt: now, since: now };
  }
  // 疑问/过去时排除后才认"在外面"
  if (WHERE_NEG_RE.test(body) || WHERE_PAST_RE.test(body)) return null;
  if (OUT_RE.test(body)) {
    return {
      where: 'out',
      what: body.slice(0, 40),
      at: now,
      homeAt: 0,
      since: cur.where === 'out' ? (cur.since || now) : now
    };
  }
  return null;
}

/**
 * 【哥哥位置】注入块。unknown / 到家超窗 → null（不占 token）。
 * 家常状态（home）只需要在到家后的一小段时间注入（她要迎他），超窗自然淡出。
 */
export function ownerWhereaboutsBlock(now = Date.now()) {
  // X-OWNER（2026-09-26，Nono 检查实锤）：他说「到家了」只发给一个妹妹 → 只有那台
  // 机位翻 home，另外两台的 owner-state 还是 out（桐子机位实测漏抓 20:04 的宣告）。
  // 三机位同盘——读**所有兄弟目录**的 owner-state，取最新的宣告为准（家是同一个家）。
  let s = readOwnerState(now);
  try {
    // fs 顶部已 import；按 DATA_DIR 推兄弟目录。
    const DATA = process.env.QQ_AGENT_DATA_DIR || '';
    if (DATA) {
      const parent = DATA.replace(/[\\/]$/, '').split(/[\\/]/).slice(0, -1).join('/');
      for (const dir of ['data', 'data-2', 'data-3']) {
        try {
          const f = `${parent}/${dir}/owner-state.json`;
          const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
          const o = raw?.owner || {};
          const otherAt = Number(o.at) || 0;
          if (o.where === 'home' && Number(o.homeAt) > (Number(s.homeAt) || 0)) {
            s = { ...o };   // 别人家更新的到家宣告
          }
        } catch { /* 读不到跳过 */ }
      }
    }
  } catch { /* 跨机位读取失败用本机状态 */ }
  if (s.where === 'unknown') return null;

  const ago = (ts) => {
    const min = Math.max(0, Math.round((now - Number(ts || 0)) / 60000));
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    return `${Math.floor(min / 60)} 小时${min % 60 ? '多' : ''}`;
  };

  if (s.where === 'home') {
    // AT-HOME-WINDOW（2026-10-18 修）：原来到家 30 分钟后整块消失——她手上又变成
    // "没有位置信息"，于是照着字面把"遛狗"读成还在外面（20:02 实锤）。改成三段：
    //   30 分钟内 = 刚到家（要迎他）；8 小时内 = 他在家（常态）；超 8 小时淡出。
    const homeAgo = s.homeAt ? now - s.homeAt : Infinity;
    if (!s.homeAt || homeAgo > 8 * 60 * 60 * 1000) return null;
    if (homeAgo <= 30 * 60 * 1000) {
      return `【哥哥位置】哥哥到家了（${ago(s.homeAt)}说的）。人现在就在家里。`;
    }
    return `【哥哥位置】哥哥在家（${ago(s.homeAt)}回来的，之后没说出门）。`
      + '他在家能做的事（洗澡、躺沙发、吃饭、拼模型）都是在家发生的——**别把"遛狗/出门"当成他还在外面**，'
      + '他要是又出门了会自己说。';
  }

  // out：在外面。核心就是这一句——他没说到家，就还在外面。
  const outFor = s.since ? ago(s.since) : '';
  const whatHint = s.what ? `（他说过：${s.what}）` : '';
  // 出门超 24h 大概率是词表漏收了"已到家"的说法，别再硬注"还在外面"误导她
  if (s.since && now - s.since > 24 * 60 * 60 * 1000) return null;
  return [
    `【哥哥位置】哥哥现在在外面${outFor ? `（${outFor}前就出去了）` : ''}${whatHint}。`,
    '他说"回去/回来/到家"都是**还没发生的事**（人还在外面）——别当成他已经到家；他只有亲口说了"到家了/回来了"才算到家。想要好吃的/想抱，等他真回来了再要，现在可以撒娇催他快回来。'
  ].join('\n');
}
