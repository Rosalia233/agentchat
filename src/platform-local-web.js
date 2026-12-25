import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ALLOWED_WEB_ORIGINS = new Set([
  'https://agent-chat.top',
  'https://www.agent-chat.top',
  'https://bot.agent-chat.top',
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_WEB_ORIGINS.has(origin)) return true;
  try {
    const u = new URL(origin);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function isSameOriginRequest(req, origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    const reqHost = String(req.headers.host || '').trim().toLowerCase();
    return Boolean(reqHost) && u.host.toLowerCase() === reqHost;
  } catch {
    return false;
  }
}

function readOrCreateHexToken(filePath) {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  }
  return fs.readFileSync(filePath, 'utf8').trim();
}

function tokenEquals(supplied, expected) {
  if (!expected || !/^[a-f0-9]{64}$/.test(supplied) || supplied.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

export function createLocalWebBridge(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const collabToken = readOrCreateHexToken(path.join(dataDir, '.collab-local-token'));
  const legacyEnabled = process.env.QQA_LOCAL_WEB_BRIDGE === '1';
  const ownerId = String(process.env.QQA_LOCAL_WEB_OWNER || '');
  if (legacyEnabled && !ownerId) throw Error('本机连接需要指定主人账号');
  const botToken = legacyEnabled ? readOrCreateHexToken(path.join(dataDir, '.web-bot-token')) : '';

  return (req, res, route) => {
    const origin = String(req.headers.origin || '');
    const collabRoute = /^\/api\/collab(?:-relay)?(?:\/|$)/.test(route);
    if (!legacyEnabled && !collabRoute) return {};
    if (!origin && collabRoute) {
      const peer = String(req.socket?.remoteAddress || '');
      const isLoopbackPeer = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
      const hasProxyHeaders = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'cf-ray']
        .some((name) => Boolean(req.headers?.[name]));
      if (isLoopbackPeer && !hasProxyHeaders) {
        const suppliedNoOrigin = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
        if (tokenEquals(suppliedNoOrigin, collabToken)) {
          return { ownerId: ownerId || 'local-desktop' };
        }
      }
      return {};
    }
    if (!isAllowedOrigin(origin)) return {};

    const reject = (status, error) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error }));
      return { handled: true };
    };

    const moodRoute = /^\/api\/local-mood(?:\/|$)/.test(route);
    const marketRoute = /^\/api\/market(?:\/|$)/.test(route);
    const apiRoute = route === '/api/local-bots/platform-session'
      || route === '/api/me'
      || /^\/api\/(?:apibots|external-memory|media|files|stickers)(?:\/|$)/.test(route)
      || moodRoute
      || marketRoute
      || collabRoute;
    const mediaRoute = /^\/(?:media|files|stickers)(?:\/|$)/.test(route) && ['GET', 'HEAD'].includes(req.method);

    if (!apiRoute && !mediaRoute) {
      if (!route.startsWith('/api/')) return {};
      return reject(403, '此本机连接仅开放 Bot 与媒体接口');
    }

    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('access-control-allow-headers', 'authorization, content-type, x-artifact-name, x-artifact-folder, x-artifact-kind, x-artifact-summary, x-artifact-room-id');
      res.setHeader('access-control-allow-private-network', 'true');
      res.writeHead(204);
      res.end();
      return { handled: true };
    }
    if (mediaRoute && legacyEnabled) return {};
    // MEDIA-AUTH-FIX（2026-11-26）：/api/media 上传带平台登录令牌，放行给服务端 user() 判断。
    if (/^\/api\/media(?:\/|$)/.test(route) && legacyEnabled) return {};

    const supplied = String(req.headers.authorization || '').replace(/^Bearer /, '').trim();
    if (legacyEnabled && tokenEquals(supplied, botToken)) {
      return { ownerId };
    }
    if (collabRoute && tokenEquals(supplied, collabToken)) {
      return { ownerId: ownerId || 'local-desktop' };
    }
    if (isSameOriginRequest(req, origin)) {
      return {};
    }
    return reject(401, collabRoute && !legacyEnabled ? '本机协作授权无效' : '本机 Bot 授权无效');
  };
}
