/**
 * Planning watchdog & lightweight supervisor patrol helpers for AgentChat collab.
 *
 * Replaces fixed 240s wall-clock aborts during complex planning with:
 * - Inactivity (stall) detection bumped on every streamed chunk
 * - Relaxed hard ceiling
 * - Optional periodic (120s) ultra-low-token reviewer health peek
 * - Zero-token / low-reasoning fast paths for execution-phase patrol checks
 */

/**
 * Parse the 1-line JSON health check verdict returned by a reviewer during planning.
 * Defaults to `{ status: 'ok', note }` on ambiguous replies so noisy text never false-kills planning.
 * @param {string} rawText
 * @returns {{ status: 'ok' | 'stalled', note: string }}
 */
export function parsePlanningHealthReply(rawText) {
  const src = String(rawText || '').trim();
  if (!src) return { status: 'ok', note: '' };

  const normalize = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const rawStatus = String(obj.status || obj.state || '').trim().toLowerCase();
    const status = ['stalled', 'stuck', 'hung'].includes(rawStatus) ? 'stalled' : 'ok';
    const note = String(obj.note || obj.summary || obj.reason || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    return { status, note };
  };

  const candidates = [];
  const fenced = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    if (fenced[i]?.[1]) candidates.push(fenced[i][1].trim());
  }
  const braces = src.match(/\{[\s\S]*\}/);
  if (braces?.[0]) candidates.push(braces[0].trim());
  candidates.push(src);

  for (const cand of candidates) {
    try {
      const parsed = normalize(JSON.parse(cand));
      if (parsed) return parsed;
    } catch {
      // try next candidate
    }
  }

  // Salvage truncated JSON only when status field explicitly matches stalled/stuck/hung
  const statusMatch = src.match(/"status"\s*:\s*"(stalled|stuck|hung|ok|running)"/i);
  if (statusMatch) {
    const rawStatus = statusMatch[1].toLowerCase();
    const noteMatch = src.match(/"note"\s*:\s*"([^"\r\n]{1,40})/);
    return {
      status: ['stalled', 'stuck', 'hung'].includes(rawStatus) ? 'stalled' : 'ok',
      note: noteMatch ? noteMatch[1].trim() : '',
    };
  }

  return { status: 'ok', note: '' };
}

/**
 * Create a planning phase watchdog combining:
 * - Inactivity timeout (reset by `touch()` on genuine stream output growth)
 * - Relaxed hard wall-clock ceiling (0 disables hard ceiling while keeping idle guard)
 * - Optional periodic lightweight reviewer health peek with anti-false-kill guard
 */
