// 任务分档路由（P3-1）：在进入完整多 Agent 协作之前，先决定这条指令走哪一档。
//
//   solo   小任务 / 单文件       → 单个模型直接做完，不拆单、不独立审查、不二次定稿（测试没过才补审查）
//   lead   中等任务              → 主控自己一次做完 + 测试门禁 + 独立审查（不拆单、不派活）
//   collab 大任务 / 可拆多模块    → 走原来的完整协作流程（规划、并行派活、审查、定稿）
//
// 闲聊问答的「主控助理直答」仍在调用方判断，不在这里。
// 本模块是纯函数，不读磁盘、不发请求，方便单测和以后在新题库上做消融对比。

export const TASK_ROUTES = Object.freeze({
  SOLO: 'solo',
  LEAD: 'lead',
  SINGLE_EXEC: 'single-exec',
  COLLAB: 'collab',
});

/** Return normalized room taskRouting setting ('auto' | 'off' | 'single-exec'). */
export function normalizeTaskRouting(value, fallback = 'auto') {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'off' || v === 'single-exec' || v === 'auto') return v;
  return fallback;
}

/** Return true if a member executes through a native CLI harness (*-cli). */
export function isNativeCliMember(member) {
  return /-cli$/i.test(String(member?.kind || '').trim());
}

const SERIAL_PIPELINE_STAGE_GROUPS = [
  /(?:^|[/._-])(?:lex(?:er|ing)?|token(?:izer|ize|s)?|scanner)(?:[/._-]|$)|词法(?:分析|器|扫描)/i,
  /(?:^|[/._-])(?:pars(?:er|ing)?|ast|grammar)(?:[/._-]|$)|语法(?:分析|器|解析)/i,
  /(?:^|[/._-])(?:eval(?:uator|uate)?|exec(?:utor|ute)?|interp(?:reter)?|compil(?:er|e)?|codegen|typecheck(?:er)?|optimizer|bytecode|vm)(?:[/._-]|$)|(?:求值器|执行器|解释器|编译器)/i,
];
const ARROW_PIPELINE_CHAIN_RE = /\b[A-Za-z_][\w-]{1,24}\s*(?:->|→|=>)\s*[A-Za-z_][\w-]{1,24}\s*(?:->|→|=>)\s*[A-Za-z_][\w-]{1,24}\b/;
const EXPLICIT_NON_DECOMPOSABLE_RE = /(?:不可拆分|不宜拆分|禁止拆单|不要拆单|强耦合流水线|强耦合管道|monolithic|non-decomposable|do\s+not\s+split)/i;
const EXPLICIT_INDEPENDENT_MODULES_RE = /(?:彼此独立|相互独立|各自独立|完全独立|independent\s+(?:tasks|modules|services|packages))/i;

/**
 * 评估任务是否属于「强耦合 / 低可拆性」结构（纯函数、通用结构特征，不含任何题库或业务专有名词）：
 * - 单代码目录内的串行语言/执行流水线（词法 -> 语法 -> 求值/执行/编译），各阶段共享紧耦合内部 AST/IR/状态，
 *   强行拆给多个并行执行成员极易触发接口失配与多轮返工风暴；
 * - 或用户显式声明任务不可拆分 / 强耦合流水线。
 */
