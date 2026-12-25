import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCliStreamParser, mergeCliStreamUsages } from './cli-stream.js';
import { aggregateRunUsage, buildSubscriptionUsage, readCliRealTokenDelta } from '../platform-collab-usage.js';
import { summarizeRunCostBreakdown } from '../platform-collab.js';
import { costOfUsage } from '../../../bench-v8/lib/cost.mjs';
import { aggregate } from '../../../bench-v8/lib/stats.mjs';

function feedLines(parser, events) {
  parser.feed(events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  parser.flush();
}

test('agy stream-json multi-turn sample extracts exact net 12278 and gross 19332 without double-counting thinking', () => {
  const parser = createCliStreamParser({ protocol: 'agy-stream', cliKind: 'agy-cli' });
  feedLines(parser, [
    { event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-neon-low' } },
    { event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 9280, output_tokens: 84, thinking_tokens: 50, cache_read_tokens: 0, total_tokens: 9364 } } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } },
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', delta: '1.0', usage: { input_tokens: 2875, output_tokens: 39, thinking_tokens: 35, cache_read_tokens: 7054, total_tokens: 2914 } } },
    { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '1.0\n', usage: { input_tokens: 12155, output_tokens: 123, thinking_tokens: 85, cache_read_tokens: 7054, total_tokens: 12278 } } },
  ]);

  const state = parser.getState();
  assert.ok(state.streamUsage);
  assert.equal(state.streamUsage.promptTokens, 12155);
  assert.equal(state.streamUsage.cacheReadTokens, 7054);
  assert.equal(state.streamUsage.completionTokens, 123);
  assert.equal(state.streamUsage.thinkingTokens, 85);
  assert.equal(state.streamUsage.netTokens, 12278);
  assert.equal(state.streamUsage.grossTokens, 19332);
  assert.equal(state.streamUsage.totalTokens, 12278);
  assert.equal(state.streamUsage.incomplete, false);

  const sub = buildSubscriptionUsage({ kind: 'agy-cli', model: 'gemini-4-neon-high', realUsage: state.streamUsage, promptText: 'x', outputText: 'y' });
  assert.equal(sub.estimated, false);
  assert.equal(sub.incomplete, false);
  assert.equal(sub.promptTokens, 12155);
  assert.equal(sub.cacheReadTokens, 7054);
  assert.equal(sub.completionTokens, 123);
  assert.equal(sub.netTokens, 12278);
  assert.equal(sub.grossTokens, 19332);
  assert.equal(sub.cacheHitRate, 0.367);
  assert.ok(sub.rawUsage);

  const runAgg = aggregateRunUsage([{ memberId: 'lead', memberName: '主控', memberRole: 'lead', kind: 'agy-cli', model: 'gemini-4-neon-high', usage: sub }]);
  assert.equal(runAgg.byMember[0].grossTokens, 19332);
  assert.equal(runAgg.byMember[0].netTokens, 12278);
  assert.equal(runAgg.byMember[0].cacheHitRate, 0.367);
});

test('agy stream-json deduplicates duplicate step_update DONE events and flags interrupted runs as incomplete', () => {
  const parser = createCliStreamParser({ protocol: 'agy-stream', cliKind: 'agy-cli' });
  feedLines(parser, [
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 9280, output_tokens: 84, thinking_tokens: 50, cache_read_tokens: 0, total_tokens: 9364 } } },
    // Duplicate step_index=1 DONE replay must be idempotent
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 9280, output_tokens: 84, thinking_tokens: 50, cache_read_tokens: 0, total_tokens: 9364 } } },
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 2875, output_tokens: 39, thinking_tokens: 35, cache_read_tokens: 7054, total_tokens: 2914 } } },
  ]);

  const su = parser.getState().streamUsage;
  assert.equal(su.incomplete, true);
  assert.equal(su.source, 'agy-stream-steps-partial');
  assert.equal(su.promptTokens, 12155);
  assert.equal(su.cacheReadTokens, 7054);
  assert.equal(su.completionTokens, 123);
  assert.equal(su.netTokens, 12278);
  assert.equal(su.grossTokens, 19332);
  assert.equal(su.rawUsage.steps, 2);
});

