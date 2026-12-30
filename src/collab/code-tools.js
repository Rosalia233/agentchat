import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { redactSecrets } from '../platform-collab-security.js';

// Plan against a single original snapshot. Edits cannot target text created by earlier edits.
export function planEdits(source, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 24 || source.length > 4*1024*1024)
    throw Error('一次请提交 1 至 24 处替换，源文件不超过 4 MB。');
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const normalize = value => value.replace(/\r?\n/g, eol);
  const pieces = edits.map((item,i) => {
    if (!item || typeof item.target !== 'string' || !item.target || typeof item.replacement !== 'string')
      throw Error('第 '+(i+1)+' 处缺少原文或新内容，文件未修改。');
    const target = normalize(item.target);
    const start = source.indexOf(target);
    if (start < 0 || source.indexOf(target,start+1) !== -1)
      throw Error('第 '+(i+1)+' 处未唯一匹配，请补充上下文。文件未修改。');
    return { start, end:start+target.length, text:normalize(item.replacement) };
  }).sort((a,b)=>a.start-b.start);
  let prev=0, result='';
  for (const edit of pieces) {
    if (edit.start < prev) throw Error('替换范围重叠，文件未修改。');
    result += source.slice(prev, edit.start) + edit.text;
    prev=edit.end;
  }
  return result+source.slice(prev);
}

export async function gitDiff(root, file, offset, signal) {
  const rel=path.relative(root,file).replaceAll('\\','/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel) || rel.split('/').some(p=>p.toLowerCase()==='.git'))
    throw Error('请选择工作区内的具体文件。');
  const stat=await fs.lstat(file).catch(e=>{ if (e.code!=='ENOENT') throw e; });
  if (stat && !stat.isFile()) throw Error('请指定单个文件。');
  const run=async args=>{
    const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_NOSYSTEM:'1'};
    for (const name of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG_COUNT|EXTERNAL_DIFF|CONFIG_PARAMETERS)$/i.test(name)) delete env[name];
    try {
      return (await promisify(execFile)('git',['--no-pager','--literal-pathspecs','-c','core.fsmonitor=false',...args],
        {cwd:root,signal,env,timeout:8000,maxBuffer:4*1024*1024,windowsHide:true})).stdout;
    } catch {
      signal?.throwIfAborted();
      throw Error('Git 无法完成对比，请检查仓库、HEAD 和文件大小（差异上限 4 MB）。');
    }
  };
  const top=(await run(['rev-parse','--show-toplevel'])).trim();
  if (await fs.realpath(top)!==await fs.realpath(root)) throw Error('请绑定 Git 仓库根目录。');
  const diff=await run(['diff','--no-color','--no-ext-diff','--no-textconv','HEAD','--',rel]);
  if (!diff) {
    const tracked=await run(['ls-files','--',rel]);
    return tracked ? '与 HEAD 相同。' : '文件未跟踪或不存在，请用 read_file 核实。';
  }
  const clean=redactSecrets(diff);
  const start=Math.max(0,Math.trunc(Number(offset)||0));
  const next=start+10000;
  return JSON.stringify({offset:start,next:next<clean.length?next:null,diff:clean.slice(start,next)});
}

export async function definitions(file,symbol,signal,scope) {
  if (!/^[\p{L}_$][\p{L}\p{N}_$]{0,79}$/u.test(symbol||'')) throw Error('请传单个标识符。');
  const st=await fs.stat(file);
  if (!st.isFile() || st.size>4*1024*1024) throw Error('请选择 4 MB 内的源文件。');
  const source=await fs.readFile(file,{encoding:'utf8',signal});
  const exp=/^\s*(?:(?:export|default|declare|async|static|public|private|protected|pub|abstract|final|override)\s+)*(?:(?:function\s*\*?|class|interface|type|enum|def|fn|func|struct|const|let|var)\s*|(?:get|set)\s+)([\p{L}_$][\p{L}\p{N}_$]*)/u;
  const hits=[];
  let line=0;
  for (const raw of source.split('\n')) {
    line++;
    const match=exp.exec(raw.slice(0,1024));
    if (match?.[1]!==symbol) continue;
    hits.push({line,column:match[0].length-symbol.length+1,source:redactSecrets(raw.trim().slice(0,180))});
    if (hits.length===40) break;
  }
  if(!hits.length && scope && /\.[mc]?[jt]sx?$/i.test(file)){
    // Follow only one direct, static named import. Never evaluate project code.
    for(const raw of source.slice(0,128*1024).split('\n')){
      const imp=/^\s*import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"](\.{1,2}\/[^'":\\?#]+)['"]/.exec(raw.slice(0,2048));
      if(!imp)continue;
      const names=imp[1].split(',').map(v=>v.trim().split(/\s+as\s+/));
      const pair=names.find(([name,alias])=>(alias||name)===symbol);
      if(!pair)continue;
      const base=path.resolve(path.dirname(file),imp[2]);
      const suffixes=/\.[mc]?[jt]sx?$/.test(base)?['']:['.js','.mjs','.ts','.tsx','.jsx','/index.js','/index.ts'];
      for(const suffix of suffixes){
        signal?.throwIfAborted();
        try {
          const target=scope.resolve(base+suffix);
          const expected=path.join(await fs.realpath(scope.root),path.relative(scope.root,target));
          if(path.relative(expected,await fs.realpath(target)) || !(await fs.stat(target)).isFile())continue;
          const data=JSON.parse(await definitions(target,pair[0],signal));
          const rel=path.relative(scope.root,target).replaceAll('\\','/');
          for(const h of data.matches)hits.push({...h,path:rel,importedAs:symbol});
          break;
        }catch(e){if(e.name==='AbortError')throw e;}
      }
      break;
    }
  }
  return JSON.stringify({matches:hits,note:'按声明文本匹配，不含动态绑定。请按行号核实。'});
}
