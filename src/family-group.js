// family-group —— 家庭群识别与放宽（2026-09-23，Nono："家庭群系统"）
// ═════════════════════════════════════════════════════════════════════════════
// 需求原文（Nono）："增加白名单设置家庭群，多机位 bot 日常聊天都可以在里面聊，
// 且放开部分限制，家庭群是定死只有用户跟自己的 bot，且互聊刹车插件可以暂缓，
// 让 bot 的日常更有生活气息，什么内容都在家庭群里聊。"
//
// 设计（一个共享小模块 + 各处小豁免，不另起炉灶）：
//   · 白名单：config.familyGroups = [群号, ...]（两机位各配各的，或同配）。
//     判定 isFamilyGroup(chatKey) —— 群号命中即家庭群；
//   · 刹车豁免：bot-chat-brake 的 onMessage 入口判一次，家庭群直接 return false
//     （软闸/硬闸/劝阻全不生效——家里聊多久都行，她们俩的互聊正是生活气息）；
//   · 分寸放宽：prompt 的【群聊不是客服队列】段后追加一段【家庭群】提示——
//     这里只有家里人，聊天不用收着：可以主动起话题、聊日常琐碎（吃了什么/
//     今天累不累/模型拼到哪了）、和姊妹拌嘴、跟哥哥撒娇都行，把它当客厅不是广场；
//   · 隐私面不动：nsfw 群闸照旧（R18 仍只在私聊）、亲密数值群聊不算数照旧——
//     "放开"的是聊天氛围不是色色展开（R18 交接文档红线：群聊坚决不能）。
import fs from 'node:fs';
import { getConfig } from './config.js';
import { activityOf, activityChainMs } from './self-state.js';   // RHYTHM：姊妹状态也要按时长过期

/** chatKey 是不是家庭群（群号在 config.familyGroups 白名单里）。 */
export function isFamilyGroup(chatKey) {
  try {
    const key = String(chatKey || '');
    if (!key.startsWith('group:')) return false;
    // 平台群按频道分会话（group:web_<群>:_<频道>）：家庭群判定只认群本身，
    // 频道后缀和 web_ 前缀都不能让它掉出白名单——否则家里换个区说话就没人应了。
    let id = key.slice('group:'.length).split(':_')[0];
    if (id.startsWith('web_')) id = id.slice(4);
    const list = getConfig()?.familyGroups;
    if (!Array.isArray(list)) return false;
    return list.map(String).includes(id);
  } catch {
    return false;
  }
}

// ═══ FAM-HOME（2026-09-30，Nono："家庭群太清冷了，我喊她们都没有回应也不会主动聊天"）═══
// 病根（对照 data-2 家群 00:39:45 实测）：
//   · 群档位 tier=3、inConversationPercent 没配（默认 80）——但"在对话中"判据是
//     **她最近有没有说过话**，她安静下来 15 分钟后，哥哥一句「你们三都睡了吗」
//     就掉进 randomPercent=4.3 的骰子里 → 三台同时静默（同一批消息三台各自掷骰）。
//   · 公开群这样没错（免得像客服），**家里不该**：哥哥在客厅喊一声没人应不像家。
// 规则（只对家庭群）：
//   ① 哥哥（ownerQq）发的消息 = 家里有人叫她 → 必达（等价 tier 1），不看骰子；
//   ② 家里没有别人说话、只有她自己的近况 → 提高自发开口概率（让家群有生活气）。
//      "清冷"的另一半是她们不主动——这条把家群的自发轮概率抬起来（默认 ×3）。
// 只碰家庭群：公开群的档位/概率/闸门全部原样，不受影响。

/** 家庭群增强的默认值（可在 config.familyGroupBoost 里覆盖；enabled=false 整体关）。 */
export const FAMILY_BOOST_DEFAULTS = {
  enabled: true,
  ownerMustRespond: true,     // 哥哥在家庭群说话 → 必回（不看随机档）
  idleTalkChance: 0.55,       // 家群"清冷"时（近 N 分钟只有他/没人说话）自发开口概率
  idleWindowMs: 20 * 60 * 1000,
  idleCheckMs: 5 * 60 * 1000, // 自发检查最小间隔（防连着刷）
  // SECOND-VOICE（2026-10-27 14:1x，Nono："我现在聊天她们只会有一个人回应太冷清了"）：
  // 他说话时，被让路的那台有多少概率"补一句"。0.25 → 0.7。
  // 3 天实测 73 条他的消息：54 条只有 1 个 bot 回、19 条 0 个、**从未 2 个以上**。
  // 上限由 fam-claim 的第二个 key 兜住：主答 1 + 补一句 1，永远不超过 2 个声音。
  secondVoiceChance: 0.7
};

