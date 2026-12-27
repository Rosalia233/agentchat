import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCollabRoutes, resolveZcodeBuiltinEnv, prepareZcodeRunEnv } from './platform-collab.js';

test('ZCode.exe 路径能推导出内置供应商配置（存在时）', () => {
  const fakeDir = path.join(os.tmpdir(), 'zcode-probe-' + process.pid, 'resources', 'config', 'provider');
  const fake = path.join(os.tmpdir(), 'zcode-probe-' + process.pid, 'resources', 'glm', 'zcode.cjs');
  fs.mkdirSync(fakeDir, { recursive: true });
  try {
    const builtin = path.join(fakeDir, 'zcode-builtin.json');
    fs.writeFileSync(builtin, '{}');
    const r = resolveZcodeBuiltinEnv(fake);
    assert.deepEqual(r, {
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin,
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json'),
    });
  } finally {
    fs.rmSync(path.join(os.tmpdir(), 'zcode-probe-' + process.pid), { recursive: true, force: true });
  }
});

test('找不到配置文件时返回空对象（保持原行为，不注入）', () => {
  const fake = path.join(os.tmpdir(), 'nope-' + process.pid, 'resources', 'glm', 'zcode.cjs');
  assert.deepEqual(resolveZcodeBuiltinEnv(fake), {});
});

test('ZCode.exe 直接路径也能推导', () => {
  const base = path.join(os.tmpdir(), 'zc-exe-' + process.pid, 'resources', 'config', 'provider');
  fs.mkdirSync(base, { recursive: true });
  try {
    fs.writeFileSync(path.join(base, 'zcode-builtin.json'), '{}');
    const exe = path.join(os.tmpdir(), 'zc-exe-' + process.pid, 'ZCode.exe');
    const env = resolveZcodeBuiltinEnv(exe);
    assert.equal(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, path.join(base, 'zcode-builtin.json'));
    assert.equal(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json'));
  } finally {
    fs.rmSync(path.join(os.tmpdir(), 'zc-exe-' + process.pid), { recursive: true, force: true });
  }
});

test('prepareZcodeRunEnv 优先为 Start Plan 免费额度生成临时配置并保留原文件不改动', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-start-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const zcodeV2 = path.join(root, '.zcode', 'v2');
  const builtinDir = path.join(root, 'app', 'resources', 'config', 'provider');
  const cliFile = path.join(root, 'app', 'resources', 'glm', 'zcode.cjs');
  fs.mkdirSync(zcodeV2, { recursive: true });
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(path.dirname(cliFile), { recursive: true });
  fs.writeFileSync(cliFile, '// fake zcode');
  fs.writeFileSync(path.join(builtinDir, 'zcode-builtin.json'), JSON.stringify({
    config: {
      providerConfigRules: {
        providerRules: [
          { providerId: 'account:zai-start-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3-Flash'] } },
        ],
      },
    },
  }));
  const origPersonal = {
    schemaVersion: 1,
    config: {
      providerOrder: ['zai-api'],
      providerConfigRules: { providerRules: [{ providerId: 'zai-api', config: { access: { type: 'api-key', apiKey: 'k' } } }] },
    },
  };
  const personalFile = path.join(zcodeV2, 'provider_config.json');
  fs.writeFileSync(personalFile, JSON.stringify(origPersonal));
  fs.writeFileSync(path.join(zcodeV2, 'coding-plan-cache.json'), JSON.stringify({
    entryStatus: { items: { 'builtin:zai-start-plan': { status: 'available' } } },
  }));

  const prep = prepareZcodeRunEnv({ cmd: cliFile, model: 'GLM-5.4', home: root, tmpDir: root });
  assert.ok(prep.tempConfigFile && fs.existsSync(prep.tempConfigFile));
  assert.equal(prep.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, prep.tempConfigFile);
  const written = JSON.parse(fs.readFileSync(prep.tempConfigFile, 'utf8'));
  assert.deepEqual(written.config.defaultModelSelection, { providerId: 'account:zai-start-plan', modelId: 'GLM-5.4' });
  assert.equal(written.config.providerOrder[0], 'account:zai-start-plan');
  // Original file untouched
  const afterOrig = JSON.parse(fs.readFileSync(personalFile, 'utf8'));
  assert.equal(afterOrig.config.defaultModelSelection, undefined);
});

test('ZCode member 允许正常启动执行（不再一刀切拦截 Start Plan / 免费额度模型）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-allow-spawn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'started');
  const fake = path.join(root, 'fake.cjs');
  fs.writeFileSync(fake, "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'started'); console.log('OK');");
  const handler = createCollabRoutes({
    dataDir: root, apiBots: { list: () => [] }, isLocal: () => true,
    body: async (req) => req.payload,
    json: (res, status, data) => Object.assign(res, { status, data }),
  });
  const call = async (pathname, payload) => {
    const url = new URL(pathname, 'http://127.0.0.1');
    const res = {};
    await handler({ method: 'POST', headers: {}, payload }, res, url, { id: 'owner' });
    return res;
  };

  const created = await call('/api/collab/rooms', {
    name: 'ZCode test', workspaceDir: root,
    members: [{ id: 'z', name: 'ZCode', kind: 'zcode-cli', role: 'lead',
      command: process.execPath, argsTemplate: '"' + fake + '"', model: 'GLM-5.4' }],
  });
  assert.equal(created.status, 201);
  const checked = await call('/api/collab/rooms/' + created.data.room.id + '/test-member', { memberId: 'z' });
  assert.equal(checked.status, 200);
  assert.equal(checked.data.ok, true);
  assert.equal(fs.existsSync(marker), true);
});
