import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

let busy = false;

// Only the trusted measurement script runs. No project JS, URLs or user profile.
function measure(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const allowed = new Set('style main header footer nav aside article section div span p h1 h2 h3 h4 h5 h6 a b i strong em br label form fieldset legend button input textarea select option ul ol li details summary table thead tbody th td tr pre code img'.split(' '));
  for (const el of template.content.querySelectorAll('*')) {
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !allowed.has(el.localName)) {
      el.remove();
      continue;
    }
    for (const attr of el.getAttributeNames()) {
      if (!/^(class|style|id|open|type|width|height|placeholder|hidden|disabled|dir|lang)$/.test(attr)) el.removeAttribute(attr);
    }
  }
  const result = [360,1280].map(width => {
    const frame = document.createElement('iframe');
    frame.width = width;
    frame.height = 800;
    frame.setAttribute('sandbox','allow-same-origin');
    document.body.append(frame);
    const doc = frame.contentDocument;
    doc.body.append(template.content.cloneNode(true));
    const overflow = Math.max(0,doc.documentElement.scrollWidth-doc.documentElement.clientWidth);
    const examples = [];
    for (const el of doc.querySelectorAll('*')) {
      const rect = el.getBoundingClientRect();
      if (rect.width && (rect.right > width + 1 || rect.left < -1)) {
        examples.push(el.localName + (el.id ? '#' + el.id : '.' + el.className).slice(0,60));
        if (examples.length >= 5) break;
      }
    }
    frame.remove();
    return {width,overflow,examples};
  });
  document.body.textContent = encodeURIComponent(JSON.stringify(result));
}

export async function checkLayout(file, signal) {
  if (busy) return '错误：正在检查其他页面，请稍后重试。';
  busy = true;
  let dir;
  try {
    signal?.throwIfAborted();
    let edge;
    for (const key of ['ProgramFiles(x86)','ProgramFiles']) {
      if (!process.env[key] || !path.isAbsolute(process.env[key])) continue;
      const exe = path.join(process.env[key],'Microsoft','Edge','Application','msedge.exe');
      if ((await fs.stat(exe).catch(()=>null))?.isFile()) { edge = exe; break; }
    }
    if (!edge) return '错误：未发现 Microsoft Edge，请先安装或改用项目的 UI 测试。';
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 512 * 1024 || !/\.html?$/i.test(file)) return '错误：请选择 512 KB 内的静态 HTML。';
    const html = await fs.readFile(file,{encoding:'utf8',signal});
    const nonce = randomUUID();
    dir = await fs.mkdtemp(path.join(os.tmpdir(),'ac-layout-'));
    const host = path.join(dir,'host.html');
    const policy = "default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'unsafe-inline'; frame-src about:; base-uri 'none'; form-action 'none'";
    await fs.writeFile(host,'<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="'+policy+
      '"><body><script nonce="'+nonce+'">('+measure.toString()+')('+JSON.stringify(html).replaceAll('<','\\u003c')+')</script>');
    const { stdout } = await promisify(execFile)(edge,['--headless=new','--disable-extensions','--disable-background-networking',
      '--disable-sync','--disable-component-update','--no-first-run','--no-default-browser-check','--disable-gpu',
      '--host-resolver-rules=MAP * ~NOTFOUND','--user-data-dir='+path.join(dir,'profile'),'--dump-dom',pathToFileURL(host).href],
      {signal,timeout:30000,maxBuffer:1024*1024,windowsHide:true});
    const body = stdout.match(/<body>([^<]+)<\/body>/i)?.[1];
    return '静态布局实测，仅内联样式，不含脚本或外部资源。overflow 为横向溢出像素，examples 是候选越界元素。\n'+JSON.stringify(JSON.parse(decodeURIComponent(body)));
  } catch {
    return '错误：布局检查未完成，请检查 Edge、页面大小或重试。';
  } finally {
    if (dir) await fs.rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200}).catch(()=>{});
    busy = false;
  }
}
