import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {planEdits} from './code-tools.js';
import {isPathBlockedByPeerScope} from './delivery-gate.js';

const change={type:'object',required:['target','replacement'],properties:{target:{type:'string'},replacement:{type:'string'}}};
export const batchTool={type:'function',function:{name:'edit_files',
  description:'一次修改 2 至 8 个已有 UTF-8 文件。files 数组每项为 {path,edits:[{target,replacement}]}。先 dryRun 预检，全部唯一匹配才写入，写入失败尝试回滚。',
  parameters:{type:'object',required:['files','dryRun'],properties:{dryRun:{type:'boolean'},files:{type:'array',items:{
    type:'object',required:['path','edits'],properties:{path:{type:'string'},edits:{type:'array',items:change}}}}}}}};

const key=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
export async function editFiles(args,ctx) {
  const {workspaceDir,resolve,signal,writeGuard,actorName,onBeforeWrite,blockedWritePaths,receipts}=ctx;
  if(typeof args.dryRun!=='boolean'||!Array.isArray(args.files)||args.files.length<2||args.files.length>8)
    throw Error('请提交 2 至 8 个文件并明确 dryRun。');
  const root=await fs.realpath(workspaceDir);
  const rows=[];
  for(const f of args.files){
    signal?.throwIfAborted();
    if(typeof f?.path!=='string'||!f.path.trim()||/[:\0]|(^|[\\/])(?:\.\.|\.git)(?:[\\/]|$)/i.test(f.path)||path.isAbsolute(f.path))
      throw Error('仅能批量修改工作区内的相对路径。');
    const file=resolve(f.path);
    const rel=path.relative(workspaceDir,file);
    if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||key(await fs.realpath(file))!==key(path.join(root,rel)))
      throw Error('不支持跨目录或链接路径。');
    if(rows.some(r=>key(r.file)===key(file)))throw Error('同一路径只能列出一次。');
    if(blockedWritePaths?.length && isPathBlockedByPeerScope(rel,blockedWritePaths,{workspaceDir,absPath:file}).blocked)
      throw Error('并行队友正在负责 '+rel+'，本批未写入。');
    rows.push({file,rel,edits:f.edits});
  }
  rows.sort((a,b)=>key(a.file)<key(b.file)?-1:1);
  const lock=i=>i===rows.length?perform():writeGuard.withFileLock(rows[i].file,()=>lock(i+1));
  async function perform(){
    let total=0;
    for(const r of rows){
      const stat=await fs.lstat(r.file);
      if(!stat.isFile()||stat.nlink!==1||stat.size>1024*1024||!(stat.mode&0o222))throw Error('请选择可写且不超过 1 MB 的普通文件。');
      r.before=await fs.readFile(r.file,{signal});
      const raw=r.before.toString();
      if(raw.includes('\0')||!Buffer.from(raw).equals(r.before))throw Error('不支持二进制或非 UTF-8 文件。');
      r.after=Buffer.from(planEdits(raw,r.edits));
      total+=r.after.length;
      if(total>4*1024*1024||r.after.equals(r.before))throw Error('修改后总量超过 4 MB 或有文件没有实际变化。');
      r.mode=stat.mode&0o777;
    }
    const summary=rows.map(r=>r.rel+' × '+r.edits.length).join('、');
    if(args.dryRun)return '文本预检通过，尚未写入。'+summary;
    if(writeGuard&&!writeGuard.claimBatch)throw Error('当前环境缺少批量写锁。');
    const release=writeGuard?.claimBatch(rows.map(r=>r.file),actorName);
    const staged=new Set(),applied=[];
    const check=async(r,expected)=>{
      if(key(await fs.realpath(r.file))!==key(path.join(root,r.rel))||
        !(await fs.readFile(r.file)).equals(expected))throw Error(r.rel+' 已被其他操作修改');
    };
    try {
      for(const r of rows){
        signal?.throwIfAborted();
        await check(r,r.before);
        r.tmp=path.join(path.dirname(r.file),'.ac-edit-'+randomUUID());
        await fs.writeFile(r.tmp,r.after,{flag:'wx',mode:r.mode});
        staged.add(r.tmp);
        await onBeforeWrite?.(r.file,r.rel);
      }
      for(const r of rows){
        signal?.throwIfAborted();
        await check(r,r.before);
        signal?.throwIfAborted();
        await fs.rename(r.tmp,r.file);
        staged.delete(r.tmp);
        applied.push(r);
      }
      signal?.throwIfAborted();
      for(const r of rows)for(const edit of r.edits)receipts?.write('edit_file',r.rel,edit);
      return '已更新 '+summary;
    } catch(e) {
      const unresolved=[];
      for(const r of applied.reverse()){
        try {
          await check(r,r.after);
          await fs.writeFile(r.tmp,r.before,{flag:'wx',mode:r.mode});
          staged.add(r.tmp);
          await check(r,r.after);
          await fs.rename(r.tmp,r.file);
          staged.delete(r.tmp);
        }catch{unresolved.push(r.rel);}
      }
      if(!unresolved.length)release?.();
      throw Error((unresolved.length?'无法安全回滚，请核对 '+unresolved.join('、'):'本批未生效，已撤回本批写入')+'。'+e.message);
    }finally{
      await Promise.all([...staged].map(p=>fs.unlink(p).catch(()=>{})));
    }
  }
  return writeGuard?lock(0):perform();
}
