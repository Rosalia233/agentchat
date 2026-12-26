// Only metadata goes in rooms.json. No raw model/tool messages, secrets or binary attachments.
export function startRecovery(room, run, prompt) {
  const previous = run.resumeFrom;
  room.runRecovery = {
    originalRunId: run.runId, prompt, rootPrompt: run.rootPrompt || prompt,
    notes: run.notes || [], priorUsageCollector: run.usageCollector || previous?.priorUsageCollector || [],
    assistantDispatch: run.assistantDispatch, guidance: previous?.guidance,
    localExecution: run.localExecution, triggeredBy: run.triggeredBy,
    startedAt: Date.now(), toolsCompleted: previous?.toolsCompleted || 0,
    recentFiles: [...(previous?.recentFiles || [])], pending: [], hasCurrentTasks: false,
    workspaceDir: room.workspaceDir || '', attachmentsRequired: !!run.attachments?.length && !previous?.guidance?.attachments?.length,
  };
}

export function recordStep(room, run, entry) {
  const info = room.runRecovery;
  if (!info || !run || info.originalRunId !== run.runId || run.controller.signal.aborted) return;
  const uncertain = !['read_file', 'list_dir', 'search_text', 'load_skill', 'memory_get', 'memory_search'].includes(entry.tool);
  if (entry.status === 'running') {
    if (uncertain) info.pending.push(entry.id);
    return uncertain;
  }
  info.pending = info.pending.filter(id => id !== entry.id);
  info.toolsCompleted++;
  // Don't record command lines or write bodies in the recovery note.
  if (entry.path && ['read_file', 'edit_file', 'write_file'].includes(entry.tool)) {
    const p = String(entry.path).replace(/[\r\n]/g, '').slice(0, 240);
    info.recentFiles = [...info.recentFiles.filter(x => x !== p), p].slice(-24);
  }
  info.lastTool = entry.tool;
  info.lastStatus = entry.status;
  return uncertain || info.toolsCompleted % 5 === 0;
}

export function recoverInterrupted(room, now = Date.now()) {
  const info = room.runRecovery;
  if (!info?.originalRunId) return false;
  delete room.runRecovery;
  if (room.pausedRun) return false;
  const { pending, hasCurrentTasks, ...snapshot } = info;
  const tasks = hasCurrentTasks && Array.isArray(room.tasks) ? room.tasks.filter(Boolean) : [];
  const uncertain = !!pending?.length || tasks.some(t => t.replayUnsafe && t.status !== 'done');
  room.pausedRun = {
    ...snapshot, recoveryPending: uncertain, recovered: true, pausedAt: now,
    stage: uncertain ? '中断时有未确认的操作，请核对现场' : '已保存中断进度，可继续执行',
    tasks: tasks.map(task => task.status === 'running' ? { ...task, status: 'pending' } : { ...task }),
  };
  return true;
}

export function resumeNote(snapshot) {
  if (!snapshot?.toolsCompleted) return '';
  return '\n【断点记录，仅作参考】已返回 ' + snapshot.toolsCompleted + ' 次工具结果，最近涉及 ' +
    JSON.stringify(snapshot.recentFiles || []) + '。先核对磁盘现状和测试结果，再继续未完成的工作。不要重复已完成的操作。';
}
