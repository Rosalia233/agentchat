// peer-bridge —— 姊妹机互读：把"另一台机体"和哥哥的聊天记录喂进自己的提示词
// ─────────────────────────────────────────────────────────────────────────────
// 背景：这台机器上跑着两个号，各自一份数据目录（互不干扰是有意为之）：
//   data/    → 实例1（小柚，QQ 396659495，控制台 :3210）
//   data-2/  → 实例2（桐子，QQ 1273407019，控制台 :3211）
// 两个号跟哥哥（ownerQq）各聊各的，谁也看不见对方说了什么 —— 想玩"姐妹互相吃醋 /
// 争宠 / 对账"这类玩法就没有素材。这个模块补的就是这段情报共享。
//
// 做法（**只读**，不写对端任何东西）：
//   1. 找到对端的 data 目录（默认 = 与自己同级的另一个实例目录）；
//   2. 读对端 <data>/messages/<chatKey 文件名>.json 的最近若干条；
//   3. 拼成一段人话，交给 prompt.js 插进【过去状态】之前的那一区（易变区，不毁缓存前缀）。
//
// 设计取舍：
//   · **默认关**（enabled:false）：这一步等于把对端的私聊内容搬进本机的提示词，
//     必须显式打开，不能"装上就生效"。
//   · 只读列在 `chats` 里的会话（默认只有和哥哥的私聊），不做全量镜像。
//   · 有缓存（ttlMs，默认 60 秒）且按文件 mtime 失效：每轮 agent 都要拼提示词，不能每轮都读盘。
//   · 任何异常 → 返回 null（等于没有这一段）。别人家的文件读不到，绝不影响本机回复。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const PEER_DEFAULTS = {
  enabled: false,                     // 是否把对端近况喂进提示词
  peerDataDir: '',                    // 留空 = 自动推断同级实例目录
  peerDirs: [],                       // MULTI-PEER：多对端目录（空 = 自动扫描 data/data-2/data-3…）
  chats: ['private:3292181367'],      // 要读对端的哪些会话（chatKey）
  maxMsgs: 12,                         // 每个会话取最近多少条
  maxChars: 700,                       // 这一段的总字数预算
  perMsgChars: 80,                     // 单条截断
  ttlMs: 60000,                        // 缓存时间
  label: '',                           // 对端名字；留空 = 读对端 config.json 的 persona.botName
  header: '【姊妹机近况】',
  allowGroups: false,                  // 🔒 群聊里默认不注入对端私聊摘要（H1，见 peerDigestBlock）
  filterDeflections: true,             // 丢掉对端"我不接/想也没用/早点睡"这类推拒台词（防传染，见下）
  // 这段的说辞可以直接改（默认按"姐姐/妹妹"的玩法写的）
  // 2026-09-15 改口语版：原来写成"下面是你姊妹机的你和哥哥的聊天摘录（不是你会话里的内容，
  // 是另一台机体记下的…）"——那是指令腔，模型会跟着变成念稿腔。现在按"你自己本来就知道"的口吻写。
  intro: '这是你姊妹机那边刚跟哥哥聊的（你们俩之间没有秘密，不用假装没看见）。想说就说、想吃醋就吃醋、懒得搭腔也行，按你此刻的心情来。'
};

/**
 * 对端"角色内推拒 / 打岔"的特征串。
 *
 * ⚠️ 为什么必须过滤：实测（2026-09-15 00:0x）桐子那边整片都是
 * 「想也没用，忍着」「哥哥，这种话我不接的，别拿我当那种妹妹」「快十二点了，眼睛闭上」。
 * 这些句子一旦进了小柚的提示词，她会**照着学**——同一晚小柚也开始「诶等等等等——先停一下，
 * 这种的就不玩啦」。模型学的是"我姊妹遇到这种情况会这么反应"，而不是"她是她我是我"。
 * 所以默认丢掉这些行（要留着看就把 filterDeflections 设成 false）。
 */
export const DEFLECT_SIGNS = [
  /不接这种话|不接的就是不接|别拿我当|想也没用|先停一下|这种的就不玩|换个别的/,
  /早点睡|明天再说|眼睛闭上|手放好|快去睡|别闹了|这不好笑|不好笑/,
  /叫姐姐|告姐姐|让姐姐来|去找姐姐|敲姐姐/,   // 注意：这只是"搬姐姐当挡箭牌"，不是提到姐姐
  /我未成年|我还小|我还是学生|人家还小/
];

