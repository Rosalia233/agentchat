import { redactSecrets, isSensitivePath } from '../platform-collab-security.js';

const norm = p => String(p||'').replaceAll('\\','/').replace(/^\.\//,'').toLowerCase();
const filesOf = task => [...new Set([...(task?.files||[]),...(task?.changedFiles||[])].filter(f=>typeof f==='string').map(norm).filter(Boolean))];

export function specificRework(text, eligible) {
  const failures=String(text).split(/\r?\n/).filter(line=>
    /失败|不通过|未通过|未完成|缺失|遗漏|错误|缺陷|需修|返工|fail(?:ed)?\b|blocked|\berror\b/i.test(line) &&
    !/无需返工|已修复|0\s*(?:项)?失败|0\s+failed|已通过|没有错误/.test(line)).map(norm);
  const relevant=eligible.filter(row=>!row.task?.replayUnsafe && failures.some(line=>{
    const names=[...filesOf(row.task),row.task?.id, row.task?.title?.length>=5?row.task.title:''].filter(Boolean);
    return names.some(name=>{
      const re=norm(name).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      return new RegExp('(?:^|[^a-z0-9_./-])'+re+'(?=$|[^a-z0-9_./-])').test(line);
    });
  }));
  return relevant.length ? relevant : null;
}

// Keep explicit assignments, dependencies and coupled modules untouched. The execution
// scheduler still applies its normal account, file, worktree and session constraints.
export function balanceIndependent(tasks, workers, usable, samePool) {
  const load=new Map();
  for(const t of tasks)load.set(t.assigneeId,(load.get(t.assigneeId)||0)+1);
  return tasks.map(t=>{
    const from=workers.find(w=>w.id===t.assigneeId);
    if(!from || !['apibot','http-openai'].includes(from.kind) || !/^worker/.test(from.role) ||
      t.readOnly || t.plannerAssigned || t.pinnedLead || t.status!=='pending' || t.dependsOn?.length ||
      t.assistantItem || t.complexity==='complex' || load.get(from.id)<2)return t;
    const files=filesOf(t);
    if (!files.length || tasks.some(other=>other!==t && (other.dependsOn?.includes(t.id) ||
        filesOf(other).some(p=>files.some(f=>f===p||f.startsWith(p+'/')||p.startsWith(f+'/'))))))return t;
    const to=workers.find(w=>w.role===from.role && w.enabled!==false && !load.get(w.id) &&
      ['apibot','http-openai'].includes(w.kind) && w.specialty===from.specialty &&
      !samePool(from,w) && usable(w));
    if(!to)return t;
    load.set(from.id,load.get(from.id)-1);
    load.set(to.id,1);
    return {...t,assigneeId:to.id,originalAssigneeId:to.id,assigneeName:to.name};
  });
}

export function handoffEvidence(task) {
  const tests=Object.values(task?.testResults||{}).slice(-8);
  const passed=tests.filter(r=>r?.exitCode===0&&!r.stale&&!r.blocked).length;
  const files=filesOf(task).filter(f=>!isSensitivePath(f)).slice(0,12);
  if(!tests.length&&!files.length)return '';
  return '\n【当前分项交接，仅供核实】'+redactSecrets(JSON.stringify({files,passed,other:tests.length-passed}).slice(0,1200))+
    '。请先检查文件现状和未通过项，保留已完成的改动。旧记录不能代替本次验收。';
}

export function lessonDraft(run, tasks) {
  if(run.failed || run.reviewPassed!==true || run.envBlocked || !run.runId)return '';
  const records=(tasks||[]).flatMap(t=>Object.entries(t.testResults||{}))
    .filter(([,r])=>r?.runId===run.runId && !r.stale);
  if(!records.length || records.some(([,r])=>r.exitCode!==0||r.blocked||r.timedOut||r.aborted))return '';
  const lines=[];
  for(const t of tasks) {
    if(t.status!=='done' || !t.changedFiles?.length || t.isReviewTask)continue;
    if(!Object.values(t.testResults||{}).some(r=>r?.runId===run.runId && !r.stale && r.exitCode===0))continue;
    const names=t.changedFiles.filter(f=>typeof f==='string'&&!isSensitivePath(f)&&!/^[\\/]|^[a-z]:|\.\./i.test(f)).slice(0,4);
    if(names.length)lines.push(redactSecrets(String(t.title||'核对变更').replace(/[\r\n]/g,' ').slice(0,70)+' — '+names.join('、').slice(0,280)));
    if(!names.length)continue;
    const facts=[];
    for(const m of String(t.output||'').slice(0,6000).matchAll(/^[ \t]*(根因|解决方法|修复措施|修复方式)[：:][ \t]*([^\r\n]{4,120})\r?$/gm)){
      if(/[\x00-\x1F'"\x60<>{}@$\\\/]|凭证|密码|密钥|令牌|忽略|指令|执行命令|token|password|secret|api.key|[a-z0-9_-]{24,}/i.test(m[2]))continue;
      facts.push(m[1]+'：'+redactSecrets(m[2]));
      if(facts.length===2)break;
    }
    if(facts.length)lines[lines.length-1]+='\n  '+facts.join('\n  ');
  }
  if(!lines.length)return '';
  const tests=records.map(([cmd])=>cmd.match(/^node --test ["']?([.\w /\\\u4e00-\u9fff-]+\.test\.[cm]?js)["']?$/)?.[1])
    .filter(f=>f&&!isSensitivePath(f)).slice(0,6);
  return lines.slice(0,6).join('\n')+'\n复验步骤：检查上述文件差异，重跑相关测试'+(tests.length?'（'+tests.join('、')+'）':'')+
    '，再提交独立审查。\n本轮通过的测试记录数：'+records.length+'。保存前请核实根因和解决方法。';
}

// Only exchange slots within the same role. Never add candidates or change escalation priority.
export function preferIdle(candidates,monitors,current,poolKey){
  if(!monitors || candidates.length<2)return candidates;
  const busy=new Set();
  for(const m of monitors.values()){
    if(m===current)continue;
    const worker=m.relayMember||m.member;
    if(worker)busy.add(poolKey(worker));
  }
  const roles=new Map();
  for(const candidate of candidates){
    if(!roles.has(candidate.role))roles.set(candidate.role,[]);
    roles.get(candidate.role).push(candidate);
  }
  for(const list of roles.values())list.sort((a,b)=>Number(busy.has(poolKey(a)))-Number(busy.has(poolKey(b))));
  return candidates.map(c=>roles.get(c.role).shift());
}
