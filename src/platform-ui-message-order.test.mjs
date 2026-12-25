// #59 验收：机器人回复排在提问上方（消息倒序）修复的源码级回归测试。
//
// 根因：发送方本地先用本机 Date.now() 画气泡，机器人在 100ms 内回复、
// 服务端用自己的时钟写历史；两端时钟有偏差时，机器人回复的时间戳可能比
// 本地提问气泡更早，于是回复排到了提问上方。本测试锁定修复不变量：
//   1) 客户端发送时，发给服务端的 id 与本地气泡 id 必须是同一个（服务端据此回执对齐）；
//   2) 客户端能处理服务端回送的 message-ack，按同一消息 ID 把本地气泡时间对齐服务端时间；
//   3) 对齐后按 messageTime 重排并保持滚动位置重绘；
//   4) 服务端在历史入库成功后，向原发送连接回送 { type:'message-ack', id, at, chat }。
// 参照 src/platform-ui-timeout-compat.test.mjs 的源码级验收写法（不启动浏览器）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } }

const appSrc = read(path.join(root, 'platform-ui', 'app.js'));
const serverSrc = read(path.join(root, 'src', 'platform-server.js'));

test('#59 客户端：message-ack 处理器存在且按服务端时间对齐重排', () => {
  assert.ok(appSrc, 'platform-ui/app.js 应可读');
  // 处理函数存在
  assert.match(appSrc, /function mergeMessageAck\(ack\)/);
  // 用服务端 at 覆盖本地 at
  assert.match(appSrc, /found\.at = at;/);
  // 按 messageTime 稳定重排
  assert.match(appSrc, /sort\(\(a, b\) => messageTime\(a\) - messageTime\(b\)\)/);
  // 保持滚动位置重绘
  assert.match(appSrc, /drawConversation\(\{\s*keepScroll:\s*true\s*\}\)/);
  // onmessage 里分派 message-ack
  assert.match(appSrc, /message\.type === 'message-ack'\)\s*\{\s*mergeMessageAck\(message\)/);
});

test('#59 客户端：发送时服务端 id 与本地气泡 id 为同一个（供回执对齐）', () => {
  assert.ok(appSrc, 'platform-ui/app.js 应可读');
  // 发送帧里 id: messageId
  assert.match(appSrc, /state\.ws\.send\(JSON\.stringify\(\{[^\n]*id:\s*messageId/);
  // 本地气泡也用同一个 messageId
  assert.match(appSrc, /const message = \{\s*id:\s*messageId/);
});

test('#59 服务端：历史入库成功处回送 message-ack 且带 id 与 at', () => {
  assert.ok(serverSrc, 'src/platform-server.js 应可读');
  // 回执类型与关键字段
  assert.match(serverSrc, /type:\s*'message-ack'/);
  assert.match(serverSrc, /id:\s*event\.id/);
  assert.match(serverSrc, /at:\s*event\.at/);
  // 回执发给原发送用户（sendUser）
  const idx = serverSrc.indexOf("type: 'message-ack'");
  assert.ok(idx > 0, '应存在 message-ack 回送');
  const window = serverSrc.slice(idx - 200, idx + 200);
  assert.match(window, /send\(\s*ws\s*,/, '回执应通过 send(ws,...) 送回原发送连接');
});

test('#59 排序不变量：本地快 2 秒 + 机器人 100ms 内回复，按服务端时间后提问应在回复之前', () => {
  // 复刻 messageTime + sortMessages 的时间排序语义，验证对齐后顺序正确。
  const messageTime = (m) => Number(m.ts || m.at || 0);
  const sortMessages = (list) => list.slice().sort((a, b) => messageTime(a) - messageTime(b));

  const serverNow = 1_000_000; // 服务端时钟基准
  // 提问：本地时钟快 2 秒，本地气泡 at = serverNow + 2000
  const question = { id: 'q1', at: serverNow + 2000, fromMe: true };
  // 机器人 100ms 内回复，服务端写 at = serverNow + 100（比本地提问气泡早）
  const reply = { id: 'r1', at: serverNow + 100, fromMe: false };

  // 对齐前：本地提问时间偏大，回复排到了提问上方（倒序 bug）
  const before = sortMessages([reply, question]).map((m) => m.id);
  assert.deepEqual(before, ['r1', 'q1'], '对齐前应复现倒序（回复在上）');

  // 应用 message-ack：把提问 at 对齐到服务端入库时间 serverNow
  question.at = serverNow;

  // 对齐后：提问在回复之前（正常顺序）
  const after = sortMessages([reply, question]).map((m) => m.id);
  assert.deepEqual(after, ['q1', 'r1'], '对齐后提问应在回复之前');
});