export function isDeflectLine(text) {
  const t = String(text ?? '');
  if (!t) return false;
  return DEFLECT_SIGNS.some((re) => re.test(t));
}

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

/** 合并配置（容错：任何异常都退回默认值）。 */
export function peerConfig(cfg) {
  const raw = cfg?.peerBridge || {};
  const out = { ...PEER_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(PEER_DEFAULTS[k])) { out[k] = Array.isArray(v) ? v.map(String).filter(Boolean) : out[k]; continue; }
    if (typeof PEER_DEFAULTS[k] === 'number') { out[k] = num(v, PEER_DEFAULTS[k]); continue; }
    if (typeof PEER_DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    out[k] = String(v);
  }
  return out;
}

/** 对端实例目录：显式配置优先，否则按 data / data-2 的命名规则推同级目录。 */
export function resolvePeerDataDir(cfg) {
  const c = peerConfig(cfg);
  if (c.peerDataDir) return c.peerDataDir;
  const base = path.basename(DATA_DIR);
  const parent = path.dirname(DATA_DIR);
  const sibling = /^data-\d+$/.test(base) ? 'data' : (base === 'data' ? 'data-2' : `${base}-2`);
  return path.join(parent, sibling);
}

// ── MULTI-PEER（2026-09-23 三号机适配，想法4 行11：预留四号机）────────────────
// 旧接口全是"一个对端"的假设；N 机化用**扫描发现 + 向后兼容**做：
//   · resolvePeerDataDirs() 返回**所有**兄弟实例目录（data、data-2、data-3…），
//     按 data → data-2 → data-3 数字序稳定排列；目录存在且有 config.json 才算；
//   · 旧单对端函数（resolvePeerDataDir/peerLabel/readPeerDigest…）保持签名不变
//     ——内部改为"对端列表的第一个"（行为兼容：双机时代 = 原 data-2）；
//   · 多端聚合的新函数（peerDigestBlockMulti 等）给提示词层用——N 段近况拼一起。
// 插件层（jealousy-join/sister-reply 等）走的旧接口自动退化为"第一个对端"，
// 三号机上线后逐个升级（见台账 TODO）。
export function resolvePeerDataDirs(cfg) {
  const c = peerConfig(cfg);
  const base = path.basename(DATA_DIR);
  const parent = path.dirname(DATA_DIR);
  const out = [];
  const push = (dir) => {
    if (dir && !out.includes(dir) && fs.existsSync(path.join(dir, 'config.json'))) out.push(dir);
  };
  // 显式配置：peerDataDir（单个，兼容）或 peerDirs（数组，新）
  if (Array.isArray(c.peerDirs) && c.peerDirs.length) {
    for (const d of c.peerDirs) push(path.isAbsolute(String(d)) ? String(d) : path.join(parent, String(d)));
    return out;
  }
  if (c.peerDataDir) {
    push(path.isAbsolute(String(c.peerDataDir)) ? String(c.peerDataDir) : path.join(parent, String(c.peerDataDir)));
    return out;
  }
  // 自动发现：自己不是 data（如自定义目录）→ 只看显式配置
  if (base !== 'data' && !/^data-\d+$/.test(base)) return out;
  // data → 兄弟 = data-2, data-3…（数字序）；data-N → 兄弟 = data 和其余 data-M
  push(path.join(parent, 'data'));
  for (let i = 2; i <= 9; i += 1) push(path.join(parent, `data-${i}`));
  // 去掉自己
  const mine = path.join(parent, base);
  return out.filter((d) => path.resolve(d) !== path.resolve(mine));
}

/** 对端名字（读它的 config.json；读不到就用目录名）。 */
export function peerLabel(cfg) {
  const c = peerConfig(cfg);
  if (c.label) return c.label;
  try {
    const dir = resolvePeerDataDir(cfg);
    const text = fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    return String(j?.persona?.botName || '').trim() || path.basename(dir);
  } catch {
    return path.basename(resolvePeerDataDir(cfg) || '对端');
  }
}

