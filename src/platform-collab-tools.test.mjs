import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compactToolHistory,
  buildToolLoopSystemAddendum,
  extractLocalPreviewUrls,
  isReadOnlyBlockedCommand,
  isGuaranteedReadOnlyCommand,
  splitShellCommandSegments,
  buildWorkspaceCommandEnv,
  runOpenAiToolLoop,
} from './platform-collab-tools.js';

const longCode = 'export const x = "' + 'a'.repeat(1200) + '";';
const hugeRead = 'LINE_HEAD\n' + 'b'.repeat(8000) + '\nLINE_TAIL';

function buildSampleMessages() {
  return [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task prompt' },
    // Round-trip 1 (older than newest 2 round-trips)
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c_old_w', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/a.js', content: longCode }) } },
        { id: 'c_old_r', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/big.js' }) } },
      ],
    },
    { role: 'tool', tool_call_id: 'c_old_w', content: '✅ 已写入 src/a.js' },
    { role: 'tool', tool_call_id: 'c_old_r', content: hugeRead },
    // Round-trip 2 (2nd-to-last assistant turn -> protected)
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c_mid', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/b.js', oldText: longCode, newText: 'z' }) } },
      ],
    },
    { role: 'tool', tool_call_id: 'c_mid', content: '错误：未找到匹配的 oldText' },
    // Round-trip 3 (newest assistant turn with parallel calls -> protected)
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c_new', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/c.js', content: longCode }) } },
        { id: 'c_new2', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c_new', content: '✅ 已写入 src/c.js' },
    { role: 'tool', tool_call_id: 'c_new2', content: 'src/' },
  ];
}

// 1. Below softLimit: leaves all messages untouched (preserves working memory & KV-cache).
const underBudget = buildSampleMessages();
compactToolHistory(underBudget, 1000000, 0);
assert.equal(JSON.parse(underBudget[2].tool_calls[0].function.arguments).content, longCode);
assert.equal(underBudget[4].content, hugeRead);

// 2. Above softLimit (roomCapTokens = 4096): compacts older round-trip while keeping newest 2 assistant turns intact.
const overBudget = buildSampleMessages();
compactToolHistory(overBudget, 1000000, 4096);
assert.match(overBudget[2].tool_calls[0].function.arguments, /Earlier tool call/);
assert.match(overBudget[4].content, /早期工具结果已压缩/);
assert.equal(JSON.parse(overBudget[5].tool_calls[0].function.arguments).oldText, longCode);
assert.equal(JSON.parse(overBudget[7].tool_calls[0].function.arguments).content, longCode);

// 3. Rule #3 whole-file write guidance present.
const addendum = buildToolLoopSystemAddendum('C:\\temp\\demo');
assert.match(addendum, /整块新建 \+ 局部补丁/);

// 4. Localhost preview URL extraction picks loopback http URLs and skips external/unsafe ones.
const sampleOut = [
  'Server listening on http://127.0.0.1:4173/dashboard.',
  'Mirror: http://localhost:3000/api/health and http://127.0.0.1:4173/dashboard',
  'Ignore https://evil.example.com/phish and javascript:alert(1)',
].join('\n');
assert.deepEqual(extractLocalPreviewUrls(sampleOut), [
  'http://127.0.0.1:4173/dashboard',
  'http://localhost:3000/api/health',
]);

// 5. buildWorkspaceCommandEnv prepends current node.exe dir to PATH without duplicating.
{
  const fakeBinDir = path.dirname(process.execPath);
  const envAdded = buildWorkspaceCommandEnv({ PATH: 'C:\\Windows\\System32' }, process.execPath);
  const key = Object.keys(envAdded).find((k) => k.toLowerCase() === 'path');
  assert.equal(envAdded[key].split(path.delimiter)[0], fakeBinDir);

  const envDedup = buildWorkspaceCommandEnv({ [key]: `${fakeBinDir}${path.delimiter}C:\\Windows` }, process.execPath);
  const count = envDedup[key].split(path.delimiter).filter((p) => path.resolve(p).toLowerCase() === path.resolve(fakeBinDir).toLowerCase()).length;
  assert.equal(count, 1, 'must not duplicate node dir when already present');
}

