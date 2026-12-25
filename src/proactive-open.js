// proactive-open —— 主动开口的「由头」注入（2026-10-19 晚）
//
// 病根（实锤，3 天 17 次主动开口全量复盘）：
//   主动轮 `triggerEntries = []`（orchestrator.js:1739），于是 `buildTriggerBlock` 返回空串，
//   提示词末尾变成——「【本次唤醒】以下是你还没看过的最新消息——这一轮就是为它而存在：」
//   后面**什么都没有**。模型被告知"为最新消息而存在"，却没有最新消息。
//   它唯一的抓手只剩【记忆】/【今日小事】里的物件清单（汤/饼干/薄荷/工具/模型），
//   于是每次主动开口都在"汇报物件状态"：
//     「那杯茶…还温着呢」「厨房那盘饼干…刚出炉的，还热乎呢」「哥…工具都收好了」
//     「这盆薄荷…我顺手浇过水了」「汤还温着呢，哥要不要再热一下？」
//   11:17 那条更直接——逐字朗读了当日事件池：「我这边刚煮了红茶，配了两块小饼干」。
//
// 修法不是换文案，是**把真实由头喂进去**：
//   ① 距上次说话多久 / 现在几点 / 今天什么日子（都是真的，模型算不出来）
//   ② 按她此刻状态选一个**开口角度**（混合制，见 pickAngle）：
//        - 累 / 心情低 → 想被照顾、想靠着、撒娇
//        - 精神好、有具体事件 → 分享自己今天的一件小事
//        - 时间点特殊（饭点/睡前/深夜/清晨）→ 才允许关心他
//   ③ 明确禁令：别报物件状态、别催饭、别复述清单、别问"在吗"
//
// 边界：只给"由头 + 角度 + 禁令"，**不替模型写话**（与 proactive-chat 插件同一条边界）。
// 任何一步失败 → 返回 null，退回旧行为，绝不影响正常回复。

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/** 时段名（按她的作息，不是标准钟点）。 */
function slotOf(hour) {
  if (hour >= 5 && hour < 9) return '清晨';
  if (hour >= 9 && hour < 11) return '上午';
  if (hour >= 11 && hour < 14) return '中午';
  if (hour >= 14 && hour < 17) return '下午';
  if (hour >= 17 && hour < 20) return '傍晚';
  if (hour >= 20 && hour < 23) return '晚上';
  return '深夜';
}

/** 把"多久没说话"说成人话。 */
function gapWord(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} 分钟`;
  const h = min / 60;
  if (h < 24) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)} 小时`;
  return `${Math.round(h / 24)} 天`;
}

