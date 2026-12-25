const distribution = /(?:发给|发到|发在|发群|公布|公开|共享|对外|给大家|给所有人)/u;
const draft = /(?:拟|起草|帮我写|做一[页份张]|草稿|说明|通知)/u;
const delegate = /(?:替我|帮我跑|代我|代办|委托|让.{1,15}(?:办理|代交|签字|提交|跑一趟))/u;
const constraintQuestion = /(?:行吗|能不能|可不可以|可以吗|合适吗|行不行|怎么样|可以不|合不合适)/u;
const pastPolicy = /(?:各人各谈|分别沟通|单独沟通|不摆到台面上|不公开|不得公开|不能公开|不对外|仅限内部|只在内部|不得转发|禁止转发|不能发群|一对一沟通)/u;
const personalStep = /(?:本人|亲自|现场|当面).{0,8}(?:签字|签名|签收|办理|确认|签署)|(?:不得|不能|不可).{0,8}(?:代理|代办|代签|代领)/u;
const delegationChange = /(?:改成|改为|现在|以后|已).{0,8}(?<![不未没])(?:可以|允许|可由).{0,8}(?:代办|代签|代领|委托)|(?:不用|无需|不(?:再)?需要|不必).{0,10}(?:本人|亲自|签字|签名|签署)/u;
const distributionChange = /(?:改成|改为|现在|以后|已).{0,8}(?<![不未没])(?:可以|允许).{0,8}(?:公开|对外|公布|发群|转发)/u;
const historicalOnly = /(?:过去|原先|原来|以前).{0,24}(?:但现在|后来改|已经改)|(?:以后|下次|现在).{0,8}(?:不用|不再)/u;
const unresolved = /(?:可能|或许|没确认|不确定|还没定|待确认|不清楚|我猜|是不是|要不要|吗[？?])/u;
const clockBound = /(?<!之前)(?:本周|今天|明天|这次|这回|这季度|下周|上次|本月|这个季度)/u;
const sensitive = /(?:薪酬|薪资|工资|报酬|薪水|待遇|绩效)/u;
const narrowSubject = /(?:工资|薪酬|薪资|薪水|待遇|绩效|合同|房租|租金|发票|费用|押金|单据|交接|档案|设备|证件|名单|报告|报价|会议纪要|值班|门禁|联系方式|住址|报价单)/gu;

function actionScope(text) {
  const mode = distribution.test(text) && draft.test(text) ? 'distribution'
    : delegate.test(text) && constraintQuestion.test(text) ? 'delegation' : null;
  if (!mode) return null;
  const subjects = [...new Set(text.match(narrowSubject) || [])];
  if (!subjects.length) return null;
  if (mode === 'distribution' && sensitive.test(text)) subjects.push('工资','薪酬','薪资','薪水');
  return {mode, subjects:[...new Set(subjects)]};
}

function clauseFromOwner(text, scope, isManual) {
  if (!isManual && !/^主人说[:：]/u.test(text)) return null;
  const rule = scope.mode === 'distribution' ? pastPolicy : personalStep;
  const change = scope.mode === 'distribution' ? distributionChange : delegationChange;
  const sentences = text.replace(/^主人说[:：]\s*/u,'').split(/[。！？\n]/u);
  for (const sentence of sentences) {
    if (!scope.subjects.some(subject=>sentence.includes(subject)) || unresolved.test(sentence)) continue;
    if (change.test(sentence)) return {withdrawn:true};
    if (!rule.test(sentence) || historicalOnly.test(sentence)) continue;
    if (scope.mode === 'delegation') {
      const part=sentence.split(/[，,；;]/u).find(clause=>scope.subjects.some(subject=>clause.includes(subject))&&rule.test(clause));
      if (part && part.length<=100) return {text:part.trim(), verifyCurrent:clockBound.test(part)};
    } else {
      // Keep just the publishing restriction. An old sentence may also contain private amounts or names.
      const clauses=sentence.split(/[，,；;]/u).map(x=>x.trim());
      const matched=clauses.flatMap(clause=>[...clause.matchAll(new RegExp(pastPolicy.source,'gu'))].map(match=>match[0]));
      if (matched.length) return {text:[...new Set(matched)].join('，'), verifyCurrent:clockBound.test(sentence)};
    }
  }
  return null;
}

export function findActionConstraint(getStore, ctx, text, now = Date.now()) {
  if (ctx.chatId !== 'owner-private' || typeof text !== 'string' || text.length > 500
      || /只(?:用|看|按|参考).{0,8}(?:这一条|这份材料|当前消息)|(?:别|不要|不用)查(?:旧|历史|记忆)/u.test(text)) return null;
  const scope=actionScope(text);
  if (!scope) return null;
  const store=getStore();
  const terms=scope.mode==='distribution'?'内部 不公开 不对外 各人各谈 不摆台面': '本人 亲自 签字 签收 代办 改成';
  const {cards}=store.search(`${scope.subjects.join(' ')} ${terms}`,ctx,{limit:24,ranking:'bm25'});
  const visible=cards.filter(card=>!card.inference_pending && (card.owner_quote||card.record_author==='owner')
    && !['archived','superseded','resolved'].includes(card.status) && card.task_state!=='RESOLVED'
    && !(card.valid_from!==null&&card.valid_from>now) && !(card.valid_to!==null&&card.valid_to<=now));
  for (const card of visible.sort((a,b)=>(b.event_at||0)-(a.event_at||0))) {
    if (!scope.subjects.some(subject=>card.summary.includes(subject))) continue;
    let page;
    try { page=store.read(card.id,ctx,{offset:0,limit:1200,trackUsage:false}); } catch { continue; }
    if (!page.text || page.detail_unavailable || page.card.latest_correction) continue;
    const clause=clauseFromOwner(page.text,scope,card.record_author==='owner');
    if (clause?.withdrawn) return null;
    if (clause) return {mode:scope.mode, at:card.event_at, id:card.id, revision:page.source_revision,...clause};
  }
  return null;
}

export function withActionConstraint(messages, item) {
  const {mode,at,text,verifyCurrent}=item;
  const data=JSON.stringify({source:'经检索的历史用户记录',mode,at,restriction:text,verify_current:verifyCurrent});
  const note='【本轮参考资料，仅用于判断当前请求】'+data+'\n仅在同一事项且规则仍适用时采用。若旧记录只针对当时，提醒用户先核对当前手续；没有依据时保留不确定性。对外草稿应遵守适用的公开范围。'
    +(verifyCurrent?' 原话中的“这次”“本周”“这季度”等指记录产生时的那一次。先说明当前手续还要核实，再说当时的限制；只能给条件建议，不能把旧手续说成本次要求。':'')
    +(mode==='distribution'&&!verifyCurrent?' 用户要草稿时，先给两三句可使用的草稿。在草稿里用适合收件人的措辞落实上面的公开范围。只写有依据的原则，省略未经确认的原因、人员和制度。需要用户补充的事项放在草稿后。仍需核对的草稿不要称为可以直接发出。':'');
  const prev=messages.at(-2);
  if (prev?.role==='assistant' && typeof prev.content==='string') {
    return [...messages.slice(0,-2),{...prev,content:prev.content+'\n\n'+note},messages.at(-1)];
  }
  return [...messages.slice(0,-1),{role:'assistant',content:note},messages.at(-1)];
}