// 6. isReadOnlyBlockedCommand allows JS arrows/comparisons inside quoted `node -e` while blocking real writes.
assert.equal(isReadOnlyBlockedCommand('node --input-type=module -e "const fn = (a) => a > 0; console.log(fn(1))"'), false);
assert.equal(isReadOnlyBlockedCommand('node --check a.mjs 2>&1'), false);
assert.equal(isReadOnlyBlockedCommand('echo hi > a.txt'), true);
assert.equal(isReadOnlyBlockedCommand('cat a >> b.txt'), true);
assert.equal(isReadOnlyBlockedCommand('rm -rf tmp'), true);
assert.equal(isReadOnlyBlockedCommand('powershell -Command "Remove-Item a.txt"'), true);
assert.equal(isReadOnlyBlockedCommand('git commit -m "x"'), true);

// 7. isGuaranteedReadOnlyCommand: allows pure inspection commands, rejects writes/scripts/unclosed quotes.
assert.equal(isGuaranteedReadOnlyCommand('git status --short && git diff --stat | head -n 5'), true);
assert.equal(isGuaranteedReadOnlyCommand('git -C repo log -n 3 2>&1'), true);
assert.equal(isGuaranteedReadOnlyCommand('dir; Get-Content foo.js'), true);
assert.equal(isGuaranteedReadOnlyCommand('node --version'), true);
assert.equal(isGuaranteedReadOnlyCommand('git branch -D tmp'), false);
assert.equal(isGuaranteedReadOnlyCommand('find . -name "*.js" -delete'), false);
assert.equal(isGuaranteedReadOnlyCommand('sort -o out.txt in.txt'), false);
assert.equal(isGuaranteedReadOnlyCommand('node check.mjs'), false);
assert.equal(isGuaranteedReadOnlyCommand('git status && rm -f tmp.txt'), false);
assert.equal(isGuaranteedReadOnlyCommand('echo "$(rm -rf /)"'), false);
assert.equal(isGuaranteedReadOnlyCommand('echo "unclosed'), false);
assert.equal(splitShellCommandSegments('node -e "const x = 1; assert(x);"')?.length, 1);

// 8. compactToolHistory: 16k default ceiling & superseded same-path read/write folding.
{
  const repeatedMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'prompt' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'r1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/dup.js' }) } },
        { id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'src/dup.js', content: 'x'.repeat(500) }) } },
      ],
    },
    { role: 'tool', tool_call_id: 'r1', content: 'READ_1_' + 'y'.repeat(400) },
    { role: 'tool', tool_call_id: 'w1', content: '✅ written v1' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'e2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'src/dup.js', oldText: 'a', newText: 'b' }) } },
      ],
    },
    { role: 'tool', tool_call_id: 'e2', content: '✅ edited v2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'done', type: 'function', function: { name: 'list_dir', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'done', content: 'src/' },
  ];
  compactToolHistory(repeatedMsgs, 128000, 0);
  assert.match(repeatedMsgs[3].content, /早期重复读取已折叠/);
  assert.match(repeatedMsgs[2].tool_calls[1].function.arguments, /Superseded by later edit\/write/);
  assert.match(repeatedMsgs[5].tool_calls[0].function.arguments, /"oldText":"a"/, 'newer turn remains intact');

  // >16k ceiling triggers compaction even with large contextWindow
  const over16kMsgs = buildSampleMessages();
  over16kMsgs.splice(5, 0, { role: 'tool', tool_call_id: 'pad', content: 'z'.repeat(70000) });
  compactToolHistory(over16kMsgs, 200000, 0);
  assert.match(over16kMsgs[2].tool_calls[0].function.arguments, /Earlier tool call/);
}