test('mergeCliStreamUsages accumulates across retries cleanly', () => {
  const p1 = { promptTokens: 5000, cacheReadTokens: 1000, completionTokens: 200, thinkingTokens: 50, netTokens: 5200, grossTokens: 6200, incomplete: true, source: 'agy-stream-steps-partial', rawUsage: { steps: 1 } };
  const p2 = { promptTokens: 4000, cacheReadTokens: 6000, completionTokens: 300, thinkingTokens: 80, netTokens: 4300, grossTokens: 10300, incomplete: false, source: 'agy-stream-result', rawUsage: { input_tokens: 4000 } };

  const okAfterRetry = mergeCliStreamUsages(p1, p2);
  assert.equal(okAfterRetry.promptTokens, 9000);
  assert.equal(okAfterRetry.cacheReadTokens, 7000);
  assert.equal(okAfterRetry.completionTokens, 500);
  assert.equal(okAfterRetry.thinkingTokens, 130);
  assert.equal(okAfterRetry.netTokens, 9500);
  assert.equal(okAfterRetry.grossTokens, 16500);
  assert.equal(okAfterRetry.incomplete, false);
  assert.equal(okAfterRetry.rawUsages.length, 2);

  const stillIncomplete = mergeCliStreamUsages(p2, p1);
  assert.equal(stillIncomplete.incomplete, true);
});

