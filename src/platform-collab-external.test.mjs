import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createExternalGrantStore, createExternalGrant, revokeExternalGrant, queryRoomTaskStatus,
  dispatchTask, getDispatchResult, completeDispatch, handleExternalRequest,
  EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH,
} from './platform-collab-external.js';

function makeStore() {
  const store = createExternalGrantStore({
    roomTasks: (roomId) => roomId === 'room-a'
      ? [{ id: 't1', title: '整理会议纪要', status: 'running', priority: 'normal', secretToken: 'leak-me' }]
      : [{ id: 't2', title: '其他房间任务', status: 'queued' }],
  });
  return store;
}

test('#82 授权查询指定房间任务状态，敏感字段被过滤', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ] });
  assert.equal(g.ok, true);
  assert.ok(g.token.startsWith('cxg_'));
  assert.equal(g.grant.tokenHash, undefined);
  const res = queryRoomTaskStatus(store, { token: g.token, roomId: 'room-a' });
  assert.equal(res.ok, true);
  assert.equal(res.tasks.length, 1);
  assert.equal(res.tasks[0].secretToken, undefined);
});

test('#82 只读授权拒绝派工', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ] });
  const res = dispatchTask(store, { token: g.token, roomId: 'room-a', task: { title: 'x', instruction: 'y' } });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'scope_forbidden');
});

test('#82 跨房间拒绝', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH] });
  const q = queryRoomTaskStatus(store, { token: g.token, roomId: 'room-b' });
  assert.equal(q.ok, false);
  assert.equal(q.error, 'room_forbidden');
  const d = dispatchTask(store, { token: g.token, roomId: 'room-b', task: { title: 'x' } });
  assert.equal(d.error, 'room_forbidden');
});

test('#82 过期与撤销生效', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ], ttlMs: 1000, now: 1000 });
  const expired = queryRoomTaskStatus(store, { token: g.token, roomId: 'room-a', now: 5000 });
  assert.equal(expired.error, 'grant_expired');
  const g2 = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ] });
  revokeExternalGrant(store, { grantId: g2.grant.id, ownerId: 'u1' });
  const revoked = queryRoomTaskStatus(store, { token: g2.token, roomId: 'room-a' });
  assert.equal(revoked.error, 'grant_revoked');
});

test('#82 禁止改配置/提权字段', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH] });
  const r = dispatchTask(store, { token: g.token, roomId: 'room-a', task: { title: 'x', scopes: ['admin'] } });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'config_mutation_forbidden');
  const r2 = dispatchTask(store, { token: g.token, roomId: 'room-a', task: { title: 'x', permissionMode: 'admin' } });
  assert.equal(r2.ok, false);
});

test('#82 派工-结果闭环 + 幂等重复保护', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH] });
  const d1 = dispatchTask(store, { token: g.token, roomId: 'room-a', task: { title: '整理', instruction: 'do it' }, idempotencyKey: 'k1' });
  assert.equal(d1.ok, true);
  const d2 = dispatchTask(store, { token: g.token, roomId: 'room-a', task: { title: '整理', instruction: 'do it' }, idempotencyKey: 'k1' });
  assert.equal(d2.duplicate, true);
  assert.equal(d2.dispatch.id, d1.dispatch.id);
  completeDispatch(store, d1.dispatch.id, { ok: true, summary: 'done' });
  const res = getDispatchResult(store, { token: g.token, dispatchId: d1.dispatch.id });
  assert.equal(res.ok, true);
  assert.equal(res.dispatch.status, 'done');
  revokeExternalGrant(store, {grantId:g.grant.id, ownerId:'u1'});
  const actions = store.audits.map(a => a.action);
  for (const action of ['grant.created','request.allowed','dispatch.created','grant.revoked']) {
    assert.ok(actions.includes(action));
  }
  const audit = JSON.stringify(store.audits);
  assert.ok(!audit.includes(g.token) && !audit.includes('tokenHash') && !audit.includes('do it'));
});

test('#82 敏感字段（token）不出现在任何返回里', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH] });
  const payload = JSON.stringify([g.grant, queryRoomTaskStatus(store, { token: g.token, roomId: 'room-a' })]);
  assert.ok(!payload.includes(g.token));
  const wrong = queryRoomTaskStatus(store, { token: 'cxg_fake' });
  assert.equal(wrong.error, 'unauthorized');
});

test('#82 HTTP 风格路由入口', () => {
  const store = makeStore();
  const g = createExternalGrant(store, { ownerId: 'u1', roomId: 'room-a', scopes: [EXTERNAL_SCOPE_READ, EXTERNAL_SCOPE_DISPATCH] });
  const q = handleExternalRequest(store, { method: 'GET', path: '/api/external/rooms/room-a/tasks', token: g.token });
  assert.equal(q.ok, true);
  const d = handleExternalRequest(store, { method: 'POST', path: '/api/external/rooms/room-a/dispatch', token: g.token, body: { title: 't' } });
  assert.equal(d.ok, true);
  const r = handleExternalRequest(store, { method: 'GET', path: `/api/external/dispatch/${d.dispatch.id}`, token: g.token });
  assert.equal(r.ok, true);
});