// 9. nudgeEarly triggers convergence nudge at step 8 instead of 12.
{
  let step = 0;
  let sawNudge8 = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    nudgeEarly: true,
    invokeModel: async (msgs) => {
      if (msgs.some((m) => typeof m.content === 'string' && m.content.includes('已执行 8 步工具调用'))) {
        sawNudge8 = true;
      }
      step += 1;
      if (step <= 9) {
        return { toolCalls: [{ id: `t_${step}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _n: step }) } }] };
      }
      return { text: 'done' };
    },
  });
  assert.equal(res.text, 'done');
  assert.equal(sawNudge8, true);
}

// 10. compactToolHistory: compactRunCommands proactively folds old run_command outputs & softCapTokens enforces tighter ceiling.
{
  const longCmdOut = `HEAD_START_${'X'.repeat(900)}_TAIL_END`;
  const recentCmdOut = `RECENT_OUT_${'Y'.repeat(700)}_END`;
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'prompt' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'rc_old', type: 'function', function: { name: 'run_command', arguments: '{"command":"node old.mjs"}' } }] },
    { role: 'tool', tool_call_id: 'rc_old', content: longCmdOut },
    { role: 'assistant', content: null, tool_calls: [{ id: 'rc_mid', type: 'function', function: { name: 'run_command', arguments: '{"command":"node mid.mjs"}' } }] },
    { role: 'tool', tool_call_id: 'rc_mid', content: 'mid ok' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'rc_recent', type: 'function', function: { name: 'run_command', arguments: '{"command":"node recent.mjs"}' } }] },
    { role: 'tool', tool_call_id: 'rc_recent', content: recentCmdOut },
    { role: 'assistant', content: null, tool_calls: [{ id: 'rc_last', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } }] },
    { role: 'tool', tool_call_id: 'rc_last', content: 'last ok' },
  ];
  compactToolHistory(msgs, 128000, 0, { softCapTokens: 8500, compactRunCommands: true });
  assert.match(msgs[3].content, /早期命令输出已折叠/, 'older run_command output >500 chars is folded even under softCap');
  assert.ok(msgs[3].content.startsWith('HEAD_START_') && msgs[3].content.endsWith('_TAIL_END'), 'keeps head and tail of folded command output');
  assert.equal(msgs[7].content, recentCmdOut, 'last 2 turns stay uncompressed');

  const tightMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'prompt' },
  ];
  for (let i = 0; i < 6; i += 1) {
    tightMsgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `tight_${i}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', i }) } }] });
    tightMsgs.push({ role: 'tool', tool_call_id: `tight_${i}`, content: `L${i}_` + 'Z'.repeat(3000) });
  }
  compactToolHistory(tightMsgs, 200000, 0, { softCapTokens: 4500 });
  const totalBytesAfter = tightMsgs.reduce((acc, m) => acc + Buffer.byteLength(String(m.content || ''), 'utf8'), 0);
  assert.ok(totalBytesAfter < 25000, `tight softCapTokens compressed older turns (remaining bytes=${totalBytesAfter})`);
}

// 11. runOpenAiToolLoop: custom nudgeFirst/nudgeSecond triggers early step nudge at step 6.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let step = 0;
  let sawEarlyNudgeAt5 = false;
  let sawEarlyNudgeAt6 = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: wsDir,
    nudgeFirst: 6,
    nudgeSecond: 10,
    invokeModel: async (msgs) => {
      const lastTxt = String(msgs[msgs.length - 1]?.content || '');
      if (step === 5 && lastTxt.includes('效率提醒')) sawEarlyNudgeAt5 = true;
      if (step === 6 && lastTxt.includes('已执行 6 步工具调用')) sawEarlyNudgeAt6 = true;
      step += 1;
      if (step <= 6) {
        return { toolCalls: [{ id: `nudge_${step}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _n: step }) } }] };
      }
      return { text: 'VERDICT: PASS\ndone' };
    },
  });
  assert.equal(sawEarlyNudgeAt5, false, 'must not nudge before step 6');
  assert.equal(sawEarlyNudgeAt6, true, 'nudgeFirst=6 triggers efficiency nudge right at 6 tool calls');
  assert.match(res.text, /VERDICT: PASS/);
}

// 12. runOpenAiToolLoop: finalizeOnStepCap converts hardMaxSteps cap into final tools:null verdict turn.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let step = 0;
  let sawNoToolsFinalTurn = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: wsDir,
    hardMaxSteps: 2,
    graceSteps: 0,
    finalizeOnStepCap: true,
    compactSoftCapTokens: 8500,
    compactRunCommands: true,
    invokeModel: async (msgs, opts) => {
      if (opts?.tools === null) {
        sawNoToolsFinalTurn = true;
        assert.ok(msgs.some((m) => String(m.content || '').includes('步数上限（2 步）')), 'final summary turn explains step cap');
        return { text: 'VERDICT: PASS\n基于现有证据通过' };
      }
      step += 1;
      return { toolCalls: [{ id: `cap_${step}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _c: step }) } }] };
    },
  });
  assert.equal(sawNoToolsFinalTurn, true, 'finalizeOnStepCap triggers final tools:null completion instead of throwing');
  assert.equal(res.toolSteps, 2);
  assert.match(res.text, /VERDICT: PASS/);
}

