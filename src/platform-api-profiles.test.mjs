import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createApiProfileStore,
  createEncryptedSecretBox,
  decryptApiBotKey,
  deriveDefaultProfileLabel,
  fetchRemoteModelsList,
  maskApiKey,
} from './platform-api-profiles.js';

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('encrypted secret box supports AES-256-GCM round-trip, tamper rejection, and legacy map migration', (t) => {
  const dir = makeTmpDir(t, 'api-secret-box-');
  const box = createEncryptedSecretBox(path.join(dir, '.collab-secret-key'));

  const enc = box.encryptText('sk-test-secret-123456');
  assert.match(enc, /^v2\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
  assert.equal(box.decryptText(enc), 'sk-test-secret-123456');

  const parts = enc.split('.');
  const lastChar = parts[3].slice(-1) === 'A' ? 'B' : 'A';
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].slice(0, -1)}${lastChar}`;
  assert.throws(() => box.decryptText(tampered), /SECRET_DECRYPT_FAILED/);

  const legacy = { 'room_1:m1': 'sk-legacy-plain-key' };
  const mig = box.decryptJsonMap(legacy);
  assert.equal(mig.wasLegacy, true);
  assert.deepEqual(mig.map, legacy);

  const sealed = box.encryptJsonMap(mig.map);
  assert.equal(sealed.__encVersion, 2);
  assert.ok(sealed.entries['room_1:m1'].startsWith('v2.'));
  assert.notEqual(sealed.entries['room_1:m1'], 'sk-legacy-plain-key');

  const reopened = box.decryptJsonMap(sealed);
  assert.equal(reopened.wasLegacy, false);
  assert.deepEqual(reopened.map, legacy);
});

test('api profile store deduplicates URL+Key, redacts secrets, isolates owners, and persists across reload', (t) => {
  const dir = makeTmpDir(t, 'api-profile-store-');
  const filePath = path.join(dir, 'api-profiles.json');
  const keyFilePath = path.join(dir, '.api-profiles-key');
  const store = createApiProfileStore({ filePath, keyFilePath });

  const p1 = store.remember('ownerA', {
    apiType: 'openai',
    baseUrl: 'http://127.0.0.1:8080/v1///',
    apiKey: 'sk-proxy-abcd1234',
    model: 'wb-pro',
  });
  assert.ok(p1.id.startsWith('ap_'));
  assert.equal(p1.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal(p1.keyMask, maskApiKey('sk-proxy-abcd1234'));
  assert.equal(p1.hasApiKey, true);
  assert.equal(p1.lastModel, 'wb-pro');
  assert.equal('apiKey' in p1, false);
  assert.equal('apiKeyEnc' in p1, false);

  // Same normalized URL + key updates in place rather than duplicating
  const p1Dup = store.remember('ownerA', {
    apiType: 'openai',
    baseUrl: 'HTTP://127.0.0.1:8080/v1',
    apiKey: 'sk-proxy-abcd1234',
    model: 'wb-max',
  });
  assert.equal(p1Dup.id, p1.id);
  assert.equal(store.list('ownerA').length, 1);
  assert.equal(p1Dup.useCount, 2);

  // Different key on same URL creates a separate entry
  const p2 = store.remember('ownerA', {
    apiType: 'anthropic',
    baseUrl: 'https://relay.example.com/',
    apiKey: 'sk-ant-99998888',
    model: 'claude-sonnet',
  });
  assert.notEqual(p2.id, p1.id);
  assert.equal(store.list('ownerA').length, 2);
  assert.match(deriveDefaultProfileLabel('https://relay.example.com', 'anthropic'), /Anthropic/);

  // Disk file must never contain plaintext keys
  const rawDisk = fs.readFileSync(filePath, 'utf8');
  assert.equal(rawDisk.includes('sk-proxy-abcd1234'), false);
  assert.equal(rawDisk.includes('sk-ant-99998888'), false);

  // Owner isolation
  assert.equal(store.list('ownerB').length, 0);
  assert.equal(store.resolve('ownerB', p1.id), null);
  assert.equal(store.rename('ownerB', p1.id, 'hijack'), null);
  assert.equal(store.remove('ownerB', p1.id), false);

  // Reopen from disk and resolve
  const store2 = createApiProfileStore({ filePath, keyFilePath });
  const resolved = store2.resolve('ownerA', p1.id);
  assert.equal(resolved.apiKey, 'sk-proxy-abcd1234');
  assert.equal(resolved.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal(resolved.lastModel, 'wb-max');

  const renamed = store2.rename('ownerA', p1.id, '反代 WB');
  assert.equal(renamed.label, '反代 WB');
  assert.equal(store2.remove('ownerA', p1.id), true);
  assert.equal(store2.resolve('ownerA', p1.id), null);
});

test('decryptApiBotKey decrypts v2 encrypted keys using .machine-key', (t) => {
  const dir = makeTmpDir(t, 'apibot-key-');
  const machineKey = crypto.randomBytes(32);
  fs.writeFileSync(path.join(dir, '.machine-key'), machineKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', machineKey, iv);
  const enc = Buffer.concat([cipher.update('sk-bot-secret-xyz9', 'utf8'), cipher.final()]);
  const payload = ['v2', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join('.');

  assert.equal(decryptApiBotKey(dir, payload), 'sk-bot-secret-xyz9');
  assert.equal(decryptApiBotKey(dir, 'v2.bad.payload'), '');
});

test('fetchRemoteModelsList handles both OpenAI and Anthropic payloads', async () => {
  const seenHeaders = [];
  const resOpenAi = await fetchRemoteModelsList({
    baseUrl: 'http://127.0.0.1:9000/v1',
    apiType: 'openai',
    apiKey: 'sk-oa-1234',
    fetchImpl: async (u, opts) => {
      seenHeaders.push({ u, headers: opts.headers });
      return new Response(JSON.stringify({ data: [{ id: 'wb-flash' }, { id: 'wb-pro' }] }), { status: 200 });
    },
  });
  assert.deepEqual(resOpenAi.models, ['wb-flash', 'wb-pro']);
  assert.equal(seenHeaders[0].headers.authorization, 'Bearer sk-oa-1234');

  const resAnt = await fetchRemoteModelsList({
    baseUrl: 'https://ant.example.com',
    apiType: 'anthropic',
    apiKey: 'sk-ant-1234',
    fetchImpl: async (u, opts) => {
      seenHeaders.push({ u, headers: opts.headers });
      return new Response(JSON.stringify({ data: [{ id: 'claude-3-7-sonnet' }] }), { status: 200 });
    },
  });
  assert.deepEqual(resAnt.models, ['claude-3-7-sonnet']);
  assert.equal(seenHeaders[1].headers['x-api-key'], 'sk-ant-1234');
});