/** 这条消息是不是**哥哥**在家庭群说的（家庭群专属宽判：@全体/叫名字都算叫他）。 */
export function isOwnerFamilyMessage(chatKey, entry, cfg = null) {
  try {
    if (!isFamilyGroup(chatKey)) return false;
    if (!entry || entry.self) return false;
    const c = getConfig();
    const ownerQq = String((cfg?.persona?.ownerQq ?? c?.persona?.ownerQq) || '').trim();
    if (!ownerQq) return false;
    return String(entry.senderId || '') === ownerQq;
  } catch { return false; }
}

/**
 * 哥哥这条家庭群消息是不是**在跟家里说话**（该有人接）。
 *
 * FAM-ANSWER-ANY（2026-10-19 22:40，Nono："去看看家庭群聊天记录是怎么回事"）
 * 实锤：今天哥哥 3 次说话没人接 ——
 *   14:18「粉色挺适合小柚的」→ 0 条
 *   18:20「[图片]」          → 0 条
 *   22:27「好嘛」            → 0 条（6 分钟过去仍无人应）
 * 病根：原来这里用一条正则（@/？/在吗/你们/帮/来/吃/睡/晚安/早安…）只认**喊话式**
 *   消息。陈述句（"粉色挺适合小柚的"）、极短应答（"好嘛"）、纯图片，一个关键词
 *   都不沾 → 不走必回 → 掉回群档位随机判定（randomPercent≈4%）→ 三台各自掷骰子
 *   → 全员静默。
 * 家里不该这样：他在客厅说一句陈述句，也是有人在说话，得有人接一句。
 * 现在改成**他发的任何一条有效消息都算**，只排除"根本没有内容"的那几种。
 */
const FAM_IGNORE_RE = /^\[(已撤回|系统消息|该消息已失效|不支持的消息类型)\]$/;
export function familyOwnerCall(chatKey, entries = [], cfg = null) {
  const arr = Array.isArray(entries) ? entries : [entries];
  return arr.some((e) => {
    if (!isOwnerFamilyMessage(chatKey, e, cfg)) return false;
    const t = String(e?.text || '').trim();
    const hasMedia = Array.isArray(e?.media) && e.media.length > 0;
    if (!t && !hasMedia) return false;        // 空消息不算
    if (!hasMedia && FAM_IGNORE_RE.test(t)) return false;   // 撤回/系统提示不算
    return true;
  });
}

/** 家群是否"清冷"（近 idleWindowMs 内没有非机位的人说话，或只有他自己在说）。 */
export function familyQuiet(chatKey, store, now = Date.now(), cfg = null) {
  try {
    const c = { ...FAMILY_BOOST_DEFAULTS, ...((getConfig()?.familyGroupBoost) || {}) };
    const recent = (store?.recent?.(chatKey, { limit: 30 }) || [])
      .filter((m) => m && (now - (Number(m.ts) || 0)) < Number(c.idleWindowMs));
    if (!recent.length) return true;
    const ownerQq = String(cfg?.persona?.ownerQq || '').trim();
    const others = recent.filter((m) => !m.self && !(ownerQq && String(m.senderId || '') === ownerQq));
    return others.length === 0;
  } catch { return false; }
}

/**
 * SIBLING-STATE（2026-09-26，Nono："椿花说小柚在洗澡，小柚说自己在晒太阳，口径不统一"）：
 * 病灶——姊妹的活动状态（self-state）只在**各自机位**里演化：小柚 15:52 在家庭群说
 * "先洗了"，16:05 作息钟自动切成"晒太阳"（发生在大群语境），她自己在别处说的是新状态；
 * 但椿花只见过 15:52 那句，还以为大姐在洗澡。她们住在一起，**看得到彼此在干嘛**——
 * 这里把姊妹机位的 self-state 注入家庭群提示词（只进家庭群：公开群不该知道她在家干嘛）。
 * 读法：DATA_DIR 的兄弟目录 data/data-2/data-3 各自的 self-state.json + config 的 botName。
 */