export function createPlanningWatchdog({
  hardTimeoutMs = 600000,
  idleTimeoutMs = 180000,
  healthCheckIntervalMs = 120000,
  maxHealthChecks = 3,
  minIdleSecForStallAbort = 60,
  parentSignal = null,
  onHealthCheck = null,
  onAbort = null,
} = {}) {
  const ac = new AbortController();
  const startedAt = Date.now();
  const effectiveHardMs = hardTimeoutMs === 0 ? 0 : Math.max(10, Number(hardTimeoutMs) || 600000);
  const effectiveIdleMs = idleTimeoutMs === 0 ? 0 : Math.max(10, Number(idleTimeoutMs) || 180000);
  const effectiveCheckMs = Number(healthCheckIntervalMs) > 0 ? Math.max(10, Number(healthCheckIntervalMs)) : 0;
  const effectiveMaxChecks = Number(maxHealthChecks) > 0 ? Math.round(Number(maxHealthChecks)) : 0;
  const minIdleMsForAbort = Math.max(0, Number(minIdleSecForStallAbort ?? 60)) * 1000;

  let lastActivityAt = startedAt;
  let latestText = '';
  let abortReason = '';
  let abortNote = '';
  let healthChecksDone = 0;
  let healthCheckInFlight = false;
  let consecutiveStalled = 0;
  let lastCheckedChars = 0;
  let stopped = false;

  let idleTimer = null;
  let hardTimer = null;
  let healthTimer = null;

  const getState = () => {
    const now = Date.now();
    return {
      abortReason,
      abortNote,
      healthChecksDone,
      elapsedSec: Math.max(0, Math.round((now - startedAt) / 1000)),
      idleSec: Math.max(0, Math.round((now - lastActivityAt) / 1000)),
      textChars: latestText.length,
    };
  };

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  };

  const onParentAbort = () => {
    clearTimers();
    if (!abortReason) {
      abortReason = 'parent';
      abortNote = '外部信号中止规划';
    }
    if (!ac.signal.aborted) {
      try {
        ac.abort(parentSignal?.reason || new Error('协作已被中止'));
      } catch {
        // ignore double abort
      }
    }
  };

  const triggerAbort = (reason, note) => {
    if (stopped || ac.signal.aborted) return;
    abortReason = reason;
    abortNote = note || reason;
    clearTimers();
    if (parentSignal) {
      try { parentSignal.removeEventListener('abort', onParentAbort); } catch {}
    }
    try {
      ac.abort(new Error(abortNote));
    } catch {
      // ignore
    }
    if (typeof onAbort === 'function') {
      try { onAbort(getState()); } catch {}
    }
  };

  const armIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (stopped || ac.signal.aborted || effectiveIdleMs <= 0) return;
    idleTimer = setTimeout(() => {
      const idleSec = Math.max(1, Math.round(effectiveIdleMs / 1000));
      triggerAbort('idle', `连续 ${idleSec} 秒无新输出`);
    }, effectiveIdleMs);
    idleTimer.unref?.();
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
      return {
        signal: ac.signal,
        touch: () => {},
        stop: () => { stopped = true; clearTimers(); },
        getLatestText: () => latestText,
        getState,
      };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  armIdleTimer();

  if (effectiveHardMs > 0) {
    hardTimer = setTimeout(() => {
      const hardSec = Math.max(1, Math.round(effectiveHardMs / 1000));
      triggerAbort('hard', `总耗时超过 ${hardSec} 秒上限`);
    }, effectiveHardMs);
    hardTimer.unref?.();
  }

  if (typeof onHealthCheck === 'function' && effectiveCheckMs > 0 && effectiveMaxChecks > 0) {
    healthTimer = setInterval(async () => {
      if (stopped || ac.signal.aborted || healthCheckInFlight || healthChecksDone >= effectiveMaxChecks) {
        return;
      }
      healthCheckInFlight = true;
      healthChecksDone += 1;
      const checkIndex = healthChecksDone;
      const now = Date.now();
      const charsBefore = latestText.length;
      const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
      const idleSec = Math.max(0, Math.round((now - lastActivityAt) / 1000));
      const tailSnippet = latestText.slice(-280);
      try {
        const rawVerdict = await onHealthCheck({
          checkIndex,
          maxChecks: effectiveMaxChecks,
          elapsedSec,
          idleSec,
          textChars: charsBefore,
          tailSnippet,
          signal: ac.signal,
        });
        if (stopped || ac.signal.aborted) return;
        const verdict = typeof rawVerdict === 'string'
          ? parsePlanningHealthReply(rawVerdict)
          : parsePlanningHealthReply(JSON.stringify(rawVerdict || { status: 'ok' }));
        if (verdict.status === 'stalled') {
          const idleMsNow = Date.now() - lastActivityAt;
          const grewSinceLastCheck = latestText.length > lastCheckedChars;
          consecutiveStalled += 1;
          if (idleMsNow >= minIdleMsForAbort || (consecutiveStalled >= 2 && !grewSinceLastCheck)) {
            triggerAbort('reviewer_stalled', verdict.note || '审查轻巡确认主控已停滞');
            return;
          }
        } else {
          consecutiveStalled = 0;
        }
        lastCheckedChars = latestText.length;
      } catch {
        // Reviewer health check failure must never crash or abort lead planning
      } finally {
        healthCheckInFlight = false;
      }
    }, effectiveCheckMs);
    healthTimer.unref?.();
  }

  const touch = (fullText) => {
    if (stopped || ac.signal.aborted) return;
    if (typeof fullText !== 'string' || fullText.length === 0) return;
    if (fullText.length === latestText.length && fullText === latestText) return;
    latestText = fullText;
    lastActivityAt = Date.now();
    consecutiveStalled = 0;
    armIdleTimer();
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimers();
    if (parentSignal) {
      try { parentSignal.removeEventListener('abort', onParentAbort); } catch {}
    }
  };

  return {
    signal: ac.signal,
    touch,
    stop,
    getLatestText: () => latestText,
    getState,
  };
}

