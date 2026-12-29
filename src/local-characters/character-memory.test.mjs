import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addCharacterMemory,
  deleteCharacterMemory,
  formatCharacterMemoryBlock,
  loadCharacterMemories,
  parseExtractedMemories,
  recallCharacterMemories,
  setCharacterMemoryEnabled,
  updateCharacterMemory,
} from './character-memory.js';

function tmpBase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-char-mem-'));
  return { dir, base: path.join(dir, 'card_test') };
}

test('character memory stores isolated memories, deduplicates, recalls pinned & matching items', () => {
  const { dir, base } = tmpBase();
  try {
    const a = addCharacterMemory(base, { kind: 'relation', summary: '和琴音约定周末一起去海边看日落', tags: ['海边', '日落'], importance: 5, pinned: true });
    const b = addCharacterMemory(base, { kind: 'preference', summary: '花子最喜欢喝抹茶拿铁，不爱吃太辣的东西', tags: ['抹茶拿铁'], importance: 3 });
    const dup = addCharacterMemory(base, { kind: 'relation', summary: '和琴音约定周末一起去海边看日落', importance: 4 });
    assert.equal(dup.deduplicated, true);
    assert.equal(loadCharacterMemories(base).items.length, 2);

    const recalled = recallCharacterMemories(base, '今天想请你喝杯抹茶拿铁');
    assert.equal(recalled.length, 2);
    assert.equal(recalled[0].id, a.item.id);
    assert.equal(recalled[1].id, b.item.id);

    const block = formatCharacterMemoryBlock(recalled);
    assert.match(block, /角色专属长期记忆/);
    assert.match(block, /抹茶拿铁/);

    updateCharacterMemory(base, b.item.id, { pinned: true });
    assert.equal(loadCharacterMemories(base).items.find((x) => x.id === b.item.id).pinned, true);

    setCharacterMemoryEnabled(base, false);
    assert.deepEqual(recallCharacterMemories(base, '抹茶拿铁'), []);

    deleteCharacterMemory(base, a.item.id);
    assert.equal(loadCharacterMemories(base).items.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseExtractedMemories handles JSON array and plain bullet list', () => {
  const fromJson = parseExtractedMemories('```json\n[{"kind":"event","summary":"在客厅一起打游戏赢了三局","tags":["游戏"],"importance":4}]\n```');
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].kind, 'event');

  const fromLines = parseExtractedMemories('1. 两人约定明天一起吃拉面\n2. 角色送了用户一条围巾');
  assert.equal(fromLines.length, 2);
});