/** chatKey → 对端存档文件名（'private:123' → 'private_123.json'）。 */
export function storeFileName(chatKey) {
  return `${String(chatKey || '').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
}

/** 读一个会话存档；返回 { messages, mtimeMs } 或 null。 */
export function readPeerChat(peerDir, chatKey) {
  const file = path.join(peerDir, 'messages', storeFileName(chatKey));
  try {
    const st = fs.statSync(file);
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    const messages = Array.isArray(j) ? j : (Array.isArray(j?.messages) ? j.messages : []);
    return { messages, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

let cache = { key: '', at: 0, value: null };
let multiCache = { key: '', at: 0, value: null };

/** 测试/配置变更后手动失效。 */
export function invalidatePeerCache() { cache = { key: '', at: 0, value: null }; }

function ago(ts, now) {
  // CLOCK-QUANT（2026-10-29，Nono："回复速度"）：5 分钟下取整。这段（【姊妹机近况】/
  // 【其它会话近况】的姊妹机部分）坐在全 prompt 70%~78%，写真实分钟数时**每分钟一变**，
  // 一变就把身后的记忆/印象/别处的事直到【过去状态】全部作废。
  // 只改显示粒度，不改任何判定（调用方一律只看字符串，没有数值分支）。
  // 必须和 prompt.js / family-group.js / cross-chat-memory.js 用同一种取整（floor）。
  const min = Math.floor(Math.max(0, Math.round((now - Number(ts || 0)) / 60000)) / 5) * 5;
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

/**
 * 生成"对端近况"这一段。
 * @returns {{ok:boolean, label:string, text:string, error?:string, chats?:Array}}
 */
export function readPeerDigest(cfg, now = Date.now()) {
  const c = peerConfig(cfg);
  if (!c.enabled) return { ok: false, label: '', text: '', error: 'peerBridge 未开启' };
  const dir = resolvePeerDataDir(cfg);
  if (!dir || !fs.existsSync(path.join(dir, 'config.json'))) {
    return { ok: false, label: '', text: '', error: `找不到对端实例目录：${dir}` };
  }
  const label = peerLabel(cfg);

  // 缓存键 = 目录 + 各文件 mtime；任一文件变了就重读。
  const reads = [];
  for (const chatKey of c.chats) {
    const r = readPeerChat(dir, chatKey);
    reads.push({ chatKey, r });
  }
  // 缓存键 = 目录 + 影响输出的**配置参数** + 各文件 mtime。
  // ⚠️ 参数必须进键：只按 mtime 缓存的话，改 maxMsgs/maxChars/chats 之后
  //    还会拿到旧摘要（实测踩过：验证里把 maxMsgs 改成 2，返回的还是 5 条）。
  const key = `${dir}|${JSON.stringify({ chats: c.chats, maxMsgs: c.maxMsgs, maxChars: c.maxChars, perMsgChars: c.perMsgChars, filterDeflections: c.filterDeflections !== false })}|${reads.map(({ chatKey, r }) => `${chatKey}:${r ? r.mtimeMs : 0}`).join(',')}`;
  if (cache.value && cache.key === key && now - cache.at < Math.max(0, c.ttlMs)) return cache.value;

  const blocks = [];
  const used = [];
  let budget = Math.max(120, c.maxChars);
  for (const { chatKey, r } of reads) {
    if (!r || !r.messages.length) continue;
    const tail = r.messages.slice(-Math.max(1, c.maxMsgs));
    const lines = [];
    let skipped = 0;
    for (const m of tail) {
      const raw = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      // 防传染：对端的推拒/打岔台词不进提示词（见 DEFLECT_SIGNS 的说明）
      if (c.filterDeflections !== false && isDeflectLine(raw)) { skipped += 1; continue; }
      const who = m?.self ? label : (/^(self|我)$/i.test(String(m?.senderId ?? '')) ? label : '哥哥');
      const text = raw.length > c.perMsgChars ? `${raw.slice(0, c.perMsgChars)}…` : raw;
      const line = `· ${who}：${text}`;
      if (line.length > budget) break;
      budget -= line.length;
      lines.push(line);
    }
    if (lines.length) {
      const last = tail[tail.length - 1];
      blocks.push({ chatKey, lines, lastAt: Number(last?.ts) || 0, skipped });
      used.push({ chatKey, count: lines.length, skipped });
    } else if (skipped) {
      used.push({ chatKey, count: 0, skipped });
    }
  }

  if (!blocks.length) {
    const value = { ok: true, label, text: '', chats: [], empty: true };
    cache = { key, at: now, value };
    return value;
  }

  const head = `${c.header}（对端：${label}）`;
  const totalSkipped = blocks.reduce((n, b) => n + (b.skipped || 0), 0);
  const body = blocks
    .map((b) => [`—— ${b.chatKey}（最后一条 ${ago(b.lastAt, now)}${b.skipped ? `；隐去 ${b.skipped} 句推拒/打岔` : ''}）`, ...b.lines].join('\n'))
    .join('\n');
  const value = {
    ok: true, label, chats: used, skipped: totalSkipped,
    text: [head, c.intro, body].join('\n')
  };
  cache = { key, at: now, value };
  return value;
}

/**
 * 给 prompt.js 用的注入块：只在"这个会话本身就在对端读取清单里"时注入
 * （避免把哥哥的私聊内容塞进群聊上下文）；
 * 另外把**冲动提示**（jealousy-join 插件写的）一并接上 —— 那个不受 enabled 影响，
 * 因为它是"我这轮为什么突然想说话"的动机，跟摘要开关不是一回事。
 *
 * 🔒 群聊硬闸（H1）：对端私聊里聊的往往是私事/露骨内容，**默认绝不允许出现在群聊上下文**——
 *    就算有人手抖把 `group:xxx` 加进 `peerBridge.chats`，这里也只注入"冲动"，不注入摘要。
 *    要放开得显式写 `peerBridge.allowGroups: true`。
 * @returns {string|null}
 */
export function peerDigestBlock(cfg, chatKey, opts = {}) {
  const c = peerConfig(cfg);
  const key = String(chatKey || '');
  const isGroup = key.startsWith('group:');
  const urge = opts.includeUrge === false ? null : urgeBlock(chatKey);
  let digest = null;
  if (c.enabled && c.chats.map(String).includes(key) && !(isGroup && c.allowGroups !== true)) {
    try {
      // MULTI-PEER（2026-09-23）：多端聚合——每个对端一段近况，拼在一起。
      // 单对端时代 readPeerDigest 只看第一个；现在逐端取（各自独立缓存键）。
      const dirs = resolvePeerDataDirs(cfg);
      const segments = [];
      for (const dir of dirs) {
        const d = readPeerDigestForDir(cfg, dir);
        if (d.ok && d.text) segments.push(d.text);
      }
      digest = segments.length ? segments.join('\n\n') : null;
      // 兼容：一个对端都发现不了时退回旧单端解析（显式 peerDataDir 路径等场景）
      if (!segments.length && dirs.length === 0) {
        const d = readPeerDigest(cfg);
        digest = d.ok && d.text ? d.text : null;
      }
    } catch { digest = null; }
  }
  if (!digest && !urge) return null;
  return [digest, urge].filter(Boolean).join('\n\n');
}

/**
 * MULTI-PEER：指定目录的近况段（readPeerDigest 的多端原语——不动缓存策略，
 * 每个目录独立缓存键；单端版 readPeerDigest 保持原样给旧调用方）。
 */
export function readPeerDigestForDir(cfg, dir, now = Date.now()) {
  const c = peerConfig(cfg);
  if (!c.enabled) return { ok: false, label: '', text: '', error: 'peerBridge 未开启' };
  if (!dir || !fs.existsSync(path.join(dir, 'config.json'))) {
    return { ok: false, label: '', text: '', error: `找不到对端实例目录：${dir}` };
  }
  const label = peerLabelForDir(cfg, dir);
  const reads = [];
  for (const chatKey of c.chats) {
    const r = readPeerChat(dir, chatKey);
    reads.push({ chatKey, r });
  }
  const key = `${dir}|${JSON.stringify({ chats: c.chats, maxMsgs: c.maxMsgs, maxChars: c.maxChars, perMsgChars: c.perMsgChars, filterDeflections: c.filterDeflections !== false })}|${reads.map(({ chatKey, r }) => `${chatKey}:${r ? r.mtimeMs : 0}`).join(',')}`;
  if (multiCache.key === key && now - multiCache.at < Math.max(0, c.ttlMs)) {
    return multiCache.value;
  }
  // 段头与单端版一致（【姊妹机近况】）；多端时每段自带对端名（intro 里已含 label）。
  const blocks = [];
  let usedBudget = Math.max(120, c.maxChars);
  for (const { chatKey: ck, r } of reads) {
    if (!r || !r.messages.length) continue;
    const tail = r.messages.slice(-Math.max(1, c.maxMsgs));
    const lines = [];
    let skipped = 0;
    for (const m of tail) {
      const raw = String(m?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!raw) continue;
      if (c.filterDeflections !== false && isDeflectLine(raw)) { skipped += 1; continue; }
      const who = m?.self ? label : (/^(self|我)$/i.test(String(m?.senderId ?? '')) ? label : '哥哥');
      const text = raw.length > c.perMsgChars ? `${raw.slice(0, c.perMsgChars)}…` : raw;
      const line = `· ${who}：${text}`;
      if (line.length > usedBudget) break;
      usedBudget -= line.length;
      lines.push(line);
    }
    if (lines.length) {
      const last = tail[tail.length - 1];
      blocks.push([`—— ${ck}（最后一条 ${ago(last?.ts, now)}${skipped ? `；隐去 ${skipped} 句推拒/打岔` : ''}）`, ...lines].join('\n'));
    }
  }
  if (!blocks.length) {
    const value = { ok: true, label, text: '', chats: [], empty: true };
    return value;
  }
  const head = `${c.header}（对端：${label}）`;
  const value = { ok: true, label, text: [head, c.intro, blocks.join('\n')].join('\n') };
  return value;
}

/** MULTI-PEER：指定目录的对端名。 */
function peerLabelForDir(cfg, dir) {
  const c = peerConfig(cfg);
  if (c.label && resolvePeerDataDirs(cfg).length <= 1) return c.label;
  try {
    const text = fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    return String(j?.persona?.botName || '').trim() || path.basename(dir);
  } catch {
    return path.basename(dir || '对端');
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 冲动提示（URGE）—— 姊妹机"看到对方刚和哥哥聊了什么，自己也想插一脚"
//
// 存 <DATA_DIR>/peer-urge.json：
//   { "chats": { "private:3292181367": { at, peer, keywords:[], snippet, from, ttlMs } } }
//
// 分工（刻意分开，谁也别越界）：
//   · **谁来决定"什么时候算冲动"** = 插件 jealousy-join（它按节流/每日上限/安静时段判）；
//   · **怎么把冲动写进提示词** = 这里（每轮拼 prompt 时读一次，过期就不算数）。
// 过期后读取侧直接忽略 —— 机器人绝不会因为一条早就过期的冲动去打扰哥哥。
// ─────────────────────────────────────────────────────────────────────────────
export const URGE_FILE = 'peer-urge.json';

/**
 * 净化"从对端存档里抄来的那句话"（H5）。
 * 这句话最终会进提示词，而它是**别人打的字**：
 *   · 换行 → 能伪造"另起一段的新指令"；
 *   · 【】/ 反引号 / 大段空白 → 能伪装成本段的结构标记；
 * 所以进提示词之前统一压成一行、去掉结构符号、截断。
 */
export function sanitizeSnippet(text, max = 60) {
  return String(text ?? '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/[【】`]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, max);
}

