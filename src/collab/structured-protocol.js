/**
 * Structured output schemas, terminal submit tool specs, validators, and canonical
 * formatters for AgentChat collab HTTP/API model calls (Planning, Review, Patrol).
 */
import { parseReviewVerdictWithDiagnostics } from './verdict.js';

export const PLAN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    sharedContract: { type: 'string' },
    planSummary: { type: 'string' },
    directReply: { type: 'string' },
    fastDelegate: { type: 'boolean' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          assigneeId: { type: 'string' },
          title: { type: 'string' },
          complexity: { type: 'string', enum: ['simple', 'complex'] },
          size: { type: 'string', enum: ['small', 'medium', 'large', 'xlarge'] },
          files: { type: 'array', items: { type: 'string' } },
          weight: { type: 'number' },
          instruction: { type: 'string' },
          requiredTests: { type: 'array', items: { type: 'string' } },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
        required: ['assigneeId', 'title', 'instruction'],
      },
    },
  },
};

export const PLAN_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'collab_plan',
    strict: false,
    schema: PLAN_JSON_SCHEMA,
  },
};

export const REVIEW_VERDICT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'REWORK', 'BLOCKED'] },
    summary: { type: 'string' },
    verifiedChecks: { type: 'array', items: { type: 'string' } },
    defects: {
      type: 'array',
      description: '仅填必须返工的阻断缺陷（测试失败、需求漏项、契约破坏、真实逻辑/安全 Bug）；PASS 时必须为空数组',
      items: {
        type: 'object',
        properties: {
          member: { type: 'string' },
          file: { type: 'string' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
    nonBlockingNotes: {
      type: 'array',
      description: '非阻断小风险、风格/重构建议或流程备忘（如未 git add/暂存），可随 PASS 附带，严禁为此打回',
      items: { type: 'string' },
    },
  },
  required: ['verdict', 'summary'],
};

export const REVIEW_VERDICT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'collab_review_verdict',
    strict: false,
    schema: REVIEW_VERDICT_JSON_SCHEMA,
  },
};

export const SUPERVISOR_PATROL_JSON_SCHEMA = {
  type: 'object',
  properties: {
    percent: { type: 'number' },
    stage: { type: 'string' },
    velocity: { type: 'string', enum: ['fast', 'normal', 'slow', 'stalled'] },
    driftRisk: { type: 'string', enum: ['low', 'medium', 'high'] },
    summary: { type: 'string' },
    targetMember: { type: 'string' },
    action: { type: 'string', enum: ['none', 'whip', 'abort_task'] },
    alert: { type: 'string' },
    guidance: { type: 'string' },
  },
  required: ['percent', 'stage', 'velocity', 'driftRisk', 'summary', 'action'],
};

export const SUPERVISOR_PATROL_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'collab_supervisor_patrol',
    strict: false,
    schema: SUPERVISOR_PATROL_JSON_SCHEMA,
  },
};

export const PLANNING_HEALTH_JSON_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['ok', 'stalled'] },
    note: { type: 'string' },
  },
  required: ['status', 'note'],
};

export const PLANNING_HEALTH_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'collab_planning_health',
    strict: false,
    schema: PLANNING_HEALTH_JSON_SCHEMA,
  },
};

