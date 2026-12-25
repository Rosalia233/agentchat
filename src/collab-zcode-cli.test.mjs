import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCollabRoutes, resolveZcodeBuiltinEnv } from './platform-collab.js';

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

test('ZCode member rejects both the default and an explicit unsupported model before spawning', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-no-spawn-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'started');
  const fake = path.join(root, 'fake.cjs');
  fs.writeFileSync(fake, "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'started')");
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

  for (const model of ['', 'GLM-5.3']) {
    const created = await call('/api/collab/rooms', {
      name: 'ZCode test', workspaceDir: root,
      members: [{ id: 'z', name: 'ZCode', kind: 'zcode-cli', role: 'lead',
        command: process.execPath, argsTemplate: '"' + fake + '"', model }],
    });
    assert.equal(created.status, 201);
    const checked = await call('/api/collab/rooms/' + created.data.room.id + '/test-member', { memberId: 'z' });
    assert.equal(checked.status, 400);
    assert.equal(checked.data.ok, false);
    assert.ok(checked.data.error.includes('Start Plan'));
    assert.ok(checked.data.error.includes(model || 'GLM-5.3-Flash'));
    assert.equal(fs.existsSync(marker), false);
  }
});
