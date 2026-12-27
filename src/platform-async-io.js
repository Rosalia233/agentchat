import fs from 'node:fs/promises';

// Timing out a native statfs does not cancel it. Share outstanding work even
// after a caller times out, so a disconnected drive cannot flood libuv.
const volumes = new Map();
export async function within(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([promise,new Promise(resolve=>{
      timer=setTimeout(resolve,ms,fallback);
    })]);
  } finally { clearTimeout(timer); }
}

export function volumeStats(root, timeoutMs=600) {
  let pending = volumes.get(root);
  if (!pending) {
    pending = Promise.resolve().then(()=>fs.statfs(root)).catch(()=>null)
      .finally(()=>volumes.delete(root));
    volumes.set(root,pending);
  }
  return within(pending,timeoutMs,null);
}

export async function windowsDrives(first='C') {
  const start=first.charCodeAt(0);
  const roots=Array.from({length:91-start},(_,i)=>String.fromCharCode(start+i)+':\\');
  const found=await Promise.all(roots.map(async root=>{
    const stat=await volumeStats(root);
    if (!stat || !(stat.blocks>0)) return null;
    const free=Number(stat.bavail)*Number(stat.bsize);
    const total=Number(stat.blocks)*Number(stat.bsize);
    if (!Number.isFinite(free) || !Number.isFinite(total) || total<=0) return null;
    return {root, free, total, isSystemDrive:/^c:/i.test(root)};
  }));
  return found.filter(Boolean);
}
