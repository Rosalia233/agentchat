/**
 * AgentChat 私有协作 Git Smart-HTTP 网关（platform-git-http.js）
 *
 * 设计红线：
 *   1. 只开放 Smart-HTTP 的必要端点（info/refs、git-upload-pack、git-receive-pack、HEAD），屏蔽哑 HTTP 与目录遍历；
 *   2. 强校验 HTTP Basic Auth，支持 AgentChat 账号密码（只读验密，不挤掉登录态）、有效会话令牌、或个人可撤销 Git 令牌；
 *   3. 按 git-repos.json 中的 ownerId 与 collabRelay 协作组成员身份授权，非成员一律 403；
 *   4. 透传 AGENTCHAT_GIT_ROLE（owner / member）与 REMOTE_USER 给 git-http-backend 及服务端 pre-receive 钩子。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GIT_SLUG_RE = /^\/git\/([a-z0-9][a-z0-9._-]{0,47})\.git(\/.*)?$/;
const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const SAFE_HOST_RE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?$/;
const MAX_TOKENS_PER_USER = 10;
const MAX_REPOS_PER_OWNER = 20;
const MAX_CGI_HEADER_BYTES = 64 * 1024;
const TOKEN_LAST_USED_FLUSH_MS = 60 * 1000;

function resolveGitOrigin(req) {
  const envOrigin = String(process.env.QQA_PLATFORM_ORIGIN || '').trim().replace(/\/+$/, '');
  if (envOrigin) return envOrigin;
  const protoRaw = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = (protoRaw === 'http' || protoRaw === 'https')
    ? protoRaw
    : (req?.socket?.encrypted ? 'https' : 'http');
  const hostRaw = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  const host = SAFE_HOST_RE.test(hostRaw) ? hostRaw : '127.0.0.1:3322';
  return `${proto}://${host}`;
}

function sha256Buf(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest();
}

async function resolveGitHttpBackend(explicitPath = '') {
  const candidates = [];
  const custom = String(explicitPath || process.env.AGENTCHAT_GIT_HTTP_BACKEND || '').trim();
  if (custom) candidates.push(custom);
  try {
    const execPath = (await execFileAsync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })).stdout.trim();
    if (execPath) {
      candidates.push(path.join(execPath, process.platform === 'win32' ? 'git-http-backend.exe' : 'git-http-backend'));
    }
  } catch { /* git 未安装或不在 PATH 中，走下方兜底路径 */ }
  candidates.push(
    '/usr/lib/git-core/git-http-backend',
    '/usr/libexec/git-core/git-http-backend',
    '/usr/local/libexec/git-core/git-http-backend',
  );
  for (const p of candidates) {
    try {
      if (p && (await fs.promises.stat(p)).isFile()) return p;
    } catch { /* ignore */ }
  }
  return '';
}

