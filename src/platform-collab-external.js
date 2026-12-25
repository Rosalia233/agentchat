// #82 外部 Codex 房间级授权查询与定向派工（独立模块）
// 最小权限：默认只读；派工必须另行授权；凭据只存 sha256 摘要；按用户+房间绑定；过期/撤销/审计/限流/幂等。
import crypto from 'node:crypto';

export const EXTERNAL_SCOPE_READ = 'external:room:read';
export const EXTERNAL_SCOPE_DISPATCH = 'external:task:dispatch';
export const EXTERNAL_SCOPES = Object.freeze([EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH]);

const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60 * 1000;

// 对外可见字段白名单：只放任务摘要，不返回内部字段。
const TASK_SUMMARY_FIELDS = ['id', 'title', 'status', 'priority', 'progress', 'createdAt', 'updatedAt', 'assignee'];
// 派工可写字段白名单：其余一律拒绝（含 scopes / permissions / role / approval / bypass）。
const DISPATCH_WRITE_FIELDS = ['title', 'instruction', 'priority', 'targetAgentId'];
const FORBIDDEN_KEYS = ['scopes', 'scope', 'permissions', 'role', 'approval', 'approved', 'bypass', 'ownerId', 'roomId', 'grantId', 'isAdmin', 'admin'];