export function assessLowDecomposability({
  prompt = '',
  workspaceCodeRelPaths = [],
  workspaceCodeDirs = 0,
  referencedSpecLen = 0,
  totalCodeLines = 0,
} = {}) {
  const text = String(prompt || '').trim();
  const relPaths = Array.isArray(workspaceCodeRelPaths)
    ? workspaceCodeRelPaths.map((p) => String(p || '').replace(/\\/g, '/').trim()).filter(Boolean)
    : [];
  const dirCount = Math.max(0, Number(workspaceCodeDirs) || 0);
  const codeLines = Math.max(0, Number(totalCodeLines) || 0);
  const specLen = Math.max(0, Number(referencedSpecLen) || 0);
  const hasArrowPipeline = ARROW_PIPELINE_CHAIN_RE.test(text);

  // 显式「不可拆分 / 强耦合流水线」优先于独立性关键词
  if (EXPLICIT_NON_DECOMPOSABLE_RE.test(text)) {
    return {
      lowDecomposability: true,
      reason: '指令显式声明强耦合/不宜拆分',
      basis: 'explicit-non-decomposable',
      stageGroups: 0,
      hasArrowPipeline,
      codeDirCount: dirCount,
      codeLines,
    };
  }
  if (EXPLICIT_INDEPENDENT_MODULES_RE.test(text)) {
    return {
      lowDecomposability: false,
      reason: '',
      basis: 'explicit-independent',
      stageGroups: 0,
      hasArrowPipeline,
      codeDirCount: dirCount,
      codeLines,
    };
  }

  const corpus = [...relPaths, text].join('\n');
  let stageGroups = 0;
  for (const re of SERIAL_PIPELINE_STAGE_GROUPS) {
    if (re.test(corpus)) stageGroups += 1;
  }
  // 防止工作区扫描失败/空目录导致 dirCount=0、codeLines=0 误判：
  // 仅当实际扫到单目录代码文件（dirCount===1 && relPaths>=2 && codeLines>0）或指令本身明示串行箭头流水线时触发
  const hasValidSingleDirWorkspace = dirCount === 1 && relPaths.length >= 2 && codeLines > 0 && codeLines <= 2500;
  const hasPromptArrowPipeline = hasArrowPipeline && stageGroups >= 2 && dirCount <= 1 && codeLines <= 2500;
  const isSerialLanguagePipeline = (hasValidSingleDirWorkspace && (stageGroups >= 3 || (stageGroups >= 2 && hasArrowPipeline)))
    || hasPromptArrowPipeline;

  if (isSerialLanguagePipeline) {
    return {
      lowDecomposability: true,
      reason: '单目录强耦合串行流水线（低可拆性，避免拆单返工）',
      basis: hasPromptArrowPipeline && !hasValidSingleDirWorkspace ? 'prompt-arrow-pipeline' : 'single-dir-serial-pipeline',
      stageGroups,
      hasArrowPipeline,
      codeDirCount: dirCount,
      codeLines,
    };
  }
  return {
    lowDecomposability: false,
    reason: '',
    basis: 'none',
    stageGroups,
    hasArrowPipeline,
    codeDirCount: dirCount,
    codeLines,
  };
}

function enabled(member) {
  return Boolean(member && member.enabled !== false);
}

function byPriority(a, b) {
  return (Number(b?.priority) || 5) - (Number(a?.priority) || 5)
    || String(a?.id || '').localeCompare(String(b?.id || ''));
}

/**
 * 小任务由谁来做：
 *   1. 房间未显式关闭「简单任务轻量直达」(autoRouteLight !== false) 且有弱执行 → 最高优先级弱执行（失败自动升强兜底）
 *   2. 主控能动本地工具 → 主控本人（通常是最强模型，一次做完比拆单再派活更快也更省）
 *   3. 否则最高优先级、能动本地工具的强执行 → 通用执行
 */
export function pickSoloExecutor({ room = null, lead = null, leadCanExecute = false, allDoers = [], canUseTools = () => true } = {}) {
  const doers = (Array.isArray(allDoers) ? allDoers : []).filter(enabled);
  if (room?.autoRouteLight !== false) {
    const light = doers.filter((m) => m.role === 'worker-light' && canUseTools(m)).sort(byPriority)[0];
    if (light) return { member: light, isLead: false, why: '简单任务轻量直达（测试未过自动升强兜底）' };
  }
  if (leadCanExecute && enabled(lead)) return { member: lead, isLead: true, why: '主控可直接动手' };
  for (const role of ['worker-strong', 'worker']) {
    const m = doers.filter((d) => d.role === role && canUseTools(d)).sort(byPriority)[0];
    if (m) return { member: m, isLead: false, why: role === 'worker-strong' ? '主控无本地工具，交强执行' : '主控无本地工具，交通用执行' };
  }
  return null;
}

/**
 * 小任务轻量直做失败/未测过时，挑选升级接力的强执行者（优先主控，其次最高优先级 worker-strong，再其次 worker）。
 */
