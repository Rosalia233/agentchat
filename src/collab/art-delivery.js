import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { probeImageDimensions } from '../comfy-studio/studio-manager.js';

const image = /\.(?:png|webp|jpe?g|gif)$/i;
const anchor = /^assets\/anchors\/[^/]+\.(?:png|webp|jpe?g|gif)$/i;
const ledger = /^(?:assets\/anchors\/)?refs\.index\.json$/i;
const inputs = task => [...(Array.isArray(task?.files)?task.files:[]),...(Array.isArray(task?.approvedFiles)?task.approvedFiles:[])].filter(f=>typeof f==='string').map(f=>f.replaceAll('\\','/'));
const output = f => image.test(f) && !anchor.test(f);
const cap = 24 * 1024 * 1024;

// Never follow a workspace alias to a credential or another project's file.
async function readLocal(root, rel, limit) {
  if (!root || !rel || /[:\0*?]/.test(rel) || rel.split(/[\\/]/).some(k=>!k || /^\.\.?$|[. ]$/.test(k) || /^\.git$/i.test(k))) return null;
  let file = await fs.realpath(root);
  const parts = rel.split(/[\\/]/);
  for (const k of parts) {
    file = path.join(file,k);
    const st = await fs.lstat(file);
    if (st.isSymbolicLink()) return null;
  }
  const before = await fs.lstat(file);
  if (!before.isFile() || before.nlink!==1 || before.size>limit || !before.size || await fs.realpath(file)!==file) return null;
  const handle = await fs.open(file,'r');
  try {
    const st = await handle.stat();
    if (st.ino!==before.ino || st.dev!==before.dev || st.size!==before.size || st.nlink!==1 || await fs.realpath(file)!==file) return null;
    const data = Buffer.alloc(st.size);
    let n=0;
    while(n<data.length){
      const {bytesRead}=await handle.read(data,n,data.length-n,n);
      if (!bytesRead) return null;
      n+=bytesRead;
    }
    const end=await handle.stat();
    return st.size===end.size && st.mtimeMs===end.mtimeMs ? data : null;
  } finally { await handle.close(); }
}

function validImage(file, b) {
  if (!b || b.length<32) return false;
  const d=probeImageDimensions(b);
  if (!d || d.width*d.height>64*1024*1024) return false;
  if (/\.png$/i.test(file)) return b.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && b.toString('ascii',12,16)==='IHDR' && b.includes('IDAT') && b.subarray(-12).toString('hex')==='0000000049454e44ae426082';
  if (/\.jpe?g$/i.test(file)) return b.readUInt16BE(0)===0xffd8 && b.readUInt16BE(b.length-2)===0xffd9;
  if (/\.webp$/i.test(file)) return b.toString('ascii',0,4)==='RIFF' && b.toString('ascii',8,12)==='WEBP' && b.readUInt32LE(4)+8===b.length;
  return /\.gif$/i.test(file) && /^GIF8[79]a/.test(b.toString('ascii',0,6)) && b.at(-1)===59;
}

export async function allowPlanAsset(root, rel) {
  try {
    if (anchor.test(rel)) return validImage(rel,await readLocal(root,rel,cap));
    if (!ledger.test(rel)) return false;
    const data=await readLocal(root,rel,256*1024);
    const obj=data && JSON.parse(data.toString('utf8'));
    return !!obj && typeof obj==='object' && Object.keys(obj).length>0;
  } catch { return false; }
}

const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
export async function captureArt(root, task) {
  const files=[...new Set(inputs(task).filter(output))];
  const baseline=new Map();
  if (!root || !files.length || files.length>24) return baseline;
  for (const file of files) {
    try {
      const b=await readLocal(root,file,cap);
      baseline.set(file,b?digest(b):false);
    } catch(err) { baseline.set(file,err.code==='ENOENT'?null:false); }
  }
  return baseline;
}

