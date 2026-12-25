import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildSubscriptionUsage,
  computeDshTokenDelta,
  pushUsageCollectorDedup,
  readCliRealTokenDelta,
  readCliRealTokenDeltaWithRetry,
  readDshSessionCacheTotals,
} from '../platform-collab-usage.js';
import { priceFor } from '../../../bench-v8/lib/cost.mjs';

function makeDshSessionFile(homeDir, fileName, { cwd, createdAt, uncachedInputTokens, cacheReadTokens, outputTokens, cacheWriteTokens = 0 }) {
  const dir = path.join(homeDir, '.dsh', 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  const payload = {
    version: 1,
    record: {
      identity: { formatVersion: 4, createdAt, cwd },
      rows: {
        tokenUsage: {
          ver: 2,
          seq: 100,
          val: {
            totals: {
              uncachedInputTokens,
              cacheReadTokens,
              outputTokens,
              cacheWriteTokens,
            },
          },
        },
      },
    },
  };
  fs.writeFileSync(filePath, JSON.stringify(payload), 'utf8');
  return filePath;
}

test('readDshSessionCacheTotals validates sessionId, supports optional session- prefix, and blocks traversal', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-'));
  try {
    const sidBare = '8c08d42e-7cb6-48b1-b80b-a96df2f272e3';
    const sidPrefixed = `session-${sidBare}`;
    makeDshSessionFile(tmpHome, `${sidPrefixed}.json`, {
      cwd: 'C:\\repo\\sphinx',
      createdAt: 1797258200000,
      uncachedInputTokens: 985756,
      cacheReadTokens: 9278848,
      outputTokens: 104764,
      cacheWriteTokens: 0,
    });

    const a = readDshSessionCacheTotals({ sessionId: sidPrefixed, homeDir: tmpHome });
    assert.equal(a?.uncachedInputTokens, 985756);
    assert.equal(a?.cacheReadTokens, 9278848);
    assert.equal(a?.outputTokens, 104764);

    // Also resolves bare UUID against session-<uuid>.json
    const b = readDshSessionCacheTotals({ sessionId: sidBare, homeDir: tmpHome });
    assert.equal(b?.outputTokens, 104764);

    // Reject path traversal & invalid IDs
    assert.equal(readDshSessionCacheTotals({ sessionId: '../../etc/passwd', homeDir: tmpHome }), null);
    assert.equal(readDshSessionCacheTotals({ sessionId: 'session-a/../../b', homeDir: tmpHome }), null);
    assert.equal(readDshSessionCacheTotals({ sessionId: '', homeDir: tmpHome }), null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('computeDshTokenDelta handles fresh sessions, resumed multi-turn deltas, counter resets, and zero deltas', () => {
  const fresh = computeDshTokenDelta(null, {
    uncachedInputTokens: 1000,
    cacheReadTokens: 9000,
    outputTokens: 250,
    cacheWriteTokens: 50,
  });
  assert.equal(fresh?.promptTokens, 1050);
  assert.equal(fresh?.cacheReadTokens, 9000);
  assert.equal(fresh?.completionTokens, 250);
  assert.equal(fresh?.netTokens, 1300);
  assert.equal(fresh?.grossTokens, 10300);
  assert.equal(fresh?.incomplete, false);

  const before = { uncachedInputTokens: 1000, cacheReadTokens: 9000, outputTokens: 250, cacheWriteTokens: 50 };
  const after = { uncachedInputTokens: 1400, cacheReadTokens: 19000, outputTokens: 400, cacheWriteTokens: 50 };
  const resumed = computeDshTokenDelta(before, after, { incomplete: true });
  assert.equal(resumed?.promptTokens, 400);
  assert.equal(resumed?.cacheReadTokens, 10000);
  assert.equal(resumed?.completionTokens, 150);
  assert.equal(resumed?.netTokens, 550);
  assert.equal(resumed?.grossTokens, 10550);
  assert.equal(resumed?.incomplete, true);
  assert.equal(resumed?.source, 'dsh-session-cache-partial');

  // Counter reset fails closed to null (unknown, never negative or 0)
  const resetAfter = { uncachedInputTokens: 200, cacheReadTokens: 500, outputTokens: 100, cacheWriteTokens: 0 };
  assert.equal(computeDshTokenDelta(before, resetAfter), null);

  // Identical zero delta or all-zero totals return null
  assert.equal(computeDshTokenDelta(before, { ...before }), null);
  assert.equal(computeDshTokenDelta(null, { uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, cacheWriteTokens: 0 }), null);
});

test('readCliRealTokenDelta enforces concurrent same-cwd guard and readCliRealTokenDeltaWithRetry handles flush lag', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-conc-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cwd-'));
  try {
    const now = Date.now();
    // 1. Concurrent same-cwd ambiguity when sessionId is absent -> returns null (marked unknown/estimated, not cross-mixed)
    makeDshSessionFile(tmpHome, 'session-11111111-1111-4111-8111-111111111111.json', {
      cwd: workDir, createdAt: now, uncachedInputTokens: 100, cacheReadTokens: 0, outputTokens: 20,
    });
    makeDshSessionFile(tmpHome, 'session-22222222-2222-4222-8222-222222222222.json', {
      cwd: workDir, createdAt: now, uncachedInputTokens: 300, cacheReadTokens: 0, outputTokens: 40,
    });
    const ambiguous = readCliRealTokenDelta({
      kind: 'deepseek-cli',
      cwd: workDir,
      startedAt: now - 1000,
      finishedAt: now + 1000,
      homeDir: tmpHome,
      sessionId: '',
    });
    assert.equal(ambiguous, null);

    // Explicitly passing sessionId disambiguates concurrent sessions cleanly
    const exact = readCliRealTokenDelta({
      kind: 'deepseek-cli',
      cwd: workDir,
      startedAt: now - 1000,
      finishedAt: now + 1000,
      homeDir: tmpHome,
      sessionId: 'session-22222222-2222-4222-8222-222222222222',
    });
    assert.equal(exact?.promptTokens, 300);
    assert.equal(exact?.completionTokens, 40);

    // Missing real usage causes buildSubscriptionUsage to mark estimated=true rather than logging 0 real tokens
    const unknownUsage = buildSubscriptionUsage({
      kind: 'deepseek-cli',
      model: 'workbuddy/deepseek-v4.1-flash',
      realUsage: ambiguous,
      promptText: 'hello world',
      outputText: 'ok',
    });
    assert.equal(unknownUsage.estimated, true);

    // 2. Retry wrapper waits for delayed flush of sessionId cache file
    const delayedSid = 'session-33333333-3333-4333-8333-333333333333';
    setTimeout(() => {
      makeDshSessionFile(tmpHome, `${delayedSid}.json`, {
        cwd: workDir,
        createdAt: Date.now(),
        uncachedInputTokens: 5000,
        cacheReadTokens: 45000,
        outputTokens: 600,
      });
    }, 25);

    const retried = await readCliRealTokenDeltaWithRetry({
      kind: 'deepseek-cli',
      cwd: workDir,
      homeDir: tmpHome,
      sessionId: delayedSid,
      maxAttempts: 4,
      retryDelayMs: 20,
    });
    assert.equal(retried?.promptTokens, 5000);
    assert.equal(retried?.cacheReadTokens, 45000);
    assert.equal(retried?.completionTokens, 600);
    assert.equal(retried?.grossTokens, 50600);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('bench-v8 priceFor strips provider/ prefix for workbuddy/deepseek-v4.1-flash', () => {
  const prices = {
    default: { input: 1.0, output: 4.0 },
    models: {
      'deepseek-v4.1-flash': { input: 0.14, output: 0.28 },
    },
  };
  const p = priceFor(prices, 'workbuddy/deepseek-v4.1-flash');
  assert.equal(p.input, 0.14);
  assert.equal(p.output, 0.28);
  assert.ok(Math.abs(p.cacheRead - 0.014) < 1e-9);
});

test('Hardening 2: resumed sessions without beforeTotals fail closed to null and pushUsageCollectorDedup deduplicates cliCallId', () => {
  // 1. Resume without pre-turn baseline must return null so prior session totals are never double-counted
  const lifetime = { uncachedInputTokens: 50000, cacheReadTokens: 400000, outputTokens: 8000, cacheWriteTokens: 0 };
  assert.equal(computeDshTokenDelta(null, lifetime, { wasResume: true }), null);
  const deltaWithBefore = computeDshTokenDelta(
    { uncachedInputTokens: 49000, cacheReadTokens: 390000, outputTokens: 7800, cacheWriteTokens: 0 },
    lifetime,
    { wasResume: true },
  );
  assert.equal(deltaWithBefore?.promptTokens, 1000);
  assert.equal(deltaWithBefore?.cacheReadTokens, 10000);
  assert.equal(deltaWithBefore?.completionTokens, 200);

  // 2. readCliRealTokenDelta threads wasResume through to fail closed when beforeTotals is absent
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-resume-'));
  try {
    const sid = 'session-44444444-4444-4444-8444-444444444444';
    makeDshSessionFile(tmpHome, `${sid}.json`, {
      cwd: 'C:\\repo\\demo',
      createdAt: Date.now() - 60000,
      uncachedInputTokens: 2000,
      cacheReadTokens: 18000,
      outputTokens: 300,
    });
    assert.equal(readCliRealTokenDelta({
      kind: 'deepseek-cli',
      homeDir: tmpHome,
      sessionId: sid,
      beforeTotals: null,
      wasResume: true,
    }), null);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 3. pushUsageCollectorDedup deduplicates matching cliCallId while keeping unique / empty callIds
  const collector = [];
  assert.equal(pushUsageCollectorDedup(collector, { memberId: 'm1', usage: { cliCallId: 'call_1', netTokens: 100 } }), true);
  assert.equal(pushUsageCollectorDedup(collector, { memberId: 'm1', usage: { cliCallId: 'call_1', netTokens: 100 } }), false);
  assert.equal(pushUsageCollectorDedup(collector, { memberId: 'm1', usage: { cliCallId: 'call_2', netTokens: 50 } }), true);
  assert.equal(pushUsageCollectorDedup(collector, { memberId: 'm1', usage: { netTokens: 25 } }), true);
  assert.equal(pushUsageCollectorDedup(collector, { memberId: 'm1', usage: { netTokens: 30 } }), true);
  assert.equal(collector.length, 4);
});