/** Validate structured planning JSON before finalizing. */
export function validatePlanPayload(obj, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: '拆单方案必须是 JSON 对象' };
  }
  const hasDirectReply = typeof obj.directReply === 'string' && obj.directReply.trim().length > 0;
  if (hasDirectReply) return { ok: true, error: '' };
  if (!Array.isArray(obj.tasks)) {
    return { ok: false, error: '必须提供 non-empty directReply 或 tasks 数组' };
  }
  if (obj.tasks.length === 0) {
    if (String(obj.planSummary || '').trim().length > 0) return { ok: true, error: '' };
    return { ok: false, error: 'tasks 为空时必须填写 directReply 或 planSummary' };
  }
  const validIds = Array.isArray(opts?.validAssigneeIds) && opts.validAssigneeIds.length > 0
    ? new Set(opts.validAssigneeIds.map((id) => String(id || '').trim()).filter(Boolean))
    : null;
  for (let i = 0; i < obj.tasks.length; i += 1) {
    const t = obj.tasks[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      return { ok: false, error: `tasks[${i}] 必须是对象` };
    }
    const assigneeId = typeof t.assigneeId === 'string' ? t.assigneeId.trim() : '';
    if (!assigneeId) {
      return { ok: false, error: `tasks[${i}] 缺少必填字段 assigneeId（必须指定非空成员 ID）` };
    }
    if (validIds && !validIds.has(assigneeId)) {
      return { ok: false, error: `tasks[${i}].assigneeId "${assigneeId}" 不在可用执行成员列表中` };
    }
    const title = typeof t.title === 'string' ? t.title.trim() : '';
    if (!title) {
      return { ok: false, error: `tasks[${i}] 缺少必填字段 title` };
    }
    const instruction = typeof t.instruction === 'string' ? t.instruction.trim() : '';
    if (!instruction) {
      return { ok: false, error: `tasks[${i}] 缺少必填字段 instruction` };
    }
    if (t.files !== undefined) {
      if (!Array.isArray(t.files) || t.files.some((f) => typeof f !== 'string' || !f.trim())) {
        return { ok: false, error: `tasks[${i}].files 必须是非空相对路径字符串数组` };
      }
    }
    if (t.dependsOn !== undefined) {
      if (!Array.isArray(t.dependsOn) || t.dependsOn.some((d) => typeof d !== 'string' || !d.trim())) {
        return { ok: false, error: `tasks[${i}].dependsOn 必须是非空字符串数组` };
      }
    }
  }
  return { ok: true, error: '' };
}

/** Serialize validated plan payload into JSON text consumable by sanitizeJsonPlan. */
export function formatPlanSubmission(obj) {
  return JSON.stringify(obj);
}

function extractUnresolvedDefects(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.defects)) return [];
  return obj.defects.filter((d) => {
    if (typeof d === 'string') return d.trim().length > 0;
    return Boolean(d && typeof d === 'object' && String(d.issue || '').trim());
  });
}

function hasUnresolvedDefectInPassProse(rawText) {
  const src = String(rawText || '').trim();
  if (!src) return false;
  const lines = src.split(/\r?\n/);
  const headerSlice = lines.slice(0, 5).join('\n');
  if (!/^\s*(?:#{1,4}\s*)?(?:\*\*|__)?VERDICT\s*[:：]\s*\*{0,2}\s*PASS\b/im.test(headerSlice)) return false;

  const negationRe = /^(?:无|暂无|没有|未发现|不存在|none|null|n\/a|0|\[\s*\])(?:$|[，。,.；;\s])/i;
  const cleanLineRe = /(?:无缺陷|无阻塞|没有问题|无未解决|未发现(?:任何)?(?:缺陷|阻塞|问题)|0\s*个?(?:缺陷|问题)|zero\s+(?:defects|blockers)|no\s+(?:defects?|blockers?|issues?)|非阻断|小风险|低风险|流程建议|(?:未|尚未)\s*git\s*add|未暂存)/i;
  const defectBulletRe = /^\s*(?:[-*]|\d+[.)、])\s*(?:❌|🛑|\[(?:P0|P1|BLOCKER|BUG|DEFECT)\]|(?:阻塞(?:项|问题)?|致命|严重缺陷|必须修复|未修复|失败断言|FAIL(?:ED)?)\s*[：:])/i;
  const defectFieldRe = /^\s*(?:未解决缺陷|阻塞问题|必须修复项|unresolved[_\s]?defects?|defects?|blockers?)\s*[：:]\s*(.+)$/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] || '').trim();
    if (!line || /^VERDICT\s*:/i.test(line) || cleanLineRe.test(line)) continue;
    if (defectBulletRe.test(line)) return true;
    const fieldMatch = defectFieldRe.exec(line);
    if (fieldMatch && !negationRe.test(String(fieldMatch[1] || '').trim())) {
      return true;
    }
  }
  return false;
}

