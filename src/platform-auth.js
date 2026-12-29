import { normalizeGroupResponse } from './platform-bot-group-policy.js';
// 平台账号中心。密码使用 scrypt+随机盐，令牌只保存 SHA-256 摘要。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function token() { return crypto.randomBytes(32).toString('base64url'); }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
// ── 公开 ID（2026-10-31）────────────────────────────────────────────────
// 登录账号是本人起的名字，公开 ID 是注册时随机发的 8 位数字 —— 两者彻底分开：
//   · 账号只用来登录，别人看不到，也不该拿它当"加好友"的号码；
//   · 公开 ID 只用来给别人搜、加好友，永远不改，永远不重复；
//   · QQ 号是可选的绑定项，让习惯用 QQ 号的人也能被搜到。
// 随机号码用 crypto 取，冲突就重摇；1 亿空间对家庭/小圈子服务器足够。
const PUBLIC_ID_DIGITS = 8;
function randomDigits(length) {
  let out = '';
  while (out.length < length) {
    const byte = crypto.randomBytes(1)[0];
    // 拒绝采样，避免 250-255 造成的分布偏斜
    if (byte >= 250) continue;
    out += String(byte % 10);
  }
  // 首位不能是 0，否则看起来不像个"号码"，也容易被当成空值
  return out[0] === '0' ? `${1 + (crypto.randomBytes(1)[0] % 9)}${out.slice(1)}` : out;
}
// ── 群频道分组（2026-10-31）──────────────────────────────────────────────
// Discord 那套：一个群下面先分「分组」，分组里再是「频道」。
// 几千人的群全挤在一个时间线里根本没法看，拆成 闲聊区 / 攻略区 / 人设区 / 插件区
// 之后各聊各的，谁也不刷屏。频道只切消息流和历史，不切成员 —— 进群就是全频道都能看。
const DEFAULT_CATEGORY_NAME = '闲聊';
const DEFAULT_CHANNEL_NAME = '闲聊区';
const MAX_CATEGORIES = 20;
const MAX_CHANNELS = 50;
const MAX_GROUP_BOTS = 500;
const MAX_GROUP_MEMBERS = 5000;
function randomTag(prefix) { return `${prefix}_${crypto.randomBytes(6).toString('hex')}`; }
/** 老群补默认分组/频道；分类被删后留下的孤儿频道挪回第一个分类。返回是否改过。 */
function ensureGroupChannels(group) {
  if (!group) return false;
  let changed = false;
  if (!Array.isArray(group.categories) || !group.categories.length) {
    group.categories = [{ id: 'cat_default', name: DEFAULT_CATEGORY_NAME, order: 0 }];
    changed = true;
  }
  if (!Array.isArray(group.channels) || !group.channels.length) {
    group.channels = [{ id: 'ch_general', name: DEFAULT_CHANNEL_NAME, categoryId: group.categories[0].id, topic: '', order: 0 }];
    changed = true;
  }
  const known = new Set(group.categories.map((item) => item.id));
  for (const channel of group.channels) {
    if (!known.has(channel.categoryId)) { channel.categoryId = group.categories[0].id; changed = true; }
    if (channel.topic === undefined) { channel.topic = ''; changed = true; }
    if (channel.order === undefined) { channel.order = 0; changed = true; }
  }
  // 每个分组有自己的公告（2026-11-01）：分组公告只给这个分组的人看，
  // 群级 announcement 仍然在，是全群总公告 —— 两条互不影响、各算各的已读。
  for (const category of group.categories) {
    if (category.announcement === undefined) { category.announcement = ''; changed = true; }
    if (category.announcementAt === undefined) { category.announcementAt = 0; changed = true; }
    if (category.announcementBy === undefined) { category.announcementBy = ''; changed = true; }
    if (category.announcementRequired === undefined) { category.announcementRequired = false; changed = true; }
    if (!category.announcementReads || typeof category.announcementReads !== 'object') { category.announcementReads = {}; changed = true; }
  }
  // 群文件也按分组分开：老文件没有 categoryId 的，归到第一个分组。
  for (const file of group.files || []) {
    if (!file.categoryId || !known.has(file.categoryId)) { file.categoryId = group.categories[0].id; changed = true; }
  }
  return changed;
}
/** 分组公告还没读完？跟群级公告同一套规则：群主/管理员永远不挡。 */
function categoryPending(category, group, userId) {
  if (!category || !group) return false;
  if (category.announcementRequired !== true || !category.announcement) return false;
  if (group.ownerId === userId || (group.admins || []).includes(userId)) return false;
  const reads = category.announcementReads || {};
  return Number(reads[userId] || 0) < Number(category.announcementAt || 0);
}
// 输入法会把数字打成全角（１２３），复制粘贴还会带零宽字符和空格。
// 加好友时这些都当成同一个号码，不然用户看着「一模一样」却搜不到人。
function canonicalDigits(value) {
  return String(value ?? '')
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\u200B-\u200D\uFEFF\u00A0]/g, '');
}
// 只把全角折成半角、空格留着：用来认「ＩＤ 24085271」这种整段复制下来的写法。
// 顺序很重要：先折全角，再剥 ID 前缀，否则全角的「ＩＤ」匹配不上前缀规则。
function foldWidth(value) {
  let out = '';
  for (const ch of String(value ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0xFF01 && code <= 0xFF5E) out += String.fromCharCode(code - 0xFEE0);
    else if (code === 0x3000) out += ' ';
    else out += ch;
  }
  return out;
}
// 账号名/昵称比对用：全角字母数字、全角标点一起折成半角，再抹掉不可见字符。
// 手机上中文输入法经常把 "feiyu" 打成 "ｆｅｉｙｕ"，肉眼分不出来，字节却不一样。
function canonicalText(value) {
  let out = '';
  for (const ch of String(value ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0xFF01 && code <= 0xFF5E) out += String.fromCharCode(code - 0xFEE0);
    else if (code === 0x3000) out += ' ';
    else out += ch;
  }
  return out.replace(/[\s\u200B-\u200D\uFEFF\u00A0]/g, '').toLowerCase();
}
function normalizeQq(value) {
  const qq = canonicalDigits(value);
  if (!qq) return '';
  if (!/^[1-9]\d{4,11}$/.test(qq)) throw new Error('QQ 号应为 5-12 位数字');
  return qq;
}
// 手机键盘和输入法会把密码打成别的样子：全角字母数字、中文标点、智能引号、
// 复制粘贴带进来的零宽字符。密码本身没变，只是「打出来的字节」变了。
// 只在原样比对失败后才用这些等价写法再试一次，不改变已存哈希。
const SMART_QUOTES = { '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'",
  '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u201F': '"', '\u2033': '"',
  '\u3000': ' ', '\u00A0': ' ', '\u2013': '-', '\u2014': '-', '\uFF5E': '~', '\u301C': '~' };
function foldPassword(value) {
  let out = '';
  for (const ch of String(value ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0xFF01 && code <= 0xFF5E) out += String.fromCharCode(code - 0xFEE0);
    else if (SMART_QUOTES[ch] !== undefined) out += SMART_QUOTES[ch];
    else if (code >= 0x200B && code <= 0x200D) continue;
    else if (code === 0xFEFF) continue;
    else out += ch;
  }
  return out;
}
function normalizeEmail(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return '';
  if (v.length > 120) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return '';
  return v;
}

/** 邮箱打码：ab***@example.com */
function maskEmail(value) {
  const v = String(value || '');
  if (!v.includes('@')) return '';
  const [name, domain] = v.split('@');
  const keep = name.slice(0, Math.min(2, name.length));
  return keep + '***@' + domain;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

/**
 * 异步版 password hash（2026-11-04，群友审计）。
 * scryptSync 单次约 100ms，注册高峰会把事件循环卡住 ——
 * 用 crypto.scrypt（libuv 线程池）代替，不阻塞其它请求。
 * 输出格式和 hashPassword 完全一致，老密码照样能验。
 */
function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64, (error, derived) => {
      if (error) reject(error);
      else resolve(`${salt}:${derived.toString('hex')}`);
    });
  });
}
function checkPassword(password, encoded) {
  const [salt, expected] = String(encoded || '').split(':');
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const target = Buffer.from(expected, 'hex');
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

// ── LOGIN-THROTTLE（2026-10-30，安全审计）─────────────────────────────────
// 原来 login() 不限次数：8 位密码 + scrypt 单次约 100ms，本地脚本一晚能试
// 数十万组合；一旦按教程挂到公网（内网穿透/Tailscale 之外的方式），就是远程爆破面。
//
// 两条维度**各自独立**计数，任一超限即拒绝：
//   · 账号维度 —— 防「换 IP 继续打同一个号」（僵尸网络/代理池最常见的打法）
//   · 来源维度 —— 防「用同一个 IP 轮流打一堆账号」（撞库）
// 只按「账号+IP」组合计数是不够的：攻击者换个代理就重置了。
// 内存态即可：重启清零不会造成长期风险，也不落盘减少泄露面。
const LOGIN_FAILS = globalThis.__LOGIN_FAILS__ || (globalThis.__LOGIN_FAILS__ = new Map());
const LOGIN_WINDOW_MS = 15 * 60 * 1000;   // 15 分钟窗口
// 2026-11-06 放宽：群友反馈「密码明明对，却一直提示错误」。
// 8 次失败锁 15 分钟，手滑重试几轮就把自己锁死；手机/电脑/公司网络常共用出口，
// IP 维度也会误伤。正常用户不会连续输错 15 次，不影响防爆破。
const LOGIN_MAX_FAILS = 15;               // 单账号单窗口最多 15 次失败
const LOGIN_MAX_FAILS_PER_IP = 100;       // 单来源单窗口最多 100 次失败
const LOGIN_MAX_ID_LEN = 64;
function acctKey(id) { return `a:${String(id || '').trim().slice(0, LOGIN_MAX_ID_LEN)}`; }
function ipKey(ip) { return `i:${String(ip || 'unknown').slice(0, 64)}`; }
function pruneFails(map, key, now) {
  const list = (map.get(key) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (list.length) map.set(key, list); else map.delete(key);
  return list;
}
/** 抛出前先调用；超限直接拒绝，不给密码校验机会（防时序侧信道）。 */
function assertLoginAllowed(id, ip) {
  const now = Date.now();
  const checks = [[acctKey(id), LOGIN_MAX_FAILS], [ipKey(ip), LOGIN_MAX_FAILS_PER_IP]];
  for (const [key, max] of checks) {
    const list = pruneFails(LOGIN_FAILS, key, now);
    if (list.length >= max) {
      const waitMin = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - list[0])) / 60000));
      const err = new Error(`尝试次数过多，请 ${waitMin} 分钟后再试。这不是密码错误，稍等后可以直接用原密码登录`);
      err.code = 'LOGIN_THROTTLED';
      throw err;
    }
  }
}
function noteLoginFail(id, ip) {
  const now = Date.now();
  for (const [key, max] of [[acctKey(id), LOGIN_MAX_FAILS], [ipKey(ip), LOGIN_MAX_FAILS_PER_IP]]) {
    const list = pruneFails(LOGIN_FAILS, key, now);
    list.push(now);
    LOGIN_FAILS.set(key, list.slice(-max * 2));
  }
  if (LOGIN_FAILS.size > 5000) {
    // 防内存膨胀：丢掉最老的一半
    let n = 0;
    for (const k of LOGIN_FAILS.keys()) { LOGIN_FAILS.delete(k); if (++n >= 2500) break; }
  }
}
/** 登录成功：只清这个账号的计数，**不清 IP 计数**（避免攻击者用一次成功登录洗掉 IP 侧记录）。 */
function noteLoginOk(id, ip = '') {
  LOGIN_FAILS.delete(acctKey(id));
  if (!ip) return;
  const key = ipKey(ip);
  const now = Date.now();
  const list = pruneFails(LOGIN_FAILS, key, now);
  if (!list.length) return;
  const keep = list.slice(Math.floor(list.length / 2));
  if (keep.length) LOGIN_FAILS.set(key, keep); else LOGIN_FAILS.delete(key);
}

