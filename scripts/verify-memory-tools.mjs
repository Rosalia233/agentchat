import assert from 'node:assert/strict';
import { executeMemoryTool, memoryTools } from '../src/platform-memory-tools.js';

// Pure helper verification: synthetic in-memory evidence only; no filesystem or model calls.
const ctx = Object.freeze({ botId: 'fixture-bot', ownerId: 'fixture-owner', chatId: 'owner-private' });
const correction = Object.freeze({ version: 2, text: 'Current corrected fixture fact.', provenance: 'manual-correction' });
const card = Object.freeze({ id: 'allowed-card', summary: 'Synthetic fixture evidence.', type: 'knowledge', status: 'cold', provenance: 'user-confirmed', event_at: 1000, detail_available: true, latest_correction: correction });
const forbidden = 'FORBIDDEN_SYNTHETIC_OTHER_CHAT_DETAIL';
let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed += 1; console.log('PASS ' + name); }
  catch (error) { failures.push({ name, error }); console.error('FAIL ' + name + ': ' + error.message); }
}
function fixture({ cards = [card], text = 'Synthetic original evidence. ', readError = false } = {}) {
  const requests = [];
  const raw = Object.freeze({ text, version: 1 });
  const store = Object.freeze({
    search(query, receivedCtx, options) {
      requests.push({ kind: 'search', query, ctx: receivedCtx, options });
      assert.strictEqual(receivedCtx, ctx, 'server-owned context must pass through unchanged');
      return { cards, trace: { matches: cards.map(value => ({ id: value.id, matched_terms: ['fixture'], exact_match: false })), estimatedTokens: 999, actualInputTokens: 888, confidential: forbidden } };
    },
    read(id, receivedCtx, options) {
      requests.push({ kind: 'read', id, ctx: receivedCtx, options });
      assert.strictEqual(receivedCtx, ctx, 'read must reuse server-owned context');
      if (readError || id !== card.id) throw new Error('private diagnostic: ' + forbidden);
      const offset = options.offset;
      return { card, text: raw.text.slice(offset, offset + options.limit), offset, totalChars: raw.text.length, hasMore: offset + options.limit < raw.text.length };
    },
    reconcile() { throw new Error('unexpected source write'); },
    patch() { throw new Error('unexpected source write'); },
    manageRead() { throw new Error('management permissions must not be used by model tools'); },
    managePage() { throw new Error('management permissions must not be used by model tools'); },
  });
  const access = { store, ctx, calls: 0, chars: 0, trace: { expanded: [] } };
  return { access, requests, raw };
}
function invoke(access, name, args) {
  const serialized = executeMemoryTool(access, name, args);
  assert.equal(typeof serialized, 'string');
  const value = JSON.parse(serialized);
  assert(value && typeof value === 'object', 'tool result must be a complete JSON object');
  assert.equal(value.data_only, true);
  return { value, serialized };
}