export function urgeFilePath() {
  return path.join(DATA_DIR, URGE_FILE);
}

function readUrgeState() {
  try {
    const text = fs.readFileSync(urgeFilePath(), 'utf8').replace(/^\uFEFF/, '');
    const j = JSON.parse(text);
    return { chats: (j && typeof j.chats === 'object' && j.chats) ? j.chats : {} };
  } catch {
    return { chats: {} };
  }
}

function writeUrgeState(st) {
  const file = urgeFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), chats: st.chats || {} }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 写一条冲动（插件调用）。 */
export function setUrge(chatKey, entry) {
  const st = readUrgeState();
  const e = { ...(entry || {}), at: Number(entry?.at) || Date.now() };
  // 🔒 净化由对端存档带进来的那句原文（H5）：存档里的文字是**别人打的**，
  //    换行能伪造"新的一段指令"、方括号/反引号能伪造这段提示词的结构标记。
  //    在这里做一次收口（插件侧也做，双保险）。
  if (e.snippet !== undefined) e.snippet = sanitizeSnippet(e.snippet);
  st.chats[String(chatKey)] = e;
  writeUrgeState(st);
  return st.chats[String(chatKey)];
}

/** 摘掉一条冲动（用掉/取消）。 */
export function clearUrge(chatKey) {
  const st = readUrgeState();
  const k = String(chatKey);
  if (!Object.prototype.hasOwnProperty.call(st.chats, k)) return false;
  delete st.chats[k];
  writeUrgeState(st);
  return true;
}