export function pickSoloEscalationExecutor({ lead = null, leadCanExecute = false, allDoers = [], failedMemberId = '', canUseTools = () => true } = {}) {
  const doers = (Array.isArray(allDoers) ? allDoers : []).filter(enabled);
  if (leadCanExecute && enabled(lead) && lead.id !== failedMemberId) {
    return { member: lead, isLead: true, why: '小任务失败自动升档主控兜底' };
  }
  for (const role of ['worker-strong', 'worker']) {
    const m = doers.filter((d) => d.role === role && d.id !== failedMemberId && canUseTools(d)).sort(byPriority)[0];
    if (m) return { member: m, isLead: false, why: role === 'worker-strong' ? '小任务失败自动升档强执行兜底' : '小任务失败自动升档通用执行兜底' };
  }
  return null;
}

/**
 * Pick a single non-split whole-repo executor for `TASK_ROUTES.SINGLE_EXEC`:
 * - preferNonLeadNativeCli=true (room.taskRouting==='single-exec'): highest-priority non-lead native CLI doer -> lead -> remaining tool-capable doers
 * - preferNonLeadNativeCli=false (coupled complex task): worker-strong (native CLI preferred) -> non-lead native CLI doer -> lead -> remaining tool-capable doers
 */
export function pickSingleExecutor({
  room = null,
  lead = null,
  leadCanExecute = false,
  allDoers = [],
  canUseTools = () => true,
  preferNonLeadNativeCli = false,
} = {}) {
  const doers = (Array.isArray(allDoers) ? allDoers : []).filter((m) => enabled(m) && canUseTools(m));
  const nonLeadDoers = doers.filter((m) => m.id !== lead?.id);
  const byCliThenPriority = (a, b) => (Number(isNativeCliMember(b)) - Number(isNativeCliMember(a))) || byPriority(a, b);
  const rolesOrder = ['worker-strong', 'worker-light', 'worker'];

  if (preferNonLeadNativeCli) {
    for (const role of rolesOrder) {
      const m = nonLeadDoers.filter((d) => d.role === role && isNativeCliMember(d)).sort(byPriority)[0];
      if (m) return { member: m, isLead: false, why: `单原生 CLI 全仓执行（${m.name}）` };
    }
    if (leadCanExecute && enabled(lead)) {
      return { member: lead, isLead: true, why: '无独立原生 CLI 执行器，由主控全仓直做' };
    }
    for (const role of ['worker-strong', 'worker', 'worker-light']) {
      const m = nonLeadDoers.filter((d) => d.role === role).sort(byPriority)[0];
      if (m) return { member: m, isLead: false, why: `单执行器全仓直做（${m.name}）` };
    }
    return null;
  }

  const strongWorkers = nonLeadDoers.filter((d) => d.role === 'worker-strong').sort(byCliThenPriority);
  if (strongWorkers[0]) {
    return { member: strongWorkers[0], isLead: false, why: `强耦合单仓直派强执行器（${strongWorkers[0].name}，不拆 Worktree）` };
  }
  const nonLeadNative = nonLeadDoers
    .filter((d) => isNativeCliMember(d) && (d.role === 'worker-light' || d.role === 'worker'))
    .sort(byPriority)[0];
  if (nonLeadNative && (!leadCanExecute || !isNativeCliMember(lead))) {
    return { member: nonLeadNative, isLead: false, why: `强耦合单仓优先原生 CLI 执行（${nonLeadNative.name}）` };
  }
  if (leadCanExecute && enabled(lead)) {
    return { member: lead, isLead: true, why: '单一缺陷或同一强耦合模块，由主控全仓直做' };
  }
  if (nonLeadNative) {
    return { member: nonLeadNative, isLead: false, why: `强耦合单仓直派原生 CLI（${nonLeadNative.name}）` };
  }
  const anyDoer = nonLeadDoers.sort(byCliThenPriority)[0];
  if (anyDoer) {
    return { member: anyDoer, isLead: false, why: `单一缺陷或同一强耦合模块直派「${anyDoer.name}」` };
  }
  return null;
}

/**
 * 决定本轮走哪一档。返回 { route, executor, executorIsLead, skipReview, reason }。
 * 任何不确定的情况都退回 collab（=原有完整流程），保证不比以前差。
 */
