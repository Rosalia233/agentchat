import { ReactionStore, REACTION_SET } from './platform-reaction-store.js';
import { GroupMemoryStore } from './platform-group-memory.js';
import { explainCard as explainMemoryCard, explainPage as explainMemoryPage } from './platform-memory-explain.js';
import { createApiGroupDelivery } from './platform-group-delivery.js';
import { BoundedRamCache } from './platform-ram-cache.js';

const responseCache=new BoundedRamCache();

import { createLocalWebBridge } from './platform-local-web.js';
import {testRelay} from './comfy-studio/studio-test-relay.js';
import { createCharacterHub, CharacterError } from './local-characters/character-hub.js';
let testPcRelay;
let cloudCharacterHub = null;
function getCloudCharacterHub() {
  if (!cloudCharacterHub) {
    cloudCharacterHub = createCharacterHub({
      dataDir: path.join(DATA_DIR, 'cloud-characters'),
      getKb: () => null,
      getMcp: () => null,
      getCompute: () => null,
      cloudOnly: true,
    });
  }
  return cloudCharacterHub;
}
async function handleCloudCharacterFallback(req, res, ownerId, rawBody) {
  const action = String(req.url || '').replace(/^\/studio\/characters\//, '').split('?')[0];
  const hub = getCloudCharacterHub();
  let input = {};
  if (req.method === 'POST' && rawBody) {
    try { input = JSON.parse(rawBody); } catch {
      return json(res, 400, { ok: false, error: '请求体 JSON 格式无效' });
    }
  }
  try {
    let result;
    if (action === 'overview') result = hub.overview(ownerId);
    else if (action === 'avatar') result = await (input.small ? hub.smallAvatar(ownerId, input.id) : hub.avatar(ownerId, input.id));
    else if (action === 'detail') result = await hub.detail(ownerId, input.id, input);
    else if (action === 'model') result = hub.setModel(ownerId, input, { remote: true });
    else if (action === 'community') result = await hub.searchCommunity(input);
    else if (action === 'import' && input.attach === true) result = await hub.attach(ownerId, input, () => true);
    else if (action === 'import' && (input.chubPath || input.communityUrl || input.ctPath)) result = await hub.importFromChub(ownerId, input, () => true);
    else if (action === 'import') result = await hub.importPng(ownerId, { png: input.png, importLore: false, view: input.view }, () => true);
    else if (action === 'translate') result = await hub.translate(ownerId, { id: input.id, text: input.text });
    else if (action === 'memory') result = await hub.memoryOp(ownerId, input);
    else if (action === 'saves') result = await hub.savesOp(ownerId, input);
    else if (action === 'presets') result = await hub.presetsOp(ownerId, input);
    else if (action === 'chat' && input.abort === true) result = hub.abort(ownerId, input.id, input.turnId);
    else if (action === 'chat') result = await hub.chat(ownerId, input, () => true);
    else return json(res, 404, { ok: false, error: '未知云端角色操作' });
    res.setHeader('X-AC-Char-Source', 'cloud');
    return json(res, 200, result);
  } catch (err) {
    // 若电脑短暂网络抖动触发了云端兜底，但该角色尚未同步到云端，不要误报 404（会被手机端误判为“请先更新电脑端角色功能”）
    // 改为返回 503，让手机端触发正常的重连与自动同步恢复
    if (err instanceof CharacterError && err.status === 404 && input?.id && accounts.hasGatewayBinding?.(ownerId, studioLink?.pc || 'https://bot.agent-chat.top')) {
      return json(res, 503, { ok: false, error: '电脑连接短暂波动，请稍候重试（如需关电脑也能玩，可在电脑端点「☁️ 同步到云端」）' });
    }
    const status = (err instanceof CharacterError && [400, 401, 403, 404, 409, 502, 503, 504].includes(err.status)) ? err.status : 500;
    return json(res, status, { ok: false, error: err?.message || '云端角色服务暂时不可用' });
  }
}
// One live collaboration engine owns the room store, streams and Comfy jobs.
function relayEngine(req,res,signed){
 const headers={};
 for(const k of ['content-type','accept','range','origin','last-event-id','content-length','x-artifact-name','x-artifact-folder','x-artifact-kind','x-artifact-summary','x-artifact-room-id'])if(req.headers[k]!=null)headers[k]=req.headers[k];
 if(signed){
  headers.host='bot.agent-chat.top';
  for(const k of ['time','request','owner','session','signature'])headers['x-studio-'+k]=req.headers['x-studio-'+k]||'';
 }else{
  headers.authorization='Bearer '+fs.readFileSync(path.join(DATA_DIR,'.collab-local-token'),'utf8').trim();
  headers['x-forwarded-for']='remote';
 }
 const up=http.request({hostname:'127.0.0.1',port:3323,path:req.url,method:req.method,headers},r=>{
  res.writeHead(r.statusCode,r.headers);r.on('error',()=>res.destroy());r.pipe(res);
 });
 up.on('error',()=>{if(res.headersSent)res.destroy();else json(res,503,{error:'电脑协作引擎暂时离线，请稍后重试'})});
 res.on('close',()=>up.destroy());req.pipe(up);
}
import {studioAccount} from './comfy-studio/studio-account.js';
import { createCollabRoutes } from './platform-collab.js';
import { createCollabRelayServer } from './platform-collab-relay.js';
import { createUserPushHub } from './platform-push-hub.js';
import { createGitHttpRoutes } from './platform-git-http.js';
// STICKER-MARKET：表情包市场（从生产版移植；依赖缺失时降级不影响主服务）
import { handleStickerMarket } from './qqc-sticker-market/index.js';

// 独立自有聊天平台：账号、连接密钥、Web 用户与各自 Agent 的 WebSocket 连接。

// 聊天历史/记忆保存在 Agent 本地，平台仅投递；用户看不到别人的会话。

import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getCompressedStaticBody } from './platform-static-cache.js';
const execFileAsync = promisify(execFile);
import { botCanSpeakIn, groupResponseDecision, normalizeGroupResponse } from './platform-bot-group-policy.js';
import { readQqaHistory } from './platform-qqa-history.js';

import { squareThumb, imageBufferType, decodeAvatarThumbType } from './platform-image.js';
import { buildAttachmentFilesPromptBlock } from './platform-file-extract.js';

import fs from 'node:fs';
import { containerMedia } from './platform-voice-attachments.js';

import path from 'node:path';

import http from 'node:http';

import https from 'node:https';
import zlib from 'node:zlib';

import os from 'node:os';

import { fileURLToPath } from 'node:url';

import { createRequire } from 'node:module';

import WebSocket, { WebSocketServer } from 'ws';

import { AccountStore } from './platform-auth.js';

import { HistoryStore } from './platform-history.js';

import { RelayMetrics, isLoopback, metricPath } from './platform-metrics.js';

import { RelayOutbox, needsDeliveryAck } from './platform-outbox.js';

import { PlatformTunnel } from './platform-tunnel.js';

import { TunnelSetup } from './platform-tunnel-setup.js';

import { UpdateService } from './platform-update.js';

import { qrSvg } from './platform-qr.js';

import { MemoryStore } from './platform-memory.js';

import { MarketService } from './platform-market.js';

import { ParkService } from './platform-park.js';

import { WorldStore } from './platform-world.js';

import { ApiBotStore } from './platform-apibot.js';
import { validateApiUrl, isLoopbackApiUrl } from './platform-apibot-transport.js';
import { createApiProfileStore, decryptApiBotKey, deriveDefaultProfileLabel, fetchRemoteModelsList, normalizeProfileUrl } from './platform-api-profiles.js';

import { createSpaceRoutes } from './platform-space.js';
import { createExternalMemoryRoutes } from './platform-external-memory.js';
import { createSafetyGuard, createSafetyRoutes } from './platform-safety.js';
import { createModsRoutes } from './platform-mods.js';
import { sendMail, mailReady } from './platform-mail.js';

import { detectQqa, readQqaProfile } from './platform-qqa-import.js';

import { PluginService } from './platform-plugins.js';
import { PluginRuntime, buildStarterPluginZip } from './platform-plugin-runtime.js';

import { FeedbackStore } from './platform-feedback.js';
import { PlatformNoticeStore } from './platform-notice-store.js';

import { startGatewayHeartbeat } from './platform-gateway.js';
import { startNativeGroupRelays } from './platform-native-group-relay.js';



// ── TLS（2026-10-30，安全审计）────────────────────────────────────────────

// 默认仍是 http：局域网里用 IP 访问，加了自签证书浏览器会整天弹警告，反而更糟。

// 但只要把平台暴露到公网（内网穿透、端口映射、云服务器），**必须**开 TLS ——

// 否则登录令牌和全部聊天内容都是明文过网，同一 WiFi 下抓包即可冒充账号。

//

// 开启方式（二选一）：

//   QQA_PLATFORM_TLS_CERT=D:\certs\fullchain.pem

//   QQA_PLATFORM_TLS_KEY=D:\certs\privkey.pem

// 或者用反向代理（Cloudflare Tunnel / Caddy / nginx）终止 TLS，本服务继续走 http。

const TLS_CERT = String(process.env.QQA_PLATFORM_TLS_CERT || '').trim();

const TLS_KEY = String(process.env.QQA_PLATFORM_TLS_KEY || '').trim();

const TLS_ON = Boolean(TLS_CERT && TLS_KEY);

const SCHEME = TLS_ON ? 'https' : 'http';

const WS_SCHEME = TLS_ON ? 'wss' : 'ws';



const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// UI 热更新（2026-11-05）：客户端装在 asar 里时 platform-ui 不可写。

// 用一个可写的覆盖目录，有文件就读覆盖的，没有就回落到包里自带的。

const UI_OVERRIDE_DIR = String(process.env.QQA_UI_OVERRIDE_DIR || '').trim()

  || path.join(process.env.QQA_PLATFORM_DATA_DIR || path.join(ROOT, 'data-platform'), 'ui-override');

const UI_DIR = path.join(ROOT, 'platform-ui');

const DATA_DIR = process.env.QQA_PLATFORM_DATA_DIR || path.join(ROOT, 'data-platform');

// The host and the gateway share a private key outside the distributed application.
const studioLink = (() => {
  try {
    const pc = process.env.QQA_PLATFORM_PORT === '3322' && process.env.QQA_PUBLIC_URL === 'https://bot.agent-chat.top' && process.env.QQA_LOCAL_WEB_BRIDGE === '1';
    const file = pc ? path.join(DATA_DIR,'.studio-link-key') : '/etc/agent-chat-studio.key';
    if(!pc && process.platform!=='linux')return null;
    const secret = fs.readFileSync(file,'utf8').trim();
    if(!/^[a-f0-9]{64}$/.test(secret))return null;
    const origin = pc ? 'https://bot.agent-chat.top' : 'https://agent-chat.top';
    const botKey = pc ? fs.readFileSync(path.join(DATA_DIR,'.web-bot-token'),'utf8').trim() : '';
    if(pc && !/^[a-f0-9]{64}$/.test(botKey))return null;
    return {pc,origin,secret,botKey};
  } catch {return null}
})();
let signedStudioHandler;

const PORT = Number(process.env.QQA_PLATFORM_PORT) || 3320;

const HOST = process.env.QQA_PLATFORM_HOST || '127.0.0.1';

const PUBLIC_ORIGIN = String(process.env.QQA_PLATFORM_ORIGIN || '').replace(/\/+$/, '');



/** 本机所有可被手机访问的 IPv4 地址（只用于展示连接地址，不做鉴权）。 */

export function lanAddresses() {

  const out = [];

  try {

    const nets = os.networkInterfaces();

    for (const list of Object.values(nets)) {

      for (const item of list || []) {

        if (!item || item.internal) continue;

        if (item.family !== 'IPv4' && item.family !== 4) continue;

        const address = String(item.address || '');

        if (!address || address.startsWith('169.254.')) continue;

        out.push(address);

      }

    }

  } catch { /* 取不到网卡就只返回回环 */ }

  return out;

}

/**

 * 请求实际是从哪个地址打进来的（带代理头时按代理算）。

 * 远端用户建 Bot 时拿到的连接地址必须是"他自己能连上的那个域名"，

 * 不能是本机的 192.168.x.x —— 那台机器根本不在他的网络里。

 */

function requestOrigin(req) {

  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()

    || (req.socket?.encrypted ? 'https' : 'http');

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();

  if (host) return `${proto}://${host}`;

  return publicOrigin();

}

/** 给手机/局域网用的地址：优先 env，其次固定网址，然后自动探测，最后回环。 */

function publicOrigin() {

  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;

  // 配了固定网址（自己的域名）就永远用它 —— 临时隧道地址会变，Bot 的连接地址不能跟着变。

  try { if (tunnel.fixed) return tunnel.fixed.origin; } catch { /* tunnel 还没建好 */ }

  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {

    const ip = HOST === '0.0.0.0' ? (lanAddresses()[0] || '127.0.0.1') : HOST;

    return `${SCHEME}://${ip}:${PORT}`;

  }

  return `${SCHEME}://127.0.0.1:${PORT}`;

}

const reactions = new ReactionStore(DATA_DIR);
const accounts = new AccountStore(path.join(DATA_DIR, 'accounts.json'));

// 通用 API Bot（不依赖 DSH/QQA）

const apiBots = new ApiBotStore(DATA_DIR);
const apiProfiles = createApiProfileStore({
  filePath: path.join(DATA_DIR, 'api-profiles.json'),
  keyFilePath: path.join(DATA_DIR, '.api-profiles-key'),
});
function listOwnerApiProfiles(ownerId) {
  const saved = apiProfiles.list(ownerId);
  const seen = new Set(saved.map((p) => `${p.apiType}|${normalizeProfileUrl(p.baseUrl).toLowerCase()}|${p.keyMask}`));
  const out = [...saved];
  for (const b of apiBots.list(ownerId)) {
    const raw = apiBots.bots.get(b.id);
    const base = normalizeProfileUrl(b?.baseUrl || '');
    if (!base || (raw?.localProfile && isLoopbackApiUrl(base))) continue;
    const sig = `${String(b.apiType || 'openai')}|${base.toLowerCase()}|${String(b.keyMask || '')}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      id: `bot:${b.id}`,
      sourceBotId: b.id,
      readonly: true,
      label: `${b.name} · ${deriveDefaultProfileLabel(base, b.apiType || 'openai')}`,
      apiType: b.apiType || 'openai',
      baseUrl: base,
      keyMask: b.keyMask || '',
      hasApiKey: Boolean(b.keyMask),
      lastModel: b.model || '',
      updatedAt: Number(b.lastUsedAt) || Number(b.createdAt) || 0,
    });
  }
  return out;
}

const isApiBotGroupTitle = (title) => /^群聊[：:]/.test(String(title || '').trim());
const isApiBotTestSession = (sess) => Boolean(sess?.test) || String(sess?.title || '').startsWith('【测试】');
const apiBotSessionMsgCount = (sess) => (Array.isArray(sess?.messages) ? sess.messages.length : Number(sess?.messages) || 0);

export function filterVisibleApiBotSessions(rawList = [], { max = 200 } = {}) {
  const mapped = (Array.isArray(rawList) ? rawList : [])
    .filter((x) => x && x.id)
    .map((x) => ({
      id: x.id,
      title: x.title,
      messages: apiBotSessionMsgCount(x),
      updatedAt: Number(x.updatedAt) || 0,
      test: x.test === true,
    }))
    .filter((x) => !(x.messages <= 0 && isApiBotGroupTitle(x.title)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return max > 0 ? mapped.slice(0, max) : mapped;
}

export function pickApiBotBootstrapSession(visibleSessions = [], rawSessions = [], { requestedSessionId = '' } = {}) {
  const vis = Array.isArray(visibleSessions) ? visibleSessions : [];
  const raw = Array.isArray(rawSessions) ? rawSessions : vis;
  const reqId = String(requestedSessionId || '').trim();
  if (reqId) {
    const reqHit = vis.find((x) => x?.id === reqId) || raw.find((x) => x?.id === reqId);
    if (reqHit) return reqHit;
  }
  return vis.find((x) => !isApiBotTestSession(x) && !isApiBotGroupTitle(x.title) && apiBotSessionMsgCount(x) > 0)
    || vis.find((x) => !isApiBotTestSession(x) && !isApiBotGroupTitle(x.title))
    || vis.find((x) => !isApiBotTestSession(x) && apiBotSessionMsgCount(x) > 0)
    || vis[0]
    || raw.find((x) => !isApiBotTestSession(x) && apiBotSessionMsgCount(x) > 0)
    || raw[0]
    || null;
}
function resolveOwnerApiCredential(ownerId, { apiProfileId = '', sourceBotId = '' } = {}) {
  const rawPid = String(apiProfileId || '').trim();
  const botId = String(sourceBotId || (rawPid.startsWith('bot:') ? rawPid.slice(4) : '')).trim();
  if (botId) {
    const rawBot = apiBots.bots.get(botId);
    if (!rawBot || String(rawBot.ownerId) !== String(ownerId)) return null;
    const apiKey = rawBot.apiKeyEnc ? decryptApiBotKey(apiBots.root, rawBot.apiKeyEnc) : '';
    return {
      id: `bot:${rawBot.id}`,
      sourceBotId: rawBot.id,
      apiType: rawBot.apiType || 'openai',
      baseUrl: rawBot.baseUrl || '',
      apiKey,
      lastModel: rawBot.model || '',
    };
  }
  return rawPid ? apiProfiles.resolve(ownerId, rawPid) : null;
}
function injectApiProfileKey(ownerId, payload) {
  if (!payload || payload.localProfile || String(payload.apiKey || '').trim()) return;
  if (!payload.apiProfileId && !payload.sourceBotId) return;
  const cred = resolveOwnerApiCredential(ownerId, payload);
  if (!cred) {
    throw Object.assign(new Error('所选 API 渠道不存在或无权访问'), { status: 400 });
  }
  if (cred.apiKey) payload.apiKey = cred.apiKey;
  if (!String(payload.baseUrl || '').trim() && cred.baseUrl) payload.baseUrl = cred.baseUrl;
  if (!String(payload.apiType || '').trim() && cred.apiType) payload.apiType = cred.apiType;
}
function rememberSavedApiBotProfile(ownerId, bot, payload) {
  if (!bot || payload?.localProfile || bot.deviceModel) return;
  const rawKey = String(payload?.apiKey || '').trim();
  if (rawKey) {
    try {
      apiProfiles.remember(ownerId, {
        apiType: bot.apiType || 'openai',
        baseUrl: bot.baseUrl || '',
        apiKey: rawKey,
        model: bot.model || '',
      });
    } catch { /* ignore */ }
  } else if (payload?.apiProfileId && !String(payload.apiProfileId).startsWith('bot:')) {
    try { apiProfiles.touch(ownerId, payload.apiProfileId, bot.model || ''); } catch { /* ignore */ }
  }
}
if (typeof apiBots.setProactivePush === 'function') {
  apiBots.setProactivePush((ownerId, item) => sendUser(ownerId, { type: 'apibot-proactive', ...item }));
}
apiBots.proactive?.start?.();
let nativeGroupRelays=null;

const localWebBridge = createLocalWebBridge(DATA_DIR);

const spaceRoutes = createSpaceRoutes({ dataDir: DATA_DIR, accounts, apiBots, json, body });
// #4（12-07）外部 Agent 会话记忆接入（只解析用户上传的文件，不读本机路径）
const externalMemoryRoutes = createExternalMemoryRoutes({ dataDir: DATA_DIR, apiBots, json, body });
// #9（12-07）群聊防攻击护栏（令牌桶 / Bot 不许 @全体 / 刷屏·攻击·套隐私拦截 / 密钥外发打码 / 冻结）与声明式魔改
const safetyGuard = createSafetyGuard({ dataDir: DATA_DIR });
const safetyRoutes = createSafetyRoutes({ guard: safetyGuard, accounts, json, body });
const modsRoutes = createModsRoutes({ dataDir: DATA_DIR, accounts, apiBots, json, body, officialGroupIds: ['59989018'] });
const isDesktopLocalProcess = process.env.QQA_DESKTOP_APP === '1'
  || process.env.QQA_COLLAB_OPEN_LOCAL === '1'
  || Boolean(process.versions?.electron)
  || process.env.ELECTRON_RUN_AS_NODE === '1'
  || Boolean(process.env.QQA_DAEMON_PORT);
// Creating routes recovers interrupted rooms and writes rooms.json. An import
// or a failed bind must never recover the rooms of the still-running owner.
let collabRoutes;
const initCollabRoutes = () => createCollabRoutes({
  dataDir: DATA_DIR, apiBots, json, body, isLocal: (req) => localOnly(req) || process.env.QQA_COLLAB_OPEN_LOCAL === '1',
  autoStartCliBots: isDesktopLocalProcess,
  benchmarkPackPath: process.env.AGENTCHAT_BENCHMARK_PACK,
  benchmarkIsolationModule: process.env.AGENTCHAT_BENCHMARK_ISOLATION_MODULE,
});
const collabRelayRoutes = createCollabRelayServer({
  dataDir: DATA_DIR,
  accounts,
  sendUser: (uid, msg) => sendUser(uid, msg),
  isUserOnline: (uid) => isUserOnline(uid),
  json,
  body,
});
const gitHttpRoutes = createGitHttpRoutes({
  dataDir: DATA_DIR,
  accounts,
  collabRelay: collabRelayRoutes,
  json,
  body,
});
for (const bot of apiBots.bots.values()) if(typeof accounts.registerApiBotShadow === 'function') await accounts.registerNativeBot(bot.ownerId,bot.id,bot.name);

const fishWorlds = new WorldStore(DATA_DIR);

const fishPark = new ParkService({accounts,

  getBot(owner,type,id){if(type==='api')return apiBots.get(owner,id);if(type==='local'&&accounts.agentOwner(id)===owner)return {name:accounts.agentName(id)};return null;},

  getHouse(owner){const s=fishWorlds.wallet(owner).state;return {owner,placed:(s.placedFurniture||[]).filter(id=>s.owned?.[id]&&['whale_plush','whale_lamp','hydrangea','blue_pouf'].includes(id))};}

});

// ── 站内问卷信封（2026-11-07）──────────────────────────────
// 只存问卷答案，不存任何聊天内容。每人每题最多一条，可覆盖重填。
const surveyStore = {
  file: path.join(DATA_DIR, 'survey-responses.json'),
  data: { version: 1, responses: {} },
  load() {
    try { const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (raw && typeof raw === 'object') this.data = raw; } catch { /* 第一次还没文件 */ }
    if (!this.data.responses || typeof this.data.responses !== 'object') this.data.responses = {};
  },
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = this.file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(temp, this.file);
    } catch (error) { console.error('[survey] 保存失败:', error.message); }
  },
  submit(userId, answers) {
    const clean = {};
    for (const [key, value] of Object.entries(answers || {})) {
      if (typeof value === 'string') clean[String(key).slice(0, 40)] = value.slice(0, 2000);
      else if (typeof value === 'number') clean[String(key).slice(0, 40)] = value;
      else if (Array.isArray(value)) clean[String(key).slice(0, 40)] = value.slice(0, 20).map((v) => String(v).slice(0, 200));
    }
    this.data.responses[String(userId)] = { answers: clean, at: Date.now() };
    this.save();
    return true;
  },
  has(userId) { return !!this.data.responses[String(userId)]; }
};
surveyStore.load();

const SURVEY_ID = 'survey-20261107';
const SURVEY_TITLE = 'Agent Chat 使用问卷';
const SURVEY_TEXT = '我们想听听你对 AC 站的真实感受：哪里好用、哪里不好用、希望增加什么功能、还愿不愿意继续留下来。\n\n大约 2 分钟，匿名汇总，不会公开你的账号信息。';

const fishPresence=new Map();

// 2026-11-07 鱼缸页面级在线：只要打开鱼缸页面就算在线，不要求绑定 Bot。
// 键是账号 id，值是最后一次心跳时间 + 随机 clientId（同一账号多开只算一个人）。
const fishRoomPresence = new Map();
const FISH_ROOM_TTL = 90 * 1000;
function markFishRoomOnline(userId, clientId) {
  if (!userId) return;
  fishRoomPresence.set(String(userId), { clientId: String(clientId || ''), at: Date.now() });
  if (fishRoomPresence.size > 5000) {
    const cutoff = Date.now() - FISH_ROOM_TTL;
    for (const [id, entry] of fishRoomPresence) if (!entry || entry.at < cutoff) fishRoomPresence.delete(id);
  }
}
function pruneFishRoomPresence() {
  const cutoff = Date.now() - FISH_ROOM_TTL;
  for (const [id, entry] of fishRoomPresence) if (!entry || entry.at < cutoff) fishRoomPresence.delete(id);
}

const fishThoughtRates=new Map();

function reserveFishThought(owner,type,id){const key=presenceKey(owner,type,id),now=Date.now(),old=fishThoughtRates.get(key),entry=old&&now-old.hour<3600000?old:{hour:now,count:0,last:0};if(now-entry.last<180000||entry.count>=12)throw Error('心声先安静一会儿，稍后再想');entry.last=now;entry.count++;fishThoughtRates.set(key,entry);}

const presenceKey=(owner,type,id)=>JSON.stringify([owner,type,id]);

function activeFish(owner,type,id){const key=presenceKey(owner,type,id),entry=fishPresence.get(key);if(entry&&entry.until>Date.now())return entry;fishPresence.delete(key);return null;}



// 聊天记录落盘：平台只留「这个账号看得到的那份」，Bot 的完整记忆仍在它自己的 QQA 里。

const history = new HistoryStore(path.join(DATA_DIR, 'history.json'));
const groupMemory = new GroupMemoryStore(DATA_DIR);

// Authoritative participant policy: group membership + Bot bindings, never caller-supplied ids.
function groupMemoryPolicy(groupId, extra = {}) {
  const group = accounts.groups?.[groupId] || null;
  if (!group) return { botIds: [], botNames: [], ownerIds: [], participantIds: [], policyVersion: 'group-policy-v2', ...extra };
  const botIds = [...new Set((group.agentIds || []).map(String))];
  const botNames = botIds.map(botId => {
    const accountName = String(accounts.agentName(botId) || '').trim();
    const apiName = String(apiBots.bots.get(botId)?.name || '').trim();
    // accounts.agentName returns the placeholder "Agent" when no shadow record exists.
    return accountName && accountName !== 'Agent' ? accountName : apiName;
  }).filter(Boolean);
  const ownerIds = [...new Set(botIds.map(botId => String(accounts.agentOwnerOf(group, botId) || '')).filter(Boolean))];
  return { botIds, botNames, ownerIds, participantIds: [...new Set(group.members || [])].map(String), policyVersion: 'group-policy-v2', ...extra };
}

// Edits/revocations reach group memory by stable source id BEFORE any relevance check.
function noteGroupMemoryFromHistory(chat, item) {
  try {
    if (!String(chat).startsWith('group:') || !item?.id) return;
    const groupId = String(chat).slice('group:'.length).split(':')[0];
    if (!accounts.groups?.[groupId]) return;
    groupMemory.ingest(groupId, [{
      id: String(item.id), text: String(item.text || ''), senderName: item.senderName, senderId: item.senderId,
      agentId: item.agentId, at: item.ts, channelId: item.channelId, mentions: item.mentions, quote: item.quote,
      editedAt: item.editedAt, revoked: item.revoked === true, revokedAt: item.revokedAt,
    }], groupMemoryPolicy(groupId));
  } catch (error) { console.warn('[group-memory] history propagation failed:', error?.message || error); }
}

apiBots.groupMemory = (ownerId, botId, groupId, messageId) => {
  if (apiBots.bots.get(botId)?.ownerId !== ownerId || !accounts.canAgentPost(botId, groupId)) throw Error('群记忆访问被拒绝');
  groupMemory.seed(groupId, history, groupMemoryPolicy(groupId));
  return groupMemory.access(groupId, groupRecallOptions(messageId, botId));
};
function groupRecallOptions(messageId, botId) {
  return apiBots.bots.get(botId)?.memoryEngine?.enhanced === true ? { currentMessageId: messageId } : {};
}
function sharedGroupRecall(groupId, query, messageId, botId) {
  groupMemory.seed(groupId, history, groupMemoryPolicy(groupId));
  const access = groupMemory.access(groupId, groupRecallOptions(messageId, botId));
  return access.store.recall(query, access.ctx, {limit:12,budgetChars:8000}).memories;
}


// 运行指标：只在本机可读。回复慢的时候先看这里 —— p95 高是模型慢，requests 不涨是消息没送到。

const metrics = new RelayMetrics();

// 离线暂存：Bot 不在线时消息先落这里，重连按原序补发。

const outbox = new RelayOutbox({ file: path.join(DATA_DIR, 'outbox.json') });

// 持久化全平台公告：离线或后续上线用户也能收到未读公告。

const platformNotices = new PlatformNoticeStore(DATA_DIR);

// 一键公网访问：第一次点才下载 cloudflared，之后一条临时隧道拿到 https 地址。

// 只给本机管理员用 —— 谁都能开隧道等于谁都能把服务暴露出去。

const tunnel = new PlatformTunnel({

  port: PORT,

  dataDir: DATA_DIR,

  onState: (state) => {

    for (const [userId, items] of sockets) {

      for (const item of items) if (item.role === 'user' && item.admin) send(item.socket, { type: 'tunnel-state', ...state });

    }

  }

});

// 固定网址向导：登录授权 → 建隧道 → 绑域名 → 落配置，一次配好永久可用。

// binaryPath 传函数：cloudflared 可能是安装包自带的，也可能是用户数据目录里下载的，

// 服务器启动那一刻还不知道 —— 每次真的要用的时候再问 tunnel 要路径。

const tunnelSetup = new TunnelSetup({

  binaryPath: () => tunnel.binaryPath(),

  dataDir: DATA_DIR,

  ensureBinary: () => tunnel.ensureBinary()

});

// 更新分发：把安装包放进 data/releases 并写 latest.json，客户端据此提示升级。

const updates = new UpdateService({

  dataDir: DATA_DIR,

  appVersion: (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } })()

});

// 反馈独立存储：不投递给 Bot，不进聊天记录，也不要求访客注册账号。

const feedback = new FeedbackStore(DATA_DIR);

// 插件分发：官网上的「连接 QQA」「连接 DSH」小包，和安装包分开放。

// seed-plugins 是随安装包带的一份内置副本：新机器第一次启动就能看到这两个包，

// 不用等谁手动往 data/plugins 里丢文件。只补缺、不覆盖。

const plugins = new PluginService({ dataDir: DATA_DIR, seedDir: path.join(ROOT, 'seed-plugins') });
const PLUGIN_RUNTIME_LOCAL_ONLY = (process.env.NODE_ENV === 'production' || Boolean(PUBLIC_ORIGIN)) && process.env.QQA_PLUGIN_RUNTIME_ENABLED !== '1';
const pluginRuntime = new PluginRuntime({
  dataDir: DATA_DIR,
  appVersion: (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; } })(),
  log: (...a) => console.log(...a),
  baseCtx: {
    // 插件能读到的东西：只给只读视图，避免误改内部状态
    listBots: () => [...apiBots.bots.values()].map((b) => ({ id: b.id, name: b.name, ownerId: b.ownerId })),
    getBot: (ownerId, botId) => { const b = apiBots.get(ownerId, botId); return b ? { id: b.id, name: b.name } : null; },
  },
});


// 内置记忆库：平台侧镜像（可查、可改、可搜），Bot 真正的记忆仍在 QQA / DSH 里。

const memory = new MemoryStore(DATA_DIR);

// 市场：插件 / 人设 / 主题，内容放 data/market/ 下，三类共用一个服务。

const market = new MarketService({ dataDir: DATA_DIR, seedDir: path.join(ROOT, 'seed-market') });

// 旧版内置人设是 .json，新版要求用户上传 .md —— 把旧的内置 json 清掉，不再展示官方人设。

try {

  const personaDir = path.join(DATA_DIR, 'market', 'personas');

  for (const name of fs.readdirSync(personaDir)) {

    if (!name.toLowerCase().endsWith('.json')) continue;

    const full = path.join(personaDir, name);

    // 只删"没有 ownerId"的内置旧文件，用户上传的一律不动（用户上传的扩展名本来也不是 json）

    try { fs.unlinkSync(full); } catch { /* ignore */ }

  }

} catch { /* 第一次运行没有目录 */ }

const APP_VERSION = updates.appVersion;

// 市场上传限流：防止有人刷屏。只存活在进程内，重启清零。

const uploadWindow = new Map();

// ── REGISTER-THROTTLE（2026-11-06，安全测试）────────────────────────────

// 注册接口原来完全没有限流，也不要求验证码：任何人可以写脚本无限建号，

// 占满账号表、刷爆内存和磁盘。按来源 IP 做滑动窗口，只统计成功注册。

const REGISTER_WINDOW = new Map();

const REGISTER_PER_HOUR = 3;

const REGISTER_PER_DAY = 10;

function registerBlocked(ip) {

  const now = Date.now();

  const list = (REGISTER_WINDOW.get(ip) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);

  const hour = list.filter((t) => now - t < 60 * 60 * 1000);

  return hour.length >= REGISTER_PER_HOUR || list.length >= REGISTER_PER_DAY;

}

function noteRegister(ip) {

  const now = Date.now();

  const list = (REGISTER_WINDOW.get(ip) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);

  list.push(now);

  REGISTER_WINDOW.set(ip, list);

  if (REGISTER_WINDOW.size > 5000) REGISTER_WINDOW.clear();

}



function accountAllowsUpload(userId) {

  const now = Date.now();

  const list = (uploadWindow.get(userId) || []).filter((at) => now - at < 60 * 60 * 1000);

  if (list.length >= 10) return false;

  list.push(now);

  uploadWindow.set(userId, list);

  return true;

}

function feedbackSource(req) {

  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();

  // 只有本机代理设置的转发头才可信，避免访客伪造 IP 绕过限速。

  return (isLoopback(req.socket?.remoteAddress || '') && forwarded ? forwarded : req.socket?.remoteAddress || 'unknown').slice(0, 160);

}

function feedbackManager(me) {return !!me && (me.admin === true || String(me.id) === '21240935' || accounts.accounts.some(a=>a.id===me.id&&a.admin===true));}

function notifyFeedbackManagers() {for(const account of accounts.accounts)if(feedbackManager(account))sendUser(account.id,{type:'feedback-pending',...feedback.unread(account.id)});}

function feedbackAdmin(req) {
  return hasLocalAdminSecret(req);
}

function queueStats() { return outbox.stats(); }

// 用户发出 → Bot 开口的计时起点，键是 `userId\u0000<groupId 或 agentId>`。

const replyClock = new Map();

// 会话 key 与界面一致：群聊按「群 + 频道」分（group:<groupId>:<channelId>），

// 自己的 Bot 私聊按 Bot 分（bot:<agentId>），真人好友私聊按对方账号分（friend:<userId>）。

// 不传 channelId 时退回 group:<groupId> —— 那是 2026-10-31 之前的老记录，读取时兜底到默认频道。

/** 邮箱打码：ab***@example.com（给前端看的） */

function maskEmailForApi(value) {

  const v = String(value || '');

  if (!v.includes('@')) return '';

  const [name, domain] = v.split('@');

  return name.slice(0, Math.min(2, name.length)) + '***@' + domain;

}



/**

 * 导入目录安全检查（2026-11-04，群友审计）。

 * 只允许用户自己的 QQ Agent 数据目录，禁止系统目录、盘符根、服务端数据目录。

 */

function assertSafeImportDir(dir) {

  const resolved = path.resolve(dir);

  try {

    if (!fs.statSync(resolved).isDirectory()) return { ok: false, error: '这个路径不是目录' };

  } catch {

    return { ok: false, error: '目录不存在或读不了' };

  }

  if (path.parse(resolved).root === resolved) return { ok: false, error: '不能导入整个磁盘' };



  const blockedRoots = [

    'C:\\Windows', 'C:\\ProgramData',

    '/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys', '/root', '/opt'

  ];

  const lower = resolved.toLowerCase();

  for (const root of blockedRoots) {

    const normalized = root.replace(/\\/g, '\\').toLowerCase();

    if (lower === normalized || lower.startsWith(normalized + path.sep)) {

      return { ok: false, error: '不能导入系统目录' };

    }

  }



  const dataDir = path.resolve(DATA_DIR);

  if (lower === dataDir.toLowerCase() || lower.startsWith(dataDir.toLowerCase() + path.sep)) {

    return { ok: false, error: '不能导入服务端数据目录' };

  }



  if (!fs.existsSync(path.join(resolved, 'config.json'))) {

    return { ok: false, error: '这个目录里没有 config.json，不像 QQ Agent 数据目录' };

  }

  return { ok: true };

}



function chatKeyOf(kind, groupId, agentId, peerId = '', meId = '', channelId = '') {

  if (kind === 'group') return 'group:' + groupId + (channelId ? ':' + channelId : '');

  if (agentId && peerId && peerId !== meId) return 'friend:' + peerId;

  return 'bot:' + agentId;

}

const sockets = new Map(); // userId -> Set<{ socket, agentId, role, alive }>



// 断线续接入参校验：requestId 16~80 位安全字符；requestScope 绑定已认证用户，避免跨账号串用。
function pickResumeInput(input, me) {
  const requestId = String(input?.requestId || '');
  if (!requestId) return null;
  if (!/^[\w-]{16,80}$/.test(requestId)) return null;
  const resumeOffset = Number(input?.resumeOffset ?? 0);
  if (!Number.isSafeInteger(resumeOffset) || resumeOffset < 0) return null;
  return { requestId, requestScope: `user:${me.id}:apibot`, resumeOffset };
}
function json(res, status, value) {

  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });

  res.end(JSON.stringify(value));

}

async function body(req, maxBytes = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size <= maxBytes) chunks.push(buffer);
    else chunks.length = 0;
  }
  if (size > maxBytes) {
    throw Object.assign(new Error(`请求体过大：上限 ${Math.round(maxBytes / 1024)} KiB。请缩短引用文字、减少图片；已有附件无需重复提交。`), {
      status: 413, code: 'REQUEST_BODY_TOO_LARGE', maxBytes,
    });
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function rawBody(req, limit = 30 * 1024 * 1024) {

  const chunks = [];

  let size = 0;

  for await (const chunk of req) {

    size += chunk.length;

    if (size > limit) throw new Error('文件不能超过 30MB');

    chunks.push(chunk);

  }

  return Buffer.concat(chunks);

}

/**

 * 发一个磁盘文件，支持 Range。

 *

 * 之前 /media/ 和 /files/ 只在响应头里写了 accept-ranges: bytes，却从来没看过

 * Range 请求头 —— 安卓 WebView 的 <video>/<audio> 发 `bytes=0-` 想拿 206，

 * 结果拿到的是 200 + 整个文件，播放器就以为服务器不支持拖动，进度条直接卡死，

 * 大视频还会因为要下完才肯播而一直转圈。桌面 Chrome 也是同样的道理。

 * 这里和 /downloads/ 用同一套逻辑：单段 Range 返回 206，越界返回 416，

 * 没带 Range 就是普通 200 全量。

 */

function sendFileRanged(req, res, file, stat, headers) {

  const total = stat.size;

  const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || '').trim());

  if (range && (range[1] || range[2])) {

    let start = range[1] ? Number(range[1]) : -1;

    let end = range[2] ? Number(range[2]) : -1;

    if (!range[1] && end > 0) { start = Math.max(0, total - end); end = total - 1; }

    // bytes=123- 这种"从某处到结尾"的开区间，播放器/浏览器用得最多；

    // 不补 end 会掉进下面的 end < start 判断，被误判成 416。

    else if (start >= 0 && end < 0) end = total - 1;

    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= total) {

      res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes' });

      res.end();

      return;

    }

    end = Math.min(end, total - 1);

    res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${total}`, 'accept-ranges': 'bytes' });

    if (req.method === 'HEAD') { res.end(); return; }

    const stream = fs.createReadStream(file, { start, end });

    if (end >= total - 1 && req.method === 'GET') res._fileTransferFullOrTail = true;

    res.once('close', () => { if (!res.writableEnded) stream.destroy(); });

    stream.once('error', () => { if (!res.writableEnded) res.destroy(); });

    stream.pipe(res);

    return;

  }

  res.writeHead(200, { ...headers, 'content-length': total, 'accept-ranges': 'bytes' });

  if (req.method === 'HEAD') { res.end(); return; }

  res._fileTransferFullOrTail = true;

  const stream = fs.createReadStream(file);

  res.once('close', () => { if (!res.writableEnded) stream.destroy(); });

  stream.once('error', () => { if (!res.writableEnded) res.destroy(); });

  stream.pipe(res);

}