/**
 * Pick the safest fallback assignee when lead planning fails to produce JSON tasks.
 * Never dumps a complex timed-out plan onto `worker-light` if `lead` or `worker-strong` exists.
 */
export function pickPlanningFallbackAssignee({
  lead = null,
  leadCanExecute = false,
  allDoers = [],
  preferLight = false,
} = {}) {
  const enabled = (allDoers || []).filter((m) => m && m.enabled !== false);
  const byPriorityDesc = (list) => [...list].sort((a, b) => (Number(b.priority) || 5) - (Number(a.priority) || 5));

  if (preferLight) {
    const lights = byPriorityDesc(enabled.filter((m) => m.role === 'worker-light'));
    if (lights.length) return lights[0];
    const general = byPriorityDesc(enabled.filter((m) => m.role === 'worker'));
    if (general.length) return general[0];
    return enabled[0] || lead;
  }

  if (leadCanExecute && lead && lead.enabled !== false) {
    return lead;
  }
  const strongs = byPriorityDesc(enabled.filter((m) => m.role === 'worker-strong'));
  if (strongs.length) return strongs[0];
  const general = byPriorityDesc(enabled.filter((m) => m.role === 'worker'));
  if (general.length) return general[0];
  if (lead && lead.enabled !== false) return lead;
  return enabled[0] || lead;
}

/**
 * Enforce low reasoning effort and bounded output tokens on supervisor/reviewer patrol calls.
 * Preserves `'off'` if configured; otherwise downgrades `''` / `'medium'` / `'high'` / `'xhigh'` to `'low'`.
 */
export function buildLightSupervisorMember(sup, { maxTokens = 512 } = {}) {
  if (!sup || typeof sup !== 'object') return sup;
  const curEffort = String(sup.reasoningEffort || '').trim().toLowerCase();
  const cappedTokens = Number(sup.maxTokens) > 0
    ? Math.min(Number(sup.maxTokens), maxTokens)
    : maxTokens;
  return {
    ...sup,
    reasoningEffort: curEffort === 'off' ? 'off' : 'low',
    maxTokens: cappedTokens,
  };
}

/**
 * Decide whether an execution-phase supervisor check can safely skip the LLM call at zero token cost.
 */
export function canSkipSupervisorLlmCheck({
  observeOnly = false,
  force = false,
  runningMonitors = [],
  recentDiskFiles = [],
  now = Date.now(),
  activityWindowMs = 180000,
  hasRecentActivityFn = null,
  maxSpinStepsWithoutWrite = 12,
} = {}) {
  if (observeOnly) return { skip: true, reason: 'observe_only' };
  if (force) return { skip: false, reason: 'forced' };
  if (!Array.isArray(runningMonitors) || runningMonitors.length === 0) {
    return { skip: true, reason: 'no_running_monitors' };
  }
  const allHealthy = runningMonitors.every((mon) => {
    if (!mon) return true;
    const stepsWithoutWrite = Number(mon.stepsSinceLastWrite) || 0;
    if (stepsWithoutWrite >= maxSpinStepsWithoutWrite) return false;
    if (typeof hasRecentActivityFn === 'function') {
      return Boolean(hasRecentActivityFn(recentDiskFiles, [mon], now, activityWindowMs));
    }
    return false;
  });
  return allHealthy
    ? { skip: true, reason: 'all_active_healthy' }
    : { skip: false, reason: 'needs_llm_inspection' };
}