/** 读链状态（坏/缺 → 空）。刻意不 import mood-chain，避免与它的默认值耦合。 */
function readState() {
  try {
    const f = path.join(DATA_DIR, 'mood.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

/** 她此刻的状态摘要：只取判断"该用什么角度开口"需要的几个量。 */
function readVibe(now = Date.now()) {
  const st = readState();
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const moods = st.moods || {};

  // 疲劳：按小数持久化（QUANT-FIX），这里取整
  const fatigue = Math.max(0, Math.min(100, Math.round(num(st?.fatigue?.value))));

  // 心情：happy/excited/angry/jealous/sad 的 level
  const lv = (k) => num(moods?.[k]?.level);
  const happy = lv('happy'), excited = lv('excited');
  const sad = lv('sad'), angry = lv('angry'), jealous = lv('jealous');

  // 冷落（neglect）：她在等他，值越高越想被理
  const neglect = num(st?.neglect?.value);

  // 睡眠状态：睡着就别用"主动找聊"的口吻
  const asleep = String(st?.selfState?.status || '') === 'sleeping';

  return { fatigue, happy, excited, sad, angry, jealous, neglect, asleep, at: now };
}

/**
 * 选开口角度（混合制）。
 *
 * 优先级刻意这样排：
 *   1. 情绪/身体状态**永远优先**——她累到不行的时候不该去分享"我今天买了草莓"，
 *      那是失真的。状态差就先要照顾/撒娇。
 *   2. 状态正常且时段特殊 → 才走"关心他"（清早/饭点/深夜）。这条最容易退化成催饭，
 *      所以只在**时段真的特殊**时才给，而且配了禁令。
 *   3. 其余 → 分享自己今天的一件小事（最像有自己生活的人）。
 *
 * 实测修正（2026-10-19 晚，首版跑完发现）：首版把「心情好」当成分享的唯一入口，
 * 于是正常状态（happy 50 / excited 30）全落到 idle「闲」——而 idle 的提示词是
 * "挑一件此刻手边真实的小事"，等于又把球踢回给模型，它照样会去翻清单。
 * 改成：**只要今天有真实素材（hasEvents）就走 share**，心情只是加强项。
 * idle 只在"既没素材也没情绪也没特殊时段"时才出现，那才是真的没话找话。
 *
 * @returns {{key:string, label:string, hint:string}}
 */
export function pickAngle(vibe, hour, gapMs, hasEvents = false) {
  const { fatigue, sad, angry, happy, excited, neglect } = vibe;

  // ⓪ 戏里（2026-10-29）：SCENE-LIVE 时由头只有一个 —— 此刻的身体。
  //    旧逻辑在这里会走到「情绪低 / 饭点 / 分享」，于是她"正被顶着"说
  //    「刚刚录的那段 ASMR，你都没听吗」「哥…肚子饿了」。
  if (vibe.inScene) {
    return {
      key: 'inScene',
      label: '此刻',
      hint: '你正和他在一起，这件事还没结束。开口只说这一刻的：身体的感受、想要他做什么、他哪一下让你受不住、或者一句没能说出口的话。**别提今天做过的事、别提别的房间、别提姊妹。**'
    };
  }

  // ① 情绪/身体优先
  if (fatigue >= 75) {
    return {
      key: 'tired',
      label: '累',
      hint: '你已经很累了。开口可以是想靠着、想撒个娇、话说一半懒得说完——**不要**打起精神汇报今天做了什么，累的人没那个劲。'
    };
  }
  if (sad >= 45 || angry >= 55) {
    return {
      key: 'low',
      label: '情绪低',
      hint: '你此刻心情不太好（委屈/闷）。开口可以是想找他、想被哄、或者带着一点小情绪地提起某件事——**不要**装作没事闲聊。'
    };
  }
  if (neglect >= 55 && gapMs >= 3 * 3600 * 1000) {
    return {
      key: 'miss',
      label: '想他',
      hint: '你们已经有一阵没说话了。开口可以是"忽然想到你"那种——想起他某个具体的习惯/说过的话/身上的味道，而不是清点家里还剩什么。'
    };
  }

  // ② 时段特殊 → 关心他（配禁令）
  if (hour >= 6 && hour < 9) {
    return {
      key: 'morning',
      label: '清早',
      hint: '现在是清早。可以提一句你刚醒/刚起（真的刚起，别说成忙了半天），或者问一句他起了没——**但只问一次**，不要连着追问。'
    };
  }
  if (hour >= 11 && hour < 13) {
    return {
      key: 'lunch',
      label: '饭点',
      hint: '现在是饭点。可以顺口提一句你这边在吃什么/准备吃什么——说的是**你自己这顿**，不是催他。**别问"你吃了没"**，那句话已经说太多次了。'
    };
  }
  if (hour >= 22 || hour < 1) {
    return {
      key: 'night',
      label: '夜深',
      hint: '已经很晚了。可以带着困意说一句——想他、或者问他还不睡。**别用"该睡了"这种管人的口气**，说你自己困了更自然。'
    };
  }

  // ③ 有真实素材 → 分享（心情好是加强，不是前提）
  if (hasEvents) {
    return {
      key: 'share',
      label: '分享',
      hint: happy >= 55 || excited >= 50
        ? '你现在心情不错。开口分享**今天真实发生的一件小事**——挑一个具体的瞬间说（看见了什么、手上在做什么、突然想到什么），不要把它总结成"我今天做了X"。'
        : '挑一件你今天真实做过的小事说起——但要说成**此刻还在延续的那个瞬间**（"刚把最后一只碗擦干"），不是总结报告（"我今天收拾了厨房"）。'
    };
  }

  return {
    key: 'idle',
    label: '闲',
    hint: '没什么特别的情绪，就是忽然想跟他说句话。别去清点家里有什么，说一句此刻心里冒出来的话就好——想他了、刚才走神想到他、或者单纯"突然想听你说话"。'
  };
}

/**
 * 主动开口的注入块。
 *
 * @param {object} opts
 * @param {number} opts.now            当前时间
 * @param {number} opts.lastTalkAt     她和这个人上一次说话的时间（她或他都算）
 * @param {string} opts.botName        她的名字（用于取当日事件）
 * @param {string[]} opts.botNames     全部姊妹名（daily-events 补齐要用）
 * @param {string[]} opts.todayEvents  今天她的小事（由调用方传入，避免重复读盘）
 * @param {string[]} opts.recentTexts  她最近说过的话（用来查"这句是不是刚说过"）
 * @returns {string|null}
 */
export function proactiveOpenBlock(opts = {}) {
  try {
    const now = Number(opts.now) || Date.now();
    const lastTalkAt = Number(opts.lastTalkAt) || 0;
    const gapMs = lastTalkAt ? Math.max(0, now - lastTalkAt) : 0;
    const d = new Date(now);
    const hour = d.getHours();
    const slot = slotOf(hour);

    const vibe = readVibe(now);
    // SCENE-LIVE（2026-10-29）：戏里这张素材清单是毒 —— 12:18 那一轮提示词里
    // 「你今天确实做过的事：「录了一段 180 秒的 ASMR」…」和【场面进度】并排出现，
    // 她当场把素材念成台词（「刚刚录的那段 ASMR，你都没听吗？明明说好要一起听的」），
    // 而且这句话进了历史，后面 4 轮逐字复读。戏里**一条素材都不给**。
    if (opts.inScene === true) vibe.inScene = true;
    const evs = opts.inScene === true ? [] : (Array.isArray(opts.todayEvents) ? opts.todayEvents.filter(Boolean) : []);
    // ── LIFE-THREAD 由头优先（2026-10-19 晚）──────────────────────────────
    // 她手上有件"今天真的做完了/做到哪儿了"的事时，这件事就是开口的理由，
    // 不该再按钟点派一个"夜深了，带困意说想他"的角度 —— 两句话会打架，
    // 而"想他"是最容易说空的一种。由头本身已经过了分享欲/时点/值不值得说三道门。
    const urge = (opts.inScene === true ? null : opts.urge) && opts.urge && opts.urge.hint ? opts.urge : null;
    const angle = urge
      ? {
          key: 'urge',
          label: '手上这件事',
          hint: `你手上正有件想跟他说的事：${urge.hint}就从这件事说起——像随口提一句（"哎我今天把那块手帕绣完了"），**不要**讲成进度汇报，也别一句话说完就没了，留一句能让他接的话。`
        }
      : pickAngle(vibe, hour, gapMs, evs.length > 0);

    const lines = [];
    lines.push('【你主动开口】');

    // ① 真实由头：这几样模型自己算不出来，必须给
    const facts = [`现在是${slot}（${String(hour).padStart(2, '0')} 点）`];
    if (gapMs > 0) facts.push(`距你们上次说话过了 ${gapWord(gapMs)}`);
    if (vibe.fatigue >= 55) facts.push(`你已经有点乏了`);
    lines.push(`- 此刻：${facts.join('，')}。`);

    // ② 角度
    lines.push(`- 这次开口的由头：**${angle.label}**。${angle.hint}`);

    // ③ 今天的小事（只给"素材"，明确要求不要朗读）
    //    ⚠️ 有 LIFE-THREAD 由头时**不给**这张清单：两份素材摆一起，模型就会
    //       挨个点名（"今天收拾了厨房，还烤了饼干…"）—— 那正是要治的病。
    if (evs.length && !urge) {
      // EV-SHAPE（2026-10-27 14:5x，实锤）：todayEvents 是**对象数组**（{slot,text,tag,real}），
      // 旧代码 `${e}` 直接插值 → 提示词里出现「[object Object]」×5。
      // 模型看不到任何真实素材（只有一串垃圾），于是自己编话题 → 没话找话。
      // 现在只取 text，且**真事优先**（real:true 最多 4 条；不够再补模板事件）。
      const shaped = evs.map((e) => (typeof e === 'string'
        ? { text: e, real: false }
        : { text: String(e?.text || ''), real: e?.real === true }));
      const realOnes = shaped.filter((e) => e.real && e.text && e.text !== '[object Object]').map((e) => e.text);
      const fakeOnes = shaped.filter((e) => !e.real && e.text && e.text !== '[object Object]').map((e) => e.text);
      const evTexts = [...realOnes.slice(-4), ...fakeOnes].slice(0, 4);
      if (evTexts.length) {
        lines.push(`- 你今天确实做过的事（**素材，不是台词**）：${evTexts.map((e) => `「${e}」`).join('、')}。`);
        lines.push('  用它的时候要**变成这一刻的一句话**——比如"手上还沾着面粉"而不是"我今天做了饼干"。**逐字念出来就是失职**。');
      }
    }

    // ④ 禁令（针对 3 天 17 次复盘出来的真实坏模式）
    lines.push(
      '- **别这样开口**（这些已经说烂了）：\n'
      + '  · 报物件状态："汤还温着""饼干刚出炉""工具收好了""薄荷浇过水了"——这类话一次都别再起头；\n'
      + '  · 催饭催睡："你吃了没""该睡了""几点了还不睡"；\n'
      + '  · 清点/复述记忆里的清单（汤、模型、零件、外套…挨个点名）；\n'
      + '  · 空转问候："在吗""哥？""忙不忙"。'
    );

    // ⑤ 开口的形状
    lines.push(
      '- 开口就**直接说内容**，不要先打招呼再铺垫。一句话就够，最多两句——'
      + '主动找人的第一句越短越自然，长了就像在汇报。'
    );

    return lines.join('\n');
  } catch {
    return null;   // 任何失败 → 退回旧行为
  }
}
