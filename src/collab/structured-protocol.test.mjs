import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PLAN_RESPONSE_FORMAT,
  REVIEW_VERDICT_RESPONSE_FORMAT,
  SUBMIT_PLAN_TOOL_SPEC,
  SUBMIT_REVIEW_TOOL_SPEC,
  formatPlanSubmission,
  formatReviewSubmission,
  normalizeStructuredReviewText,
  validatePlanPayload,
  validateReviewPayload,
} from './structured-protocol.js';
import {
  findEnvBlockedEvidenceLine,
  isCollabEnvBlockedText,
  parseReviewVerdict,
  parseReviewVerdictWithDiagnostics,
} from './verdict.js';
import { runOpenAiToolLoop } from '../platform-collab-tools.js';
import {
  clearUnsupportedResponseFormatCache,
  requestBotApi,
} from '../platform-apibot-transport.js';

test('validatePlanPayload and formatPlanSubmission handle valid and invalid plan payloads', () => {
  assert.equal(validatePlanPayload(null).ok, false);
  assert.equal(validatePlanPayload({ tasks: [] }).ok, false);
  assert.equal(validatePlanPayload({ directReply: '不用改代码，直接回答' }).ok, true);
  assert.equal(validatePlanPayload({ tasks: [], planSummary: '仅问候无需派单' }).ok, true);
  assert.equal(validatePlanPayload({ tasks: [{ assigneeId: 'w1' }] }).ok, false);

  const planObj = {
    sharedContract: 'export function run()',
    planSummary: '拆分 1 项核心任务',
    tasks: [{ assigneeId: 'strong_1', title: '实现核心模块', files: ['src/core.js'], instruction: '实现并单测' }],
  };
  assert.equal(validatePlanPayload(planObj).ok, true);
  assert.deepEqual(JSON.parse(formatPlanSubmission(planObj)), planObj);

  // P3-2: missing required assigneeId / title / instruction / malformed files or dependsOn must be rejected with explanation
  const noAssignee = validatePlanPayload({ tasks: [{ title: '缺 assignee', instruction: 'do' }] });
  assert.equal(noAssignee.ok, false);
  assert.match(noAssignee.error, /assigneeId/);

  const blankAssignee = validatePlanPayload({ tasks: [{ assigneeId: '   ', title: '空 assignee', instruction: 'do' }] });
  assert.equal(blankAssignee.ok, false);
  assert.match(blankAssignee.error, /assigneeId/);

  const noTitle = validatePlanPayload({ tasks: [{ assigneeId: 'w1', instruction: 'only instruction' }] });
  assert.equal(noTitle.ok, false);
  assert.match(noTitle.error, /title/);

  const noInst = validatePlanPayload({ tasks: [{ assigneeId: 'w1', title: 'only title' }] });
  assert.equal(noInst.ok, false);
  assert.match(noInst.error, /instruction/);

  const badFiles = validatePlanPayload({ tasks: [{ assigneeId: 'w1', title: 't', instruction: 'do', files: [''] }] });
  assert.equal(badFiles.ok, false);
  assert.match(badFiles.error, /files/);

  const badDeps = validatePlanPayload({ tasks: [{ assigneeId: 'w1', title: 't', instruction: 'do', dependsOn: [123] }] });
  assert.equal(badDeps.ok, false);
  assert.match(badDeps.error, /dependsOn/);

  const unknownAssignee = validatePlanPayload(planObj, { validAssigneeIds: ['lead', 'light_1'] });
  assert.equal(unknownAssignee.ok, false);
  assert.match(unknownAssignee.error, /strong_1/);

  const validWithDeps = validatePlanPayload(
    { tasks: [{ assigneeId: 'light_1', title: '补单测', instruction: '写单测', files: ['test/a.test.mjs'], dependsOn: ['实现核心模块'] }] },
    { validAssigneeIds: ['lead', 'light_1'] },
  );
  assert.equal(validWithDeps.ok, true);
});

