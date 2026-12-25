import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TASK_ROUTES,
  assessLowDecomposability,
  decideTaskRoute,
  describeTaskRoute,
  evaluateSoloEscalation,
  isNativeCliMember,
  normalizeTaskRouting,
  pickSingleExecutor,
  pickSoloEscalationExecutor,
  pickSoloExecutor,
  soloNeedsReviewEscalation,
} from './task-router.js';

const lead = { id: 'lead', name: '主控', role: 'lead', priority: 9 };
const strong = { id: 's1', name: '强执行', role: 'worker-strong', priority: 7 };
const strongLow = { id: 's2', name: '强执行2', role: 'worker-strong', priority: 3 };
const light = { id: 'l1', name: '弱执行', role: 'worker-light', priority: 5 };
const doers = [strong, strongLow, light];
const base = {
  mode: 'orchestrated',
  room: {},
  lead,
  allDoers: doers,
  effectiveMemberCount: 4,
  leadCanExecute: true,
};

test('小任务走 solo，默认开启轻量直达交弱执行；显式关闭时交主控直做', () => {
  const dDefault = decideTaskRoute({ ...base, tier: 'light', tierReason: '短小明确的轻量任务' });
  assert.equal(dDefault.route, TASK_ROUTES.SOLO);
  assert.equal(dDefault.executor.id, 'l1');
  assert.equal(dDefault.executorIsLead, false);
  assert.equal(dDefault.skipReview, true);
  assert.match(describeTaskRoute(dDefault), /小任务直做/);

  const dLead = decideTaskRoute({ ...base, room: { autoRouteLight: false }, tier: 'light', tierReason: '短小明确的轻量任务' });
  assert.equal(dLead.route, TASK_ROUTES.SOLO);
  assert.equal(dLead.executor.id, 'lead');
  assert.equal(dLead.executorIsLead, true);
  assert.equal(dLead.skipReview, true);
});

test('房间显式开启轻量直达时，小任务交给弱执行；无弱执行时回退主控', () => {
  const d = decideTaskRoute({ ...base, room: { autoRouteLight: true }, tier: 'light' });
  assert.equal(d.route, TASK_ROUTES.SOLO);
  assert.equal(d.executor.id, 'l1');
  assert.equal(d.executorIsLead, false);

  const noLight = decideTaskRoute({ ...base, allDoers: [strong, strongLow], tier: 'light' });
  assert.equal(noLight.route, TASK_ROUTES.SOLO);
  assert.equal(noLight.executor.id, 'lead');
  assert.equal(noLight.executorIsLead, true);
});

test('主控没有本地工具且关闭轻量直达时，小任务交最高优先级的强执行', () => {
  const d = decideTaskRoute({ ...base, room: { autoRouteLight: false }, leadCanExecute: false, tier: 'light' });
  assert.equal(d.route, TASK_ROUTES.SOLO);
  assert.equal(d.executor.id, 's1');
  const noTools = decideTaskRoute({ ...base, leadCanExecute: false, tier: 'light', canUseTools: () => false });
  assert.equal(noTools.route, TASK_ROUTES.COLLAB);
});

test('中等任务走 lead：主控直做但保留审查；主控不能动手时回落完整协作', () => {
  const d = decideTaskRoute({ ...base, tier: 'standard' });
  assert.equal(d.route, TASK_ROUTES.LEAD);
  assert.equal(d.executor.id, 'lead');
  assert.equal(d.skipReview, false);
  assert.equal(decideTaskRoute({ ...base, tier: 'standard', leadCanExecute: false }).route, TASK_ROUTES.COLLAB);
});

test('P3-2: coupled 不再错拦小任务与中任务；无强执行时的复杂强耦合走统一 lead 路由', () => {
  const lightCoupled = decideTaskRoute({ ...base, tier: 'light', coupled: true });
  assert.equal(lightCoupled.route, TASK_ROUTES.SOLO);
  assert.equal(lightCoupled.executor.id, 'l1');

  const stdCoupled = decideTaskRoute({ ...base, tier: 'standard', coupled: true });
  assert.equal(stdCoupled.route, TASK_ROUTES.LEAD);
  assert.equal(stdCoupled.executor.id, 'lead');

  // 复杂强耦合：走统一 SINGLE_EXEC（不再送回 collab 拆单）；有 worker-strong 时直派 s1，仅 lead/light 时由主控直做
  const complexCoupledStrong = decideTaskRoute({ ...base, tier: 'complex', coupled: true });
  assert.equal(complexCoupledStrong.route, TASK_ROUTES.SINGLE_EXEC);
  assert.equal(complexCoupledStrong.executor.id, 's1');
  assert.equal(complexCoupledStrong.skipReview, false);

  const singleStrongCoupled = decideTaskRoute({ ...base, allDoers: [light], tier: 'complex', coupled: true });
  assert.equal(singleStrongCoupled.route, TASK_ROUTES.SINGLE_EXEC);
  assert.equal(singleStrongCoupled.executor.id, 'lead');
  assert.equal(singleStrongCoupled.executorIsLead, true);
});