test('codex-cli uncached promptTokens subtracts cached_input_tokens consistently', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-codex-usage-'));
  const wsDir = path.join(tmpHome, 'repo');
  const sessDir = path.join(tmpHome, '.codex', 'sessions', '2026', '12', '12');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });
  try {
    const t0 = 1797000000000;
    const rows = [
      { timestamp: new Date(t0 - 10000).toISOString(), payload: { cwd: wsDir, info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 } } } },
      { timestamp: new Date(t0 + 2000).toISOString(), payload: { cwd: wsDir, info: { total_token_usage: { input_tokens: 11000, cached_input_tokens: 7200, output_tokens: 600, reasoning_output_tokens: 140, total_tokens: 11600 } } } },
    ];
    fs.writeFileSync(path.join(sessDir, 'rollout.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const delta = readCliRealTokenDelta({ kind: 'codex-cli', cwd: wsDir, startedAt: t0, finishedAt: t0 + 5000, homeDir: tmpHome });
    assert.ok(delta);
    assert.equal(delta.promptTokens, 3000);
    assert.equal(delta.cacheReadTokens, 7000);
    assert.equal(delta.completionTokens, 500);
    assert.equal(delta.thinkingTokens, 120);
    assert.equal(delta.netTokens, 3500);
    assert.equal(delta.grossTokens, 10500);
    assert.equal(delta.incomplete, false);

    const sub = buildSubscriptionUsage({ kind: 'codex-cli', model: 'gpt-6.2-sol', realUsage: delta });
    assert.equal(sub.cacheHitRate, 0.7);
    assert.equal(sub.grossTokens, 10500);
    assert.equal(sub.promptTokens, 3000);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('costOfUsage, summarizeRunCostBreakdown & bench-v8 aggregate enforce cache estimate labels and clean pairing', () => {
  const prices = { default: { input: 1, output: 4 }, models: { 'gemini-4-neon-high': { input: 2, output: 10 }, 'deepseek-v4.1-flash': { input: 0.14, output: 0.28, cacheRead: 0.014 } } };
  const cFallback = costOfUsage({
    'gemini-4-neon-high': { billingType: 'subscription', promptTokens: 10000, cacheReadTokens: 80000, completionTokens: 2000, estimated: false, incomplete: false },
    'deepseek-v4.1-flash': { billingType: 'api', promptTokens: 20000, cacheReadTokens: 10000, completionTokens: 1000, estimated: false, incomplete: false },
  }, prices);
  assert.equal(cFallback.cacheReadEstimated, true);
  assert.equal(cFallback.totalGrossTokens, 123000);
  assert.equal(cFallback.totalNetTokens, 33000);
  assert.ok(cFallback.apiUsd > 0);
  assert.ok(cFallback.cliEstimatedUsd > 0);

  const bd = summarizeRunCostBreakdown([
    { kind: 'agy-cli', phase: 'plan', model: 'gemini-4-neon-high', usage: { billingType: 'subscription', promptTokens: 10000, cacheReadTokens: 80000, completionTokens: 2000, estimated: false, incomplete: false } },
  ]);
  assert.equal(bd.cli.cacheReadTokens, 80000);
  assert.equal(bd.cli.grossTokens, 92000);
  assert.equal(bd.cli.cacheReadEstimated, true);
  assert.equal(bd.api.costUSD, 0);

  const summary = aggregate([
    { qid: 'q1', tier: 'large', mode: 'single-strong', rep: 1, score: 1, wallSec: 400, costUsd: 0.1, apiUsd: 0, cliEstimatedUsd: 0.1, tokens: 100000, grossTokens: 100000, netTokens: 40000, cacheHitRate: 0.6, costEstimated: false, incomplete: false, errText: '', noUsage: false, route: 'collab', models: { strong: 'gemini-4-neon-high', strongEffort: 'high' }, usage: { 'gemini-4-neon-high': { promptTokens: 30000, cacheReadTokens: 60000, completionTokens: 10000, grossTokens: 100000, estimated: false, incomplete: false } } },
    { qid: 'q1', tier: 'large', mode: 'collab-routed', rep: 1, score: 1, wallSec: 300, costUsd: 0.05, apiUsd: 0.01, cliEstimatedUsd: 0.04, tokens: 70000, grossTokens: 70000, netTokens: 30000, cacheHitRate: 0.5, costEstimated: false, incomplete: false, errText: '', noUsage: false, route: 'collab', models: { strong: 'gemini-4-neon-high', strongEffort: 'high' }, usage: { 'gemini-4-neon-high': { promptTokens: 10000, cacheReadTokens: 20000, completionTokens: 5000, grossTokens: 35000, estimated: false, incomplete: false }, 'deepseek-v4.1-flash': { promptTokens: 30000, cacheReadTokens: 0, completionTokens: 5000, grossTokens: 35000, estimated: false, incomplete: false } } },
    // q2 strong cell is estimated -> MUST be excluded from paired strongSavingsPct
    { qid: 'q2', tier: 'large', mode: 'single-strong', rep: 1, score: 1, wallSec: 500, costUsd: 0.02, apiUsd: 0, cliEstimatedUsd: 0.02, tokens: 4000, grossTokens: 4000, netTokens: 4000, cacheHitRate: 0, costEstimated: true, incomplete: false, errText: '', noUsage: false, route: 'collab', models: { strong: 'gemini-4-neon-high', strongEffort: 'high' }, usage: { 'gemini-4-neon-high': { promptTokens: 3000, cacheReadTokens: 0, completionTokens: 1000, grossTokens: 4000, estimated: true, incomplete: false } } },
    { qid: 'q2', tier: 'large', mode: 'collab-routed', rep: 1, score: 1, wallSec: 350, costUsd: 0.05, apiUsd: 0.01, cliEstimatedUsd: 0.04, tokens: 50000, grossTokens: 50000, netTokens: 20000, cacheHitRate: 0.5, costEstimated: false, incomplete: false, errText: '', noUsage: false, route: 'collab', models: { strong: 'gemini-4-neon-high', strongEffort: 'high' }, usage: { 'gemini-4-neon-high': { promptTokens: 10000, cacheReadTokens: 20000, completionTokens: 2000, grossTokens: 32000, estimated: false, incomplete: false } } },
  ]);
  const tierCollab = summary.byTierMode.find((r) => r.tier === 'large' && r.mode === 'collab-routed');
  assert.equal(tierCollab.pairedQuestions, 1);
  assert.equal(tierCollab.strongSavingsPct, 65);
});