test('validateReviewPayload, formatReviewSubmission, and normalizeStructuredReviewText produce parseable VERDICT output', () => {
  assert.equal(validateReviewPayload({ verdict: 'UNKNOWN', summary: 'x' }).ok, false);
  assert.equal(validateReviewPayload({ verdict: 'PASS', summary: '' }).ok, false);

  const reworkObj = {
    verdict: 'REWORK',
    summary: '校验逻辑漏了负数情况',
    verifiedChecks: ['[实测] 运行 `node --test` -> pass 3 / fail 1'],
    defects: [{ member: '执行师甲', file: 'src/calc.js', issue: '未拒绝负数', fix: 'n < 0 抛 RangeError' }],
  };
  assert.equal(validateReviewPayload(reworkObj).ok, true);
  const formattedRework = formatReviewSubmission(reworkObj);
  assert.match(formattedRework, /^VERDICT: REWORK/m);
  assert.match(formattedRework, /@执行师甲（src\/calc\.js）：未拒绝负数 → 修复：n < 0 抛 RangeError/);
  assert.equal(parseReviewVerdict(formattedRework).passed, false);

  const passJsonText = '```json\n{"verdict":"pass","summary":"全部断言绿灯","verifiedChecks":["[实测] `node --test` 10/10"]}\n```';
  const normalizedPass = normalizeStructuredReviewText(passJsonText);
  assert.match(normalizedPass, /^VERDICT: PASS/m);
  assert.equal(parseReviewVerdict(normalizedPass).passed, true);

  const classicProse = 'VERDICT: PASS\n✅ 审查通过：没有问题。';
  assert.equal(normalizeStructuredReviewText(classicProse), classicProse);

  // Phase B: requireVerifiedChecks blocks PASS without concrete verification evidence
  const unverifiedPass = { verdict: 'PASS', summary: '看起来没问题', verifiedChecks: [] };
  assert.equal(validateReviewPayload(unverifiedPass).ok, true);
  const strictCheck = validateReviewPayload(unverifiedPass, { requireVerifiedChecks: true });
  assert.equal(strictCheck.ok, false);
  assert.match(strictCheck.error, /verifiedChecks/);
  assert.equal(validateReviewPayload({ verdict: 'PASS', summary: '实测通过', verifiedChecks: ['pytest tests/a.py 5 passed'] }, { requireVerifiedChecks: true }).ok, true);
});

test('runOpenAiToolLoop with submitTool validates, retries invalid submissions, terminates immediately on valid submit, and falls back to prose', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-loop-'));
  try {
    // 1) Invalid submission -> error fed back as tool output -> fixed submission on turn 2 terminates immediately
    let turn = 0;
    const seenToolNames = [];
    const res1 = await runOpenAiToolLoop({
      workspaceDir: ws,
      systemPrompt: '你是主控',
      userPrompt: '规划任务',
      fileReadsOnly: true,
      submitTool: SUBMIT_PLAN_TOOL_SPEC,
      invokeModel: async (_msgs, opts) => {
        turn += 1;
        seenToolNames.push(opts.tools.map((t) => t.function.name));
        if (turn === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'submit_plan', arguments: '{"tasks":[{"assigneeId":"a"}]}' } }],
          };
        }
        return {
          text: '',
          toolCalls: [{
            id: 'tc2',
            type: 'function',
            function: {
              name: 'submit_plan',
              arguments: JSON.stringify({
                planSummary: '已修复',
                tasks: [{ assigneeId: 'strong_1', title: '修复模块', instruction: '修改 src/a.js' }],
              }),
            },
          }],
        };
      },
    });
    assert.equal(turn, 2);
    assert.ok(seenToolNames[0].includes('submit_plan'));
    assert.ok(seenToolNames[0].includes('read_file'));
    assert.equal(res1.structuredOutput.planSummary, '已修复');
    assert.equal(JSON.parse(res1.text).tasks[0].title, '修复模块');

    // 2) Model outputs plain text without calling submit_plan -> graceful plain-text fallback
    const resFallback = await runOpenAiToolLoop({
      workspaceDir: ws,
      systemPrompt: '你是主控',
      userPrompt: '规划任务',
      fileReadsOnly: true,
      submitTool: SUBMIT_PLAN_TOOL_SPEC,
      invokeModel: async () => ({
        text: '{"planSummary":"直出JSON","tasks":[{"assigneeId":"w1","title":"t","instruction":"do"}]}',
        toolCalls: null,
      }),
    });
    assert.match(resFallback.text, /直出JSON/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('requestBotApi automatically downgrades response_format json_schema -> json_object -> plain text and caches capability', async (t) => {
  clearUnsupportedResponseFormatCache();
  const seenFormats = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      seenFormats.push(body.response_format || null);
      if (body.response_format?.type === 'json_schema') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'response_format json_schema is not supported' } }));
        return;
      }
      if (body.response_format?.type === 'json_object') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'response_format json_object unsupported' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"verdict":"PASS","summary":"降级后正常返回"}' } }],
      }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());

  const port = srv.address().port;
  const bot = {
    id: 'rf-bot',
    name: 'TestRFBot',
    apiType: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    localProfile: true,
    model: 'compat-model',
    maxTokens: 1024,
    temperature: 0,
  };

  // First call tries json_schema -> 400 -> json_object -> 400 -> plain -> 200
  const out1 = await requestBotApi(bot, 'local', [{ role: 'user', content: 'review' }], {
    responseFormat: REVIEW_VERDICT_RESPONSE_FORMAT,
  });
  assert.match(out1.text, /PASS/);
  assert.equal(seenFormats.length, 3);
  assert.equal(seenFormats[0].type, 'json_schema');
  assert.equal(seenFormats[1].type, 'json_object');
  assert.equal(seenFormats[2], null);

  // Second call uses cache directly (skips json_schema & json_object, goes straight to plain!)
  const out2 = await requestBotApi(bot, 'local', [{ role: 'user', content: 'plan' }], {
    responseFormat: PLAN_RESPONSE_FORMAT,
  });
  assert.match(out2.text, /PASS/);
  assert.equal(seenFormats.length, 4);
  assert.equal(seenFormats[3], null);
  clearUnsupportedResponseFormatCache();
});