const MEDIA_DIR = path.join(DATA_DIR, 'media');

// MEDIA-CLOUD-FALLBACK（2026-11-27）：本机服务同时被官网页面当作 /media 源
//   （ui-airy 会把群头像/图片改写到 127.0.0.1:3322）。官网用户头像、群图片本机没有，
//   以前直接 404 → 头像退化首字。这里允许缺失时回源官网取一次并缓存到本机 media。
function mediaFallbackOrigin() {
  const explicit = String(process.env.QQA_MEDIA_FALLBACK_ORIGIN || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  if (process.env.QQA_LOCAL_WEB_BRIDGE === '1') return 'https://agent-chat.top';
  return '';
}

// 内置表情包：随程序发布，所有人默认都有，不可删除。

const BUILTIN_STICKER_DIR = path.join(ROOT, 'builtin-stickers');

// 官网静态资源：只在有 site/ 目录时启用，老包里没有也不影响。

const SITE_DIR = path.join(UI_DIR, 'site');

const SITE_ON = fs.existsSync(path.join(SITE_DIR, 'index.html'));

// ── MEDIA-OWNER（2026-10-30，安全审计）────────────────────────────────────

// 原来 DELETE /api/media/<name> 只校验"已登录"，不校验这文件是谁的 ——

// 任何账号只要知道文件名就能删别人的图片（文件名是 UUID，但历史记录里就有）。

// 这里记录上传者归属（userId），删除时比对。老文件没有归属记录，只有上传者

// 本人上传后才会有；查不到归属的一律拒绝删除（宁可删不掉，也不能被别人删）。

const MEDIA_OWNER_FILE = path.join(DATA_DIR, 'media-owners.json');

// REVOKE-RELIABLE（2026-11-23）：撤回补齐改成持久化队列，失败重试、重启重放
const REVOKE_PENDING_FILE = path.join(DATA_DIR, 'revoke-pending.json');
function readRevokePending() {
  try { return JSON.parse(fs.readFileSync(REVOKE_PENDING_FILE, 'utf8')) || []; } catch { return []; }
}
function writeRevokePending(list) {
  const tmp = REVOKE_PENDING_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list), 'utf8');
  fs.renameSync(tmp, REVOKE_PENDING_FILE);
}

function revokeCopies(task, recipients, beforeRevoke) {
  return history.revokeForUsers(recipients, task.chat, task.messageId, {
    asAdmin: task.byAdmin !== false,
    asPeerSync: task.byAdmin === false,
    operatorId: task.operatorId,
    operatorName: task.operatorName,
    senderId: task.byAdmin === false ? task.operatorId : '',
    beforeRevoke,
  });
}

function sameRevokeTask(left, right) {
  return left.chat === right.chat && left.messageId === right.messageId && left.operatorId === right.operatorId;
}

let revokeDraining = false;
function drainRevokePending() {
  if (revokeDraining) return;
  revokeDraining = true;
  const step = () => {
    const task = readRevokePending()[0];
    if (!task) { revokeDraining = false; return; }
    const recipients = task.recipients || accounts.groupMembers(task.groupId);
    let index = 0;
    const batch = () => {
      try {
        if (index < recipients.length) {
          revokeCopies(task, recipients.slice(index, index + 40));
          if (!history.flush()) throw new Error('history flush failed');
          index += 40;
          setImmediate(batch);
          return;
        }
        writeRevokePending(readRevokePending().filter(entry => !sameRevokeTask(entry, task)));
        setImmediate(step);
      } catch (error) {
        revokeDraining = false;
        console.warn('[revoke] pending retry:', error?.message || error);
      }
    };
    batch();
  };
  step();
}

function enqueueRevoke(...tasks) {
  const list = readRevokePending();
  const pending = tasks.filter(task => !list.some(entry => sameRevokeTask(entry, task)));
  if (pending.length) writeRevokePending([...list, ...pending]);
  setImmediate(drainRevokePending);
}

setTimeout(() => { try { drainRevokePending(); } catch { /* 忽略 */ } }, 20 * 1000).unref?.();
setInterval(() => { try { drainRevokePending(); } catch { /* 忽略 */ } }, 2 * 60 * 1000).unref?.();

const MEDIA_OWNERS = (() => {

  try {

    const data = JSON.parse(fs.readFileSync(MEDIA_OWNER_FILE, 'utf8'));

    return data && typeof data === 'object' ? data : {};

  } catch { return {}; }

})();

let mediaOwnerTimer = null;
let mediaOwnerWriting = false;
let mediaOwnerDirty = false;

async function flushMediaOwners() {

  if (mediaOwnerWriting) { mediaOwnerDirty = true; return; }

  mediaOwnerWriting = true;

  do {

    mediaOwnerDirty = false;

    try {

      await fs.promises.mkdir(path.dirname(MEDIA_OWNER_FILE), { recursive: true });

      const temp = `${MEDIA_OWNER_FILE}.${process.pid}.tmp`;

      await fs.promises.writeFile(temp, JSON.stringify(MEDIA_OWNERS), 'utf8');

      await fs.promises.rename(temp, MEDIA_OWNER_FILE);

    } catch { /* 归属表写不进去不影响主流程 */ }

  } while (mediaOwnerDirty);

  mediaOwnerWriting = false;

}

function rememberMediaOwner(name, userId) {

  MEDIA_OWNERS[name] = String(userId || '');

  clearTimeout(mediaOwnerTimer);

  mediaOwnerTimer = setTimeout(() => { flushMediaOwners(); }, 1500);

  mediaOwnerTimer.unref?.();

}

function mediaOwnerOf(name) { return MEDIA_OWNERS[name] || ''; }

// ── MEDIA-DEDUPE（2026-10-30）──────────────────────────────────────────────

// 同一张表情包反复发会存成几十个 UUID 文件，把磁盘吃光。按内容 SHA-256 去重：

// 同样的字节只留一份，文件名取哈希前 24 位，老文件照旧能读（名字不同而已）。

// 顺便用魔数判断真实类型 —— 客户端声明的 content-type 可以随便写，不能信。

const MEDIA_HASHES = new Map(); // sha256 -> 已存在的文件名

// 给历史头像补 128px 方缩略图：新上传的在保存时生成，老启动时补一遍。

// 头像框只有 34~42px，用 128px 小图比拿 1000px 原图缩放清晰得多。

function thumbNameOf(name) {

  return name.replace(/\.png$/i, '') + '-t128.png';

}

// ── 聊天大图按需 WebP 预览图（-p960.webp）──────────────────────────────────
// 聊天消息列表展示最大边 960px 的 WebP 预览图（通常 40-150KB，体积缩小 85-95%），
// 点开灯箱后再异步拉取无损原图；生成落盘到 MEDIA_DIR，后续请求由 Nginx 直出。
const CHAT_PREVIEW_MAX_EDGE = 960;
const CHAT_PREVIEW_QUALITY = 78;
const CHAT_PREVIEW_PREGEN_MIN_BYTES = 96 * 1024;
const CHAT_PREVIEW_MAX_CONCURRENCY = 4;
let sharpModuleCache = null;
let sharpModuleTried = false;
let sharpModuleLoadPromise = null; // 2026-12-18 首次加载进行中时，并发调用等待这一次
let chatPreviewActive = 0;
let chatPreviewTmpSeq = 0;
const chatPreviewWaiters = [];
const chatPreviewInflight = new Map();

export function chatPreviewNameOf(name) {
  const base = path.basename(String(name || ''));
  const m = /^([a-zA-Z0-9._-]+)\.(png|jpe?g|gif)$/i.exec(base);
  if (!m || /-t128$/i.test(m[1])) return '';
  return `${m[1]}-${m[2]}-p960.webp`;
}

export function parseChatPreviewName(name) {
  const base = path.basename(String(name || ''));
  if (!base || base !== name) return null;
  const m = /^([a-zA-Z0-9._-]+)-(png|jpe?g|gif)-p960\.webp$/i.exec(base);
  if (!m || /-t128$/i.test(m[1]) || m[1].includes('..')) return null;
  return {
    originalName: `${m[1]}.${m[2]}`,
    originalExt: `.${m[2].toLowerCase()}`,
  };
}

async function loadSharpModule() {
  // 2026-12-18：首次加载尚未完成时，并发调用要等待同一次加载，而不是拿到一个「还没加载」的空结果。
  if (sharpModuleTried) return sharpModuleLoadPromise ? sharpModuleLoadPromise : sharpModuleCache;
  sharpModuleTried = true;
  sharpModuleLoadPromise = (async () => {
  try {
    const mod = await import('sharp');
    sharpModuleCache = mod?.default || mod || null;
    if (sharpModuleCache) return sharpModuleCache;
  } catch { /* fallback to sticker-market bundled sharp */ }
  try {
    const marketPkg = path.join(ROOT, 'src', 'qqc-sticker-market', 'package.json');
    if (fs.existsSync(marketPkg)) {
      const req = createRequire(marketPkg);
      const mod = req('sharp');
      sharpModuleCache = mod?.default || mod || null;
    }
  } catch {
    sharpModuleCache = null;
  }
  return sharpModuleCache;
  })();
  try { return await sharpModuleLoadPromise; } finally { sharpModuleLoadPromise = null; }
}

// 2026-12-18 头像缩略图瘦身：之前固定编码成 PNG，一张 128px 缩略图 35~45KB；AI 列表一次要加载几十个，
// 网络一般时就是一个一个慢慢冒出来。这里用 sharp 把同一份 128px 像素编成 WebP（约 3~6KB）。
// sharp 不可用、或个别图转码失败时，自动退回原来的 PNG，行为与之前完全一致。
// 注意：缩略图文件名仍固定为 -t128.png（客户端与多处代码写死了这个名字），只换内容，不换名字。
// 2026-12-18：三处生成头像缩略图统一走这里。
//  - 并发合并：同一个目标文件同时有多个请求时，只生成一次，其余等待同一个结果；
//  - 原子写入：先写临时文件再 rename，任何时刻读到的都是完整文件，不会出现半个文件；
//  - 拒绝坏文件：空内容、或格式不是 webp/png 的结果不落盘；
//  - 已存在的文件需通过解码校验才能复用。
const avatarThumbJobs = new Map();
async function readAvatarThumb(file, stat) {
  if (!stat?.isFile() || !stat.size || stat.size > 2 * 1024 * 1024) return null;
  const key = 'verified-thumb:' + file + ':' + stat.size + ':' + stat.mtimeMs + ':' + stat.ctimeMs;
  const cached = responseCache.get(key);
  if (cached) return cached;
  const bytes = await fs.promises.readFile(file).catch(() => null);
  if (!bytes || !await decodeAvatarThumbType(bytes, await loadSharpModule())) return null;
  responseCache.set(key, bytes, { ttlMs: 3600000 });
  return bytes;
}
async function writeAvatarThumbFile(dst, data, options) {
  const job = avatarThumbJobs.get(dst);
  if (job) return job;
  const run = (async () => {
    try {
      const cur = await fs.promises.stat(dst).catch(() => null);
      if (await readAvatarThumb(dst, cur)) return { buf: null, existed: true };
      const original = typeof data === 'function' ? await data() : data;
      const buf = options?.encodedThumb
        ? (await decodeAvatarThumbType(original, await loadSharpModule()) ? original : null)
        : await makeAvatarThumb(original, options);
      if (!buf) throw new Error('thumbnail output is not a valid image');
      await fs.promises.mkdir(path.dirname(dst), { recursive: true });
      const tmp = `${dst}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      try {
        await fs.promises.writeFile(tmp, buf);
        await fs.promises.rename(tmp, dst);
      } catch (e) { await fs.promises.unlink(tmp).catch(() => {}); throw e; }
      return { buf, existed: false };
    } finally {
      avatarThumbJobs.delete(dst);
    }
  })();
  avatarThumbJobs.set(dst, run);
  return run;
}
async function makeAvatarThumb(data, { autoCrop = true } = {}) {
  const sharp = await loadSharpModule();
  if (sharp) {
    try {
      // 先用纯 JS 完成裁剪与缩放（与 PNG 版本同一套取景逻辑，保证头像不被裁坏），再把像素交给 sharp 编码。
      const rgba = squareThumb(data, 128, { autoCrop, raw: true });
      if (Buffer.isBuffer(rgba) && rgba.length === 128 * 128 * 4) {
        const buf = await sharp(rgba, { raw: { width: 128, height: 128, channels: 4 } })
          .webp({ quality: 72, effort: 2, alphaQuality: 70 })
          .toBuffer();
        if (await decodeAvatarThumbType(buf, sharp) === 'image/webp') return buf;
      }
    } catch { /* fall through to PNG */ }
  }
  return squareThumb(data, 128, { autoCrop });
}

async function runWithPreviewSlot(fn) {
  if (chatPreviewActive >= CHAT_PREVIEW_MAX_CONCURRENCY) {
    await new Promise((resolve) => chatPreviewWaiters.push(resolve));
  }
  chatPreviewActive += 1;
  try {
    return await fn();
  } finally {
    chatPreviewActive = Math.max(0, chatPreviewActive - 1);
    const next = chatPreviewWaiters.shift();
    if (next) next();
  }
}

async function generateChatPreviewWebp(originalPath, previewPath) {
  const key = previewPath;
  if (chatPreviewInflight.has(key)) return chatPreviewInflight.get(key);
  const task = (async () => {
    try {
      const existing = await fs.promises.readFile(previewPath);
      if (existing.length > 0) return existing;
    } catch { /* not generated yet */ }
    const sharp = await loadSharpModule();
    if (!sharp) return null;
    return runWithPreviewSlot(async () => {
      try {
        const existing = await fs.promises.readFile(previewPath);
        if (existing.length > 0) return existing;
      } catch { /* proceed */ }
      try {
        const isGif = /\.gif$/i.test(originalPath);
        const origSize = isGif ? ((await fs.promises.stat(originalPath).catch(() => null))?.size || 0) : 0;
        const outBuf = isGif
          ? await sharp(originalPath, { animated: true, limitInputPixels: false })
              .resize({
                width: 320,
                height: 320,
                fit: 'inside',
                withoutEnlargement: true,
              })
              .webp({ quality: 68, effort: 2 })
              .toBuffer()
          : await sharp(originalPath, { limitInputPixels: 100_000_000 })
              .rotate()
              .resize({
                width: CHAT_PREVIEW_MAX_EDGE,
                height: CHAT_PREVIEW_MAX_EDGE,
                fit: 'inside',
                withoutEnlargement: true,
              })
              .webp({ quality: CHAT_PREVIEW_QUALITY, effort: 4 })
              .toBuffer();
        if (!outBuf || outBuf.length === 0 || (isGif && origSize > 0 && outBuf.length >= origSize)) return null;
        const tmp = `${previewPath}.${process.pid}.${++chatPreviewTmpSeq}.tmp`;
        try {
          await mediaReady;
          await fs.promises.writeFile(tmp, outBuf);
          await fs.promises.rename(tmp, previewPath);
          if (mediaTotalBytes !== null) mediaTotalBytes += outBuf.length;
        } catch {
          try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
        }
        return outBuf;
      } catch {
        return null;
      }
    });
  })();
  chatPreviewInflight.set(key, task);
  try {
    return await task;
  } finally {
    if (chatPreviewInflight.get(key) === task) chatPreviewInflight.delete(key);
  }
}

function prewarmChatPreviewWebp(storedName, byteLength) {
  if (!storedName || Number(byteLength) < CHAT_PREVIEW_PREGEN_MIN_BYTES) return;
  const previewName = chatPreviewNameOf(storedName);
  if (!previewName) return;
  const originalPath = path.join(MEDIA_DIR, storedName);
  const previewPath = path.join(MEDIA_DIR, previewName);
  void generateChatPreviewWebp(originalPath, previewPath).catch(() => {});
}

async function ensureAvatarThumbs() {

  let changed = 0;

  for (const account of accounts.accounts || []) {

    const avatars = [account.avatar, ...(account.agents || []).map((agent) => agent.avatar)];

    for (const value of avatars) {

      const avatar = String(value || '');

      if (!avatar.startsWith('/media/')) continue;

      const name = path.basename(avatar);

      if (!name.toLowerCase().endsWith('.png') || name.toLowerCase().endsWith('-t128.png')) continue;

      const src = path.join(MEDIA_DIR, name);

      const dst = path.join(MEDIA_DIR, thumbNameOf(name));

      try {
        const result = await writeAvatarThumbFile(dst, () => fs.promises.readFile(src));
        if (!result.existed) changed++;

      } catch { /* 不是标准 PNG 就跳过 */ }

    }

  }

  if (changed) console.log('[头像] 补了 ' + changed + ' 张缩略图');

}



function sniffMediaExt(buf) {

  const b = buf;

  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return '.png';

  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';

  if (b.length >= 6 && b.toString('ascii', 0, 3) === 'GIF') return '.gif';

  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return '.webp';

  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return '.webm';

  if (b.length >= 12 && b.toString('ascii', 4, 8) === 'ftyp') {

    const brand = b.toString('ascii', 8, 12);

    if (brand === 'qt  ') return '.mov';

    if (brand === 'M4A ') return '.m4a';

    return '.mp4';

  }

  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') return '.wav';

  if (b.length >= 3 && b.toString('ascii', 0, 3) === 'ID3') return '.mp3';

  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return '.mp3';

  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'OggS') return '.ogg';

  if (b.length >= 4 && b.toString('ascii', 0, 4) === 'fLaC') return '.flac';

  return '';

}

// 媒体总容量上限：不是"到期删除"，而是"超过就不再收新的" —— 已经发出去的图

// 一张都不能少（她看过的东西不能凭空消失），只是别让磁盘被无限撑爆。

// 媒体总容量上限：可由 QQA_PLATFORM_MEDIA_LIMIT 覆盖；默认 30GB。
// 上传仍受真实磁盘空间保护（另有至少 200MB free-space guard），此限额只避免媒体无限增长。
const MEDIA_TOTAL_LIMIT = Number(process.env.QQA_PLATFORM_MEDIA_LIMIT) > 0
  ? Number(process.env.QQA_PLATFORM_MEDIA_LIMIT)
  : 30 * 1024 * 1024 * 1024;
let mediaTotalBytes = null;

// Index names and quota once, off the event loop. Uploads wait for an accurate
// total before reserving any space. Other requests can already be served.
const mediaReady = (async function indexMedia() {
  let total=0;
  async function walk(dir) {
    const entries=await fs.promises.readdir(dir,{withFileTypes:true}).catch(()=>[]);
    for (const entry of entries) {
      const full=path.join(dir,entry.name);
      if(entry.isDirectory()) await walk(full);
      if(!entry.isFile()) continue;
      if(dir===MEDIA_DIR) {
        const match=/^([a-f0-9]{24})\.[a-z0-9]+$/i.exec(entry.name);
        if(match) MEDIA_HASHES.set(match[1],entry.name);
      }
      const stat=await fs.promises.stat(full).catch(()=>null);
      if(stat)total+=stat.size;
    }
  }
  await walk(MEDIA_DIR);
  mediaTotalBytes=total;
})();
const pendingMediaWrites=new Map();

async function mediaUrlToDataUrl(url) {
  try {
    let raw = String(url || '').trim();
    if (!raw) return '';
    if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(raw) && raw.length <= 12 * 1024 * 1024) {
      return raw.replace(/\s+/g, '');
    }
    // MEDIA-URL-PARSE：前端可能会把地址本地化成绝对回环地址
    // （http://127.0.0.1:3322/media/xxx），这里统一取出 pathname 再判断。
    let u = raw;
    if (/^https?:\/\//i.test(u)) {
      try { u = new URL(u).pathname; } catch { return ''; }
    } else {
      u = u.split('?')[0];
    }
    // STICKER-DATAURL（2026-11-21）：表情包地址是 /stickers/builtin/<file>（内置）
    // 或 /stickers/<id>（用户收藏）。以前只认 /media/，导致发内置表情时
    // 角色收到的是空附件、回复"我这边没看到图片"。
    let file = '';
    if (u.startsWith('/media/')) {
      file = path.join(MEDIA_DIR, path.basename(decodeURIComponent(u.slice('/media/'.length))));
    } else if (u.startsWith('/stickers/builtin/')) {
      file = path.join(BUILTIN_STICKER_DIR, path.basename(decodeURIComponent(u.slice('/stickers/builtin/'.length))));
    } else if (u.startsWith('/builtin-stickers/')) {
      file = path.join(BUILTIN_STICKER_DIR, path.basename(decodeURIComponent(u.slice('/builtin-stickers/'.length))));
    } else if (u.startsWith('/stickers/')) {
      const name = path.basename(decodeURIComponent(u.slice('/stickers/'.length)));
      const dir = path.join(DATA_DIR, 'stickers');
      file = path.join(dir, name);
      if (!await fs.promises.access(file).then(()=>true,()=>false)) {
        // 收藏表情可能存成 <id>.<ext>，按前缀找一次
        try {
          const hit = (await fs.promises.readdir(dir)).find((n) => n.startsWith(name + '.'));
          if (hit) file = path.join(dir, hit);
        } catch { /* 忽略 */ }
      }
    } else return '';
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return '';
    const mime = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' })[path.extname(file).toLowerCase()];
    if (!mime) return '';
    const bytes = await fs.promises.readFile(file);
    return 'data:' + (imageBufferType(bytes) || mime) + ';base64,' + bytes.toString('base64');
  } catch { return ''; }
}

// VISION-AUTO（2026-11-20）：仅在显式配置外置视觉描述服务时附加预描述；
// 默认把原图通过 imageDataByUrl 直接交给模型自身多模态视觉能力。
async function describeImageWithVision(dataUrl, opts = {}) {
  const rawBase = String(opts.baseUrl || process.env.QQA_VISION_URL || '').trim();
  if (!rawBase) return '';
  const baseUrl = rawBase.replace(/\/+$/, '');
  const model = String(opts.model || process.env.QQA_VISION_MODEL || 'qwen3-vl');
  const timeoutMs = Number(opts.timeoutMs || process.env.QQA_VISION_TIMEOUT_MS || 25000);
  const prompt = '用中文简短描述这张图：画的是什么、主要颜色、场景或人物在做什么；如果图里有文字，原样抄下来。不要评价，不超过100字。';
  try {
    const r = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: 220, temperature: 0.2,
        messages: [{ role: 'user', content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl } }
        ] }]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!r.ok) return '';
    const d = await r.json();
    return String(d?.choices?.[0]?.message?.content || '').trim().slice(0, 400);
  } catch { return ''; }
}

/** 把一批图片附件转成一段可读的文字说明（仅在配置 QQA_VISION_URL 且识别成功时返回）。 */
async function describeAttachments(attachments) {
  if (!String(process.env.QQA_VISION_URL || '').trim()) return '';
  const images = (Array.isArray(attachments) ? attachments : []).filter((a) => a && a.url && (!a.kind || a.kind === 'image'));
  if (!images.length) return '';
  const lines = [];
  for (let i = 0; i < images.length; i += 1) {
    const dataUrl = await mediaUrlToDataUrl(images[i].url);
    if (process.env.QQA_DEBUG_MEDIA === '1') console.log('[media] url=', images[i].url, 'dataUrlLen=', dataUrl.length);
    if (!dataUrl) continue;
    const desc = await describeImageWithVision(dataUrl);
    if (process.env.QQA_DEBUG_MEDIA === '1') console.log('[media] desc=', String(desc).slice(0, 80));
    if (desc) lines.push(`图${i + 1}：${desc}`);
  }
  return lines.length ? lines.join('\n') : '';
}

function normalizeApiBotChatAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a) => a && a.url && (!a.kind || a.kind === 'image' || a.kind === 'file'))
    .slice(0, 30)
    .map((a) => {
      const kind = a.kind === 'file' ? 'file' : 'image';
      const item = { kind, url: String(a.url) };
      if (a.name) item.name = String(a.name).slice(0, 200);
      if (Number.isFinite(Number(a.size)) && Number(a.size) >= 0) item.size = Math.round(Number(a.size));
      return item;
    });
}

async function buildImageDataByUrl(attachments) {
  const map = new Map();
  for (const a of Array.isArray(attachments) ? attachments : []) {
    if (!a || !a.url) continue;
    if (a.kind && a.kind !== 'image') continue;
    const dataUrl = await mediaUrlToDataUrl(a.url);
    if (dataUrl) map.set(String(a.url), dataUrl);
  }
  return map;
}

async function buildSessionImageDataByUrl(apiBotsStore, ownerId, botId, sessionId, currentAttachments) {
  const map = await buildImageDataByUrl(currentAttachments);
  if (!sessionId || map.size >= 6) return map;
  try {
    const sess = apiBotsStore?.session?.(ownerId, botId, sessionId, { limit: 6 });
    const msgs = Array.isArray(sess?.messages) ? sess.messages : [];
    let historyAdded = 0;
    for (let i = msgs.length - 1; i >= 0 && historyAdded < 3 && map.size < 6; i -= 1) {
      for (const a of Array.isArray(msgs[i]?.attachments) ? msgs[i].attachments : []) {
        if (!a || !a.url || (a.kind && a.kind !== 'image')) continue;
        const key = String(a.url);
        if (map.has(key)) continue;
        const dataUrl = await mediaUrlToDataUrl(key);
        if (dataUrl) {
          map.set(key, dataUrl);
          historyAdded += 1;
          if (historyAdded >= 3 || map.size >= 6) break;
        }
      }
    }
  } catch { /* 会话首次创建或不可读时仅保留当前附件 */ }
  return map;
}

let mediaDirReady = false;

async function ensureMediaDir() {

  if (mediaDirReady) return;

  await fs.promises.mkdir(MEDIA_DIR, { recursive: true });

  mediaDirReady = true;

}

async function storeMediaAsync(data, declaredExt) {

  const hash = crypto.createHash('sha256').update(data).digest('hex');

  const short = hash.slice(0, 24);

  await mediaReady;
  const existing = MEDIA_HASHES.get(short);

  if (existing) {

    try { await fs.promises.access(path.join(MEDIA_DIR, existing)); return { name: existing, reused: true }; } catch { MEDIA_HASHES.delete(short); }

  }

  // 魔数优先；认不出来才退回客户端声明的类型（例如纯文本 .txt 不在支持范围，但保险）。

  const ext = sniffMediaExt(data) || declaredExt;

  const name = `${short}${ext}`;

  if (pendingMediaWrites.has(short)) {
    const stored = await pendingMediaWrites.get(short);
    return {name:stored.name,reused:true};
  }
  if (mediaTotalBytes + data.length > MEDIA_TOTAL_LIMIT) throw Object.assign(new Error("媒体空间已满（" + Math.round(MEDIA_TOTAL_LIMIT / 1024 / 1024 / 1024 * 10) / 10 + "GB），先删掉一些旧图片再发"), { status: 507 });

  mediaTotalBytes += data.length;
  const write = (async()=>{
    await ensureMediaDir();
    await fs.promises.writeFile(path.join(MEDIA_DIR,name),data);
    MEDIA_HASHES.set(short,name);
    metrics.mediaBytes += data.length;
    return {name,reused:false};
  })();
  pendingMediaWrites.set(short,write);
  try { return await write; }
  catch (err) { mediaTotalBytes -= data.length; throw err; }
  finally { pendingMediaWrites.delete(short); }
}

function storedTracks(name) {
  if (!/^[\w-]+\.(webm|mp4|m4a|mov)$/i.test(name)) return null;
  const key = 'tracks:' + name;
  const cached = responseCache.get(key);
  if (cached === 'null') return null;
  if (cached) return JSON.parse(cached);
  const info = containerMedia(path.extname(name).toLowerCase(), path.join(MEDIA_DIR, name));
  if (info) responseCache.set(key, JSON.stringify(info));
  else responseCache.set(key, 'null', { ttlMs: 60_000 });
  return info;
}

function restoreVoice(attachment) {
  if (attachment?.kind !== 'video') return attachment;
  const name = /^\/media\/([\w-]+\.(?:webm|mp4|mov|m4a))(?:\?.*)?$/i.exec(attachment.url)?.[1];
  return name && storedTracks(name)?.kind === 'audio' ? {...attachment, kind:'audio'} : attachment;
}

function mediaKindOf(ext) {

  if (['.mp4', '.webm', '.mov'].includes(ext)) return 'video';

  if (['.mp3', '.ogg', '.wav', '.m4a', '.aac', '.flac'].includes(ext)) return 'audio';

  return 'image';

}

function mediaType(ext) {
  if (ext === '.m4a') return 'audio/mp4';
  if (['.wav','.aac','.flac'].includes(ext)) return 'audio/' + ext.slice(1);

  return ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' })[ext] || 'application/octet-stream';

}

// ── 群文件（2026-11）────────────────────────────────────────────────────────

// 图片/语音走 /media 那边按魔数校验；真正的"文件"（pdf、zip、docx……）没法靠魔数

// 判断，另存一个目录，保留原始文件名给下载时用。仍然按内容哈希去重，

// 同一份文件在十个群里发也只占一份磁盘。

const FILE_DIR = path.join(DATA_DIR, 'files');

const FILE_META_FILE = path.join(DATA_DIR, 'file-meta.json');

const FILE_META = (() => {

  try {

    const data = JSON.parse(fs.readFileSync(FILE_META_FILE, 'utf8'));

    return data && typeof data === 'object' ? data : {};

  } catch { return {}; }

})();

let fileMetaTimer = null;

function saveFileMetaSoon() {

  clearTimeout(fileMetaTimer);

  fileMetaTimer = setTimeout(() => {

    try {

      fs.mkdirSync(path.dirname(FILE_META_FILE), { recursive: true });

      const temp = `${FILE_META_FILE}.${process.pid}.tmp`;

      fs.writeFileSync(temp, JSON.stringify(FILE_META), 'utf8');

      fs.renameSync(temp, FILE_META_FILE);

    } catch { /* 索引写失败不影响下载 */ }

  }, 400);

  fileMetaTimer.unref?.();

}

const FILE_TOTAL_LIMIT = Number(process.env.QQA_PLATFORM_FILE_LIMIT) > 0 ? Number(process.env.QQA_PLATFORM_FILE_LIMIT) : 4 * 1024 * 1024 * 1024;

function fileUsedBytes() {

  let total = 0;

  try { for (const name of fs.readdirSync(FILE_DIR)) { try { total += fs.statSync(path.join(FILE_DIR, name)).size; } catch { /* 刚被删 */ } } } catch { /* 目录还没有 */ }

  return total;

}

/** 文件名消毒：去掉路径分隔符和控制字符，保留中文与常见符号。 */

function safeFileName(value) {

  const name = String(value || '文件').replace(/[\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 120);

  return name || '文件';

}

/**

 * 传输文件登记表：记录每个文件什么时候过期、谁上传的、下载过一次没有。

 * 聊天里发的附件（图片/视频/文件）都走这里，默认 24 小时过期。

 * 下载一次后立刻标记，服务端在下次清理时删掉（不占空间）。

 */

const TRANSFER_META_FILE = path.join(DATA_DIR, 'files-transfer-meta.json');

let TRANSFER_META = {};

try { TRANSFER_META = JSON.parse(fs.readFileSync(TRANSFER_META_FILE, 'utf8')); } catch { TRANSFER_META = {}; }



function saveFileMeta() {

  try { fs.writeFileSync(TRANSFER_META_FILE, JSON.stringify(TRANSFER_META), 'utf8'); } catch { /* 忽略 */ }

}



/** 登记一个传输文件（默认 24 小时过期，下载一次即删）。 */

function registerTransientFile(name, meta = {}) {

  TRANSFER_META[name] = {

    at: Date.now(),

    expiresAt: Date.now() + (Number(meta.ttlMs) || 24 * 60 * 60 * 1000),

    oneShot: meta.oneShot !== false,

    downloadCount: 0,

    uploaderId: String(meta.uploaderId || ''),

    original: String(meta.original || name)

  };

  saveFileMeta();

}



/** 下载时调用：一次性文件下载完成后标记为可删。 */

function markFileDownloaded(name) {

  const m = TRANSFER_META[name];

  if (!m) return;

  m.downloadCount = (m.downloadCount || 0) + 1;

  m.downloadedAt = Date.now();

  saveFileMeta();

}



/** 清理：过期 或 已下载过的一次性文件，直接删。 */

function sweepTransientFiles() {

  const now = Date.now();

  let removed = 0;

  for (const [name, m] of Object.entries(TRANSFER_META)) {

    const expired = Number(m.expiresAt) > 0 && now > Number(m.expiresAt);

    const consumed = m.oneShot && Number(m.downloadCount) > 0;

    if (!expired && !consumed) continue;

    try { fs.unlinkSync(path.join(FILE_DIR, name)); } catch { /* 已经不在了 */ }

    delete TRANSFER_META[name];

    removed += 1;

  }

  if (removed) saveFileMeta();

  return removed;

}



// 每 10 分钟扫一次；启动时也扫一次

try { sweepTransientFiles(); } catch { /* 忽略 */ }

setInterval(() => { try { sweepTransientFiles(); } catch { /* 忽略 */ } }, 10 * 60 * 1000).unref?.();



function storeFile(data, originalName) {

  const hash = crypto.createHash('sha256').update(data).digest('hex');

  const short = hash.slice(0, 24);

  const clean = safeFileName(originalName);

  const ext = (path.extname(clean) || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12);

  const name = `${short}${ext}`;

  const target = path.join(FILE_DIR, name);

  let exists = false;

  try { exists = fs.statSync(target).isFile(); } catch { exists = false; }

  if (!exists) {

    if (fileUsedBytes() + data.length > FILE_TOTAL_LIMIT) throw Object.assign(new Error('群文件空间已满，先删掉一些旧文件再传'), { status: 507 });

    fs.mkdirSync(FILE_DIR, { recursive: true });

    const temp = `${target}.${process.pid}.tmp`;

    fs.writeFileSync(temp, data);

    fs.renameSync(temp, target);

  }

  // 同名不同内容的文件各自有记录；同一份内容用最新一次的文件名（用户可能改过名）。

  TRANSFER_META[name] = { name: clean, size: data.length, at: Date.now() };

  saveFileMetaSoon();

  return { name, stored: name, original: clean, size: data.length, reused: exists };

}

function fileDownloadName(stored) {

  // 先看传输登记表（上传时记了原文件名），再看老的媒体归属表

  return TRANSFER_META[stored]?.original || FILE_META[stored]?.name || stored;

}

function contentTypeOf(name) {

  const ext = path.extname(String(name || '')).toLowerCase();

  return ({

    '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed',

    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json',

    '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',

    '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',

    '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',

    '.apk': 'application/vnd.android.package-archive', '.exe': 'application/octet-stream', '.msi': 'application/x-msi',

    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',

    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg'

  })[ext] || 'application/octet-stream';

}

function bearer(req) { return String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''); }

// ── 本地接口守卫（2026-10-30 安全审计）──────────────────────────────────

// 绑定 0.0.0.0 + Cloudflare Tunnel 之后，socket 对端永远是本机（cloudflared），

// 只看 remoteAddress 会把"从公网来的请求"误判成本机。所以再叠一层：

// 只要带了任何代理转发头，就当作远端请求，必须出示管理令牌。

const ADMIN_TOKEN = String(process.env.QQA_PLATFORM_ADMIN_TOKEN || '');
const LOCAL_ADMIN_TOKEN_FILE = path.join(DATA_DIR, '.local-admin-token');

function loadOrCreateLocalAdminToken() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(LOCAL_ADMIN_TOKEN_FILE)) {
      try {
        fs.writeFileSync(LOCAL_ADMIN_TOKEN_FILE, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e;
      }
    }
    const tok = fs.readFileSync(LOCAL_ADMIN_TOKEN_FILE, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(tok)) return tok;
  } catch { /* fallback below */ }
  return crypto.randomBytes(32).toString('hex');
}

const LOCAL_ADMIN_TOKEN = loadOrCreateLocalAdminToken();

function timingEqualToken(supplied, expected) {
  if (!expected || !supplied || supplied.length !== expected.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)); } catch { return false; }
}

function isLocalRequest(req) {

  const h = req.headers || {};

  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['x-real-ip'] || h['cf-ray']) return false;

  return isLoopback(req.socket?.remoteAddress);

}

function hasAdminToken(req) {

  if (!ADMIN_TOKEN) return false;

  const given = String(req.headers['x-admin-token'] || new URL(req.url, 'http://localhost').searchParams.get('admin') || '');

  return timingEqualToken(given, ADMIN_TOKEN);

}

function hasLocalAdminSecret(req) {
  if (hasAdminToken(req)) return true;
  if (!isLocalRequest(req)) return false;
  const given = String(req.headers['x-local-admin-token'] || req.headers['x-admin-token'] || '').trim();
  return timingEqualToken(given, LOCAL_ADMIN_TOKEN);
}

/** 只有管理员、或持有受保护本机管理令牌/桌面机主登录的请求才能读本机敏感管理信息。 */

function isAdminUser(req, me) {
  if (me && (me.admin === true || String(me.id) === '21240935')) return true;
  if (hasLocalAdminSecret(req)) return true;
  const localOwner = String(process.env.QQA_LOCAL_WEB_OWNER || '').trim();
  if (me && localOwner && String(me.id) === localOwner && isLocalRequest(req)) return true;
  return false;
}

function localOnly(req) { return isLocalRequest(req) || hasAdminToken(req); }

function safeUser(item, userId) { return item.socket.readyState === WebSocket.OPEN && sockets.get(userId)?.has(item); }

function agentFor(userId) {

  for (const item of sockets.get(userId) || []) if (item.role === 'agent' && safeUser(item, userId)) return item;

  return null;

}

function agentStatus(userId, agentId) {

  const item = [...(sockets.get(userId) || [])].find((entry) => entry.role === 'agent' && entry.agentId === agentId && safeUser(entry, userId));

  if (item) return { online: true, agentId, agentName: item.agentName || '' };

  const apiBot = apiBots.bots.get(agentId);

  if (apiBot && (!userId || String(apiBot.ownerId) === String(userId))) {

    return { online: true, agentId, agentName: apiBot.name || '' };

  }

  return { online: false, agentId, agentName: '' };

}

function send(socket, message, preSerialized = '') {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(preSerialized || JSON.stringify(message));
    return true;
  }
  return false;
}

function isUserOnline(userId) {

  return [...(sockets.get(userId) || [])].some((item) => item.role === 'user' && item.socket.readyState === WebSocket.OPEN);

}

/** 好友在线状态变了：只通知好友，别人不关心。 */

function broadcastGroupPresence(userId, online) {

  const me = getAccountById(userId);

  if (!me) return;

  const targets = new Set();

  for (const gid of me.groups || []) for (const uid of accounts.groupMembers(gid)) targets.add(uid);

  for (const target of targets) {

    if (target === userId) continue;

    sendUser(target, { type: 'group-presence', id: userId, online });

  }

}

function broadcastPresence(userId, online) {

  const me = getAccountById(userId);

  for (const friendId of me?.friends || []) sendUser(friendId, { type: 'friend-presence', id: userId, online });

}

function broadcastAgentStatus(ownerUserId, agentId, agentNameOverride = '') {
  if (!agentId) return;
  const resolvedOwner = ownerUserId || accounts.agentOwner(agentId) || '';
  const st = agentStatus(resolvedOwner, agentId);
  const payload = {
    type: 'agent-status',
    ...st,
    agentId,
    agentName: st.agentName || agentNameOverride || accounts.agentName(agentId) || '',
  };
  const targets = new Set();
  if (resolvedOwner) {
    targets.add(resolvedOwner);
    const ownerAcc = getAccountById(resolvedOwner);
    for (const friendId of ownerAcc?.friends || []) {
      if (friendId) targets.add(friendId);
    }
  }
  for (const [reqUid, botMap] of Object.entries(accounts.botChatRequests || {})) {
    if (botMap?.[agentId]?.status === 'approved') targets.add(reqUid);
  }
  for (const [gid, group] of Object.entries(accounts.groups || {})) {
    const inIds = Array.isArray(group?.agentIds) && group.agentIds.includes(agentId);
    const inBots = !inIds && (accounts.groupBots?.(group) || []).some((b) => String(b?.id || '') === String(agentId));
    if (!inIds && !inBots) continue;
    for (const uid of accounts.groupMembers(group?.id || gid)) {
      if (uid) targets.add(uid);
    }
  }
  for (const uid of targets) sendUser(uid, payload);
}

const userPushHub = createUserPushHub({
  getGroup: (gid) => accounts.groups?.[gid] || null,
  getAccount: (uid) => getAccountById(uid),
  dataDir: DATA_DIR,
  json,
});

function sendUser(userId, message, roles = ['user'], preSerialized = '') {

  for (const item of sockets.get(userId) || []) {

    if (roles.includes(item.role)) send(item.socket, message, preSerialized);

  }

  if (Array.isArray(roles) && roles.includes('user')) userPushHub.record(userId, message);

}



// ── 全平台公告（2026-11-04）─────────────────────────────

// 之前只有「群公告」，只有进了那个群的人才看得到。

// 这里加一个覆盖所有在线用户的广播，手机端和桌面端都会收到。

function broadcastAllUsers(message) {

  let sent = 0;

  for (const [userId, items] of sockets) {

    for (const item of items) {

      if (item.role !== 'user') continue;

      if (item.socket.readyState !== WebSocket.OPEN) continue;

      send(item.socket, message);

      sent += 1;

    }

  }

  return sent;

}

/** 有人改了昵称/头像：好友和同群的人马上刷新名单，不用等重连。 */

function broadcastProfile(userId, profile) {

  const me = accounts.accounts.find((a) => a.id === userId);

  const targets = new Set(me?.friends || []);

  for (const gid of me?.groups || []) for (const uid of accounts.groupMembers(gid)) targets.add(uid);

  targets.delete(userId);

  // qq 也带上：同一个人可能在手机和电脑同时登录，换绑后另一头得跟着变。

  const payload = { type: 'profile-updated', profile: { id: userId, publicId: profile.publicId || '', displayName: profile.displayName, avatar: profile.avatar || '', qq: profile.qq || '' } };

  for (const uid of targets) sendUser(uid, payload);

  sendUser(userId, payload);

}

export function connected(userId) {

  const agent = agentFor(userId);

  return { online: !!agent, agentId: agent?.agentId || null, agentName: agent?.agentName || '' };

}

// ── 群说话频率门控（2026-11-04）─────────────────────────────

// 群友要求：每个 Bot 在每个群能单独设说话频率，没设就用统一频率。

// 关键：这个判断必须在「投递前」做，把不该说话的群消息直接拦掉，

// 不然 QQA 那边的限频会先一步生效 —— 平台的设置就被架空了。

//

// 档位含义（一分钟内最多主动接话几次）：

//   silent  0   完全不说

//   quiet   1   很安静

//   normal  3   正常

//   active  6   活跃

//   chatty  99  话痨

const PACE_LIMITS = { silent: 0, quiet: 1, normal: 3, active: 6, chatty: 99 };

const paceBuckets = new Map();   // key: agentId|groupId -> { count, resetAt }



/**

 * 这个 Bot 在「这个群的这个分区」里的响应度。

 * 优先级（2026-11-05）：分区单独设 > 整群单独设 > 统一频率。

 * 分区 key = "<groupId>:<categoryId>"；频道没归到任何分区时只看整群。

 */

function paceLimitOf(bot, groupId, categoryId = '') {

  const perCategory = categoryId && bot?.categoryPace && typeof bot.categoryPace === 'object'

    ? bot.categoryPace[String(groupId) + ':' + String(categoryId)]

    : '';

  const per = bot?.groupPace && typeof bot.groupPace === 'object' ? bot.groupPace[groupId] : '';

  const pace = String(perCategory || per || bot?.defaultPace || 'normal');

  return Object.prototype.hasOwnProperty.call(PACE_LIMITS, pace) ? PACE_LIMITS[pace] : PACE_LIMITS.normal;

}



/**

 * 这条群消息该不该把 Bot 叫醒。

 * 返回 true 时允许唤醒 Bot。达到上限的消息仍会投递给监听端。

 */

function paceAllows(bot, groupId, { mentioned = false, muteAll = false, categoryId = '' } = {}) {

  // 被点名 / 被 @ 的一律放行 —— 这是有人在找她，不该被频率卡住。

  // 连 silent 档也一样：用户明确叫她，她不该装死。

  if (mentioned) return true;



  const limit = paceLimitOf(bot, groupId, categoryId);

  if (limit <= 0) return false;



  // 频率桶按分区隔离：同一群的不同分区各算各的，别互相吃配额。

  const key = String(bot.id) + '|' + String(groupId || '') + '|' + String(categoryId || '');

  const now = Date.now();

  let bucket = paceBuckets.get(key);

  if (!bucket || now > bucket.resetAt) {

    bucket = { count: 0, resetAt: now + 60_000 };

    paceBuckets.set(key, bucket);

  }

  if (bucket.count >= limit) return false;

  bucket.count += 1;

  return true;

}



/** 定期清理频率桶与过期内存映射，避免无限增长。 */

setInterval(() => {

  const now = Date.now();

  for (const [key, bucket] of paceBuckets) {

    if (now > bucket.resetAt) paceBuckets.delete(key);

  }

  for (const [key, ts] of replyClock) {

    if (now - Number(ts) > 10 * 60_000) replyClock.delete(key);

  }

  for (const [uid, times] of uploadWindow) {

    const fresh = Array.isArray(times) ? times.filter((t) => now - t < 3600_000) : [];

    if (!fresh.length) uploadWindow.delete(uid);

    else if (fresh.length !== times.length) uploadWindow.set(uid, fresh);

  }

  for (const [key, entry] of fishThoughtRates) {

    if (!entry || now - Number(entry.hour) >= 3600_000) fishThoughtRates.delete(key);

  }

}, 5 * 60_000).unref?.();



const apiGroupDelivery = createApiGroupDelivery({ apiBots, accounts, paceAllows, buildImageDataByUrl,
  guard: event => safetyGuard.guardBotGroupMessage({ botId: event.agentId, ownerId: event.userId, groupId: event.groupId, group: accounts.groups[event.groupId], text: event.text }),
  publish:event=>deliver(event,event.agentId),
  appendHistory:event=>{for(const uid of accounts.groupMembers(event.groupId))history.append(uid,chatKeyOf('group',event.groupId,'','','',event.channelId),{id:event.id,ts:event.at,senderName:event.senderName,agentId:event.agentId,text:event.text,...(event.innerThought?{innerThought:event.innerThought}:{}),channelId:event.channelId});},
});
let _acctListRef = null;
let _acctListLen = -1;
const _acctById = new Map();
const _acctByPub = new Map();

function syncAccountIndex() {
  const list = accounts.accounts;
  if (list === _acctListRef && list.length === _acctListLen) return;
  _acctListRef = list;
  _acctListLen = list.length;
  _acctById.clear();
  _acctByPub.clear();
  for (const a of list) {
    if (!a) continue;
    if (a.id) _acctById.set(a.id, a);
    if (a.publicId) _acctByPub.set(a.publicId, a);
  }
}

function getAccountById(id) {
  if (!id) return null;
  syncAccountIndex();
  let acc = _acctById.get(id);
  if (acc && acc.id === id) return acc;
  acc = accounts.accounts.find((a) => a && a.id === id) || null;
  if (acc) _acctById.set(id, acc);
  return acc;
}

function getAccountByPublicId(pubId) {
  if (!pubId) return null;
  syncAccountIndex();
  let acc = _acctByPub.get(pubId);
  if (acc && acc.publicId === pubId) return acc;
  acc = accounts.accounts.find((a) => a && a.publicId === pubId) || null;
  if (acc) _acctByPub.set(pubId, acc);
  return acc;
}

function publicUserIdOf(accountOrId) {
  const account = typeof accountOrId === 'object' ? accountOrId : getAccountById(accountOrId);
  return String(account?.publicId || account?.id || accountOrId || '');
}

function resolveInternalUserId(idOrPublicId) {
  const id = String(idOrPublicId || '');
  const account = getAccountById(id) || getAccountByPublicId(id);
  return account?.id || id;
}

function agentDeliveryFrame(frame) {
  const { _groupMetaPublic, ...rest } = frame;
  const result = { ...rest };
  delete result.innerThought;
  for (const field of ['userId', 'peerId', 'ownerId', 'groupOwnerId', 'agentUserId']) {
    if (field in frame) result[field] = publicUserIdOf(frame[field]);
  }
  if (frame.quote?.senderId) result.quote = { ...frame.quote, senderId: publicUserIdOf(frame.quote.senderId) };
  if (Array.isArray(frame.mentions)) result.mentions = frame.mentions.map(publicUserIdOf);
  if (!_groupMetaPublic) {
    if (frame.groupRoster) result.groupRoster = frame.groupRoster.map((member) => ({ ...member, id: publicUserIdOf(member.id) }));
    if (frame.groupBots) result.groupBots = frame.groupBots.map((bot) => ({ ...bot, ownerId: publicUserIdOf(bot.ownerId) }));
  }
  return result;
}

function deliver(message, skipAgentId = '') {

  if (message.kind === 'group') {

    const group = accounts.groups[message.groupId];

    if (!group) return false;

    // 频道：消息属于哪个频道，投递帧就带哪个。没带的（老客户端 / 老记录）落默认频道。

    groupMemory.seed(message.groupId, history, groupMemoryPolicy(message.groupId));
    groupMemory.ingest(message.groupId, [message], groupMemoryPolicy(message.groupId));

    // Cross-scope (2026-11-10): if the OWNER said this in a group, every Bot bound here
    // keeps a copy in its own private store so private chat can recall it.
    // Member statements are never copied.
    try {
      const crossPolicy = groupMemoryPolicy(message.groupId);
      const isOwnerStatement = message.fromAgent !== true && crossPolicy.ownerIds.includes(String(message.userId || ''));
      if (isOwnerStatement) {
        const entry = { source_id: String(message.id || ''), owner_statement: true, status: 'active',
          text: String(message.text || ''), created_at: Number(message.at) || Date.now() };
        for (const botId of crossPolicy.botIds) {
          const botOwner = accounts.agentOwnerOf(group, botId) || '';
          if (!botOwner) continue;
          try { apiBots.mirrorOwnerGroupStatements(botOwner, botId, message.groupId, [entry]); } catch { /* best effort */ }
        }
      }
    } catch (error) { console.warn('[group-memory] cross-scope mirror skipped:', error?.message || error); }
    const channel = accounts.groupChannel(group, message.channelId);

    const channelId = channel?.id || '';

    const channelName = channel?.name || '';

    const channeled = { ...message, channelId, channelName };

    const userGroupPayload = { ...channeled, type: 'group-message' };
    const userGroupJson = JSON.stringify(userGroupPayload);
    for (const uid of group.members) sendUser(uid, userGroupPayload, ['user'], userGroupJson);

    let delivered = false;

    // 群里每个 Bot 都收得到（要留着记忆），但只有被 @ 或被叫到的才需要接话。

    // 禁言的 Bot 也照收 —— 跟 QQ 一样：禁言是"不能说话"，不是"看不见"。

    // Bot 的主人可能是群里任何人（群主开过权限），所以按每个 Bot 自己的主人找连接。

    const mentions = Array.isArray(message.mentions) ? message.mentions.map(String) : [];

    const quotedId = String(message.quote?.id || '');

    // 预取每个 Bot 的群设置（白名单 + 频率），避免在循环里反复读盘

    const botSettings = new Map();

    for (const agentId of group.agentIds || []) {

      const config = apiBots.bots.get(agentId) || (getAccountById(accounts.agentOwner(agentId))?.agents || []).find((a) => a.id === agentId);

      if (config) {

        botSettings.set(agentId, {

          allowedGroups: Array.isArray(config.allowedGroups) ? config.allowedGroups : [],

          groupPace: config.groupPace || {},

          categoryPace: config.categoryPace || {},

          defaultPace: config.defaultPace || 'normal',

          id: agentId, name: config.name, groupResponse: config.groupResponse,

        });

      }

    }

    // 群里的成员名册：Bot 需要知道"谁在这个群里"，否则她只看到一句没头没尾的话。

    // 只给名字和 id，不给别的 —— 记忆归各自，名单是公开的。

    const roster = group.members.map((uid) => ({ id: publicUserIdOf(uid), name: getAccountById(uid)?.displayName || uid }));

    const bots = accounts.groupBots(group).map((bot) => ({ id: bot.id, name: bot.name, ownerId: publicUserIdOf(bot.ownerId), ownerName: bot.ownerName }));

    const groupOwnerPublicId = publicUserIdOf(group.ownerId);
    const groupOwnerName = getAccountById(group.ownerId)?.displayName || group.ownerId;

    const online = new Set();

    for (const agentId of group.agentIds || []) {

      if (agentId === skipAgentId) continue;

      // 主人限制了这个 Bot 只能在某些群说话：不在名单里就完全不投递（连记忆也不收）

      if (!botCanSpeakIn(accounts,apiBots,agentId,message.groupId)) continue;

      const ownerId = accounts.agentOwnerOf(group, agentId);

      if(activeFish(ownerId,'local',agentId))continue;

      const ownerName = getAccountById(ownerId)?.displayName || ownerId;

      // 主人概念：每个 Bot 都得知道"我是谁的、现在说话的是不是我主人"。

      // 群里谁都能拉 Bot 进来，光看名字她分不清亲疏 —— 主人一句、群友一句，分寸完全不同。

      const senderIsOwner = message.fromAgent !== true && String(message.userId || '') === String(ownerId || '');

      for (const item of sockets.get(ownerId) || []) {

        if (item.role !== 'agent' || item.agentId !== agentId || !safeUser(item, ownerId)) continue;

        const botName = String(accounts.agentName(agentId) || '').trim();
        const atAll = mentions.includes('@all');

        const registered = apiBots.bots.get(agentId) || (getAccountById(ownerId)?.agents || []).find((a) => a.id === agentId);
        const responseDecision = groupResponseDecision({...registered,id:agentId,name:botName},message);
        const mentioned = responseDecision.addressed;
        const settings = botSettings.get(agentId);
        const messageCategory = channel ? (group.categories || []).find((c) => c.id === channel.categoryId) : null;
        const paceAllowed = !settings || paceAllows(settings, message.groupId, { mentioned, categoryId: messageCategory?.id || '' });
        const mayRespond = paceAllowed && responseDecision.reply;

        send(item.socket, agentDeliveryFrame({
          ...channeled, innerThought: undefined, type: 'group-message', mentioned: paceAllowed && mentioned, atAll,
          paceLimited: !paceAllowed, mayRespond, sharedMemories: mayRespond ? sharedGroupRecall(message.groupId, message.text || '', message.id, agentId) : [],

          muted: accounts.isMuted(message.groupId, agentId) || (group.muteAll===true && ownerId!==group.ownerId && !(group.admins||[]).includes(ownerId)),

          fromAgent: message.fromAgent === true,

          senderAgentId: message.agentId || '',

          senderName: message.senderName || accounts.agentName(agentId),

          avatar: accounts.agentAvatar(agentId),

          groupName: group.name,

          groupRoster: roster,

          groupBots: bots,

          _groupMetaPublic: true,

          // 自己的主人是谁：她被别人拉进群时，得知道"我是谁的"。

          ownerId,

          ownerName,

          // 这一句是不是主人说的 —— 平台直接判好，省得她拿名字猜。

          senderIsOwner,

          groupOwnerId: groupOwnerPublicId,

          groupOwnerName

        }));

        online.add(agentId);

        delivered = true;

        break;

      }

    }

    delivered = apiGroupDelivery.deliver(message, group, {online,skipAgentId,channel}) || delivered;
    // 离线的那几个也留在信箱里：她开着的时候会补收到，记忆不断档。

    for (const agentId of group.agentIds || []) {

      if (agentId === skipAgentId || online.has(agentId)) continue;

      if (!botCanSpeakIn(accounts,apiBots,agentId,message.groupId)) continue;

      const ownerId = accounts.agentOwnerOf(group, agentId);

      if(activeFish(ownerId,'local',agentId))continue;

      const ownerName = accounts.accounts.find((a) => a.id === ownerId)?.displayName || ownerId;

      const senderIsOwner = message.fromAgent !== true && String(message.userId || '') === String(ownerId || '');

      // 离线 Bot 的触发判定要和在线一致

      const offExplicit = mentions.includes(agentId);

      const offQuote = !!quotedId && String(message.quote?.senderAgentId || '') === String(agentId);

      const offName = String(accounts.agentName(agentId) || '').trim();

      const offKeyword = offName.length >= 2 && String(message.text || '').includes(offName);

      const offMentioned = offExplicit || offQuote || offKeyword;

      // 离线 outbox 只保存消息本身；群成员名册和 Bot 列表每条都重复写入会让队列膨胀，投递时再补齐。
      const { groupRoster: _incomingRoster, groupBots: _incomingBots, innerThought: _dropInnerThought, ...offlineChanneled } = channeled;
      outbox.push(ownerId, agentId, agentDeliveryFrame({

        ...offlineChanneled, _publicUserIds: true, type: 'group-message', mentioned: offMentioned,

        muted: accounts.isMuted(message.groupId, agentId), groupName: group.name, 

        ownerId, ownerName, senderIsOwner,

        groupOwnerId: group.ownerId,

        groupOwnerName: accounts.accounts.find((a) => a.id === group.ownerId)?.displayName || group.ownerId

      }));

    }

    return delivered;

  }

  const target = String(message.peerId || '');

  const agentUserId = String(message.agentUserId || target);

  // 真人私聊：只投给对方这个账号，绝不能顺手喂给发信人自己的 Bot（那会把好友的悄悄话读进别人的记忆）。

  if (!message.agentId) {

    if (!target) return false;

    if (target !== message.userId) {

      sendUser(target, { ...message, type: 'private-message' });

      return true;

    }

    // 兼容老客户端：没带 agentId 的"发给自己"= 交给这个账号所有在线的 Bot。

    const all = [...(sockets.get(target) || [])].filter((item) => item.role === 'agent' && safeUser(item, target));

    if (!all.length) return false;

    for (const agent of all) send(agent.socket, agentDeliveryFrame({ ...message, type: 'private-message', senderIsOwner: true }));

    return true;

  }

  const agents = [...(sockets.get(agentUserId) || [])].filter((item) => item.role === 'agent' && safeUser(item, agentUserId));

  // 私聊永远是"和主人说话"：Bot 私聊只对自己主人开放（回复也校验 target === userId）。

  // 把身份写进每一帧，她换台电脑、换个会话也不会把主人当陌生人。

  const privateOwner = {

    ownerId: agentUserId,

    ownerName: accounts.accounts.find((a) => a.id === agentUserId)?.displayName || agentUserId,

    senderIsOwner: String(message.userId || '') === String(agentUserId || '')

  };

  const frame = agentDeliveryFrame({ ...message, type: 'private-message', ...privateOwner });
  if (message.agentId) {
    const selected = agents.find(item => item.agentId === message.agentId && item.socket.readyState === WebSocket.OPEN);
    const queued = !selected || needsDeliveryAck(frame)
      ? outbox.push(agentUserId, message.agentId, { ...frame, _publicUserIds: true })
      : null;
    if (!selected || queued?.duplicate) return Boolean(selected);
    return send(selected.socket, frame);
  }

  if (!agents.length) return false;

  let anySent = false;

  for (const agent of agents) {

    if (needsDeliveryAck(frame)) {
      const queued = outbox.push(agentUserId, agent.agentId, { ...frame, _publicUserIds: true });
      if (queued.duplicate) continue;
    }
    if (send(agent.socket, frame)) anySent = true;
  }

  return anySent;

}



/** Bot 连上来时把积压的消息按原顺序补发（先补一条缺口说明，读起来才连得上）。 */

function flushOutbox(item) {
  if (!safeUser(item, item.userId)) return;

  const { events, dropped, gap } = outbox.peek(item.userId, item.agentId);

  if (!events.length && !dropped) return;

  if (dropped) {

    const sentGap = send(item.socket, {

      type: 'delivery-gap',
      userId: publicUserIdOf(item.userId),

      agentId: item.agentId,

      // 断档发生在哪个群哪个频道，就写回哪儿 —— 群里的缺口不能写进私聊。

      groupId: gap?.groupId || '',

      channelId: gap?.channelId || '',

      dropped,

      text: `（有 ${dropped} 条更早的消息因为离线太久、超出暂存上限而没有送达）`,

      at: Date.now()

    });
    if (!sentGap) return;
    outbox.gapDelivered(item.userId, item.agentId, dropped);

  }

  const outboxGroupMeta = new Map();
  for (const event of events) {

    const { _queuedAt, _publicUserIds, ...queuedFrame } = event;

    let frame = _publicUserIds ? queuedFrame : agentDeliveryFrame(queuedFrame);
    if (event.type === 'group-message' && event.groupId) {
      const group = accounts.groups?.[event.groupId];
      if (!group || !accounts.canAgentPost(item.agentId, event.groupId) || !botCanSpeakIn(accounts,apiBots,item.agentId,event.groupId)) {
        outbox.delivered(item.userId, item.agentId, event);
        continue;
      }
      let cachedMeta = outboxGroupMeta.get(event.groupId);
      if (!cachedMeta) {
        cachedMeta = {
          groupRoster: group.members.map(uid => ({
            id: publicUserIdOf(uid),
            name: getAccountById(uid)?.displayName || uid,
          })),
          groupBots: accounts.groupBots(group).map(bot => ({
            id: bot.id, name: bot.name, ownerId: publicUserIdOf(bot.ownerId), ownerName: bot.ownerName,
          })),
        };
        outboxGroupMeta.set(event.groupId, cachedMeta);
      }
      const { groupRoster, groupBots } = cachedMeta;
      const muted = accounts.isMuted(event.groupId, item.agentId)
        || (group.muteAll === true && item.userId !== group.ownerId && !(group.admins || []).includes(item.userId));
      frame = { ...frame, groupRoster, groupBots, mayRespond: false, muted };
    }

    if (!send(item.socket, { ...frame, replayed: true, queuedAt: _queuedAt })) break;
    if (!needsDeliveryAck(event)) outbox.delivered(item.userId, item.agentId, event);

  }

  console.log(`[平台] 给 ${item.agentName || item.agentId} 补发 ${events.length} 条离线消息${dropped ? `（另有 ${dropped} 条丢弃）` : ''}`);

}

const STATIC_COMPRESSIBLE_EXT = new Set(['.js', '.css', '.html', '.json', '.svg', '.webmanifest', '.txt', '.map']);
const STATIC_COMPRESS_MAX_BYTES = 8 * 1024 * 1024;
const pickStaticEncoding = (accept = '') => {
  const parts = String(accept || '').toLowerCase().split(',');
  let brQ = 0;
  let gzipQ = 0;
  for (const rawPart of parts) {
    const segs = rawPart.trim().split(';');
    const name = segs[0]?.trim();
    if (name !== 'br' && name !== 'gzip') continue;
    let q = 1;
    for (let i = 1; i < segs.length; i += 1) {
      const param = segs[i].trim();
      if (/^q\s*=/.test(param)) {
        const m = param.match(/^q\s*=\s*(?:1(?:\.0{1,3})?|0(?:\.\d{1,3})?)$/);
        q = m ? Number(param.split('=')[1].trim()) : 0;
      }
    }
    if (name === 'br' && q > brQ) brQ = q;
    if (name === 'gzip' && q > gzipQ) gzipQ = q;
  }
  const canBr = brQ > 0 && typeof zlib.brotliCompress === 'function';
  if (canBr && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return '';
};
function resolveUpdateCheck(platform, current) {
  const cur = String(current || '').trim();
  const res = updates.check(platform, cur);
  if (res?.patch) {
    const deltas = res.patch.deltas;
    if (deltas && typeof deltas === 'object' && cur && deltas[cur]?.url) {
      res.patch = { ...res.patch, delta: { ...deltas[cur], from: cur } };
    } else if (deltas && typeof deltas === 'object' && deltas['*']?.url) {
      res.patch = { ...res.patch, delta: { ...deltas['*'], from: cur || '*' } };
    } else if (res.patch.delta?.url && cur) {
      res.patch = { ...res.patch, delta: { ...res.patch.delta, from: cur } };
    }
  }
  return res;
}

const OFFICIAL_UPDATE_ORIGIN = String(process.env.QQA_OFFICIAL_UPDATE_ORIGIN || 'https://agent-chat.top').replace(/\/+$/, '') || 'https://agent-chat.top';
const officialUpdateCache = new Map();
const officialUpdateInFlight = new Map();
const MAX_OFFICIAL_UPDATE_CACHE = 64;

function absolutizeOfficialUpdate(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const abs = (u) => {
    const s = String(u || '').trim();
    if (!s) return s;
    return s.startsWith('/') ? `${OFFICIAL_UPDATE_ORIGIN}${s}` : s;
  };
  const out = structuredClone(payload);
  if (out.url) out.url = abs(out.url);
  if (out.patch && typeof out.patch === 'object') {
    if (out.patch.url) out.patch.url = abs(out.patch.url);
    if (out.patch.delta?.url) out.patch.delta.url = abs(out.patch.delta.url);
    if (out.patch.deflate?.url) out.patch.deflate.url = abs(out.patch.deflate.url);
    if (out.patch.deltas && typeof out.patch.deltas === 'object') {
      for (const entry of Object.values(out.patch.deltas)) {
        if (entry && typeof entry === 'object' && entry.url) entry.url = abs(entry.url);
      }
    }
  }
  if (Array.isArray(out.mirrors)) {
    out.mirrors = out.mirrors.map((item) => (
      item && typeof item === 'object' && item.url
        ? { ...item, url: abs(item.url) }
        : item
    ));
  }
  out.updateOrigin = OFFICIAL_UPDATE_ORIGIN;
  out.updateSource = 'official-fallback';
  return out;
}

async function readWindowsSystemProxyForUpdate() {
  const envProxy = String(
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
  ).trim();
  const normalizeProxy = (rawVal) => {
    const text = String(rawVal || '').trim();
    if (!text) return '';
    const prefer = /https=([^;]+)/i.exec(text);
    const first = prefer ? prefer[1] : text.split(';')[0];
    const cleaned = first.trim().replace(/^http=/i, '');
    if (!cleaned) return '';
    const withScheme = /^[a-z]+:\/\//i.test(cleaned) ? cleaned : `http://${cleaned}`;
    try {
      const u = new URL(withScheme);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
    } catch {
      return '';
    }
  };
  const fromEnv = normalizeProxy(envProxy);
  if (fromEnv) return fromEnv;
  if (process.platform !== 'win32') return '';
  try {
    const { stdout: enableOut } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyEnable'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true }
    );
    const enMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(enableOut);
    if (!enMatch || Number.parseInt(enMatch[1], 16) === 0) return '';
    const { stdout: serverOut } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true }
    );
    const srvMatch = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(serverOut);
    return srvMatch ? normalizeProxy(srvMatch[1]) : '';
  } catch {
    return '';
  }
}

