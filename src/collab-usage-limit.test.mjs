import test from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableCollabError, isUsageLimitError } from './platform-collab.js';

const quotaErr = () => {
  const e = new Error("You’ve hit your usage limit. Upgrade to Pro, or try again at Dec 5th, 2026 1:59 AM.");
  e.code = '';
  return e;
};

test('usage limit 被识别为硬失败', () => {
  assert.equal(isUsageLimitError(quotaErr()), true);
  assert.equal(isUsageLimitError(new Error('额度不足，请充值')), true);
  assert.equal(isUsageLimitError(Object.assign(new Error('x'), { code: 'insufficient_quota' })), true);
  assert.equal(isUsageLimitError(new Error('fetch failed')), false);
});

test('usage limit 不再触发自动重试', () => {
  assert.equal(isRetryableCollabError(quotaErr()), false);
});

test('普通瞬时错误仍可重试', () => {
  const e = new Error('API 返回 502');
  e.providerStatus = 502;
  assert.equal(isRetryableCollabError(e), true);
});
