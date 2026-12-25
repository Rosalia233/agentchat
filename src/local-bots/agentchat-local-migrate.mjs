import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const read = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
export function write(p, x) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p + '.tmp', JSON.stringify(x, null, 2), {mode:0o600});
  fs.renameSync(p + '.tmp', p);
}
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
export function migrate(source, target, name, ownerId) {
  source = fs.realpathSync(source); target = path.resolve(target);
  if (target.toLowerCase().startsWith(source.toLowerCase() + path.sep) || target.toLowerCase() === source.toLowerCase()) throw Error('目标不能位于原数据目录内');
  const cfg = read(path.join(source, 'config.json'));
  const persona = typeof cfg.persona === 'string' ? {roleText:cfg.persona} : cfg.persona;
  if (!persona?.roleText) throw Error('没有人设：' + name);
  const id = 'local_' + hash(source).slice(0,16), dest = path.join(target, 'bots', id);
  const entries = [], rawFiles = [];
  function add(text, origin, scope, at, extra={}) {
    if (!String(text || '').trim()) return;
    entries.push({id:hash(origin+'\n'+text),text:String(text),origin,scope,at:Number(at)||0,...extra});
  }
  function visit(rel) {
    const dir = path.join(source, rel);
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
      if (e.isSymbolicLink() || /^(backups|memory-rollback)$/.test(e.name)) continue;
      const r = path.join(rel,e.name);
      if (e.isDirectory()) { visit(r); continue; }
      if (!/\.json(l)?$/.test(e.name) || /audit\.jsonl$/.test(e.name)) continue;
      const bytes = fs.readFileSync(path.join(source,r));
      const text = bytes.toString('utf8').replace(/^\uFEFF/,'');
      const rows = e.name.endsWith('.jsonl') ? text.split(/\r?\n/).filter(x=>x.trim()).map(x=>JSON.parse(x)) : [JSON.parse(text)];
      rawFiles.push({path:r,sha256:hash(bytes),bytes:bytes.length,data:bytes});
      for (const x of rows) {
        const scope = x.chatKey || r.match(/(?:group|private)_[^\\/]+/)?.[0] || 'owner';
        if (Array.isArray(x.impressions)) x.impressions.forEach((m,i)=>add(m.content,r+'#'+i,scope,m.createdAt,{person:x.name||'',userId:x.userId||'',original:m}));
        else if (Array.isArray(x.cards)) x.cards.forEach((m,i)=>add([m.title,m.detail].filter(Boolean).join('\n'),r+'#'+i,m.chatKey||scope,m.lastTs,{original:m}));
        else if (x.summary || Array.isArray(x.snippets)) add([x.title,x.summary,...(x.snippets||[]).map(s=>(s.who||'')+'：'+s.text)].filter(Boolean).join('\n'),r,scope,x.when,{original:x});
        else if (x.content || x.text || x.note || x.lastQuery) add(x.content||x.text||[x.note,x.lastQuery,...(x.sent||[])].filter(Boolean).join('\n'),r,scope,x.at||x.createdAt,{original:x});
      }
    }
  }
  for (const dir of ['memory','memory-v2','semantic-cards','cross-turn']) visit(dir);
  let previous = null;
  if (fs.existsSync(path.join(dest,'bot.json'))) previous = read(path.join(dest,'bot.json'));
  const old = fs.existsSync(path.join(dest,'memory.json')) ? read(path.join(dest,'memory.json')) : [];
  const seen = new Set(old.map(x=>x.id));
  const merged = [...old,...entries.filter(x=>!seen.has(x.id))];
  // 原文件按内容寻址保留；重复运行不会覆盖历史快照或本地人设。
  for (const f of rawFiles) {
    const p = path.join(dest,'archive',f.sha256+'.'+(f.path.endsWith('.jsonl')?'jsonl':'json'));
    fs.mkdirSync(path.dirname(p),{recursive:true});
    if (!fs.existsSync(p)) fs.writeFileSync(p,f.data,{flag:'wx'});
  }
  const api = cfg.api || {};
  const bot = previous || {id,name,ownerId,persona,customRules:cfg.customRules||'',customPersonas:cfg.customPersonas||{},personaByChat:cfg.personaByChat||{},api:{baseUrl:api.baseUrl,model:api.model,loraId:api.loraId,temperature:api.temperature??0.9,maxTokens:api.maxTokens||600},createdAt:Date.now()};
  // 不复制 provider 密钥、QQ 登录信息、插件和工具权限。
  write(path.join(dest,'bot.json'),bot);
  write(path.join(dest,'memory.json'),merged);
  const report = {version:1,id,name,source,personaChars:persona.roleText.length,entries:merged.length,added:merged.length-old.length,files:rawFiles.map(({data,...f})=>f),at:Date.now()};
  write(path.join(dest,'migration.json'),report);
  return {id,name,personaChars:report.personaChars,entries:merged.length,added:report.added,files:rawFiles.length};
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source,target,name,owner] = process.argv.slice(2);
  if (!source || !target || !owner) throw Error('用法：node agentchat-local-migrate.mjs 原data目录 目标目录 名字 主人账号');
  console.log(JSON.stringify(migrate(source,target,name,owner),null,2));
}