export function decideTaskRoute({
  mode = 'orchestrated',
  room = null,
  lead = null,
  allDoers = [],
  effectiveMemberCount = 0,
  tier = 'standard',
  tierReason = '',
  coupled = false,
  lowDecomposability = false,
  lowDecomposabilityReason = '',
  leadCanExecute = false,
  canUseTools = () => true,
  forceFullWorkflow = false,
  isResuming = false,
  isStrictPlanMode = false,
  parallelModeActive = false,
} = {}) {
  const collab = (reason) => ({ route: TASK_ROUTES.COLLAB, executor: null, executorIsLead: false, skipReview: false, reason });
  const taskRoutingMode = normalizeTaskRouting(room?.taskRouting);

  if (taskRoutingMode === 'off') return collab('房间关闭了任务分档，始终完整协作');
  if (room?.alwaysFullCollab === true) return collab('房间设置始终全协同');
  if (mode !== 'orchestrated') return collab('非主控编排模式');
  if (effectiveMemberCount <= 1) return collab('只有一名成员');
  if (forceFullWorkflow) return collab('用户强制完整多 Agent 流程');
  if (isResuming) return collab('断点续跑沿用原任务卡');
  if (isStrictPlanMode) return collab('规划审阅模式需要逐级审批');

  if (taskRoutingMode === 'single-exec') {
    const pick = pickSingleExecutor({ room, lead, leadCanExecute, allDoers, canUseTools, preferNonLeadNativeCli: true });
    if (pick) {
      return {
        route: TASK_ROUTES.SINGLE_EXEC,
        executor: pick.member,
        executorIsLead: pick.isLead,
        skipReview: false,
        reason: `单执行直通模式；${pick.why}`,
      };
    }
    return collab('单执行直通模式下无可用本地工具执行者');
  }

  // 难题/强耦合低可拆性分流：单目录串行流水线等低可拆任务由主控直做 + 门禁审查，避免强行拆单引发多轮返工风暴
  if (lowDecomposability && tier !== 'light' && leadCanExecute && enabled(lead)) {
    return {
      route: TASK_ROUTES.LEAD,
      executor: lead,
      executorIsLead: true,
      skipReview: false,
      reason: `${lowDecomposabilityReason || tierReason || '强耦合低可拆性任务'}；主控一次直做并经测试门禁与单轮审查`,
    };
  }
  if (parallelModeActive) return collab('可拆多模块，进入并行协作');

  // 轻量小任务优先直通 solo，避免被 coupled 错拦到重型协作流
  if (tier === 'light') {
    const pick = pickSoloExecutor({ room, lead, leadCanExecute, allDoers, canUseTools });
    if (pick) {
      return {
        route: TASK_ROUTES.SOLO,
        executor: pick.member,
        executorIsLead: pick.isLead,
        skipReview: true,
        reason: `${tierReason || '短小明确的单点任务'}；${pick.why}`,
      };
    }
    return collab('没有可直接动手的成员');
  }

  // 中等任务（含单模块强耦合）由主控直做 + 本地测试绿灯后单轮 diff-only 审查
  if (tier === 'standard' && leadCanExecute && enabled(lead)) {
    return {
      route: TASK_ROUTES.LEAD,
      executor: lead,
      executorIsLead: true,
      skipReview: false,
      reason: `${tierReason || '中等复杂度任务'}；主控一次做完并经测试门禁与单轮 diff-only 审查`,
    };
  }

  if (coupled) {
    const pick = pickSingleExecutor({ room, lead, leadCanExecute, allDoers, canUseTools, preferNonLeadNativeCli: false });
    if (pick) {
      return {
        route: TASK_ROUTES.SINGLE_EXEC,
        executor: pick.member,
        executorIsLead: pick.isLead,
        skipReview: false,
        reason: `${tierReason || '单一缺陷或同一强耦合模块'}；${pick.why}`,
      };
    }
    return collab(tierReason || '单一缺陷或同一强耦合模块，无可用单执行器');
  }

  return collab(tierReason || '复杂任务，进入完整协作');
}