test('Phase A SINGLE_EXEC: taskRouting=single-exec prefers non-lead native CLI worker, falls back to lead, and formats description', () => {
  assert.equal(isNativeCliMember({ kind: 'deepseek-cli' }), true);
  assert.equal(isNativeCliMember({ kind: 'http-openai' }), false);
  assert.equal(normalizeTaskRouting('single-exec'), 'single-exec');
  assert.equal(normalizeTaskRouting('OFF'), 'off');
  assert.equal(normalizeTaskRouting('invalid'), 'auto');

  const leadAgy = { id: 'lead', name: '主控', role: 'lead', kind: 'agy-cli', priority: 9 };
  const dshLight = { id: 'dsh1', name: 'DSH执行', role: 'worker-light', kind: 'deepseek-cli', priority: 7 };
  const httpStrong = { id: 'hs1', name: 'HTTP强', role: 'worker-strong', kind: 'http-openai', priority: 9 };

  const routeDsh = decideTaskRoute({
    mode: 'orchestrated',
    room: { taskRouting: 'single-exec' },
    lead: leadAgy,
    allDoers: [httpStrong, dshLight],
    effectiveMemberCount: 3,
    tier: 'complex',
    parallelModeActive: true,
    leadCanExecute: true,
  });
  assert.equal(routeDsh.route, TASK_ROUTES.SINGLE_EXEC);
  assert.equal(routeDsh.executor.id, 'dsh1');
  assert.equal(routeDsh.executorIsLead, false);
  assert.equal(routeDsh.skipReview, false);
  assert.match(describeTaskRoute(routeDsh), /单执行器直通/);

  // Respects taskRouting=off / forceFullWorkflow over single-exec
  assert.equal(decideTaskRoute({ ...base, room: { taskRouting: 'single-exec' }, forceFullWorkflow: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, room: { taskRouting: 'single-exec', alwaysFullCollab: true } }).route, TASK_ROUTES.COLLAB);

  // Without a native CLI worker, room.taskRouting='single-exec' falls back to lead when leadCanExecute=true
  const pickLead = pickSingleExecutor({
    room: { taskRouting: 'single-exec' },
    lead: leadAgy,
    leadCanExecute: true,
    allDoers: [httpStrong],
    preferNonLeadNativeCli: true,
  });
  assert.equal(pickLead?.member.id, 'lead');
  assert.equal(pickLead?.isLead, true);
});

