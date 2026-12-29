import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildLlamaLaunchArgs,
  createComputeHub,
  diagnoseCliCommandPitfalls,
  parseEngineCliCommand,
} from './compute-hub.js';

test('parseEngineCliCommand parses complex llama-server command and preserves all custom fork flags verbatim', () => {
  const cmd = [
    'CUDA_VISIBLE_DEVICES=1',
    'D:\\AI\\bin\\llama-server.exe',
    '-m D:\\AI\\models\\gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf',
    '--host 127.0.0.1 --port 9950 -ngl 99 -c 8192 -fa on',
    '-ctk q4_0 -ctv q4_0 -ub 4096 -np 1 --n-cpu-moe 35',
    '--mmproj D:\\AI\\models\\gemma-4-E2B-it-qat-mmproj-BF16.gguf --jinja',
    '--moe-cache-cpu-share 0 --moe-cache-fit --threads 5',
    '--reasoning-format auto --reasoning-budget 10240 --predict 20480',
    '--kv-unified --cache-idle-slots --temperature 1.0 --top-p 0.95 --top-k 64',
    '--load-mode none --device CUDA1 --mmproj-offload --load-on-startup 0',
    '--reasoning on --cache-ram 4096 --ctx-checkpoints 5 --checkpoint-min-step 2048',
  ].join(' ');

  const res = parseEngineCliCommand(cmd, { engine: 'llama' });
  assert.equal(res.fromIni, false);
  assert.equal(res.patch.binPath, 'D:\\AI\\bin\\llama-server.exe');
  assert.equal(res.patch.envVars, 'CUDA_VISIBLE_DEVICES=1');
  assert.equal(res.patch.modelsDir, 'D:\\AI\\models');
  assert.equal(res.patch.selectedModel, 'gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf');
  assert.equal(res.patch.mmprojPath, 'D:\\AI\\models\\gemma-4-E2B-it-qat-mmproj-BF16.gguf');
  assert.equal(res.patch.port, 9950);
  assert.equal(res.patch.ngl, 99);
  assert.equal(res.patch.ctxSize, 8192);
  assert.equal(res.patch.flashAttn, 'on');
  assert.equal(res.patch.cacheTypeK, 'q4_0');
  assert.equal(res.patch.cacheTypeV, 'q4_0');
  assert.equal(res.patch.ubatchSize, 4096);
  assert.equal(res.patch.parallel, 1);
  assert.equal(res.patch.nCpuMoe, 35);
  assert.equal(res.patch.threads, 5);
  assert.equal(res.patch.jinja, true);
  assert.equal(res.patch.disableThinking, false);

  for (const token of [
    '--moe-cache-cpu-share', '0',
    '--moe-cache-fit',
    '--reasoning-format', 'auto',
    '--reasoning-budget', '10240',
    '--predict', '20480',
    '--kv-unified',
    '--cache-idle-slots',
    '--load-mode', 'none',
    '--device', 'CUDA1',
    '--mmproj-offload',
    '--load-on-startup', '0',
    '--reasoning', 'on',
    '--cache-ram', '4096',
    '--ctx-checkpoints', '5',
    '--checkpoint-min-step', '2048',
  ]) {
    assert.ok(res.patch.extraArgs.includes(token), `expected extraArgs to preserve ${token}`);
  }

  const rebuilt = buildLlamaLaunchArgs(res.patch, 'D:\\AI\\models\\gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf');
  assert.ok(rebuilt.includes('--port') && rebuilt.includes('9950'));
  assert.ok(rebuilt.includes('--moe-cache-fit'));
  assert.ok(rebuilt.includes('--checkpoint-min-step'));
});

test('parseEngineCliCommand parses raw models.ini snippet and normalizes INI booleans', () => {
  const ini = `
[gemma-4-E2B-it]
model = D:\\AI\\models\\gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf
mmproj = D:\\AI\\models\\gemma-4-E2B-it-qat-mmproj-BF16.gguf
port = 9950
n-gpu-layers = 99
ctx-size = 8192
flash-attn = on
cache-type-k = q4_0
cache-type-v = q4_0
ubatch-size = 4096
n-cpu-moe = 35
jinja = true
mmproj-offload = true
reasoning = true
moe-cache-fit = true
device = CUDA1
`;
  const res = parseEngineCliCommand(ini, { engine: 'llama' });
  assert.equal(res.fromIni, true);
  assert.equal(res.patch.modelsDir, 'D:\\AI\\models');
  assert.equal(res.patch.selectedModel, 'gemma-4-E2B-it-qat-UD-Q4_K_XL.gguf');
  assert.equal(res.patch.port, 9950);
  assert.equal(res.patch.ubatchSize, 4096);
  assert.equal(res.patch.nCpuMoe, 35);
  assert.equal(res.patch.jinja, true);
  assert.ok(res.patch.extraArgs.includes('--mmproj-offload'));
  assert.ok(!res.patch.extraArgs.includes('--mmproj-offload true'));
  assert.ok(res.patch.extraArgs.includes('--reasoning on'));
  assert.ok(res.patch.extraArgs.includes('--moe-cache-fit'));
  assert.ok(res.patch.extraArgs.includes('--device CUDA1'));
});