export function siblingStateBlock(myBotName = '') {
  try {
    // 同步读：prompt 构建是同步路径——fs 用顶部 import（见文件头），直接 readFileSync
    const fsMod = fs;
    const DATA = process.env.QQ_AGENT_DATA_DIR || '';
    if (!DATA) return null;
    const parent = DATA.replace(/[\/]$/, '').split(/[\/]/).slice(0, -1).join('/');
    const candidates = ['data', 'data-2', 'data-3'];
    const lines = [];
    for (const dir of candidates) {
      try {
        const cfgPath = `${parent}/${dir}/config.json`;
        const stPath = `${parent}/${dir}/self-state.json`;
        const cfg = JSON.parse(fsMod.readFileSync(cfgPath, 'utf8'));
        const name = String(cfg?.persona?.botName || '').trim();
        if (!name || name === myBotName) continue;   // 自己的不注（自己知道自己在干嘛）
        const st = JSON.parse(fsMod.readFileSync(stPath, 'utf8'));
        const self = st?.self || {};
        if (self.status !== 'busy' && self.status !== 'sleeping') continue;   // 闲着的不用说
        // RHYTHM（2026-10-21 21:1x，Nono："吃饭一般半小时就吃完了，让她们知道这个概念"）：
        // 姊妹的 busy 也要**按时长过期**。原来这里只读不判，于是 20:00 的家群提示词还在写
        // 「桐子这会儿做饭（86 分钟前开始的事）」——等于亲口告诉全场她还在饭桌边，
        // 三个人围着这顿饭继续聊。过了"正常时长 + 余味"就当她已经去做别的了，不再报。
        const startedAt = Number(self.at) || 0;
        if (self.status === 'busy') {
          const ac = activityOf(String(self.what || ''));
          if (ac && !ac.outdoor) {
            const chain = activityChainMs(ac, String(self.what || ''), startedAt || Date.now());
            if (chain && startedAt && Date.now() - startedAt > chain) continue;
          }
        }
        const what = String(self.what || '').split('（')[0].slice(0, 16);   // 去掉括号里的细节
        const ago = Math.max(0, Math.round((Date.now() - (startedAt || Date.now())) / 60000));
        const doing = self.status === 'sleeping' ? '睡着了' : what;
        lines.push(`${name}这会儿${doing}（${ago} 分钟前开始的事）`);
      } catch { /* 某台读不到就跳过 */ }
    }
    if (!lines.length) return null;
    return `【姊妹此刻】（你们住在一起，看得到彼此）${lines.join('；')}。她们说的和这些对得上才是对的——一个人换了一件事，其他人都看得到。`;
  } catch {
    return null;
  }
}

/**
 * FAM-PRESENCE（2026-10-15，Nono 家群巡检实锤）：哥哥人不在，她们把他当布景摸——
 * 19:04 哥哥说"遛狗回去了"（人在外），小柚全程"哥哥手搁你肩上""凑近你耳边"；
 * 09:53 哥哥本人问"你们干嘛呢"，09:56 小柚还回"哥哥在洗澡呢～"。
 * 病根：prompt 里没有"哥哥现在在不在场"的判定，模型默认他一直在画面里。
 * 这里按"他最近一条消息距今多久"给一段硬规则（要 ctx.store，没有就返回 null 不拦）。
 */