export class AccountStore {
  constructor(file) {
    this.file = file;
    this.lock = Promise.resolve();
    const data = this.#load();
    this.version = data.version || 2;
    this.accounts = data.accounts;
    this.groups = data.groups || {};
    // Bot 私聊授权：requesterId -> { [agentId]: { status, at, ownerId } }
    // status: pending | approved | rejected
    this.botChatRequests = data.botChatRequests && typeof data.botChatRequests === 'object' ? data.botChatRequests : {};
    // 老数据（1.0.3 及以前）没有 publicId / 群号：启动时补齐并落盘一次。
    // 只加字段，不动任何人的账号、好友、Bot、群成员 —— 登录照旧用原来的账号。
    if (this.#migrateIdentities()) this.#save();
  }
  /**
   * 给缺 publicId 的账号补一个，给缺群号的群补一个。
   * 返回是否真的改过，调用方据此决定要不要写盘。
   */
  #migrateIdentities() {
    let changed = false;
    const used = new Set(this.accounts.map((a) => a.publicId).filter(Boolean));
    // 账号数不可能超过 1 亿；真到了就说明该换更长的 ID 了。
    for (const account of this.accounts) {
      if (!account.publicId) {
        let candidate = '';
        do { candidate = randomDigits(PUBLIC_ID_DIGITS); } while (used.has(candidate));
        used.add(candidate);
        account.publicId = candidate;
        changed = true;
      }
      if (account.qq === undefined) account.qq = '';
      account.friends ||= [];
      account.friendRequests ||= [];
      account.groups ||= [];
    }
    const usedGroups = new Set(Object.values(this.groups).map((g) => g.number).filter(Boolean));
    for (const group of Object.values(this.groups)) {
      if (!group.number) {
        let candidate = '';
        do { candidate = randomDigits(8); } while (usedGroups.has(candidate));
        usedGroups.add(candidate);
        group.number = candidate;
        changed = true;
      }
      group.admins ||= [];
      group.joinRequests ||= [];
      group.invites ||= [];
      if (group.joinMode === undefined) group.joinMode = 'approval';
      if (group.joinQuestion === undefined) group.joinQuestion = '';
      if (group.joinAnswer === undefined) group.joinAnswer = '';
      // 全员禁言 / 群文件上传权限 / 群文件库。老群默认"谁都能传"，跟 QQ 群一致。
      if (group.muteAll === undefined) group.muteAll = false;
      if (group.filePolicy === undefined) group.filePolicy = 'all';
      group.files ||= [];
      // 群公告（2026-10-31）：老群没有公告，补成空的；不强制阅读。
      // announcementReads 记的是"读到了哪个版本（announcementAt）"，公告一改，旧回执自动作废。
      if (group.announcement === undefined) group.announcement = '';
      if (group.announcementAt === undefined) group.announcementAt = 0;
      if (group.announcementBy === undefined) group.announcementBy = '';
      if (group.announcementRequired === undefined) group.announcementRequired = false;
      if (!group.announcementReads || typeof group.announcementReads !== 'object') group.announcementReads = {};
      // 群频道分组（2026-10-31）：老群自动补「闲聊 / 闲聊区」，
      // 原来的历史仍然是 group:<groupId>，读取时按默认频道兜底（见 platform-server）。
      if (ensureGroupChannels(group)) changed = true;
    }
    return changed;
  }
  /** 找账号：只认公开 ID。登录账号是私密的，永远不能拿来搜人。 */
  #findByPublicId(value) {
    const key = String(value ?? '').trim();
    if (!key) return null;
    return this.accounts.find((a) => String(a.publicId || '') === key) || null;
  }
  /**
   * 找账号（加好友用）：8 位数字 ID、绑定的 QQ 号、登录账号名、昵称，四种都认。
   * 界面上到处显示的是昵称，人照着打进来是最自然的动作 —— 只认号码等于逼他去翻「我的资料」。
   * 昵称允许重名，所以账号名/昵称只在唯一命中时认；命中多个就当他没搜到，宁可让他换个写法，也不能加错人。
   */
  #findSearchable(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    const byPublic = this.#findByPublicId(raw);
    if (byPublic) return byPublic;
    // 界面上号码是写成「ID 24085271」给人的，很多人会连前缀一起复制过来；
    // 手机输入法还可能补个 # 或全角冒号。这些都按同一个号码认。
    const key = foldWidth(raw).replace(/^(?:id|iD|Id|ID)\s*[:：]?\s*/i, '').replace(/^#+/, '').trim();
    if (!key) return null;
    // 全角数字、零宽字符、空格都按同一个号码处理；老账号里存的号码也一起归一化后再比。
    const digits = canonicalDigits(key);
    if (/^[1-9]\d{4,11}$/.test(digits)) {
      const byNumber = this.accounts.find((a) => String(a.publicId || '') === digits || canonicalDigits(a.qq) === digits);
      if (byNumber) return byNumber;
    }
    const flat = canonicalText(key);
    if (!flat) return null;
    // 登录账号是私密的，永远不参与搜人（旧版本就是这么定的，别为了图省事放开）；
    // 这里只比昵称，重名就当他没搜到，让他改用数字 ID。
    const found = new Set();
    for (const a of this.accounts) {
      if (a.displayName && canonicalText(a.displayName) === flat) found.add(a);
    }
    return found.size === 1 ? [...found][0] : null;
  }
  #load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(data?.accounts) || data.accounts.some(a => !a || typeof a !== 'object' || Array.isArray(a))) {
        throw new Error('账号文件格式异常，已保留原文件');
      }
      for (const account of data.accounts) {
        if (!Array.isArray(account.sessions)) account.sessions = [];
      }
      return data;
    } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, accounts: [] };
      throw new Error('无法读取账号文件，已停止写入以保护原数据');
    }
  }
  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({
      version: this.version,
      accounts: this.accounts,
      groups: this.groups || {},
      botChatRequests: this.botChatRequests || {}
    }, null, 2), 'utf8');
    fs.renameSync(temp, this.file);
  }
  async #write(fn) {
    const result = this.lock.then(fn, fn);
    this.lock = result.catch(() => {});
    return result;
  }
  async register({ id: requestedId, password, displayName = '', qq = '', email = '' }) {
    const pass = String(password || '');
    if (pass.length < 8 || pass.length > 200) throw new Error('密码长度需为 8-200 位');
    // 登录账号由本人指定，不限制位数与字符（只要求非空、不带空白、别太长）。
    const wanted = String(requestedId || '').trim();
    if (!wanted) throw new Error('请填写账号');
    if (/\s/.test(wanted)) throw new Error('账号不能包含空格');
    if (wanted.length > 64) throw new Error('账号最多 64 个字符');
    const qqNumber = normalizeQq(qq);
    return this.#write(async () => {
      // 账号名比对统一抹平大小写与全角数字：NONO 和 nono 不能变成两个人。
      const wantedKey = canonicalText(wanted);
      if (this.accounts.some((a) => canonicalText(a.id) === wantedKey)) {
        throw new Error(`账号 ${wanted} 已被注册，请直接用该账号登录`);
      }
      // 号码不能被别人占成「数字 ID」或「QQ 号」，否则同一个号码会有两个主人。
      const wantedDigits = canonicalDigits(wanted);
      if (/^[1-9]\d{4,11}$/.test(wantedDigits) && this.accounts.some((a) => canonicalDigits(a.publicId) === wantedDigits || canonicalDigits(a.qq) === wantedDigits)) {
        throw new Error(`号码 ${wantedDigits} 已被其他账号用作数字 ID 或 QQ 号，请换一个账号`);
      }
      if (qqNumber && this.accounts.some((a) => a.qq === qqNumber || canonicalDigits(a.publicId) === qqNumber || canonicalDigits(a.id) === qqNumber)) {
        throw new Error(`QQ 号 ${qqNumber} 已经绑定了别的账号`);
      }
      const id = wanted;
      const session = token();
      const now = Date.now();
      const name = String(displayName || '').trim().slice(0, 40);
      this.accounts.push({
        id, publicId: this.#newPublicId(), qq: qqNumber,
        displayName: name, passwordHash: await hashPasswordAsync(pass), sessions: [digest(session)],
        email: String(email || '').trim().toLowerCase().slice(0, 120),
        agents: [], friends: [], friendRequests: [], groups: [], createdAt: now
      });
      this.#save();
      return { id, publicId: this.accounts[this.accounts.length - 1].publicId, qq: qqNumber, displayName: name, token: session, admin: this.accounts[this.accounts.length - 1].admin === true };
    });
  }
  /** 摇一个没被占用的公开 ID。调用方必须在写锁里。 */
  #newPublicId() {
    const used = new Set(this.accounts.map((a) => a.publicId).filter(Boolean));
    let candidate = '';
    do { candidate = randomDigits(PUBLIC_ID_DIGITS); } while (used.has(candidate));
    return candidate;
  }
  /**
   * 认登录输入：账号名（不分大小写、全角数字当半角）、8 位数字 ID、绑定的 QQ 号都能登。
   * 手机上根本没有「本机账号」列表（那个接口只给回环地址），用户手里只有界面上的
   * 8 位数字 ID 和 QQ 号 —— 只认账号名的话，跨设备就等于登不进去。
   * 同一个号码命中多个账号时返回 null：宁可让他补账号名，也不能随机进错家。
   */
  #resolveLogin(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    // 界面上号码是写成「ID 24085271」给人的，很多人会连前缀一起复制过来；
    // 手机输入法还可能补个 # 或全角冒号。这些都按同一个号码认。
    const key = foldWidth(raw).replace(/^(?:id|iD|Id|ID)\s*[:：]?\s*/i, '').replace(/^#+/, '').trim();
    if (!key) return null;
    const flat = canonicalText(key);
    // 四种类别各找一遍：账号名、8 位数字 ID / QQ 号、昵称。
    const found = new Set();
    for (const a of this.accounts) if (canonicalText(a.id) === flat) found.add(a);
    const digits = canonicalDigits(key);
    if (/^[1-9]\d{4,11}$/.test(digits)) {
      for (const a of this.accounts) if (canonicalDigits(a.publicId) === digits || canonicalDigits(a.qq) === digits) found.add(a);
    }
    // 昵称：手机上根本没有「本机账号」列表可点，用户眼前只有自己那个昵称，
    // 十有八九就是照着昵称往输入框里打的。昵称允许重名，所以只在唯一命中时认。
    for (const a of this.accounts) if (a.displayName && canonicalText(a.displayName) === flat) found.add(a);
    // 命中多个账号就认不出来：宁可让他补账号名，也不能随机进错家。
    return found.size === 1 ? [...found][0] : null;
  }

  #verifyAccountPassword({ id, password, ip = '' }) {
    const account = this.#resolveLogin(id);
    // 节流按「解析到的账号」计数：换个写法（账号名 / 数字 ID / QQ）绕不过上限；
    // 解析不到就按原文计数，至少能挡住对同一个名字的反复尝试。
    const throttleId = account ? `#${account.id}` : String(id || '');
    assertLoginAllowed(throttleId, ip);
    // 手机键盘偶尔会在密码前后带一个空格/换行，或者把字母数字打成全角、
    // 把引号换成中文引号。原样验不过就把这些「看起来一样」的写法挨个再验一遍。
    const pass = String(password ?? '');
    const candidates = [pass, pass.trim(), foldPassword(pass), foldPassword(pass).trim()];
    const passwordOk = !!account && candidates.some((item, index, list) => !!item && list.indexOf(item) === index && checkPassword(item, account.passwordHash));
    if (!passwordOk) {
      noteLoginFail(throttleId, ip);
      // 提示保持含糊：不告诉外面「这个账号存在、只是密码错了」。
      throw new Error('账号或密码错误。账号名、8 位数字 ID、QQ 号、昵称都能登，注意大小写和全角半角');
    }
    noteLoginOk(throttleId, ip);
    return account;
  }

  /** 只校验账号密码，不签发/轮换登录 session，供 Git Smart-HTTP 等无状态 Basic Auth 复用。 */
  verifyCredentials({ id, password, ip = '' }) {
    const account = this.#verifyAccountPassword({ id, password, ip });
    return { id: account.id, publicId: account.publicId || '', qq: account.qq || '', displayName: account.displayName || '', admin: account.admin === true };
  }

  async login({ id, password, ip = '' }) {
    const account = this.#verifyAccountPassword({ id, password, ip });
    const session = token();
    return this.#write(async () => {
      account.sessions = [...(account.sessions || []), digest(session)].slice(-5);
      this.#save();
      return { id: account.id, publicId: account.publicId || '', qq: account.qq || '', displayName: account.displayName || '', token: session, admin: account.admin === true };
    });
  }
  user(session) {
    if (typeof session !== 'string' || !session) return null;
    const hash = digest(session || '');
    const account = this.accounts.find((a) => (a.sessions || []).includes(hash));
    return account ? { id: account.id, publicId: account.publicId || '', qq: account.qq || '', displayName: account.displayName || '', avatar: account.avatar || '', admin: account.admin === true } : null;
  }
  userById(userId) {
    const key = String(userId || '').trim();
    if (!key) return null;
    const account = this.accounts.find((a) => String(a.id) === key);
    return account ? { id: account.id, publicId: account.publicId || '', qq: account.qq || '', displayName: account.displayName || '', avatar: account.avatar || '', admin: account.admin === true } : null;
  }
  /**
   * 改自己的资料：昵称和头像。
   * 只动"别人看到的这张名片"，不碰密码、不碰 Bot、不碰任何聊天记录。
   * 头像存的是 /media/xxx 这种平台内地址（上传接口会给），不接受外链。
   */
  async updateProfile(session, { displayName, avatar, qq } = {}) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    if (displayName !== undefined) {
      const value = String(displayName).trim().slice(0, 40);
      if (!value) throw new Error('昵称不能为空');
      account.displayName = value;
    }
    if (avatar !== undefined) {
      const value = String(avatar || '').trim();
      if (value && !/^\/media\/[\w.-]+$/.test(value)) throw new Error('头像地址无效');
      account.avatar = value.slice(0, 500);
    }
    if (qq !== undefined) {
      const value = normalizeQq(qq);
      if (value && this.accounts.some((a) => a.id !== account.id && a.qq === value)) throw new Error(`QQ 号 ${value} 已经绑定了别的账号`);
      account.qq = value;
    }
    await this.#write(async () => this.#save());
    return { id: account.id, publicId: account.publicId || '', qq: account.qq || '', displayName: account.displayName || '', avatar: account.avatar || '' };
  }
  /**
   * 改密码：必须先验旧密码，改完把其它设备的登录全部踢掉，只留当前这一个。
   * 这样密码泄露后改一次，别人手里的旧令牌就同时失效了。
   */
  async changePassword(session, { oldPassword, newPassword } = {}) {
    const hash = digest(session || '');
    const account = this.accounts.find((a) => (a.sessions || []).includes(hash));
    if (!account) throw new Error('请先登录');
    if (!checkPassword(String(oldPassword || ''), account.passwordHash)) throw new Error('原密码不对');
    const pass = String(newPassword || '');
    if (pass.length < 8 || pass.length > 200) throw new Error('新密码长度需为 8-200 位');
    if (pass === String(oldPassword || '')) throw new Error('新密码不能和原密码一样');
    account.passwordHash = hashPassword(pass);
    account.sessions = [hash];
    await this.#write(async () => this.#save());
    return true;
  }
  /**
   * 本机管理员重置密码：忘记密码时不用重装、不用改数据文件。
   * 只允许从回环地址调用（平台服务器那边卡），并且会把所有设备踢下线。
   * 接受账号名 / 数字 ID / QQ 号任意一种写法。
   */
  async localResetPassword(identifier, newPassword) {
    const account = this.#resolveLogin(identifier);
    if (!account) throw new Error('找不到这个账号');
    const pass = String(newPassword || '');
    if (pass.length < 8 || pass.length > 200) throw new Error('新密码长度需为 8-200 位');
    account.passwordHash = hashPassword(pass);
    account.sessions = [];
    await this.#write(async () => this.#save());
    return { id: account.id, publicId: account.publicId || '', displayName: account.displayName || '' };
  }
  /**
   * 本机账号名片（登录页的"本地密码本"用）。
   * 只暴露账号与昵称 —— 密码哈希、令牌一律不出这个文件。
   * 桌面端是单机单人使用，账号列表本来就躺在他自己的磁盘上；
   * 登录仍然必须输对密码。
   */
  localAccounts() {
    return this.accounts.slice(0, 20).map((a) => ({ id: a.id, publicId: a.publicId || '', displayName: a.displayName || '' }));
  }
  async createAgent(session, name = '') {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const id = `qa_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const secret = token();
    return this.#write(async () => {
      account.agents ||= [];
      account.agents.push({ id, name: String(name || '').trim().slice(0, 60), secretHash: digest(secret), createdAt: Date.now(), lastSeenAt: null });
      this.#save();
      return { id, secret };
    });
  }
  /** 设置这个 Bot 允许在哪些群发言。空数组 = 不限（所有群都能说）。 */
  async setAgentGroups(session, agentId, groupIds) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const agent = (account.agents || []).find((a) => a.id === agentId);
    if (!agent) throw new Error('这个 Bot 不存在');
    const list = Array.isArray(groupIds)
      ? [...new Set(groupIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 100)
      : [];
    agent.allowedGroups = list;
    this.#save();
    return { allowedGroups: list };
  }

  /** 这个 Bot 能不能在指定群发言。allowedGroups 为空 = 不限。 */
  agentCanSpeakIn(agentId, groupId) {
    const ownerId = this.agentOwner(agentId);
    if (!ownerId) return false;
    const owner = this.accounts.find((a) => a.id === ownerId);
    const agent = (owner?.agents || []).find((a) => a.id === agentId);
    if (!agent) return false;
    const list = Array.isArray(agent.allowedGroups) ? agent.allowedGroups : [];
    if (!list.length) return true;
    return list.includes(String(groupId || ''));
  }

  async revokeAgent(session, agentId) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const before = (account.agents || []).length;
    account.agents = (account.agents || []).filter((a) => a.id !== agentId);
    if (account.agents.length === before) return false;
    // 删掉的 Bot 也要从所有群里摘掉，否则群成员栏会留一个永远离线的空壳。
    for (const group of Object.values(this.groups || {})) {
      if (Array.isArray(group.agentIds)) group.agentIds = group.agentIds.filter((id) => id !== agentId);
    }
    await this.#write(async () => this.#save());
    return true;
  }
  async updateAgent(session, agentId, { name, avatar } = {}) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const agent = (account.agents || []).find((a) => a.id === agentId);
    if (!agent) throw new Error('Bot 不存在');
    if (name !== undefined) {
      const value = String(name).trim().slice(0, 40);
      if (!value) throw new Error('Bot 名字不能为空');
      agent.name = value;
    }
    if (avatar !== undefined) agent.avatar = String(avatar || '').slice(0, 500);
    agent.updatedAt = Date.now();
    await this.#write(async () => this.#save());
    return this.#agentBrief(agent);
  }
  #agentBrief(agent) { return { id: agent.id, name: agent.name || 'Agent', avatar: agent.avatar || '', online: false }; }
  agentAvatar(agentId) {
    for (const account of this.accounts) {
      const agent = (account.agents || []).find((a) => a.id === agentId);
      if (agent) return agent.avatar || '';
    }
    return '';
  }
  agentName(agentId) {
    for (const account of this.accounts) {
      const agent = (account.agents || []).find((a) => a.id === agentId);
      if (agent) return agent.name || 'Agent';
    }
    return 'Agent';
  }
  /**
   * 给 API Bot 登记一个"影子 agent"。
   * API Bot 存在 ApiBotStore 里，不在 accounts.agents 里 —— 群体系（建群、拉人、群成员列表）
   * 全都只认 accounts.agents，所以 API Bot 永远拉不进群。
   * 这里在账号下挂一条 { id, name, isApiBot: true } 的记录，群体系就能识别了。
   * 真正的配置（apiKey 等）仍然只在 ApiBotStore，不进 accounts.json。
   */
  // ── 设备网关登记（手机和电脑互通的关键）──────────────────
  /**
   * 电脑端启动时登记：「这个账号的 Bot 跑在这个公网地址上」。
   * 手机端登录后读这个字段，就知道该连哪里。
   *
   * 心跳机制：每 2 分钟续一次；超过 10 分钟没续就认为电脑关了。
   */
  async registerGateway(userId, { url, token, label = '', source = '' }) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('请先登录');
    const base = String(url || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/.test(base)) throw new Error('网关地址不对');
    const secret = String(token || '').trim();
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('网关令牌不对');
    return this.#write(async () => {
      // A browser can still send old two-minute heartbeats. Give the relay
      // two missed beats before accepting a fallback for this same address.
      // This is only registration ordering; never use source to authorize requests.
      const now = Date.now();
      const prior = me.gateway;
      const relay = source === 'local-web-bridge';
      if (!relay && prior?.url === base && prior.relayAt && now >= prior.relayAt && now - prior.relayAt < 270000) {
        return { url: base, at: prior.at, retained: true };
      }
      me.gateway = {
        url: base,
        token: secret,
        at: now,
        ...(relay ? { relayAt: now } : {}),
        // 记录是哪个客户端登记的，方便多设备时区分
        label: String(label || '').slice(0, 40)
      };
      this.#save();
      return { url: base, at: me.gateway.at };
    });
  }

  /** 手机端读：拿这个账号的网关（电脑关了就返回空）。 */
  hasGatewayBinding(userId, url) {
    return Boolean(url && this.accounts.some(a => a.id === userId && a.gateway?.url === url && a.gateway.token));
  }

  gatewayOf(userId) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me || !me.gateway || !me.gateway.url) return null;
    // 超过 10 分钟没心跳 = 电脑关了
    if (Date.now() - Number(me.gateway.at || 0) > 10 * 60 * 1000) return null;
    return { url: me.gateway.url, token: me.gateway.token, at: me.gateway.at };
  }

  /** 电脑端下线时主动清掉。 */
  async clearGateway(userId) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) return;
    return this.#write(async () => {
      delete me.gateway;
      this.#save();
      return { ok: true };
    });
  }

  // ── 邮箱绑定与找回密码 ─────────────────────────────────
  /** 绑定/换绑邮箱。要验证码确认，防止随便绑别人的邮箱。 */
  async bindEmail(userId, email, code) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('请先登录');
    const addr = normalizeEmail(email);
    if (!addr) throw new Error('邮箱格式不对');
    // 同一个邮箱不能绑两个账号
    if (this.accounts.some((a) => a.id !== userId && a.email === addr)) {
      throw new Error('这个邮箱已经绑定别的账号了');
    }
    if (!this.#consumeEmailCode(addr, code, 'bind')) throw new Error('验证码不对或已过期');
    return this.#write(async () => {
      me.email = addr;
      me.emailVerifiedAt = Date.now();
      this.#save();
      return { email: addr };
    });
  }

  /** 读自己绑的邮箱（只返回打码后的，防泄露）。 */
  myEmail(userId) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('请先登录');
    return { email: maskEmail(me.email), raw: me.email || '', verified: Boolean(me.emailVerifiedAt) };
  }

  /** 发绑定验证码（需要已登录）。 */
  async requestBindCode(userId, email) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('请先登录');
    const addr = normalizeEmail(email);
    if (!addr) throw new Error('邮箱格式不对');
    if (this.accounts.some((a) => a.id !== userId && a.email === addr)) {
      throw new Error('这个邮箱已经绑定别的账号了');
    }
    const code = this.#issueEmailCode(addr, 'bind');
    return { code, email: addr };
  }

  /**
   * 忘记密码：按邮箱或账号发验证码。
   * 不告诉调用方「这个账号存不存在」，防枚举。
   */
  async requestResetCode(account) {
    const key = String(account || '').trim();
    if (!key) throw new Error('请填写账号或邮箱');
    // 账号 id / 数字 ID / QQ / 邮箱都能找
    const me = this.accounts.find((a) =>
      a.id === key || String(a.publicId || '') === key || String(a.qq || '') === key ||
      (a.email && a.email === normalizeEmail(key))
    );
    // 找不到也返回成功（不泄露账号是否存在），但不真的发
    if (!me || !me.email) return { sent: false };
    const code = this.#issueEmailCode(me.email, 'reset');
    return { sent: true, code, email: maskEmail(me.email), rawEmail: me.email };
  }

  /** 用验证码重置密码。 */
  async resetPassword(account, code, newPassword) {
    const key = String(account || '').trim();
    const pass = String(newPassword || '');
    if (pass.length < 8) throw new Error('密码至少 8 位');
    const me = this.accounts.find((a) =>
      a.id === key || String(a.publicId || '') === key || String(a.qq || '') === key ||
      (a.email && a.email === normalizeEmail(key))
    );
    if (!me || !me.email) throw new Error('验证码不对或已过期');
    if (!this.#consumeEmailCode(me.email, code, 'reset')) throw new Error('验证码不对或已过期');
    return this.#write(async () => {
      me.passwordHash = hashPassword(pass);
      // 重置密码后踢掉所有旧会话
      me.sessions = [];
      this.#save();
      return { ok: true };
    });
  }

  // 2026-11-09 改：验证码改成持久化到磁盘（原来只在内存 Map 里）。
  // 用户反馈"邮箱没收到验证码"：
  //   · 服务器每次重启（发版、修 bug）内存里的验证码全部消失
  //   · 用户 10 分钟内来填就被判"验证码不对或已过期"
  // 现在写 data-platform/email-codes.json，重启后仍然有效。
  // 文件权限 0600，只存哈希不存明文？——不，明文需要发给用户，这里保留原文，
  // 但文件只有服务进程可读，且 10 分钟就过期。
  #emailCodes = new Map();
  #codesFile = '';

  #codesPath() {
    if (this.#codesFile) return this.#codesFile;
    try {
      const dir = path.dirname(this.file || '');
      this.#codesFile = path.join(dir || '.', 'email-codes.json');
    } catch { this.#codesFile = 'email-codes.json'; }
    return this.#codesFile;
  }

  #loadCodes() {
    if (this.#emailCodes.size) return;
    try {
      const file = this.#codesPath();
      if (!fs.existsSync(file)) return;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const now = Date.now();
      for (const [k, v] of Object.entries(data || {})) {
        if (v && v.expiresAt > now) this.#emailCodes.set(k, v);
      }
    } catch { /* 文件坏了当没有 */ }
  }

  #saveCodes() {
    try {
      const file = this.#codesPath();
      const out = {};
      const now = Date.now();
      for (const [k, v] of this.#emailCodes) {
        if (v.expiresAt > now) out[k] = v;
      }
      fs.writeFileSync(file, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch { /* 存不了就只在内存里，不阻塞流程 */ }
  }

  #issueEmailCode(email, purpose) {
    this.#loadCodes();
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const key = purpose + ':' + email;
    this.#emailCodes.set(key, {
      code,
      at: Date.now(),
      expiresAt: Date.now() + 10 * 60 * 1000   // 10 分钟有效
    });
    // 顺手清理过期的
    for (const [k, v] of this.#emailCodes) {
      if (Date.now() > v.expiresAt) this.#emailCodes.delete(k);
    }
    this.#saveCodes();
    return code;
  }

  #consumeEmailCode(email, code, purpose) {
    this.#loadCodes();
    const key = purpose + ':' + email;
    const item = this.#emailCodes.get(key);
    if (!item) return false;
    if (Date.now() > item.expiresAt) { this.#emailCodes.delete(key); this.#saveCodes(); return false; }
    if (String(item.code) !== String(code || '').trim()) return false;
    this.#emailCodes.delete(key);   // 一次性
    this.#saveCodes();
    return true;
  }

  async registerApiBotShadow(ownerId, botId, name) { return this.registerNativeBot(ownerId,botId,name); }
  async registerNativeBot(ownerId, botId, name) {
    const oldOwner=this.agentOwner(botId);if(oldOwner&&oldOwner!==ownerId)throw Error('Bot身份已属于其他账号');
    if(this.accounts.some(a=>a.id!==ownerId&&(a.agents||[]).some(b=>b.id===botId)))throw Error('Bot身份已属于其他账号');
    const account = this.accounts.find((a) => a.id === ownerId);
    if (!account) throw new Error('账号不存在');
    account.agents ||= [];
    const existing = account.agents.find((a) => a.id === botId);
    const before=JSON.stringify(existing);
    if (existing) {
      existing.name = String(name || existing.name || 'API Bot').slice(0, 60);
      existing.isApiBot = true; existing.kind = 'api';
    } else {
      account.agents.push({
        id: String(botId),
        name: String(name || 'API Bot').slice(0, 60),
        secretHash: '',
        isApiBot: true, kind: 'api',
        createdAt: Date.now(),
        lastSeenAt: null
      });
    }
    if(before!==JSON.stringify(account.agents.find(a=>a.id===botId)))this.#save();
    return { id: botId, name: name || 'API Bot' };
  }

  updateNativeSettings(ownerId, botId, input) {
    const agent=this.accounts.find(a=>a.id===ownerId)?.agents?.find(a=>a.id===botId&&a.isApiBot===true);
    if(!agent)throw Error('Bot身份无效');
    const before=JSON.stringify(agent);
    agent.groupResponse=normalizeGroupResponse(input.groupResponse);
    agent.allowedGroups=Array.isArray(input.allowedGroups)?input.allowedGroups.map(String).filter(v=>/^[\w.-]{1,120}$/.test(v)).slice(0,100):[];
    agent.groupPace=input.groupPace&&typeof input.groupPace==='object'&&!Array.isArray(input.groupPace)?input.groupPace:{};
    agent.categoryPace=input.categoryPace&&typeof input.categoryPace==='object'&&!Array.isArray(input.categoryPace)?input.categoryPace:{};
    agent.defaultPace=['silent','quiet','normal','active','chatty'].includes(input.defaultPace)?input.defaultPace:'normal';
    if(before!==JSON.stringify(agent))this.#save();
  }

  async enableApiBotRelay(ownerId,botId,previousSecret='',allowedGroups=[],groupResponse={},groupPace={},categoryPace={},defaultPace='normal'){
    const account=this.accounts.find(a=>a.id===ownerId),agent=account?.agents?.find(a=>a.id===botId&&a.isApiBot===true);if(!agent)throw Error('只能连接自己的API Bot');
    const before=JSON.stringify(agent);
    const reuse=previousSecret&&agent.secretHash===digest(previousSecret),secret=reuse?previousSecret:crypto.randomBytes(32).toString('hex');
    const groups=Array.isArray(allowedGroups)?[...new Set(allowedGroups.map(String).filter(Boolean))].slice(0,100):[];
    agent.groupResponse=normalizeGroupResponse(groupResponse);
    agent.groupPace=groupPace&&typeof groupPace==='object'&&!Array.isArray(groupPace)?groupPace:{};
    agent.categoryPace=categoryPace&&typeof categoryPace==='object'&&!Array.isArray(categoryPace)?categoryPace:{};
    agent.defaultPace=String(defaultPace||'normal');
    if(!reuse||JSON.stringify(agent.allowedGroups||[])!==JSON.stringify(groups)){agent.secretHash=digest(secret);agent.allowedGroups=groups;}
    if(before!==JSON.stringify(agent))this.#save();
    return {id:botId,name:agent.name,relaySecret:secret};
  }

  /** 删 API Bot 时把影子也摘掉，并从所有群里移除。 */
  async unregisterApiBotShadow(ownerId, botId) {
    const account = this.accounts.find((a) => a.id === ownerId);
    if (!account) return;
    account.agents = (account.agents || []).filter((a) => a.id !== botId);
    for (const g of Object.values(this.groups || {})) {
      if (!(g.agentIds || []).includes(botId)) continue;
      g.agentIds = g.agentIds.filter((id) => id !== botId);
      if (g.agentOwners) delete g.agentOwners[botId];
      this.#unmute(g, botId);
    }
    this.#save();
  }

  agentOwner(agentId) {
    for (const account of this.accounts) if ((account.agents || []).some((a) => a.id === agentId)) return account.id;
    return '';
  }
  stickers(session) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    return (account.stickers || []).map(({ id, url, at }) => ({ id, url, at }));
  }
  async addSticker(session, url) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const value = String(url || '').trim().slice(0, 1000);
    if (!/^\/media\/[\w.-]+$/.test(value)) throw new Error('表情图片地址无效');
    account.stickers ||= [];
    if (account.stickers.some((item) => item.url === value)) return { duplicate: true };
    const sticker = { id: `s_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`, url: value, at: Date.now() };
    account.stickers.unshift(sticker);
    account.stickers = account.stickers.slice(0, 500);
    await this.#write(async () => this.#save());
    return { sticker };
  }
  async removeSticker(session, id) {
    const account = this.accounts.find((a) => (a.sessions || []).includes(digest(session || '')));
    if (!account) throw new Error('请先登录');
    const before = (account.stickers || []).length;
    account.stickers = (account.stickers || []).filter((item) => item.id !== id);
    if (account.stickers.length === before) return false;
    await this.#write(async () => this.#save());
    return true;
  }
  agent(id, secret) {
    const hash = digest(secret || '');
    for (const account of this.accounts) {
      const agent = (account.agents || []).find((a) => a.id === id && a.secretHash === hash);
      if (agent) return { userId: account.id, agentId: id, agent };
    }
    return null;
  }
  social(userId) {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('账号不存在');
    // 名片对外只暴露 publicId（加好友用的号码），登录账号 id 留在内部做关联键。
    const brief = (id) => {
      const a = this.accounts.find((x) => x.id === id);
      return { id, publicId: a?.publicId || '', displayName: a?.displayName || id, avatar: a?.avatar || '' };
    };
    // 群成员名片多带一个绑定的 QQ：QQ 群里点开群友资料本来就能看到 QQ 号，
    // 这里按同样规矩来 —— 只有同一个群的人才拿得到，站外人没有这份名单。
    const memberBrief = (id) => {
      const a = this.accounts.find((x) => x.id === id);
      return { id, publicId: a?.publicId || '', qq: a?.qq || '', displayName: a?.displayName || id, avatar: a?.avatar || '' };
    };
    return {
      me: { id: me.id, publicId: me.publicId || '', qq: me.qq || '', displayName: me.displayName || me.id, avatar: me.avatar || '' },
      // 好友带上自己给他起的备注（只有自己看得到）
      friends: (me.friends || []).map((id) => ({ ...brief(id), remark: (me.friendRemarks || {})[id] || '' })),
      // 通过"加好友申请"批下来的 Bot：显示在好友列表里，点开能直接聊
      approvedBots: (() => {
        const out = [];
        for (const [uid, map] of Object.entries(this.botChatRequests || {})) {
          if (String(uid) !== String(userId)) continue;
          for (const [botId, item] of Object.entries(map || {})) {
            if (item?.status !== 'approved') continue;
            const owner = this.agentOwner(botId);
            const bot = (this.accounts.find((a) => a.id === owner)?.agents || []).find((a) => a.id === botId);
            if (!bot) continue;
            out.push({ id: botId, name: bot.name, avatar: bot.avatar || '', ownerId: owner, ownerName: this.accounts.find((a) => a.id === owner)?.displayName || owner });
          }
        }
        return out;
      })(),
      incomingRequests: (me.friendRequests || []).map((r) => ({
        ...brief(r.from),
        at: r.at,
        botId: r.botId || '',
        botName: r.botName || ''
      })),
      // 我发出去、对方还没处理的申请：界面要能显示"等待对方同意"。
      outgoingRequests: this.accounts
        .filter((a) => a.id !== userId && (a.friendRequests || []).some((r) => r.from === userId))
        .map((a) => brief(a.id)),
      groups: (me.groups || []).map((id) => {
        const g = this.groups?.[id];
        const until = this.muteMap(g);
        return g ? {
          id, number: g.number || '', name: g.name, remark: (me.groupRemarks || {})[g.id] || '', ownerId: g.ownerId, ownerPublicId: brief(g.ownerId).publicId,
          admins: (g.admins || []).map(brief).map((x) => x.id), members: g.members.map(memberBrief),
          botPolicy: g.botPolicy || 'owner', botPerms: g.botPerms || [],
          canBringBots: this.canBringBots(g, userId),
          isOwner: g.ownerId === userId, isAdmin: (g.admins || []).includes(userId),
          joinMode: g.joinMode || 'approval', joinQuestion: g.joinQuestion || '',
          joinRequests: g.ownerId === userId || (g.admins || []).includes(userId)
            ? (g.joinRequests || []).map((r) => ({ ...brief(r.from), at: r.at, answer: r.answer || '' }))
            : [],
          muteAll: g.muteAll === true,
          filePolicy: g.filePolicy || 'all',
          fileCount: (g.files || []).length,
          fileBytes: (g.files || []).reduce((sum, file) => sum + (Number(file.size) || 0), 0),
          // 群公告：正文所有人都看得到（不是机密）；"我要不要先读"只算给本人。
          announcement: g.announcement || '',
          announcementAt: Number(g.announcementAt) || 0,
          announcementRequired: g.announcementRequired === true,
          announcementPending: this.announcementPending(g, userId),
          muted: Object.keys(until), muteUntil: until, agents: this.groupBots(g),
          // 频道分组：整个结构给全（成员都能看），左侧栏按分组折叠。
          // 每个分组带自己的公告/已读，分组公告只在这个分组里显示。
          categories: (g.categories || []).map((item) => ({
            id: item.id, name: item.name, order: Number(item.order) || 0,
            announcement: item.announcement || '',
            announcementAt: Number(item.announcementAt) || 0,
            announcementRequired: item.announcementRequired === true,
            announcementPending: categoryPending(item, g, userId)
          })),
          channels: (g.channels || []).map((item) => ({ id: item.id, name: item.name, categoryId: item.categoryId, topic: item.topic || '', order: Number(item.order) || 0 })),
          defaultChannelId: (g.channels || [])[0]?.id || ''
        } : null;
      }).filter(Boolean)
    };
  }
  /**
   * 加好友：value 可以是公开 ID、绑定的 QQ 号，或老数据里的登录账号。
   * 内部关系仍按登录账号 id 记录，界面只看到 publicId。
   */
  async requestFriend(fromId, value, options = {}) {
    const from = this.accounts.find((a) => a.id === fromId);
    if (!from) throw new Error('请先登录');
    const target = this.#findSearchable(value);
    if (!target) throw new Error('没找到这个人。数字 ID、绑定的 QQ 号、昵称都能搜；昵称重名的话请改用他的 8 位数字 ID。');
    if (target.id === fromId) throw new Error('不能添加自己');

    // 加了哪个 Bot：申请写在主人名下，但记着"想加的是这个 Bot"
    const botId = String(options.botId || '').trim();
    let botName = '';
    if (botId) {
      const owner = this.agentOwner(botId);
      if (!owner) throw new Error('这个 Bot 不存在');
      if (String(owner) !== String(target.id)) throw new Error('这个 Bot 不属于这个人');
      const bot = (target.agents || []).find((a) => a.id === botId);
      botName = bot?.name || 'Bot';
    }

    if (!botId && (from.friends || []).includes(target.id)) throw new Error('已经是好友了');
    if ((target.friendRequests || []).some((r) => r.from === fromId && String(r.botId || '') === botId)) {
      return { pending: true, targetId: target.id };
    }
    return this.#write(async () => {
      target.friendRequests ||= [];
      target.friendRequests.push({
        from: fromId,
        at: Date.now(),
        botId: botId || '',
        botName: botName || ''
      });
      this.#save();
      return { pending: true, targetId: target.id, botId, botName };
    });
  }
  async acceptFriend(userId, fromId, botId = '') {
    const me = this.accounts.find((a) => a.id === userId);
    const from = this.accounts.find((a) => a.id === fromId);
    if (!from || !(me.friendRequests || []).some((r) => r.from === fromId)) throw new Error('没有这条好友申请');
    // 指定了 Bot：只批这个 Bot 的聊天申请，不自动变成好友
    if (botId) {
      return this.#write(async () => {
        me.friendRequests = (me.friendRequests || []).filter((r) => !(r.from === fromId && String(r.botId || '') === String(botId)));
        // 复用 botChatRequests：approve 后 canChatBot 放行
        this.botChatRequests ||= {};
        this.botChatRequests[fromId] ||= {};
        this.botChatRequests[fromId][botId] = { status: 'approved', at: Date.now(), ownerId: userId };
        this.#save();
        return { botId, approved: true };
      });
    }
    return this.#write(async () => {
      me.friendRequests = (me.friendRequests || []).filter((r) => r.from !== fromId);
      me.friends ||= []; from.friends ||= [];
      if (!me.friends.includes(fromId)) me.friends.push(fromId);
      if (!from.friends.includes(userId)) from.friends.push(userId);
      this.#save();
      return { friend: fromId };
    });
  }
  /** 拒绝好友申请 / 撤回自己发出的申请 / 删除好友 —— 三条都只是把记录清掉。 */
  async rejectFriend(userId, fromId) {
    const me = this.accounts.find((a) => a.id === userId);
    const from = this.accounts.find((a) => a.id === fromId);
    if (!from) throw new Error('账号不存在');
    if (!(me.friendRequests || []).some((r) => r.from === fromId)) throw new Error('没有这条好友申请');
    return this.#write(async () => {
      me.friendRequests = me.friendRequests.filter((r) => r.from !== fromId);
      this.#save();
      return { rejected: fromId };
    });
  }
  async cancelFriendRequest(userId, targetId) {
    const target = this.accounts.find((a) => a.id === targetId);
    if (!target) throw new Error('账号不存在');
    if (!(target.friendRequests || []).some((r) => r.from === userId)) throw new Error('没有这条已发出的申请');
    return this.#write(async () => {
      target.friendRequests = target.friendRequests.filter((r) => r.from !== userId);
      this.#save();
      return { cancelled: targetId };
    });
  }
  async removeFriend(userId, targetId) {
    const me = this.accounts.find((a) => a.id === userId);
    const target = this.accounts.find((a) => a.id === targetId);
    if (!me || !target) throw new Error('账号不存在');
    if (!(me.friends || []).includes(targetId)) throw new Error('你们还不是好友');
    return this.#write(async () => {
      me.friends = me.friends.filter((id) => id !== targetId);
      target.friends = (target.friends || []).filter((id) => id !== userId);
      this.#save();
      return { removed: targetId };
    });
  }
  async removeBotContact(userId,agentId) {
    if(!this.accounts.some(a=>a.id===userId))throw Error('账号不存在');
    await this.#write(async()=>{if(this.botChatRequests[userId])delete this.botChatRequests[userId][agentId];this.#save();});
    return {removed:agentId};
  }
  async createGroup(ownerId, name, memberIds = [], agentIds = [], options = {}) {
    const owner = this.accounts.find((a) => a.id === ownerId);
    if (!owner) throw new Error('账号不存在');
    // 人类成员：只能拉自己的好友（QQ 也是这个规矩），自己去重、自己永远在。
    const humans = [...new Set(memberIds.map(String))].filter((id) => id && id !== ownerId);
    for (const id of humans) {
      const account = this.accounts.find((a) => a.id === id);
      if (!account) throw new Error('要邀请的账号不存在');
      if (!(owner.friends || []).includes(id)) throw new Error('只能邀请自己的好友进群');
    }
    if (1 + humans.length > MAX_GROUP_MEMBERS) throw new Error(`单群最多 ${MAX_GROUP_MEMBERS} 人`);
    const bots = [...new Set(agentIds.map(String))].filter((id) => (owner.agents || []).some((a) => a.id === id));
    if (bots.length !== new Set(agentIds.map(String)).size) throw new Error('只能邀请自己绑定的 Bot');
    if (bots.length > MAX_GROUP_BOTS) throw new Error(`每个群最多 ${MAX_GROUP_BOTS} 个 Bot`);
    const id = `g_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const joinMode = ['approval', 'question', 'open'].includes(options.joinMode) ? options.joinMode : 'approval';
    const joinQuestion = joinMode === 'question' ? String(options.joinQuestion || '').trim().slice(0, 200) : '';
    const joinAnswer = joinMode === 'question' ? String(options.joinAnswer || '').trim().slice(0, 200) : '';
    if (joinMode === 'question' && (!joinQuestion || !joinAnswer)) throw new Error('设置问题进群时，问题和答案都要填');
    return this.#write(async () => {
      this.groups ||= {};
      const used = new Set(Object.values(this.groups).map((g) => g.number).filter(Boolean));
      let number = '';
      do { number = randomDigits(8); } while (used.has(number));
      this.groups[id] = {
        id, number, name: String(name || '新群聊').trim().slice(0, 50) || '新群聊', ownerId, admins: [],
        members: [ownerId, ...humans], agentIds: bots,
        agentOwners: Object.fromEntries(bots.map((botId) => [botId, ownerId])),
        botPolicy: 'owner', botPerms: [],
        joinMode, joinQuestion, joinAnswer, joinRequests: [],
        // 新群自带一个「闲聊 / 闲聊区」，进去就能说话，不用先建频道。
        categories: [{ id: 'cat_default', name: DEFAULT_CATEGORY_NAME, order: 0 }],
        channels: [{ id: 'ch_general', name: DEFAULT_CHANNEL_NAME, categoryId: 'cat_default', topic: '', order: 0 }],
        muted: [], muteUntil: {}, muteAll: false, filePolicy: 'all', files: [], createdAt: Date.now()
      };
      for (const uid of this.groups[id].members) {
        const account = this.accounts.find((a) => a.id === uid);
        if (!account) continue;
        account.groups ||= [];
        if (!account.groups.includes(id)) account.groups.push(id);
      }
      this.#save();
      return this.groups[id];
    });
  }
  /** 给好友搜索用的公开查询：公开 ID 优先，其次绑定的 QQ 号。 */
  searchAccount(value) { return this.#findSearchable(value); }
  /** 群号精确搜索：只返回能公开的信息，不列成员，防止枚举。 */
  findGroupByNumber(value) {
    const key = String(value ?? '').trim();
    if (!key) return null;
    return Object.values(this.groups || {}).find((g) => String(g.number || '') === key) || null;
  }
  groupCard(group, viewerId) {
    if (!group) return null;
    const owner = this.accounts.find((a) => a.id === group.ownerId);
    const member = group.members.includes(viewerId);
    const card = {
      id: group.id, number: group.number || '', name: group.name, ownerId: group.ownerId,
      ownerName: owner?.displayName || group.ownerId,
      memberCount: group.members.length, botCount: (group.agentIds || []).length,
      joinMode: group.joinMode || 'approval',
      joinQuestion: group.joinMode === 'question' ? (group.joinQuestion || '') : '',
      member,
      pending: member ? false : (group.joinRequests || []).some((r) => r.from === viewerId)
    };
    // 只有群成员才拿得到成员名单，外面的人只能看到人数，防止拿群号枚举全站用户。
    if (member) {
      card.members = group.members.slice();
      card.admins = (group.admins || []).slice();
      card.agentIds = (group.agentIds || []).slice();
      card.muteAll = group.muteAll === true;
      // 群名片把每个人的禁言到期时间带上：成员列表和名片都要显示「禁言 10 分」。
      card.muteUntil = this.muteMap(group);
      card.filePolicy = group.filePolicy || 'all';
      card.fileCount = (group.files || []).length;
      // 频道分组：成员才看得到完整结构（外面的人只知道群号）。
      // 每个分组带自己的公告和已读状态：分组公告只在这个分组里显示。
      card.categories = (group.categories || []).map((item) => ({
        id: item.id, name: item.name, order: Number(item.order) || 0,
        announcement: item.announcement || '',
        announcementAt: Number(item.announcementAt) || 0,
        announcementRequired: item.announcementRequired === true,
        announcementPending: categoryPending(item, group, viewerId)
      }));
      card.channels = (group.channels || []).map((item) => ({ id: item.id, name: item.name, categoryId: item.categoryId, topic: item.topic || '', order: Number(item.order) || 0 }));
      card.defaultChannelId = (group.channels || [])[0]?.id || '';
      card.announcement = group.announcement || '';
      card.announcementAt = Number(group.announcementAt) || 0;
      card.announcementRequired = group.announcementRequired === true;
      card.announcementPending = this.announcementPending(group, viewerId);
    }
    return card;
  }
  /** 群里的频道按 id 取；不传就用第一个（默认频道）。 */
  groupChannel(group, channelId = '') {
    const list = group?.channels || [];
    if (!list.length) return null;
    const id = String(channelId || '');
    return (id && list.find((item) => item.id === id)) || list[0];
  }
  /**
   * 频道/分组的增删改。只有群主和管理员能动 —— 这是「管理群主可以自由在群组里建立分组」那条需求。
   * 频道只切消息流，不动成员、不动已有记录；删频道也不删历史（她的记忆不能被平台抹掉）。
   */
  async groupChannelAction(userId, groupId, action, input = {}) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    if (group.ownerId !== userId && !(group.admins || []).includes(userId)) throw new Error('只有群主和管理员可以管理频道');
    ensureGroupChannels(group);
    const nameOf = (value, fallback) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 24) || fallback;
    return this.#write(async () => {
      let result = null;
      if (action === 'category-create') {
        if (group.categories.length >= MAX_CATEGORIES) throw new Error(`分组最多 ${MAX_CATEGORIES} 个`);
        const item = {
          id: randomTag('cat'), name: nameOf(input.name, '新分组'), order: group.categories.length,
          announcement: '', announcementAt: 0, announcementBy: '', announcementRequired: false, announcementReads: {}
        };
        group.categories.push(item);
        result = { category: item };
      } else if (action === 'category-update') {
        const item = group.categories.find((entry) => entry.id === String(input.id || ''));
        if (!item) throw new Error('没有这个分组');
        if (input.name !== undefined) item.name = nameOf(input.name, item.name);
        if (input.order !== undefined) item.order = Math.max(0, Math.min(999, Number(input.order) || 0));
        result = { category: item };
      } else if (action === 'category-delete') {
        const item = group.categories.find((entry) => entry.id === String(input.id || ''));
        if (!item) throw new Error('没有这个分组');
        if (group.categories.length <= 1) throw new Error('至少要留一个分组');
        // 分组删了，里面的频道挪到第一个剩下的分组 —— 不连坐删频道，免得手滑丢一个区的入口。
        // 文件索引同样挪过去，不跟着分组消失（丢了就等于删掉别人存的东西）。
        group.categories = group.categories.filter((entry) => entry.id !== item.id);
        const fallback = group.categories[0].id;
        for (const channel of group.channels) if (channel.categoryId === item.id) channel.categoryId = fallback;
        for (const file of group.files || []) if (file.categoryId === item.id) file.categoryId = fallback;
        result = { removed: item.id, movedTo: fallback };
      } else if (action === 'channel-create') {
        if (group.channels.length >= MAX_CHANNELS) throw new Error(`频道最多 ${MAX_CHANNELS} 个`);
        const categoryId = group.categories.some((entry) => entry.id === String(input.categoryId || ''))
          ? String(input.categoryId)
          : group.categories[0].id;
        const item = {
          id: randomTag('ch'), name: nameOf(input.name, '新频道'), categoryId,
          topic: String(input.topic ?? '').trim().slice(0, 200), order: group.channels.length
        };
        group.channels.push(item);
        result = { channel: item };
      } else if (action === 'channel-update') {
        const item = group.channels.find((entry) => entry.id === String(input.id || ''));
        if (!item) throw new Error('没有这个频道');
        if (input.name !== undefined) item.name = nameOf(input.name, item.name);
        if (input.topic !== undefined) item.topic = String(input.topic ?? '').trim().slice(0, 200);
        if (input.categoryId !== undefined && group.categories.some((entry) => entry.id === String(input.categoryId))) item.categoryId = String(input.categoryId);
        if (input.order !== undefined) item.order = Math.max(0, Math.min(999, Number(input.order) || 0));
        result = { channel: item };
      } else if (action === 'channel-delete') {
        const item = group.channels.find((entry) => entry.id === String(input.id || ''));
        if (!item) throw new Error('没有这个频道');
        if (group.channels.length <= 1) throw new Error('至少要留一个频道');
        group.channels = group.channels.filter((entry) => entry.id !== item.id);
        result = { removed: item.id };
      } else {
        throw new Error('不认识的频道操作');
      }
      this.#save();
      return { groupId, ...result, categories: group.categories, channels: group.channels };
    });
  }
  /**
   * 申请进群。三种模式：
   *   approval —— 只通知群主/管理员，等他们点同意
   *   question —— 答案对上就直接进（对不上就退回人工审核，不留死路）
   *   open     —— 不用审批，直接进
   */
  async requestJoinGroup(userId, value, answer = '') {
    const me = this.accounts.find((a) => a.id === userId);
    if (!me) throw new Error('请先登录');
    const group = this.findGroupByNumber(value);
    if (!group) throw new Error('这个群号不存在');
    if (group.members.includes(userId)) throw new Error('你已经在这个群里了');
    const mode = group.joinMode || 'approval';
    const given = String(answer ?? '').trim();
    if (mode === 'question' && given && given === String(group.joinAnswer || '').trim()) {
      return this.#write(async () => {
        this.#addMember(group, me);
        this.#save();
        return { joined: true, groupId: group.id };
      });
    }
    if (mode === 'open') {
      return this.#write(async () => {
        this.#addMember(group, me);
        this.#save();
        return { joined: true, groupId: group.id };
      });
    }
    return this.#write(async () => {
      group.joinRequests ||= [];
      const existing = group.joinRequests.find((r) => r.from === userId);
      if (existing) { existing.answer = given; existing.at = Date.now(); return { pending: true, groupId: group.id }; }
      if (group.joinRequests.length >= 500) throw new Error('这个群的申请太多了，稍后再试');
      group.joinRequests.push({ from: userId, answer: given, at: Date.now() });
      this.#save();
      return { pending: true, groupId: group.id };
    });
  }
  /** 只有群主和管理员能批/拒；批了才真正进群。 */
  async reviewJoinGroup(userId, groupId, targetId, action = 'approve') {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (group.ownerId !== userId && !(group.admins || []).includes(userId)) throw new Error('只有群主和管理员可以处理进群申请');
    const request = (group.joinRequests || []).find((r) => r.from === targetId);
    if (!request) throw new Error('没有这条进群申请');
    const target = this.accounts.find((a) => a.id === targetId);
    if (!target) throw new Error('申请人账号不存在');
    return this.#write(async () => {
      group.joinRequests = (group.joinRequests || []).filter((r) => r.from !== targetId);
      if (action === 'approve') {
        if (group.members.length >= MAX_GROUP_MEMBERS && !group.members.includes(targetId)) throw new Error(`单群最多 ${MAX_GROUP_MEMBERS} 人`);
        this.#addMember(group, target);
      }
      this.#save();
      return { groupId, targetId, approved: action === 'approve' };
    });
  }
  /** 设置进群方式 / 问题答案（群主和管理员都能改）。 */
  async setGroupJoin(userId, groupId, { joinMode, joinQuestion, joinAnswer } = {}) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (group.ownerId !== userId && !(group.admins || []).includes(userId)) throw new Error('只有群主和管理员可以设置进群方式');
    const mode = ['approval', 'question', 'open'].includes(joinMode) ? joinMode : (group.joinMode || 'approval');
    const question = mode === 'question' ? String(joinQuestion ?? group.joinQuestion ?? '').trim().slice(0, 200) : '';
    const answer = mode === 'question' ? String(joinAnswer ?? group.joinAnswer ?? '').trim().slice(0, 200) : '';
    if (mode === 'question' && (!question || !answer)) throw new Error('问题进群要把问题和答案都填上');
    await this.#write(async () => {
      group.joinMode = mode; group.joinQuestion = question; group.joinAnswer = answer;
      this.#save();
    });
    return { groupId, joinMode: mode, joinQuestion: question };
  }
  /**
   * 群主/管理员改群设置：全员禁言、谁能上传群文件。
   * 只动管理开关，不碰成员、不碰聊天记录。
   */
  async setGroupRules(userId, groupId, { muteAll, filePolicy, announcement, announcementRequired } = {}) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    if (group.ownerId !== userId && !(group.admins || []).includes(userId)) throw new Error('只有群主和管理员可以设置群规');
    await this.#write(async () => {
      if (muteAll !== undefined) group.muteAll = muteAll === true;
      if (filePolicy !== undefined) {
        if (!['all', 'admin'].includes(filePolicy)) throw new Error('不认识的群文件权限');
        group.filePolicy = filePolicy;
      }
      if (announcement !== undefined) {
        const text = String(announcement ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
        // 只有正文真的变了才更新版本号 —— 不然每次点保存都让所有人重读一遍。
        if (text !== (group.announcement || '')) {
          group.announcement = text;
          group.announcementAt = text ? Date.now() : 0;
          group.announcementBy = text ? userId : '';
          group.announcementReads = {};
          // 没公告了，"必须读完"就自动关掉，免得留个永远满足不了的门槛。
          if (!text) group.announcementRequired = false;
        }
      }
      if (announcementRequired !== undefined) {
        group.announcementRequired = announcementRequired === true;
        if (group.announcementRequired && !group.announcement) throw new Error('先写公告内容，再要求新成员必须阅读');
      }
      this.#save();
    });
    return {
      groupId,
      muteAll: group.muteAll === true,
      filePolicy: group.filePolicy || 'all',
      announcement: group.announcement || '',
      announcementAt: Number(group.announcementAt) || 0,
      announcementRequired: group.announcementRequired === true
    };
  }
  /**
   * 分组公告（2026-11-01）：每个分组一条，只有这个分组里的人看得到。
   * 群级公告是"总公告"，谁都能看；这里改的只是某一个分组的。
   */
  async setCategoryAnnouncement(userId, groupId, categoryId, { announcement, announcementRequired } = {}) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    if (group.ownerId !== userId && !(group.admins || []).includes(userId)) throw new Error('只有群主和管理员可以设置公告');
    ensureGroupChannels(group);
    const category = group.categories.find((item) => item.id === String(categoryId || ''));
    if (!category) throw new Error('没有这个分组');
    await this.#write(async () => {
      if (announcement !== undefined) {
        const text = String(announcement ?? '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
        if (text !== (category.announcement || '')) {
          category.announcement = text;
          category.announcementAt = text ? Date.now() : 0;
          category.announcementBy = text ? userId : '';
          category.announcementReads = {};
          if (!text) category.announcementRequired = false;
        }
      }
      if (announcementRequired !== undefined) {
        category.announcementRequired = announcementRequired === true;
        if (category.announcementRequired && !category.announcement) throw new Error('先写公告内容，再要求成员必须阅读');
      }
      this.#save();
    });
    return {
      groupId, categoryId: category.id,
      announcement: category.announcement || '',
      announcementAt: Number(category.announcementAt) || 0,
      announcementRequired: category.announcementRequired === true
    };
  }
  /** 读了分组公告：记下当前版本。 */
  async ackCategoryAnnouncement(userId, groupId, categoryId) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    ensureGroupChannels(group);
    const category = group.categories.find((item) => item.id === String(categoryId || ''));
    if (!category) throw new Error('没有这个分组');
    await this.#write(async () => {
      category.announcementReads ||= {};
      category.announcementReads[userId] = Number(category.announcementAt) || Date.now();
      this.#save();
    });
    return { groupId, categoryId: category.id, announcementAt: Number(category.announcementAt) || 0, pending: false };
  }
  /**
   * 公告还没读的人要挡住发言（QQ 群那套"进群先读公告"）。
   * 判断标准：有公告 + 开了强制阅读 + 这人的回执不是当前版本。
   * 群主和管理员永远不挡 —— 否则公告写错了连改的人都进不去。
   */
  announcementPending(group, userId) {
    if (!group) return false;
    if (group.announcementRequired !== true || !group.announcement) return false;
    if (group.ownerId === userId || (group.admins || []).includes(userId)) return false;
    const reads = group.announcementReads || {};
    return Number(reads[userId] || 0) < Number(group.announcementAt || 0);
  }
  /** 分组公告还没读？逻辑同上，只是范围收窄到一个分组。 */
  categoryAnnouncementPending(group, category, userId) {
    return categoryPending(category, group, userId);
  }
  /** 读了公告：记下当前版本号。重复调用无害。 */
  async ackAnnouncement(userId, groupId) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    await this.#write(async () => {
      group.announcementReads ||= {};
      group.announcementReads[userId] = Number(group.announcementAt) || Date.now();
      this.#save();
    });
    return { groupId, announcementAt: Number(group.announcementAt) || 0, pending: false };
  }
  /** 能不能上传群文件：全员，或只有群主/管理员。 */
  canUploadFile(group, userId) {
    if (!group || !group.members.includes(userId)) return false;
    if (group.filePolicy !== 'admin') return true;
    return group.ownerId === userId || (group.admins || []).includes(userId);
  }
  /** 现在能不能在群里说话：被单独禁言的人不行；全员禁言时只有群主/管理员还行。 */
  canSpeak(group, userId) {
    if (!group) return false;
    const until = this.muteMap(group);
    if (until[userId]) return false;
    if (group.muteAll === true) return group.ownerId === userId || (group.admins || []).includes(userId);
    return true;
  }
  /** 群文件列表：按上传时间倒序，只给群成员看。带 categoryId 就只看这个分组的。 */
  groupFiles(userId, groupId, categoryId = '') {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    ensureGroupChannels(group);
    const scope = String(categoryId || '');
    const files = (group.files || [])
      .filter((item) => !scope || item.categoryId === scope)
      .slice()
      .sort((a, b) => Number(b.at) - Number(a.at));
    return files;
  }
  /** 上传/转发一个文件到群文件库；同内容的文件只留一条记录，但下载地址可复用。 */
  async addGroupFile(userId, groupId, file = {}) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    if (!this.canUploadFile(group, userId)) throw new Error('只有群主和管理员可以上传群文件');
    ensureGroupChannels(group);
    const categoryId = group.categories.some((item) => item.id === String(file.categoryId || ''))
      ? String(file.categoryId)
      : group.categories[0].id;
    const url = String(file.url || '').trim().slice(0, 1000);
    if (!url) throw new Error('缺少文件地址');
    const name = String(file.name || '文件').trim().slice(0, 120) || '文件';
    const size = Math.max(0, Math.min(Number(file.size) || 0, 200 * 1024 * 1024));
    const account = this.accounts.find((a) => a.id === userId);
    return this.#write(async () => {
      group.files ||= [];
      const existing = group.files.find((item) => item.url === url && item.categoryId === categoryId);
      if (existing) return existing;
      const item = {
        id: `f_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`,
        name, url, size, categoryId,
        kind: String(file.kind || 'file').slice(0, 20),
        uploaderId: userId,
        uploaderName: account?.displayName || userId,
        at: Date.now()
      };
      group.files.unshift(item);
      // 一个群最多留 500 条文件记录，超出只丢最早的"索引"，磁盘上的文件不删。
      if (group.files.length > 500) group.files.length = 500;
      this.#save();
      return item;
    });
  }
  async removeGroupFile(userId, groupId, fileId) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    const file = (group.files || []).find((item) => item.id === fileId);
    if (!file) throw new Error('文件不存在');
    const canManage = group.ownerId === userId || (group.admins || []).includes(userId) || file.uploaderId === userId;
    if (!canManage) throw new Error('只能删除自己上传的群文件');
    await this.#write(async () => {
      group.files = group.files.filter((item) => item.id !== fileId);
      this.#save();
    });
    return { fileId };
  }
  /** 把人加进群并把群挂到他名下；调用方负责 #save。 */
  #addMember(group, account) {
    if (!group.members.includes(account.id)) {
      if (group.members.length >= MAX_GROUP_MEMBERS) throw new Error(`单群最多 ${MAX_GROUP_MEMBERS} 人`);
      group.members.push(account.id);
    }
    account.groups ||= [];
    if (!account.groups.includes(group.id)) account.groups.push(group.id);
  }
  /** 谁能往这个群里拉 Bot：群主永远可以；botPolicy='all' 是全员；否则看白名单。 */
  canBringBots(group, userId) {
    if (!group) return false;
    if (group.ownerId === userId) return true;
    if (group.botPolicy === 'all') return group.members.includes(userId);
    return (group.botPerms || []).includes(userId);
  }
  /** 这个群里的某个 Bot 归谁 —— 老群没有 agentOwners，一律算群主的。 */
  agentOwnerOf(group, agentId) {
    if (group?.agentOwners?.[agentId]) return group.agentOwners[agentId];
    const found = this.agentOwner(agentId);
    if (found) return found;
    return group?.ownerId || '';
  }
  /** 群里的 Bot 明细，带主人和禁言状态；界面按这个渲染成员栏。 */
  groupBots(group) {
    const until = this.muteMap(group);
    return (group?.agentIds || []).map((agentId) => {
      const ownerId = this.agentOwnerOf(group, agentId);
      const agent = (this.accounts.find((a) => a.id === ownerId)?.agents || []).find((a) => a.id === agentId);
      return { id: agentId, name: agent?.name || 'Agent', avatar: agent?.avatar || '', ownerId, ownerName: this.accounts.find((a) => a.id === ownerId)?.displayName || ownerId, muted: Boolean(until[agentId]), muteUntil: until[agentId] || 0 };
    });
  }
  /** 设好友/群备注：只影响我自己看到的称呼，不改对方昵称。 */
  async setRemark(userId, kind, targetId, text) {
    const me = this.accounts.find((x) => x.id === userId);
    if (!me) throw new Error('请先登录');
    const id = String(targetId || '').trim();
    if (!id) throw new Error('缺少目标');
    const value = String(text || '').trim().slice(0, 30);
    if (kind === 'friend') {
      if (!(me.friends || []).includes(id)) throw new Error('不是你的好友');
      me.friendRemarks ||= {};
      if (value) me.friendRemarks[id] = value;
      else delete me.friendRemarks[id];
    } else if (kind === 'group') {
      if (!(me.groups || []).includes(id)) throw new Error('你不在这个群里');
      me.groupRemarks ||= {};
      if (value) me.groupRemarks[id] = value;
      else delete me.groupRemarks[id];
    } else throw new Error('不认识的备注类型');
    await this.#write(async () => this.#save());
    return { kind, id, remark: value };
  }

  async groupAction(userId, groupId, action, targetId, duration) {
    const g = this.groups?.[groupId];
    // 目标是不是"群里某个 Bot"：现在 Bot 可以属于任意成员，不只群主。
    const isBotTarget = !!this.agentOwner(targetId) || (g?.agentIds || []).includes(targetId);

    // 群主给别人开/关"带 Bot 进群"的权限：固定的某几个人，或者全员。
    if (g && ['grant-bots', 'revoke-bots', 'bot-policy'].includes(action)) {
      if (g.ownerId !== userId) throw new Error('只有群主可以分配这个权限');
      if (action === 'bot-policy') {
        const mode = String(targetId || 'owner');
        if (!['owner', 'all'].includes(mode)) throw new Error('不认识的权限模式');
        g.botPolicy = mode;
      } else {
        if (!g.members.includes(targetId) || targetId === g.ownerId) throw new Error('只能给群里的成员');
        g.botPerms ||= [];
        g.botPerms = action === 'grant-bots'
          ? [...new Set([...g.botPerms, targetId])]
          : g.botPerms.filter((id) => id !== targetId);
      }
      await this.#write(async () => this.#save());
      return { groupId, botPolicy: g.botPolicy || 'owner', botPerms: g.botPerms || [] };
    }

    if (g && isBotTarget && ['invite', 'remove', 'mute', 'unmute', 'invite-bot'].includes(action)) {
      const mine = (this.accounts.find((a) => a.id === userId)?.agents || []).some((a) => a.id === targetId);
      const owns = this.agentOwnerOf(g, targetId) === userId;
      if (action === 'invite' || action === 'invite-bot') {
        // 拉自己的 Bot 进来：群主永远可以，其他人要群主开过权限。
        if (!mine) throw new Error('只能拉自己绑定的 Bot');
        if (!this.canBringBots(g, userId)) throw new Error('群主还没给你拉 Bot 进群的权限');
        if (!g.members.includes(userId)) throw new Error('你不是这个群的成员');
        if ((g.agentIds || []).length >= MAX_GROUP_BOTS && !(g.agentIds || []).includes(targetId)) throw new Error(`每个群最多 ${MAX_GROUP_BOTS} 个 Bot`);
        g.agentIds = [...new Set([...g.agentIds, targetId])];
        g.agentOwners ||= {};
        g.agentOwners[targetId] = userId;
      } else {
        // 移出/禁言：群主和管理员都能管群里任何 Bot；Bot 主人也能撤走自己的。
        const isGroupAdmin = g.ownerId === userId || (g.admins || []).includes(userId);
        if (!(isGroupAdmin || owns)) throw new Error('只有群主、管理员或 Bot 主人可以操作');
        if (!(g.agentIds || []).includes(targetId) && ['mute', 'unmute'].includes(action)) throw new Error('这个 Bot 不在群里');
        if (action === 'remove') {
          g.agentIds = g.agentIds.filter((id) => id !== targetId);
          if (g.agentOwners) delete g.agentOwners[targetId];
          this.#unmute(g, targetId);
        } else if (action === 'mute') {
          const seconds = Math.max(0, Math.min(30 * 24 * 3600, Math.floor(Number(duration) || 0)));
          if (!seconds) throw new Error('请选择禁言时长');
          g.muteUntil ||= {};
          g.muteUntil[targetId] = Date.now() + seconds * 1000;
        } else {
          this.#unmute(g, targetId);
        }
      }
      this.#pruneMutes(g);
      await this.#write(async () => this.#save());
      return { groupId, muted: Object.keys(this.muteMap(g)), muteUntil: this.muteMap(g) };
    }

    if (!g || !g.members.includes(userId)) throw new Error('你不是这个群的成员');
    if (g.ownerId !== userId && !(g.admins || []).includes(userId)) throw new Error('需要群主或管理员权限');
    // 找目标（2026-11-05）：Bot 是"影子账号"，挂在主人的 agents[] 里，
    // 不在顶层 accounts。原来只查顶层，邀请 Bot 进群会误报"用户不存在"。
    let target = this.accounts.find((a) => a.id === targetId);
    if (!target) {
      // 在所有人的 agents 里找
      for (const acc of this.accounts) {
        const found = (acc.agents || []).find((a) => a.id === targetId);
        if (found) { target = found; break; }
      }
    }
    if (!target) throw new Error('用户不存在');
    if (action === 'invite') {
      const actor = this.accounts.find((a) => a.id === userId);
      if (!(actor.friends || []).includes(targetId)) throw new Error('只能邀请自己的好友');
      if (g.members.length >= MAX_GROUP_MEMBERS && !g.members.includes(targetId)) throw new Error(`单群最多 ${MAX_GROUP_MEMBERS} 人`);
      if (!g.members.includes(targetId)) g.members.push(targetId);
    } else if (action === 'remove' && targetId !== g.ownerId) {
      if (userId !== g.ownerId && (g.admins || []).includes(targetId)) throw new Error('只有群主可以移出管理员');
      g.members = g.members.filter((id) => id !== targetId);
      g.admins = (g.admins || []).filter((id) => id !== targetId);
      // 人走了，他带进来的 Bot 也跟着走 —— 否则群里会留一个没人认领的 Bot。
      this.#dropBotsOf(g, targetId);
    } else if (['admin','admin-add','admin-remove'].includes(action)) {
      if(g.ownerId!==userId)throw Error('只有群主可以任免管理员');
      if(!g.members.includes(targetId)||targetId===g.ownerId)throw Error('只能任免群内其他成员');
      g.admins ||= [];
      const enable=action==='admin-add'||(action==='admin'&&!g.admins.includes(targetId));
      g.admins=enable?[...new Set([...g.admins,targetId])]:g.admins.filter(id=>id!==targetId);
    } else if (action === 'mute' || action === 'unmute') {
      // 群聊里对「人」禁言（QQ 那套）：群主能禁所有人；管理员只能禁普通成员。
      if (targetId === g.ownerId) throw new Error('不能禁言群主');
      if (targetId === userId) throw new Error('不能禁言自己');
      if ((g.admins || []).includes(targetId) && g.ownerId !== userId) throw new Error('只有群主可以禁言管理员');
      if (action === 'unmute') this.#unmute(g, targetId);
      else {
        const seconds = Math.max(0, Math.min(30 * 24 * 3600, Math.floor(Number(duration) || 0)));
        if (!seconds) throw new Error('请选择禁言时长');
        g.muteUntil ||= {};
        g.muteUntil[targetId] = Date.now() + seconds * 1000;
      }
    } else throw new Error('不允许的群操作');
    await this.#write(async () => {
      // 影子 Bot 可能是从 agents[] 里找到的，它不一定有 groups 字段
      // （普通账号才有）。只对真实账号维护 groups 反向索引。
      const isShadow = !this.accounts.some((a) => a.id === targetId);
      if (!isShadow) {
        target.groups ||= [];
        target.groups = g.members.includes(targetId) ? [...new Set([...target.groups, groupId])] : target.groups.filter((id) => id !== groupId);
      }
      this.#save();
      return { groupId, muted: Object.keys(this.muteMap(g)), muteUntil: this.muteMap(g) };
    });
  }
  async leaveGroup(userId, groupId) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (!group.members.includes(userId)) throw new Error('你不是这个群的成员');
    // 群主退群 = 解散（这个版本每个群只有自己，不存在转让群主）。
    if (group.ownerId === userId) return this.deleteGroup(userId, groupId);
    await this.#write(async () => {
      group.members = group.members.filter((id) => id !== userId);
      group.admins = (group.admins || []).filter((id) => id !== userId);
      this.#dropBotsOf(group, userId);
      const account = this.accounts.find((a) => a.id === userId);
      if (account?.groups) account.groups = account.groups.filter((id) => id !== groupId);
      this.#save();
      return { groupId };
    });
  }
  async deleteGroup(userId, groupId) {
    const group = this.groups?.[groupId];
    if (!group) throw new Error('群聊不存在');
    if (group.ownerId !== userId) throw new Error('只有群主可以解散群聊');
    await this.#write(async () => {
      delete this.groups[groupId];
      for (const account of this.accounts) {
        if (Array.isArray(account.groups)) account.groups = account.groups.filter((id) => id !== groupId);
      }
      this.#save();
      return { groupId };
    });
  }
  canPrivate(fromId, toId) {
    const from = this.accounts.find((a) => a.id === fromId);
    return fromId === toId || !!(from?.friends || []).includes(toId);
  }

  // ── Bot 私聊授权 ──────────────────────────────────────
  /** 某人能不能和这个 Bot 私聊：主人自己永远可以；其他人要主人同意过。 */
  canChatBot(userId, agentId) {
    const ownerId = this.agentOwner(agentId);
    if (!ownerId) return false;
    if (String(ownerId) === String(userId)) return true;
    const state = this.botChatRequests?.[userId]?.[agentId];
    return state?.status === 'approved';
  }

  /** 发起申请（重复申请只保留一条 pending）。 */
  async requestBotChat(userId, agentId) {
    const ownerId = this.agentOwner(agentId);
    if (!ownerId) throw new Error('这个 Bot 不存在');
    if (String(ownerId) === String(userId)) throw new Error('这是你自己的 Bot');
    this.botChatRequests[userId] ||= {};
    const current = this.botChatRequests[userId][agentId];
    if (current?.status === 'approved') return { status: 'approved' };
    if (current?.status === 'pending') return { status: 'pending' };
    this.botChatRequests[userId][agentId] = { status: 'pending', at: Date.now(), ownerId };
    this.#save();
    return { status: 'pending' };
  }

  /** 主人处理申请。 */
  async reviewBotChat(ownerId, agentId, requesterId, action = 'approve') {
    if (String(this.agentOwner(agentId)) !== String(ownerId)) throw new Error('只有 Bot 的主人能处理');
    this.botChatRequests[requesterId] ||= {};
    this.botChatRequests[requesterId][agentId] = {
      status: action === 'approve' ? 'approved' : 'rejected',
      at: Date.now(),
      ownerId
    };
    this.#save();
    return { status: this.botChatRequests[requesterId][agentId].status };
  }

  /** 主人能看到所有待处理申请。 */
  botChatPending(ownerId) {
    const out = [];
    for (const [requesterId, map] of Object.entries(this.botChatRequests || {})) {
      for (const [agentId, item] of Object.entries(map || {})) {
        if (item?.status !== 'pending') continue;
        if (String(this.agentOwner(agentId)) !== String(ownerId)) continue;
        const requester = this.accounts.find((a) => a.id === requesterId);
        out.push({
          agentId,
          agentName: this.agentName(agentId),
          requesterId,
          requesterName: requester?.displayName || requesterId,
          at: Number(item.at) || 0
        });
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** 我申请过的 Bot，以及状态。 */
  myBotChatRequests(userId) {
    const map = this.botChatRequests?.[userId] || {};
    return Object.entries(map).map(([agentId, item]) => ({
      agentId,
      agentName: this.agentName(agentId),
      ownerName: this.accounts.find((a) => a.id === this.agentOwner(agentId))?.displayName || '',
      status: item?.status || 'none',
      at: Number(item?.at) || 0
    }));
  }

  /**
   * 2026-11-09 新增：查某个 Bot 的好友（谁被批准可以跟它聊天）。
   * botChatRequests 的结构是 { [userId]: { [agentId]: {status, at, ownerId} } }，
   * 按 agentId 反查所有 userId 即可。
   */
  botContacts(agentId) {
    const id = String(agentId || '');
    if (!id || !this.agentOwner(id)) throw new Error('Bot 不存在');
    const out = [];
    for (const [userId, map] of Object.entries(this.botChatRequests || {})) {
      const item = map && map[id];
      if (!item || item.status !== 'approved') continue;
      const acc = this.accounts.find((a) => String(a.id) === String(userId));
      if (!acc) continue;
      out.push({
        id: acc.id,
        publicId: acc.publicId || '',
        name: acc.displayName || acc.id,
        avatar: acc.avatar || '',
        at: Number(item.at) || 0,
      });
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out;
  }

  /** 2026-11-09 新增：Bot 主人删除某个好友（反向清理 botChatRequests）。 */
  async removeBotContactByOwner(ownerId, agentId, userId) {
    if (String(this.agentOwner(agentId)) !== String(ownerId)) throw new Error('只有 Bot 的主人能删除好友');
    const map = this.botChatRequests?.[String(userId)];
    if (!map || !map[String(agentId)]) throw new Error('这个人不是它的好友');
    await this.#write(async () => {
      delete map[String(agentId)];
      if (!Object.keys(map).length) delete this.botChatRequests[String(userId)];
      this.#save();
    });
    return { removed: String(userId), agentId: String(agentId) };
  }
  canGroup(userId, groupId) { const g = this.groups?.[groupId]; return !!g && (g.members.includes(userId) || (g.ownerId === userId && (g.agentIds || []).length > 0)); }
  /** Bot 能不能在这个群里说话：得在名单里，而且主人还在群里（主人退群，Bot 一并不算成员）。 */
  canAgentPost(agentId, groupId) {
    const g = this.groups?.[groupId];
    if (!g || !(g.agentIds || []).includes(agentId)) return false;
    return g.members.includes(this.agentOwnerOf(g, agentId));
  }
  /** 某人被移出群/自己退群时，把他带进来的 Bot 一起摘掉，别留空壳。 */
  #dropBotsOf(group, userId) {
    const owned = (group.agentIds || []).filter((agentId) => this.agentOwnerOf(group, agentId) === userId);
    for (const agentId of owned) {
      group.agentIds = group.agentIds.filter((id) => id !== agentId);
      if (group.agentOwners) delete group.agentOwners[agentId];
      this.#unmute(group, agentId);
    }
    group.botPerms = (group.botPerms || []).filter((id) => id !== userId);
  }
  groupMembers(groupId) { return [...(this.groups?.[groupId]?.members || [])]; }
  groupAgents(groupId) { return [...(this.groups?.[groupId]?.agentIds || [])]; }
  // 禁言带时限：muteUntil[agentId] = 到期时间戳；旧的 muted 数组按永久处理，兼容老数据。
  muteMap(group) {
    const now = Date.now();
    const map = {};
    for (const id of group?.muted || []) map[id] = 0;
    for (const [id, until] of Object.entries(group?.muteUntil || {})) {
      const stamp = Number(until) || 0;
      if (!stamp || stamp > now) map[id] = stamp;
    }
    return map;
  }
  isMuted(groupId, agentId) {
    const group = this.groups?.[groupId];
    const map = this.muteMap(group);
    if (!(agentId in map)) return false;
    return map[agentId] === 0 || map[agentId] > Date.now();
  }
  mutedAgents(groupId) { return Object.keys(this.muteMap(this.groups?.[groupId])); }
  #unmute(group, agentId) {
    group.muted = (group.muted || []).filter((id) => id !== agentId);
    if (group.muteUntil) delete group.muteUntil[agentId];
  }
  #pruneMutes(group) {
    const now = Date.now();
    for (const [id, until] of Object.entries(group.muteUntil || {})) {
      const stamp = Number(until) || 0;
      if (stamp && stamp <= now) delete group.muteUntil[id];
    }
  }
}
