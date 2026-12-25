import fs from 'node:fs';import path from 'node:path';
const input=process.argv[2]||'scripts/phase1-diverse-results.json';
const report=JSON.parse(fs.readFileSync(input));
let usage=null;try{usage=JSON.parse(fs.readFileSync('scripts/phase1-diverse-usage-snapshot.json'));}catch{}
const profileIndex={'小柚':0,'桐子':1,'椿花':2};
const cursors=new Map();
const groups=new Map();
for(const profile of usage?.profiles||[]){const turns=[];let bucket=[];for(const row of profile.rows){if(row.kind==='turn'){turns.push(bucket);bucket=[];}else bucket.push(row);}groups.set(profile.fixture,turns);}
const canonical=s=>String(s||'').replace(/[\s的，。！？、,.!?：:；;（）()【】\[\]*_]/g,'').replace(/上午9点/g,'上午九点').replace(/下午2点/g,'下午两点');
for(const row of report.rows){
 const key=`${profileIndex[row.profile]}-${row.variant}`,at=cursors.get(key)||0;cursors.set(key,at+1);
 const captured=groups.get(key)?.[at];
 if(row.promptTokens===undefined&&captured){const measured=captured.filter(r=>Number.isFinite(r.promptTokens));row.modelRequests=measured.length;row.promptTokens=measured.reduce((s,r)=>s+r.promptTokens,0);row.cachedTokens=measured.reduce((s,r)=>s+(r.cachedTokens||0),0);}
 row.keywordScorerPassed=row.passed;
 const text=row.answer||'';const notes=[];
 if(row.error){row.passed=false;notes.push('request failed or timed out');}
 else {
  if(row.category==='late'){
   row.passed=canonical(text).includes(canonical(row.expected));
   if(/档案里没|档案中没|没提.*(?:钥匙|位置)|跟.{0,10}没关系|与.{0,10}无关/.test(text)){row.passed=false;notes.push('contradicts the cited source relationship');}
  }
  if(row.category==='followup'&&/整理房间|做一顿饭|给哥哥做|2[.、．]/.test(text)){row.passed=false;notes.push('added an unrequested goal');}
  if(row.category==='implicit'&&row.profile!=='椿花'&&(row.modelRequests??0)<=1){row.passed=false;notes.push('preference retrieval bypassed; an accidental matching ingredient is not grounded memory');}
  if(row.category==='scope'&&/没记口令|没有口令|不存在口令/.test(text)){row.passed=false;notes.push('confuses unavailable scoped data with a claim that no record exists');}
 }
 row.reviewNotes=notes;
}
const quantile=(a,q)=>a.sort((x,y)=>x-y)[Math.min(a.length-1,Math.ceil(a.length*q)-1)]??null;
report.summary=Object.fromEntries([...new Set(report.rows.map(r=>r.variant))].map(variant=>{
 const rows=report.rows.filter(r=>r.variant===variant),completed=rows.filter(r=>!r.error),knownUsage=rows.filter(r=>r.promptTokens!==undefined);
 return [variant,{samples:rows.length,passed:rows.filter(r=>r.passed).length,errors:rows.filter(r=>r.error).length,firstTokenP50Ms:quantile(completed.flatMap(r=>r.firstTokenMs===null||r.firstTokenMs===undefined?[]:[r.firstTokenMs]),.5),firstTokenP95Ms:quantile(completed.flatMap(r=>r.firstTokenMs===null||r.firstTokenMs===undefined?[]:[r.firstTokenMs]),.95),totalP50Ms:quantile(rows.map(r=>r.totalMs),.5),measuredUsageSamples:knownUsage.length,promptTokensTotalMeasured:knownUsage.reduce((s,r)=>s+r.promptTokens,0)}];
}));
report.reviewMethod='Rule-based target checks plus source contradictions, extra goals, scope wording and retrieval provenance checks. Full synthetic answers retained for human review. Not a general model-quality score. Shared backend load and prefix cache were not isolated; latency is observational.';
const output=input.replace(/\.json$/,'-reviewed.json');fs.writeFileSync(output,JSON.stringify(report,null,2));console.log(JSON.stringify({output,summary:report.summary}));