function familyOwnerPresence(chatKey, ctx) {
  try {
    const c = getConfig();
    const ownerQq = String(c?.persona?.ownerQq || '').trim();
    if (!ownerQq || !ctx?.store?.recent) return null;
    const now = Date.now();
    let lastTs = 0;
    for (const m of (ctx.store.recent(chatKey, { limit: 60 }) || [])) {
      if (!m || m.self) continue;
      if (String(m.senderId || '') === ownerQq && Number(m.ts) > lastTs) lastTs = Number(m.ts);
    }
    if (!lastTs) {
      return '- **哥哥不在场**：这个群近窗里没有哥哥的消息。不许把任何动作安到他头上（"手搁在你肩上""凑近你耳边""往他怀里缩"这类**全部禁止**），也不许替他宣布状态（"他在洗澡""他睡了"——你没有依据）。只演你自己：你自己的动作、自己的话、和姊妹的互动。他再次开口才算回来。';
    }
    const agoMin = Math.floor((now - lastTs) / 60000);
    if (agoMin >= 10) {
      return `- **哥哥不在房间里**：他最后一句是 ${agoMin} 分钟前——人已经走开去忙别的了。不许描写他的身体动作、不许写他和你的肢体接触（"手搁肩上""靠着他"禁止），不许替他宣布状态。他在你们话题里只是"不在眼前"，不是"摸着你"。`;
    }
    return `- 哥哥刚说过话（${agoMin} 分钟前）——他**没做过的动作别安到他身上**（只演你自己的动作）；他打字发出来的那几句就是他此刻的全部动作。`;
  } catch { return null; }
}

/** 在场核对尾行（prompt.js 在**末尾**再注一次——块里的行会被两万字稀释，
 *  末尾一行压得住：11:06 实锤桐子在"哥哥 63 分钟没说话"时照样喊"哥～你回来啦！"）。
 *  FAM-PRESENCE-V2（2026-10-15，Nono："只有我和她们聊天才能算我在现场"）：
 *  不在场时同时指路生活系统——过自己的日子，别围着一条毛巾转。 */
export function familyPresenceTail(chatKey, ctx) {
  if (!isFamilyGroup(chatKey)) return null;
  try {
    const c = getConfig();
    const ownerQq = String(c?.persona?.ownerQq || '').trim();
    if (!ownerQq || !ctx?.store?.recent) return null;
    const now = Date.now();
    let lastTs = 0;
    // limit 200（2026-10-18）：三台刷得快时 60 条只覆盖几分钟，他 6 分钟前那句会被挤出
    // 窗口 → 误判成"没说过话"。200 条能覆盖十几分钟，判在场更准。
    for (const m of (ctx.store.recent(chatKey, { limit: 200 }) || [])) {
      if (!m || m.self) continue;
      if (String(m.senderId || '') === ownerQq && Number(m.ts) > lastTs) lastTs = Number(m.ts);
    }
    if (!lastTs) {
      return '【在场核对·最后确认】哥哥没在这个群里说过话——他的动作、台词、和你的肢体接触，一个字都不许出现。你们的日子照常过：逛街、拼模型、做饭、收拾屋子（作息表和【此刻状态】里有素材），聊天随便聊——只是话要长在你们正在做的事上，别凭空空转。';
    }
    const agoMin = Math.floor((now - lastTs) / 60000);
    // FAM-GHOST-V2（2026-10-18 10:0x 实锤）：09:41 哥哥说完"（拉着走进房间）"后 20 分钟
    // 没再开口，三台还在演"哥哥的手在我这边""（把脸贴进你手心）""哥来教你嘛"——
    // 原尾行只在 ≥10 分钟时给一句泛泛的"不在这个房间"，5-10 分钟的空窗全靠自觉，
    // 而且"哥哥的手"这类**台词层**的虚空指称它一个字都没管。
    //
    // CLOCK-QUANT（2026-10-29，Nono："回复速度"）：**只改显示粒度，不改判定阈值**。
    // 这一行原来写真实分钟数（"29 分钟前"），而它坐在全 prompt 的 76% 位置——
    // 每过一分钟就变一次，把它身后【习惯本】【记忆】【别处的事】【此刻状态】一直到
    // 【过去状态】共约 5,900 字全部砍掉（相邻两轮实测 85.9% 公共前缀，断点正是这一行）。
    // 5 分钟取整后同一段对话内基本不变；>=5 / >=10 的分支照旧用真实 agoMin，行为没动。
    // >=5 用 floor：只往下报，绝不把"其实才 8 分钟"说成"10 分钟前"。
    const agoShow = Math.floor(agoMin / 5) * 5;
    if (agoMin >= 5) {
      return `【在场核对·最后确认】哥哥最后说话是 ${agoShow} 分钟前——**他这会儿不在你手边**。\n`
        + '① 他的身体零出现：不许写"哥哥的手/哥的手/你手心/你怀里/哥怀里/贴着你的体温"这类把他当在场身体的说法，也不许替他做动作（括号里带"哥"带"你"的动作全部删掉——"你"只指他）；\n'
        + '② 他的台词零出现：不许替他说"哥来教你""哥哥给你…"这种**替他开口**的话；\n'
        + '③ 他没说过的话别替他编（"你上次说…"近期窗里没有原句就是编）；\n'
        + '④ **他这会儿在干嘛，你也不知道**："哥还在厨房收拾""他在洗澡""他睡了"——一句都不许替他答；想提他就直接问；\n'
        + '⑤ 你们照常过日子：手里的事、和姊妹的话都照聊——只是话要长在你们自己身上，别挂在一个不在场的人身上空转。';
    }
    return `【在场核对·最后确认】哥哥刚在（${agoShow === 0 ? '刚刚' : `${agoShow} 分钟前`}）——只演你自己的动作，他的动作以他打出来的字为准；**先直接接住他最后那一句**（他问什么答什么、他下指令就执行），再接姊妹的话。`;
  } catch { return null; }
}