test('Item D: VERDICT: PASS with non-blocking risks/git-add notes passes cleanly while real blockers still fail', () => {
  // 1. Exact reproduction of l3-template collab-hetero false-flip: PASS + inline summary + minor risk / git add note
  const passWithMinorRisk = [
    'VERDICT: PASS 主控(gemini-4-neon-high) 一人完成的实现经终审通过，`npm test` 全绿，只剩一条小风险。',
    '',
    '**终审结论**',
    '- 正确性：主机 `npm test` 实测 `tests 33 / pass 33 / fail 0`；旧接口未破。',
    '- 上轮结论：打回返工的两条意见本轮均已修复并通过。',
    '',
    '### 小风险',
    '- 目前新增单测文件尚未 git add，建议交付前按需暂存；极端嵌套深度仍缺少压测覆盖（非阻断）。',
  ].join('\n');
  const norm1 = normalizeStructuredReviewText(passWithMinorRisk);
  assert.equal(norm1, passWithMinorRisk);
  assert.equal(parseReviewVerdict(norm1).passed, true);

  // 2. Structured JSON PASS + nonBlockingNotes formats cleanly and stays PASS
  const passWithNotesObj = {
    verdict: 'PASS',
    summary: '全部核心规格与主机测试均已通过',
    verifiedChecks: ['[实测] `npm test` -> 33/33 pass'],
    defects: [],
    nonBlockingNotes: ['新增文件尚未 git add，属纯流程项不影响交付', '部分辅助函数后续可酌情抽离'],
  };
  assert.equal(validateReviewPayload(passWithNotesObj).ok, true);
  const formattedPass = formatReviewSubmission(passWithNotesObj);
  assert.match(formattedPass, /^VERDICT: PASS/m);
  assert.match(formattedPass, /### 非阻断附注（不构成返工）/);
  assert.equal(parseReviewVerdict(formattedPass).passed, true);

  // 3. Real blockers hidden inside a PASS or non-blocking section MUST still fail (zero auto-pass!)
  const fakePassWithRealBlocker = [
    'VERDICT: PASS 总体不错',
    '### 小风险',
    '- 实测存在阻塞缺陷：核心函数在空输入时测试失败（fail: 2），违背契约。',
  ].join('\n');
  assert.equal(parseReviewVerdict(fakePassWithRealBlocker).passed, false);

  const fakePassWithStructuredDefect = normalizeStructuredReviewText(JSON.stringify({
    verdict: 'PASS',
    summary: '基本通过',
    defects: [{ file: 'src/engine.mjs', issue: '空指针崩溃' }],
  }));
  assert.equal(parseReviewVerdict(fakePassWithStructuredDefect).passed, false);

  const fakePassWithP0Bullet = normalizeStructuredReviewText([
    'VERDICT: PASS',
    '- [P0] 缺少核心鉴权校验',
  ].join('\n'));
  assert.equal(parseReviewVerdict(fakePassWithP0Bullet).passed, false);

  // 4. Dragon Mom P0 attack vectors:
  // (a) Same line mixes historical fix + active bug ("上轮缺陷已修复，但本轮仍有逻辑错误") -> MUST block!
  const mixedClauseBug = [
    'VERDICT: PASS 总体不错',
    '- 上轮缺陷已修复，但本轮仍有逻辑错误。',
  ].join('\n');
  assert.equal(parseReviewVerdict(mixedClauseBug).passed, false);

  // (b) Quoted / fenced code block VERDICT: REWORK inside PASS prose -> ignored; conflicting real VERDICT lines -> fail closed
  const passWithFencedExample = [
    'VERDICT: PASS',
    '所有测试通过（fail: 0）。',
    '```',
    'VERDICT: REWORK',
    '```',
  ].join('\n');
  assert.equal(parseReviewVerdict(passWithFencedExample).passed, true);

  const conflictingVerdicts = 'VERDICT: PASS\nVERDICT: REWORK';
  const conflictRes = parseReviewVerdict(conflictingVerdicts);
  assert.equal(conflictRes.passed, false);
  assert.equal(conflictRes.conflict, true);

  // (c) fail: 1 inside non-blocking section MUST still fail, whereas fail: 0 passes
  assert.equal(parseReviewVerdict('VERDICT: PASS\n### 小风险\n- 实测 fail: 1 需排查').passed, false);
  assert.equal(parseReviewVerdict('VERDICT: PASS\n### 小风险\n- 实测 fail: 0，仅剩未 git add 提示').passed, true);
});

test('Phase C Cut 4 + P0 ③: numbered non-blocking PASS preserves PASS even with env prose, while real blockers & contradictions still fail and preserve envBlocked', () => {
  // 1. Exact reproduction of B' build-html false-flip: `## VERDICT: PASS（附非阻断问题清单）` + numbered heading + soft coverage / env text (including `测试` + Chinese colons!)
  const bPrimeBuildHtmlStyle = [
    '# 独立盲审最终判定',
    '## VERDICT: PASS（附非阻断问题清单）',
    '',
    '### 一、审查方法与实测证据',
    '- 主机实测 `tests/test_builders/test_build_html.py`: 28 passed, exitCode=0。',
    '',
    '### 二、非阻断问题清单',
    '- 未能跑完所有历史回归测试（因无关子系统存在环境限制/非代码问题），不影响本次核心交付。',
  ].join('\n');
  assert.deepEqual(parseReviewVerdict(bPrimeBuildHtmlStyle), { passed: true, envBlocked: false });

  assert.deepEqual(parseReviewVerdict('VERDICT: PASS\n核验通过。\n## 二、非阻断问题清单：\n- 未能跑完所有测试'), { passed: true, envBlocked: false });
  assert.deepEqual(parseReviewVerdict('VERDICT: PASS\n核验通过。\n二、非阻断问题清单：\n- 未能跑完所有测试'), { passed: true, envBlocked: false });

  // 2. Real blocker smuggled into a numbered non-blocking heading MUST still fail (including fail: 1, [P0], 阻塞缺陷, 逻辑错误)
  const smuggledBlocker1 = [
    '## VERDICT: PASS',
    '### 二、非阻断问题清单',
    '- 实测 fail: 1 处断言仍报错，存在阻塞缺陷。',
  ].join('\n');
  assert.equal(parseReviewVerdict(smuggledBlocker1).passed, false);

  const smuggledBlocker2 = [
    'VERDICT: PASS',
    '### 2. 非阻断风险',
    '- [P0] 新增权限检查存在逻辑错误。',
  ].join('\n');
  assert.equal(parseReviewVerdict(smuggledBlocker2).passed, false);

  // 3. Soft coverage failure in MAIN body (outside non-blocking heading) MUST still block VERDICT: PASS & preserve envBlocked when caused by env
  const mainBodyUnfinished = [
    'VERDICT: PASS',
    '### 一、审查结果',
    '- 因触达步数上限，未能跑完所有测试，结论待定。',
  ].join('\n');
  assert.deepEqual(parseReviewVerdict(mainBodyUnfinished), { passed: false, envBlocked: false });

  assert.deepEqual(parseReviewVerdict('VERDICT: PASS\n检查结果：\n- 未能跑完所有测试'), { passed: false, envBlocked: false });
  assert.deepEqual(parseReviewVerdict('VERDICT: PASS\n检查结果：\n- 因环境限制未能跑完所有测试'), { passed: false, envBlocked: true });

  // 4. Genuine PASS vs real sandbox/env-block contradiction MUST block AND preserve envBlocked: true
  const realEnvContradiction = [
    'VERDICT: PASS',
    '### 一、实测结果',
    '- 沙箱禁止运行命令且构建失败（未能运行任何测试）。',
  ].join('\n');
  const envContraRes = parseReviewVerdict(realEnvContradiction);
  assert.equal(envContraRes.passed, false);
  assert.equal(envContraRes.envBlocked, true);
});

test('Phase C.1 P0-3: clause-level isCollabEnvBlockedText handles negations, read-only guards, mixed clauses, and code blocks', () => {
  assert.equal(isCollabEnvBlockedText('检查完成，无环境限制，全部逻辑正常'), false);
  assert.equal(isCollabEnvBlockedText('审查阶段工作区保持只读，仅允许在 .collab-scratch/ 写临时文件，符合预期'), false);
  assert.equal(isCollabEnvBlockedText('无环境限制，但实际触发了沙箱拦截导致子进程启动失败'), true);
  assert.match(findEnvBlockedEvidenceLine('无环境限制，但实际触发了沙箱拦截'), /沙箱拦截/);
  assert.equal(isCollabEnvBlockedText('日志片段：\n```text\nError: spawn EPERM at ChildProcess.spawn\n```'), true);
  assert.equal(isCollabEnvBlockedText('### 非阻断风险\n- 沙箱禁止运行测试命令'), true);
});

test('Phase C.1 P0-3: parseReviewVerdictWithDiagnostics supports VERDICT: 通过 and exposes contradiction diagnostics', () => {
  const cnPass = parseReviewVerdictWithDiagnostics('VERDICT: 通过\n- 已实测通过所有测试');
  assert.equal(cnPass.passed, true);
  assert.equal(cnPass.envBlocked, false);

  const contradicted = parseReviewVerdictWithDiagnostics('VERDICT: PASS\n- 仍存在未修复逻辑缺陷，需要返工');
  assert.equal(contradicted.passed, false);
  assert.equal(contradicted.contradictionRule, 'hard_blocker');
  assert.match(contradicted.contradictionLine, /逻辑缺陷|需要返工/);
});

test('Phase C.1 P0-3: unified terminal validation blocks contradictory PASS on both traditional prose and structured JSON paths', () => {
  const smuggledProse = normalizeStructuredReviewText('VERDICT: PASS\n### 非阻断风险\n- [P0] 新增校验存在逻辑错误');
  assert.doesNotMatch(smuggledProse, /^VERDICT:\s*PASS\b/im);
  assert.match(smuggledProse, /^VERDICT:\s*REWORK\b/im);
  assert.equal(parseReviewVerdict(smuggledProse).passed, false);

  const conflictProse = normalizeStructuredReviewText('VERDICT: PASS\nVERDICT: REWORK\n- 存在未解决缺陷');
  assert.doesNotMatch(conflictProse, /^VERDICT:\s*PASS\b/im);
  assert.equal(parseReviewVerdict(conflictProse).passed, false);

  const contradictoryJson = normalizeStructuredReviewText(JSON.stringify({
    verdict: 'PASS',
    summary: '实测测试失败 2 个，但先通过',
    verifiedChecks: ['node --test'],
  }));
  assert.match(contradictoryJson, /^VERDICT:\s*REWORK\b/im);
  assert.equal(parseReviewVerdict(contradictoryJson).passed, false);

  const invalidPayload = validateReviewPayload({
    verdict: 'PASS',
    summary: '存在 [P0] 阻断缺陷需要返工',
    verifiedChecks: ['pytest'],
  });
  assert.equal(invalidPayload.ok, false);

  const formattedNoteBlocker = formatReviewSubmission({
    verdict: 'PASS',
    summary: '主逻辑正常',
    nonBlockingNotes: ['测试仍失败：AssertionError at line 42'],
  });
  assert.match(formattedNoteBlocker, /^VERDICT:\s*REWORK\b/im);
  assert.equal(parseReviewVerdict(formattedNoteBlocker).passed, false);
});