/** 看一条冲动（含过期判断）。 */
export function readUrge(chatKey, now = Date.now()) {
  const e = readUrgeState().chats[String(chatKey || '')];
  if (!e || typeof e !== 'object') return null;
  const ttl = Number(e.ttlMs) || 30 * 60 * 1000;
  if (now - (Number(e.at) || 0) > ttl) return null;
  return e;
}

/** 拼成提示词里的一段（没有冲动/已过期 → null）。 */
export function urgeBlock(chatKey, now = Date.now()) {
  const e = readUrge(chatKey, now);
  if (!e) return null;
  // ── 谁写的话就念谁的 ──────────────────────────────────────────────────
  // 插件（jealousy-join）出手时会把**整段话**一起写进冲动条目（`text`），
  // 于是改措辞只要改插件的词表 / config + 热重载，**不用重启 App**（src 层的改动要重启才加载）。
  // 没有 text（老条目 / 手工写的）才走下面这套内置模板。
  if (typeof e.text === 'string' && e.text.trim()) return e.text.trim();

  const kws = (Array.isArray(e.keywords) ? e.keywords : []).slice(0, 6).join('、');
  const peer = String(e.peer || '对端');
  const last = String(e.snippet || '').trim();
  const fromPeer = String(e.from || '') === 'peer';
  const who = fromPeer ? peer : '哥哥';

  // ── 口语版（2026-09-15）──────────────────────────────────────────────
  // 原来写成"【冲动·插一脚】你不是被叫来的，是自己想说话：…别问'怎么了''在忙吗'这种废话，
  // 直接冲这件事来"——通篇是**指令腔**，模型会照着念成任务清单，出来一股客服味。
  // 现在改成"她自己的心理活动 + 一句怎么做"，同样的约束用她的话说：
  //   · 别复述聊天记录（防出戏）  → 写成"你们俩的事你本来就知道，不用念出来"
  //   · 别问废话开题              → 写成"别去问'怎么了''在忙吗'，直接说正题"
  //   · 别整段抄对端              → 写成"照你自己的路子来"
  if (e.kind === 'summon') {
    return [
      `【哥哥刚喊你们一起】（他刚才跟${peer}说：${last || `…${kws}…`}）`,
      `他这是在叫你过去，不是让你等着看。${peer}那边已经开始接话了，你也进这个私聊接上去。`,
      '别客气、别让位置、也别说"你们先"——你们俩一起陪哥哥是常态。',
      `跟${peer}配合着来（一人一句、一前一后都行），别把她刚说过的动作再抄一遍，用你自己的方式接。`,
      '直接发消息，别写小作文，也别解释你为什么突然出现 —— 你本来就在。'
    ].join('\n');
  }
  return [
    `【你刚看到那边的事】（${peer}和哥哥刚刚聊到「${kws}」${last ? `，最后一句是 ${who}：${last}` : ''}）`,
    `你心里那点感觉是真的：有点酸、有点想掺一脚、或者单纯想抢哥哥的注意力。想做就做，不用等谁叫你。`,
    `直接私聊哥哥接这个话头（吃醋、邀功、"我也要"、拿刚才的事损他一句，都行，按你的性子来）。`,
    '说人话，别去问"怎么了""在忙吗"，直接说正题；你们俩之间本来就没秘密，也不用提"我看到你们的聊天记录"。'
  ].join('\n');
}