async function fetchOfficialUpdateFallback(platform, current, { bypassCache = false } = {}) {
  if (process.env.QQA_OFFICIAL_UPDATE_FALLBACK === '0') return null;
  const cleanCur = String(current || '').trim().slice(0, 40);
  const cleanPlat = platform === 'android' ? 'android' : 'win';
  const key = `${cleanPlat}:${cleanCur}`;
  if (!bypassCache) {
    const hit = officialUpdateCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) {
      return structuredClone(hit.data);
    }
    const existing = officialUpdateInFlight.get(key);
    if (existing) {
      const resData = await existing;
      return resData ? structuredClone(resData) : null;
    }
  }
  const run = (async () => {
    const q = new URLSearchParams({ platform: cleanPlat });
    if (cleanCur) q.set('current', cleanCur);
    const targetUrl = `${OFFICIAL_UPDATE_ORIGIN}/api/update/check?${q}`;
    let jsonData = null;
    try {
      const r = await fetch(targetUrl, {
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const parsed = await r.json().catch(() => null);
        if (parsed && parsed.latest) jsonData = parsed;
      }
    } catch { /* direct fetch failed; try system proxy below */ }

    if (!jsonData) {
      const proxyUrl = await readWindowsSystemProxyForUpdate();
      if (proxyUrl) {
        let agent = null;
        try {
          const { ProxyAgent, fetch: undiciFetch } = await import('undici');
          agent = new ProxyAgent(proxyUrl);
          const r = await undiciFetch(targetUrl, {
            dispatcher: agent,
            cache: 'no-store',
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) {
            const parsed = await r.json().catch(() => null);
            if (parsed && parsed.latest) jsonData = parsed;
          }
        } catch { /* proxy fallback failed too */ }
        finally {
          try { await agent?.close?.(); } catch {}
        }
      }
    }

    if (!jsonData || !jsonData.latest) return null;
    const normalized = absolutizeOfficialUpdate(jsonData);
    if (officialUpdateCache.size >= MAX_OFFICIAL_UPDATE_CACHE) {
      const oldest = officialUpdateCache.keys().next().value;
      if (oldest !== undefined) officialUpdateCache.delete(oldest);
    }
    officialUpdateCache.set(key, { at: Date.now(), data: normalized });
    return normalized;
  })();
  if (!bypassCache) officialUpdateInFlight.set(key, run);
  try {
    const out = await run;
    return out ? structuredClone(out) : null;
  } finally {
    if (officialUpdateInFlight.get(key) === run) officialUpdateInFlight.delete(key);
  }
}

async function handle(req, res) {

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return json(res, 400, { error: '请求地址无效' });
  }

  const route = url.pathname;

  if (route.startsWith('/studio/')) {
    // Only local AC or an explicitly configured isolated test origin. Never trust a forwarded user id.
    const addr=String(req.headers.host||'');
    const local=isLocalRequest(req)&&/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(addr);
    if(!local && studioLink && 'https://'+addr === studioLink.origin) {
      const {pc,origin,secret,botKey}=studioLink;
      const auth=studioAccount(req,accounts,origin);
      if(['/studio/','/studio/mobile.js','/studio/mobile.css'].includes(route)){
        if(pc || !['GET','HEAD'].includes(req.method))return json(res,404,{ok:false});
        return collabRoutes.handleStudioDevice(req,res,auth);
      }
      if(pc)return relayEngine(req,res,true);
      if(!pc && !auth.current())return json(res,401,{ok:false,error:'请先登录 AC'});
      if(!signedStudioHandler) signedStudioHandler=pc
        ? testRelay({origin,secret,botKey,handle:collabRoutes.handleStudioDevice})
        : testRelay({accounts,origin,secret,pc:'https://bot.agent-chat.top',onOfflineCharacter:handleCloudCharacterFallback});
      return signedStudioHandler(req,res,auth);
    }
    const test=String(process.env.AC_STUDIO_TEST_ORIGIN||'');
    const origin=local?'http://'+addr:(test.startsWith('https://')&&test==='https://'+addr?test:'');
    if(!origin)return json(res,404,{ok:false,error:'仅本机与测试版可用'});
    const auth=studioAccount(req,accounts,origin);
    if(process.env.AC_STUDIO_TEST_KEY && !['/studio/','/studio/mobile.js','/studio/mobile.css'].includes(route)){
      if(!local&&process.env.AC_STUDIO_TEST_PC==='1'){
        if(!testPcRelay)testPcRelay=testRelay({origin,secret:process.env.AC_STUDIO_TEST_KEY,botKey:fs.readFileSync(path.join(DATA_DIR,'.web-bot-token'),'utf8').trim(),handle:collabRoutes.handleStudioDevice});
        return testPcRelay(req,res,auth);
      }
      if(process.env.AC_STUDIO_TEST_GATEWAY)return testRelay({accounts,origin,pc:process.env.AC_STUDIO_TEST_GATEWAY,secret:process.env.AC_STUDIO_TEST_KEY,onOfflineCharacter:handleCloudCharacterFallback})(req,res,auth);
    }
    return collabRoutes.handleStudioDevice(req,res,auth);
  }
  if (route === '/api/cloud-characters/sync' || route === '/api/cloud-characters/pull') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '仅支持 POST' });
    const addr = String(req.headers.host || '');
    const reqOrigin = studioLink?.origin || ('https://' + addr);
    const auth = studioAccount(req, accounts, reqOrigin);
    const ownerId = auth.current();
    if (!ownerId) return json(res, 401, { ok: false, error: '请先登录 AC 账号' });
    try {
      const limit = route.endsWith('/sync') ? 32 * 1024 * 1024 : 16384;
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > limit) return json(res, 413, { ok: false, error: '角色同步包过大（上限 32 MB）' });
      }
      const body = raw ? JSON.parse(raw) : {};
      const hub = getCloudCharacterHub();
      if (route.endsWith('/sync')) {
        return json(res, 200, hub.importSyncBundle(ownerId, body));
      }
      return json(res, 200, hub.exportSyncBundle(ownerId, body.id));
    } catch (err) {
      const status = (err instanceof CharacterError && [400, 401, 403, 404, 409].includes(err.status)) ? err.status : 400;
      return json(res, status, { ok: false, error: err?.message || '云端同步失败' });
    }
  }
  const localWeb = localWebBridge(req,res,route);

  if(localWeb.handled)return;
  if(studioLink?.pc&&localWeb.ownerId&&String(localWeb.ownerId)===process.env.QQA_LOCAL_WEB_OWNER&&route.startsWith('/api/collab/')&&req.url.startsWith('/api/collab/'))return relayEngine(req,res,false);

  // 计时从进入 handle 算起，到响应写完为止（含文件读写）。

  const started = performance.now();

  res.on('finish', () => metrics.record(metricPath(route), res.statusCode, started));

  // 走 Cloudflare 隧道时 socket 永远是 127.0.0.1，直接拿它做登录限速等于全站共用一个桶。

  // 优先信任边缘写的这几颗头（本机直连时它们不存在，回落到 socket 地址）。

  const clientIp = () => {

    const peer = String(req.socket?.remoteAddress || '');

    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';

    if (!loopback) return peer;

    const h = req.headers;

    const raw = String(h['cf-connecting-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || h['x-real-ip'] || '').trim();

    return raw || peer;

  };

  const user = () => localWeb.ownerId ? {id:localWeb.ownerId} : accounts.user(bearer(req));

  if (route.startsWith('/api/space/') && await spaceRoutes(req, res, url, user())) return;
  if (route.startsWith('/api/external-memory/') && await externalMemoryRoutes(req, res, url, user())) return;
  if (route.startsWith('/api/safety/') && await safetyRoutes(req, res, url, user())) return;
  if (route.startsWith('/api/mods') && await modsRoutes(req, res, url, user())) return;
  if (route.startsWith('/api/collab/') && await collabRoutes(req, res, url, user())) return;
  if (route.startsWith('/api/collab-relay/') && await collabRelayRoutes(req, res, url, user())) return;
  if ((route.startsWith('/git/') || route.startsWith('/api/git/')) && await gitHttpRoutes(req, res, url, user(), clientIp())) return;
  if (req.method === 'POST' && (route === '/api/register' || route === '/api/login')) {

    try {

      if (route.endsWith('register')) {

        const ip = clientIp();

        if (registerBlocked(ip)) return json(res, 429, { ok: false, error: '注册太频繁，请一小时后再试' });

        const input = await body(req);

        const account = await accounts.register(input);

        noteRegister(ip);

        return json(res, 201, { ok: true, account });

      }

      // LOGIN-THROTTLE：把来源地址带进账号中心，按「账号 + IP」做滑动窗口限速。

      const input = await body(req);

      input.ip = clientIp();

      return json(res, 200, { ok: true, account: await accounts.login(input) });

    }

    catch (error) { return json(res, 400, { ok: false, error: error.message }); }

  }

  // 保存平台登录令牌（2026-11-05）：前端登录后写一份给本机服务，

  // 本机服务就能自己向平台登记网关，不依赖浏览器一直开着。

  if (route === '/api/local-bots/platform-session' && req.method === 'POST') {

    if (!localOnly(req) && !localWeb.ownerId) return json(res,403,{error:'仅本机可用'});

    const input = await body(req);

    const token = String(input.token||'').trim();

    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) return json(res,400,{error:'令牌格式不对'});

    try {
      const verified=await fetch('https://agent-chat.top/api/me',{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(10000)});
      const profile=verified.ok?await verified.json():null;
      if(!profile?.user?.id||String(profile.user.id)!==String(process.env.QQA_LOCAL_WEB_OWNER||''))return json(res,403,{error:'官网账号与本机主人不一致或登录已失效'});

      fs.mkdirSync(DATA_DIR,{recursive:true});

      fs.writeFileSync(path.join(DATA_DIR,'platform-session.json'),JSON.stringify({token,at:Date.now()}),{mode:0o600});

      globalThis.__gatewayBeat?.();nativeGroupRelays?.sync();

      return json(res,200,{ok:true});

    } catch(error) { return json(res,500,{error:error.message}); }

  }

  if(route==='/api/local-bots/desktop-stop'&&req.method==='POST'){
    if(!process.env.QQA_DESKTOP_SERVICE_VERSION||!localWeb.ownerId||!isLocalRequest(req))return json(res,403,{error:'此服务不接受客户端升级控制'});
    if(apiBots.busy.size)return json(res,409,{error:'本机 Bot 正在回复，完成后再重试升级连接'});
    nativeGroupRelays?.stop();
    json(res,200,{ok:true});setTimeout(()=>process.exit(0),150).unref();return;
  }

  if (route === '/api/local-bot-status' && req.method === 'GET') {

    if (!localOnly(req)) return json(res,403,{error:'仅本机可用'});

    return json(res,200,{ok:true,service:'AgentChat-LocalBots',pid:process.pid,nativeGroups:!!nativeGroupRelays,groupInferencePaused:Boolean(apiBots.groupInferencePaused?.()),ornithPrivateThinkingEnabled:Boolean(apiBots.ornithPrivateThinkingEnabled?.()),publicWebSearchEnabled:Boolean(apiBots.publicWebSearchEnabled?.()),webBridge:process.env.QQA_LOCAL_WEB_BRIDGE==='1',ownerId:String(process.env.QQA_LOCAL_WEB_OWNER||''),serviceVersion:String(process.env.QQA_DESKTOP_SERVICE_VERSION||''),dataFingerprint:crypto.createHash('sha256').update(path.resolve(DATA_DIR)).digest('hex')});

  }

  // MOOD-PANEL-LOCAL（2026-11-19）：本机心情面板专用只读接口。
  // 只给回环请求用（localOnly），不需要 local-bots 令牌绑定，也不需要登录：
  // 因为只有本机能访问 127.0.0.1:3322，公网/Cloudflare 请求会被 localOnly 拒绝。
  // 这样可以在本机 UI 里稳定读到心情，不依赖官网的 fetch 代理。
  if (route === '/api/local-mood/bots' && req.method === 'GET') {
    if (!localOnly(req)) return json(res, 403, { error: '仅本机可用' });
    const ownerId = String(process.env.QQA_LOCAL_WEB_OWNER || '');
    const bots = [...apiBots.bots.values()]
      .filter((b) => !ownerId || b.ownerId === ownerId)
      .map((b) => ({ id: b.id, name: b.name, avatar: b.avatar || '' }));
    return json(res, 200, { ok: true, bots });
  }

  if (route.startsWith('/api/local-mood/') && req.method === 'GET') {
    if (!localOnly(req)) return json(res, 403, { error: '仅本机可用' });
    if (!apiBots.moods) return json(res, 501, { ok: false, error: '当前服务端未启用心情扩展' });
    const id = decodeURIComponent(route.slice('/api/local-mood/'.length));
    const bot = apiBots.bots.get(id);
    const ownerId = String(process.env.QQA_LOCAL_WEB_OWNER || '');
    if (!bot || (ownerId && bot.ownerId !== ownerId)) return json(res, 404, { error: 'Bot 不存在' });
    return json(res, 200, { ok: true, ...apiBots.moods.view(bot), trace: apiBots.moods.trace(id, 20) });
  }

  if (route === '/api/local-accounts' && req.method === 'GET') {

    if (!hasLocalAdminSecret(req) && !user()) return json(res, 403, { error: '读取本机账号列表需要登录或携带本机管理令牌' });

    return json(res, 200, { ok: true, accounts: accounts.localAccounts() });

  }

  if (route === '/api/local-reset-password' && req.method === 'POST') {

    // 忘记密码的救命通道：必须在本机直连且出示受保护的 .local-admin-token（或管理员令牌），禁止无鉴权回环调用。

    if (!hasLocalAdminSecret(req)) return json(res, 403, { ok: false, error: '重置本机密码需要携带本机管理令牌（x-local-admin-token 或 x-admin-token），已禁止无鉴权回环调用' });

    try {

      const input = await body(req);

      const account = await accounts.localResetPassword(input.id, input.newPassword);

      // 踢掉所有在线连接：旧令牌已经作废，别留下还在说话的会话。

      for (const item of sockets.get(account.id) || []) { try { item.socket.close(4001, '密码已重置'); } catch {} }

      console.log(`[平台] 本机重置了 ${account.id} 的密码`);

      return json(res, 200, { ok: true, account });

    } catch (error) { return json(res, 400, { ok: false, error: error.message }); }

  }

  if (route === '/metrics' && req.method === 'GET') {

    // 运行指标只给本机看：里面有账号数量、在线连接、吞吐，不该出现在局域网里。

    if (!localOnly(req)) return json(res, 403, { error: '仅本机可读' });

    const agentsOnline = [...sockets.values()].reduce((sum, set) => sum + [...set].filter((item) => item.role === 'agent').length, 0);

    const usersOnline = [...sockets.values()].reduce((sum, set) => sum + [...set].filter((item) => item.role === 'user').length, 0);

    return json(res, 200, metrics.snapshot({

      accounts: accounts.accounts.length,

      agents: accounts.accounts.reduce((sum, item) => sum + (item.agents?.length || 0), 0),

      groups: Object.keys(accounts.groups).length,

      agentsOnline,

      usersOnline,

      mediaFiles: await fs.promises.readdir(MEDIA_DIR).then(files=>files.length,()=>0),

      ...queueStats()

    }));

  }

  // 游客也能反馈下载/访问问题；登录用户额外带账号，方便我们回访。

  // 问卷：读取状态 + 提交答案
  if (route === '/api/survey' && req.method === 'GET') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    return json(res, 200, { ok: true, id: SURVEY_ID, title: SURVEY_TITLE, text: SURVEY_TEXT, completed: surveyStore.has(me.id) });
  }
  if (route === '/api/survey' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    try {
      const input = await body(req);
      surveyStore.submit(me.id, input?.answers || {});
      return json(res, 200, { ok: true, message: '收到啦，谢谢你的反馈。' });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }
  if (route === '/api/survey/results' && req.method === 'GET') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能看问卷结果' });
    return json(res, 200, { ok: true, count: Object.keys(surveyStore.data.responses).length, responses: surveyStore.data.responses });
  }

  if (route === '/api/feedback' && req.method === 'POST') {

    if (!feedback.rate(feedbackSource(req))) return json(res, 429, { ok: false, error: '今天这条线路反馈有点多，请一小时后再试，或到官网下载页留言' });

    try {

      const input = await body(req, 22 * 1024 * 1024);

      const me = user();

      const item = feedback.create(input, { userId: me?.id || '', userName: me?.displayName || '', version: APP_VERSION });

      notifyFeedbackManagers();

      return json(res, 201, { ok: true, id: item.id, message: '收到啦，这条已经送到开发者的反馈收件箱。' });

    } catch (error) { return json(res, error?.status === 413 ? 413 : 400, { ok: false, error: error.message }); }

  }

  if (route.startsWith('/api/feedback/attachment/') && req.method === 'GET') {
    if (!feedbackManager(user()) && (user() || !feedbackAdmin(req))) return json(res, 403, { ok: false, error: '仅服主、服务器管理员或持有管理令牌的人可读' });
    const parts = route.slice('/api/feedback/attachment/'.length).split('/');
    const att = parts.length === 2 ? feedback.getAttachment(decodeURIComponent(parts[0]), decodeURIComponent(parts[1])) : null;
    if (!att) return json(res, 404, { ok: false, error: '找不到该反馈附件' });
    const safeDisp = encodeURIComponent(att.name || att.id);
    res.writeHead(200, {
      'content-type': att.mime || 'application/octet-stream',
      'content-length': att.size,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=300',
      'content-disposition': `${att.isImage ? 'inline' : 'attachment'}; filename*=UTF-8''${safeDisp}`,
    });
    fs.createReadStream(att.filePath).pipe(res);
    return;
  }

  if(route==='/api/feedback/unread'&&req.method==='GET'){const me=user();if(!feedbackManager(me))return json(res,403,{error:'仅服主或服务器管理员可查看反馈'});return json(res,200,{ok:true,...feedback.unread(me.id)});}

  if(route==='/api/feedback/ack'&&req.method==='POST'){const me=user();if(!feedbackManager(me))return json(res,403,{error:'仅服主或服务器管理员可查看反馈'});try{const input=await body(req);const result=feedback.acknowledge(me.id,input.throughSeq);sendUser(me.id,{type:'feedback-pending',...result});return json(res,200,{ok:true,...result});}catch(e){return json(res,400,{error:e.message});}}

  if (route === '/api/feedback/inbox' && req.method === 'GET') {

    if (!feedbackManager(user()) && (user() || !feedbackAdmin(req))) return json(res, 403, { ok: false, error: '仅服主、服务器管理员或持有管理令牌的人可读' });

    return json(res, 200, { ok: true, items: feedback.inbox() });

  }

  if (route.startsWith('/api/feedback/') && req.method === 'POST') {

    if (!feedbackManager(user()) && (user() || !feedbackAdmin(req))) return json(res, 403, { ok: false, error: '没有管理反馈的权限' });

    try {

      const input = await body(req);

      const item=feedback.update(route.slice('/api/feedback/'.length), input.status, input.resolution);notifyFeedbackManagers();return json(res, 200, { ok: true, item });

    } catch (error) { return json(res, 400, { ok: false, error: error.message }); }

  }

  // 手机端后台主动推送长连 SSE 与增量补拉接口（与 sendUser 同源）。
  if (userPushHub.handleHttp(req, res, url, user())) return;

  // 官网读取的发布信息：公开接口，不需要登录（官网本来就是给还没账号的人看的）。

  if (route === '/api/release' && req.method === 'GET') {

    const manifest = updates.read();

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' });

    res.end(JSON.stringify(manifest || { version: '', notes: '', channels: {} }));

    return;

  }

  // 官网的插件下载区：公开接口，列出现在能下的插件包（QQA 连接器、DSH 桥接……）。

  if (route === '/api/plugins' && req.method === 'GET') {

    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' });

    res.end(JSON.stringify({ ok: true, items: await plugins.list() }));

    return;

  }

  // 官网公开插件市场（免登录只读列表与已过审条目下载；不暴露 uploader/ownerId 与举报统计）
  if (route === '/api/public/market/plugins' && req.method === 'GET') {
    const sort = String(url.searchParams.get('sort') || 'hot');
    const q = String(url.searchParams.get('q') || '');
    const kind = String(url.searchParams.get('kind') || 'all');
    const rawItems = await market.list('plugins', {
      sort,
      q,
      userId: '',
      includeDelisted: false,
      mineOnly: false,
    });
    const publicItems = rawItems
      .map((it) => ({
        key: it.key,
        title: it.title || it.key,
        author: it.author || '匿名',
        note: it.note || '',
        tags: Array.isArray(it.tags) ? it.tags : [],
        file: it.file,
        size: Number(it.size) || 0,
        installable: Boolean(it.installable),
        builtin: Boolean(it.builtin),
        downloadCount: Number(it.downloadCount) || 0,
        favoriteCount: Number(it.favoriteCount) || 0,
        commentCount: Number(it.commentCount) || 0,
        rating: Number(it.rating) || 0,
        ratingCount: Number(it.ratingCount) || 0,
        createdAt: Number(it.createdAt) || 0,
        updatedAt: Number(it.updatedAt) || 0,
        downloadUrl: `/api/public/market/plugins/${encodeURIComponent(it.key)}/download`,
      }))
      .filter((it) => {
        if (kind === 'installable') return it.installable;
        if (kind === 'external') return !it.installable;
        return true;
      });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' });
    res.end(JSON.stringify({
      ok: true,
      items: publicItems,
      officialConnectors: await plugins.list(),
      starterUrl: '/downloads/agentchat-plugin-starter.zip',
    }));
    return;
  }

  {
    const pubDlMatch = /^\/api\/public\/market\/plugins\/([^/]+)\/download$/.exec(route);
    if (pubDlMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const key = decodeURIComponent(pubDlMatch[1]);
      const found = market.resolve('plugins', key);
      if (!found) return json(res, 404, { error: '这个插件不存在' });
      if (!market.canDownload('plugins', found.key, '', false)) {
        return json(res, 403, { error: '该插件暂未通过审核或已下架' });
      }
      if (req.method === 'GET') {
        try { market.recordDownload('plugins', found.key); } catch { /* 统计失败不影响下载 */ }
      }
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': found.size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.name)}`,
        'cache-control': 'public, max-age=60',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(found.file);
      req.once('aborted', () => stream.destroy());
      stream.once('error', () => { if (!res.writableEnded) res.destroy(); });
      stream.pipe(res);
      return;
    }
  }

  // 客户端检查更新：传自己现在的版本和平台，返回是否有新版 + 下载地址 + 哈希。

  // 不传 current 时按"这台服务器自己的版本"算 —— 网页版就是这么用的（浏览器只是这台机器的一个视图）。

  // ══ 市场：插件 / 人设 / 主题 ══

  // 内置 + 用户上传 + 评分 + 评论 + 收藏 + 排序。

  // ══ 插件管理（2026-11-09，2026-12-02 安全与模板升级）═════════════════════
  // 用户在「插件」页里安装 / 卸载 / 启停本机插件，以及下载创作者起步模板。
  // 云端公网节点出于安全不执行用户提交的任意 JS，仅在本机 / 桌面端运行。
  {
    if (route === '/api/plugin-runtime/template' && (req.method === 'GET' || req.method === 'HEAD')) {
      const zip = buildStarterPluginZip();
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': zip.length,
        'content-disposition': 'attachment; filename="agentchat-plugin-starter.zip"',
        'cache-control': 'public, max-age=300',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(zip);
      return;
    }

    if (route === '/api/plugin-runtime/list' && req.method === 'GET') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 200, {
          ok: true,
          items: [],
          localOnly: true,
          message: '云端出于安全不直接执行插件代码；请使用桌面客户端本机安装运行，或点击下方「下载」获取插件包。',
        });
      }
      return json(res, 200, { ok: true, items: pluginRuntime.list(), localOnly: false });
    }

    if (route === '/api/plugin-runtime/install' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码；请使用桌面客户端本机运行或点击「下载」。', localOnly: true });
      }
      const input = await body(req);
      try {
        // 两种来源：market（从市场条目装）或 base64（用户直接传 zip）
        let buf;
        let source = 'upload';
        let itemKey = '';
        if (input.marketKey) {
          const found = market.resolve('plugins', String(input.marketKey));
          if (!found) return json(res, 404, { error: '市场里没有这个插件' });
          buf = await fs.promises.readFile(found.file);
          source = 'market';
          itemKey = String(input.marketKey);
        } else if (input.zip) {
          buf = Buffer.from(String(input.zip), 'base64');
        } else {
          return json(res, 400, { error: '缺少插件包' });
        }
        const result = await pluginRuntime.install(buf, { source, itemKey });
        return json(res, 200, { ok: true, ...result });
      } catch (error) {
        return json(res, 400, { error: error.message });
      }
    }

    if (route === '/api/plugin-runtime/uninstall' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码；请使用桌面客户端本机运行或点击「下载」。', localOnly: true });
      }
      const input = await body(req);
      try {
        const result = await pluginRuntime.uninstall(String(input.id || ''));
        return json(res, 200, result);
      } catch (error) { return json(res, 400, { error: error.message }); }
    }

    if (route === '/api/plugin-runtime/enable' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码；请使用桌面客户端本机运行或点击「下载」。', localOnly: true });
      }
      const input = await body(req);
      try {
        const result = await pluginRuntime.setEnabled(String(input.id || ''), input.enabled !== false);
        return json(res, 200, result);
      } catch (error) { return json(res, 400, { error: error.message }); }
    }

    if (route === '/api/plugin-runtime/reload' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码；请使用桌面客户端本机运行或点击「下载」。', localOnly: true });
      }
      const input = await body(req);
      try {
        const result = await pluginRuntime.load(String(input.id || ''));
        return json(res, 200, result);
      } catch (error) { return json(res, 400, { error: error.message }); }
    }

    if (route === '/api/plugin-runtime/panel' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码；请使用桌面客户端本机打开面板。', localOnly: true });
      }
      const input = await body(req);
      const result = pluginRuntime.getPanelBundle(String(input.id || ''));
      return json(res, result.ok ? 200 : 400, result);
    }

    if (route === '/api/plugin-runtime/invoke' && req.method === 'POST') {
      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
      if (PLUGIN_RUNTIME_LOCAL_ONLY) {
        return json(res, 403, { error: '为保障服务器安全，云端不直接执行插件代码。', localOnly: true });
      }
      const input = await body(req);
      const result = await pluginRuntime.invokeRoute(String(input.id || ''), {
        method: input.method,
        subPath: input.subPath,
        body: input.body ?? null,
      });
      return json(res, result.ok ? 200 : (result.status || 400), result);
    }
  }

  // 插件注册的动态路由与面板页面：/api/plugin/<id>/...
  if (route.startsWith('/api/plugin/')) {
    if (PLUGIN_RUNTIME_LOCAL_ONLY) return json(res, 404, { error: '云端未启用插件运行' });
    const parts = route.split('/').filter(Boolean);   // ['api','plugin',id,...]
    if (parts.length >= 4 && parts[3] === 'panel' && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = decodeURIComponent(parts[2] || '');
      const rel = parts.slice(4).map((p) => decodeURIComponent(p)).join('/');
      const asset = pluginRuntime.readPanelAsset(id, rel);
      if (asset) {
        res.writeHead(200, {
          'content-type': asset.contentType,
          'content-length': asset.data.length,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        });
        if (req.method === 'HEAD') { res.end(); return; }
        res.end(asset.data);
        return;
      }
      return json(res, 404, { error: '插件面板或静态资源不存在' });
    }
    if (parts.length >= 3) {
      const handled = await pluginRuntime.handleHttp(req.method, route, req, res, req.method === 'POST' ? await body(req).catch(() => ({})) : null);
      if (handled) return;
    }
    return json(res, 404, { error: '插件没有这个接口' });
  }

  {

    // /api/market/:type

    const listMatch = /^\/api\/market\/(plugins|personas|themes|fishmods)$/.exec(route);

    if (listMatch) {

      const type = listMatch[1];

      const me = user() || accounts.user(String(url.searchParams.get('token') || ''));

      if (!me) return json(res, 401, { error: '请先登录' });

      if (req.method === 'GET') {

        const items = await market.list(type, {

          sort: String(url.searchParams.get('sort') || 'hot'),

          q: String(url.searchParams.get('q') || ''),

          userId: me.id,

          favoritesOnly: url.searchParams.get('favorites') === '1',

          // 「我的作品」：包含已下架的，作者自己要能看到

          mineOnly: url.searchParams.get('mine') === '1',

          includeDelisted: url.searchParams.get('mine') === '1'

        });

        return json(res, 200, { ok: true, type, items });

      }

      if (req.method === 'POST') {

        // 上传：原始二进制 + X-File-Name，其余元数据走 query。

        if (!accountAllowsUpload(me.id)) return json(res, 429, { error: '今天上传得有点多，明天再来' });

        let data;

        try { data = await rawBody(req, 30 * 1024 * 1024); }

        catch (error) { return json(res, 413, { error: error.message || '文件不能超过 30MB' }); }

        let originalName = '';

        try { originalName = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { originalName = String(req.headers['x-file-name'] || ''); }

        const result = await market.upload(type, {

          data,

          originalName,

          title: String(url.searchParams.get('title') || ''),

          note: String(url.searchParams.get('note') || ''),

          tags: String(url.searchParams.get('tags') || ''),

          author: me.displayName || me.id,

          ownerId: me.id,

          ownerName: me.displayName || me.id

        });

        return json(res, 201, { ok: true, ...result });

      }

      return json(res, 405, { error: '不支持的请求' });

    }



    if(route==='/api/market/fishmods/sandbox'&&req.method==='POST'){
      const me=user();if(!me)return json(res,401,{error:'请先登录'});if(!isAdminUser(req,me))return json(res,403,{error:'只有管理员可以送审沙箱'});
      const input=await body(req);try{return json(res,200,{ok:true,...market.stageMod(String(input.key||''),me.id)});}catch(e){return json(res,400,{error:e.message});}
    }
    // 管理员审核：列出待审核 + 通过/驳回

    if (route === '/api/market/review' && req.method === 'GET') {

      const me = user();

      if (!me) return json(res, 401, { error: '请先登录' });

      if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能看审核列表' });

      const type = String(url.searchParams.get('type') || 'plugins');

      const items = market.listPending(type);

      return json(res, 200, { ok: true, items });

    }

    if (route === '/api/market/review' && req.method === 'POST') {

      const me = user();

      if (!me) return json(res, 401, { error: '请先登录' });

      if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能审核' });

      const input = await body(req);

      const type = String(input.type || '');

      const key = String(input.key || '');

      const status = String(input.status || '');

      if (!['approved', 'rejected'].includes(status)) return json(res, 400, { error: '状态只能是 approved 或 rejected' });

      try {

        const result = market.setReview(type, key, status, me.id);

        return json(res, 200, { ok: true, ...result });

      } catch (error) { return json(res, 400, { error: error.message }); }

    }



    // /api/market/:type/:key/:action（作者更新 / 下架）

    const ownerActionMatch = /^\/api\/market\/(plugins|personas|themes|fishmods)\/([^/]+)\/(replace|owner-delist)$/.exec(route);

    if (ownerActionMatch) {

      const [, type, rawKey, action] = ownerActionMatch;

      const key = decodeURIComponent(rawKey);

      const me = user();

      if (!me) return json(res, 401, { error: '请先登录' });

      try {

        if (action === 'replace' && req.method === 'POST') {

          // 作者替换已有作品不占新投稿额度；所有权与大小仍由 market.replace 校验。

          let data;

          try { data = await rawBody(req, 30 * 1024 * 1024); }

          catch (error) { return json(res, 413, { error: error.message || '文件不能超过 30MB' }); }

          let originalName = '';

          try { originalName = decodeURIComponent(String(req.headers['x-file-name'] || '')); }

          catch { originalName = String(req.headers['x-file-name'] || ''); }

          const result = await market.replace(type, key, {

            data,

            originalName,

            title: String(url.searchParams.get('title') || ''),

            note: String(url.searchParams.get('note') || ''),

            tags: String(url.searchParams.get('tags') || ''),

            userId: me.id

          });

          return json(res, 200, { ok: true, ...result });

        }

        if (action === 'owner-delist' && req.method === 'POST') {

          const input = await body(req);

          const result = market.setOwnerDelisted(type, key, me.id, input.delisted === true);

          return json(res, 200, { ok: true, ...result });

        }

        return json(res, 405, { error: '不支持的请求' });

      } catch (error) {

        return json(res, 400, { error: error.message });

      }

    }



    // /api/market/:type/:key

    const itemMatch = /^\/api\/market\/(plugins|personas|themes|fishmods)\/([^/]+)$/.exec(route);

    if (itemMatch) {

      const [, type, rawKey] = itemMatch;

      const key = decodeURIComponent(rawKey);

      const me = user() || accounts.user(String(url.searchParams.get('token') || ''));

      if (!me) return json(res, 401, { error: '请先登录' });

      if (req.method === 'GET') {

        const detail = await market.detail(type, key, me.id, isAdminUser(req, me));

        if (!detail) return json(res, 404, { error: '这个条目不存在' });

        return json(res, 200, { ok: true, ...detail });

      }

      if (req.method === 'DELETE') {
        try {
          const canModerate = !!(me.admin || me.isAdmin);
          const result = market.remove(type, key, me.id, canModerate);
          return json(res, 200, { ok: true, ...result });
        } catch (error) {
          return json(res, 400, { error: error.message });
        }
      }

      return json(res, 405, { error: '不支持的请求' });

    }



    // /api/market/:type/:key/action

    const actionMatch = /^\/api\/market\/(plugins|personas|themes|fishmods)\/([^/]+)\/(download|apply|rate|comment|favorite|report)$/.exec(route);

    if (actionMatch) {

      const [, type, rawKey, action] = actionMatch;

      const key = decodeURIComponent(rawKey);

      const me = user() || accounts.user(String(url.searchParams.get('token') || ''));

      if (!me) return json(res, 401, { error: '请先登录' });



      if (action === 'download' && (req.method === 'GET' || req.method === 'HEAD')) {

        const found = market.resolve(type, key);

        if (!found) return json(res, 404, { error: '这个条目不存在' });

        if (!market.canDownload(type,key,me.id,isAdminUser(req,me))) return json(res,403,{error:'投稿尚未审核通过'});
        market.recordDownload(type, key);

        const contentType = ['plugins','fishmods'].includes(type) ? 'application/zip' : type === 'personas' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8';

        const headers = {

          'content-type': contentType,

          'content-length': found.size,

          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.name)}`,

          'cache-control': 'private, max-age=60'

        };

        res.writeHead(200, headers);

        if (req.method === 'HEAD') { res.end(); return; }

        const stream = fs.createReadStream(found.file);

        req.once('aborted', () => stream.destroy());

        stream.once('error', () => { if (!res.writableEnded) res.destroy(); });

        stream.pipe(res);

        return;

      }



      if (action === 'apply' && req.method === 'GET' && !['plugins','fishmods'].includes(type)) {

        const content = market.readContent(type, key);

        if (!content) return json(res, 404, { error: '这个条目不存在' });

        // 套用 = 实际用上了，也算一次下载（Nono：不然下载量是摆设）

        try { market.recordDownload(type, key); } catch { /* 统计失败不影响套用 */ }

        return json(res, 200, { ok: true, type, key, content });

      }



      if (action === 'rate' && req.method === 'POST') {

        const input = await body(req);

        return json(res, 200, { ok: true, ...market.rate(type, key, me.id, input.value) });

      }



      if (action === 'comment' && req.method === 'POST') {

        const input = await body(req);

        const entry = market.comment(type, key, { id: me.id, displayName: me.displayName }, input.text, input.rating);

        return json(res, 201, { ok: true, comment: entry });

      }



      if (action === 'favorite' && req.method === 'POST') {

        return json(res, 200, { ok: true, ...market.toggleFavorite(type, key, me.id) });

      }



      if (action === 'report' && req.method === 'POST') {

        const input = await body(req);

        const result = market.report(type, key, me.id, input.reason);

        return json(res, 200, { ok: true, ...result });

      }



      if (action === 'comment' && req.method === 'DELETE') {

        const input = await body(req);

        return json(res, 200, market.deleteComment(type, key, String(input.id || ''), me.id, !!(me.admin || me.isAdmin)));

      }



      return json(res, 405, { error: '不支持的请求' });

    }

  }

  // ══ 市场管理（仅管理员）══

  if (route === '/api/admin/market' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!isAdminUser(req, me)) return json(res, 403, { error: '只有管理员可以看' });

    const items = [];

    for (const type of ['plugins', 'personas', 'themes', 'fishmods']) {

      const list = await market.list(type, { sort: 'new', userId: me.id, includeDelisted: true });

      for (const item of list) items.push({ ...item, type });

    }

    return json(res, 200, { ok: true, items, thresholds: market.thresholds() });

  }

  if (route === '/api/admin/market/moderate' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!isAdminUser(req, me)) return json(res, 403, { error: '只有管理员可以操作' });

    const input = await body(req);

    const type = String(input.type || '');

    const key = String(input.key || '');

    const action = String(input.action || '');

    if (!['plugins', 'personas', 'themes', 'fishmods'].includes(type) || !key) return json(res, 400, { error: '参数不完整' });

    if (action === 'delete') return json(res, 200, { ok: true, ...market.remove(type, key, me.id, true) });

    if (action === 'thresholds') {

      return json(res, 200, { ok: true, ...market.setThresholds(input) });

    }

    if (action === 'delist' || action === 'restore') {

      return json(res, 200, { ok: true, ...market.setDelisted(type, key, action === 'delist') });

    }

    return json(res, 400, { error: '不认识的操作' });

  }

  // ══ 记忆库：镜像 + 查询 + 编辑 + 搜索 ══

  {

    const memMatch = /^\/api\/memory(?:\/([\w.-]+))?(?:\/([\w.-]+))?$/.exec(route);

    if (memMatch) {

      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

      const [, botId, entryId] = memMatch;



      // 记忆只给本人看：平台可以镜像，但绝不能让别人的号读到你的记忆。

      const mine = (id) => accounts.agentOwner(id) === me.id;

      if (!botId && req.method === 'GET') {

        return json(res, 200, { ok: true, bots: memory.list().filter((item) => mine(item.agentId)) });

      }

      if (botId && !entryId && req.method === 'GET') {

        if (!mine(botId)) return json(res, 403, { error: '这个 Bot 不是你的' });

        const found = memory.read(botId);

        if (!found) return json(res, 200, { ok: true, agentId: botId, name: '', persona: '', entries: [] });

        return json(res, 200, { ok: true, ...found });

      }

      if (botId && !entryId && req.method === 'POST') {

        if (!mine(botId)) return json(res, 403, { error: '这个 Bot 不是你的' });

        const input = await body(req, 512 * 1024);

        if (input.persona !== undefined) {

          const nativeApiBot = input.applyToBot === true && apiBots.get(me.id, botId);

          if (nativeApiBot) apiBots.update(me.id, botId, { systemPrompt: String(input.persona || '') });

          const result = memory.setPersona(botId, input.persona, { silent: input.applyToBot === true });

          if (input.applyToBot === true && !nativeApiBot) memory.markApply(botId, 'persona', { text: result.persona || '' });

          return json(res, 200, { ok: true, ...result });

        }

        const entry = memory.add(botId, input);

        if (input.applyToBot === true) memory.markApply(botId, 'add', entry);

        return json(res, 200, { ok: true, entry });

      }

      if (botId && entryId && req.method === 'PATCH') {

        if (!mine(botId)) return json(res, 403, { error: '这个 Bot 不是你的' });

        const input = await body(req);

        return json(res, 200, { ok: true, entry: memory.update(botId, entryId, input) });

      }

      if (botId && entryId && req.method === 'DELETE') {

        if (!mine(botId)) return json(res, 403, { error: '这个 Bot 不是你的' });

        return json(res, 200, memory.remove(botId, entryId));

      }

      return json(res, 405, { error: '不支持的请求' });

    }

    // 搜索走单独的路由，参数 ?q=

    if (route === '/api/memory-search' && req.method === 'GET') {

      const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

      const q = String(url.searchParams.get('q') || '');

      const hits = memory.search(q).filter((hit) => accounts.agentOwner(hit.agentId) === me.id);

      return json(res, 200, { ok: true, q, hits });

    }

  }

  // ── UI 热更新（2026-11-05）─────────────────────────────────

  // 客户端装在 asar 里，platform-ui 改不了。这里允许把新的 UI 文件写进

  // 可写的覆盖目录，服务重启后仍然生效，用户不用重新下载安装包。

  if (route === '/api/ui/hot-update' && req.method === 'POST') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能推送 UI 更新' });

    // UI 热更新包有几百 KB，走 rawBody 绕过 body() 的 64KB 限制

    const raw = await rawBody(req, 20 * 1024 * 1024);

    let input;

    try { input = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: '请求体不是合法 JSON' }); }

    const files = input.files;

    if (!files || typeof files !== 'object') return json(res, 400, { error: '缺少 files' });

    let written = 0;

    const errors = [];

    for (const [name, b64] of Object.entries(files)) {

      const clean = String(name).replace(/\\/g, '/');

      if (clean.startsWith('/') || clean.includes('..')) { errors.push(clean + ': 路径非法'); continue; }

      try {

        const target = path.join(UI_OVERRIDE_DIR, clean);

        fs.mkdirSync(path.dirname(target), { recursive: true });

        fs.writeFileSync(target, Buffer.from(String(b64), 'base64'));

        written += 1;

      } catch (error) { errors.push(clean + ': ' + error.message); }

    }

    // 版本标记，客户端可用来判断要不要刷新

    try {

      fs.mkdirSync(UI_OVERRIDE_DIR, { recursive: true });

      fs.writeFileSync(path.join(UI_OVERRIDE_DIR, '.version'), String(input.version || Date.now()));

    } catch { /* 忽略 */ }

    return json(res, 200, { ok: true, written, errors });

  }

  if (route === '/api/health' && req.method === 'GET') {

    return json(res, 200, { ok: true, ts: Date.now(), service: 'agentchat' });

  }

  if (route === '/api/ui/version' && req.method === 'GET') {

    let version = '';

    try { version = fs.readFileSync(path.join(UI_OVERRIDE_DIR, '.version'), 'utf8').trim(); } catch { /* 没覆盖 */ }

    return json(res, 200, { ok: true, version, service: 'agentchat', ...(isLocalRequest(req) ? { dir: UI_OVERRIDE_DIR, busy: collabRoutes.getRunningCount() > 0 || apiBots.busy.size > 0 } : {}) });

  }


  if (route === '/api/update/check' && req.method === 'GET') {

    const platform = url.searchParams.get('platform') === 'android' ? 'android' : 'win';

    let current = String(url.searchParams.get('current') || '').trim();

    if (!current) {

      // 没传当前版本时不能拿 Windows 的 APP_VERSION 顶替安卓，

      // 否则安卓永远被判成"已是最新"（2.0.0 > 1.0.15）。

      const manifest = updates.read ? updates.read() : null;

      const channel = manifest?.channels?.[platform];

      current = platform === 'android' ? (channel?.version || '0.0.0') : APP_VERSION;

    }

    const localOnlyCheck = url.searchParams.get('localOnly') === '1';
    const bypassCache = url.searchParams.get('refresh') === '1';
    const hasLocalManifest = Boolean(updates.read && updates.read());
    const localInfo = resolveUpdateCheck(platform, current);
    if (!hasLocalManifest && !localInfo?.latest) {
      if (!localOnlyCheck) {
        const officialInfo = await fetchOfficialUpdateFallback(platform, current, { bypassCache });
        if (officialInfo) {
          return json(res, 200, { ...officialInfo, ok: true, platform, appVersion: APP_VERSION });
        }
        return json(res, 200, {
          ok: true,
          platform,
          appVersion: APP_VERSION,
          ...localInfo,
          checkFailed: true,
          updateSource: 'official-fallback-failed',
          error: '无法连接官方更新服务器（agent-chat.top），请检查网络或代理设置后重试',
        });
      }
    }

    return json(res, 200, { ok: true, platform, appVersion: APP_VERSION, ...localInfo });

  }

  // 发布管理只给本机：远端访客不能替换所有人的安装包。

  if (route === '/api/update' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!localOnly(req)) return json(res, 403, { error: '只有在这台电脑上才能管理更新' });

    return json(res, 200, { ok: true, ...updates.summary(), appVersion: updates.appVersion });

  }

  if (route === '/api/update/publish' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!localOnly(req)) return json(res, 403, { error: '只有在这台电脑上才能发布更新' });

    const input = await body(req);

    try {

      // 顺手把当前这份 app.asar 压成增量包 —— 发布一次就自动带上，不用另开步骤。

      // 打包失败（比如开发树里根本没有 asar）不影响正常发布，只是没有小包。

      try {

        const candidates = [String(process.env.QQA_PATCH_ASAR || '').trim()];

        // 打包后 ROOT 就是 ...\resources\app.asar 本身；开发树里它是 src 的上一级目录。

        if (/\.asar$/i.test(ROOT)) candidates.push(ROOT);

        else if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'app.asar'));

        const asarPath = candidates.find((item) => item && fs.existsSync(item));

        if (asarPath) {

          const info = await updates.buildPatch({ asarPath, version: input.version });

          console.log(`[update] 增量包 ${info.name}：${info.size} B（原 ${info.rawSize} B）`);

        }

      } catch (error) { console.warn('[update] 增量包生成失败：', error.message); }

      const manifest = await updates.publish({ version: input.version, notes: input.notes, force: input.force });

      // 在线的人都推一条，界面立刻能弹「有新版本」+ 左下角小提示。

      // 每个连接按自己的平台取详情：桌面壳要 exe/zip，安卓要 apk，字段跟 /api/update/check 保持一致。

      for (const items of sockets.values()) {

        for (const item of items) {

          if (item.role !== 'user') continue;

          const platform = item.platform === 'android' ? 'android' : 'win';

          send(item.socket, { type: 'update-available', ...resolveUpdateCheck(platform, item.appVersion || '') });

        }

      }

      return json(res, 200, { ok: true, ...updates.summary() });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  if (route === '/api/update/broadcast' && req.method === 'POST') {
    const me = user();
    if (!hasLocalAdminSecret(req) && !(me && (me.admin === true || String(me.id) === '21240935'))) {
      return json(res, 403, { error: '只有管理员或持有本机管理令牌的脚本才能推送更新提醒' });
    }
    let notified = 0;
    let latestVersion = '';
    for (const items of sockets.values()) {
      for (const item of items) {
        if (item.role !== 'user' || item.socket.readyState !== WebSocket.OPEN) continue;
        const platform = item.platform === 'android' ? 'android' : 'win';
        const info = resolveUpdateCheck(platform, item.appVersion || '');
        if (info?.latest) latestVersion = info.latest;
        if (info?.available) {
          send(item.socket, { type: 'update-available', ...info });
          notified += 1;
        }
      }
    }
    return json(res, 200, { ok: true, version: latestVersion, notified });
  }

  // 只改网盘链接：网盘分享会过期、会被限流，改个链接不该重发一整版。

  if (route === '/api/update/mirrors' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!localOnly(req)) return json(res, 403, { error: '只有在这台电脑上才能改网盘地址' });

    const input = await body(req);

    try {

      const manifest = updates.setMirrors(input.mirrors ?? []);

      return json(res, 200, { ok: true, version: manifest.version, mirrors: manifest.mirrors });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  // 诊断：这台服务器上到底有几个账号、请求是从哪来的。

  // 加不上好友最常见的原因不是搜索坏了，而是两边连的不是同一台服务器 ——

  // 这个接口让人一眼看出「我在谁的服务器上」。

  if (route === '/api/whoami-server' && req.method === 'GET') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const groupCount = Object.keys(accounts.groups || {}).length;

    // 当前在线：真人连接数 + 在线 Bot 数，放在服务器信息里一起返回。

    const usersOnline = [...sockets.keys()].filter((id) => isUserOnline(id)).length;

    const agentsOnline = accounts.accounts.reduce((sum, account) => {

      return sum + (account.agents || []).filter((agent) => agentStatus(account.id, agent.id).online).length;

    }, 0);

    return json(res, 200, {

      ok: true,

      server: PUBLIC_ORIGIN || requestOrigin(req),

      accounts: accounts.accounts.length,

      groups: groupCount,

      usersOnline,

      agentsOnline,

      onlineTotal: usersOnline + agentsOnline,

      local: localOnly(req),

      host: os.hostname(),

      version: APP_VERSION

    });

  }

  // 二维码：设置页把「公网地址」变成一张图，手机相机一扫就在浏览器里打开。

  // 手机 App 里手动输入地址太容易填错，尤其是一长串 https。

  if (route === '/api/qr' && req.method === 'GET') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const text = String(url.searchParams.get('text') || '').trim().slice(0, 300);

    if (!text) return json(res, 400, { error: '请提供要编码的内容' });

    try {

      const svg = qrSvg(text, { scale: 6, margin: 3 });

      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'private, max-age=600' });

      res.end(svg);

    } catch (error) { return json(res, 400, { error: error.message }); }

    return;

  }

  if (route === '/api/network' && req.method === 'GET') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const list = lanAddresses();

    // 对外能用的地址：优先固定网址，其次正在跑的临时隧道。

    // 手机用流量、或者家里 Wi-Fi 和电脑不是同一个的时候，局域网地址一定连不上 ——

    // 所以「给朋友的邀请」必须拿这一条，不能拿 192.168.x.x 那条。

    const fixedOrigin = PUBLIC_ORIGIN || tunnel.fixed?.origin || '';

    const tunnelState = tunnel.snapshot();

    const tunnelOrigin = tunnelState.status === 'running' ? String(tunnelState.url || '') : '';

    return json(res, 200, {

      ok: true, port: PORT, host: HOST, tls: TLS_ON, publicOrigin: PUBLIC_ORIGIN || '', scheme: SCHEME,

      // 外网可达地址（局域网访客也能看一眼，反正它不是内网 IP）。

      publicUrl: fixedOrigin || tunnelOrigin || '',

      publicKind: fixedOrigin ? 'fixed' : tunnelOrigin ? 'tunnel' : '',

      // 只有坐在这台电脑前的人才能看到局域网地址/隧道开关 —— 远端访客看到也没用，

      // 还会把自己的内网 IP 暴露给所有登录用户。

      admin: localOnly(req),

      addresses: localOnly(req) ? list : [], origins: localOnly(req) ? list.map((ip) => `${SCHEME}://${ip}:${PORT}`) : [],

      // 一键公网访问：只有本机管理员能看到真实状态和按钮。

      tunnel: localOnly(req) ? tunnelState : {

        status: fixedOrigin ? 'fixed' : 'unavailable',

        url: fixedOrigin

      }

    });

  }

  if (route === '/api/tunnel' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!localOnly(req)) return json(res, 403, { error: '只有在这台电脑上才能开关公网访问' });

    const input = await body(req);

    // 固定网址设置：{action:'set-fixed', hostname, tunnel, credentials?} / {action:'clear-fixed'}

    if (input.action === 'set-fixed') {

      const hostname = String(input.hostname || '').trim().toLowerCase();

      const name = String(input.tunnel || '').trim();

      if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(hostname)) return json(res, 400, { error: '域名格式不对，像 chat.example.com 这样填。' });

      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return json(res, 400, { error: '隧道名只能用字母数字和 - _，长度 1-64。' });

      const credentials = String(input.credentials || '').trim();

      if (credentials && !fs.existsSync(credentials)) return json(res, 400, { error: `找不到凭据文件：${credentials}` });

      tunnel.stop();

      tunnel.saveFixed({ mode: 'named', hostname, tunnel: name, credentials });

      const state = await tunnel.start();

      return json(res, 200, { ok: true, tunnel: state });

    }

    if (input.action === 'clear-fixed') {

      await tunnel.stopHard();

      tunnel.saveFixed(null);

      return json(res, 200, { ok: true, tunnel: tunnel.snapshot() });

    }

    const state = input.action === 'stop' ? await tunnel.stopHard() : await tunnel.start();

    return json(res, 200, { ok: true, tunnel: state });

  }

  // 固定网址向导：POST 开始/取消，GET 轮询进度（授权那一步要等人在浏览器点）。

  if (route === '/api/tunnel/setup' && (req.method === 'GET' || req.method === 'POST')) {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!localOnly(req)) return json(res, 403, { error: '只有在这台电脑上才能配置固定网址' });

    if (req.method === 'GET') return json(res, 200, { ok: true, setup: tunnelSetup.snapshot(), tunnel: tunnel.snapshot() });

    const input = await body(req);

    if (input.action === 'cancel') { tunnelSetup.cancel(); return json(res, 200, { ok: true, setup: tunnelSetup.snapshot() }); }

    const hostname = String(input.hostname || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');

    const name = String(input.tunnel || 'agent-chat').trim();

    if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(hostname)) return json(res, 400, { error: '域名格式不对，要像 chat.example.com 这样。' });

    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return json(res, 400, { error: '隧道名只能用字母数字和 - _。' });

    await tunnel.stopHard();

    // 授权那一步要等人，不能在 HTTP 请求里干等五分钟 —— 后台跑，前端轮询 GET。

    tunnelSetup.begin({ hostname, tunnelName: name }).then(async (setup) => {

      if (setup.phase !== 'done') return;

      tunnel.fixed = tunnel.readFixed();

      await tunnel.start();

    }).catch(() => { /* 状态里已经有错误了 */ });

    return json(res, 200, { ok: true, setup: tunnelSetup.snapshot() });

  }

  if (route === '/api/reactions' && req.method === 'GET') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    const ids = String(url.searchParams.get('ids') || '').split(',').map(id => id.trim()).filter(Boolean).slice(0, 200);
    return json(res, 200, { ok: true, items: reactions.getMany(ids, me.id), set: REACTION_SET });
  }

  if (route === '/api/reactions/toggle' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    const input = await body(req);
    const messageId = String(input?.messageId || '');
    const emoji = String(input?.emoji || '');
    const chatKey = String(input?.chatKey || '');
    const recipients = new Set([me.id]);
    if (chatKey.startsWith('group:')) {
      const group = accounts.groups[chatKey.split(':')[1] || ''];
      if (!group || !group.members.includes(me.id)) return json(res, 403, { error: '无权访问该群聊' });
      for (const id of group.members) recipients.add(id);
    } else if (chatKey.startsWith('friend:')) {
      const peerId = chatKey.slice(7);
      if (!accounts.accounts.find(account => account.id === me.id)?.friends?.includes(peerId)) return json(res, 403, { error: '无权访问该会话' });
      recipients.add(peerId);
    } else if (!chatKey.startsWith('bot:') && !chatKey.startsWith('apiBot:')) {
      return json(res, 400, { error: '会话参数无效' });
    }
    const result = reactions.toggle(messageId, me.id, emoji);
    if (!result.ok) return json(res, 400, { error: result.error || '操作失败' });
    for (const id of recipients) sendUser(id, { type: 'reaction-updated', messageId, emoji, by: me.id, reactions: reactions.get(messageId, id) });
    return json(res, 200, result);
  }

  if (route === '/api/me' && req.method === 'GET') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    return json(res, 200, { ok: true, user: me, agent: connected(me.id) });

  }

  // 改自己的昵称/头像/绑定 QQ：只影响别人看到的名片，聊天记录里的旧名字保持原样。

  if (route === '/api/me' && req.method === 'PATCH') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const profile = await accounts.updateProfile(bearer(req), { displayName: input.displayName, avatar: input.avatar, qq: input.qq });

    // 好友名册、群成员栏、以后新发的消息都要立刻用上新名字，所以广播给相关的人。

    broadcastProfile(me.id, profile);

    return json(res, 200, { ok: true, user: profile });

  }

  if (route === '/api/me/password' && req.method === 'POST') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    await accounts.changePassword(bearer(req), { oldPassword: input.oldPassword, newPassword: input.newPassword });

    return json(res, 200, { ok: true });

  }



  if(route==='/api/fish-thought'&&req.method==='POST'){

    const me=user();if(!me)return json(res,401,{error:'请先登录'});const input=await body(req),id=String(input.id||''),lease=activeFish(me.id,'api',id);if(!apiBots.get(me.id,id))return json(res,404,{error:'Bot不存在'});if(!lease||lease.clientId!==input.clientId)return json(res,423,{error:'只有当前鱼缸陪伴窗口可发起心声'});

    try{if(apiBots.busy.has(id))return json(res,409,{error:'Bot正在回复'});reserveFishThought(me.id,'api',id);const controller=new AbortController();res.on('close',()=>controller.abort());const result=await apiBots.chat(me.id,id,String(input.sessionId||''),'【内部生活观察，不是主人发言】看看自己正在做的事，有想说的话就自然说一句，没有就输出[沉默]。',{thought:true,context:String(input.context||'').slice(0,2000),signal:controller.signal});return json(res,200,{ok:true,...result,text:result.text.trim()==='[沉默]'?'':result.text.slice(0,240)});}catch(e){return json(res,400,{error:e.message});}

  }

  if(route==='/api/fish-economy'){

    const me=user();if(!me)return json(res,401,{error:'请先登录'});

    try{if(req.method==='GET'){const data=fishWorlds.wallet(me.id),requestId=url.searchParams.get('requestId');if(requestId&&!/^[a-zA-Z0-9-]{16,80}$/.test(requestId))return json(res,400,{error:'操作编号不正确'});return json(res,200,{garden:data.state,...(requestId?{request:{id:requestId,committed:data.requests.includes(requestId)}}:{})});}

      if(req.method==='POST')return json(res,200,fishWorlds.economy(me.id,await body(req)));

      return json(res,405,{error:'请求方式不支持'});

    }catch(error){return json(res,400,{error:error.message});}

  }

  // 鱼缸在线人数：页面在线 + 当前有效的陪伴租约，按账号去重。
  // 只返回人数和匿名化的 Bot 数，不暴露任何账号、昵称或房间内容。
  if (route === '/api/fish-online' && req.method === 'GET') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    const now = Date.now();
    pruneFishRoomPresence();
    const owners = new Set(fishRoomPresence.keys());
    let bots = 0;
    for (const [key, entry] of fishPresence) {
      if (!entry || !(entry.until > now)) { fishPresence.delete(key); continue; }
      try {
        const parsed = JSON.parse(key);
        if (Array.isArray(parsed) && parsed[0]) owners.add(String(parsed[0]));
        bots += 1;
      } catch { /* 忽略坏键 */ }
    }
    return json(res, 200, { ok: true, people: owners.size, bots });
  }

  // 鱼缸页面在线心跳：进入页面 / 定时上报，都算在线。
  if (route === '/api/fish-online/heartbeat' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    try {
      const input = await body(req);
      markFishRoomOnline(me.id, input?.clientId);
      return json(res, 200, { ok: true });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }

  // 离开鱼缸页面时主动下线（浏览器关页不一定能保证到达，所以还有 TTL 兜底）。
  if (route === '/api/fish-online/leave' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    fishRoomPresence.delete(String(me.id));
    return json(res, 200, { ok: true });
  }

  if(route==='/api/fish-presence'&&req.method==='POST'){

    const me=user();if(!me)return json(res,401,{error:'请先登录'});

    try{const input=await body(req),{type,id,clientId}=input;

      if(!(type==='api'?apiBots.get(me.id,id):type==='local'&&accounts.agentOwner(id)===me.id))return json(res,404,{error:'Bot 不存在'});

      if(typeof clientId!=='string'||clientId.length>80)return json(res,400,{error:'陪伴会话不正确'});

      const key=presenceKey(me.id,type,id),current=activeFish(me.id,type,id);

      if(input.active===false){if(current?.clientId===clientId)fishPresence.delete(key);return json(res,200,{ok:true});}

      if(current&&current.clientId!==clientId)return json(res,409,{error:'她正在另一处鱼缸陪伴，请先在那边结束陪伴'});

      if(type==='api'&&apiBots.busy.has(id))return json(res,409,{error:'请等外部回复结束后再进入陪伴'});

      fishPresence.set(key,{clientId,until:Date.now()+120000});return json(res,200,{ok:true});

    }catch(error){return json(res,400,{error:error.message});}

  }

  if(route==='/api/fish-world'){

    const me=user();if(!me)return json(res,401,{error:'请先登录'});

    try{

      const type=url.searchParams.get('type'),id=url.searchParams.get('id');

      const owned=type==='api'?!!apiBots.get(me.id,id):type==='local'&&accounts.agentOwner(id)===me.id;

      if(!owned)return json(res,404,{error:'Bot 不存在或不属于你'});

      if(req.method==='GET')return json(res,200,{ok:true,...fishWorlds.get(me.id,type,id)});

      if(req.method==='PUT'){const input=await body(req);return json(res,200,{ok:true,...fishWorlds.put(me.id,type,id,input.state,input.revision)});}

      return json(res,405,{error:'请求方式不支持'});

    }catch(error){return json(res,error.status||400,{error:error.message});}

  }



  // ═══ 已保存 API 渠道（服务端加密保存与复用）═══════════════════

  if (route === '/api/api-profiles' && req.method === 'GET') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    return json(res, 200, { ok: true, profiles: listOwnerApiProfiles(me.id) });
  }

  if ((route === '/api/api-profiles/models' || route === '/api/apibots/local-models') && req.method === 'POST') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    try {
      const input = await body(req, 64 * 1024);
      const cred = (input?.apiProfileId || input?.sourceBotId)
        ? resolveOwnerApiCredential(me.id, input)
        : null;
      if ((input?.apiProfileId || input?.sourceBotId) && !cred) {
        return json(res, 400, { error: '所选 API 渠道不存在或无权访问' });
      }
      const baseUrl = normalizeProfileUrl(input?.baseUrl || cred?.baseUrl || '');
      if (!baseUrl) return json(res, 400, { error: '请先填写 API 地址' });
      validateApiUrl(baseUrl);
      if (route === '/api/apibots/local-models' && (!isLocalRequest(req) || !isLoopbackApiUrl(baseUrl))) {
        return json(res,403,{ error:'请从电脑客户端获取本机模型' });
      }
      const apiType = String(input?.apiType || cred?.apiType || 'openai').trim();
      const explicitKey = String(input?.apiKey || '').trim();
      const apiKey = explicitKey || cred?.apiKey || '';
      const { models, warning } = await fetchRemoteModelsList({ baseUrl, apiType, apiKey });
      if (explicitKey && models.length > 0) {
        try { apiProfiles.remember(me.id, { apiType, baseUrl, apiKey }); } catch { /* ignore */ }
      }
      return json(res, 200, {
        ok: true,
        models,
        profiles: listOwnerApiProfiles(me.id),
        ...(models.length ? {} : { warning: warning || '未获取到模型列表' }),
      });
    } catch (error) {
      return json(res, error?.status || 400, { error: error?.message || '拉取模型失败' });
    }
  }

  const apiProfileDelMatch = route.match(/^\/api\/api-profiles\/([^/]+)$/);
  if (apiProfileDelMatch && req.method === 'DELETE') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    const profileId = decodeURIComponent(apiProfileDelMatch[1]);
    if (!apiProfiles.remove(me.id, profileId)) {
      return json(res, 404, { error: '该 API 渠道记录不存在' });
    }
    return json(res, 200, { ok: true, profiles: listOwnerApiProfiles(me.id) });
  }

  // ═══ 通用 API Bot ═════════════════════════════════════

  if (route === '/api/apibots' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    // request-id-v1：前端 offline-queue 通过此响应头探测服务端是否支持断线续接，决定重连后能否安全重放。
    res.setHeader('x-agentchat-chat-resume', 'request-id-v1');
    return json(res, 200, { ok: true, bots: apiBots.list(me.id) });

  }

  if (route === '/api/apibots' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    try {

      const input = await body(req, 1024 * 1024);

      if (input.localProfile) {

        if (!isLocalRequest(req)) return json(res, 403, { error: '只能在这台电脑上导入 QQ Agent 数据' });

        const dir = String(input.localProfile).trim();

        if (!path.isAbsolute(dir)) return json(res, 400, { error: '数据目录必须是绝对路径' });

        const check = assertSafeImportDir(dir);

        if (!check.ok) return json(res, 400, { error: check.error });

        // 兼容旧客户端的 apiKey: 'local'，密钥只在本机服务读取并加密。

        const profile = readQqaProfile(dir);

        input.apiKey = profile.apiKey;

      } else {

        injectApiProfileKey(me.id, input);

      }

      if (input.deviceModel === true && (!isLocalRequest(req) || !isLoopbackApiUrl(input.baseUrl) || input.localProfile)) {
        return json(res,403,{error:'请在运行模型的电脑上创建本机助手'});
      }
      const bot = apiBots.create(me.id, input);
      rememberSavedApiBotProfile(me.id, bot, input);

      // 给 API Bot 挂个影子 agent，这样它能被拉进群、出现在群成员里

      try { await accounts.registerApiBotShadow(me.id, bot.id, bot.name); } catch { /* 不影响创建 */ }

      return json(res, 201, { ok: true, bot });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  if (route === '/api/apibots/proactive/inbox' && req.method === 'GET') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    return json(res, 200, { ok: true, items: apiBots.proactive ? apiBots.proactive.getInbox(me.id) : [] });
  }

  if (route === '/api/apibots/proactive/ack' && req.method === 'POST') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    const input = await body(req);
    apiBots.proactive?.ackInbox?.(me.id, input?.ids);
    return json(res, 200, { ok: true });
  }

  if (route.startsWith('/api/apibots/') && route !== '/api/apibots/import-qqa') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const rest = route.slice('/api/apibots/'.length);

    const [rawId, sub, extra] = rest.split('/');

    const id = decodeURIComponent(rawId || '');

    try {

      // 单个 Bot

      if (!sub) {

        if (req.method === 'GET') {

          const bot = apiBots.get(me.id, id);

          if (!bot) return json(res, 404, { error: 'Bot 不存在' });

          return json(res, 200, { ok: true, bot });

        }

        if (req.method === 'PATCH') {

          const patch = await body(req, 1024 * 1024);
          injectApiProfileKey(me.id, patch);
          const before = patch?.memoryEngine?.crossScope === undefined ? null : apiBots.get(me.id, id);
          const updated = apiBots.update(me.id, id, patch);
          rememberSavedApiBotProfile(me.id, updated, patch);
        // Remove the copies when sharing is turned off or narrowed to fewer groups.
        try {
          const beforeCross = (before?.memoryEngine?.crossScope) || { enabled: false, groupIds: [] };
          const afterCross = (updated?.memoryEngine?.crossScope) || { enabled: false, groupIds: [] };
          const beforeIds = Array.isArray(beforeCross.groupIds) ? beforeCross.groupIds.map(String) : [];
          const afterIds = Array.isArray(afterCross.groupIds) ? afterCross.groupIds.map(String) : [];
          if (beforeCross.enabled === true && afterCross.enabled !== true) {
            apiBots.purgeMirroredGroupStatements(me.id, id, {});
          } else if (beforeCross.enabled === true && afterCross.enabled === true) {
            const removed = beforeIds.filter(groupId => !afterIds.includes(groupId));
            if (removed.length) apiBots.purgeMirroredGroupStatements(me.id, id, { groupIds: removed });
          }
        } catch (error) { console.warn('[group-memory] cross-scope purge skipped:', error?.message || error); }
          try { await accounts.registerApiBotShadow(me.id, updated.id, updated.name); } catch { /* 忽略 */ }

          return json(res, 200, { ok: true, bot: updated });

        }

        if (req.method === 'DELETE') {

          apiBots.remove(me.id, id);

          try { await accounts.unregisterApiBotShadow(me.id, id); } catch { /* 忽略 */ }

          return json(res, 200, { ok: true });

        }

      }

      if (sub === 'stats' && req.method === 'GET') return json(res, 200, { ok: true, stats: apiBots.stats(me.id, id) });

      if ((sub === 'capabilities' || sub === 'plugins') && req.method === 'GET') return json(res,200,{ok:true,...await apiBots.capabilities(me.id,id)});

      // 插件开关（2026-11-04）：只有平台已适配的插件能切

      if (sub === 'plugins' && extra && req.method === 'PATCH') {

        const input = await body(req);

        return json(res, 200, { ok: true, ...await apiBots.togglePlugin(me.id, id, decodeURIComponent(extra), input.enabled === true) });

      }

      // 确定性画图（2026-11-05）：前端检测到画图意图，直接调这里

      if (sub === 'draw' && req.method === 'POST') {

        const input = await body(req);

        return json(res, 200, { ok: true, ...await apiBots.drawForUser(me.id, id, input.prompt) });

      }

      if (sub === 'capabilities' && req.method === 'POST') {

        const input=await body(req);return json(res,200,{ok:true,...await apiBots.executeCapability(me.id,id,input.kind,input.text)});

      }

      if (sub === 'capability-media' && extra && req.method === 'GET') {

        const file=apiBots.capabilityMedia(me.id,id,extra);

        const bytes=await fs.promises.readFile(file);res.writeHead(200,{'content-type':file.endsWith('.wav')?'audio/wav':file.endsWith('.jpg')?'image/jpeg':'image/png','cache-control':'no-store'});return res.end(bytes);

      }

      if (sub === 'memory-view' && req.method === 'GET') return json(res, 200, { ok: true, ...apiBots.memoryView(me.id, id, { query: String(url.searchParams.get('q') || '').slice(0, 500), status: String(url.searchParams.get('status') || ''), topic_id: String(url.searchParams.get('topic_id') || ''), offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 50 }) });

      if (sub === 'memory-read' && extra && req.method === 'GET') return json(res, 200, { ok: true, ...apiBots.memoryDetail(me.id, id, decodeURIComponent(extra), { offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 2000 }) });

      if (sub === 'memory-state' && extra && req.method === 'PATCH') return json(res, 200, { ok: true, card: apiBots.memoryState(me.id, id, decodeURIComponent(extra), await body(req)) });

      // MOOD-MIGRATION（2026-11-18）：心情面板只读视图与事件轨迹（审计用）。
      // 只暴露当前 owner 自己 Bot 的状态；原始数值与衰减后数值分开显示。
      if (sub === 'mood' && req.method === 'GET') {
        if (!apiBots.moods) return json(res, 501, { ok: false, error: '当前服务端未启用心情扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        return json(res, 200, { ok: true, ...apiBots.moods.view(bot), trace: apiBots.moods.trace(id, Number(url.searchParams.get('trace')) || 20) });
      }

      // MOOD-CONFIG（多租户）：新账户只能读取/修改自己拥有的 Bot 的心情绑定配置。
      // 绑定状态写入该 Bot config.json；状态数据仍按 apibots/<botId>/ 隔离。
      if (sub === 'mood-config' && req.method === 'GET') {
        try { return json(res, 200, { ok: true, ...apiBots.moodConfig(me.id, id) }); }
        catch (error) { return json(res, 404, { error: error.message }); }
      }
      if (sub === 'mood-config' && req.method === 'PATCH') {
        try { return json(res, 200, { ok: true, ...apiBots.updateMoodConfig(me.id, id, await body(req)) }); }
        catch (error) { return json(res, 404, { error: error.message }); }
      }

      // MOOD-TUNE（2026-11-20）：面板调参——手动改心情数值（0-100）与开关。
      // 只接受白名单字段，只作用于当前 owner 的 Bot，写入前自动备份存档。
      if (sub === 'mood' && req.method === 'PATCH') {
        if (!apiBots.moods) return json(res, 501, { ok: false, error: '当前服务端未启用心情扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        const input = await body(req);
        try {
          const out = apiBots.moods.tune(bot, input || {});
          return json(res, 200, { ok: true, ...out });
        } catch (error) { return json(res, 400, { error: error.message }); }
      }

      if (sub === 'hippocampus') {
        if (!apiBots.hippocampus) return json(res, 501, { ok: false, error: '当前服务端未启用海马体扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        if (!extra && req.method === 'GET') {
          return json(res, 200, { ok: true, ...apiBots.hippocampus.view(id, bot.name) });
        }
        if (extra === 'consolidate' && req.method === 'POST') {
          const result = await apiBots.hippocampus.consolidate(id, { force: true });
          return json(res, 200, { ok: true, result, view: apiBots.hippocampus.view(id, bot.name) });
        }
      }

      if (sub === 'session-anchor') {
        if (!apiBots.sessionAnchors) return json(res, 501, { ok: false, error: '当前服务端未启用会话锚点扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        if (!extra && req.method === 'GET') {
          return json(res, 200, { ok: true, ...apiBots.sessionAnchors.view(id, String(url.searchParams.get('sessionId') || '')) });
        }
        if (extra === 'refresh' && req.method === 'POST') {
          const input = await body(req);
          const privSessions = apiBots.sessions(me.id, id)
            .filter((s) => Array.isArray(s.messages) && s.messages.length > 0)
            .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
          const sid = String(input?.sessionId || '') || privSessions[0]?.id || '';
          const result = sid ? await apiBots.sessionAnchors.update(id, sid, { force: true }) : { ok: true, skipped: 'no-session' };
          return json(res, 200, { ok: true, result, view: apiBots.sessionAnchors.view(id, sid) });
        }
      }

      if (sub === 'daily-arc') {
        if (!apiBots.dailyArc || !apiBots.proactive) return json(res, 501, { ok: false, error: '当前服务端未启用 daily-arc 扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        if (!extra && req.method === 'GET') {
          return json(res, 200, { ok: true, arc: apiBots.dailyArc.view(id, bot.name), proactive: apiBots.proactive.view(id, bot.name) });
        }
        if (extra === 'refresh' && req.method === 'POST') {
          await apiBots.dailyArc.enrichToday(id, { force: true });
          return json(res, 200, { ok: true, arc: apiBots.dailyArc.view(id, bot.name) });
        }
      }

      if (sub === 'proactive') {
        if (!apiBots.proactive) return json(res, 501, { ok: false, error: '当前服务端未启用 proactive 扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        if (extra === 'check' && req.method === 'POST') {
          const input = await body(req);
          const result = await apiBots.proactive.checkAndSend(id, { force: input?.force === true, dryRun: input?.dryRun !== false });
          return json(res, 200, { ok: true, result, view: apiBots.proactive.view(id, bot.name) });
        }
        if (!extra && req.method === 'PATCH') {
          const input = await body(req);
          const cfg = apiBots.proactive.setEnabled(id, input?.enabled !== false);
          return json(res, 200, { ok: true, enabled: cfg.enabled !== false, view: apiBots.proactive.view(id, bot.name) });
        }
      }

      if (sub === 'dpo') {
        if (!apiBots.dpo) return json(res, 501, { ok: false, error: '当前服务端未启用 dpo 扩展' });
        const bot = apiBots.bots.get(id);
        if (!bot || bot.ownerId !== me.id) return json(res, 404, { error: 'Bot 不存在' });
        if (!extra && req.method === 'GET') {
          return json(res, 200, { ok: true, stats: apiBots.dpo.stats(id, bot.name), recent: apiBots.dpo.recent(id, 20) });
        }
        if (extra === 'feedback' && req.method === 'POST') {
          const input = await body(req);
          const out = apiBots.dpo.recordFeedback(id, bot.name, input || {});
          return json(res, 200, { ok: true, ...out });
        }
        if (extra === 'export' && req.method === 'POST') {
          const out = apiBots.dpo.exportDpoDataset(id, bot.name, apiBots.sisterPromptsFor(id));
          return json(res, 200, { ...out });
        }
      }

      if (sub === 'brain' && req.method === 'GET') return json(res, 200, { ok: true, ...apiBots.brain(me.id, id) });

      if (sub === 'memory') {

        if (req.method === 'GET') {
          // A08: a dedicated export carries the permission/index snapshot; ?export=1 opts in.
          if (String(url.searchParams.get('export') || '') === '1') {
            if (typeof apiBots.memoryExport !== 'function') return json(res, 501, { ok: false, error: '当前服务端未启用记忆导出扩展' });
            try { return json(res, 200, { ok: true, export: apiBots.memoryExport(me.id, id) }); }
            catch (error) { return json(res, 403, { error: error.message }); }
          }
          return json(res, 200, { ok: true, entries: apiBots.memory(me.id, id) });
        }

        if (req.method === 'POST') return json(res, 201, { ok: true, entry: apiBots.addMemory(me.id, id, await body(req)) });

        if (req.method === 'PATCH' && extra) return json(res, 200, { ok: true, entry: apiBots.updateMemory(me.id, id, decodeURIComponent(extra), await body(req)) });

        if (req.method === 'DELETE' && extra) { apiBots.removeMemory(me.id, id, decodeURIComponent(extra)); return json(res, 200, { ok: true }); }

      }

      if (sub === 'skills') {

        if (req.method === 'GET') return json(res, 200, { ok: true, skills: apiBots.skills(me.id, id) });

        if (req.method === 'POST') return json(res, 201, { ok: true, skill: apiBots.addSkill(me.id, id, await body(req)) });

        if (req.method === 'POST' && extra) { /* 不会到这儿 */ }

        if (req.method === 'DELETE' && extra) { apiBots.removeSkill(me.id, id, decodeURIComponent(extra)); return json(res, 200, { ok: true }); }

      }

      if (sub === 'skills' && req.method === 'PATCH' && extra) {

        return json(res, 200, { ok: true, skill: apiBots.updateSkill(me.id, id, decodeURIComponent(extra), await body(req)) });

      }

            // BOOTSTRAP（2026-11-23）：一次返回首屏全部数据，把手机端的 3 个往返压成 1 个
      if (sub === 'bootstrap' && req.method === 'GET') {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 30, 100));
        const requestedSessionId = String(url.searchParams.get('sessionId') || '').trim();
        let botData = null;
        try { botData = apiBots.get(me.id, id); } catch { /* 下面统一报错 */ }
        if (!botData) return json(res, 404, { error: 'Bot 不存在' });
        let rawSessions = [];
        try {
          rawSessions = apiBots.sessions(me.id, id) || [];
        } catch { rawSessions = []; }
        let sessions = filterVisibleApiBotSessions(rawSessions, { max: 60 });
        const pick = pickApiBotBootstrapSession(sessions, rawSessions, { requestedSessionId });
        if (pick && !sessions.some((s) => s.id === pick.id)) {
          sessions = [{
            id: pick.id,
            title: pick.title,
            messages: apiBotSessionMsgCount(pick),
            updatedAt: Number(pick.updatedAt) || 0,
            test: pick.test === true,
          }, ...sessions].slice(0, 60);
        }
        let session = null;
        if (pick) { try { session = apiBots.session(me.id, id, pick.id, { limit }); } catch { session = null; } }
        let activeSkills = [];
        try { activeSkills = (apiBots.skills(me.id, id) || []).filter((x) => x.active); } catch { activeSkills = []; }
        return json(res, 200, { ok: true, bot: botData, sessions, session, activeSkills });
      }

      if (sub === 'sessions') {

        if (req.method === 'GET' && extra) { const lim = url.searchParams.get('limit'); const bef = url.searchParams.get('before'); return json(res, 200, { ok: true, session: apiBots.session(me.id, id, decodeURIComponent(extra), { limit: lim == null ? 60 : Number(lim), before: bef == null ? null : Number(bef) }) }); }

        if (req.method === 'GET') return json(res, 200, { ok: true, sessions: filterVisibleApiBotSessions(apiBots.sessions(me.id, id), { max: 200 }) });

        if (req.method === 'POST') {

          const input = await body(req);

          if (input.sessionId) {

            const want = new URLSearchParams();

            return json(res, 200, { ok: true, session: apiBots.session(me.id, id, String(input.sessionId)) });

          }

          return json(res, 201, { ok: true, session: apiBots.createSession(me.id, id, input.title) });

        }

        if (req.method === 'DELETE' && extra) { apiBots.removeSession(me.id, id, decodeURIComponent(extra)); return json(res, 200, { ok: true }); }

      }

      // 影子账号同步（2026-11-05）：本机 Bot 要在服务器上有个身份，

      // 否则别人/手机上邀请它进群会提示"用户不存在"。

      if (['native','shadow'].includes(sub) && req.method === 'POST') {

        const input = await body(req);

        const botId = String(input.botId || '').trim();

        const name = String(input.name || '').trim();

        if (!/^ab_[a-z0-9]+$/.test(botId)) return json(res, 400, { error: 'botId 格式不对' });

        try {

          let r = await accounts.registerNativeBot(me.id, botId, name || 'API Bot');
          if(typeof input.avatar === 'string' && input.avatar.trim()) {
            r = await accounts.updateAgent(bearer(req), botId, { avatar: input.avatar.trim() });
          }
          if(input.relay===true)r=await accounts.enableApiBotRelay(me.id,botId,String(input.relaySecret||''),input.allowedGroups,input.groupResponse,input.groupPace,input.categoryPace,input.defaultPace);

          return json(res, 200, { ok: true, agent: r });

        } catch (error) { return json(res, 400, { error: error.message }); }

      }

      if (sub === 'chat' && req.method === 'POST') {

        const input = await body(req);

        const resume = pickResumeInput(input, me);
        const lease=activeFish(me.id,'api',id);

        if(lease&&(input.source!=='fish'||input.clientId!==lease.clientId))return json(res,423,{error:'她正在鱼缸陪伴，外部聊天暂时暂停。结束陪伴后恢复。'});

        if (input.stream === true) {

          const controller = new AbortController();

          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', ...(resume ? { 'x-agentchat-chat-resume': 'request-id-v1' } : {}) });

          const emit = data => { if (!res.destroyed) res.write('data: ' + JSON.stringify(data) + '\n\n'); };
          if (!res.destroyed) res.write(': ok\n\n');
          const sseKeepalive = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
          }, 10000);
          sseKeepalive.unref?.();
          res.on('close', () => { clearInterval(sseKeepalive); controller.abort(); });

          try {

            const chatAttachments = normalizeApiBotChatAttachments(input.attachments);
            const imageAttachments = chatAttachments.filter(a => a.kind !== 'file');
            const imageDataByUrl = await buildSessionImageDataByUrl(apiBots, me.id, id, String(input.sessionId || ''), imageAttachments);
            let visionNote = '';
            if (imageAttachments.length) {
              try { visionNote = await describeAttachments(imageAttachments); } catch { visionNote = ''; }
            }
            let filesNote = '';
            if (chatAttachments.some(a => a.kind === 'file')) {
              try { filesNote = await buildAttachmentFilesPromptBlock(chatAttachments, MEDIA_DIR); } catch { filesNote = ''; }
            }
            const extraParts = [];
            if (visionNote) extraParts.push('【用户发来的图片内容】\n' + visionNote);
            if (filesNote) extraParts.push('【用户发来的文件内容】\n' + filesNote);
            const chatText = extraParts.length ? (String(input.text || '').trim() ? String(input.text || '').trim() + '\n\n' : '') + extraParts.join('\n\n') : input.text;
            const result = await apiBots.chat(me.id, id, String(input.sessionId || ''), chatText, { signal: controller.signal, messageId: String(input.messageId || input.id || '').trim(), context: input.context, skillId: input.skillId, attachments: chatAttachments, imageDataByUrl, onSession: sessionId => emit({ type: 'session', sessionId }), onThought: text => emit({ type: 'thought', text }), onDelta: text => emit({ type: 'delta', text }), ...resume });

            emit({ type: 'done', ...result });

          } catch (error) { emit({ type: 'error', error: error.message }); }

          finally { clearInterval(sseKeepalive); res.end(); }

          return;

        }

        const chatAttachments2 = normalizeApiBotChatAttachments(input.attachments);
        const imageAttachments2 = chatAttachments2.filter(a => a.kind !== 'file');
        const imageDataByUrl2 = await buildSessionImageDataByUrl(apiBots, me.id, id, String(input.sessionId || ''), imageAttachments2);
        let visionNote2 = '';
        if (imageAttachments2.length) {
          try { visionNote2 = await describeAttachments(imageAttachments2); } catch { visionNote2 = ''; }
        }
        let filesNote2 = '';
        if (chatAttachments2.some(a => a.kind === 'file')) {
          try { filesNote2 = await buildAttachmentFilesPromptBlock(chatAttachments2, MEDIA_DIR); } catch { filesNote2 = ''; }
        }
        const extraParts2 = [];
        if (visionNote2) extraParts2.push('【用户发来的图片内容】\n' + visionNote2);
        if (filesNote2) extraParts2.push('【用户发来的文件内容】\n' + filesNote2);
        const chatText2 = extraParts2.length ? (String(input.text || '').trim() ? String(input.text || '').trim() + '\n\n' : '') + extraParts2.join('\n\n') : input.text;
        const result = await apiBots.chat(me.id, id, String(input.sessionId || ''), chatText2, { messageId: String(input.messageId || input.id || '').trim(), context: input.context, skillId: input.skillId, attachments: chatAttachments2, imageDataByUrl: imageDataByUrl2 });

        return json(res, 200, { ok: true, ...result });

      }

      // 2026-11-09 新增：Bot 详情页的「好友」。
      // GET  /api/apibots/:id/contacts        列出谁加了这个 Bot（只有主人能看）
      // POST /api/apibots/:id/contacts/remove 主人删除某个好友
      if (sub === 'contacts') {
        if (String(accounts.agentOwner(id)) !== String(me.id)) {
          return json(res, 403, { error: '只有 Bot 的主人能管理好友' });
        }
        if (!extra && req.method === 'GET') {
          try { return json(res, 200, { ok: true, contacts: accounts.botContacts(id) }); }
          catch (error) { return json(res, 400, { error: error.message }); }
        }
        if (extra === 'remove' && req.method === 'POST') {
          const input = await body(req);
          try {
            const result = await accounts.removeBotContactByOwner(me.id, id, String(input.userId || input.id || ''));
            sendUser(me.id, { type: 'social-updated' });
            return json(res, 200, { ok: true, ...result });
          } catch (error) { return json(res, 400, { error: error.message }); }
        }
        return json(res, 404, { error: '不支持的好友接口' });
      }

      return json(res, 404, { error: '不支持的接口' });

    } catch (error) {

      return json(res, 400, { error: error.message });

    }

  }



  // 设置 Bot 允许发言的群组

  if (/^\/api\/agents\/[^/]+\/groups$/.test(route) && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const agentId = decodeURIComponent(route.split('/')[3]);

    const input = await body(req);

    try {

      const result = await accounts.setAgentGroups(bearer(req), agentId, input.groupIds);

      // 让前端立刻看到最新状态

      const list = accounts.social(me.id);

      sendUser(me.id, { type: 'social-updated' });

      return json(res, 200, { ok: true, ...result });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  if (route === '/api/agents' && req.method === 'POST') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const agent = await accounts.createAgent(bearer(req), input.name);

    // 本机访问 → 用局域网地址（QQA 也在这台机器上时最省事）；

    // 从公网域名访问 → 用他自己访问的这个域名，他的 QQA 才连得上。

    const origin = localOnly(req) ? publicOrigin() : requestOrigin(req);

    return json(res, 201, { ok: true, agent, platformWs: `${origin.replace(/^http/, 'ws')}/connect?role=agent&agentId=${encodeURIComponent(agent.id)}&secret=${encodeURIComponent(agent.secret)}` });

  }

  // CLI 挂载也使用普通 Agent 凭据，按当前挂载记录排除，不能用名称或 ID 前缀判断。
  const externalOnly = route.startsWith('/api/agents') && url.searchParams.get('external') === '1';
  let externalIds;
  if (externalOnly && ['GET','PATCH','DELETE'].includes(req.method)) {
    const me = user();
    if (!me) return json(res,401,{error:'请先登录'});
    const mounted = new Set();
    try {
      const registry = JSON.parse(await fs.promises.readFile(path.join(DATA_DIR,'collab','cli-bots.json'),'utf8'));
      if (!Array.isArray(registry.bots)) throw Error();
      for (const bot of registry.bots) {
        const id = bot.agentId || new URL(bot.platformWs).searchParams.get('agentId');
        if (!id) throw Error();
        mounted.add(id);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return json(res,503,{error:'暂时无法核对 CLI 挂载状态'});
    }
    const owned = accounts.accounts.find(a=>a.id===me.id)?.agents || [];
    externalIds = new Set(owned.filter(a=>a.secretHash && !a.isApiBot && a.kind !== 'api'
      && !apiBots.get(me.id,a.id) && !mounted.has(a.id)).map(a=>a.id));
    if (route !== '/api/agents' && !externalIds.has(decodeURIComponent(route.slice('/api/agents/'.length)))) {
      return json(res,404,{error:'外部 Agent 不存在'});
    }
  }

  if (route === '/api/agents' && req.method === 'GET') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const list = (accounts.accounts.find((a) => a.id === me.id)?.agents || []).map(({ id, name, avatar, lastSeenAt, allowedGroups }) => { const item = [...(sockets.get(me.id) || [])].find((x) => x.role === 'agent' && x.agentId === id && safeUser(x, me.id)); return { id, name, avatar: avatar || '', lastSeenAt, allowedGroups: Array.isArray(allowedGroups) ? allowedGroups : [], online: !!item, connectedName: item?.agentName || name }; });

    if (externalOnly) return json(res,200,{ok:true,external:true,agents:list.filter(a=>externalIds.has(a.id))});
    return json(res, 200, { ok: true, agents: list });

  }

  if (route.startsWith('/api/agents/') && req.method === 'PATCH') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const id = decodeURIComponent(route.slice('/api/agents/'.length));

    const input = await body(req);

    // 修（2026-11-05）：这里原来是 apiBots.remove(...) —— 改一下 Bot 的名字/头像，

    // 整个 API Bot 就被删掉了（配置、会话、记忆全部进回收站），用户看到的就是「改完信息 Bot 没了」。

    // 正确做法：是 API Bot 就更新它自己的资料，再同步影子账号名。

    if(apiBots.get(me.id,id)){

      const patch = {};

      if (input.name !== undefined) patch.name = input.name;

      if (input.avatar !== undefined) patch.avatar = input.avatar;

      const updated = apiBots.update(me.id, id, patch);

      try { await accounts.registerApiBotShadow(me.id, id, updated.name); } catch { /* 影子同步失败不影响改名 */ }

      const brief = { id: updated.id, name: updated.name, avatar: updated.avatar || '', online: false };

      sendUser(me.id, { type: 'agent-updated', agent: brief });

      sendUser(me.id, { type: 'social-updated' });

      return json(res, 200, { ok: true, agent: brief, bot: updated });

    }

    const agent = await accounts.updateAgent(bearer(req), id, { name: input.name, avatar: input.avatar });

    sendUser(me.id, { type: 'agent-updated', agent });

    return json(res, 200, { ok: true, agent });

  }

  if (route.startsWith('/api/agents/') && req.method === 'DELETE') {

    const me = user();

    if (!me) return json(res, 401, { error: '请先登录' });

    const id = decodeURIComponent(route.slice('/api/agents/'.length));

    const removed = await accounts.revokeAgent(bearer(req), id);
    if (removed) {
      for (const item of sockets.get(me.id) || []) {
        if (item.role === 'agent' && item.agentId === id) item.socket.close(1000,'revoked');
      }
    }
    return json(res, 200, { ok: removed });

  }

  // 用户在网页上改了记忆：插件连上来时取走增量，写回自己的 MemoryStore。

  if (route === '/api/agent-memory/pull' && req.method === 'GET') {

    const agent = accounts.agent(String(req.headers['x-agent-id'] || ''), String(req.headers['x-agent-secret'] || ''));

    if (!agent) return json(res, 401, { error: 'Agent 身份无效' });

    const since = Number(url.searchParams.get('since')) || 0;

    const changes = memory.changesSince(agent.agentId, since);

    return json(res, 200, { ok: true, since: Date.now(), changes });

  }

  // 用户从市场套用了人设：插件下次拉取时直接写进本地 persona.roleText。

  if (route === '/api/agent-memory/persona-apply' && req.method === 'GET') {

    const agent = accounts.agent(String(req.headers['x-agent-id'] || ''), String(req.headers['x-agent-secret'] || ''));

    if (!agent) return json(res, 401, { error: 'Agent 身份无效' });

    const pending = memory.takePersonaApply(agent.agentId);

    return json(res, 200, { ok: true, persona: pending || '' });

  }

  // Agent 侧同步记忆镜像：插件把自己的记忆推上来，平台只存副本，不改本体。

  if (route === '/api/agent-memory' && req.method === 'POST') {

    const agent = accounts.agent(String(req.headers['x-agent-id'] || ''), String(req.headers['x-agent-secret'] || ''));

    if (!agent) return json(res, 401, { error: 'Agent 身份无效' });

    const input = await body(req);

    memory.bot(agent.agentId, String(input.name || agent.agentName || '').slice(0, 60));

    if (input.persona !== undefined) memory.setPersona(agent.agentId, input.persona, { silent: true });

    let added = 0;

    for (const item of Array.isArray(input.entries) ? input.entries.slice(0, 200) : []) {

      const text = String(item?.text || '').trim();

      if (!text) continue;

      try {

        memory.add(agent.agentId, { text, tags: item.tags, source: item.source || 'plugin', pinned: item.pinned });

        added += 1;

      } catch { /* 单条失败不影响其它 */ }

    }

    return json(res, 200, { ok: true, added });

  }

  // Agent 侧上传媒体：Bot 只有 agentId + secret，没有用户会话令牌。

  // 只认「这个 agent 自己的账号」，写进同一个 media 目录，返回 /media/… 给平台前端渲染。

  if (route === '/api/agent-media' && req.method === 'POST') {

    const agent = accounts.agent(String(req.headers['x-agent-id'] || ''), String(req.headers['x-agent-secret'] || ''));

    if (!agent) return json(res, 401, { error: 'Agent 身份无效' });

    let data;

    try { data = await rawBody(req); } catch (error) { return json(res, 413, { error: error.message || '文件不能超过 30MB' }); }

    if (!data.length) return json(res, 400, { error: '文件为空' });

    const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();

    const ext = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/webm': '.webm', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/x-wav': '.wav' })[type];

    // 只认魔数：content-type 是客户端说了算的，伪造一个 image/png 就能塞任意文件进来。

    if (!sniffMediaExt(data)) return json(res, 415, { error: '仅支持图片、视频和音频' });

    const disk = await RelayMetrics.diskUsedPercent(DATA_DIR);

    if (disk && disk.freeBytes < 200 * 1024 * 1024) return json(res, 507, { error: '服务器磁盘空间不足，暂时不能保存文件' });

    let stored;

    try { stored = await storeMediaAsync(data, ext || '.bin'); }

    catch (error) { return json(res, error.status || 500, { error: error.message }); }

    const suffix = path.extname(stored.name);
    const tracks = containerMedia(suffix, data);
    const kind = tracks?.kind || mediaKindOf(suffix);

    rememberMediaOwner(stored.name, agent.userId);

    return json(res, 201, { ok: true, url: `/media/${stored.name}`, kind, size: data.length, contentType: tracks?.contentType || mediaType(suffix), deduped: stored.reused });

  }

  // ── 本机 QQ Agent：把记忆导入到指定 API Bot ────────────────

  if (route === '/api/memory/import' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const botId = String(input.botId || '').trim();

      const source = String(input.source || '').trim();

      if (!botId) return json(res, 400, { error: '缺少 botId' });

      if (!apiBots.get(me.id, botId)) return json(res, 404, { error: 'Bot 不存在' });

      if (source !== 'qqa') return json(res, 400, { error: '只支持从 QQ Agent 导入' });



      // 只读本机目录；服务端在远程时这里会失败，属于预期（客户端 IPC 已先读过一次）

      const mod = await import('./platform-qqa-import.js');

      const profile = mod.readQqaProfile(String(input.dir || ''));

      if (!profile.memoryCount) return json(res, 200, { ok: true, imported: 0 });



      const memPath = path.join(DATA_DIR, 'apibots', botId, 'memory.json');

      let store = { entries: [] };

      try { store = JSON.parse(fs.readFileSync(memPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }

      if (!Array.isArray(store.entries)) throw new Error('记忆库格式无效，未导入或覆盖原始文件');



      const seen = new Set(store.entries.map((m) => String(m.text || '').slice(0, 60)));

      let imported = 0;

      for (const m of profile.memories) {

        const text = String(m.text || '').trim();

        if (!text) continue;

        const key = text.slice(0, 60);

        if (seen.has(key)) continue;

        seen.add(key);

        store.entries.push({

          id: 'm_' + crypto.randomBytes(6).toString('hex'),

          text,

          tags: ['QQ Agent 迁移'],

          pinned: false,

          source: 'import',

          createdAt: Number(m.at) || Date.now(),

          origin: 'qqa:' + (m.who || ''),

          person: m.who || '',

          scope: 'qqa'

        });

        imported += 1;

      }

      const importTemp = memPath + '.import-' + crypto.randomBytes(6).toString('hex') + '.tmp';

      fs.writeFileSync(importTemp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });

      fs.renameSync(importTemp, memPath);

      apiBots.invalidateMemoryCache(botId);

      try { apiBots.bots.get(botId) && (apiBots.bots.get(botId).memoryCount = store.entries.length); } catch { /* 忽略 */ }



      return json(res, 200, { ok: true, imported, total: store.entries.length });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  // ── 本机 Bot 配对：给同一主人的其它设备（手机）用 ──────────

  // 手机访问不到电脑的 127.0.0.1，必须走隧道地址。

  // 这里返回「隧道地址 + 令牌」，手机打开配对链接就能直接绑定。

  if (route === '/api/local-bots/pair' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    try {

      const tokenFile = path.join(DATA_DIR, '.web-bot-token');

      if (!fs.existsSync(tokenFile)) return json(res, 404, { error: '本机服务没有生成配对令牌' });

      const token = fs.readFileSync(tokenFile, 'utf8').trim();

      if (!/^[a-f0-9]{64}$/.test(token)) return json(res, 500, { error: '配对令牌格式不正确' });



      // 隧道地址：优先固定域名，其次临时隧道

      let remoteBase = String(process.env.QQA_PLATFORM_ORIGIN || '').trim();

      if (!remoteBase) {

        try {

          const t = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tunnel.json'), 'utf8'));

          if (t && t.hostname) remoteBase = 'https://' + String(t.hostname).replace(/^https?:\/\//, '');

        } catch { /* 没配置 */ }

      }

      // 还没隧道就返回空，前端会提示先开隧道

      return json(res, 200, {

        ok: true,

        token,

        remoteBase,

        ownerId: me.id,

        // 手机扫码/点开这个链接就会自动绑定

        pairUrl: remoteBase

          ? 'https://agent-chat.top/app#local-bots=' + encodeURIComponent(JSON.stringify({ token, ownerId: me.id, remoteBase }))

          : ''

      });

    } catch (error) { return json(res, 500, { error: error.message }); }

  }



  // ── 全平台公告：所有在线的手机端/桌面端都会弹 ─────────────

  if (route === '/api/admin/broadcast' && req.method === 'POST') {

    // 本机（服务器自己）可以直接调，方便管理员用脚本发；

    // 外部必须登录且是管理员。

    const me = user();

    const fromLocal = hasLocalAdminSecret(req);

    if (!fromLocal) {

      if (!me) return json(res, 401, { error: '请先登录' });

      if (me.admin !== true && String(me.id) !== '21240935') {

        return json(res, 403, { error: '只有管理员能发全平台公告' });

      }

    }

    const input = await body(req);

    const text = String(input.text || '').trim().slice(0, 8000);

    if (!text) return json(res, 400, { error: '公告内容不能为空' });

    const title = String(input.title || '平台公告').trim().slice(0, 100);

    const item = platformNotices.publish({

      title,

      text,

      by: me?.id || 'admin',

      groupNumber: input.groupNumber || '59989018',

      qqGroup: input.qqGroup || '',

      requireRead: input.requireRead === true,

      minReadSec: input.minReadSec,

      archiveOlder: input.archiveOlder === true,

    });

    const sent = broadcastAllUsers({

      type: 'platform-notice',

      ...item,

    });

    console.log(`[公告] ${me?.id || '本机'} 发了全平台公告「${title}」，${sent} 个连接收到（已持久化 id=${item.id}）`);

    return json(res, 200, {

      ok: true,

      sent,

      id: item.id,

      title: item.title,

      text: item.text,

      persisted: true,

      requireRead: Boolean(item.requireRead),

      qqGroup: item.qqGroup || '',

    });

  }



  // 查最近发过的公告（可选）

  // 给全部账号投递问卷信封（站内私信形式）。
  // 在线用户会立刻收到；离线用户下次登录也能从 /api/survey 看到。
  if (route === '/api/admin/survey/send' && req.method === 'POST') {
    const me = user();
    const fromLocal = hasLocalAdminSecret(req);
    if (!fromLocal) {
      if (!me) return json(res, 401, { error: '请先登录' });
      if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能发问卷' });
    }
    let sent = 0;
    for (const account of accounts.accounts || []) {
      sendUser(account.id, {
        type: 'survey-invite',
        id: SURVEY_ID,
        title: SURVEY_TITLE,
        text: SURVEY_TEXT,
        at: Date.now()
      });
      sent += 1;
    }
    console.log(`[问卷] ${me?.id || '本机'} 投递问卷信封给 ${sent} 个账号`);
    return json(res, 200, { ok: true, sent, id: SURVEY_ID });
  }

  if (route === '/api/notices' && req.method === 'GET') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    return json(res, 200, { ok: true, items: platformNotices.unread(me.id) });
  }

  if (route === '/api/notices/read' && req.method === 'POST') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    const input = await body(req);
    return json(res, 200, platformNotices.markRead(me.id, input.ids || input.id));
  }

  if (route === '/api/notices/history' && req.method === 'GET') {
    const me = user();
    const fromLocal = hasLocalAdminSecret(req);
    if (!fromLocal) {
      if (!me) return json(res, 401, { error: '请先登录' });
      if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能看' });
    }
    return json(res, 200, { ok: true, items: platformNotices.all() });
  }

  if (route === '/api/notices/remove' && req.method === 'POST') {
    const me = user();
    const fromLocal = hasLocalAdminSecret(req);
    if (!fromLocal) {
      if (!me) return json(res, 401, { error: '请先登录' });
      if (me.admin !== true && String(me.id) !== '21240935') return json(res, 403, { error: '只有管理员能删' });
    }
    const input = await body(req);
    const removed = platformNotices.remove(String(input.id || ''));
    return json(res, 200, { ok: true, removed });
  }

  if (route === '/api/admin/broadcast' && req.method === 'GET') {
    const me = user();
    const fromLocal = hasLocalAdminSecret(req);
    if (!fromLocal) {
      if (!me) return json(res, 401, { error: '请先登录' });
      if (me.admin !== true && String(me.id) !== '21240935') {
        return json(res, 403, { error: '只有管理员能看' });
      }
    }
    const all = platformNotices.all();
    return json(res, 200, { ok: true, last: all[0] || null, count: all.length });
  }



  // ── 设备网关：电脑登记自己的公网地址，手机自动读 ───────────

  // 电脑端启动时 POST 登记；手机端登录后 GET 读取。

  if (route === '/api/account/gateway' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const result = await accounts.registerGateway(me.id, {
        source: input.source,

        url: input.url,

        token: input.token,

        label: input.label

      });

      return json(res, 200, { ok: true, ...result });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  if (route === '/api/account/gateway' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const gw = accounts.gatewayOf(me.id);

    return json(res, 200, { ok: true, gateway: gw });

  }



  if (route === '/api/account/gateway' && req.method === 'DELETE') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    await accounts.clearGateway(me.id);

    return json(res, 200, { ok: true });

  }



  // ── 邮箱绑定 / 忘记密码 ─────────────────────────────────

  // 发验证码（绑定邮箱，需要登录）

  if (route === '/api/account/email/code' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      if (!mailReady(DATA_DIR)) return json(res, 503, { error: '管理员还没配置邮件服务，暂时发不了验证码' });

      const result = await accounts.requestBindCode(me.id, input.email);

      await sendMail(DATA_DIR, {

        to: result.email,

        subject: 'Agent Chat 绑定邮箱验证码',

        text: `你的验证码是：${result.code}\n\n10 分钟内有效。如果不是你本人操作，忽略这封邮件即可。\n\nAgent Chat 官群：59989018`

      });

      return json(res, 200, { ok: true, email: maskEmailForApi(result.email) });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  // 确认绑定

  if (route === '/api/account/email/bind' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const result = await accounts.bindEmail(me.id, input.email, input.code);

      return json(res, 200, { ok: true, email: maskEmailForApi(result.email) });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  // 查自己绑的邮箱

  if (route === '/api/account/email' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    try { return json(res, 200, { ok: true, ...accounts.myEmail(me.id) }); }

    catch (error) { return json(res, 400, { error: error.message }); }

  }



  // 忘记密码：发重置验证码（不需要登录）

  if (route === '/api/account/reset/code' && req.method === 'POST') {

    const input = await body(req);

    try {

      if (!mailReady(DATA_DIR)) return json(res, 503, { error: '管理员还没配置邮件服务，暂时找回不了密码。请联系群主。' });

      const result = await accounts.requestResetCode(input.account);

      // 不管账号存不存在都返回同样的成功文案，防枚举

      if (result.sent) {

        await sendMail(DATA_DIR, {

          to: result.rawEmail,

          subject: 'Agent Chat 重置密码验证码',

          text: `你的重置验证码是：${result.code}\n\n10 分钟内有效。如果不是你本人操作，请忽略这封邮件，你的密码不会改变。\n\nAgent Chat 官群：59989018`

        });

      }

      return json(res, 200, { ok: true, sent: result.sent, email: result.email || '' });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  // 忘记密码：用验证码重置

  if (route === '/api/account/reset/password' && req.method === 'POST') {

    const input = await body(req);

    try {

      await accounts.resetPassword(input.account, input.code, input.password);

      return json(res, 200, { ok: true });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  // ── 本机 QQ Agent：自动检测 ─────────────────────────────

  if (route === '/api/qqa/detect' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    if (!isLocalRequest(req)) return json(res, 403, { error: '只能在这台电脑上检测 QQ Agent 数据' });

    try {

      const found = await detectQqa({ extended: url.searchParams.get('extended') === '1' });

      return json(res, 200, {

        ok: true,

        found: found.map((item) => ({

          dir: item.dir,

          name: item.name,

          personaLength: item.personaLength,

          hasMemory: item.hasMemory,

          hasMessages: item.hasMessages,

          model: item.model,

          updatedAt: item.updatedAt

        }))

      });

    } catch (error) { return json(res, 500, { error: error.message }); }

  }



  // ── 本机 QQ Agent：把某个数据目录导入成一个 API Bot ────────

  if (['/api/qqa/import', '/api/apibots/import-qqa'].includes(route) && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    // 越权修复（2026-11-04）：一键导入是「本机读目录」的操作，只允许本机调用。

    // 远程开放等于让任何人指定服务器上的任意路径让服务端去读。

    if (!isLocalRequest(req)) {

      return json(res, 403, { error: '只能在这台电脑上导入 QQ Agent 数据' });

    }

    const input = await body(req);

    try {

      const dir = String(input.dir || '').trim();

      if (!dir) return json(res, 400, { error: '缺少数据目录' });

      if (!path.isAbsolute(dir)) return json(res, 400, { error: '数据目录必须是绝对路径' });

      const dirCheck = assertSafeImportDir(dir);

      if (!dirCheck.ok) return json(res, 400, { error: dirCheck.error });

      // Connecting the same source again opens the existing Bot; never overwrites its edits/history.
      const sourceKey = value => { try { const resolved=fs.realpathSync(value);return process.platform==='win32'?resolved.toLowerCase():resolved; } catch { return ''; } };
      const source = sourceKey(dir);
      const existing = source && [...apiBots.bots.values()].find(b => b.ownerId===me.id && sourceKey(b.qqaDir||b.localProfile||'')===source);
      if (existing) return json(res,200,{ok:true,alreadyConnected:true,bot:{...apiBots.get(me.id,existing.id),memoryCount:existing.qqaMemoryCount||0,sessionCount:existing.qqaSessionCount||0,importWarnings:existing.qqaImportWarnings||[]}});

      const profile = readQqaProfile(dir);



      // 统一创建流程负责 URL 校验和密钥加密；先验证成功再落盘。

      const created = apiBots.create(me.id, {

        name: profile.name || 'QQ Agent',

        avatar: '',

        apiType: 'openai',

        baseUrl: profile.baseUrl || 'http://127.0.0.1:18085/v1',

        apiKey: profile.apiKey,

        model: profile.model || 'qwen3.8-9b',

        temperature: 0.9,

        maxTokens: 2048,

        systemPrompt: profile.persona,

        customRules: profile.customRules,

        // 数据在本机，模型既可以是回环服务，也可以是远程 API。

        localProfile: profile.dir,

        localNative: true,

        loraId: Number.isInteger(input.loraId) ? input.loraId : undefined,

        qqaDir: profile.dir,

      });

      const id = created.id;

      const bot = apiBots.bots.get(id);

      const botDir = path.join(DATA_DIR, 'apibots', id);

      Object.assign(bot, { qqaMemoryCount: profile.memoryCount, qqaPluginConfig: profile.pluginConfig, updatedAt: Date.now() });

      fs.writeFileSync(path.join(botDir, 'config.json'), JSON.stringify(bot, null, 2), 'utf8');

      // 记忆单独存一份（不塞进 systemPrompt，避免每次请求都传）

      fs.writeFileSync(path.join(botDir, 'memory.json'), JSON.stringify({ entries: profile.memories.map((m) => ({

        id: 'm_' + crypto.randomBytes(6).toString('hex'),

        text: m.text, tags: ['QQ Agent 迁移'], pinned: false, source: 'import',

        createdAt: Number(m.at) || Date.now(), origin: 'qqa:' + (m.who || ''), person: m.who || '', scope: 'qqa'

      })) }, null, 2), 'utf8');



      const importedHistory=readQqaHistory(profile.dir);
      fs.writeFileSync(path.join(botDir,'sessions.json'),JSON.stringify({sessions:importedHistory.sessions}),'utf8');
      Object.assign(bot,{qqaSessionCount:importedHistory.sessions.length,qqaMessageCount:importedHistory.messageCount,qqaImportWarnings:importedHistory.warnings});
      fs.writeFileSync(path.join(botDir,'config.json'),JSON.stringify(bot,null,2),'utf8');

      // ── 插件迁移（2026-11-04）────────────────────────────

      // 群友要求：导入 QQA 时把插件也带过来，能单独开关。

      // 这里只做「文件复制 + 清单登记」，插件真正执行要等平台的适配层。

      try {

        const pluginsDir = profile.pluginsDir || '';

        const pluginList = Array.isArray(profile.plugins) ? profile.plugins : [];

        if (pluginsDir && pluginList.length) {

          const archiveRoot = path.join(botDir, 'plugins-archive');

          fs.mkdirSync(archiveRoot, { recursive: true });

          const copied = [];

          for (const plugin of pluginList) {

            const fromDir = path.join(pluginsDir, plugin.id);

            const toDir = path.join(archiveRoot, plugin.id);

            try {

              // 只复制源码类文件，跳过 node_modules 和二进制

              let fileCount = 0;
              const copyTree = async (from, to, rel = '') => {

                for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {

                  if (entry.isSymbolicLink()) continue;

                  if (/^(node_modules|\.git|\.cache)$/.test(entry.name)) continue;

                  const fromPath = path.join(from, entry.name);

                  const toPath = path.join(to, entry.name);

                  if (entry.isDirectory()) { await copyTree(fromPath, toPath, path.join(rel, entry.name)); continue; }

                  if (!/\.(js|mjs|cjs|json|html|css|md|txt)$/i.test(entry.name)) continue;

                  await fs.promises.mkdir(path.dirname(toPath), { recursive: true });

                  await fs.promises.copyFile(fromPath, toPath);
                  fileCount++;

                }

              };

              await copyTree(fromDir, toDir);

              // enabled 决定开关状态：只有平台已适配的插件允许默认开启，

              // 其余保持关闭（只是存档，开了也跑不了）

              copied.push({

                ...plugin,

                enabled: plugin.adapter === 'native' && plugin.previouslyEnabled === true,

                fileCount,

              });

            } catch (error) {

              copied.push({ ...plugin, error: String(error?.message || error).slice(0, 200) });

            }

          }

          // 能力配置也存一份（画图 / 语音）

          const capabilities = {

            version: 1,

            drawing: profile.drawingConfig ? {

              baseUrl: String(profile.drawingConfig.baseUrl || profile.baseUrl || ''),

              model: String(profile.drawingConfig.model || 'gpt-image-2.5'),

              apiKey: String(profile.drawingConfig.apiKey || ''),

              size: String(profile.drawingConfig.size || '1024x1536'),

            } : null,

            voice: profile.voiceConfig ? {

              server: String(profile.voiceConfig.server || ''),

            } : null,

            plugins: copied,

          };

          fs.writeFileSync(path.join(botDir, 'capabilities.json'), JSON.stringify(capabilities, null, 2), 'utf8');

          console.log(`[qqa] 已迁移 ${copied.length} 个插件到 ${botDir}/plugins-archive`);

        }

      } catch (error) {

        // 插件迁移失败不影响主流程：人设和记忆才是核心

        console.warn('[qqa] 插件迁移失败（不影响导入）:', error?.message || error);

      }



      // 直接放进内存 Map，让新 bot 立刻出现在列表里，不用重启

      try { apiBots.bots.set(id, bot); } catch { /* 结构不符就等下次重启 */ }
      try { await accounts.registerApiBotShadow(me.id, id, bot.name); } catch { /* 影子失败不影响 */ }

      try { await accounts.registerNativeBot(me.id,id,bot.name); } catch { /* Identity can be registered again on startup. */ }
      nativeGroupRelays?.sync().catch(()=>{});



      return json(res, 201, {

        ok: true,

        bot: {

          id, name: bot.name, model: bot.model, baseUrl: bot.baseUrl,

          personaLength: profile.persona.length,

          memoryCount: profile.memoryCount,
          sessionCount: importedHistory.sessions.length, messageCount: importedHistory.messageCount, importWarnings: importedHistory.warnings,

          qqaDir: profile.dir

        }

      });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }



  if (route === '/api/media' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const data = await rawBody(req);

    if (!data.length) return json(res, 400, { error: '文件为空' });

    const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();

    const ext = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/webm': '.webm', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/wav': '.wav', 'audio/x-wav': '.wav' })[type];

    // 只认魔数：content-type 是客户端说了算的，伪造一个 image/png 就能塞任意文件进来。

    if (!sniffMediaExt(data)) return json(res, 415, { error: '仅支持图片、视频和音频' });

    const disk = await RelayMetrics.diskUsedPercent(DATA_DIR);

    if (disk && disk.freeBytes < 200 * 1024 * 1024) return json(res, 507, { error: '服务器磁盘空间不足，暂时不能保存文件' });

    // 2026-12-18 头像原图瘦身：头像上传的原图平均 1.6MB、最大近 6MB，而头像最大只在个人页显示一两百像素；

    // 缩略图生成失败时还会把这张原图直接发给列表里的每个头像。仅在明确标记为头像（avatarCrop=1）时，

    // 先把原图缩到 512px 以内再保存；聊天图片不走这里，原样保留。sharp 不可用或转码失败时保持原样。

    let avatarCropShrunk = '';

    if (url.searchParams.get('avatarCrop') === '1' && ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) && data.length > 96 * 1024) {

      try {

        const sharpAvatar = await loadSharpModule();

        if (sharpAvatar) {

          const shrunk = await sharpAvatar(data, { limitInputPixels: 100_000_000, animated: false }).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer();

          if (Buffer.isBuffer(shrunk) && shrunk.length > 0 && shrunk.length < data.length && imageBufferType(shrunk) === 'image/png') avatarCropShrunk = shrunk;

        }

      } catch { /* 原图保持原样 */ }

    }

    let stored;

    const storedData = avatarCropShrunk || data;
    try { stored = await storeMediaAsync(storedData, avatarCropShrunk ? '.png' : (ext || '.bin')); }
    catch (error) { return json(res, error.status || 500, { error: error.message }); }

    const suffix = path.extname(stored.name);
    const tracks = containerMedia(suffix, storedData);
    const kind = tracks?.kind || mediaKindOf(suffix);

    rememberMediaOwner(stored.name, me.id);

    // 只在头像上传（avatarCrop=1）时顺手生成 128px 正方形缩略图；
    // 普通聊天图片直接返回，若后续真有人请求 -t128.png 会由 GET /media/<name>-t128.png 按需生成。

    let thumb = '';

    if (kind === 'image' && path.extname(stored.name).toLowerCase() === '.png' && url.searchParams.get('avatarCrop') === '1') {

      try {

        const thumbName = stored.name.replace(/\.png$/i, '-t128.png');

        const thumbPath = path.join(MEDIA_DIR, thumbName);

        // 统一走安全写入：已存在且有效则复用，否则用「实际保存的内容」生成（并发合并 + 原子写入）。

        await writeAvatarThumbFile(thumbPath, storedData, { autoCrop: false });

        thumb = '/media/' + thumbName;

      } catch { /* 不是标准 PNG 就跳过，不影响原图 */ }

    } else if (kind === 'image' && url.searchParams.get('avatarCrop') !== '1') {
      // 普通聊天大图在后台异步预热 -p960.webp，不阻塞上传响应，让群友首屏直接命中 Nginx 磁盘缓存。
      prewarmChatPreviewWebp(stored.name, data.length);
    }

    // 响应里的 size / contentType 以实际保存的内容为准（头像原图可能已被缩小并转成 PNG）。
    const storedType = tracks?.contentType || imageBufferType(storedData) || mediaType(suffix);
    return json(res, 201, { ok: true, url: `/media/${stored.name}`, thumb, kind, size: storedData.length, contentType: storedType, deduped: stored.reused });

  }

  if (route.startsWith('/api/media/') && req.method === 'DELETE') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const name = path.basename(decodeURIComponent(route.slice('/api/media/'.length)));

    const owner = mediaOwnerOf(name);

    if (!owner) return json(res, 404, { error: '文件不存在或来源不明' });

    if (owner !== me.id) return json(res, 403, { error: '不能删除别人的文件' });

    const filePath = path.join(MEDIA_DIR, name);

    await mediaReady;
    let deletedSize = 0;

    try { deletedSize = fs.statSync(filePath).size; } catch { /* ignore */ }

    try {

      fs.unlinkSync(filePath);

      if (mediaTotalBytes !== null) mediaTotalBytes = Math.max(0, mediaTotalBytes - deletedSize);

    } catch { /* already gone */ }

    // 同步清理派生的 WebP 预览图与头像缩略图，避免孤儿文件残留。
    for (const derivedName of [chatPreviewNameOf(name), /\.png$/i.test(name) && !/-t128\.png$/i.test(name) ? thumbNameOf(name) : '']) {
      if (!derivedName) continue;
      const derivedPath = path.join(MEDIA_DIR, derivedName);
      try {
        const dSize = fs.statSync(derivedPath).size;
        fs.unlinkSync(derivedPath);
        if (mediaTotalBytes !== null) mediaTotalBytes = Math.max(0, mediaTotalBytes - dSize);
      } catch { /* ignore */ }
    }

    // 去重索引也要跟着删，否则下次相同文件会指向一个已经不存在的名字。

    MEDIA_HASHES.delete(name.slice(0, 24));

    return json(res, 200, { ok: true });

  }

  // ── 任意文件上传（群文件、聊天里互传文件）───────────────────────────────

  // 图片/视频/语音还是走 /api/media 走内联预览；这里专收"真正的文件"，

  // 用 X-File-Name 传原始文件名，下载时按原名还原。

  if (route === '/api/files' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    let data;

    try { data = await rawBody(req, 3 * 1024 * 1024 * 1024); } catch (error) { return json(res, 413, { error: error.message || '文件不能超过 3GB' }); }

    if (!data.length) return json(res, 400, { error: '文件为空' });

    const disk = await RelayMetrics.diskUsedPercent(DATA_DIR);

    if (disk && disk.freeBytes < 200 * 1024 * 1024) return json(res, 507, { error: '服务器磁盘空间不足，暂时不能保存文件' });

    const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'file.bin'));

    let stored;

    try { stored = storeFile(data, rawName); }

    catch (error) { return json(res, error.status || 500, { error: error.message }); }

    // 登记为"传输文件"：默认 24 小时过期，对方下载一次后自动删除

    registerTransientFile(stored.name, {

      uploaderId: me.id,

      original: stored.original,

      oneShot: true,

      ttlMs: 24 * 60 * 60 * 1000

    });

    return json(res, 201, {

      ok: true,

      url: `/files/${stored.name}`,

      name: stored.original,

      size: stored.size,

      kind: 'file',

      contentType: contentTypeOf(stored.original),

      deduped: stored.reused,

      expiresIn: 24 * 60 * 60 * 1000,

      oneShot: true

    });

  }

  if (route.startsWith('/files/') && (req.method === 'GET' || req.method === 'HEAD')) {

    const name = path.basename(decodeURIComponent(route.slice('/files/'.length)));

    const file = path.join(FILE_DIR, name);

    let stat; try { stat = fs.statSync(file); } catch { stat = null; }

    // MEDIA-CLOUD-FALLBACK：本机缺失的 /media（多为官网账号头像/群图片）回源官网取一次
    if ((!stat || !stat.isFile()) && mediaFallbackOrigin()) {
      try {
        const rr = await fetch(mediaFallbackOrigin() + route, { signal: AbortSignal.timeout(10000) });
        if (rr.ok) {
          const buf = Buffer.from(await rr.arrayBuffer());
          const ctype = rr.headers.get('content-type') || mediaType(path.extname(name).toLowerCase());
          if (!parseChatPreviewName(name) || ctype.includes('webp')) {
            try { fs.writeFileSync(file, buf); } catch { /* 缓存失败不影响返回 */ }
          }
          res.writeHead(200, { 'content-type': ctype, 'content-length': buf.length, 'cache-control': 'private, max-age=86400' });
          return res.end(buf);
        }
      } catch { /* 回源失败继续 404 */ }
    }
    if (!stat || !stat.isFile()) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      });
      res.end(JSON.stringify({ error: '文件不存在' }));
      return;
    }

    const download = fileDownloadName(name);

    // 一次性传输文件：只在 GET 请求完整传输（200 或 tail 206）成功后才标记已下载，避免 HEAD 或分片 Range 误删

    res.on('finish', () => {

      if (req.method === 'GET' && !res.destroyed && res._fileTransferFullOrTail === true) {

        try { markFileDownloaded(name); } catch { /* 忽略 */ }

      }

    });

    sendFileRanged(req, res, file, stat, {

      'content-type': contentTypeOf(download),

      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(download)}`,

      'cache-control': 'private, max-age=31536000, immutable'

    });

    return;

  }

  // 内置预设表情：两套 QQ 小表情，人人自带，不可删。

  if (route === '/api/stickers/builtin' && req.method === 'GET') {

    let files = [];

    try { files = (await fs.promises.readdir(BUILTIN_STICKER_DIR)).filter((n) => n.toLowerCase().endsWith('.png')).sort(); }

    catch { files = []; }

    // 分组顺序 = 面板里从上到下的顺序。whale 排最前（新一组鲸鱼表情）。

    const packs = [

      { id: 'whale', name: '鲸鱼表情', urlPrefix: '/stickers/builtin/' },

      { id: 'qq', name: 'QQ 表情', urlPrefix: '/stickers/builtin/' },

      { id: 'qqfull', name: 'QQ 全身小表情', urlPrefix: '/stickers/builtin/' }

    ];

    const stickers = files.map((name, index) => {

      const base = name.replace(/\.png$/i, '');

      const pack = base.startsWith('whale-') ? 'whale'

        : base.startsWith('qqfull-') ? 'qqfull' : 'qq';

      const label = base.replace(/^(whale|qqfull|qq)-/, '').replace(/^\d+_/, '');

      return {

        id: 'builtin-' + base,

        url: '/stickers/builtin/' + encodeURIComponent(name),

        name: label,

        pack,

        order: index

      };

    });

    return json(res, 200, { ok: true, packs, stickers });

  }

  if (route === '/api/stickers' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const rawList = accounts.stickers(bearer(req)) || [];
    const alive = [];
    let dropped = 0;
    for (const st of rawList) {
      const u = String(st && st.url || '');
      let ok = false;
      if (u.startsWith('/media/')) {
        try { ok = fs.statSync(path.join(MEDIA_DIR, path.basename(u.split('?')[0]))).isFile(); } catch { ok = false; }
      } else if (u) { ok = true; }
      if (ok) alive.push(st); else dropped += 1;
    }
    return json(res, 200, { ok: true, stickers: alive, dropped });

  }

  if (route === '/api/stickers' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    return json(res, 201, { ok: true, ...(await accounts.addSticker(bearer(req), input.url)) });

  }

  if (route.startsWith('/api/stickers/') && req.method === 'DELETE') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    return json(res, 200, { ok: await accounts.removeSticker(bearer(req), decodeURIComponent(route.slice('/api/stickers/'.length))) });

  }

  if (route === '/api/history' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    let chat = String(url.searchParams.get('chat') || '');

    if (!chat) return json(res, 400, { error: '缺少会话' });

    const before = Number(url.searchParams.get('before')) || 0;

    const beforeId = String(url.searchParams.get('beforeId') || '');

    const limit = Number(url.searchParams.get('limit')) || 50;

    // 老群记录在 group:<groupId>，现在按频道分开存：默认频道读的时候把老记录并进来。

    const also = [];

    // 旧版客户端只知道 group:<群>，没有频道这回事 —— 帮它落到默认频道，别让它看到空白。

    const legacy = /^group:(g_[\w-]+)$/.exec(chat);

    if (legacy) {

      const first = accounts.groupChannel(accounts.groups[legacy[1]], '');

      if (first) { chat = `group:${legacy[1]}:${first.id}`; also.push(`group:${legacy[1]}`); }

    }

    const mm = /^group:(g_[\w-]+):(.+)$/.exec(chat);

    if (mm) {

      const group = accounts.groups[mm[1]];

      const first = (group?.channels || [])[0];

      if (first && first.id === mm[2] && !also.includes(`group:${mm[1]}`)) also.push(`group:${mm[1]}`);

    }

    const cacheKey='history:'+JSON.stringify([me.id,chat,before,beforeId,limit,also,history.getChatRevision(me.id,chat,also)]);

    let cached=responseCache.get(cacheKey);
    if (!cached) {
      const page = history.page(me.id,chat,{before,beforeId,limit,also});
      const messages = page.messages.map(m => ({
        ...m, attachment: restoreVoice(m.attachment),
        attachments: Array.isArray(m.attachments) ? m.attachments.map(restoreVoice) : m.attachments,
      }));
      cached = JSON.stringify({ok:true,...page,messages});
      responseCache.set(cacheKey,cached,{ttlMs:2000});
    }

    res.writeHead(200,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});return res.end(cached);

  }

  if (route === '/api/history/search' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    let chat = String(url.searchParams.get('chat') || '');

    if (!chat && url.searchParams.get('global') !== '1') return json(res, 400, { error: '缺少会话' });

    const type = String(url.searchParams.get('type') || 'all');

    const keyword = String(url.searchParams.get('q') || '');

    const also = [];

    const legacy = /^group:(g_[\w-]+)$/.exec(chat);

    if (legacy) {

      const first = accounts.groupChannel(accounts.groups[legacy[1]], '');

      if (first) { chat = `group:${legacy[1]}:${first.id}`; also.push(`group:${legacy[1]}`); }

    }

    const mm = /^group:(g_[\w-]+):(.+)$/.exec(chat);

    if (mm) {

      const group = accounts.groups[mm[1]];

      const first = (group?.channels || [])[0];

      if (first && first.id === mm[2] && !also.includes(`group:${mm[1]}`)) also.push(`group:${mm[1]}`);

    }

    return json(res, 200, { ok: true, ...history.search(me.id, chat, { type, keyword, offset: url.searchParams.get('offset'), limit: Number(url.searchParams.get('limit')) || 200, also }) });

  }

  if (route === '/api/history/summaries' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    return json(res, 200, { ok: true, summaries: history.summaries(me.id) });

  }

  if (route === '/api/history/attachments' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    try {
      const input = await body(req);
      const chat = String(input.chat || '');
      const id = String(input.id || '');
      const [kind, target, channelId] = chat.split(':');
      if (!id || !target || !['group', 'friend', 'bot'].includes(kind)
        || chat !== [kind, target, ...(kind === 'group' && channelId ? [channelId] : [])].join(':')
        || !Array.isArray(input.attachments) || input.attachments.length > 9) {
        return json(res, 400, { error: '附件回填参数无效' });
      }
      const uploaded = input.attachments.map(attachment => {
        const match = /^\/(media|files)\/([a-f0-9]{24}(?:\.[a-z0-9]{1,11})?)$/.exec(String(attachment?.url || ''));
        if (!match) throw new Error('附件必须使用上传后返回的地址');
        const [, bucket, name] = match;
        const stat = fs.statSync(path.join(bucket === 'media' ? MEDIA_DIR : FILE_DIR, name), { throwIfNoEntry: false });
        if (!stat?.isFile()) throw new Error('已上传的附件不存在');
        return { ...attachment, kind: bucket === 'files' ? 'file' : attachment.kind, size: stat.size };
      });

      let groupKeys = [chat];
      let recipients = [[me.id, groupKeys]];
      if (kind === 'group') {
        if (!accounts.canGroup(me.id, target)) return json(res, 403, { error: '没有这个会话的权限' });
        const first = accounts.groupChannel(accounts.groups[target], '');
        if (first && (!channelId || channelId === first.id)) {
          groupKeys = [`group:${target}:${first.id}`, `group:${target}`];
        }
        recipients = accounts.groupMembers(target).map(uid => [uid, groupKeys]);
      } else if (kind === 'friend') {
        recipients.push([target, [`friend:${me.id}`]]);
      }

      const original = groupKeys.map(key => history.find(me.id, key, id))
        .find(item => item?.fromMe && item.senderId === me.id && !item.revoked);
      if (!original) return json(res, 404, { error: '找不到可回填的消息' });

      const updates = [];
      for (const [uid, keys] of recipients) {
        for (const key of keys) {
          const item = history.completeAttachments(uid, key, id, me.id, uploaded);
          if (item) updates.push({ uid, key, item });
        }
      }
      if (!history.flush()) return json(res, 503, { error: '附件回填暂时无法保存，请重试' });
      for (const { uid, key, item } of updates) {
        const message = { ...item, attachments: item.attachments || [] };
        sendUser(uid, { type: 'message-updated', chat: key, message });
        if (uid === me.id && chat !== key && !updates.some(update => update.uid === uid && update.key === chat)) {
          sendUser(uid, { type: 'message-updated', chat, message });
        }
      }
      return json(res, 200, { ok: true, message: updates.find(update => update.uid === me.id)?.item });
    } catch (error) {
      return json(res, Number(error.status) || 400, { error: error.message });
    }
  }

  if (route === '/api/history/edit' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const chat = String(input.chat || '');

      const item = history.edit(me.id, chat, String(input.id || ''), input.text);
      noteGroupMemoryFromHistory(chat, item);
      // Cross-scope edit sync (2026-11-10): keep the owner's private mirror in step.
      if (String(chat).startsWith('group:') && item?.id) {
        try {
          const editGroupId = String(chat).slice('group:'.length).split(':')[0];
          const editGroup = accounts.groups?.[editGroupId];
          if (editGroup) {
            const editPolicy = groupMemoryPolicy(editGroupId);
            for (const botId of editPolicy.botIds) {
              const botOwner = accounts.agentOwnerOf(editGroup, botId) || '';
              if (!botOwner) continue;
              try { apiBots.updateOwnerGroupStatement(botOwner, botId, editGroupId, String(item.id), String(item.text || '')); } catch { /* best effort */ }
            }
          }
        } catch (error) { console.warn('[group-memory] cross-scope edit skipped:', error?.message || error); }
      }


      // 已经发给 Bot 的那条改不了它记忆里的版本；这里只改界面记录，

      // 并推给同一账号的其它窗口，让它们同步。

      sendUser(me.id, { type: 'message-updated', chat, message: item });

      return json(res, 200, { ok: true, message: item });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  if (route === '/api/history/revoke' && req.method === 'POST') {
    const me = user();
    if (!me) return json(res, 401, { error: '请先登录' });
    const input = await body(req);

    try {
      const chat = String(input.chat || '');
      const messageId = String(input.id || '');
      const operator = { operatorId: me.id, operatorName: me.displayName || me.id };

      if (chat.startsWith('group:')) {
        const [, groupId, channelId] = chat.split(':');
        const group = accounts.groups[groupId];
        if (!group || !accounts.canGroup(me.id, groupId)) {
          return json(res, 403, { error: '没有这个会话的权限' });
        }

        const byAdmin = group.ownerId === me.id || (group.admins || []).includes(me.id);
        const members = accounts.groupMembers(groupId);
        const task = { chat, groupId, messageId, byAdmin, ...operator, recipients: members };
        let queued = false;
        const beforeRevoke = () => {
          if (queued) return;
          enqueueRevoke(task);
          queued = true;
        };
        const initial = byAdmin
          ? revokeCopies(task, members, beforeRevoke)
          : history.revokeForUsers([me.id], chat, messageId, { ownOnly: true, beforeRevoke });
        if (!initial.length) return json(res, 404, { error: '找不到可撤回的消息' });

        const results = byAdmin ? initial : [...initial, ...revokeCopies(task, members.filter(uid => uid !== me.id))];
        const item = (results.find(result => result.userId === me.id) || results[0]).item;
        noteGroupMemoryFromHistory(chat, item);
        try { groupMemory.deleteSource(groupId, messageId, { reason: 'message-revoked', operator: me.id }); }
        catch (error) { console.warn('[group-memory] revoke invalidation failed:', error?.message || error); }
        try {
          for (const botId of groupMemoryPolicy(groupId).botIds) {
            const botOwner = accounts.agentOwnerOf(group, botId);
            if (botOwner) apiBots.retractOwnerGroupStatement?.(botOwner, botId, groupId, messageId);
          }
        } catch (error) { console.warn('[group-memory] cross-scope retract skipped:', error?.message || error); }

        const legacyChat = 'group:' + groupId;
        const defaultChat = chatKeyOf('group', groupId, '', '', '', accounts.groupChannel(group)?.id);
        const chatsByUser = new Map();
        for (const result of results) {
          if (!chatsByUser.has(result.userId)) chatsByUser.set(result.userId, new Set());
          const chats = chatsByUser.get(result.userId);
          chats.add(result.chat);
          if (result.chat === legacyChat) chats.add(defaultChat);
        }
        const resolvedChannelId = channelId || accounts.groupChannel(group)?.id || '';
        for (const uid of members) {
          for (const key of chatsByUser.get(uid) || [channelId ? chat : defaultChat]) {
            sendUser(uid, { type: 'message-revoked', chat: key, groupId, id: messageId, byAdmin: item.revokedByAdmin === true, ...operator });
          }
          for (const entry of sockets.get(uid) || []) {
            if (entry.role === 'agent' && safeUser(entry, uid)) {
              send(entry.socket, { type: 'message-revoked', chat: channelId ? chat : defaultChat, groupId, channelId: resolvedChannelId, id: messageId, byAdmin: item.revokedByAdmin === true, ...operator });
            }
          }
        }
        try {
          apiGroupDelivery?.handleRevokeMessage?.(groupId, resolvedChannelId, messageId);
          for (const botId of group?.agentIds || []) {
            const botOwner = accounts.agentOwnerOf(group, botId);
            if (botOwner) {
              apiBots.removeGroupMessageById?.(botOwner, botId, groupId, messageId);
              apiBots.retractOwnerGroupStatement?.(botOwner, botId, groupId, messageId);
            }
          }
        } catch { /* ignore local session prune errors */ }
        return json(res, 200, { ok: true, message: item, ...(byAdmin && { admin: true, affected: chatsByUser.size }) });
      }

      const peerId = chat.startsWith('friend:') ? chat.slice('friend:'.length) : '';
      const selfTask = { chat, messageId, byAdmin: false, ...operator, recipients: [me.id] };
      const peerTask = peerId && peerId !== me.id
        ? { ...selfTask, chat: 'friend:' + me.id, recipients: [peerId] }
        : null;
      const item = history.revoke(me.id, chat, messageId, {
        beforeRevoke: peerTask ? () => enqueueRevoke(selfTask, peerTask) : undefined
      });
      if (peerTask) {
        revokeCopies(peerTask, peerTask.recipients);
        sendUser(peerId, { type: 'message-revoked', chat: peerTask.chat, id: messageId, byAdmin: false, ...operator });
      }
      if (chat.startsWith('bot:')) {
        const botId = chat.slice('bot:'.length);
        try { apiBots.removeSessionMessageById?.(me.id, botId, '', messageId); } catch {}
        for (const entry of sockets.get(me.id) || []) {
          if (entry.role === 'agent' && entry.agentId === botId && safeUser(entry, me.id)) {
            send(entry.socket, { type: 'message-revoked', chat, id: messageId, byAdmin: false, ...operator });
          }
        }
      }
      sendUser(me.id, { type: 'message-updated', chat, message: item });
      return json(res, 200, { ok: true, message: item });
    } catch (error) { return json(res, 400, { error: error.message }); }
  }

  if (route === '/api/history' && req.method === 'DELETE') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const chat = String(url.searchParams.get('chat') || '');

    if (!chat) return json(res, 400, { error: '缺少会话' });

    if (chat.startsWith('bot:')) {
      const agentId = chat.slice(4);
      if (agentId && apiBots.busy.has(agentId)) {
        return json(res, 409, { error: 'Bot 正在回复，请等待回复完成后再清空上下文' });
      }
      history.clear(me.id, chat);
      let clearedSessions = 0;
      const hasApiBot = agentId && !!apiBots.get(me.id, agentId);
      if (hasApiBot) {
        for (const s of apiBots.sessions(me.id, agentId)) {
          if (!s.groupId) {
            apiBots.removeSession(me.id, agentId, s.id);
            clearedSessions++;
          }
        }
      }
      nativeGroupRelays?.clearPrivateSession?.(agentId);
      const agentSockets = agentId
        ? [...(sockets.get(me.id) || [])].filter((entry) => entry.role === 'agent' && entry.agentId === agentId && safeUser(entry, me.id))
        : [];
      for (const entry of agentSockets) {
        send(entry.socket, { type: 'clear-context', agentId, chat, userId: publicUserIdOf(me), at: Date.now() });
      }
      if (agentId && !agentSockets.length && !hasApiBot) {
        outbox.push(me.id, agentId, { type: 'clear-context', _publicUserIds: true, agentId, chat, userId: publicUserIdOf(me), at: Date.now() });
      }
      if (agentId) replyClock.delete(`${me.id}\u0000${agentId}`);
      return json(res, 200, { ok: true, clearedContext: true, clearedSessions, notifiedAgents: agentSockets.length });
    }

    history.clear(me.id, chat);

    return json(res, 200, { ok: true });

  }

  // 好友/群备注：只改我自己看到的称呼

  if (route === '/api/remark' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const result = await accounts.setRemark(me.id, String(input.kind || ''), String(input.id || ''), input.remark);

    return json(res, 200, { ok: true, ...result });

  }

  if (route === '/api/social' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const social = accounts.social(me.id);

    // 好友列表带上在线状态：对方开着网页/手机时头像上有绿点。

    social.friends = social.friends.map((friend) => ({ ...friend, online: isUserOnline(friend.id) }));

    // 群成员也带在线状态：左边头像亮绿点就是在线的人。

    social.groups = (social.groups || []).map((group) => {

      const members = (group.members || []).map((member) => ({ ...member, online: isUserOnline(member.id) }));

      const agents = (group.agents || []).map((agent) => ({ ...agent, online: !!agentStatus(accounts.agentOwner(agent.id) || group.ownerId, agent.id).online }));

      return {

        ...group,

        members,

        agents,

        // 群友反馈（2026-11-04）：原来把真人和 Bot 混在一起算「在线 34 / 202」，

        // 看不出到底几个活人。现在分开给。

        usersOnline: members.filter((member) => member.online).length,

        agentsOnline: agents.filter((agent) => agent.online).length,

        onlineCount: members.filter((member) => member.online).length + agents.filter((agent) => agent.online).length,

        memberCount: members.length + agents.length,

        usersTotal: members.length,

        agentsTotal: agents.length

      };

    });

    return json(res, 200, { ok: true, ...social });

  }

  // ── 真人好友 ────────────────────────────────────────────────────────────

  // 加好友只交换「公开 ID + 昵称」，不交换任何 Bot 信息；成为好友后能私聊、能拉进群。

  // 搜索框里填公开 ID 或绑定的 QQ 号都能找到人，登录账号不出现在任何人的界面上。

  // ── Bot 私聊授权：别人的 Bot 要先向主人申请 ──────────────

  if (route === '/api/botchat/request' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const result = await accounts.requestBotChat(me.id, String(input.agentId || ''));

      const ownerId = accounts.agentOwner(String(input.agentId || ''));

      if (ownerId && result.status === 'pending') {

        sendUser(ownerId, { type: 'botchat-request', agentId: String(input.agentId || ''), from: { id: me.id, displayName: me.displayName || me.id }, at: Date.now() });

      }

      return json(res, 200, { ok: true, ...result });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  if (route === '/api/botchat/review' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    try {

      const result = await accounts.reviewBotChat(me.id, String(input.agentId || ''), String(input.requesterId || ''), input.action === 'reject' ? 'reject' : 'approve');

      if (input.requesterId) {

        sendUser(String(input.requesterId), { type: 'botchat-result', agentId: String(input.agentId || ''), status: result.status });

      }

      return json(res, 200, { ok: true, ...result });

    } catch (error) { return json(res, 400, { error: error.message }); }

  }

  if (route === '/api/botchat/pending' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    return json(res, 200, { ok: true, items: accounts.botChatPending(me.id) });

  }

  if (route === '/api/botchat/mine' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const items = accounts.myBotChatRequests(me.id).map(item => ({ ...item, avatar: accounts.agentAvatar(item.agentId), online: [...(sockets.get(accounts.agentOwner(item.agentId)) || [])].some(s => s.role === 'agent' && s.agentId === item.agentId && s.socket.readyState === WebSocket.OPEN) }));

    return json(res, 200, { ok: true, items });

  }



  if (route === '/api/friends/request' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const targetKey = String(input.id || '').trim();

    if (!targetKey) return json(res, 400, { error: '请填写对方的数字 ID 或 QQ 号' });

    const result = await accounts.requestFriend(me.id, targetKey, { botId: String(input.botId || '') });

    const target = accounts.accounts.find((a) => a.id === result.targetId);

    // 推给对方：好友页立刻冒红点，不用刷新。

    sendUser(result.targetId, { type: 'friend-request', from: { id: me.id, publicId: me.publicId || '', displayName: me.displayName || me.id }, at: Date.now() });

    sendUser(me.id, { type: 'social-updated' });

    return json(res, 200, { ok: true, ...result, target: { id: result.targetId, publicId: target?.publicId || '', displayName: target?.displayName || result.targetId } });

  }

  if (route === '/api/friends/accept' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const fromId = String(input.id || '').trim();

    if (!fromId) return json(res, 400, { error: '请填写对方账号' });

    await accounts.acceptFriend(me.id, fromId, String(input.botId || ''));

    const from = accounts.accounts.find((a) => a.id === fromId);

    sendUser(fromId, { type: 'friend-accepted', friend: { id: me.id, publicId: me.publicId || '', displayName: me.displayName || me.id } });

    sendUser(me.id, { type: 'social-updated' });

    sendUser(fromId, { type: 'social-updated' });

    return json(res, 200, { ok: true, friend: { id: fromId, publicId: from?.publicId || '', displayName: from?.displayName || fromId } });

  }

  if (route === '/api/friends/reject' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const fromId = String(input.id || '').trim();

    await accounts.rejectFriend(me.id, fromId);

    sendUser(me.id, { type: 'social-updated' });

    return json(res, 200, { ok: true });

  }

  if (route === '/api/friends/cancel' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const targetId = String(input.id || '').trim();

    await accounts.cancelFriendRequest(me.id, targetId);

    sendUser(me.id, { type: 'social-updated' });

    return json(res, 200, { ok: true });

  }

  if (route === '/api/friends/remove' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const targetId = String(input.id || '').trim();

    await accounts.removeFriend(me.id, targetId);

    sendUser(me.id, { type: 'social-updated' });

    sendUser(targetId, { type: 'social-updated' });

    return json(res, 200, { ok: true });

  }

  if (route === '/api/botchat/remove' && req.method === 'POST') {
    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });
    const input = await body(req);
    const result = await accounts.removeBotContact(me.id, String(input.agentId || ''));
    sendUser(me.id, { type: 'social-updated' });
    if (result?.ownerId) sendUser(result.ownerId, { type: 'social-updated' });
    return json(res, 200, { ok: true, removed: result?.removed || '' });
  }

  // 按公开 ID / 绑定 QQ 号精确查人：只有匹配才返回昵称，不做模糊搜索，防止拿好友接口枚举全站账号。

  if (route === '/api/friends/lookup' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const key = String(url.searchParams.get('id') || '').trim();

    if (!key) return json(res, 400, { error: '请填写数字 ID 或 QQ 号' });

    const target = accounts.searchAccount(key);

    if (!target) return json(res, 404, { error: '这个 ID 不存在' });

    if (target.id === me.id) return json(res, 200, { ok: true, account: { id: me.id, publicId: me.publicId || '', displayName: me.displayName || me.id, self: true } });

    const social = accounts.social(me.id);

    return json(res, 200, {

      ok: true,

      account: {

        id: target.id,

        publicId: target.publicId || '',

        displayName: target.displayName || target.id,

        friend: social.friends.some((item) => item.id === target.id),

        pending: social.outgoingRequests.some((item) => item.id === target.id)

      }

    });

  }

  // ── 群：群号搜索 / 申请进群 / 审批 ──────────────────────────────────────

  const groupMemoryMatch = /^\/api\/groups\/([\w.-]+)\/memory$/.exec(route);
  if(groupMemoryMatch && req.method==='GET'){
    const me=user(),groupId=groupMemoryMatch[1];
    if(!me||!accounts.canGroup(me.id,groupId))return json(res,403,{error:'无权访问该群记忆'});
    const access=groupMemory.access(groupId);
    const page=access.store.page(access.ctx,{query:String(url.searchParams.get('q')||'').slice(0,500),offset:Number(url.searchParams.get('offset'))||0,limit:50});
    // F07: explain each card in user language without exposing raw internals in the main view.
    const cards=page.cards.map(card=>({...card,explanation:explainMemoryCard(card)}));
    return json(res,200,{ok:true,...page,cards,explanationSummary:explainMemoryPage(cards)});
  }
  // User-initiated "delete long-term memory" is separate from "clear my chat view".
  // Only the group owner/admin may delete a shared card; members only clear their own view.
  if(groupMemoryMatch && req.method==='DELETE'){
    const me=user(),groupId=groupMemoryMatch[1],cardId=String(url.searchParams.get('card')||'').slice(0,128);
    const group=accounts.groups?.[groupId];
    if(!me||!group||!accounts.canGroup(me.id,groupId))return json(res,403,{error:'无权访问该群记忆'});
    if(!(group.ownerId===me.id||(group.admins||[]).includes(me.id)))return json(res,403,{error:'只有群主或管理员可以删除群共享记忆'});
    if(cardId){
      const removed=groupMemory.deleteCard(groupId,cardId,{reason:'user-delete-card',operator:me.id});
      groupMemory.access(groupId);
      return json(res,200,{ok:true,deleted:removed});
    }
    const cleared=groupMemory.clear(groupId,{reason:'user-clear-group-memory',operator:me.id});
    groupMemory.access(groupId);
    return json(res,200,{ok:true,cleared});
  }
  if (route === '/api/groups/lookup' && req.method === 'GET') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const number = String(url.searchParams.get('number') || '').trim();

    if (!number) return json(res, 400, { error: '请填写群号' });

    const group = accounts.findGroupByNumber(number);

    if (!group) return json(res, 404, { error: '这个群号不存在' });

    return json(res, 200, { ok: true, group: accounts.groupCard(group, me.id) });

  }

  if (route === '/api/groups/join' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const number = String(input.number || '').trim();

    if (!number) return json(res, 400, { error: '请填写群号' });

    const result = await accounts.requestJoinGroup(me.id, number, input.answer);

    const group = accounts.groups[result.groupId];

    if (result.joined) {

      // 直接进群的（无验证 / 答对了）：所有人都刷新一下成员栏。

      for (const uid of accounts.groupMembers(result.groupId)) sendUser(uid, { type: 'social-updated' });

      sendUser(me.id, { type: 'group-joined', groupId: result.groupId, name: group?.name || '' });

    } else {

      // 待审批：只通知群主和管理员，普通成员看不到申请。

      for (const uid of [group?.ownerId, ...(group?.admins || [])].filter(Boolean)) {

        sendUser(uid, { type: 'group-join-request', groupId: result.groupId, groupName: group?.name || '', from: { id: me.id, publicId: me.publicId || '', displayName: me.displayName || me.id } });

      }

      sendUser(me.id, { type: 'social-updated' });

    }

    return json(res, 200, { ok: true, ...result });

  }

  if (route === '/api/groups/review' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const groupId = String(input.groupId || '').trim();

    const targetId = String(input.id || '').trim();

    const action = input.action === 'reject' ? 'reject' : 'approve';

    if (!groupId || !targetId) return json(res, 400, { error: '缺少群或申请人' });

    const result = await accounts.reviewJoinGroup(me.id, groupId, targetId, action);

    for (const uid of accounts.groupMembers(groupId)) sendUser(uid, { type: 'social-updated' });

    sendUser(targetId, { type: 'social-updated' });

    if (action === 'approve') sendUser(targetId, { type: 'group-joined', groupId, name: accounts.groups[groupId]?.name || '' });

    return json(res, 200, { ok: true, ...result });

  }

  if (route === '/api/groups' && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const group = await accounts.createGroup(me.id, input.name, Array.isArray(input.memberIds) ? input.memberIds : [], Array.isArray(input.agentIds) ? input.agentIds : [], {

      joinMode: input.joinMode, joinQuestion: input.joinQuestion, joinAnswer: input.joinAnswer

    });

    for (const uid of group.members) sendUser(uid, { type: 'social-updated' });

    return json(res, 201, { ok: true, group: accounts.groupCard(group, me.id) });

  }

  // ── 群文件：列表 / 上传（可转发别人发过的文件）/ 删除 ──────────────────

  // ?cat=<分组 id> 只列这个分组的文件；不带就列全群（管理视角）。

  const groupFileMatch = /^\/api\/groups\/(g_[\w-]+)\/files(?:\/([\w-]+))?$/.exec(route);

  if (groupFileMatch && req.method === 'GET' && !groupFileMatch[2]) {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const group = accounts.groups[groupFileMatch[1]];

    if (!group) return json(res, 404, { error: '群聊不存在' });

    return json(res, 200, {

      ok: true,

      files: accounts.groupFiles(me.id, groupFileMatch[1], url.searchParams.get('cat') || ''),

      canUpload: accounts.canUploadFile(group, me.id),

      filePolicy: group.filePolicy || 'all'

    });

  }

  if (groupFileMatch && req.method === 'POST' && !groupFileMatch[2]) {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    const file = await accounts.addGroupFile(me.id, groupFileMatch[1], input);

    const count = (accounts.groups[groupFileMatch[1]]?.files || []).length;

    for (const uid of accounts.groupMembers(groupFileMatch[1])) sendUser(uid, { type: 'group-files-updated', groupId: groupFileMatch[1], count });

    return json(res, 201, { ok: true, file });

  }

  if (groupFileMatch && req.method === 'DELETE' && groupFileMatch[2]) {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    await accounts.removeGroupFile(me.id, groupFileMatch[1], groupFileMatch[2]);

    const count = (accounts.groups[groupFileMatch[1]]?.files || []).length;

    for (const uid of accounts.groupMembers(groupFileMatch[1])) sendUser(uid, { type: 'group-files-updated', groupId: groupFileMatch[1], count });

    return json(res, 200, { ok: true });

  }

  const groupMatch = /^\/api\/groups\/(g_[\w-]+)$/.exec(route);

  if (groupMatch && req.method === 'DELETE') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    await accounts.deleteGroup(me.id, groupMatch[1]);

    sendUser(me.id, { type: 'social-updated' });

    return json(res, 200, { ok: true });

  }

  if (groupMatch && req.method === 'POST') {

    const me = user(); if (!me) return json(res, 401, { error: '请先登录' });

    const input = await body(req);

    if (input.action === 'dissolve') {

      await accounts.deleteGroup(me.id, groupMatch[1]);

    } else if (input.action === 'leave') {

      await accounts.leaveGroup(me.id, groupMatch[1]);

    } else if (input.action === 'join-settings') {

      await accounts.setGroupJoin(me.id, groupMatch[1], { joinMode: input.joinMode, joinQuestion: input.joinQuestion, joinAnswer: input.joinAnswer });

    } else if (input.action === 'rules') {

      await accounts.setGroupRules(me.id, groupMatch[1], { muteAll: input.muteAll, filePolicy: input.filePolicy, announcement: input.announcement, announcementRequired: input.announcementRequired });

    } else if (input.action === 'category-announcement') {

      // 分组公告：只属于某一个分组，别组的人看不到也收不到。

      await accounts.setCategoryAnnouncement(me.id, groupMatch[1], input.categoryId, { announcement: input.announcement, announcementRequired: input.announcementRequired });

    } else if (input.action === 'category-ack') {

      await accounts.ackCategoryAnnouncement(me.id, groupMatch[1], input.categoryId);

    } else if (input.action === 'announcement-ack') {

      // 读完公告的回执。只认本人，别人替不了。

      await accounts.ackAnnouncement(me.id, groupMatch[1]);

    } else if (String(input.action || '').startsWith('channel-') || String(input.action || '').startsWith('category-')) {

      // 频道分组：群主和管理员自由建分组/频道（闲聊区、攻略区、人设区、插件区……）。

      await accounts.groupChannelAction(me.id, groupMatch[1], input.action, input);

    } else {

      await accounts.groupAction(me.id, groupMatch[1], input.action, String(input.id || ''), Number(input.duration) || 0);
      // A08: when a Bot is removed from the group, revoke its layered memory scope for this group.
      if (input.action === 'remove' && String(input.id || '')) {
        const removedBotId = String(input.id);
        const group = accounts.groups[groupMatch[1]];
        const removedOwner = group ? accounts.agentOwnerOf(group, removedBotId) : '';
        if (removedOwner) { try { apiBots.revokeMemoryScope?.(removedOwner, removedBotId, groupMatch[1]); } catch { /* best effort */ } }
      }

    }

    // 被移出群的人也要收到通知（他已经不在 members 里了，遍历新成员通知不到）。

    sendUser(String(input.id || ''), { type: 'social-updated' });

    for (const uid of accounts.groupMembers(groupMatch[1])) sendUser(uid, { type: 'social-updated' });

    const card = accounts.groups[groupMatch[1]] ? accounts.groupCard(accounts.groups[groupMatch[1]], me.id) : null;

    return json(res, 200, { ok: true, group: card });

  }

  // STICKER-MARKET（2026-11-22）：表情包市场（浏览/下载/审核/删除/投稿）。
  // 之前桌面端没有这个模块，/api/market/stickers 落到 404 → 界面显示「未知接口」。
  try {
    if (await handleStickerMarket({ req, res, route, url, user: () => accounts.user(bearer(req)), json, rawBody, body, dataDir: DATA_DIR, builtinDir: BUILTIN_STICKER_DIR })) return;
  } catch (error) {
    console.error('[sticker-market] 处理失败:', error?.message || error);
    return json(res, 500, { ok: false, error: '表情包市场暂时不可用：' + (error?.message || error) });
  }

  if (route.startsWith('/api/')) return json(res, 404, { error: '未知接口' });

  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '不支持的请求方法' });

  if (route.startsWith('/media/')) {

    const name = path.basename(decodeURIComponent(route.slice('/media/'.length)));

    const file = path.join(MEDIA_DIR, name);

    let stat; try { stat = fs.statSync(file); } catch { stat = null; }

    const isThumb = /^[a-f0-9]{24}-t128\.png$/i.test(name);
    if (isThumb) {
      const original = path.join(MEDIA_DIR, name.replace(/-t128\.png$/i, '.png'));
      let bytes = await readAvatarThumb(file, stat);
      if (!bytes) {
        try {
          const remote = !fs.existsSync(original) && mediaFallbackOrigin();
          const result = remote
            ? await writeAvatarThumbFile(file, async () => {
                const rr = await fetch(remote + '/media/' + name, { signal: AbortSignal.timeout(10000) });
                if (!rr.ok) throw new Error('missing remote thumbnail');
                return Buffer.from(await rr.arrayBuffer());
              }, { encodedThumb: true })
            : await writeAvatarThumbFile(file, () => fs.promises.readFile(original));
          stat = await fs.promises.stat(file);
          bytes = result.buf || await readAvatarThumb(file, stat);
        } catch { /* An invalid thumbnail must never be served with immutable caching. */ }
        if (!bytes) {
          res.setHeader('cache-control', 'no-store');
          return json(res, 404, { error: '这张图片暂时无法生成缩略图' });
        }
      }
      if (bytes) {
        const headers = { 'content-type': imageBufferType(bytes), 'cache-control': 'private, max-age=31536000, immutable' };
        if (req.headers.range) return sendFileRanged(req, res, file, stat, headers);
        res.writeHead(200, { ...headers, 'content-length': bytes.length });
        return res.end(req.method === 'HEAD' ? undefined : bytes);
      }
    }
    // 聊天大图按需生成 960px WebP 预览图（落盘后由 Nginx 直接命中返回，原图仅在点开查看时加载）
    if (!stat || !stat.isFile()) {
      const previewMeta = parseChatPreviewName(name);
      if (previewMeta) {
        const original = path.join(MEDIA_DIR, previewMeta.originalName);
        let originalStat; try { originalStat = fs.statSync(original); } catch { originalStat = null; }
        if (originalStat?.isFile()) {
          const webpBuf = await generateChatPreviewWebp(original, file);
          if (webpBuf && webpBuf.length > 0) {
            res.writeHead(200, {
              'content-type': 'image/webp',
              'content-length': webpBuf.length,
              'cache-control': 'private, max-age=31536000, immutable',
            });
            return res.end(req.method === 'HEAD' ? undefined : webpBuf);
          }
          // 若当前环境无 sharp 或个别损坏图转码失败，直接兜底返回原图且不写假 .webp 文件
          sendFileRanged(req, res, original, originalStat, {
            'content-type': mediaType(previewMeta.originalExt),
            'cache-control': 'private, max-age=300',
          });
          return;
        }
      }
    }
    // MEDIA-CLOUD-FALLBACK-ST2（2026-11-27）：静态 /media 缺失时回源官网取一次并落盘缓存
    if ((!stat || !stat.isFile()) && mediaFallbackOrigin()) {
      try {
        const rr = await fetch(mediaFallbackOrigin() + route, { signal: AbortSignal.timeout(10000) });
        if (rr.ok) {
          const buf = Buffer.from(await rr.arrayBuffer());
          const ctype = rr.headers.get('content-type') || mediaType(path.extname(name).toLowerCase());
          if (!parseChatPreviewName(name) || ctype.includes('webp')) {
            try { fs.writeFileSync(file, buf); } catch { /* 缓存失败不影响返回 */ }
          }
          res.writeHead(200, { 'content-type': ctype, 'content-length': buf.length, 'cache-control': 'private, max-age=86400' });
          return res.end(buf);
        }
      } catch { /* 回源失败继续 404 */ }
    }
    if (!stat || !stat.isFile()) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      });
      res.end(JSON.stringify({ error: '文件不存在' }));
      return;
    }

    const ext = path.extname(name).toLowerCase();

    if(['.png','.jpg','.jpeg','.gif','.webp'].includes(ext)&&!req.headers.range&&req.method==='GET'&&stat.size<=2*1024*1024){const key='media:'+file+':'+stat.size+':'+stat.mtimeMs;let bytes=responseCache.get(key);if(!bytes){bytes=await fs.promises.readFile(file);responseCache.set(key,bytes);}res.writeHead(200,{'content-type':mediaType(ext),'content-length':bytes.length,'cache-control':'private, max-age=31536000, immutable'});return res.end(bytes);}

    // 视频/语音要能拖进度条，必须真的回 206（见 sendFileRanged）。

    sendFileRanged(req, res, file, stat, {

      'content-type': storedTracks(name)?.contentType || mediaType(ext),

      'cache-control': 'private, max-age=31536000, immutable'

    });

    return;

  }

  // 内置表情图片

  if (route.startsWith('/stickers/builtin/')) {

    const name = path.basename(decodeURIComponent(route.slice('/stickers/builtin/'.length)));

    const file = path.join(BUILTIN_STICKER_DIR, name);

    let stat; try { stat = fs.statSync(file); } catch { stat = null; }

    if (!stat || !stat.isFile()) {
      res.writeHead(404, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=300',
      });
      res.end(JSON.stringify({ error: '表情不存在' }));
      return;
    }

    res.writeHead(200, {

      'content-type': 'image/png',

      'content-length': stat.size,

      'cache-control': 'public, max-age=31536000, immutable'

    });

    if (req.method === 'HEAD') { res.end(); return; }

    const s = fs.createReadStream(file);

    s.on('error', () => { if (!res.headersSent) res.statusCode = 500; if (!res.destroyed) res.destroy(); });

    res.once('close', () => s.destroy());

    s.pipe(res);

    return;

  }

  // 插件包下载：/downloads/plugins/<文件名>。和安装包分开目录，互不干扰。

  if (route.startsWith('/downloads/plugins/')) {

    const target = plugins.resolve(decodeURIComponent(route.slice('/downloads/plugins/'.length)));

    if (!target) return json(res, 404, { error: '插件包不存在' });

    const stat = fs.statSync(target.file);

    sendFileRanged(req, res, target.file, stat, {

      'content-type': 'application/zip',

      'content-disposition': `attachment; filename="${encodeURIComponent(target.name)}"`,

      'cache-control': 'public, max-age=300'

    });

    return;

  }

  // 增量更新脚本。官网主下载按钮给的是这个 —— Tunnel 单连接只有一百多 KB/s，

  // 137 MB 的完整包要下十几分钟，而 app.asar 增量包只要 1.6 MB。

  // .cmd 用来双击运行（.ps1 双击默认是记事本），.ps1 给愿意自己开终端的人。

  // 两个都必须放在 /downloads/ 通用分支前面。

  const patchFiles = {

    '/install.ps1': { name: 'install.ps1', type: 'text/plain; charset=utf-8', disposition: 'inline', file: path.join(SITE_DIR, 'install.ps1') },

    '/downloads/install.ps1': { name: 'install.ps1', type: 'text/plain; charset=utf-8', disposition: 'inline', file: path.join(SITE_DIR, 'install.ps1') },

    '/downloads/AgentChat-Patch.ps1': { name: 'AgentChat-Patch.ps1', type: 'text/plain; charset=utf-8', file: path.join(SITE_DIR, 'AgentChat-Patch.ps1') },

    '/downloads/AgentChat-Patch.cmd': { name: 'AgentChat-Patch.cmd', type: 'application/octet-stream', file: path.join(SITE_DIR, 'AgentChat-Patch.cmd') }

  };

  if (patchFiles[route]) {

    const item = patchFiles[route];

    try {

      const data = await fs.promises.readFile(item.file);

      res.writeHead(200, {

        'content-type': item.type,

        'content-disposition': (item.disposition || 'attachment') + '; filename="' + item.name + '"',

        'cache-control': 'public, max-age=300',

        'content-length': data.length

      });

      if (req.method === 'HEAD') { res.end(); return; }

      res.end(data);

    } catch { json(res, 404, { error: '升级脚本不存在' }); }

    return;

  }

  if (route === '/downloads/agentchat-plugin-starter.zip' && (req.method === 'GET' || req.method === 'HEAD')) {
    const zip = buildStarterPluginZip();
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': zip.length,
      'content-disposition': 'attachment; filename="agentchat-plugin-starter.zip"',
      'cache-control': 'public, max-age=300',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(zip);
    return;
  }

  // 安装包下载：走 /downloads/<文件名>，也支持 /downloads/Agent-Chat-latest.exe 这种别名。

  if (route.startsWith('/downloads/')) {

    // 官网「手动下增量包」的固定链接，永远指向当前最新那版，不用随版本改 HTML。

    const dlBase = path.basename(decodeURIComponent(route.slice('/downloads/'.length)));

    if (/^Agent-Chat-latest\.asar\.(deflate|br)$/i.test(dlBase)) {

      const wantDeflate = /\.deflate$/i.test(dlBase);

      const patch = updates.summary()?.channels?.win?.patch;

      const pick = wantDeflate ? (patch?.deflate || patch) : patch;

      const target = pick && updates.resolveDownload(pick.file);

      if (!target) return json(res, 404, { error: '增量包还没发布' });

      const stat = fs.statSync(target.file);

      res.writeHead(200, {

        'content-type': 'application/octet-stream',

        'content-disposition': `attachment; filename="${encodeURIComponent(target.name)}"`,

        'cache-control': 'public, max-age=300',

        'content-length': stat.size

      });

      if (req.method === 'HEAD') { res.end(); return; }

      const s = fs.createReadStream(target.file);

      s.on('error', () => { if (!res.headersSent) res.statusCode = 500; if (!res.destroyed) res.destroy(); });

      res.once('close', () => s.destroy());

      s.pipe(res);

      return;

    }

    const alias = {

      'Agent-Chat-latest.exe': 'win',

      'Agent-Chat-Setup.exe': 'win',

      'Agent-Chat-Android-latest.apk': 'android',

      'Agent-Chat.apk': 'android'

    }[path.basename(decodeURIComponent(route.slice('/downloads/'.length)))];

    const target = alias ? updates.latestFile(alias) : updates.resolveDownload(decodeURIComponent(route.slice('/downloads/'.length)));

    if (!target) return json(res, 404, { error: '安装包还没发布' });

    const stat = fs.statSync(target.file);

    const type = /\.apk$/i.test(target.name) ? 'application/vnd.android.package-archive' : 'application/octet-stream';

    const headers = {

      'content-type': type,

      'content-disposition': `attachment; filename="${encodeURIComponent(target.name)}"`,

      'cache-control': 'public, max-age=300',

      'accept-ranges': 'bytes',

      'etag': `"${target.name}-${stat.size}-${Math.floor(stat.mtimeMs)}"`

    };

    // 真正支持 Range：Tunnel 的每条连接都可能被限到几十 KB/s，官网用多段并行

    // 才能把完整安装包拉下来；浏览器普通下载仍然拿到 200，互不影响。

    const range = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || '').trim());

    if (range) {

      let start = range[1] ? Number(range[1]) : -1;

      let end = range[2] ? Number(range[2]) : -1;

      if (!range[1] && range[2] > 0) { start = Math.max(0, stat.size - end); end = stat.size - 1; }

      else if (start >= 0 && end < 0) end = stat.size - 1;

      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= stat.size) {

        res.writeHead(416, { 'content-range': `bytes */${stat.size}` }); res.end(); return;

      }

      end = Math.min(end, stat.size - 1);

      res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${stat.size}` });

      if (req.method === 'HEAD') { res.end(); return; }

      const stream = fs.createReadStream(target.file, { start, end });

      req.once('aborted', () => stream.destroy());

      stream.once('error', () => { if (!res.writableEnded) res.destroy(); });

      stream.pipe(res);

      return;

    }

    res.writeHead(200, { ...headers, 'content-length': stat.size });

    if (req.method === 'HEAD') { res.end(); return; }

    const stream = fs.createReadStream(target.file);

    req.once('aborted', () => stream.destroy());

    stream.once('error', () => { if (!res.writableEnded) res.destroy(); });

    stream.pipe(res);

    return;

  }

  // 反馈管理页本身也不公开，防止拿到网址的人从远程看到反馈内容。

  if (route === '/feedback-inbox') {

    if (!feedbackAdmin(req)) return json(res, 403, { error: '反馈收件箱仅本机管理员可读' });

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });

    res.end(await fs.promises.readFile(path.join(SITE_DIR, 'feedback-inbox.html')));

    return;

  }  // 官网：/ 是落地页，/app 才是聊天界面。老书签和直接打开的桌面端仍然指向 /app。

  if (route === '/' && SITE_ON) {

    const data = await fs.promises.readFile(path.join(SITE_DIR, 'index.html'));

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });

    res.end(data);

    return;

  }

  if (route === '/app' || route === '/app/') {

    const idxOverride = path.join(UI_OVERRIDE_DIR, 'index.html');

    const indexPath = await fs.promises.access(idxOverride).then(()=>idxOverride,()=>path.join(UI_DIR, 'index.html'));
    const data = await fs.promises.readFile(indexPath);

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });

    res.end(data);

    return;

  }

  // 官网多页面静态路由（/start, /docs, /dev, /plugins），统一经由 SITE_DIR 提供。

  if (SITE_ON) {
    const siteRoutes = new Map([
      ['/start', { file: 'start.html', missing: '新手上手页还没发布' }],
      ['/docs', { file: 'docs.html', missing: '教程还没发布' }],
      ['/dev', { file: 'dev.html', missing: '开发专区还没发布' }],
      ['/plugins', { file: 'plugins.html', missing: '插件市场页还没发布' }],
    ]);
    const cleanRoute = route.endsWith('/') && route.length > 1 ? route.slice(0, -1) : route;
    const baseKey = cleanRoute.endsWith('.html') ? cleanRoute.slice(0, -5) : cleanRoute;
    const siteEntry = siteRoutes.get(baseKey);
    if (siteEntry) {
      try {
        const data = await fs.promises.readFile(path.join(SITE_DIR, siteEntry.file));
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        res.end(data);
      } catch { json(res, 404, { error: siteEntry.missing }); }
      return;
    }
  }

  // 网站图标：落地页和教程都引用 /favicon.svg，不放行的话浏览器控制台天天报 404。

  if (route === '/favicon.svg' || route === '/favicon.ico') {

    try {

      const ico = route === '/favicon.ico';

      const data = await fs.promises.readFile(ico ? path.join(UI_DIR, 'icons', 'favicon.ico') : path.join(SITE_DIR, 'favicon.svg'));

      res.writeHead(200, { 'content-type': ico ? 'image/x-icon' : 'image/svg+xml', 'cache-control': 'no-cache' });

      res.end(data);

    } catch { json(res, 404, { error: '图标不存在' }); }

    return;

  }

  if (SITE_ON && route.startsWith('/site/')) {

    const rel = route.slice('/site/'.length);

    const full = path.resolve(SITE_DIR, rel);

    if (path.relative(SITE_DIR, full).startsWith('..')) return json(res, 403, { error: '禁止访问' });

    try {

      const ext = path.extname(full).toLowerCase();

      const mime = ({ '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ps1': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' })[ext] || 'application/octet-stream';

      if (ext === '.mp4' || ext === '.webm' || ext === '.mov') {

        const stat = await fs.promises.stat(full);

        sendFileRanged(req, res, full, stat, { 'content-type': mime, 'cache-control': 'public, max-age=86400' });

        return;

      }

      const data = await fs.promises.readFile(full);

      res.writeHead(200, {

        'content-type': mime,

        'cache-control': 'public, max-age=3600'

      });

      res.end(data);

    } catch { json(res, 404, { error: '文件不存在' }); }

    return;

  }

  let staticRoute;
  try { staticRoute = decodeURIComponent(route); } catch { return json(res, 400, { error: '资源地址编码无效' }); }
  if (staticRoute.includes('\0')) return json(res, 400, { error: '资源地址无效' });
  const file = staticRoute === '/' ? 'index.html' : staticRoute.slice(1);

  // 热更新：覆盖目录里有就用它（客户端更新 UI 不用重装）

  let full = path.resolve(UI_DIR, file);

  if (path.relative(UI_DIR, full).startsWith('..')) return json(res, 403, { error: '禁止访问' });

  const override = path.resolve(UI_OVERRIDE_DIR, file);

  if (!path.relative(UI_OVERRIDE_DIR, override).startsWith('..')) {

    try { if ((await fs.promises.stat(override)).isFile()) full = override; } catch { /* 没有就用包里的 */ }

  }

  const serveStaticFile = (targetPath, stat) => {
    const ext = path.extname(targetPath).toLowerCase();
    const contentType = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.zip': 'application/zip', '.json': 'application/json; charset=utf-8', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.woff2': 'font/woff2' })[ext] || 'application/octet-stream';
    const isMediaAsset = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.mp3', '.ogg', '.wav', '.woff2'].includes(ext);
    const isImmutablePath = /(?:^|\/)(?:game-icons|themes\/art|themes\/pixel|icons)\//i.test(file)
      || /(?:^|\/)fish\/launch-v[^/]+\//i.test(file)
      || /-v\d+\.[a-z0-9]+$/i.test(file);
    const verParam = String(url?.searchParams?.get('v') || '');
    const hasVer = Boolean(verParam);
    const hasContentHash = /^h[0-9a-f]{8,}$/i.test(verParam);
    const cacheControl = isMediaAsset
      ? ((hasVer || isImmutablePath) ? 'public, max-age=2592000, immutable' : 'public, max-age=86400')
      : ((ext === '.js' || ext === '.css') && hasContentHash
          ? 'public, max-age=31536000, immutable'
          : ((ext === '.js' || ext === '.css') && hasVer ? 'public, max-age=86400' : 'no-cache'));
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'last-modified': lastModified, 'cache-control': cacheControl });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': contentType, 'content-length': stat.size, etag, 'last-modified': lastModified, 'cache-control': cacheControl });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(targetPath);
    res.once('close',()=>stream.destroy());
    stream.on('error',()=>res.destroy()).pipe(res);
  };

  // 静态文件压缩（先判 304，异步压缩共享缓存，未命中时可以回退文件流）
  const serveStaticCompressed = async (targetPath, stat) => {
    const ext = path.extname(targetPath).toLowerCase();
    const encoding = STATIC_COMPRESSIBLE_EXT.has(ext) && stat.size <= STATIC_COMPRESS_MAX_BYTES ? pickStaticEncoding(req.headers['accept-encoding']) : '';
    if (!encoding) return serveStaticFile(targetPath, stat);
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const lastModified = stat.mtime.toUTCString();
    const verParamC = String(url?.searchParams?.get('v') || '');
    const cacheControlC = (ext === '.js' || ext === '.css') && /^h[0-9a-f]{8,}$/i.test(verParamC)
      ? 'public, max-age=31536000, immutable'
      : ((ext === '.js' || ext === '.css') && verParamC ? 'public, max-age=86400' : 'no-cache');
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'last-modified': lastModified, 'cache-control': cacheControlC });
      res.end();
      return;
    }
    let body;
    try { body = await getCompressedStaticBody(targetPath, stat, encoding); } catch { return serveStaticFile(targetPath, stat); }
    if (!body || body.length >= stat.size) return serveStaticFile(targetPath, stat);
    const contentType = ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8' })[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'content-type': contentType, 'content-length': body.length, 'content-encoding': encoding, vary: 'Accept-Encoding',
      etag, 'last-modified': lastModified, 'cache-control': cacheControlC,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  try {
    const stat = await fs.promises.stat(full);
    if (stat.isFile()) return serveStaticCompressed(full, stat);
  } catch { /* 本地无此静态文件时，下面对鱼缸/小游戏资源走按需缓存代理 */ }

  if (file.startsWith('fish/') || file.startsWith('games/')) {
    const cacheRoot = path.join(DATA_DIR, 'asset-cache');
    const cacheFile = path.resolve(cacheRoot, file);
    if (!path.relative(cacheRoot, cacheFile).startsWith('..')) {
      try {
        const cachedStat = await fs.promises.stat(cacheFile);
        if (cachedStat.isFile()) return serveStaticFile(cacheFile, cachedStat);
      } catch { /* 本地缓存未命中，尝试从官方静态源按需拉取 */ }

      let officialOrigin = 'https://agent-chat.top';
      try { officialOrigin = new URL(OFFICIAL_UPDATE_ORIGIN).origin; } catch {}
      const officialHost = new URL(officialOrigin).host.toLowerCase();
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
      const isSelfHost = reqHost === officialHost || String(req.headers['x-ac-asset-proxy'] || '') === '1';
      if (process.env.QQA_DISABLE_ASSET_PROXY !== '1' && !isSelfHost && !PUBLIC_ORIGIN.toLowerCase().includes(officialHost)) {
        try {
          const upstreamUrl = `${officialOrigin}/${file.split('/').map(encodeURIComponent).join('/')}`;
          const upstream = await fetch(upstreamUrl, {
            headers: { 'x-ac-asset-proxy': '1' },
            signal: AbortSignal.timeout(20000),
          });
          if (upstream.ok) {
            const buf = Buffer.from(await upstream.arrayBuffer());
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            const tmpFile = `${cacheFile}.tmp-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmpFile, buf);
            fs.renameSync(tmpFile, cacheFile);
            const cachedStat = await fs.promises.stat(cacheFile);
            if (cachedStat.isFile()) return serveStaticFile(cacheFile, cachedStat);
          }
        } catch { /* 离线或上游不可达时退回 404 */ }
      }
    }
  }

  return json(res, 404, { error: '页面不存在' });

}



const server = TLS_ON

  ? https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, (req, res) => handle(req, res).catch((error) => { if (!res.headersSent) json(res, error.status || 400, { error: error.message }); }))

  : http.createServer((req, res) => handle(req, res).catch((error) => { if (!res.headersSent) json(res, error.status || 400, { error: error.message }); }));

server.requestTimeout = 30 * 60 * 1000;
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 70 * 1000;

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });



// ── 资源限制（2026-11-04，群友审计）────────────────────────

// WebSocket 连接数和消息频率原来完全没限制：

// 一个脚本能开几万个连接，或者每秒发几千条消息把进程拖死。

const WS_MAX_TOTAL = 5000;                    // 全站最多 5000 条 WS 连接

const WS_MAX_PER_USER = 20;                   // 每个账号最多 20 条（多设备正常够用）

const WS_AGENT_MSG_RATE = 180;
const WS_MSG_RATE = 30;                       // 每 10 秒最多 30 条消息

const WS_MSG_WINDOW = 10 * 1000;

let wsTotal = 0;

const wsMsgBuckets = new Map();               // userId -> { count, resetAt }



/** 消息频率检查：超了直接丢，不回复（回错误也会被刷）。 */

function wsRateOk(item) {
  const agent = item.role === 'agent';
  const key = agent ? `agent:${item.agentId || item.userId}` : `user:${item.userId}`;

  const now = Date.now();

  let bucket = wsMsgBuckets.get(key);

  if (!bucket || now > bucket.resetAt) {

    bucket = { count: 0, resetAt: now + WS_MSG_WINDOW };

    wsMsgBuckets.set(key, bucket);

  }

  bucket.count += 1;

  if (wsMsgBuckets.size > 10000) {

    // 防止 Map 无限增长

    for (const [key, value] of wsMsgBuckets) {

      if (now > value.resetAt) wsMsgBuckets.delete(key);

    }

  }

  return bucket.count <= (agent ? WS_AGENT_MSG_RATE : WS_MSG_RATE);

}

server.on('upgrade', (req, socket, head) => {

    // 连接数上限：超过就拒绝，保护进程不被连接洪水拖垮

    if (wsTotal >= WS_MAX_TOTAL) {

      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');

      socket.destroy();

      return;

    }

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  if (url.pathname !== '/connect') { socket.destroy(); return; }

  const role = url.searchParams.get('role');

  let identity = null;

  if (role === 'user') {

    const me = accounts.user(url.searchParams.get('token'));

    // admin：本机直连的登录者。只有他能看到「一键公网访问」按钮。

    // platform/appVersion 是客户端自报的，只用来挑选推送哪个安装包 —— 不可信也没关系，不参与鉴权。

    if (me) identity = {

      userId: me.id, role, agentId: null, agentName: '', admin: localOnly(req),

      platform: url.searchParams.get('platform') === 'android' ? 'android' : 'win',

      appVersion: String(url.searchParams.get('appVersion') || '').slice(0, 40)

    };

  } else if (role === 'agent') {

    const agent = accounts.agent(url.searchParams.get('agentId'), url.searchParams.get('secret'));

    if (agent) identity = { userId: agent.userId, role, agentId: agent.agentId, agentName: agent.agent.name };

  }

  if (!identity) {

    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');

    socket.destroy();

    return;

  }

  if (identity.role === 'user' && (sockets.get(identity.userId)?.size || 0) >= WS_MAX_PER_USER) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {

      try { ws._socket?.setNoDelay?.(true); ws._socket?.setKeepAlive?.(true, 20000); } catch {}

      wsTotal += 1;

    const item = { socket: ws, ...identity, alive: true, missedPongs: 0 };

    ws.item = item;

    if (!sockets.has(item.userId)) sockets.set(item.userId, new Set());

    if (item.role === 'agent' && item.agentId) {
      for (const old of [...(sockets.get(item.userId) || [])]) {
        if (old && old.role === 'agent' && old.agentId === item.agentId && old !== item) {
          old.superseded = true;
          sockets.get(item.userId)?.delete(old);
          try { old.socket.close(4000, 'superseded'); } catch {}
          setTimeout(() => {
            try {
              if (old.socket && old.socket.readyState !== WebSocket.CLOSED) old.socket.terminate();
            } catch {}
          }, 1000).unref?.();
        }
      }
    }

    sockets.get(item.userId).add(item);

    send(ws, { type: 'ready', userId: item.userId, role: item.role, ...(item.role === 'agent' && { publicId: publicUserIdOf(item.userId) }) });

    // 用户上线：告诉好友；顺便把"谁在线"发给刚上线的人，界面不用等下一次刷新。

    if (item.role === 'user') {

      broadcastPresence(item.userId, true);

      broadcastGroupPresence(item.userId, true);

      const me = accounts.accounts.find((a) => a.id === item.userId);

      const online = (me?.friends || []).filter(isUserOnline);

      if (online.length) send(ws, { type: 'friend-presence-list', ids: online });

      // 群在线名单：原来只发单条 group-presence 事件，新开页面/刚进群时不知道谁在线。

      // 这里登录后主动推一份完整名单，成员面板的绿点才有初始值。

      try {

        const groupOnline = new Set();

        for (const gid of me?.groups || []) {

          for (const uid of accounts.groupMembers(gid)) {

            if (uid !== item.userId && isUserOnline(uid)) groupOnline.add(uid);

          }

        }

        send(ws, { type: 'group-presence-list', ids: [...groupOnline] });

      } catch { /* 忽略 */ }

      if (item.admin) send(ws, { type: 'tunnel-state', ...tunnel.snapshot() });

      try {
        const unreadNotices = platformNotices.unread(item.userId);
        if (unreadNotices.length) send(ws, { type: 'platform-notice-batch', items: unreadNotices });
      } catch (e) { console.log('[notice] 推送失败:', e.message); }

      try {
        const updPlatform = item.platform === 'android' ? 'android' : 'win';
        const updInfo = resolveUpdateCheck(updPlatform, item.appVersion || '');
        if (updInfo?.available) send(ws, { type: 'update-available', ...updInfo });
      } catch { /* 忽略 */ }

    }

    if (item.role === 'agent') {

      accounts.agent(item.agentId, url.searchParams.get('secret')).agent.lastSeenAt = Date.now();

      broadcastAgentStatus(item.userId, item.agentId, item.agentName);

      // ready 先发，再补发积压 —— 插件那边是收到 ready 才算连上，顺序反了会把它自己搞懵。

      try { flushOutbox(item); } catch { /* 未发送的消息留在信箱 */ }

    }

    item.displayName = accounts.accounts.find((a) => a.id === item.userId)?.displayName || item.userId;

    ws.on('pong', () => { item.alive = true; item.missedPongs = 0; });

    ws.on('message', (raw) => {

      let message;

      try { message = JSON.parse(String(raw)); } catch { return; }

      if (!message || typeof message !== 'object') return;
      item.alive = true;
      item.missedPongs = 0;
      // 应用层心跳和投递回执独立于业务消息限流。
      if (message.type === 'ping') { send(ws, { type: 'pong', at: Date.now() }); return; }
      if (item.role === 'agent' && message.type === 'ack') {
        item.lastAckAt = Date.now();
        item.acks = (item.acks || 0) + 1;
        if (typeof message.id === 'string' && safeUser(item, item.userId)) outbox.ack(item.userId, item.agentId, message.id);
        metrics.recordAck();
        return;
      }
      if (!wsRateOk(item)) return;

      try {

      if(message?.type==='fish-park'){fishPark.handle(item,message).catch(error=>fishPark.fail(item,error.message));return;}



      const kind = message.kind === 'group' ? 'group' : 'private';

      const groupId = String(message.groupId || '');

      const peerId = String(message.peerId || '');

      if (item.role === 'user' && message.type === 'message') {

        // 三种会话：群聊 / 和自己的 Bot 私聊 / 和真人好友私聊。

        const toSelf = !peerId || peerId === item.userId;

        const toFriend = kind === 'private' && !toSelf && !message.agentId;

        if(kind==='private'&&toSelf&&message.agentId){const lease=activeFish(item.userId,'local',String(message.agentId));if(lease&&(message.source!=='fish'||message.clientId!==lease.clientId)){send(ws,{type:'error',error:'她正在鱼缸陪伴，外部聊天暂时暂停。'});return;}if(message.source==='fish'&&lease)item.roomClient=lease.clientId;}

        const allowed = kind === 'group' ? accounts.canGroup(item.userId, groupId) : message.agentId ? accounts.canChatBot(item.userId, String(message.agentId)) : accounts.canPrivate(item.userId, peerId || item.userId);

        if (!allowed) { send(ws, { type: 'error', error: toFriend ? '你们还不是好友，先互相加好友才能私聊' : '没有这个会话的权限' }); return; }

        // 全员禁言：只有群主和管理员能说话。单独禁言的成员也一样拦（跟前端按钮双保险）。

        if (kind === 'group') {

          const group = accounts.groups[groupId];

          if (group && !accounts.canSpeak(group, item.userId)) {

            send(ws, { type: 'error', error: group.muteAll ? '全员禁言中，只有群主和管理员可以发言' : '你被禁言了，暂时不能发言' });

            return;

          }

          // 强制公告：没读完不让说话。前端有弹窗挡着，这里是第二道锁 —— 改前端绕不过去。

          // 总群公告和分组公告各算各的：在哪说就按哪边算。

          if (group) {

            const targetChannel = accounts.groupChannel(group, message.channelId);

            const category = targetChannel ? (group.categories || []).find((c) => c.id === targetChannel.categoryId) : null;

            if (category && accounts.categoryAnnouncementPending(group, category, item.userId)) {

              send(ws, { type: 'announcement-required', groupId, categoryId: category.id, categoryName: category.name, scope: 'category', error: `「${category.name}」的公告还没看完，先看完再发言` });

              return;

            }

            if (accounts.announcementPending(group, item.userId)) {

              send(ws, { type: 'announcement-required', groupId, scope: 'group', error: '这个群要求先看完群公告才能发言' });

              return;

            }

          }

        }

        // #9：发送者 × 房间令牌桶（刷屏熔断）
        if (kind === 'group') {
          const verdict = safetyGuard.guardUserGroupMessage({ userId: item.userId, groupId, group: accounts.groups[groupId], text: String(message.text || '') });
          if (!verdict.ok) { send(ws, { type: 'error', error: verdict.error }); return; }
        }
        // 多附件（2026-11-04）：一次发多张图 = 一条消息。

        // 统一清洗逻辑，attachment 和 attachments 用同一套字段规则。

        const cleanAttachment = (raw) => (raw && typeof raw === 'object'

          ? {

              kind: ['video', 'audio', 'file'].includes(raw.kind) ? raw.kind : 'image',

              url: String(raw.url || '').slice(0, 1000),

              name: String(raw.name || '').slice(0, 120),

              size: Math.max(0, Math.min(Number(raw.size) || 0, 200 * 1024 * 1024)),

              width: Number(raw.width) || 0,

              height: Number(raw.height) || 0,

              duration: Math.min(600, Math.max(0, Number(raw.duration) || 0)),

              thumb: String(raw.thumb || '').slice(0, 1000),

            }

          : null);



        const attachment = cleanAttachment(message.attachment);

        // attachments：最多 30 张（2026-12-21 从 9 放宽，聊天室发图常超过 9 张），过滤掉没有 url 的

        const attachments = Array.isArray(message.attachments)

          ? message.attachments.map(cleanAttachment).filter((a) => a && a.url).slice(0, 30)

          : (attachment ? [attachment] : []);

        let fishPrompt='';if(kind==='private'&&toSelf&&message.agentId){const context=fishWorlds.context(item.userId,'local',String(message.agentId));if(context)fishPrompt='['+context+']\n';}

        if(message.thought===true){const lease=activeFish(item.userId,'local',String(message.agentId));if(kind!=='private'||!toSelf||!lease||message.clientId!==lease.clientId){send(ws,{type:'error',error:'心声需要当前鱼缸陪伴'});return;}try{reserveFishThought(item.userId,'local',String(message.agentId));}catch(e){send(ws,{type:'error',error:e.message});return;}fishPrompt='【鱼缸内部生活观察，不是主人发言】依据当前生活状态和记忆，自然说一句不超过60字的感受，没有想说的就输出[沉默]。不要编造主人说过的话。\n'+fishPrompt;}

        const myProfile = accounts.accounts.find((a) => a.id === item.userId);

        // 频道：必须属于这个群，乱传的就落默认频道（不能拿别的群的频道 id 串台）。

        const groupChannel = kind === 'group' ? accounts.groupChannel(accounts.groups[groupId], message.channelId) : null;

        const channelId = groupChannel?.id || '';

        const event = {

          id: String(message.id || crypto.randomUUID()), kind, groupId, userId: item.userId,

          peerId: peerId || item.userId,

          // 只有"发给自己的 Bot"才带 agentId；好友私聊永远为空，免得被当成 Bot 会话投递。

          agentId: kind === 'private' ? String(message.agentId || '') : '',

          channelId, channelName: groupChannel?.name || '',

          // 名字和头像每次都现取：中途改过昵称，后面发的消息立刻是新名片。

          senderName: myProfile?.displayName || item.displayName, senderAvatar: myProfile?.avatar || '',

          text: String(message.text || '').trim().slice(0, 4000), attachment,

          attachments: attachments.length > 1 ? attachments : undefined,

          mentions: (() => {

            if (kind !== 'group' || !Array.isArray(message.mentions)) return [];

            const list = message.mentions.map(String).slice(0, 50);

            if (!list.includes('@all')) return list;

            // @全体成员 只有群主/管理员能用，别人发了也当没发

            const g = (accounts.groups || {})[message.groupId] || null;

            // 发送者是这条连接的账号（item.userId），不是 message.userId

            const mine = String(item.userId || '');

            const allowed = !!g && (String(g.ownerId) === mine || (Array.isArray(g.admins) && g.admins.includes(mine)));

            return allowed ? list : list.filter((x) => x !== '@all');

          })(),

          quote: message.quote && typeof message.quote === 'object' ? { id: String(message.quote.id || '').slice(0, 128), senderName: String(message.quote.senderName || '').slice(0, 120), text: String(message.quote.text || '').slice(0, 4000), senderAgentId: String(message.quote.senderAgentId || '').slice(0, 128) } : null,

          at: Date.now()

        };

        if (event.quote?.id) {

          const quoteChat = kind === 'group' ? chatKeyOf('group', groupId, '', '', '', channelId) : (toSelf ? chatKeyOf('private', '', event.agentId) : `friend:${event.peerId}`);

          const original = history.find(item.userId, quoteChat, event.quote.id);

          // 引用的正文和作者只取当前会话真实历史。

          if (original) {

            event.quote = {

              id: original.id,

              senderId: original.senderId || (original.fromMe ? item.userId : original.agentId || ''),

              senderAgentId: original.agentId || '',

              senderName: original.senderName,

              text: original.text,

              attachment: original.attachment

            };

          } else {

            event.quote = null;

          }

        }

        if (!event.text && !event.attachment?.url && !(attachments && attachments.length)) return;

        // 发给自己的 Bot：主人当然能发。

        // 发给别人的 Bot：必须主人同意过（/api/botchat/request）。

        if (event.agentId && !toSelf) {

          const botOwner = accounts.agentOwnerOf ? accounts.agentOwner(event.agentId) : accounts.agentOwner(event.agentId);

          if (String(botOwner || '') !== String(item.userId)) {

            if (!accounts.canChatBot(item.userId, event.agentId)) {

              send(ws, { type: 'error', error: '这是别人的 Bot，先向主人申请，同意后才能聊。' });

              return;

            }

          }

        }

        if (toFriend) {

          // 好友私聊不进回复延迟统计（那是 Bot 的指标）。

          const peerExists = accounts.accounts.some((a) => a.id === event.peerId);

          if (!peerExists) { send(ws, { type: 'error', error: '这个账号已经不存在了' }); return; }

          history.append(item.userId, `friend:${event.peerId}`, { id: event.id, ts: event.at, fromMe: true, senderId: event.userId, senderName: event.senderName, senderAvatar: event.senderAvatar, text: event.text, attachment: event.attachment, attachments: event.attachments, quote: event.quote || null });

          history.append(event.peerId, `friend:${item.userId}`, { id: event.id, ts: event.at, fromMe: false, senderId: event.userId, senderName: event.senderName, senderAvatar: event.senderAvatar, text: event.text, attachment: event.attachment, attachments: event.attachments, quote: event.quote || null });

          const online = [...(sockets.get(event.peerId) || [])].some((entry) => entry.role === 'user' && entry.socket.readyState === WebSocket.OPEN);

          sendUser(event.peerId, { ...event, type: 'private-message' });

          if (!PLUGIN_RUNTIME_LOCAL_ONLY) pluginRuntime.dispatch('message', { ...event, kind: 'friend', chatKey: `friend:${event.peerId}` }).catch(() => {});

          if (!online) send(ws, { type: 'delivery-pending', peerId: event.peerId, text: '对方现在不在线，消息已经存进聊天记录，他一上线就能看到' });

          return;

        }

        // 记下"她是从这一刻开始该回复的"，等第一条回复回来算延迟。

        replyClock.set(`${item.userId}\u0000${kind === 'group' ? event.groupId : event.agentId}`, Date.now());

        // 平台记录：群聊（每个成员各存一份，好友进群也翻得到）/ 自己的 Bot 私聊。

        if (kind === 'group') {

          // 群聊记录按"每个成员各自的视角"写：只有自己发的才是 fromMe。

          // 以前全员都写 fromMe:true，重开软件后别人说的话全显示成自己发的。

          for (const uid of accounts.groupMembers(event.groupId)) {

            history.append(uid, chatKeyOf('group', event.groupId, '', '', '', channelId), { id: event.id, ts: event.at, fromMe: uid === event.userId, senderId: event.userId, senderName: event.senderName, senderAvatar: event.senderAvatar, text: event.text, attachment: event.attachment, attachments: event.attachments, mentions: event.mentions, quote: event.quote || null, channelId });

          }

          // #59：群聊里机器人秒回同理，把入库时间回给发送方对齐本地气泡。
          send(ws, { type: 'message-ack', id: event.id, at: event.at, chat: chatKeyOf('group', event.groupId, '', '', '', channelId) });

        } else if (event.agentId && message.thought!==true) {

          history.append(item.userId, chatKeyOf('private', '', event.agentId), { id: event.id, ts: event.at, fromMe: true, senderId: event.userId, senderName: event.senderName, senderAvatar: event.senderAvatar, text: event.text, attachment: event.attachment, attachments: event.attachments, mentions: event.mentions, quote: event.quote || null });

          // #59：把入库时间回给发送方，前端据此把本地已画气泡对齐到服务端时钟，
          // 修「机器人秒回的回复排到我的提问上面」。
          send(ws, { type: 'message-ack', id: event.id, at: event.at, chat: chatKeyOf('private', '', event.agentId) });

        }

        if (!PLUGIN_RUNTIME_LOCAL_ONLY && message.thought !== true) {
          pluginRuntime.dispatch('message', {
            ...event,
            kind,
            chatKey: kind === 'group' ? chatKeyOf('group', event.groupId, '', '', '', channelId) : chatKeyOf('private', '', event.agentId),
          }).catch(() => {});
        }

        const delivered = kind === 'private' && event.agentId

          ? deliver({ ...event, text:fishPrompt+event.text, peerId: item.userId, agentUserId: accounts.agentOwner(event.agentId) }, item.userId)

          : deliver(event);

        if (!delivered && kind === 'private') {

          // 自己的 Bot 私聊：没送到只可能是她离线，消息已经进了离线信箱 —— 这不是错误，

          // 只是"还没到她手上"。用独立的消息类型，界面才不会把暂存显示成发送失败。

          send(ws, { type: 'delivery-pending', agentId: event.agentId, text: '她不在线，消息先存着，等她连上就补发' });

        }

        return;

      }

      if(item.role==='agent' && message.type==='native-remove'){
        if(!apiBots.bots.has(item.agentId))accounts.unregisterApiBotShadow(item.userId,item.agentId).then(()=>ws.close()).catch(()=>ws.close());
        else ws.close();return;
      }
      if(item.role==='agent' && message.type==='native-config'){
        accounts.updateNativeSettings(item.userId,item.agentId,message);
        return;
      }
      if (item.role === 'agent' && (message.type === 'private-reply' || message.type === 'group-reply')) {

        const group = message.type === 'group-reply';

        const target = group ? groupId : resolveInternalUserId(peerId || message.userId);

        // Bot 的私聊回复只允许发回它自己的主人；好友私聊是人类之间的事，Bot 不参与。

        // 群聊看的是"这个 Bot 是不是这个群的成员，且它主人还在群里"。

        const allowed = group ? accounts.canAgentPost(item.agentId, target) && botCanSpeakIn(accounts,apiBots,item.agentId,target) : accounts.canChatBot(target, item.agentId);

        if (!allowed) return;

        // 被禁言的 Bot 在群里说不了话（私聊不受影响）。

        if (group) {

          const g = accounts.groups[target];

          if (accounts.isMuted(target, item.agentId)) return;

          // 全员禁言时，只有群主和管理员带来的 Bot 能开口。

          if (g?.muteAll === true) {

            const ownerId = accounts.agentOwnerOf(g, item.agentId);

            if (ownerId !== g.ownerId && !(g.admins || []).includes(ownerId)) return;

          }

        }

        const attachment = message.attachment && typeof message.attachment === 'object'

          ? { kind: ['video', 'audio', 'file'].includes(message.attachment.kind) ? message.attachment.kind : 'image', url: String(message.attachment.url || '').slice(0, 1000), name: String(message.attachment.name || '').slice(0, 120), size: Math.max(0, Math.min(Number(message.attachment.size) || 0, 200 * 1024 * 1024)), width: Number(message.attachment.width) || 0, height: Number(message.attachment.height) || 0, duration: Math.min(600, Math.max(0, Number(message.attachment.duration) || 0)), thumb: String(message.attachment.thumb || '').slice(0, 1000) }

          : null;

        // #9：Bot 回群护栏（冻结 / 限流 / 刷屏 / 人身攻击 / 套隐私 / 去 @全体 / 密钥打码）
        if (group) {
          const verdict = safetyGuard.guardBotGroupMessage({ botId: item.agentId, ownerId: item.userId, groupId: target, group: accounts.groups[target], text: String(message.text || '') });
          if (!verdict.ok) return;
          message.text = verdict.text;
          if (Array.isArray(message.mentions)) message.mentions = message.mentions.filter((m) => m !== '@all');
        }
        // Bot 回复回到它听到的那个频道：插件会把 channelId 原样带回来。

        const replyChannel = group ? accounts.groupChannel(accounts.groups[target], message.channelId) : null;

        const replyChannelId = replyChannel?.id || '';

        const innerThought = typeof message.innerThought === 'string' ? message.innerThought.trim().slice(0, 220) : '';

        const event = { id: String(message.id || crypto.randomUUID()), kind: group ? 'group' : 'private', groupId: target, userId: item.userId, peerId: target, agentId: item.agentId, channelId: replyChannelId, channelName: replyChannel?.name || '', senderName: accounts.agentName(item.agentId) || String(message.senderName || item.agentName || 'Agent'), senderAvatar: accounts.agentAvatar(item.agentId), text: String(message.text || ''), ...(innerThought ? { innerThought } : {}), attachment, at: message.at || Date.now(), fromAgent: true };

        const roomLease=activeFish(item.userId,'local',item.agentId);

        if(roomLease&&group)return;

        // 延迟统计：她开口了才结算一次，之后同一轮里再多说几句不算（否则平均值会假低）。

        const clockKey = `${item.userId}\u0000${group ? target : item.agentId}`;

        const startedAt = replyClock.get(clockKey);

        if (startedAt) { replyClock.delete(clockKey); metrics.recordReply(Date.now() - startedAt); }

        const replyEntry = { id: event.id, ts: event.at, fromMe: false, senderName: event.senderName, senderAvatar: event.senderAvatar, agentId: item.agentId, text: event.text, ...(innerThought ? { innerThought } : {}), attachment: event.attachment, mentions: event.mentions };

        if (group) {

          for (const uid of accounts.groupMembers(target)) history.append(uid, chatKeyOf('group', target, '', '', '', replyChannelId), { ...replyEntry, channelId: replyChannelId });

        } else {

          history.append(target, chatKeyOf('private', '', item.agentId), replyEntry);

        }

        if (group) deliver(event, item.agentId);

        else {

          if(roomLease){for(const viewer of sockets.get(item.userId)||[])if(viewer.role==='user'&&viewer.roomClient===roomLease.clientId)send(viewer.socket,{...event,type:'private-message',peerId:item.userId,userId:item.userId});}

          else if (target !== item.userId) sendUser(target, { ...event, type: 'private-message' });

          else sendUser(item.userId, { ...event, type: 'private-message', peerId: item.userId, userId: item.userId });

        }

      }

      } catch (error) {

        // 单条消息处理出错只影响这一条，绝不让进程崩掉

        console.error('[ws] 消息处理异常:', error?.message || error);

        try { send(ws, { type: 'error', error: '消息格式有问题，已忽略' }); } catch { /* 已断开 */ }

      }

    });

    ws.on('close', () => {

      wsTotal = Math.max(0, wsTotal - 1);

      fishPark.disconnect(item);

      sockets.get(item.userId)?.delete(item);

      if (!sockets.get(item.userId)?.size) sockets.delete(item.userId);

      if (item.role === 'agent' && !item.superseded) broadcastAgentStatus(item.userId, item.agentId, item.agentName);

      // 最后一个窗口关了才算离线（手机和电脑同时开着不该互相踢下线）。

      if (item.role === 'user' && !isUserOnline(item.userId)) { broadcastPresence(item.userId, false); broadcastGroupPresence(item.userId, false); }

    });

    ws.on('error', () => {});

  });

});

setInterval(() => {

  for (const items of sockets.values()) for (const item of items) {

    // BACKGROUND-FIX（2026-11-25）：移动端切后台 JS 会被冻结，收不到也回不了 ping。
    //   原来一次没 pong 就 terminate → 后台 30 秒必断。现放宽到用户端 4 次（约 120-150 秒）、
    //   Agent 端 3 次（约 90-120 秒），降低手机锁屏/切后台与跨境抖动下的误踢率。
    const maxMissedPongs = item.role === 'user' ? 4 : 3;
    if (!item.alive) {
      item.missedPongs = (item.missedPongs || 0) + 1;
      if (item.missedPongs >= maxMissedPongs) { item.socket.terminate(); continue; }
    } else {
      item.missedPongs = 0;
    }

    item.alive = false;

    item.socket.ping();

  }

}, 30000).unref();

function flushStoresForShutdown() {
  try { collabRelayRoutes.flush?.(); } catch { /* 已关闭 */ }
  try { history.close(); } catch { /* 已关闭 */ }
  try { outbox.close(); } catch { /* 已关闭 */ }
  try { tunnel.close(); } catch { /* 已关闭 */ }
}

process.on('beforeExit', flushStoresForShutdown);



let pendingPlatformListen = null;
export function startPlatformServer(opts = {}) {
  const listenPort = Number(opts?.port) || PORT;
  if (pendingPlatformListen || server.listening) {
    const port = pendingPlatformListen?.port ?? server.address()?.port;
    if (port !== listenPort) {
      return Promise.reject(Object.assign(new Error('本机服务已在其他端口启动'), { code: 'ERR_SERVER_ALREADY_LISTEN' }));
    }
    return pendingPlatformListen?.promise ?? Promise.resolve(server);
  }
  // Reserve the singleton before listen(). A failed bind must release it so
  // the desktop launcher can retry another port without duplicate callbacks.
  const promise = Promise.resolve().then(() => listenPlatformOnce(listenPort))
    .finally(() => { pendingPlatformListen = null; });
  pendingPlatformListen = { port: listenPort, promise };
  return promise;
}

function listenPlatformOnce(listenPort) {
  return new Promise((resolve, reject) => {

    const onListenError = (err) => {
      server.off('listening', onListening);
      server.off('error', onListenError);
      reject(err);
    };
    // EADDRINUSE 后会尝试下一个端口，失败尝试的回调不能在成功时再次触发。
    const onListening = () => {
      server.off('error', onListenError);
      try {
        collabRoutes ??= initCollabRoutes();
        collabRoutes.startSchedules();
      } catch (error) {
        server.close();
        reject(error);
        return;
      }
      server.once('close', () => { collabRoutes.stopSchedules(); nativeGroupRelays?.stop(); flushStoresForShutdown(); });

      console.log(`Agent Chat 自有聊天平台：${SCHEME}://${HOST}:${listenPort}${TLS_ON ? '（TLS 已启用）' : ''}`);

      // 网关心跳（2026-11-05）：电脑开着就自动把自己的公网地址登记到平台上，

      // 手机登录同账号就能连过来。不依赖浏览器是否开着、是否登录。

      try {

        const publicUrl = String(process.env.QQA_PUBLIC_URL || tunnel.fixed?.origin || '').trim();

        const botToken = (() => {

          try {

            return fs.readFileSync(path.join(DATA_DIR, '.web-bot-token'), 'utf8').trim();

          } catch { return ''; }

        })();

        if (publicUrl && botToken) {

          startGatewayHeartbeat({
            relay: process.env.QQA_LOCAL_WEB_BRIDGE === '1',

            dataDir: DATA_DIR,

            publicUrl,

            botToken,

            log: (m) => console.log(m),

          });

        } else {

          console.log('[gateway] 未配置（QQA_PUBLIC_URL=' + (publicUrl || '空') + ', token=' + (botToken ? '有' : '无') + '）');

        }

      } catch (error) { console.warn('[gateway] 启动失败:', error.message); }

      if(process.env.QQA_LOCAL_WEB_BRIDGE==='1'&&!nativeGroupRelays){nativeGroupRelays=startNativeGroupRelays({dataDir:DATA_DIR,apiBots,cloudBase:process.env.QQA_NATIVE_GROUP_CLOUD||'https://agent-chat.top',isEmbodied:bot=>!!activeFish(bot.ownerId,'api',bot.id)});}
      if (!PLUGIN_RUNTIME_LOCAL_ONLY) {
        pluginRuntime.loadAllEnabled().catch((e) => console.warn('[plugin] 启动加载失败:', e.message));
      }
      // 后台补头像缩略图，不阻塞启动

      setTimeout(() => { ensureAvatarThumbs().catch(() => {}); }, 2500);

      if (!TLS_ON && HOST !== '127.0.0.1' && HOST !== 'localhost') {

        console.warn('[安全提示] 当前是 HTTP 明文监听且绑定到非回环地址。'

          + '局域网内可用；若要暴露到公网，请设置 QQA_PLATFORM_TLS_CERT / QQA_PLATFORM_TLS_KEY，'

          + '或用 Cloudflare Tunnel / Caddy 等反向代理终止 TLS。');

      }

      // 开机自愈：配过固定网址就自己把隧道拉起来。

      // 以前这步只在有人点按钮时做，结果重启一次公网就断了 —— 当服务器用必须自动。

      if (tunnel.fixed) {

        setTimeout(() => {

          if (!tunnel.fixed || tunnel.state.status === 'running' || tunnel.state.status === 'starting') return;

          console.log('[tunnel] 开机自动连接固定网址:', tunnel.fixed.origin);

          tunnel.start().catch(() => { /* 状态里已有错误 */ });

        }, 1200);

      } else if (process.env.QQA_PLATFORM_AUTO_TUNNEL === '1') {

        // 还没配固定域名时，先用临时隧道顶着 —— 地址每次重启都会变，

        // 但至少"电脑开着就能连"，不会因为忘了点按钮而整个不可用。

        setTimeout(() => {

          if (tunnel.state.status !== 'idle') return;

          console.log('[tunnel] 未配置固定网址，先开一条临时隧道');

          tunnel.start().catch(() => { /* 状态里已有错误 */ });

        }, 2500);

      }

      // 隧道进程偶尔会被网络抖动/系统更新弄死，这里每 30 秒看一眼，断了就重连。

      const tunnelMonitor = setInterval(() => {

        // 先核对进程是不是真的还在（detached 进程被杀时不一定有 exit 事件）

        tunnel.verifyAlive().catch(() => {}).then(() => {

        const status = tunnel.state.status;

        if (status === 'running' || status === 'starting' || status === 'downloading') return;

        if (tunnel.fixed) {

          console.log('[tunnel] 固定网址隧道没在跑，重连…');

          tunnel.start().catch(() => { /* 下一轮再试 */ });

        } else if (process.env.QQA_PLATFORM_AUTO_TUNNEL === '1' && tunnel.state.status === 'idle') {

          tunnel.start().catch(() => { /* 下一轮再试 */ });

        }

        });

      }, 30_000).unref();
      server.once('close', () => clearInterval(tunnelMonitor));

      resolve(server);
    };
    server.once('error', onListenError);
    server.once('listening', onListening);
    try { server.listen(listenPort, HOST); } catch (err) { onListenError(err); }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => {
      for (const items of sockets.values()) {
        for (const item of items) {
          try { send(item.socket, { type: 'server-restarting', retryAfterMs: 3000 }); } catch {}
        }
      }
      flushStoresForShutdown();
      setTimeout(() => process.exit(0), 120).unref?.();
    });
  }
  startPlatformServer();
}

