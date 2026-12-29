import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelVault, maskApiKey, resolveChatCompletionsUrl, resolveModelsListUrl } from './model-vault.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ac-model-vault-'));
}

test('model vault persists profiles locally, masks API keys, and preserves key on edit', () => {
  const dir = tmpDir();
  try {
    const vault = createModelVault({ dataDir: dir });
    const created = vault.upsert({
      name: 'DeepSeek 主力',
      provider: 'deepseek',
      endpoint: 'https://api.deepseek.com/v1/',
      model: 'deepseek-chat',
      apiKey: 'sk-1234567890abcdef',
    });
    assert.equal(created.ok, true);
    assert.equal(created.profile.hasApiKey, true);
    assert.equal(created.profile.keyMask, maskApiKey('sk-1234567890abcdef'));
    assert.equal('apiKey' in created.profile, false);

    // Edit model without re-entering apiKey -> preserves old apiKey
    const updated = vault.upsert({
      id: created.profile.id,
      name: 'DeepSeek R1',
      provider: 'deepseek',
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-reasoner',
    });
    assert.equal(updated.profile.model, 'deepseek-reasoner');
    assert.equal(updated.profile.hasApiKey, true);
    assert.equal(vault.resolve(created.profile.id).apiKey, 'sk-1234567890abcdef');

    // Reload from disk
    const vault2 = createModelVault({ dataDir: dir });
    const listed = vault2.list();
    assert.equal(listed.profiles.length, 1);
    assert.equal(listed.profiles[0].name, 'DeepSeek R1');
    assert.equal('apiKey' in listed.profiles[0], false);

    // Remove
    const removed = vault2.remove(created.profile.id);
    assert.equal(removed.ok, true);
    assert.equal(vault2.list().profiles.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('model vault one-click test & remote model fetch work with mock fetch', async () => {
  const dir = tmpDir();
  try {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init.method, auth: init.headers?.Authorization });
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const vault = createModelVault({ dataDir: dir, fetchImpl });
    const saved = vault.upsert({
      provider: 'deepseek',
      endpoint: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-test-key-9999',
    });

    const tested = await vault.test({ id: saved.profile.id });
    assert.equal(tested.ok, true);
    assert.equal(tested.replyPreview, 'OK');
    assert.equal(calls[0].url, resolveChatCompletionsUrl('https://api.deepseek.com/v1'));
    assert.equal(calls[0].auth, 'Bearer sk-test-key-9999');

    const remote = await vault.fetchRemoteModels({ id: saved.profile.id });
    assert.equal(remote.ok, true);
    assert.deepEqual(remote.models, ['deepseek-chat', 'deepseek-reasoner']);
    assert.equal(calls[1].url, resolveModelsListUrl('https://api.deepseek.com/v1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