/** Validate structured review verdict payload before finalizing. */
export function validateReviewPayload(obj, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: '审查裁决必须是 JSON 对象' };
  }
  const verdict = String(obj.verdict || '').trim().toUpperCase();
  if (!['PASS', 'REWORK', 'BLOCKED'].includes(verdict)) {
    return { ok: false, error: 'verdict 必须为 PASS、REWORK 或 BLOCKED' };
  }
  const unresolvedDefects = extractUnresolvedDefects(obj);
  if (verdict === 'PASS' && unresolvedDefects.length > 0) {
    return { ok: false, error: 'verdict 为 PASS 时严禁附带未解决缺陷（defects 非空必须判 REWORK 或 BLOCKED）' };
  }
  if (opts?.requireVerifiedChecks === true && verdict === 'PASS') {
    const hasCheck = Array.isArray(obj.verifiedChecks)
      && obj.verifiedChecks.some((c) => String(c || '').trim().length > 0);
    if (!hasCheck) {
      return { ok: false, error: 'verdict 为 PASS 时必须提供至少一项 verifiedChecks 实测验证项' };
    }
  }
  const hasSummary = String(obj.summary || '').trim().length > 0;
  const hasDefects = unresolvedDefects.length > 0;
  if (!hasSummary && !(verdict === 'REWORK' && hasDefects)) {
    return { ok: false, error: '必须提供非空 summary（REWORK 时至少提供 summary 或 defects）' };
  }
  if (verdict === 'PASS') {
    const candidateText = renderReviewSubmissionText(obj, 'PASS', '');
    const diag = parseReviewVerdictWithDiagnostics(candidateText);
    if (!diag.passed || hasUnresolvedDefectInPassProse(candidateText)) {
      return {
        ok: false,
        error: `verdict 为 PASS 但终态校验检测到阻断矛盾（${diag.contradictionRule || 'contradiction'}）：${diag.contradictionLine || diag.envBlockedLine || '请改判 REWORK 或 BLOCKED'}`,
      };
    }
  }
  return { ok: true, error: '' };
}

function renderReviewSubmissionText(obj, safeVerdict, guardNote = '') {
  const badge = safeVerdict === 'PASS'
    ? '✅ 审查通过'
    : (safeVerdict === 'BLOCKED' ? '⚠️ 审查受阻' : '❌ 需要返工');

  const lines = [`VERDICT: ${safeVerdict}`, `${badge}：${String(obj?.summary || '').trim() || badge}${guardNote}`];

  const checks = Array.isArray(obj?.verifiedChecks) ? obj.verifiedChecks : [];
  if (checks.length) {
    lines.push('');
    for (const c of checks) {
      const txt = String(c || '').trim();
      if (!txt) continue;
      lines.push(txt.startsWith('-') ? txt : `- ${txt}`);
    }
  }

  const defects = Array.isArray(obj?.defects) ? obj.defects : [];
  if (defects.length && safeVerdict !== 'PASS') {
    lines.push('');
    for (const d of defects) {
      if (typeof d === 'string' && d.trim()) {
        lines.push(`- 执行者：${d.trim()}`);
        continue;
      }
      if (!d || typeof d !== 'object') continue;
      const issue = String(d.issue || '').trim();
      if (!issue) continue;
      const member = String(d.member || '').trim().replace(/^@+/, '');
      const file = String(d.file || '').trim();
      const fix = String(d.fix || '').trim();
      const prefix = member ? `@${member}` : '执行者';
      const filePart = file ? `（${file}）` : '';
      const fixPart = fix ? ` → 修复：${fix}` : '';
      lines.push(`- ${prefix}${filePart}：${issue}${fixPart}`);
    }
  }

  const nonBlockingNotes = Array.isArray(obj?.nonBlockingNotes)
    ? obj.nonBlockingNotes.map((n) => String(n || '').trim()).filter(Boolean)
    : [];
  if (nonBlockingNotes.length) {
    lines.push('', '### 非阻断附注（不构成返工）');
    for (const note of nonBlockingNotes) {
      lines.push(note.startsWith('-') ? note : `- ${note}`);
    }
  }

  return lines.join('\n').trim();
}