export async function checkArt(root, baseline) {
  const fresh=[], invalid=[], hashes={};
  for(const [file,prior] of baseline){
    const b=await readLocal(root,file,cap).catch(()=>null);
    if (!validImage(file,b)) { invalid.push(file); continue; }
    const hash=digest(b);
    if(prior!==false && prior!==hash){ fresh.push(file);hashes[file]=hash; }
  }
  return {fresh,invalid,hashes};
}

export function artSidecar(file) {
  return ledger.test(file) || /(?:^|\/)(?:(?:refs?|metadata|manifest|seeds?|prompts?|shots?|images?|artifacts?)[._-][\w.-]*json|(?:verify|check|self[-_]check)[_-](?:image|art|ref|png|output|render|shot|asset)[\w.-]*\.(?:py|[cm]?js))$/i.test(file);
}

export function isArtPlan(t) {
  const files = [...inputs(t), ...(Array.isArray(t?.changedFiles) ? t.changedFiles : []).map(f => String(f).replaceAll('\\','/'))];
  return files.some(output) && files.every(f => image.test(f) || artSidecar(f) || /\.md$/i.test(f));
}

export function artOnly(tasks,commands=[]) {
  if(commands.length || !tasks?.length) return false;
  let delivered=false;
  for(const t of tasks){
    if (!t || t.requiredTests?.length || t.status==='error' || t.deliveryGateViolations?.length) return false;
    if (Object.values(t.testResults || {}).some(r => r && !r.stale && (r.timedOut || r.blocked || r.exitCode !== 0))) return false;
    const changed=Array.isArray(t?.changedFiles)?t.changedFiles:[];
    if(t?.readOnly && !changed.length)continue;
    if (!isArtPlan(t) || !inputs(t).some(f => output(f) && /^[a-f0-9]{64}$/.test(t.artHashes?.[f]))) return false;
    delivered=true;
  }
  return delivered;
}

export function routeArtReviews(tasks, reviewers) {
  const writing=tasks.filter(t=>!t.readOnly);
  const artists=new Set(writing.map(t=>t.assigneeId));
  const reviewer=reviewers.find(m=>m.enabled!==false && !artists.has(m.id));
  for(const t of tasks){
    if(!t.readOnly || t.status==='done')continue;
    const text=(t.title||'')+' '+(t.instruction||'');
    if(!/审图|图审|審圖|图像验收|图片验收|审稿|终审|对比审查|验收|驗收|image review/i.test(text))continue;
    if(inputs(t).some(f => !image.test(f) && !artSidecar(f) && !/\.md$/i.test(f))) continue;
    if(!inputs(t).some(output) && !/审图|图审|審圖|图片|图像|画面|画稿|像素|image review/i.test(text) && !writing.some(w=>inputs(w).some(output)))continue;
    // Mark it even if nobody is eligible so an artist cannot approve their own output.
    t.artReview = true;
    if (reviewer) Object.assign(t,{assigneeId:reviewer.id,assigneeName:reviewer.name,plannerAssigned:true});
  }
}

export async function readReviewImages(root,tasks,limit){
  const expected = Object.create(null);
  for (const task of tasks) {
    for (const [file,hash] of Object.entries(task?.artHashes || {})) {
      if (!inputs(task).includes(file) || !output(file)) throw new Error('审图文件不在任务清单中。');
      expected[file] = hash;
    }
  }
  const result=[];
  for(const [file,hash] of Object.entries(expected)){
    if(result.length>=6) throw new Error('本轮审图超过 6 张，请分批验收。');
    const data=await readLocal(root,file,Math.min(limit,cap)).catch(()=>null);
    if(!validImage(file,data) || digest(data)!==hash) throw new Error('成品已变化、丢失或超出附件限额，请重新验收。');
    result.push({name:path.basename(file),data:data.toString('base64')});
    limit-=data.length;
  }
  return result;
}

export function withArtReviewPrompt(prompt, files) {
  const note = '请逐张核对附件与原始要求，指出可见细节。看不到图不得通过。' +
    (files.length ? '本轮成品：' + files.map(f => f.name).join('、') : '请核对原始附件。');
  if (typeof prompt === 'string') return prompt + '\n' + note;
  return {...prompt, fixedBlocks:[...(prompt?.fixedBlocks || []),note]};
}