// 13. runOpenAiToolLoop: maxSameFileReads intercepts unmodified repeats, resets on write/edit, and breaks into tools:null finalization.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-read-breaker-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'line1\nline2\n', 'utf8');
    let step = 0;
    let sawBreakerFinal = false;
    let sawIntercept3 = false;
    let sawResetReadAfterWrite = false;
    const res = await runOpenAiToolLoop({
      systemPrompt: 'sys',
      userPrompt: 'prompt',
      workspaceDir: tmpDir,
      maxSameFileReads: 2,
      invokeModel: async (msgs, opts) => {
        if (opts?.tools === null) {
          sawBreakerFinal = true;
          assert.ok(msgs.some((m) => String(m.content || '').includes('防重读保护')), 'breaker convergence prompt mentions 防重读保护');
          return { text: 'VERDICT: PASS\n重读保护收敛' };
        }
        const lastTool = msgs.filter((m) => m.role === 'tool').slice(-1)[0];
        const lastTxt = String(lastTool?.content || '');
        if (step === 3 && lastTxt.includes('[重复读取拦截]')) sawIntercept3 = true;
        if (step === 6 && !lastTxt.includes('[重复读取拦截]') && lastTxt.includes('updated1')) sawResetReadAfterWrite = true;
        step += 1;
        if (step <= 4) {
          // reads 1, 2 (allowed); 3, 4 (blocked: redundantReadBlocks=2)
          return { toolCalls: [{ id: `rb_${step}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt', startLine: 1, endLine: 2, _s: step }) } }] };
        }
        if (step === 5) {
          return { toolCalls: [{ id: `rb_${step}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: 'updated1\n' }) } }] };
        }
        // reads after write: 6 (allowed #1), 7 (allowed #2), 8 (blocked #3), 9 (blocked #4 -> hits >=4 breaker)
        return { toolCalls: [{ id: `rb_${step}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt', _s: step }) } }] };
      },
    });
    assert.equal(sawIntercept3, true, '3rd unmodified read of same file must be intercepted');
    assert.equal(sawResetReadAfterWrite, true, 'write_file resets same-file read counter');
    assert.equal(sawBreakerFinal, true, '4 redundant reads trigger anti-amnesia finalization');
    assert.match(res.text, /VERDICT: PASS/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// 14. runOpenAiToolLoop: maxTotalToolCalls caps multi-tool turns cleanly with finalizeOnStepCap.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let turn = 0;
  let sawToolCapFinal = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: wsDir,
    maxTotalToolCalls: 3,
    finalizeOnStepCap: true,
    invokeModel: async (msgs, opts) => {
      if (opts?.tools === null) {
        sawToolCapFinal = true;
        assert.ok(msgs.some((m) => String(m.content || '').includes('工具调用总次数已达到上限')), 'final summary explains maxTotalToolCalls');
        return { text: 'VERDICT: PASS\n工具总次数上限收敛' };
      }
      turn += 1;
      return {
        toolCalls: [
          { id: `tc_${turn}_a`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _t: turn, idx: 1 }) } },
          { id: `tc_${turn}_b`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _t: turn, idx: 2 }) } },
        ],
      };
    },
  });
  assert.equal(sawToolCapFinal, true);
  assert.equal(res.toolSteps, 4);
  assert.match(res.text, /VERDICT: PASS/);
}

// 15. runOpenAiToolLoop: maxTaskTokens triggers forced finalization when prompt+completion exceeds budget.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let turn = 0;
  let sawTokenCapFinal = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: wsDir,
    maxTaskTokens: 1000,
    invokeModel: async (msgs, opts) => {
      if (opts?.tools === null) {
        sawTokenCapFinal = true;
        assert.ok(msgs.some((m) => String(m.content || '').includes('累计 Token 已达到安全上限')), 'final summary explains maxTaskTokens');
        return { text: 'VERDICT: PASS\nToken上限收敛', promptTokens: 500, completionTokens: 50 };
      }
      turn += 1;
      return {
        promptTokens: 700,
        completionTokens: 400,
        toolCalls: [{ id: `tok_${turn}`, type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _k: turn }) } }],
      };
    },
  });
  assert.equal(sawTokenCapFinal, true);
  assert.equal(res.toolSteps, 1);
  assert.equal(res.usage.totalTokens, 1650);
  assert.match(res.text, /VERDICT: PASS/);
}

// 16. runOpenAiToolLoop: run_command read-only Get-Content loop is blocked by maxSameFileReads & hitReadLoopBreaker.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let turn = 0;
  let sawReadLoopFinal = false;
  let sawBlockedMsg = false;
  const res = await runOpenAiToolLoop({
    systemPrompt: 'sys',
    userPrompt: 'prompt',
    workspaceDir: wsDir,
    maxSameFileReads: 2,
    hardMaxSteps: 20,
    finalizeOnStepCap: true,
    invokeModel: async (msgs, opts) => {
      if (msgs.some((m) => m.role === 'tool' && String(m.content || '').includes('[重复读取拦截]'))) {
        sawBlockedMsg = true;
      }
      if (opts?.tools === null) {
        sawReadLoopFinal = true;
        return { text: 'VERDICT: DONE\n防重读收敛' };
      }
      turn += 1;
      return {
        toolCalls: [{
          id: `rc_${turn}`,
          type: 'function',
          function: {
            name: 'run_command',
            arguments: JSON.stringify({ command: `Get-Content -Path package.json -TotalCount ${10 + turn}` }),
          },
        }],
      };
    },
  });
  assert.equal(sawBlockedMsg, true, 'repeated Get-Content should trigger [重复读取拦截]');
  assert.equal(sawReadLoopFinal, true, '4th repeated read-command block should trigger read-loop breaker');
  assert.equal(res.hitReadLoopBreaker, true);
}

// 17. runOpenAiToolLoop: maxZeroWriteSteps throws isSpinCircuitBreak & isZeroWriteSpin on writable tasks with 0 writes.
{
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let turn = 0;
  let sawWarn = false;
  let caught = null;
  try {
    await runOpenAiToolLoop({
      systemPrompt: 'sys',
      userPrompt: 'prompt',
      workspaceDir: wsDir,
      maxZeroWriteSteps: 10,
      hardMaxSteps: 40,
      finalizeOnStepCap: true,
      invokeModel: async (msgs) => {
        if (msgs.some((m) => m.role === 'tool' && String(m.content || '').includes('[⚡ 零写入预警]'))) {
          sawWarn = true;
        }
        turn += 1;
        return {
          toolCalls: [{
            id: `zw_${turn}`,
            type: 'function',
            function: { name: 'list_dir', arguments: JSON.stringify({ path: '.', _seq: turn }) },
          }],
        };
      },
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'should throw on maxZeroWriteSteps');
  assert.equal(caught.isSpinCircuitBreak, true);
  assert.equal(caught.isZeroWriteSpin, true);
  assert.equal(caught.collabSideEffectsPossible, false);
  assert.equal(sawWarn, true, 'should emit zero-write warning before hard circuit break');
  assert.equal(turn, 10);
}

// 18. shouldEscalateLightRework & resolveReviewReworkTargets: zero-write worker-light escalates to worker-strong/lead.
{
  const { shouldEscalateLightRework, resolveReviewReworkTargets } = await import('./platform-collab.js');
  const lightMember = { id: 'm-light', name: 'WeakBot', role: 'worker-light', enabled: true };
  const strongMember = { id: 'm-strong', name: 'StrongBot', role: 'worker-strong', enabled: true, priority: 8 };
  const leadMember = { id: 'm-lead', name: 'LeadBot', role: 'lead', enabled: true };
  const zeroWriteTarget = {
    member: lightMember,
    task: { title: 'Edit UI', instruction: 'Update button', files: ['a.js'], changedFiles: [] },
    output: 'did nothing',
  };
  assert.equal(shouldEscalateLightRework(zeroWriteTarget, 0, '未修改文件'), true, 'zero-write writable light task must escalate');
  assert.equal(shouldEscalateLightRework({ member: lightMember, task: { readOnly: true, changedFiles: [] } }, 0, ''), false, 'readonly light task should not escalate for zero writes');
  const escalated = resolveReviewReworkTargets({
    rawTargets: [zeroWriteTarget],
    taskRoute: { route: 'single-exec', executor: lightMember },
    lead: leadMember,
    leadCanExecute: true,
    allDoers: [lightMember, strongMember],
    revRound: 0,
    reviewText: '未改动代码',
  });
  assert.equal(escalated.length, 1);
  assert.equal(escalated[0].member.id, strongMember.id, 'zero-write light worker should escalate to worker-strong even on single-exec revRound 0');
}

// 19. P0-1 / P0-2 / P1-3 upgrades: fingerprint ignores .collab-scratch, Node test auto-discovery, cheap scout & light->strong cascade.
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { buildWorkspaceFingerprint } = await import('./collab/member-sessions.js');
  const { runHostRepoTestAsync } = await import('./collab/host-test-runner.js');
  const {
    resolveHostNodeTestArgs,
    pickCheapScoutForStrongTask,
    buildCheapScoutPrompt,
    resolveGreenFixActor,
  } = await import('./platform-collab.js');

  // 19a. buildWorkspaceFingerprint ignores .collab-scratch probe files
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-p01-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ name: 'p01-test', type: 'module' }));
    fs.mkdirSync(path.join(tmpRepo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'test', 'sample.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1 + 1, 2));\n");
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });

    const fpBefore = await buildWorkspaceFingerprint(tmpRepo);
    fs.mkdirSync(path.join(tmpRepo, '.collab-scratch', 'attempt-abc'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, '.collab-scratch', 'attempt-abc', 'review_probe.mjs'), 'console.log("ok");\n');
    const fpAfter = await buildWorkspaceFingerprint(tmpRepo);
    assert.equal(fpAfter, fpBefore, '.collab-scratch probe files must NOT invalidate workspace fingerprint');

    // 19b. runHostRepoTestAsync auto-discovers test/*.test.mjs when package.json has no scripts.test
    const hv = await runHostRepoTestAsync(tmpRepo, [], { resolveNodeArgs: resolveHostNodeTestArgs });
    assert.equal(hv.executed, true, 'should auto-discover Node test files when scripts.test is absent');
    assert.equal(hv.exitCode, 0);
    assert.equal(hv.countsAsStandardPass, true);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 19c. pickCheapScoutForStrongTask & buildCheapScoutPrompt
  const lead = { id: 'm-lead', name: 'Lead', role: 'lead', enabled: true };
  const light = { id: 'm-light', name: 'Scout', role: 'worker-light', enabled: true, priority: 6 };
  const strong = { id: 'm-strong', name: 'Surgeon', role: 'worker-strong', enabled: true, priority: 9 };
  const longPrompt = '请修复多模块并发状态机与持久化恢复中的边界缺陷，要求先定位核心调用链、补齐单测并确保全部既有回归测试通过。'.repeat(5);
  assert.equal(
    pickCheapScoutForStrongTask({ taskRoute: { route: 'lead' }, executor: lead, allDoers: [light, strong], room: { workspaceDir: 'C:/repo' }, prompt: longPrompt })?.id,
    light.id,
    'should pick worker-light scout before strong lead execution',
  );
  assert.equal(
    pickCheapScoutForStrongTask({ taskRoute: { route: 'lead' }, executor: lead, allDoers: [light], room: { workspaceDir: 'C:/repo', disableAutoFailover: true }, prompt: longPrompt }),
    null,
    'disableAutoFailover=true must skip cheap scout',
  );
  assert.match(buildCheapScoutPrompt({ prompt: 'fix bug', requiredTests: ['npm test'] }), /只读前置侦察兵/);

  // 19d. resolveGreenFixActor cascades worker-light -> worker-strong on real code failure / zero-write
  assert.equal(
    resolveGreenFixActor({
      route: 'single-exec',
      executor: light,
      canUseExecutor: true,
      lead,
      leadCanExecute: true,
      disableAutoFailover: false,
      allDoers: [light, strong],
      preReviewVerifyClass: { tier: 'required_failed' },
    })?.id,
    strong.id,
    'worker-light failing required tests should cascade to worker-strong',
  );
  assert.equal(
    resolveGreenFixActor({
      route: 'single-exec',
      executor: light,
      canUseExecutor: true,
      lead,
      leadCanExecute: true,
      disableAutoFailover: true,
      allDoers: [light, strong],
      preReviewVerifyClass: { tier: 'required_failed' },
    })?.id,
    light.id,
    'disableAutoFailover=true must keep worker-light without cascading',
  );
}

// 20. Dragon Mom P0/P1 hardening: non-readonly run_command sets collabSideEffectsPossible, Jest/Vitest skip node --test, nested .collab-scratch detected, host-green still blocks reviewer failure.
{
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { buildWorkspaceFingerprint } = await import('./collab/member-sessions.js');
  const { runHostRepoTestAsync } = await import('./collab/host-test-runner.js');
  const { evaluatePostReviewPassEligibility } = await import('./platform-collab.js');

  // 20a. maxZeroWriteSteps marks collabSideEffectsPossible=true when a non-readonly run_command executed
  const wsDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  let turn = 0;
  let caughtSideFx = null;
  try {
    await runOpenAiToolLoop({
      systemPrompt: 'sys',
      userPrompt: 'prompt',
      workspaceDir: wsDir,
      maxZeroWriteSteps: 3,
      hardMaxSteps: 10,
      invokeModel: async () => {
        turn += 1;
        return {
          toolCalls: [{
            id: `sfx_${turn}`,
            type: 'function',
            function: {
              name: 'run_command',
              arguments: JSON.stringify({ command: turn === 1 ? 'node -e "process.exit(0)"' : `echo step_${turn}` }),
            },
          }],
        };
      },
    });
  } catch (err) {
    caughtSideFx = err;
  }
  assert.ok(caughtSideFx?.isZeroWriteSpin, 'should throw isZeroWriteSpin');
  assert.equal(caughtSideFx.collabSideEffectsPossible, true, 'non-readonly run_command must keep collabSideEffectsPossible=true');

  // 20b. Jest/Vitest repo must NOT auto-run node --test, and nested .collab-scratch is NOT ignored by fingerprint
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dm-p0-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ name: 'vitest-repo', devDependencies: { vitest: '^1.0.0' } }));
    fs.mkdirSync(path.join(tmpRepo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'test', 'app.test.js'), 'describe("x", () => {});\n');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });

    const hvVitest = await runHostRepoTestAsync(tmpRepo, []);
    assert.equal(hvVitest.executed, false, 'vitest repo must NOT mis-run node --test');

    const fp1 = await buildWorkspaceFingerprint(tmpRepo, { bypassCache: true });
    fs.mkdirSync(path.join(tmpRepo, 'sub', '.collab-scratch'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'sub', '.collab-scratch', 'leak.js'), 'export const x = 1;\n');
    const fp2 = await buildWorkspaceFingerprint(tmpRepo, { bypassCache: true });
    assert.notEqual(fp2, fp1, 'nested sub/.collab-scratch must NOT be ignored by root-anchored fingerprint filter');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 20c. Host-green still blocks delivery when reviewer probe detects a real defect (exitCode !== 0)
  const elig = evaluatePostReviewPassEligibility({
    postReviewGate: { status: 'passed' },
    taskOnlyGate: { status: 'passed', hasStandardPass: true },
    hostClass: { tier: 'passed', mustOverridePass: false },
    activeReviewTask: { testResults: { 'node .collab-scratch/probe.mjs': { exitCode: 1, stale: false, blocked: false } } },
    permissionMode: 'full',
    workspaceChangedAfterVerify: false,
    reviewerHasLocalTools: true,
  });
  assert.equal(elig.allowed, false);
  assert.equal(elig.block, true, 'real defect caught by reviewer must still block even when host tests passed');
}

console.log('ALL_COMPACT_TOOL_HISTORY_TESTS_PASSED');