/** Format structured review payload into canonical VERDICT text compatible with existing parsers & UI. */
export function formatReviewSubmission(obj) {
  const verdict = String(obj?.verdict || '').trim().toUpperCase();
  const unresolvedDefects = extractUnresolvedDefects(obj);
  const blockedPass = verdict === 'PASS' && unresolvedDefects.length > 0;
  let safeVerdict = blockedPass
    ? 'REWORK'
    : (['PASS', 'REWORK', 'BLOCKED'].includes(verdict) ? verdict : 'REWORK');
  let guardNote = blockedPass ? '（系统护栏：检测到未解决缺陷，已拦截 PASS 并转为 REWORK）' : '';

  let rendered = renderReviewSubmissionText(obj, safeVerdict, guardNote);
  if (safeVerdict === 'PASS') {
    const diag = parseReviewVerdictWithDiagnostics(rendered);
    if (!diag.passed || hasUnresolvedDefectInPassProse(rendered)) {
      safeVerdict = diag.envBlocked ? 'BLOCKED' : 'REWORK';
      guardNote = `（系统护栏：终态校验检测到正文/附注存在未解决阻断矛盾，已拦截 PASS 并转为 ${safeVerdict}）`;
      rendered = renderReviewSubmissionText(obj, safeVerdict, guardNote);
    }
  }
  return rendered;
}

/**
 * Convert JSON-formatted review text into canonical `VERDICT:` format when applicable.
 * Shares terminal contradiction validation across BOTH classic `VERDICT:` prose and structured JSON paths.
 */
export function normalizeStructuredReviewText(rawText) {
  const src = String(rawText || '').trim();
  if (!src) return rawText;
  if (/^(?:#{1,4}\s*)?VERDICT\s*[:：]/im.test(src.split(/\r?\n/, 3).join('\n'))) {
    const proseDefect = hasUnresolvedDefectInPassProse(src);
    const diag = parseReviewVerdictWithDiagnostics(src);
    const declaresPass = /^\s*(?:#{1,4}\s*)?(?:\*\*|__)?VERDICT\s*[:：]\s*\*{0,2}\s*PASS\b/im.test(src.split(/\r?\n/, 5).join('\n'));
    if (declaresPass && (proseDefect || !diag.passed)) {
      const targetVerdict = diag.envBlocked ? 'BLOCKED' : 'REWORK';
      const rewritten = String(rawText).replace(/^(\s*(?:#{1,4}\s*)?(?:\*\*|__)?VERDICT\s*[:：]\s*\*{0,2}\s*)PASS\b/im, `$1${targetVerdict}`);
      return `${rewritten}\n⚠️ 系统护栏：终态校验检测到正文包含未解决缺陷/阻断矛盾，已拦截 VERDICT: PASS 并自动转为 ${targetVerdict}。`;
    }
    return rawText;
  }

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
      const obj = JSON.parse(cand);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const verdictUpper = String(obj.verdict || '').trim().toUpperCase();
        const hasSummary = String(obj.summary || '').trim().length > 0;
        if (verdictUpper === 'PASS' && (extractUnresolvedDefects(obj).length > 0 || (hasSummary && !validateReviewPayload(obj).ok))) {
          return formatReviewSubmission(obj);
        }
        if (validateReviewPayload(obj).ok) {
          return formatReviewSubmission(obj);
        }
      }
    } catch {
      // try next candidate
    }
  }
  return rawText;
}

export const SUBMIT_PLAN_TOOL_SPEC = {
  name: 'submit_plan',
  definition: {
    type: 'function',
    function: {
      name: 'submit_plan',
      description: '提交最终拆单方案 JSON（含 directReply 或 tasks）并立即结束规划阶段',
      parameters: PLAN_JSON_SCHEMA,
    },
  },
  validate: validatePlanPayload,
  formatResult: formatPlanSubmission,
};

export const SUBMIT_REVIEW_TOOL_SPEC = {
  name: 'submit_review_verdict',
  definition: {
    type: 'function',
    function: {
      name: 'submit_review_verdict',
      description: '提交最终结构化审查裁决（PASS/REWORK/BLOCKED）并立即结束审查阶段',
      parameters: REVIEW_VERDICT_JSON_SCHEMA,
    },
  },
  validate: validateReviewPayload,
  formatResult: formatReviewSubmission,
};