test('models-preset INI mode parses --models-preset and builds direct launch args without requiring selectedModel', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-models-preset-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const presetIni = path.join(tmp, 'models.ini');
  fs.writeFileSync(presetIni, '[demo]\nmodel = demo.gguf\n');

  const parsed = parseEngineCliCommand(`llama-server.exe --models-preset "${presetIni}" --port 9950 --log-disable`, { engine: 'llama' });
  assert.equal(parsed.patch.modelsPresetPath, presetIni);
  assert.equal(parsed.patch.port, 9950);
  assert.equal(parsed.patch.extraArgs, '--log-disable');

  const args = buildLlamaLaunchArgs(parsed.patch);
  assert.deepEqual(args, ['--models-preset', presetIni, '--host', '127.0.0.1', '--port', '9950', '--log-disable']);

  const hub = createComputeHub({
    dataDir: tmp,
    systemMonitor: { getSnapshot: async () => ({ gpus: [], cpu: {}, ram: {} }) },
  });
  t.after(async () => { await hub.dispose?.(); });
  await hub.updateConfig({ llamaConfig: { modelsPresetPath: presetIni, port: 9950, extraArgs: '--log-disable' } });
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'comfy-studio', 'compute-hub.json'), 'utf8'));
  assert.equal(saved.llamaConfig.modelsPresetPath, presetIni);
  assert.equal(saved.llamaConfig.port, 9950);
});

test('parseEngineCliCommand parses Strata multi-line command cleanly', () => {
  const cmd = `D:\\Strata\\strata.exe ^\n --model D:\\Models\\qwen3.gguf ^\n --port 8082 --ctx-size 32768 --gpu-layers 99 --flash-attn`;
  const res = parseEngineCliCommand(cmd, { engine: 'strata' });
  assert.equal(res.patch.binPath, 'D:\\Strata\\strata.exe');
  assert.equal(res.patch.modelsDir, 'D:\\Models');
  assert.equal(res.patch.selectedModel, 'qwen3.gguf');
  assert.equal(res.patch.port, 8082);
  assert.equal(res.patch.ctxSize, 32768);
  assert.equal(res.patch.extraArgs, '--gpu-layers 99 --flash-attn');
});

test('diagnoseCliCommandPitfalls flags common llama-server CLI mistakes and ignores clean CLI / INI', () => {
  const bad = 'llama-server.exe -m a.gguf --load-on-startup 0 --mmproj-offload true --reasoning --cache-ram 4096';
  const res = parseEngineCliCommand(bad, { engine: 'llama' });
  const codes = res.warnings.map((w) => w.code);
  assert.deepEqual(codes, ['ini_only_flag', 'bool_literal_on_switch', 'bare_reasoning_flag']);

  const clean = 'llama-server.exe -m a.gguf --mmproj-offload --reasoning on --cache-ram 4096';
  assert.deepEqual(diagnoseCliCommandPitfalls(clean, { engine: 'llama', fromIni: false }), []);
  assert.deepEqual(diagnoseCliCommandPitfalls(bad, { engine: 'llama', fromIni: true }), []);
});

test('readModelsPresetIni and writeModelsPresetIni handle .ini safely and reject invalid extensions or null bytes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-ini-io-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const hub = createComputeHub({
    dataDir: tmp,
    systemMonitor: { getSnapshot: async () => ({ gpus: [], cpu: {}, ram: {} }) },
  });
  t.after(async () => { await hub.dispose?.(); });

  const iniPath = path.join(tmp, 'models.ini');
  await hub.writeModelsPresetIni(iniPath, '[demo]\nmodel = a.gguf\nload-on-startup = 0\n');
  const readBack = await hub.readModelsPresetIni(iniPath);
  assert.equal(readBack.path, path.resolve(iniPath));
  assert.match(readBack.content, /load-on-startup = 0/);

  await assert.rejects(() => hub.readModelsPresetIni(path.join(tmp, 'bad.exe')), /\.ini/);
  await assert.rejects(() => hub.writeModelsPresetIni(path.join(tmp, 'bad.exe'), 'x'), /\.ini/);
  await assert.rejects(() => hub.writeModelsPresetIni(iniPath, 'abc\0def'), /空字符/);
});