test('复杂、并行、续跑、规划审阅、强制完整、关闭分档一律回落完整协作', () => {
  assert.equal(decideTaskRoute({ ...base, tier: 'complex' }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', parallelModeActive: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', isResuming: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', isStrictPlanMode: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', forceFullWorkflow: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', room: { taskRouting: 'off' } }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', room: { alwaysFullCollab: true } }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', mode: 'pipeline' }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'light', effectiveMemberCount: 1 }).route, TASK_ROUTES.COLLAB);
});

test('禁用成员不会被选为执行者；小任务失败升强跳过原弱执行', () => {
  const pick = pickSoloExecutor({ room: { autoRouteLight: false }, lead: { ...lead, enabled: false }, leadCanExecute: true, allDoers: [{ ...strong, enabled: false }, strongLow] });
  assert.equal(pick.member.id, 's2');

  const escToLead = pickSoloEscalationExecutor({ lead, leadCanExecute: true, allDoers: doers, failedMemberId: 'l1' });
  assert.equal(escToLead.member.id, 'lead');
  const escToStrong = pickSoloEscalationExecutor({ lead, leadCanExecute: false, allDoers: doers, failedMemberId: 'l1' });
  assert.equal(escToStrong.member.id, 's1');
});

test('P3-2: soloNeedsReviewEscalation 与 evaluateSoloEscalation 严拦未测/超时/未知/返工耗尽并标 BLOCKED', () => {
  // 仅 passed 与 not-required（且任务 done、未超时、交卷门禁通过）允许放行
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'passed', taskStatus: 'done' }), false);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'not-required', taskStatus: 'done' }), false);

  // 失败、应测未测、超时、受阻、未知、执行报错、交卷门禁失败一律强制升档/拦截
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'failed', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'not-run', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'timeout', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'timed-out', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'blocked', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'unknown', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: '', taskStatus: 'done' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'passed', taskStatus: 'error' }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'passed', taskStatus: 'done', timedOut: true }), true);
  assert.equal(soloNeedsReviewEscalation({ testGateStatus: 'passed', taskStatus: 'done', deliveryGateOk: false }), true);

  // 返工第 0 轮 -> ESCALATE；达到 1 轮上限仍未通过 -> BLOCKED 且禁止自动放行
  const firstFail = evaluateSoloEscalation({ testGateStatus: 'not-run', taskStatus: 'done', reworkRounds: 0, maxReworkRounds: 1 });
  assert.equal(firstFail.verdict, 'ESCALATE');
  assert.equal(firstFail.blocked, false);
  assert.equal(firstFail.allowAutoDeliver, false);

  const blockedAfter1 = evaluateSoloEscalation({ testGateStatus: 'failed', taskStatus: 'done', reworkRounds: 1, maxReworkRounds: 1 });
  assert.equal(blockedAfter1.verdict, 'BLOCKED');
  assert.equal(blockedAfter1.blocked, true);
  assert.equal(blockedAfter1.allowAutoDeliver, false);
  assert.match(blockedAfter1.reason, /BLOCKED/);

  const blockedTimeout = evaluateSoloEscalation({ testGateStatus: 'timeout', taskStatus: 'done', reworkRounds: 1, maxReworkRounds: 1 });
  assert.equal(blockedTimeout.verdict, 'BLOCKED');
  assert.equal(blockedTimeout.blocked, true);
  assert.equal(blockedTimeout.allowAutoDeliver, false);

  const passedAfterRework = evaluateSoloEscalation({ testGateStatus: 'passed', taskStatus: 'done', reworkRounds: 1, maxReworkRounds: 1 });
  assert.equal(passedAfterRework.verdict, 'PASS');
  assert.equal(passedAfterRework.blocked, false);
  assert.equal(passedAfterRework.allowAutoDeliver, true);
});

