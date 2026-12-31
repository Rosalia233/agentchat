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
  let shell, forced = 0, created = 0, calls = 0, saves = 0, confirmed = false, bridgeReads = 0;
  const overview = {
    profile: 'balanced', hardware: { gpus: [{ index: 1, name: '演练显卡', memTotalMB: 8192, memUsedMB: 1024, powerLimitW: 120, tempC: 38 }] },
    gpuPowerRanges: { 1: { minW: 70, maxW: 190, limitW: 120, defaultW: 140 } },
    engines: {}, profiles: [], logs: [], scanning:true, gpuProcesses:[{name:'测试进程',category:'other',vramMB:128,count:1}],
    ggufModels:Array.from({length:24},(_,i)=>({relPath:i?i+'.gguf':'测试.gguf',sizeMB:1})),
  };
  const checks = {};
  window.AiryShell = { register(_, instance) { shell = instance; } };
  window.AgentChatDesktop = { collabBridge: async () => ({ baseUrl: 'http://127.0.0.1:1', token: String(++bridgeReads) }) };
  window.fetch = async (url, options) => {
    calls++;
    if (url.includes('force=1')) forced++;
    if (url.endsWith('/fleet/upsert') && JSON.parse(options.body).selectedModel==='测试.gguf') created++;
    if (calls === 1) return Response.json({}, { status: 401 });
    if (url.endsWith('/compute/config') && options.method==='POST')
      overview.visionHelperOnDemand=JSON.parse(options.body).visionHelperOnDemand;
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
    checks.auth = bridgeReads === 2 && calls === 2 && forced===0;
    checks.scanning = root.innerText.includes('扫描中');
    overview.scanning=false;
    root.querySelector('#ch-refresh-btn').click();
    await wait();
    checks.manual = forced===1 && !root.innerText.includes('扫描中');
    const processDetails = () => root.querySelector('.ch-proc-grid').closest('details');
    processDetails().querySelector('summary').click();
    for (let i=0;i<3;i++) {
      overview.gpuProcesses[0].name='进程'+i;
      await window.AgentChatComputeHub.refresh();
    }
    checks.processOpen=processDetails().open && processDetails().innerText.includes('进程2');
    processDetails().querySelector('summary').click();
    overview.gpuProcesses[0].vramMB++;
    await window.AgentChatComputeHub.refresh();
    checks.processClosed=!processDetails().open;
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
    root.scrollTop = 50;
    const oldY = root.scrollTop;
    await window.AgentChatComputeHub.refresh();
    checks.scroll = oldY > 0 && root.scrollTop === oldY && forced===1 && shellEl.scrollTop===0;
    const width=shellEl.clientWidth;
    root.querySelector('[data-ch-tab="fleet"]').click();
    const rules=root.querySelector('details[data-ux-pref="compute.guards"]');
    checks.fleet=rules && !rules.open && !!rules.querySelector('#ch-vp-minfree') && !root.querySelector('[data-ch-fl-quick-add]');
    checks.fixed=root.querySelector('.ch-shell').clientWidth===width && root.scrollTop===0;
    const demand=()=>root.querySelector('#ch-vision-demand');
    checks.demandDefault=demand()?.getAttribute('aria-pressed')==='true';
    rules.open=true;
    demand().click();
    await wait();
    checks.demandOff=overview.visionHelperOnDemand===false && demand()?.getAttribute('aria-pressed')==='false';
    demand().click();
    await wait();
    checks.demandOn=overview.visionHelperOnDemand===true && demand()?.getAttribute('aria-pressed')==='true';
    root.querySelector('[data-ch-tab="engines"]').click();
    await wait();
    const pool=()=>root.querySelector('.ch-fleet-pool');
    pool().scrollTop=80;
    const poolY=pool().scrollTop;
    for(let i=0;i<3;i++){
      overview.hardware.gpus[0].tempC++;
      overview.ggufModels[2].relPath='更新'+i+'.gguf';
      await window.AgentChatComputeHub.refresh();
    }
    checks.innerScroll=poolY>0 && pool().scrollTop===poolY && pool().innerText.includes('更新2.gguf');
    const add=root.querySelector('[data-ch-fl-quick-add]');
    checks.library=!!add && !!root.querySelector('#ch-cdir-add') && !!root.querySelector('#ch-storage') && !root.querySelector('#ch-lc-dir') && root.innerText.includes('本地模型商店');
    add.click();
    await wait();
    checks.upsert=created===1;
    root.querySelector('[data-ch-tab="settings"]').click();
    checks.settings=!!root.querySelector('#ch-ee-tts') && !!root.querySelector('#ch-sc-bin') && !root.querySelector('#ch-storage') && root.querySelector('.ch-shell').clientWidth===width;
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