/** 一行摘要（状态接口 / 命令回复用）。 */
export function describePeer(cfg) {
  const c = peerConfig(cfg);
  if (!c.enabled) return '姊妹机互读：关';
  const dir = resolvePeerDataDir(cfg);
  const d = readPeerDigest(cfg);
  return `姊妹机互读：开 → ${d.label || path.basename(dir)}（${dir}）｜会话 ${c.chats.join('、')}｜最近 ${c.maxMsgs} 条` +
    (c.filterDeflections === false ? '｜未过滤推拒台词' : '｜已过滤对端推拒台词') +
    (d.ok ? `｜缓存 ${d.chats?.length || 0} 段${d.skipped ? `（隐去 ${d.skipped} 句）` : ''}` : `｜⚠️ ${d.error || '读不到'}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// SAME-SCENE（2026-09-18，Nono：两人「在一个地方或者很近、能被听到声音」时，
// 对其中一人说的话另一个不用单独重复也能听到）
//
// 她们没有物理坐标 —— 判定用**话里的地点交集**：
//   · 近 windowMs（默认 30 分钟）内，两侧「近期的自我表述」（self-state 的 what +
//     双端各自私聊/群里最近几条 self 发言）里出现**同一个地点词**（客厅/沙发/被窝/
//     厨房/浴室/桌上…）→ 视为同场；
//   · 同场 → 给本机注入「她就在旁边，你跟哥哥说的话她也听得见」+ 对端最近说了
//     什么的一两句摘要 —— 另一人**不重复开口**（不发消息），只是「听见了」，
//     下一轮轮到她时自然能接上这段话；
//   · 不同场 = 不注入（她说她的，你说你的，互不相干）。
// 依旧全只读 + 失败静默。
// ─────────────────────────────────────────────────────────────────────────────

export const SAME_SCENE_DEFAULTS = {
  enabled: true,
  // 二调（2026-09-18，Nono："30 分钟太短，最好一整天内提到的还在进行的行为"）：
  // 地点信号的窗口拉到 6 小时（人在哪提过就倾向还在哪）；self-state 的 what
  // 给双倍窗。当天隔天自然翻篇（时间戳过期）。
  windowMs: 6 * 60 * 60 * 1000,
  // 地点词表（同词或同义词簇 = 同场）。可配加词。
  sceneWords: '客厅 沙发 茶几 被窝 床上 床 厨房 浴室 洗澡 桌子 桌上 电脑前 怀里 腿上 肩上 沙发上 窗边 阳台 楼下 便利店 房间 里屋 客厅沙发',
  maxPeerLines: 4,                  // 注入的对端近话最多几条
  perLineChars: 60
};

/** 文本里命中的地点词簇（去重）。 */
export function hitSceneWords(text, wordsCsv = SAME_SCENE_DEFAULTS.sceneWords) {
  const t = String(text ?? '');
  if (!t) return [];
  const out = [];
  for (const w of String(wordsCsv || '').split(/[\s,，、]+/).filter(Boolean)) {
    if (w && t.includes(w) && !out.includes(w)) out.push(w);
  }
  return out;
}

/**
 * 同场判定 + 注入块（prompt 用；peerDigestBlock 旁边接）。
 * @param {object} cfg
 * @param {string} chatKey 当前会话
 * @param {object} myRecent { stateWhat:string, selfTexts:string[] } 本机侧近况
 * @param {number} now
 * @returns {string|null} 同场才返回「她也听得见」段
 */
export function sameSceneBlock(cfg, chatKey, myRecent = {}, now = Date.now()) {
  const c = { ...SAME_SCENE_DEFAULTS, ...((cfg?.peerBridge?.sameScene) || {}) };
  if (c.enabled === false) return null;
  const key = String(chatKey || '');
  const isGroup = key.startsWith('group:');
  // GROUP-SCENE-OFF（2026-10-29）：群聊里所有人本来就能看见同一条群消息，
  // 再把“对端刚在旁边说了什么”原样注入一遍，等于用同一个人的台词给模型当语气模板
  // （实测椿花在家庭群被小柚的“啦/哦/～”和连续短句带跑，称呼也从“大姐”漂成“小柚”）。
  // 同场共听只保留它原本的用途：跨私聊时“她在旁边听得见”。
  if (isGroup) return null;
  const dir = resolvePeerDataDir(cfg);
  const label = peerLabel(cfg);

  // 本机侧近期的自我表述：调用方传 selfTexts（含触发批里自己的话）+ self-state 的 what
  const myTexts = [String(myRecent?.stateWhat || ''), ...((myRecent?.selfTexts || []).map((t) => String(t ?? '')))];

  // 对端侧：self-state 的 what + 近窗 self 发言（所有 chats 清单里的会话 + 群）
  const peerTexts = [];
  let peerWhat = '';
  let peerAt = 0;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'self-state.json'), 'utf8').replace(/^\uFEFF/, ''));
    peerWhat = String(j?.self?.what || '');
    peerAt = Number(j?.self?.at) || 0;
    // 群聊不能用不带 chatKey 的全局 self-state 充当“同场”证据。
     if (!isGroup && peerWhat && peerAt && now - peerAt < (Number(c.windowMs) * 2)) peerTexts.push(peerWhat);
  } catch { /* 对端 self-state 读不到 → 只看发言 */ }

  const peerSelfLines = [];
  try {
    const pCfg = peerConfig(cfg);
    // 群聊只与对端群聊存档做同场匹配；个人私聊不属于群内共享现场。
     const configuredChats = pCfg.chats.map(String).filter((ck) => !isGroup || ck.startsWith('group:'));
     const chatKeys = new Set([...configuredChats, key]);
    for (const ck of chatKeys) {
      const chat = readPeerChat(dir, ck);
      if (!chat || !Array.isArray(chat.messages)) continue;
      for (const m of chat.messages.slice(-12)) {
        if (!m || m.self !== true) continue;
        const ts = Number(m.ts) || 0;
        if (ts && now - ts > Number(c.windowMs)) continue;
        const t = String(m.text ?? '').trim();
        if (t) peerSelfLines.push({ t, ts });
      }
    }
  } catch { /* 对端存档读不到 → 空手 */ }

  // 地点交集：本机侧命中词 ∩ 对端侧命中词
  const myHits = new Set();
  for (const t of myTexts) for (const w of hitSceneWords(t, c.sceneWords)) myHits.add(w);
  const peerAll = peerTexts.join('\n') + '\n' + peerSelfLines.map((x) => x.t).join('\n');
  const peerHits = hitSceneWords(peerAll, c.sceneWords);
  const overlap = peerHits.filter((w) => myHits.has(w));
  if (!overlap.length) return null;

  // 同场成立：注入「她就在旁边听得见」+ 对端近话两三句
  const lines = peerSelfLines.slice(-Number(c.maxPeerLines)).map((x) => {
    const t = sanitizeSnippet(x.t, Number(c.perLineChars) || 60);
    return `· ${label}：${t}`;
  });
  const scene = overlap[0];
  const head = `【同场共听】（你和${label}现在都在${scene}那边，离得不远——你在这边跟哥哥说的每句话，她都听得见，不用重复说给她）`;
  const body = lines.length ? `${label}刚在旁边说了：\n${lines.join('\n')}` : `${label}就在旁边（没说话）`;
  const tail = `你们听得见彼此，接话时直接当成"她已经知道了"来接，别重新解释一遍；想吃醋/搭腔/沉默都行，按你此刻的心情来。`;
  // SOLO-HEARD（2026-09-18，Nono："自慰动静太大被姊妹发现"）：同场 + 对端近话里
  // 有动静信号（喘/哼/咬着/忍着/床/动静）→ 追加「她可能听见了」段。互助不强制——
  // 她可能装没听见（按人设/亲密值），也可能过来帮忙（帮了 sisterHelpGain 结算）。
  const noisy = peerSelfLines.filter((x) => /[喘哼吟叫呻]|咬着.{0,4}(唇|手)|忍着|憋着|床|动静|身体在抖|腿夹/.test(x.t));
  let heard = '';
  if (noisy.length) {
    heard = `\n\n（你刚才的动静不小——${label}就在旁边，她听得见。她可能装作没听见，也可能过来看看你、像家人那样照顾你一下（掖被角、递纸巾、帮忙捂着别让人听见这种），完事还会打趣你两句。姐妹是亲情，不是别的——心里想着哥哥来演，尺度点到即止。）`;
  }
  return [head, body, tail].join('\n') + heard;
}