export function hashExternalCredential(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function createExternalGrantStore(options = {}) {
  return {
    grants: new Map(),
    dispatches: new Map(),
    audits: [],
    rate: new Map(),
    idempotency: new Map(),
    roomTasks: options.roomTasks || (() => []),
    dispatchSink: options.dispatchSink || null,
    rateLimit: options.rateLimit || DEFAULT_RATE_LIMIT,
  };
}

function nowOf(input) {
  return typeof input?.now === 'number' ? input.now : Date.now();
}

function audit(store, entry) {
  store.audits.push({ at: Date.now(), ...entry });
  if (store.audits.length > 5000) store.audits.splice(0, store.audits.length - 5000);
}

function fail(status, error, message) {
  return { ok: false, status, error, message: message || error };
}

function normalizedScopes(scopes) {
  if (scopes == null) return [EXTERNAL_SCOPE_READ];
  const list = Array.isArray(scopes) ? scopes : [scopes];
  const out = [];
  for (const s of list) {
    if (s === EXTERNAL_SCOPE_READ || s === EXTERNAL_SCOPE_DISPATCH) out.push(s);
  }
  if (!out.includes(EXTERNAL_SCOPE_READ)) out.unshift(EXTERNAL_SCOPE_READ);
  return [...new Set(out)];
}

function publicGrant(grant) {
  return {
    id: grant.id,
    ownerId: grant.ownerId,
    roomId: grant.roomId,
    scopes: [...grant.scopes],
    label: grant.label,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
  };
}

// 所有者签发：返回明文 token 仅此一次，存储只留摘要。
export function createExternalGrant(store, input = {}) {
  const ownerId = String(input.ownerId || '').trim();
  const roomId = String(input.roomId || '').trim();
  if (!ownerId || !roomId) return fail(400, 'invalid_request', 'ownerId/roomId required');
  const ttlMs = Math.max(1000, Math.min(Number(input.ttlMs) || DEFAULT_TTL_MS, MAX_TTL_MS));
  const token = 'cxg_' + crypto.randomBytes(24).toString('base64url');
  const now = nowOf(input);
  const grant = {
    id: 'eg_' + crypto.randomBytes(8).toString('hex'),
    ownerId,
    roomId,
    scopes: normalizedScopes(input.scopes),
    label: String(input.label || '').slice(0, 80),
    tokenHash: hashExternalCredential(token),
    createdAt: now,
    expiresAt: now + ttlMs,
    revokedAt: null,
  };
  store.grants.set(grant.id, grant);
  audit(store, { grantId: grant.id, actor: ownerId, action: 'grant.created', roomId, detail: grant.scopes.join(',') });
  return { ok: true, token, grant: publicGrant(grant) };
}

export function revokeExternalGrant(store, input = {}) {
  const grant = store.grants.get(String(input.grantId || ''));
  if (!grant) return fail(404, 'not_found');
  if (input.ownerId && String(input.ownerId) !== grant.ownerId) return fail(403, 'owner_forbidden');
  grant.revokedAt = nowOf(input) || Date.now();
  audit(store, { grantId: grant.id, actor: String(input.ownerId || grant.ownerId), action: 'grant.revoked', roomId: grant.roomId });
  return { ok: true, grant: publicGrant(grant) };
}

function consumeRate(store, grantId, now) {
  const bucket = store.rate.get(grantId) || { start: now, count: 0 };
  if (now - bucket.start >= RATE_WINDOW_MS) { bucket.start = now; bucket.count = 0; }
  bucket.count += 1;
  store.rate.set(grantId, bucket);
  return bucket.count <= store.rateLimit;
}

// 统一鉴权：凭据 -> 摘要匹配 -> 撤销 -> 过期 -> 房间绑定 -> 范围 -> 限流。
export function authorizeExternalRequest(store, input = {}) {
  const token = input.token;
  if (typeof token !== 'string' || !token.startsWith('cxg_')) return fail(401, 'unauthorized');
  const hash = hashExternalCredential(token);
  let grant = null;
  for (const g of store.grants.values()) if (g.tokenHash === hash) { grant = g; break; }
  if (!grant) return fail(401, 'unauthorized');
  const now = nowOf(input);
  if (grant.revokedAt) return fail(401, 'grant_revoked');
  if (now >= grant.expiresAt) return fail(401, 'grant_expired');
  if (input.roomId && String(input.roomId) !== grant.roomId) return fail(403, 'room_forbidden');
  if (input.scope && !grant.scopes.includes(input.scope)) return fail(403, 'scope_forbidden');
  if (!consumeRate(store, grant.id, now)) return fail(429, 'rate_limited');
  audit(store, { grantId: grant.id, actor: 'external', action: 'request.allowed', roomId: grant.roomId, detail: input.scope || '' });
  return { ok: true, grant };
}

function pickTaskSummary(task = {}) {
  const out = {};
  for (const k of TASK_SUMMARY_FIELDS) if (task[k] !== undefined) out[k] = task[k];
  return out;
}

export function queryRoomTaskStatus(store, input = {}) {
  const auth = authorizeExternalRequest(store, { ...input, scope: EXTERNAL_SCOPE_READ });
  if (!auth.ok) return auth;
  const roomId = auth.grant.roomId;
  const tasks = (store.roomTasks(roomId) || []).map(pickTaskSummary);
  return { ok: true, roomId, tasks, count: tasks.length };
}

export function dispatchTask(store, input = {}) {
  const auth = authorizeExternalRequest(store, { ...input, scope: EXTERNAL_SCOPE_DISPATCH });
  if (!auth.ok) return auth;
  const payload = input.task && typeof input.task === 'object' ? input.task : {};
  for (const k of Object.keys(payload)) {
    if (FORBIDDEN_KEYS.includes(k)) return fail(400, 'config_mutation_forbidden', `key ${k} is not allowed`);
    if (!DISPATCH_WRITE_FIELDS.includes(k)) return fail(400, 'field_not_allowed', `unknown field ${k}`);
  }
  if (!payload.title && !payload.instruction) return fail(400, 'invalid_request', 'title or instruction required');
  const key = input.idempotencyKey ? `${auth.grant.id}:${String(input.idempotencyKey)}` : '';
  if (key && store.idempotency.has(key)) {
    const prev = store.dispatches.get(store.idempotency.get(key));
    return { ok: true, duplicate: true, dispatch: publicDispatch(prev) };
  }
  const now = nowOf(input);
  const dispatch = {
    id: 'ed_' + crypto.randomBytes(8).toString('hex'),
    grantId: auth.grant.id,
    roomId: auth.grant.roomId,
    ownerId: auth.grant.ownerId,
    task: { title: String(payload.title || '').slice(0, 200), instruction: String(payload.instruction || '').slice(0, 4000), priority: ['low', 'normal', 'high'].includes(payload.priority) ? payload.priority : 'normal', targetAgentId: payload.targetAgentId ? String(payload.targetAgentId).slice(0, 120) : '' },
    status: 'queued',
    result: null,
    createdAt: now,
    updatedAt: now,
  };
  store.dispatches.set(dispatch.id, dispatch);
  if (key) store.idempotency.set(key, dispatch.id);
  if (typeof store.dispatchSink === 'function') store.dispatchSink(dispatch);
  audit(store, { grantId: auth.grant.id, actor: 'external', action: 'dispatch.created', roomId: dispatch.roomId, detail: dispatch.id });
  return { ok: true, duplicate: false, dispatch: publicDispatch(dispatch) };
}

function publicDispatch(d) {
  if (!d) return null;
  return { id: d.id, roomId: d.roomId, status: d.status, task: d.task, result: d.result, createdAt: d.createdAt, updatedAt: d.updatedAt };
}

export function getDispatchResult(store, input = {}) {
  const auth = authorizeExternalRequest(store, { ...input, scope: EXTERNAL_SCOPE_READ });
  if (!auth.ok) return auth;
  const d = store.dispatches.get(String(input.dispatchId || ''));
  if (!d) return fail(404, 'not_found');
  if (d.roomId !== auth.grant.roomId) return fail(403, 'room_forbidden');
  return { ok: true, dispatch: publicDispatch(d) };
}

export function completeDispatch(store, dispatchId, result) {
  const d = store.dispatches.get(String(dispatchId || ''));
  if (!d) return fail(404, 'not_found');
  d.status = 'done';
  d.result = { summary: String(result?.summary || '').slice(0, 2000), ok: result?.ok !== false };
  d.updatedAt = Date.now();
  return { ok: true, dispatch: publicDispatch(d) };
}

// HTTP 风格入口（供服务端挂路由）：不信任请求体里的授权字段，一切由 token 决定。
export function handleExternalRequest(store, req = {}) {
  const method = String(req.method || 'GET').toUpperCase();
  const path = String(req.path || '').split('?')[0];
  const m = path.match(/^\/api\/external\/rooms\/([^/]+)\/tasks$/);
  if (m && method === 'GET') return queryRoomTaskStatus(store, { token: req.token, roomId: decodeURIComponent(m[1]), now: req.now });
  const d = path.match(/^\/api\/external\/rooms\/([^/]+)\/dispatch$/);
  if (d && method === 'POST') return dispatchTask(store, { token: req.token, roomId: decodeURIComponent(d[1]), task: req.body, idempotencyKey: req.idempotencyKey || req.headers?.['idempotency-key'], now: req.now });
  const r = path.match(/^\/api\/external\/dispatch\/([^/]+)$/);
  if (r && method === 'GET') return getDispatchResult(store, { token: req.token, dispatchId: decodeURIComponent(r[1]), now: req.now });
  return fail(404, 'not_found');
}
