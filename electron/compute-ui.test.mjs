import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const edge = ['ProgramFiles(x86)', 'ProgramFiles'].map(k =>
  path.join(process.env[k] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(p => fs.existsSync(p));
const ui = new URL('../platform-ui/', import.meta.url);

function exercise() {
  const root = document.getElementById('workspace-compute');
  let shell, calls = 0, saves = 0, confirmed = false, bridgeReads = 0;
  const overview = {
    profile: 'balanced', hardware: { gpus: [{ index: 1, name: '演练显卡', memTotalMB: 8192, memUsedMB: 1024, powerLimitW: 120, tempC: 38 }] },
    gpuPowerRanges: { 1: { minW: 70, maxW: 190, limitW: 120, defaultW: 140 } },
    engines: {}, profiles: [], logs: [],
  };
  const checks = {};
  window.AiryShell = { register(_, instance) { shell = instance; } };
  window.AgentChatDesktop = { collabBridge: async () => ({ baseUrl: 'http://127.0.0.1:1', token: String(++bridgeReads) }) };
  window.fetch = async (url, options) => {
    calls++;
    if (calls === 1) return Response.json({}, { status: 401 });
    if (url.endsWith('/power-limit')) {
      const data = JSON.parse(options.body);
      if (data.confirmed === true && data.gpuIndex === 1 && data.watts === 125) saves++;
    }
    return Response.json({ ok: true, overview });
  };
  window.confirm = () => confirmed;
  const wait = () => new Promise(r => setTimeout(r, 50));
  window.run = async () => {
    shell.mount(root);
    shell.show(root);
    await wait();
    checks.auth = bridgeReads === 2 && calls === 2;
    const slider = root.querySelector('[data-ch-pl-slider]');
    slider.value = 125;
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    checks.draft = saves === 0;
    root.querySelector('[data-ch-pl-apply]').click();
    await wait();
    checks.cancel = saves === 0;
    confirmed = true;
    root.querySelector('[data-ch-pl-apply]').click();
    await wait();
    checks.apply = saves === 1;
    const shellEl = root.querySelector('.ch-shell');
    checks.width = shellEl.scrollWidth <= shellEl.clientWidth + 1;
    shellEl.scrollTop = 50;
    const oldY = shellEl.scrollTop;
    await window.AgentChatComputeHub.refresh();
    checks.scroll = oldY > 0 && root.querySelector('.ch-shell').scrollTop === oldY;
    root.querySelector('[data-ch-tab="engines"]').click();
    await wait();
    const input = root.querySelector('#ch-lc-dir');
    input.value = '盘符 中文 长目录';
    input.focus();
    await window.AgentChatComputeHub.refresh();
    checks.focus = input.isConnected && document.activeElement === input;
    input.blur();
    await window.AgentChatComputeHub.refresh();
    checks.draftAfterBlur = input.isConnected && input.value === '盘符 中文 长目录';
    shell.hide();
    const prior = calls;
    await window.AgentChatComputeHub.refresh();
    checks.hide = calls === prior;
    document.body.dataset.result = JSON.stringify(Object.keys(checks).filter(k => !checks[k]));
  };
}

for (const [width, theme] of [[360, 'light'], [1280, 'dark']]) {
  test('Edge ' + width + 'px ' + theme + ' 401 自愈、功耗确认、输入焦点和滚动', { skip: !edge }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-edge-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
    for (const name of ['compute-hub.css', 'compute-hub.js']) {
      fs.copyFileSync(new URL(name, ui), path.join(dir, name));
    }
    const html = path.join(dir, 'index.html');
    fs.writeFileSync(html, '<!doctype html><html data-theme="' + theme + '"><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; img-src data:">' +
      '<link rel="stylesheet" href="compute-hub.css"><style>*{box-sizing:border-box}body{margin:0}#workspace-compute{width:' + width + 'px;height:440px}</style>' +
      '<body><section id="workspace-compute"></section><script>(' + exercise.toString() +
      ')();</script><script src="compute-hub.js"></script><script>run().catch(e=>document.body.dataset.result=JSON.stringify([e.name,e.stack.split("\\n")[1]?.match(/:\\d+:\\d+/)?.[0]]));</script></body></html>');
    const result = spawnSync(edge, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions',
      '--disable-gpu', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + path.join(dir, 'profile'), '--window-size=' + width + ',720',
      '--virtual-time-budget=1600', '--dump-dom', html], { encoding: 'utf8', windowsHide: true, timeout: 25000, maxBuffer: 4194304 });
    assert.equal(result.status, 0);
    const output = result.stdout.match(/data-result="([^"]*)"/)?.[1]?.replaceAll('&quot;', '"');
    assert.equal(output, '[]');
  });
}