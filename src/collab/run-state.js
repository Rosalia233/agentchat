export function commitUsageOnce(room, run, collector, aggregateRunUsage) {
  if (!room || !Array.isArray(collector) || !collector.length) return null;
  if (run?.usageCommitted) return room.lastRunUsage || null;
  if (run) run.usageCommitted = true;
  const runUsage = aggregateRunUsage(collector);
  room.lastRunUsage = runUsage;
  if (!room.usageTotals) {
    room.usageTotals = { apiPromptTokens: 0, apiCompletionTokens: 0, apiTotalTokens: 0, subscriptionCalls: 0 };
  }
  room.usageTotals.apiPromptTokens = (Number(room.usageTotals.apiPromptTokens) || 0) + (Number(runUsage.totals.apiPromptTokens) || 0);
  room.usageTotals.apiCompletionTokens = (Number(room.usageTotals.apiCompletionTokens) || 0) + (Number(runUsage.totals.apiCompletionTokens) || 0);
  room.usageTotals.apiTotalTokens = (Number(room.usageTotals.apiTotalTokens) || 0) + (Number(runUsage.totals.apiTotalTokens) || 0);
  room.usageTotals.subscriptionCalls = (Number(room.usageTotals.subscriptionCalls) || 0) + (Number(runUsage.totals.subscriptionCalls) || 0);
  return runUsage;
}

export function clearStoppedRun(stoppedRunIds, runId) {
  if (stoppedRunIds && runId) {
    stoppedRunIds.delete(runId);
  }
}

export function shouldPauseForGuidance(input) {
  return input?.interrupt !== false;
}

export function buildGuidanceResume({ run, text, rootGoal, source = '总指挥' }) {
  const rootPrompt = String(rootGoal || run.rootPrompt || run.prompt || '').trim();
  const note = source === '总指挥' ? text : `[${source}] ${text}`;
  const resumeFrom = {
    originalRunId: run.runId,
    prompt: run.prompt,
    rootPrompt,
    stage: run.currentPhase || run.resumeFrom?.stage || '执行阶段',
    tasks: (run.tasks || run.resumeFrom?.tasks || []).map((task) => ({
      ...task,
      status: task.status === 'running' ? 'pending' : task.status,
    })),
    notes: [...(run.notes || []), note],
    priorUsageCollector: [...(run.usageCommitted ? [] : (run.usageCollector || run.resumeFrom?.priorUsageCollector || []))],
  };
  const nextPrompt = rootPrompt
    ? `【原任务目标】\n${rootPrompt}\n\n【${source}的运行中补充】\n${text}`
    : note;
  return { resumeFrom, nextPrompt };
}