const SAFE_SOLO_TEST_STATUSES = new Set(['passed', 'not-required']);

/**
 * 评估小任务交卷后的放行/升档/阻断状态：
 * - 仅当 taskStatus==='done'、未超时、deliveryGate 通过且 testGateStatus 为 passed/not-required 时放行（PASS）
 * - 执行失败、测试失败、应测未测（not-run）、测试超时（timeout）、受阻（blocked）或结果未知（unknown/空值）一律禁止静默通过
 * - 返工轮数已达上限（默认 1 轮）仍未通过时，明确标记 BLOCKED，禁止自动放行
 */
export function evaluateSoloEscalation({
  testGateStatus = 'not-run',
  taskStatus = 'done',
  timedOut = false,
  deliveryGateOk = true,
  reworkRounds = 0,
  maxReworkRounds = 1,
} = {}) {
  const normGate = String(testGateStatus ?? '').trim().toLowerCase();
  const normTask = String(taskStatus ?? '').trim().toLowerCase();
  const safeTask = normTask === 'done';
  const isTimedOut = Boolean(timedOut) || normGate === 'timeout' || normGate === 'timed-out' || normTask === 'timeout' || normTask === 'timed-out';
  const safeGate = SAFE_SOLO_TEST_STATUSES.has(normGate);
  const safeDelivery = deliveryGateOk !== false;

  if (safeTask && !isTimedOut && safeGate && safeDelivery) {
    return {
      needsEscalation: false,
      blocked: false,
      verdict: 'PASS',
      allowAutoDeliver: true,
      reason: '',
    };
  }

  let reason = '';
  if (!safeTask) {
    reason = normTask === 'error'
      ? '执行报错'
      : (normTask === 'timeout' || normTask === 'timed-out' ? '执行超时' : `任务状态异常（${normTask || 'unknown'}）`);
  } else if (isTimedOut) {
    reason = '测试执行超时';
  } else if (!safeDelivery) {
    reason = '宿主交卷门禁未通过';
  } else if (normGate === 'failed') {
    reason = '测试门禁未通过';
  } else if (normGate === 'not-run') {
    reason = '应测未测（缺少有效测试通过记录）';
  } else if (normGate === 'blocked') {
    reason = '测试执行受阻';
  } else {
    reason = `测试门禁结果未知（${normGate || 'unknown'}）`;
  }

  const usedReworks = Math.max(0, Number(reworkRounds) || 0);
  const cap = Math.max(1, Number.isFinite(Number(maxReworkRounds)) ? Math.round(Number(maxReworkRounds)) : 1);
  if (usedReworks >= cap) {
    return {
      needsEscalation: true,
      blocked: true,
      verdict: 'BLOCKED',
      allowAutoDeliver: false,
      reason: `返工已达 ${usedReworks}/${cap} 轮上限仍未通过（${reason}），标记 BLOCKED 禁止自动放行`,
    };
  }

  return {
    needsEscalation: true,
    blocked: false,
    verdict: 'ESCALATE',
    allowAutoDeliver: false,
    reason,
  };
}

/** 小任务做完后是否需要升档/补审查/阻断：任何未确认通过的状态（含未测/超时/未知/返工耗尽）均返回 true。 */
export function soloNeedsReviewEscalation(opts = {}) {
  return evaluateSoloEscalation(opts).needsEscalation;
}

export function describeTaskRoute(decision) {
  if (!decision) return '';
  if (decision.route === TASK_ROUTES.SOLO) return `⚡ **任务分档 · 小任务直做**：${decision.reason}。由「${decision.executor?.name || '执行者'}」一次完成，跳过拆单、独立审查与二次定稿（测试未过会自动补审查）。`;
  if (decision.route === TASK_ROUTES.LEAD) return `🎯 **任务分档 · 主控直做**：${decision.reason}。不拆单派活，由主控「${decision.executor?.name || '主控'}」直接实现。`;
  if (decision.route === TASK_ROUTES.SINGLE_EXEC) return `🎯 **任务分档 · 单执行器直通**：${decision.reason}。不拆 Worktree，由「${decision.executor?.name || '执行器'}」全仓独立完成，并经主机测试与按需独立审查。`;
  return '';
}
