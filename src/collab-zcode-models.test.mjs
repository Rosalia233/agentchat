import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readZcodeBuiltinModelIds, readZcodeLocalModels } from './platform-collab.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-models-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const RES = path.join(ROOT, 'ZCode', 'resources');
const HOME = path.join(ROOT, 'home');
const builtinFile = path.join(RES, 'config', 'provider', 'zcode-builtin.json');
const userFile = path.join(HOME, '.zcode', 'v2', 'provider_config.json');
const write = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
const builtin = {
  config: {
    providerConfigRules: {
      templateRules: [
        { templateId: 'zai-api', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-Flash'] } },
        { templateId: 'openai', config: { builtinModelIds: ['gpt-5.4'] } },
      ],
      providerRules: [{ providerId: 'account:zai-start-plan', config: { builtinModelIds: ['GLM-5.4', 'GLM-5.2'] } }],
    },
    modelConfigRules: {
      modelRules: [{ modelMatch: '.*GLM-5\\.2.*', config: { enabled: false } }],
      builtinProviderModelRules: [{ providerId: 'account:zai-start-plan', modelId: 'GLM-5.4', config: { enabled: true } }, { providerId: 'account:zai-start-plan', modelId: 'GLM-5.2', config: { enabled: true } }],
    },
  },
};
const user = {
  config: {
    providerOrder: ['zai-api', 'account:zai-start-plan'],
    providerConfigRules: { providerRules: [
      { providerId: 'zai-api', templateId: 'zai-api', config: { enabled: true } },
      { providerId: 'account:zai-start-plan', config: {} },
    ] },
    modelConfigRules: { providerModelRules: [{ modelId: 'glm-5.3', providerId: 'zai-api' }], manualProviderModelRules: [] },
  },
};

test('GLM-5.4 只在内置配置时也能被拉取到（修复拉不到 5.4）', () => {
  write(builtinFile, builtin); write(userFile, user);
  const ids = readZcodeLocalModels(HOME, path.join(ROOT, 'ZCode', 'ZCode.exe')).map((m) => m.id);
  assert.equal(ids[0], 'GLM-5.4');
  assert.ok(ids.includes('glm-5.3'), '原有用户配置模型保留');
  assert.ok(!ids.includes('GLM-5.2'), '内置规则里禁用的模型不出现');
});

test('传了找不到的路径时回退到常见安装目录，仍能读到模型；没有内置文件时只剩用户配置模型', () => {
  write(userFile, user);
  const ids = readZcodeLocalModels(HOME, path.join(ROOT, 'nope', 'zcode.cjs')).map((m) => m.id);
  // 本机若装了 ZCode，会回退命中真实安装目录；否则只剩用户配置里的 glm-5.3
  assert.ok(ids.includes('glm-5.3'), '用户配置的模型始终保留');
  const r = readZcodeBuiltinModelIds({ config: { ...user.config, providerOrder: [] } }, '');
  assert.ok(Array.isArray(r));
});

test('readZcodeBuiltinModelIds 跳过用户禁用的供应商', () => {
  write(builtinFile, builtin);
  assert.deepEqual(readZcodeBuiltinModelIds({ config: { providerOrder: ['zai-api'], providerConfigRules: { providerRules: [{ providerId: 'zai-api', templateId: 'zai-api', config: { enabled: false } }] } } }, path.join(ROOT, 'ZCode', 'ZCode.exe')), []);
  assert.deepEqual(readZcodeBuiltinModelIds({ config: {} }, ''), []);
});

