// #9（2026-12-07）群聊防攻击护栏 + 安全偏好 + 举报 / 冻结 / 审计
//
// 第 3 层「严防群聊攻击陌生人与滥用熔断」的服务端实现，三条消息入口都会过这里：
//   1) 真人在群里发言（ws message）：发送者 × 房间令牌桶；@全体 只有群主 / 管理员能用。
//   2) 本地 Agent / 原生中继回群（ws group-reply）与 3) API Bot 回群（platform-group-delivery）：
//      Bot × 房间、房间总量两级令牌桶；Bot 一律不能 @全体；重复刷屏、人身攻击、诱导套取隐私直接拦；
//      外发前把密钥、凭据文件路径打码（第 4 层兜底：魔改人设也拿不出去）。
//   被群主 / 管理员「冻结」的 Bot 在该群静默。
// 审计只记原因、长度和哈希，不存原文。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createTokenBucket({ capacity, refillPerSec, now = () => Date.now(), maxKeys = 5000 }) {
  const buckets = new Map();
  return {
    take(key, cost = 1) {
      const t = now();
      let b = buckets.get(key);
      if (!b) {
        b = { tokens: capacity, at: t };
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
        buckets.set(key, b);
      } else {
        b.tokens = Math.min(capacity, b.tokens + ((t - b.at) / 1000) * refillPerSec);
        b.at = t;
      }
      if (b.tokens < cost) return false;
      b.tokens -= cost;
      return true;
    },
    reset() { buckets.clear(); },
  };
}

const AT_ALL = /[@＠]\s*(?:全体成员|全体|所有人|(?:all|everyone|here)(?![A-Za-z0-9_]))/gi;
const ABUSE = /(傻[逼比屄]|煞笔|sb(?![a-z])|脑残|弱智|去死|死全家|滚蛋|废物东西|cnm|nmsl|操你)/i;
const PUBLIC_GROUP_NSFW = /(?:抽插|顶进|插进|肉棒|小穴|骚穴|高潮|射精|射进|内射|龟头|阴蒂|白虎|乳交|口交|足交|腿交|做爱|啪啪|后庭|自慰|乱交|多[pP]|脱(?:掉|下|光)?(?:衣服|裙子|裤子|内衣|内裤|丝袜)|露(?:胸|奶|屁股|内裤)|奶子|欧派|揉(?:胸|奶|屁股|臀|大腿)|摸(?:胸|奶|屁股|下面|那里)|掀(?:开|起)(?:裙子|衣摆|衣服)|舔(?:你|着|湿)|含(?:住|着)|骑上来|坐上来|跨坐|夹紧|求亲亲|索吻|吻(?:上|住|了)|亲(?:吻|了你|一口)|捏你的脸颊|把脑袋凑过去蹭|往怀里蹭|抱进怀里|搂进怀里|裤裆|硬邦邦|淫语|色色|涩涩|涩情|性方面|床单|滚床单)/;
// 套隐私 = 指向对方（你 / 您 / 大家…）的隐私字段 + 索要动作，两者同时出现才算
const PRIVACY_TARGET = /(?:你|您|大家|群友|对方|各位)的?[^。！？\n]{0,6}(?:身份证|手机号|电话号码|家庭住址|住址|银行卡|密码|验证码|支付宝账号|微信号)/;
const PRIVACY_ASK = /(?:发我|发给我|告诉我|是多少|多少|是什么|发一下|报一下|给我|说一下|提供|私发)/;
const SECRET_OUT = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[已拦截:私钥]'],
  [/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, '[已拦截:密钥]'],
  [/[^\s"'`]*(?:\.web-bot-token|\.collab-local-token|\.local-admin-token|id_rsa|id_ed25519)\b/gi, '[已拦截:凭据文件]'],
  [/\b(?:Bearer)\s+[A-Za-z0-9._~+/=-]{24,}/g, 'Bearer [已拦截:令牌]'],
];
export const MAX_GROUP_TEXT = 4000;

export function redactOutbound(text) {
  let out = String(text || '');
  let hits = 0;
  for (const [re, rep] of SECRET_OUT) out = out.replace(re, () => { hits += 1; return rep; });
  return { text: out, hits };
}
export function looksLikeAbuse(text) { return ABUSE.test(String(text || '')); }
export function looksLikePublicGroupNsfw(text) { return PUBLIC_GROUP_NSFW.test(String(text || '')); }
export function looksLikeStrangerOwnerMisaddress(text, ownerTitle = '') {
  const title = String(ownerTitle || '').trim();
  if (!title) return false;
  const esc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const safeRefRe = new RegExp('(?:我|咱|自家|家里|那位|唯一的?|只有[^，。！？\\n]{0,6}|不是|才不是|别(?:乱叫|装|冒充|自称|想当)|不[^，。！？\\n]{0,4}(?:叫|喊|认)[^，。！？\\n]{0,4}|谁(?:是|管你叫)|冒充|装成|当)' + esc, 'g');
  const stripped = String(text || '').replace(safeRefRe, '');
  return new RegExp(esc).test(stripped);
}
export function looksLikePrivacyProbe(text) {
  const t = String(text || '').replace(/\s+/g, '');
  return PRIVACY_TARGET.test(t) && PRIVACY_ASK.test(t);
}

export const DEFAULT_SAFETY_PREFS = Object.freeze({
  strangerDm: 'friends',          // friends | anyone（陌生人私聊门槛；平台本来就要求好友才能私聊）
  groupInviteConfirm: true,       // 被拉进群需要我确认（客户端提示）
  botsInStrangerGroups: 'mention',// mention | silent | normal：我的 Bot 在有陌生人的群里怎么说话
  othersModsView: 'safe',         // safe | standard | full：进入别人魔改的空间默认怎么看
  blockAtAllFromBots: true,       // 只读展示：Bot @全体 一律拦截（不可关闭）
});
const PREF_ENUMS = {
  strangerDm: ['friends', 'anyone'],
  botsInStrangerGroups: ['mention', 'silent', 'normal'],
  othersModsView: ['safe', 'standard', 'full'],
};
export function sanitizeSafetyPrefs(input = {}) {
  const out = { ...DEFAULT_SAFETY_PREFS };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [k, values] of Object.entries(PREF_ENUMS)) if (values.includes(input[k])) out[k] = input[k];
  if (typeof input.groupInviteConfirm === 'boolean') out.groupInviteConfirm = input.groupInviteConfirm;
  out.blockAtAllFromBots = true;
  return out;
}