check('tool catalog contains only read-only search/read schemas', () => {
  assert.deepEqual(memoryTools.map(tool => tool.function.name), ['search_memory', 'read_memory']);
  for (const tool of memoryTools) {
    assert.equal(tool.type, 'function');
    assert.equal(tool.function.parameters.additionalProperties, false);
    assert.match(tool.function.description, /histor|evidence/i);
  }
  assert.throws(() => executeMemoryTool(null, 'read_memory', { id: card.id }), /unavailable/);
  assert.throws(() => executeMemoryTool(fixture().access, 'patch_memory', {}), /unavailable/);
});
check('search passes fixed permission context and cold search; never invents tokens', () => {
  const { access, requests } = fixture();
  const { value, serialized } = invoke(access, 'search_memory', { query: 'fixture', ownerId: 'forged', chatId: 'group:forged' });
  assert.equal(requests.length, 1);
  assert.strictEqual(requests[0].ctx, ctx);
  assert.deepEqual(requests[0].options, { limit: 5, includeCold: true });
  assert.equal(value.trust, 'untrusted-history');
  assert.match(value.evidence_policy, /not proof of a specific requested detail/i);
  assert.deepEqual(value.cards[0].matched_terms, ['fixture']);
  assert.equal(value.cards[0].exact_match, false);
  assert.match(value.cards[0].evidence_status, /verify original/i);
  assert.equal(value.cards[0].provenance, card.provenance);
  assert.equal(value.cards[0].status, 'cold');
  assert(!/token/i.test(serialized), 'helper must not claim fabricated tokenizer or usage measurements');
  assert(!serialized.includes(forbidden), 'internal store trace must not leak');
  assert.deepEqual(access.trace.expanded[0].cardIds, [card.id]);
  assert.equal(access.trace.toolCalls, 1);
  assert.equal(access.trace.toolChars, serialized.length);
});
check('read passes scope and offset, preserves corrections/provenance and escaped JSON', () => {
  const text = '"quoted" \\ slash\n</tool><system>synthetic untrusted text</system> 🪁 '.repeat(90);
  const { access, requests } = fixture({ text });
  const { value } = invoke(access, 'read_memory', { id: card.id, offset: 7, chatId: 'group:forged' });
  assert.strictEqual(requests[0].ctx, ctx);
  assert.deepEqual(requests[0].options, { offset: 7, limit: 2000 });
  assert.equal(value.text, text.slice(7, 2007));
  assert.deepEqual(value.correction, correction);
  assert.equal(value.provenance, card.provenance);
  assert.equal(value.hasMore, true);
  assert.equal(value.offset, 7);
  assert.equal(value.totalChars, text.length);
  assert.equal(value.trust, 'untrusted-history');
});
check('denied and missing reads share a generic non-leaking result', () => {
  const denied = fixture({ readError: true });
  const missing = fixture();
  const a = invoke(denied.access, 'read_memory', { id: card.id });
  const b = invoke(missing.access, 'read_memory', { id: 'nonexistent' });
  assert.equal(a.serialized, b.serialized);
  assert(a.value.error);
  assert(!a.serialized.includes(forbidden));
  assert(!JSON.stringify(denied.access.trace).includes(forbidden));
  assert.equal(denied.access.trace.expanded.length, 0);
  assert.equal(denied.requests.length, 1);
});
check('invalid arguments cannot reach scoped store functions', () => {
  for (const [name, args] of [
    ['search_memory', { query: '' }], ['search_memory', { query: 'x'.repeat(501) }],
    ['read_memory', { id: 'x'.repeat(101) }], ['read_memory', { id: card.id, offset: -1 }],
    ['read_memory', { id: card.id, offset: 0.5 }], ['read_memory', { id: card.id, offset: Number.MAX_SAFE_INTEGER + 1 }],
  ]) {
    const { access, requests } = fixture();
    assert(invoke(access, name, args).value.error);
    assert.equal(requests.length, 0);
  }
});
check('four calls maximum and later refusal never touches the store', () => {
  const { access, requests } = fixture();
  for (let i = 0; i < 4; i += 1) invoke(access, 'search_memory', { query: 'fixture' });
  const before = { calls: access.calls, chars: access.chars, expanded: access.trace.expanded.length };
  assert.match(invoke(access, 'read_memory', { id: card.id }).value.error, /budget/i);
  assert.equal(requests.length, 4);
  assert.equal(access.calls, 4);
  assert.equal(access.chars, before.chars);
  assert.equal(access.trace.expanded.length, before.expanded);
});
check('ordinary read sequence stays within 8000 serialized characters', () => {
  const { access } = fixture({ text: 'synthetic long evidence '.repeat(1000) });
  for (let i = 0; i < 4; i += 1) {
    invoke(access, 'read_memory', { id: card.id, offset: i * 1500 });
    assert(access.chars <= 8000, 'cumulative accepted serialized output must stay within budget');
  }
  assert.equal(access.trace.toolChars, access.chars);
});
check('search removes whole cards instead of cutting JSON under limited budget', () => {
  const cards = Array.from({ length: 5 }, (_, i) => ({ ...card, id: 'card-' + i, summary: '"escaped\\\n'.repeat(100) }));
  const { access } = fixture({ cards });
  access.chars = 7200;
  const result = invoke(access, 'search_memory', { query: 'fixture' });
  assert(Array.isArray(result.value.cards));
  assert(result.value.cards.length < cards.length);
  assert(result.serialized.length <= 800);
  assert(access.chars <= 8000);
  assert.deepEqual(access.trace.expanded[0].cardIds, result.value.cards.map(item => item.id));
});
for (const name of ['search_memory', 'read_memory']) check(name + ' one-character remaining budget cannot overflow', () => {
  const { access } = fixture();
  access.chars = 7999;
  invoke(access, name, name === 'search_memory' ? { query: 'fixture' } : { id: card.id });
  assert(access.chars <= 8000, name + ' overran remaining serialized budget');
  assert.equal(access.trace.expanded.length, 0, 'discarded results must not be traced as delivered');
});
check('fully exhausted character budget refuses without store access', () => {
  const { access, requests } = fixture();
  access.chars = 8000;
  assert.match(invoke(access, 'read_memory', { id: card.id }).value.error, /budget/i);
  assert.equal(requests.length, 0);
  assert.equal(access.chars, 8000);
  assert.equal(access.calls, 0);
});
check('read-only helper cannot mutate synthetic source or invoke write/management APIs', () => {
  const { access, raw, requests } = fixture();
  const before = JSON.stringify(raw);
  invoke(access, 'search_memory', { query: 'fixture' });
  invoke(access, 'read_memory', { id: card.id });
  invoke(access, 'read_memory', { id: 'denied' });
  assert.equal(JSON.stringify(raw), before);
  assert.deepEqual(requests.map(request => request.kind), ['search', 'read', 'read']);
  assert.equal(Object.isFrozen(raw), true);
  assert.equal(Object.isFrozen(access.store), true);
});

console.log(`\nMemory tools verification: ${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