function sendBasicChallenge(res, msg = 'Authentication required') {
  res.writeHead(401, {
    'www-authenticate': 'Basic realm="AgentChat Git"',
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(msg);
}

function isSmartHttpEndpointAllowed(method, subPath, url) {
  if (method === 'GET' && subPath === '/info/refs') {
    const svc = url.searchParams.get('service') || '';
    return svc === 'git-upload-pack' || svc === 'git-receive-pack';
  }
  if (method === 'POST' && (subPath === '/git-upload-pack' || subPath === '/git-receive-pack')) {
    return true;
  }
  if ((method === 'GET' || method === 'HEAD') && subPath === '/HEAD') {
    return true;
  }
  return false;
}

function buildBackendEnv({ req, url, rootReposDir, slug, subPath, authUserId, role, clientIp }) {
  const env = {};
  for (const k of ['PATH', 'SYSTEMROOT', 'ComSpec', 'TMP', 'TEMP', 'TMPDIR', 'HOME']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  env.GIT_PROJECT_ROOT = rootReposDir;
  env.GIT_HTTP_EXPORT_ALL = '1';
  env.PATH_INFO = `/${slug}.git${subPath}`;
  env.REQUEST_METHOD = req.method;
  env.QUERY_STRING = url.search.replace(/^\?/, '');
  env.CONTENT_TYPE = String(req.headers['content-type'] || '');
  env.REMOTE_USER = String(authUserId);
  env.REMOTE_ADDR = String(clientIp || '127.0.0.1');
  env.AGENTCHAT_GIT_ROLE = role;
  env.AGENTCHAT_REPO_SLUG = slug;
  if (req.headers['git-protocol']) {
    env.HTTP_GIT_PROTOCOL = String(req.headers['git-protocol']);
  }
  if (String(req.headers['content-encoding'] || '').toLowerCase() !== 'gzip' && req.headers['content-length']) {
    env.CONTENT_LENGTH = String(req.headers['content-length']);
  }
  return env;
}

function findHeaderTerminator(buf) {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { idx: crlf, sepLen: 4 };
  if (lf !== -1) return { idx: lf, sepLen: 2 };
  return null;
}

function parseCgiHeaders(rawText) {
  let status = 200;
  const headers = {};
  for (const line of rawText.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'status') {
      const code = Number.parseInt(val, 10);
      if (Number.isInteger(code) && code >= 100 && code <= 599) status = code;
      continue;
    }
    headers[key] = val;
  }
  return { status, headers };
}

export function createGitHttpRoutes({
  dataDir,
  accounts,
  collabRelay = null,
  json,
  body,
  gitHttpBackendPath = '',
  reposDir = '',
} = {}) {
  const metaFile = path.join(dataDir, 'git-repos.json');
  const rootReposDir = path.resolve(reposDir || path.join(dataDir, 'git-repos'));
  let store = { version: 1, repos: {}, tokens: {} };
  let lastMtimeMs = -1;
  let lastTokenFlushAt = 0;
  let cachedBackend = '';
  let backendPending;
  let creationQueue = Promise.resolve();

  function syncStoreFromDisk() {
    try {
      const st = fs.statSync(metaFile);
      if (st.mtimeMs === lastMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        store = {
          version: Number(parsed.version) || 1,
          repos: parsed.repos && typeof parsed.repos === 'object' ? parsed.repos : {},
          tokens: parsed.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : {},
        };
        lastMtimeMs = st.mtimeMs;
      }
    } catch { /* git-repos.json 尚未创建时保持内存默认空表 */ }
  }

  function saveStore() {
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    const tmp = `${metaFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, metaFile);
    try {
      lastMtimeMs = fs.statSync(metaFile).mtimeMs;
    } catch { /* ignore */ }
  }

  syncStoreFromDisk();

  function verifyGitToken(userInput, secret) {
    if (!secret) return null;
    const candidateDigest = sha256Buf(secret);
    for (const rec of Object.values(store.tokens || {})) {
      if (!rec || typeof rec.hash !== 'string' || !/^[a-f0-9]{64}$/i.test(rec.hash)) continue;
      const storedDigest = Buffer.from(rec.hash, 'hex');
      if (storedDigest.length !== candidateDigest.length) continue;
      if (!crypto.timingSafeEqual(candidateDigest, storedDigest)) continue;
      const prof = accounts?.userById?.(rec.userId) || null;
      const userOk = !userInput
        || userInput === 'git'
        || userInput === 'token'
        || userInput === 'x-token'
        || userInput === String(rec.userId)
        || (prof?.publicId && userInput === String(prof.publicId));
      if (!userOk) return null;
      const now = Date.now();
      rec.lastUsedAt = now;
      if (now - lastTokenFlushAt >= TOKEN_LAST_USED_FLUSH_MS) {
        lastTokenFlushAt = now;
        try { saveStore(); } catch { /* ignore */ }
      }
      return { id: String(rec.userId), publicId: prof?.publicId || '', displayName: prof?.displayName || '' };
    }
    return null;
  }

  function authenticateBasic(req, clientIp) {
    const auth = String(req.headers.authorization || '');
    const m = /^Basic\s+(.+)$/i.exec(auth);
    if (!m) return { ok: false, status: 401, error: '需要登录 AgentChat 账号密码或 Git 访问令牌' };
    let decoded = '';
    try {
      decoded = Buffer.from(m[1].trim(), 'base64').toString('utf8');
    } catch {
      return { ok: false, status: 401, error: '无效的 Basic 认证格式' };
    }
    const colon = decoded.indexOf(':');
    if (colon < 0) return { ok: false, status: 401, error: '无效的 Basic 凭据' };
    const userInput = decoded.slice(0, colon).trim();
    const secret = decoded.slice(colon + 1);
    if (!secret) return { ok: false, status: 401, error: '缺少密码或 Git 令牌' };

    syncStoreFromDisk();

    // 1. 优先校验个人可撤销 Git 令牌（不触发账号登录限流）
    const tokUser = verifyGitToken(userInput, secret);
    if (tokUser) return { ok: true, user: tokUser };

    // 2. 兼容现有 AgentChat 会话令牌
    const sessUser = accounts?.user?.(secret);
    if (sessUser && (!userInput || userInput === 'git' || userInput === String(sessUser.id) || (sessUser.publicId && userInput === String(sessUser.publicId)))) {
      return { ok: true, user: sessUser };
    }

    // 3. 只读校验 AgentChat 账号密码（不新增或顶掉在线会话）
    if (!userInput) return { ok: false, status: 401, error: '缺少 AgentChat 账号名' };
    try {
      const verified = accounts.verifyCredentials({ id: userInput, password: secret, ip: clientIp });
      return { ok: true, user: verified };
    } catch (err) {
      if (err?.code === 'LOGIN_THROTTLED') return { ok: false, status: 429, error: err.message };
      return { ok: false, status: 401, error: '账号或密码无效' };
    }
  }

  async function createBareRepoAt(bareDir) {
    try {
      await execFileAsync('git', ['init', '--bare', '--initial-branch=main', bareDir], { windowsHide: true, timeout: 10000 });
    } catch {
      if (fs.existsSync(bareDir)) fs.rmSync(bareDir, { recursive: true, force: true });
      await execFileAsync('git', ['init', '--bare', bareDir], { windowsHide: true, timeout: 10000 });
      await execFileAsync('git', ['--git-dir', bareDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { windowsHide: true, timeout: 8000 });
    }
    await execFileAsync('git', ['--git-dir', bareDir, 'config', 'http.receivepack', 'true'], { windowsHide: true, timeout: 8000 });
    if (process.platform !== 'win32') {
      const hookDir = path.join(bareDir, 'hooks');
      fs.mkdirSync(hookDir, { recursive: true });
      const hookFile = path.join(hookDir, 'pre-receive');
      const hookScript = [
        '#!/bin/sh',
        'ZERO="0000000000000000000000000000000000000000"',
        'ROLE="${AGENTCHAT_GIT_ROLE:-member}"',
        'while read -r oldrev newrev refname; do',
        '  if [ "$refname" = "refs/heads/main" ]; then',
        '    if [ "$newrev" = "$ZERO" ]; then',
        '      echo "ERROR: 禁止删除受保护分支 main" >&2',
        '      exit 1',
        '    fi',
        '    if [ "$ROLE" != "owner" ]; then',
        '      echo "ERROR: 请推送到 collab/<分支名> 分支，禁止直接推送 main" >&2',
        '      exit 1',
        '    fi',
        '    if [ "$oldrev" != "$ZERO" ]; then',
        '      if ! git merge-base --is-ancestor "$oldrev" "$newrev" 2>/dev/null; then',
        '        echo "ERROR: 禁止向受保护分支 main 强推" >&2',
        '        exit 1',
        '      fi',
        '    fi',
        '  fi',
        'done',
        '',
      ].join('\n');
      fs.writeFileSync(hookFile, hookScript, { encoding: 'utf8', mode: 0o755 });
      try { fs.chmodSync(hookFile, 0o755); } catch { /* ignore */ }
    }
  }

  async function handleTokenApi(req, res, route, me) {
    if (!me?.id) {
      json(res, 401, { ok: false, error: '请先登录 AgentChat 账号' });
      return true;
    }
    const uidStr = String(me.id);
    syncStoreFromDisk();

    if (route === '/api/git/repos' && req.method === 'POST') {
      let input = {};
      try {
        input = await body(req, 16 * 1024);
      } catch (err) {
        json(res, err?.status || 400, { ok: false, error: err?.message || '请求体格式错误' });
        return true;
      }
      // Serialize allocation through metadata commit. Read bodies before queuing.
      const creation = creationQueue.then(async () => {
        syncStoreFromDisk();
        const groupId = String(input?.groupId || '').trim();
        const rawName = String(input?.name || '').trim();
        if (groupId && collabRelay) {
          const isGroupOwner = typeof collabRelay.isUserGroupOwner === 'function'
            ? collabRelay.isUserGroupOwner(groupId, uidStr)
            : Boolean(collabRelay.isUserInGroup?.(groupId, uidStr));
          if (!isGroupOwner) {
            json(res, 403, { ok: false, error: '只有协作组创建人可以一键创建云端共享仓库' });
            return true;
          }
        }
        if (groupId) {
          for (const existing of Object.values(store.repos || {})) {
            if (!existing || String(existing.groupId || '') !== groupId) continue;
            const existingBare = path.resolve(rootReposDir, `${existing.slug}.git`);
            if (existingBare.startsWith(rootReposDir + path.sep) && fs.existsSync(path.join(existingBare, 'HEAD'))) {
              json(res, 200, {
                ok: true,
                existed: true,
                slug: existing.slug,
                remoteUrl: `${resolveGitOrigin(req)}/git/${existing.slug}.git`,
                remoteName: 'origin',
                baseBranch: existing.defaultBranch || 'main',
                branchPrefix: 'collab/',
                repo: existing,
              });
              return true;
            }
          }
        }
        const ownedCount = Object.values(store.repos || {}).filter((r) => r && String(r.ownerId || '') === uidStr).length;
        if (ownedCount >= MAX_REPOS_PER_OWNER) {
          json(res, 400, { ok: false, error: `每个账号最多保留 ${MAX_REPOS_PER_OWNER} 个云端私有仓库` });
          return true;
        }
        const cleanSeed = (groupId || rawName || '').toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^[^a-z0-9]+|[-_.]+$/g, '');
        let baseSlug = cleanSeed
          ? (cleanSeed.startsWith('grp-') ? cleanSeed : `repo-${cleanSeed}`)
          : `repo-${crypto.randomBytes(4).toString('hex')}`;
        baseSlug = baseSlug.slice(0, 42).replace(/[-_.]+$/g, '') || `repo-${crypto.randomBytes(4).toString('hex')}`;
        let slug = baseSlug;
        let tries = 0;
        while (store.repos?.[slug] || fs.existsSync(path.resolve(rootReposDir, `${slug}.git`))) {
          const suffix = crypto.randomBytes(2).toString('hex');
          slug = `${baseSlug.slice(0, 42).replace(/[-_.]+$/g, '') || 'repo'}-${suffix}`;
          tries += 1;
          if (tries > 12) {
            json(res, 500, { ok: false, error: '无法分配唯一仓库标识' });
            return true;
          }
        }
        if (!VALID_SLUG_RE.test(slug)) {
          slug = `repo-${crypto.randomBytes(5).toString('hex')}`;
        }
        fs.mkdirSync(rootReposDir, { recursive: true });
        const bareDir = path.resolve(rootReposDir, `${slug}.git`);
        if (!bareDir.startsWith(rootReposDir + path.sep)) {
          json(res, 400, { ok: false, error: '仓库路径不合法' });
          return true;
        }
        try {
          await createBareRepoAt(bareDir);
        } catch (err) {
          try { await fs.promises.rm(bareDir, { recursive: true, force: true }); } catch { /* ignore */ }
          json(res, 500, { ok: false, error: `初始化云端仓库失败：${err?.message || '未知错误'}` });
          return true;
        }
        const now = Date.now();
        const repoRec = {
          slug,
          groupId: groupId || '',
          ownerId: uidStr,
          defaultBranch: 'main',
          protectedBranches: ['main'],
          createdAt: now,
          updatedAt: now,
        };
        store.repos[slug] = repoRec;
        saveStore();
        json(res, 201, {
          ok: true,
          existed: false,
          slug,
          remoteUrl: `${resolveGitOrigin(req)}/git/${slug}.git`,
          remoteName: 'origin',
          baseBranch: 'main',
          branchPrefix: 'collab/',
          repo: repoRec,
        });
        return true;
      });
      creationQueue = creation.catch(() => {});
      return creation;
    }

    if (route === '/api/git/tokens' && req.method === 'GET') {
      const tokens = Object.values(store.tokens || {})
        .filter((t) => t && String(t.userId) === uidStr)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map((t) => ({
          id: t.id,
          label: t.label || 'git-token',
          prefix: t.prefix || 'acgit_...',
          createdAt: t.createdAt || 0,
          lastUsedAt: t.lastUsedAt || 0,
        }));
      json(res, 200, { ok: true, tokens });
      return true;
    }

    if (route === '/api/git/tokens' && req.method === 'POST') {
      const input = await body(req, 16 * 1024);
      const existingCount = Object.values(store.tokens || {}).filter((t) => t && String(t.userId) === uidStr).length;
      if (existingCount >= MAX_TOKENS_PER_USER) {
        json(res, 400, { ok: false, error: `最多同时保留 ${MAX_TOKENS_PER_USER} 个 Git 令牌，请先撤销旧令牌` });
        return true;
      }
      const label = String(input?.label || 'git-token').trim().slice(0, 60) || 'git-token';
      const id = `gittok_${crypto.randomBytes(8).toString('hex')}`;
      const rawToken = `acgit_${crypto.randomBytes(24).toString('hex')}`;
      const createdAt = Date.now();
      store.tokens[id] = {
        id,
        userId: uidStr,
        label,
        prefix: `${rawToken.slice(0, 12)}...`,
        hash: sha256Buf(rawToken).toString('hex'),
        createdAt,
        lastUsedAt: 0,
      };
      saveStore();
      json(res, 201, { ok: true, id, label, token: rawToken, createdAt });
      return true;
    }

    const delMatch = route.match(/^\/api\/git\/tokens\/([^/]+)$/);
    if (delMatch && req.method === 'DELETE') {
      const tokenId = decodeURIComponent(delMatch[1]);
      const rec = store.tokens?.[tokenId];
      if (!rec || String(rec.userId) !== uidStr) {
        json(res, 404, { ok: false, error: 'Git 令牌不存在' });
        return true;
      }
      delete store.tokens[tokenId];
      saveStore();
      json(res, 200, { ok: true });
      return true;
    }

    return false;
  }

  async function runCgiBackend({ req, res, url, slug, subPath, authUserId, role, clientIp }) {
    if (!cachedBackend || !fs.existsSync(cachedBackend)) {
      backendPending ??= resolveGitHttpBackend(gitHttpBackendPath)
        .finally(() => { backendPending = null; });
      cachedBackend = await backendPending;
      if (res.destroyed || req.aborted) return true;
    }
    if (!cachedBackend) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('git-http-backend 未就绪');
      return true;
    }

    const child = spawn(cachedBackend, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildBackendEnv({ req, url, rootReposDir, slug, subPath, authUserId, role, clientIp }),
    });

    let headerBuf = Buffer.alloc(0);
    let headersSent = false;
    let stderrText = '';
    let finished = false;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (!child.killed) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    };
    req.on('aborted', cleanup);
    res.on('close', () => {
      if (!res.writableEnded) cleanup();
    });

    child.stdin.on('error', () => { /* 客户端断开或子进程提前退出时忽略 EPIPE */ });
    const isGzip = String(req.headers['content-encoding'] || '').toLowerCase() === 'gzip';
    if (isGzip) {
      const gunzip = zlib.createGunzip();
      gunzip.on('error', () => {
        if (!headersSent && !res.headersSent) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('无效的 gzip 请求体');
        }
        cleanup();
      });
      req.pipe(gunzip).pipe(child.stdin);
    } else {
      req.pipe(child.stdin);
    }

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 4096) stderrText += chunk.toString('utf8');
    });

    child.stdout.on('data', (chunk) => {
      if (finished) return;
      if (headersSent) {
        if (!res.write(chunk)) {
          child.stdout.pause();
          res.once('drain', () => {
            if (!finished) child.stdout.resume();
          });
        }
        return;
      }

      headerBuf = Buffer.concat([headerBuf, chunk]);
      const term = findHeaderTerminator(headerBuf);
      if (!term) {
        if (headerBuf.length > MAX_CGI_HEADER_BYTES) {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Git CGI 响应头过大');
          }
          cleanup();
        }
        return;
      }

      const rawHeader = headerBuf.slice(0, term.idx).toString('latin1');
      const bodyTail = headerBuf.slice(term.idx + term.sepLen);
      headerBuf = Buffer.alloc(0);
      const { status, headers } = parseCgiHeaders(rawHeader);
      headersSent = true;
      res.writeHead(status, headers);
      if (bodyTail.length && !res.write(bodyTail)) {
        child.stdout.pause();
        res.once('drain', () => {
          if (!finished) child.stdout.resume();
        });
      }
    });

    child.on('error', (err) => {
      finished = true;
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`Git 网关执行失败: ${err.message}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    child.on('close', (code) => {
      finished = true;
      if (!headersSent && !res.headersSent) {
        if (headerBuf.length) {
          const { status, headers } = parseCgiHeaders(headerBuf.toString('latin1'));
          res.writeHead(status, headers);
          res.end();
          return;
        }
        res.writeHead(code === 0 ? 200 : 500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(stderrText.trim() || '');
        return;
      }
      if (!res.writableEnded) res.end();
    });

    return true;
  }

  return async function handleGitHttpRoute(req, res, url, me = null, clientIp = '') {
    const route = url.pathname;
    if (route.startsWith('/api/git/')) {
      return handleTokenApi(req, res, route, me);
    }
    if (!route.startsWith('/git/')) return false;

    const rawReqPath = String(req.url || '').split('?')[0];
    if (/(\.\.|\\|%2e|%5c|\0)/i.test(rawReqPath) || /(\.\.|\\|\0)/i.test(route)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('非法路径');
      return true;
    }

    const m = GIT_SLUG_RE.exec(route);
    if (!m) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('仓库路径无效');
      return true;
    }
    const slug = m[1];
    const subPath = m[2] || '';

    if (!isSmartHttpEndpointAllowed(req.method, subPath, url)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('不支持的 Git HTTP 端点');
      return true;
    }

    const authResult = authenticateBasic(req, clientIp);
    if (!authResult.ok) {
      if (authResult.status === 429) {
        res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(authResult.error || '尝试次数过多');
        return true;
      }
      sendBasicChallenge(res, authResult.error || 'Authentication required');
      return true;
    }

    syncStoreFromDisk();
    const repo = store.repos?.[slug];
    const bareDir = path.resolve(rootReposDir, `${slug}.git`);
    if (!repo || !bareDir.startsWith(rootReposDir + path.sep) || !fs.existsSync(path.join(bareDir, 'HEAD'))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('仓库不存在或未初始化');
      return true;
    }

    const authUid = String(authResult.user.id);
    const isOwner = String(repo.ownerId || '') === authUid;
    const isMember = !isOwner && Boolean(repo.groupId && collabRelay?.isUserInGroup?.(repo.groupId, authUid));
    if (!isOwner && !isMember) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('无权访问此私有协作仓库');
      return true;
    }

    return runCgiBackend({
      req,
      res,
      url,
      slug,
      subPath,
      authUserId: authUid,
      role: isOwner ? 'owner' : 'member',
      clientIp,
    });
  };
}