/**
 * Resolve dynamic planning timeout & convergence budgets.
 * Preserves dynamic idle/hard watchdog limits (never hard-truncating complex planning at 30s),
 * while bounding redundant exploration steps so planning converges briskly.
 */
export function resolvePlanningBudget({
  tier = 'complex',
  multiModuleParallel = false,
  room = null,
} = {}) {
  const isLight = String(tier || '').toLowerCase() === 'light';
  const rawComplexTimeout = room?.complexPlanningTimeoutMs;
  const hardTimeoutMs = isLight
    ? Math.max(10000, Math.min(120000, Math.round(Number(room?.lightPlanningTimeoutMs) || 20000)))
    : (rawComplexTimeout === 0
        ? 0
        : Math.max(60000, Math.min(1800000, Math.round(Number(rawComplexTimeout) || 600000))));
  const idleTimeoutMs = Math.max(30000, Math.min(600000, Math.round(Number(room?.planningIdleTimeoutMs) || 180000)));
  const healthCheckIntervalMs = Math.max(30000, Math.min(600000, Math.round(Number(room?.planningHealthCheckIntervalMs) || 120000)));
  const maxHealthChecks = multiModuleParallel ? 2 : 3;
  const maxPlanToolSteps = isLight ? 3 : (multiModuleParallel ? 4 : 6);
  return {
    isLight,
    hardTimeoutMs,
    idleTimeoutMs,
    healthCheckIntervalMs,
    maxHealthChecks,
    maxPlanToolSteps,
    compactConvergence: true,
  };
}

/**
 * Decide whether Phase 4 redundant second LLM synthesis can be safely skipped.
 * Never skips when blocked, env/quota degraded, disagreement unresolved, or test gate is not green/not-required.
 * For `singleTaskDirect`, requires either a passing review or an explicit `noReviewNeeded: true` exemption from the caller.
 */
export function shouldSkipRedundantSynthesis({
  mode = 'orchestrated',
  reviewAttempted = false,
  reviewPassed = false,
  allDoersSucceeded = false,
  envBlocked = false,
  quotaExhausted = false,
  blocked = false,
  testGateStatus = 'not-run',
  hasUnresolvedDisagreement = false,
  hasUserNotes = false,
  reviewerSelfEditsSafe = true,
  hasBlockedCleanup = false,
  singleTaskDirect = false,
  noReviewNeeded = false,
} = {}) {
  if (blocked) return { skip: false, reason: 'blocked' };
  if (envBlocked || quotaExhausted) return { skip: false, reason: 'degraded-run' };
  if (hasUnresolvedDisagreement) return { skip: false, reason: 'unresolved-disagreement' };
  if (hasBlockedCleanup) return { skip: false, reason: 'blocked-cleanup' };
  if (!allDoersSucceeded) return { skip: false, reason: 'doer-failed' };

  const normGate = String(testGateStatus ?? '').trim().toLowerCase();
  if (normGate !== 'passed' && normGate !== 'not-required') {
    return { skip: false, reason: `gate-${normGate || 'unknown'}` };
  }
  if (hasUserNotes) return { skip: false, reason: 'has-user-notes' };

  if (singleTaskDirect) {
    if (reviewAttempted && reviewPassed && reviewerSelfEditsSafe) {
      return { skip: true, reason: 'single-task-green-direct' };
    }
    if (noReviewNeeded === true) {
      return { skip: true, reason: 'single-task-no-review-direct' };
    }
    return { skip: false, reason: 'needs-review-before-direct-deliver' };
  }
  if (mode === 'orchestrated' && reviewAttempted && reviewPassed && reviewerSelfEditsSafe) {
    return { skip: true, reason: 'review-passed-direct-deliver' };
  }
  return { skip: false, reason: 'needs-lead-synthesis' };
}
