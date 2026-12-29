import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnvDoctor } from './env-doctor.js';

test('env doctor runs all 6 checks concurrently and reports healthy summary', async () => {
  const doctor = createEnvDoctor({
    getAppVersion: () => '3.0.74',
    getCompute: () => ({
      characterSlots: () => [{ id: 'slot:gemma4', name: 'Gemma-4-26B', endpoint: 'http://127.0.0.1:18088/v1' }],
    }),
    modelVault: {
      list: () => ({ profiles: [{ id: 'vault_1', name: 'DeepSeek 主力' }] }),
      test: async () => ({ ok: true, latencyMs: 320, replyPreview: 'OK' }),
    },
    cliBridge: {
      list: () => [{ id: 'cli:codex', name: 'Codex CLI' }],
    },
    getComfyHealth: async () => ({ online: true }),
    getComfyConfig: () => ({ comfyDir: '' }),
    getMobileStatus: async () => ({ connected: true, devices: [{ id: 'phone1' }] }),
    fetchImpl: async () => new Response('{}', { status: 200 }),
    probeGpu: async () => ({ name: 'RTX 2080 Ti', usedMB: 9200, totalMB: 11264, tempC: 58 }),
  });

  const report = await doctor.runCheck({ ownerId: 'u1' });
  assert.equal(report.ok, true);
  assert.equal(report.total, 6);
  assert.equal(report.okCount, 6);
  assert.equal(report.warnCount, 0);
  assert.equal(report.errorCount, 0);

  const healVault = await doctor.runHeal({ actionId: 'test_vault_all' });
  assert.equal(healVault.ok, true);
  assert.match(healVault.message, /DeepSeek 主力 320ms/);
});

test('env doctor surfaces actionable heal buttons when services are down', async () => {
  let startedComfy = false;
  const doctor = createEnvDoctor({
    getAppVersion: () => '3.0.74',
    getCompute: () => ({
      characterSlots: () => [{ id: 'slot:gemma4', name: 'Gemma-4', endpoint: 'http://127.0.0.1:18088/v1' }],
    }),
    modelVault: { list: () => ({ profiles: [] }) },
    cliBridge: { list: () => [] },
    getComfyHealth: async () => ({ online: false }),
    getComfyConfig: () => ({ comfyDir: process.cwd() }),
    processManager: {
      canStartManaged: () => true,
      ensureStarted: async () => { startedComfy = true; return { ok: true }; },
    },
    getMobileStatus: async () => ({ connected: false, devices: [] }),
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    probeGpu: async () => ({ name: 'RTX 2080 Ti', usedMB: 800, totalMB: 11264, tempC: 40 }),
  });

  const report = await doctor.runCheck({ ownerId: 'u1' });
  assert.equal(report.ok, true);
  const gpuItem = report.items.find((i) => i.id === 'gpu_local');
  assert.equal(gpuItem.status, 'warn');
  assert.equal(gpuItem.action?.id, 'wake_local_model');

  const comfyItem = report.items.find((i) => i.id === 'comfy');
  assert.equal(comfyItem.action?.id, 'start_comfy');

  const healRes = await doctor.runHeal({ actionId: 'start_comfy' });
  assert.equal(healRes.ok, true);
  assert.equal(startedComfy, true);
});