test('Item E: assessLowDecomposability 识别单目录串行流水线与显式不可拆分，但不误拦可拆多模块', () => {
  // 1. 单目录 3 阶段串行语言/查询流水线（词法 -> 语法 -> 求值/执行）应判为低可拆性
  const pipeline1 = assessLowDecomposability({
    prompt: '请按 SPEC.md 补全词法器、语法解析器与求值器并跑通全部测试。',
    workspaceCodeRelPaths: ['src/lexer.mjs', 'src/parser.mjs', 'src/evaluator.mjs', 'src/engine.mjs'],
    workspaceCodeDirs: 1,
    referencedSpecLen: 15000,
    totalCodeLines: 520,
  });
  assert.equal(pipeline1.lowDecomposability, true);
  assert.equal(pipeline1.stageGroups, 3);

  const pipeline2 = assessLowDecomposability({
    prompt: '请按 SPEC.md 补全 tokenizer、parser 与 executor 流水线。',
    workspaceCodeRelPaths: ['src/tokenizer.mjs', 'src/parser.mjs', 'src/executor.mjs', 'src/storage.mjs'],
    workspaceCodeDirs: 1,
    referencedSpecLen: 14000,
    totalCodeLines: 490,
  });
  assert.equal(pipeline2.lowDecomposability, true);

  // 2. 显式箭头串行管道（2 组以上阶段命中 + A -> B -> C）应判低可拆性
  const arrowPipe = assessLowDecomposability({
    prompt: '实现 lexer -> parser -> compiler 流水线',
    workspaceCodeRelPaths: ['src/lexer.js', 'src/compiler.js'],
    workspaceCodeDirs: 1,
    totalCodeLines: 300,
  });
  assert.equal(arrowPipe.lowDecomposability, true);
  assert.equal(arrowPipe.hasArrowPipeline, true);

  // 3. 真正可拆的多目录/独立业务模块（工作流、计价、多包大仓）不应误判为低可拆性
  const independentMultiDir = assessLowDecomposability({
    prompt: '按 SPEC.md 补全工作流引擎及存储适配器、重试策略、虚拟时钟。',
    workspaceCodeRelPaths: ['src/clock.mjs', 'src/dag.mjs', 'src/events.mjs', 'src/retry.mjs', 'src/storage/memory.mjs', 'src/storage/json-file.mjs', 'src/engine.mjs'],
    workspaceCodeDirs: 2,
    referencedSpecLen: 14000,
    totalCodeLines: 600,
  });
  assert.equal(independentMultiDir.lowDecomposability, false);

  const independentDomain = assessLowDecomposability({
    prompt: '按 SPEC.md 实现商城计价引擎、购物车、折扣、退款与报表模块。',
    workspaceCodeRelPaths: ['src/cart.mjs', 'src/catalog.mjs', 'src/money.mjs', 'src/pricing.mjs', 'src/refund.mjs', 'src/report.mjs', 'src/engine.mjs'],
    workspaceCodeDirs: 1,
    referencedSpecLen: 11500,
    totalCodeLines: 420,
  });
  assert.equal(independentDomain.lowDecomposability, false);

  // 4. 多目录大型编译器 monorepo 仍允许并行协作
  const multiDirCompiler = assessLowDecomposability({
    prompt: '重构多包编译器仓库',
    workspaceCodeRelPaths: ['packages/lexer/index.ts', 'packages/parser/index.ts', 'packages/codegen/index.ts'],
    workspaceCodeDirs: 3,
    referencedSpecLen: 18000,
    totalCodeLines: 4200,
  });
  assert.equal(multiDirCompiler.lowDecomposability, false);

  // 5. 显式声明「彼此独立」覆盖普通流水线判断；显式声明「不宜拆分」优先于独立性关键词；空扫/扫描失败不误判
  assert.equal(assessLowDecomposability({
    prompt: '这些模块彼此独立：src/lexer.mjs, src/parser.mjs, src/evaluator.mjs',
    workspaceCodeRelPaths: ['src/lexer.mjs', 'src/parser.mjs', 'src/evaluator.mjs'],
    workspaceCodeDirs: 1,
    totalCodeLines: 300,
  }).lowDecomposability, false);

  assert.equal(assessLowDecomposability({
    prompt: '虽然模块看似彼此独立，但这是强耦合流水线，不宜拆分，直接统一实现。',
    workspaceCodeDirs: 2,
  }).lowDecomposability, true);

  assert.equal(assessLowDecomposability({
    prompt: '请检查 lexer、parser、evaluator 架构设计',
    workspaceCodeRelPaths: [],
    workspaceCodeDirs: 0,
    totalCodeLines: 0,
  }).lowDecomposability, false);
});

test('Item E: decideTaskRoute 将 complex+lowDecomposability 分流至 LEAD，同时严格尊重 taskRouting=off / alwaysFullCollab / forceFullWorkflow', () => {
  const routedLead = decideTaskRoute({
    ...base,
    allDoers: [light],
    tier: 'complex',
    lowDecomposability: true,
    lowDecomposabilityReason: '单目录强耦合串行流水线（低可拆性，避免拆单返工）',
    parallelModeActive: true,
  });
  assert.equal(routedLead.route, TASK_ROUTES.LEAD);
  assert.equal(routedLead.executor.id, 'lead');
  assert.equal(routedLead.executorIsLead, true);
  assert.equal(routedLead.skipReview, false);

  // 房间显式关闭分档（collab-full）、强制全协同或主控不能动手时仍走 COLLAB
  assert.equal(decideTaskRoute({ ...base, tier: 'complex', lowDecomposability: true, room: { taskRouting: 'off' } }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'complex', lowDecomposability: true, room: { alwaysFullCollab: true } }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'complex', lowDecomposability: true, forceFullWorkflow: true }).route, TASK_ROUTES.COLLAB);
  assert.equal(decideTaskRoute({ ...base, tier: 'complex', lowDecomposability: true, leadCanExecute: false }).route, TASK_ROUTES.COLLAB);

  // 轻量任务即使 lowDecomposability 也不抢走 solo
  const lightSolo = decideTaskRoute({ ...base, tier: 'light', lowDecomposability: true });
  assert.equal(lightSolo.route, TASK_ROUTES.SOLO);
});
