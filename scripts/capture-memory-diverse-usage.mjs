import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
const out='scripts/phase1-diverse-usage-snapshot.json';
let previous=null;
while(true){
 const report=JSON.parse(fs.readFileSync('scripts/phase1-diverse-results.json'));
 const name=fs.readdirSync(os.tmpdir()).filter(n=>n.startsWith('memory-diverse-live-')).at(-1);
 if(name){const root=path.join(os.tmpdir(),name);const snapshot={at:new Date().toISOString(),profiles:[]};
  for(const d of fs.readdirSync(root)){const dir=path.join(root,d,'apibots');if(!fs.existsSync(dir))continue;
   for(const id of fs.readdirSync(dir).filter(n=>n.startsWith('ab_'))){const file=path.join(dir,id,'latency.jsonl');if(!fs.existsSync(file))continue;
    try{const rows=fs.readFileSync(file,'utf8').trim().split(/\r?\n/).map(JSON.parse);snapshot.profiles.push({fixture:d,rows:rows.map(r=>({kind:r.kind,at:r.at,promptTokens:r.promptTokens,completionTokens:r.completionTokens,cachedTokens:r.cachedTokens,totalMs:r.totalMs,firstTokenMs:r.firstTokenMs}))});}catch{}
   }
  }
  if(snapshot.profiles.length){fs.writeFileSync(out,JSON.stringify(snapshot,null,2));previous=snapshot;}
 }
 if(report.finishedAt){console.log(JSON.stringify({captured:true,rows:report.rows.length,fixtures:previous?.profiles.length}));break;}
 await new Promise(r=>setTimeout(r,5000));
}