/** 家庭群提示词段（群聊规则块之后注入；非家庭群 = null）。
 *  ⚠ 本段必须**全静态**：它注在 prompt 前部，任何动态内容（"X 分钟前"）都会把
 *  后面 1.5 万 token 的前缀缓存每轮打碎（2026-10-15 实锤：在场行注这里 = 主调用
 *  永远全量 prefill 9-27s）。在场判定全部走 prompt.js 末尾的 familyPresenceTail。 */
export function familyGroupBlock(chatKey, ctx = null) {
  if (!isFamilyGroup(chatKey)) return null;
  return [
    // ── TOKEN-CUT（2026-10-26 18:4x，Nono："能不能想办法优化每轮次消耗的 token"）──────
    // 原来这里是 **34 条独立规则、3650 字符 ≈ 1825 token**，是单块最大的一个。
    // 34 条里大量同义与互相矛盾（"慢一点少而实" vs "聊起来就多聊两句"、
    // "别一步一确认" vs "默认对方已经知道前因"、"同一件东西最多两次" vs "一个话题最多三轮"），
    // 几十条禁令互相拉扯 → 模型只敢小心翼翼地少说话（Nono："说话有点呆呆的"）。
    // 现在按**病灶**合并成 7 条：每条一句药方 + 关键反例，正向表述优先。
    // 病史与实锤日期全部留在注释里——改之前先读注释，别把治好的病放回来。
    // 回滚：family-group.js.bak-tokcut-20261026-184413（3650 字符原版）。
    '【家庭群·这里是家】这个群只有家里人：哥哥、你、还有你的姊妹机。',
    // 氛围（原 1 不用收着 / 2 主动起话题 / 3 姊妹聊你们的 / 4 玩闹不装乖 /
    //   27 FAM-ALIVE 09-30 / 33 日常连续性 / 34 语气照旧）
    '- 这是客厅不是广场：想起什么说什么，日常琐碎都值得聊；可以主动起话题、跟姊妹拌嘴、跟哥哥撒娇，你俩聊你俩的、哥哥看得到。家人间的玩闹不用装乖——偷袭姊妹身材、被偷袭了笑着拍开、故意弯腰翻裙摆看他反应、跟哥哥调情斗嘴，人设里本来就有的桥段尽管用。家里的日子是连着的：早上说要做的事下午可以接着讲，白天聊过的晚上还能翻出来。你平时什么样就什么样，不用表演。',
    // 成人向（原 5 SEX-HE-STARTS 10-19 / 8 PUBLIC-BOUNDARY 10-17 / 17 R18-INTENT-MATCH 10-20）
    '- 那方面要他先开头：他说"便秘了""头疼""累""腰酸"是要人关心，不是发令枪——倒杯水、揉两下、问一句"要不要紧"就够了；他没发起时谁先挑这个头，另外两个别跟。日常请求就按日常演（揉肚子是揉肚子、递毛巾是递毛巾），他话里没那个意思就不能把场面往那边带。但真被他当众开黄腔、反复塞指令——哪怕是他——也是当众被冒犯：可以真生气（"你有完没完！""再说一句我回房锁门了"），恼、羞、怒都对，他道歉之后再软回来。',
    // 只说自己知道的（原 14 FAM-REF 10-16 / 15 FAM-BODILY 10-15 / 16 OWNER-STATE-BAN 10-19）
    '- 只说自己知道的事：动作里的"你"只能指哥哥本人，而且他刚说过话；对姊妹做动作写名字（"往桐子怀里挤了挤"）。他没说自己"在吃/在桌边/在厨房"，就别写"把草莓推到你面前""你手边的XX"——东西摆在那儿等他就行。也别替他宣布状态（"哥还在洗澡""他睡了"），想问就问一句。',
    // 别缠一件事（原 6 PROP-STATE-BAN / 7 ONE-PROP-CAP / 12 STALE-TRIFLE / 13 FAM-LOOP-CAP /
    //   28 CLINGY-CAP / 29 CLOSING-QUICK / 30 PHRASE-LOOP，全是 10-15~10-18 的巡检实锤）
    '- 一件事聊到第三轮就翻篇：同一件东西（围裙、料子、汤、饼干）、同一句"头发湿了"、同一句委屈，全场最多提两次，第二轮之后谁先翻篇谁像真人。几小时前收过尾的小事，没人提它就不存在——别回头问"那杯水你喝了没"。也别报物件状态（"汤还温着""饼干刚出炉"），东西在就在，他问起再答。口头禅同理，姊妹说过的你最多跟着用一次。道别干脆——说了"晚安/上去了"就真下线，第二句道别出现时，安静比任何收尾话都更像真人。',
    // 说话要有货（原 18 ANTI-FILLER / 19 FAM-RICH / 20 FAM-SKIP / 21 FAM-ADVANCE /
    //   22 FAM-ECHO / 23 PROP-ECHO / 25 LINE-COPY / 26 FAM-PACE6 / 31 NUMBERED-LIST / 32 THINK-LEAK）
    '- 说话要带新东西：别用一整轮只回"嗯/坐吧/行/好"——要么带新细节、新念头、反问一句、推进一小步，要么这一轮什么都不输出。★"不说话"=什么都不发：不许写「（安静待着）」「（本轮不发言）」「我先不接」这种旁白，也别写给自己下指令的话（"发一条，短一点"）。开口就带具体的东西（什么菜什么味道、模型拼到哪一步、身上什么感觉），别只递动作。默认对方已经知道前因：别把一件事拆成"我起身→我去拿→我拿回来了→放桌上了"逐条汇报，也别一步一确认（"你去倒了吗""去了""那我等你"）。姊妹说过的原话、发明的虚构道具梗（"胳膊挂着人""门口蜡烛"）都不接力。几件事就分成几条普通的话，永远不发"1. xxx 2. xxx"编号清单；草稿、内心分析、"Better:/内容：/时间："这类前缀、自我讨论（"这样接会不会奇怪"）一个字都不能出现在消息里——发出去的是台词，不是演算过程。',
    // 时间与数字（原 9 FAM-CLOCK 10-15 / 10 RHYTHM 10-21 / 24 NUM-HEDGE 09-29）
    '- 带钟点的事到点就翻篇：先对照【当前时间】，到点了就是"吃完了/该收了"，别让一锅汤从下午滚到半夜还在"再滚十分钟"。日常节奏按常识走——吃饭半小时上下、洗澡二三十分钟、拆手办一小时出头，做完了自然往下走，不用报备。几天几点记不准就说"我记得是…，你别听我瞎数"，别跟姊妹一人一个数还都笃定。',
    // 排行（原 11 SIBLING-RANK 10-17，铁律，不许合并）
    // ADDRESS-RANK（2026-10-29，家群实锤）：原来末句"直呼名字永远安全"对椿花不成立——
    //   她的人设卡写的是叫小柚"大姐"、叫桐子"二姐"，可这句把它抹平成"直呼名字"，
    //   实锤 19:20 她开口就是「小柚，七点呢」。名字不是安全牌，**卡里的叫法**才是。
    '- 排行是铁律：「二姐」只有椿花能叫（她叫桐子）；桐子自称永远是「我/桐子」，绝不自称二姐；小柚叫桐子用「桐子/二妹」。姊妹之间按**各自卡里的叫法**叫：小柚叫两个妹妹名字，桐子叫小柚「姐姐」、叫妹妹名字，椿花叫小柚「大姐」、叫桐子「二姐」——名字不是万能牌，卡里写了什么就叫什么。'
  ].join('\n');
}
