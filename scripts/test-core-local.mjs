// Run with ..\runtime\node.exe scripts\test-core-local.mjs from the app repository.
// All fixtures, including the browser profile and the temporary Git repos, stay under evidence/.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const extended = process.argv.includes('--deep');
const tests = [
  "src/comfy-studio/core-regression.test.mjs",
  "src/collab/fleet-cache.test.mjs", "src/collab/art-delivery.test.mjs", "src/platform-collab-expansion.test.mjs",
  "src/comfy-studio/comfy-studio.test.mjs",
  "src/comfy-studio/community-enhancers.test.mjs",
  "src/comfy-studio/creative-collab.test.mjs",
  "src/comfy-studio/device-hub.test.mjs",
  "src/comfy-studio/comic-manager.test.mjs",
  "src/comfy-studio/prompt-polisher.test.mjs",
  "src/comfy-studio/polisher-log.test.mjs",
  "src/platform-collab-dispatch-summary.test.mjs",
  "src/platform-collab-process-tree.test.mjs",
  "src/platform-collab-workflow.test.mjs",
  "src/platform-collab-workspace-files.test.mjs",
  "src/platform-collab-dual-e2e.test.mjs",
  "src/platform-collab-update.test.mjs",
  "electron/compute-ui.test.mjs",
  "electron/platform-desktop-regressions.test.mjs"
];
if (extended) tests.push('electron/dual-continuity.test.mjs','electron/character-frontend.test.mjs','electron/frontend-card-ui.test.mjs','src/local-characters/character-memory.test.mjs','electron/lora-import.test.mjs',
  'electron/mobile-start.test.mjs','electron/mobile-studio-entry.test.mjs','src/desktop-continuity.test.mjs','src/comfy-studio/character-prompt.test.mjs',
  'src/comfy-studio/model-recovery.test.mjs','electron/studio-recovery.test.mjs',
  'src/comfy-studio/fleet-console.test.mjs','src/platform-async-io.test.mjs',
  'src/collab/personal-assistant.test.mjs','src/collab/member-sessions.test.mjs','src/platform-image.test.mjs','src/platform-file-extract.test.mjs','src/comfy-studio/lifecycle-downloader.test.mjs',
  'src/comfy-studio/lora-trainer.test.mjs',
  'electron/workspace-scroll.test.mjs','electron/ui-throughput.test.mjs','src/platform-collab-tools.test.mjs', 'src/collab/long-run.test.mjs', 'src/collab/api-capabilities.test.mjs', 'src/collab/member-probe.test.mjs', 'src/collab/agent-upgrade.test.mjs', 'electron/collab-tools-ui.test.mjs', 'electron/site-ui.test.mjs',
  'src/local-knowledge/knowledge-hub.test.mjs','src/local-knowledge/knowledge-v2.test.mjs',
  'src/local-mcp/model-tools.test.mjs','src/local-automation/mcp-automation.test.mjs',
  'src/local-automation/automation-v2.test.mjs','src/local-characters/character-card.test.mjs');
const out = path.join(root, 'evidence', extended ? 'mobile-studio-recovery' : 'core-local');
fs.mkdirSync(out, { recursive: true });
const temp = fs.mkdtempSync(path.join(out, 'run-'));
const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp,
  GIT_CEILING_DIRECTORIES: temp, QQA_PLATFORM_DATA_DIR: path.join(temp, 'platform'),
  QQA_PLATFORM_AUTO_TUNNEL: '0', AGENTCHAT_TEST_COMFY_DIR: '' };
const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
env[pathKey] = path.dirname(process.execPath) + path.delimiter + (env[pathKey] || '');
for (const key of Object.keys(env)) {
  if (/^(?:NODE_OPTIONS|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE)$/i.test(key) ||
      /(?:API_?KEY|ACCESS_?KEY|TOKEN|BEARER|PASSWORD|SECRET|COOKIE)/i.test(key)) delete env[key];
}

try {
  const result = spawnSync(process.execPath, [
    '--import', './scripts/core-local-only.mjs', '--test', '--test-concurrency=2',
    '--test-reporter=tap', '--test-timeout=90000', ...tests
  ], { cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  // Diagnostics can contain request payloads. Report only counters and known test locations.
  const tap = result.stdout || '';
  const counts = Object.fromEntries([...tap.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo|duration_ms) ([\d.]+)/gm)]
    .map(([, name, amount]) => [name, Number(amount)]));
  const failures = [];
  for (const line of tap.split(/^not ok /m).slice(1)) {
    const location = line.match(/^\s+location: (.+)$/m)?.[1]?.replace(/\\+/g, '/') || '';
    const test = tests.find(file => location.includes(file) || location.includes(path.basename(file)));
    const stackLine = test && line.split('stack:').slice(1).join('').split(path.basename(test))[1]?.match(/^:\d+:\d+/)?.[0];
    failures.push(test ? test + (stackLine || location.match(/:\d+:\d+/)?.[0] || '') : 'case ' + (line.match(/^\d+/)?.[0] || '?'));
  }
  const passed = result.status === 0 && !result.error && counts.tests >= tests.length &&
    counts.pass === counts.tests && ['fail','cancelled','skipped','todo'].every(k => counts[k] === 0);
  const metrics = {};
  if (extended) for (const m of tap.matchAll(/^# (\{.*\})\r?$/gm)) {
    try {
      const row = JSON.parse(m[1]);
      if (Number.isInteger(row.peakBytes)) metrics.endurance = {
        peakBytes:row.peakBytes, heapPeak:Number(row.heapPeak), peakMessages:Number(row.peakMessages)
      };
      if ([360,1280].includes(row.width) && row.pages) {
        const views = {};
        for (const name of ['chat','ai','collab','comfy','compute','memory','cli','knowledge','characters','mcp','automation','scenarios','orientation','guide-chat','guide-collab','guide-comfy','guide-compute','workflow','workbench','modelReady']) {
          const v = row.pages[name];
          if (v) views[name] = {width:Number(v.width), overflow:Math.max(v.overflow,v.body), samples:v.colors.length, contrast:Math.min(...v.colors.map(c=>c[1])), ...(!passed ? {lowContrast:v.colors.filter(c=>c[1]<4.5).map(c=>c.slice(0,2))} : {})};
        }
        metrics[row.width] = views;
        metrics['uiChecks'+row.width] = Object.keys(row.checks || {}).filter(k=>row.checks[k]===true).length;
      }
    } catch {}
  }
  const summary = { passed, ...(extended ? {metrics} : {}), completedAt: new Date().toISOString(), node: process.version,
    files: tests.length, ...counts, failures, exitCode: result.status, error: result.error?.code };
  fs.writeFileSync(path.join(out, 'latest.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(passed ? 'PASS' : 'FAIL', JSON.stringify(summary));
  if (!passed) process.exitCode = 1;
} finally {
  if (path.dirname(temp) === out && path.basename(temp).startsWith('run-')) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