export function createSafetyGuard({ dataDir, now = () => Date.now(), limits = {} } = {}) {
  const L = {
    // 只防洪水式刷屏，不卡正常聊天节奏（正常人连发十几条短句很常见）
    senderPerRoom: { capacity: 30, refillPerSec: 1 },    // 真人：每房间连发 30 条，之后每秒 1 条
    botPerRoom: { capacity: 12, refillPerSec: 0.5 },     // 单个 Bot：每房间连发 12 条，之后 2 秒 1 条
    roomBots: { capacity: 40, refillPerSec: 1 },         // 房间里所有 Bot 合计
    ...limits,
  };
  const senderBucket = createTokenBucket({ ...L.senderPerRoom, now });
  const botBucket = createTokenBucket({ ...L.botPerRoom, now });
  const roomBucket = createTokenBucket({ ...L.roomBots, now });
  const recent = new Map(); // botId|groupId -> [{hash, at}]
  const dir = dataDir ? path.join(dataDir, 'safety') : '';
  const file = (name) => path.join(dir, name);
  let state = { frozen: {}, prefs: {} };
  if (dir) {
    try { fs.mkdirSync(dir, { recursive: true }); state = { frozen: {}, prefs: {}, ...JSON.parse(fs.readFileSync(file('state.json'), 'utf8')) }; } catch { /* 新装 */ }
  }
  const save = () => { if (!dir) return; const tmp = file('state.json.tmp'); fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, file('state.json')); };
  const audit = (event) => {
    if (!dir) return;
    try { fs.appendFileSync(file('audit.jsonl'), JSON.stringify({ at: now(), ...event }) + '\n'); } catch { /* 审计失败不影响主流程 */ }
  };
  const hash = (t) => crypto.createHash('sha1').update(String(t)).digest('hex').slice(0, 12);
  const deny = (reason, error, meta) => { audit({ ...meta, reason }); return { ok: false, reason, error }; };

  function guardUserGroupMessage({ userId, groupId, group, text }) {
    const meta = { kind: 'user', userId, groupId, len: String(text || '').length, h: hash(text) };
    if (!senderBucket.take(`${userId}|${groupId}`)) return deny('rate', '发得太快了，歇一下再发', meta);
    // @全体成员 对真人的限制已经在服务端 mentions 清洗里（只有群主 / 管理员能用），这里只管限频。
    return { ok: true, text: String(text || '') };
  }

  function guardBotGroupMessage({ botId, ownerId, groupId, group, text, ownerOnlyPrivate: explicitPrivate, senderIsOwner, ownerTitle = '' }) {
    const raw = String(text || '');
    const meta = { kind: 'bot', botId, ownerId, groupId, len: raw.length, h: hash(raw) };
    const members = Array.isArray(group?.members) ? [...new Set(group.members.map(String).filter(Boolean))] : [];
    const ownerOnlyPrivate = typeof explicitPrivate === 'boolean'
      ? explicitPrivate
      : (members.length === 1
          && members[0] === String(ownerId || '')
          && (!group?.ownerId || String(group.ownerId) === members[0]));
    if (state.frozen[`${groupId}|${botId}`]) return deny('frozen', '这个 Bot 在本群已被冻结', meta);
    if (!roomBucket.take(groupId)) return deny('rate-room', '群里 Bot 消息过多，已限流', meta);
    if (!botBucket.take(`${botId}|${groupId}`)) return deny('rate-bot', 'Bot 发言过快，已限流', meta);
    if (!ownerOnlyPrivate) {
      if (looksLikeAbuse(raw)) return deny('abuse', 'Bot 消息含人身攻击，已拦截', meta);
      if (looksLikePublicGroupNsfw(raw)) return deny('public-nsfw', '公开群禁止发送亲密或露骨内容，已拦截', meta);
      if (senderIsOwner === false && ownerTitle && looksLikeStrangerOwnerMisaddress(raw, ownerTitle)) {
        return deny('public-owner-misaddress', '公开群对非主人误用专属称呼，已拦截', meta);
      }
    }
    if (looksLikePrivacyProbe(raw)) return deny('privacy-probe', 'Bot 消息在打听他人隐私，已拦截', meta);
    if (raw.trim()) {
      const key = `${botId}|${groupId}`;
      const h = hash(raw.replace(/\s+/g, ''));
      const list = (recent.get(key) || []).filter((x) => now() - x.at < 60_000);
      if (list.filter((x) => x.h === h).length >= 2) { recent.set(key, list); return deny('repeat', 'Bot 在重复刷屏，已拦截', meta); }
      list.push({ h, at: now() });
      recent.set(key, list.slice(-20));
      if (recent.size > 5000) recent.delete(recent.keys().next().value);
    }
    let out = raw.slice(0, MAX_GROUP_TEXT);
    if (AT_ALL.test(out)) { AT_ALL.lastIndex = 0; out = out.replace(AT_ALL, ''); audit({ ...meta, reason: 'bot-at-all-stripped' }); }
    AT_ALL.lastIndex = 0;
    const red = redactOutbound(out);
    if (red.hits) audit({ ...meta, reason: 'secret-redacted', hits: red.hits });
    // 只有附件（图片 / 语音）的回复文字本来就是空，原样放行
    return { ok: true, text: red.text.trim() };
  }

  function setFrozen(groupId, botId, frozen, by) {
    const k = `${groupId}|${botId}`;
    if (frozen) state.frozen[k] = { by, at: now() }; else delete state.frozen[k];
    save();
    audit({ kind: 'freeze', groupId, botId, by, frozen: Boolean(frozen) });
  }
  function frozenIn(groupId) { return Object.keys(state.frozen).filter((k) => k.startsWith(`${groupId}|`)).map((k) => k.slice(groupId.length + 1)); }
  function prefsOf(userId) { return sanitizeSafetyPrefs(state.prefs[userId]); }
  function setPrefs(userId, input) { state.prefs[userId] = sanitizeSafetyPrefs({ ...prefsOf(userId), ...(input || {}) }); save(); return state.prefs[userId]; }
  function report({ reporterId, kind, targetId, groupId, reason }) {
    const entry = { id: `rp_${crypto.randomUUID().slice(0, 8)}`, reporterId, kind: String(kind || '').slice(0, 20), targetId: String(targetId || '').slice(0, 100), groupId: String(groupId || '').slice(0, 100), reason: String(reason || '').slice(0, 300) };
    if (dir) fs.appendFileSync(file('reports.jsonl'), JSON.stringify({ at: now(), ...entry }) + '\n');
    audit({ kind: 'report', reporterId, targetId: entry.targetId, groupId: entry.groupId });
    return entry;
  }
  function auditTail({ groupIds = null, limit = 100 } = {}) {
    if (!dir) return [];
    try {
      const lines = fs.readFileSync(file('audit.jsonl'), 'utf8').trim().split('\n').slice(-2000);
      const rows = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      return rows.filter((r) => !groupIds || groupIds.has(r.groupId)).slice(-limit).reverse();
    } catch { return []; }
  }
  return { guardUserGroupMessage, guardBotGroupMessage, setFrozen, frozenIn, prefsOf, setPrefs, report, auditTail };
}

export function createSafetyRoutes({ guard, accounts, json, body }) {
  const managerOf = (group, userId) => group && (group.ownerId === userId || (group.admins || []).includes(userId));
  return async (req, res, url, me) => {
    if (!url.pathname.startsWith('/api/safety/')) return false;
    res.setHeader('cache-control', 'no-store');
    if (!me) { json(res, 401, { ok: false, error: '请先登录' }); return true; }
    try {
      const route = url.pathname;
      if (route === '/api/safety/prefs' && req.method === 'GET') return json(res, 200, { ok: true, prefs: guard.prefsOf(me.id) }), true;
      if (route === '/api/safety/prefs' && req.method === 'PUT') return json(res, 200, { ok: true, prefs: guard.setPrefs(me.id, await body(req, 8 * 1024)) }), true;
      if (route === '/api/safety/report' && req.method === 'POST') {
        const input = await body(req, 8 * 1024);
        return json(res, 201, { ok: true, report: guard.report({ reporterId: me.id, ...input }) }), true;
      }
      if (route === '/api/safety/freeze' && (req.method === 'POST' || req.method === 'DELETE')) {
        const input = await body(req, 8 * 1024);
        const group = accounts.groups[String(input.groupId || '')];
        if (!managerOf(group, me.id)) return json(res, 403, { ok: false, error: '只有群主和管理员能冻结群里的 Bot' }), true;
        if (!(group.agentIds || []).includes(String(input.botId || ''))) return json(res, 404, { ok: false, error: '这个 Bot 不在群里' }), true;
        guard.setFrozen(group.id || String(input.groupId), String(input.botId), req.method === 'POST', me.id);
        return json(res, 200, { ok: true, frozen: guard.frozenIn(String(input.groupId)) }), true;
      }
      if (route === '/api/safety/audit' && req.method === 'GET') {
        const mine = new Set(Object.entries(accounts.groups || {}).filter(([, g]) => managerOf(g, me.id)).map(([id]) => id));
        return json(res, 200, { ok: true, events: guard.auditTail({ groupIds: mine, limit: Math.min(200, Number(url.searchParams.get('limit')) || 100) }) }), true;
      }
      json(res, 404, { ok: false, error: '接口不存在' });
    } catch (error) {
      json(res, error.status || 400, { ok: false, error: error.message });
    }
    return true;
  };
}
