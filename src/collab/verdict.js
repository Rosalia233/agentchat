export const COLLAB_ENV_BLOCKED_RE = /根因不在代码层|非代码(?:层|缺陷|问题)|环境(?:限制|问题|阻塞|权限)|SetNamedSecurityInfoW|CreateProcessWithLogonW|spawn\s+EPERM|沙箱(?:限制|禁止|拦截)|不支持\s*--sandbox|拒绝降级裸跑|无法启动\s*(?:终端|命令|子进程|PowerShell|cmd)|无法创建\s*(?:(?:PowerShell|cmd|终端)\s*)?进程|工具层(?:阻塞|拦住|拒绝)|Win32\s*5\b/i;

const HARD_ENV_BLOCKED_RE = /SetNamedSecurityInfoW|CreateProcessWithLogonW|spawn\s+EPERM|Win32\s*5\b|不支持\s*--sandbox|拒绝降级裸跑/i;
const NEGATED_ENV_CLAUSE_RE = /(?:无|没有|并非|不是|(?<!非)非|不存在|未发现|排除|不属于)\s*(?:任何)?(?:环境(?:限制|问题|阻塞|权限)|沙箱(?:限制|禁止|拦截)|工具层(?:阻塞|拦住|拒绝)|无法启动\s*(?:终端|命令|子进程|PowerShell|cmd)|无法创建\s*(?:(?:PowerShell|cmd|终端)\s*)?进程)/i;
const EXPECTED_READONLY_GUARD_CLAUSE_RE = /审查阶段(?:工作区)?(?:保持)?只读|仅允许在\s*\.collab-scratch\/|符合(?:只读|审查)?预期/i;

/**
 * Find the first clause/line indicating a genuine environment/sandbox block.
 * Intentionally inspects ALL lines (including code blocks and non-blocking sections)
 * while evaluating negation and expected read-only guard semantics clause-by-clause.
 */
export function findEnvBlockedEvidenceLine(text) {
  const raw = String(text || '');
  if (!raw) return '';
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = String(rawLine || '').trim();
    if (!line) continue;
    if (HARD_ENV_BLOCKED_RE.test(line)) {
      return line.slice(0, 180);
    }
    if (!COLLAB_ENV_BLOCKED_RE.test(line)) continue;
    const clauses = line.split(/[，,；;。！？!?]+/);
    for (const rawClause of clauses) {
      const clause = String(rawClause || '').trim();
      if (!clause || !COLLAB_ENV_BLOCKED_RE.test(clause)) continue;
      if (NEGATED_ENV_CLAUSE_RE.test(clause) || EXPECTED_READONLY_GUARD_CLAUSE_RE.test(clause)) continue;
      return line.slice(0, 180);
    }
  }
  return '';
}

export function isCollabEnvBlockedText(text) {
  return Boolean(findEnvBlockedEvidenceLine(text));
}

export function parseReviewVerdictWithDiagnostics(text) {
  const raw = String(text || '');
  const cleanLine = (line) => String(line || '')
    .replace(/^[\s#>*•·`\-]+/, '')
    .replace(/[*_`~]/g, '')
    .trim();
  const nonEmpty = raw.split(/\r?\n/).map(cleanLine).filter(Boolean);

  const envBlockedLine = findEnvBlockedEvidenceLine(raw);
  const envBlocked = Boolean(envBlockedLine);

  // Ignore prompt template echoes such as "VERDICT: PASS | REWORK | BLOCKED" across all rules
  const templateVerdictRe = /VERDICT\s*[:：]\s*(?:PASS|REWORK|BLOCKED)(?:\s*[|\/]\s*(?:PASS|REWORK|BLOCKED))+/i;
  const evalLines = nonEmpty.filter((line) => !templateVerdictRe.test(line));

  // 1. Collect explicit structured verdict lines (ignoring fenced code blocks for fake `VERDICT:` examples)
  // Separate literal `VERDICT:` tags (authoritative) from looser prose verdict lines so a historical quote
  // like "- 上轮结论：打回返工（本轮已修复）" in a `VERDICT: PASS` body cannot override the top-level verdict.
  const explicitVerdictCodes = [];
  const looseVerdictCodes = [];
  let inFenceForVerdict = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmedRaw = String(rawLine || '').trim();
    if (/^```/.test(trimmedRaw)) {
      inFenceForVerdict = !inFenceForVerdict;
      continue;
    }
    if (inFenceForVerdict) continue;
    const isQuoted = /^>/.test(trimmedRaw);
    const line = cleanLine(trimmedRaw);
    if (!line || templateVerdictRe.test(line)) continue;
    const strictM = line.match(/^VERDICT\s*[:：]\s*\*{0,2}\s*(PASS|REWORK|BLOCKED)\b/i);
    if (strictM) {
      const code = strictM[1].toUpperCase();
      // Quoted `> VERDICT: PASS` must never grant a pass, while `> VERDICT: REWORK/BLOCKED`
      // still blocks conservatively when a reviewer formats their verdict as a markdown blockquote.
      if (!isQuoted || code !== 'PASS') {
        explicitVerdictCodes.push(code);
      }
      continue;
    }
    const m = line.match(/^(?:VERDICT|(?:总体|最终|综合|终审)?(?:裁决|判定(?:结果|结论)?|检查结果|审查(?:结论|结果)|结论))\s*[:：]\s*\*{0,2}\s*(?:(PASS|REWORK|BLOCKED)\b|(审查通过|通过|打回返工|需要返工|需返工|打回|返工|重审|阻塞)(?=$|[\s*✅❌，。,；;！!(（]))/i);
    if (m) {
      const rawCode = (m[1] || m[2] || '').toUpperCase();
      let mappedCode = rawCode;
      if (rawCode === '通过' || rawCode === '审查通过') mappedCode = 'PASS';
      else if (['打回返工', '需要返工', '需返工', '打回', '返工', '重审'].includes(rawCode)) mappedCode = 'REWORK';
      else if (rawCode === '阻塞') mappedCode = 'BLOCKED';
      if (!isQuoted || mappedCode !== 'PASS') {
        looseVerdictCodes.push(mappedCode);
      }
    }
  }
  const verdictCodes = explicitVerdictCodes.length > 0 ? explicitVerdictCodes : looseVerdictCodes;

  // 2. Reject/failure signal detector (used both as contradiction guard and in fallback mode)
  const resolvedLineRe = /已(?:复跑|重新)?(?:验证|测试)?通过|已(?:修[复改]|解决|修正|处理|清除|清理|补全)|复查后.{0,12}(?:正常|正确|通过|无误)|系.{0,14}(?:笔误|误报|手误)/i;
  const selfTestScriptMistakeRe = /(?:(?:系|是|因|属于).{0,18}(?:笔误|误报|手误|(?:我自己|自己|测试|验证)?脚本(?:写错|有误|笔误))|(?:测试|验证)?脚本.{0,8}(?:写错|有误|笔误))/i;
  const negationLineRe = /(?:^|[\s，,;；])(?:无|没有发现|没有|不存在|未发现|零|0\s*[个处项条]?)\s*(?:任何)?(?:测试|用例|单测)?(?:的)?(?:失败|错误|缺陷|阻塞|问题|异常|未生成|缺失|遗漏|报错)/i;
  const zeroFailRe = /\bfail(?:ed|ures?)?\s*[:：=]?\s*0\b|\b0\s*(?:个|处|项|条)?\s*(?:测试|用例|单测)?\s*(?:fail(?:ed)?|失败|错误|缺陷|bug|error|报错)\b|失败\s*[:：=]?\s*0(?:\s*[个处项条])?/gi;
  const stripZeroFail = (line) => String(line || '').replace(zeroFailRe, ' ');
  const stripNegatedClauses = (line) => String(line || '')
    .replace(/(?:无|没有|没发现|没见|未发现|未见|未出现|不存在|零)[^，。；;\n]{0,20}(?:失败|错误|缺陷|阻塞|阻断|问题|异常|未生成|缺失|缺少|遗漏|报错|临时产物|未修复|bug|fail(?:ed)?|规格不符|与(?:验收)?(?:需求|规格|契约)不符|违背契约|违反(?:验收)?(?:需求|规格)|行为(?:与预期)?不符)/gi, ' ')
    .replace(/(?:不(?:会|再)?|未|无|没(?:有)?)(?:触发|抛(?:出)?|出现)?(?:报错|异常|失败)/gi, ' ')
    .replace(/(?:无需|不需要|不必|不用)[^，。；;\n]{0,12}(?:修[改复]|返工|重做|补充)/gi, ' ');

  const rejectLineRe = /❌\s*需要返工|需要返工|打回返工|存在阻塞缺陷|阻塞缺陷|(?<![不未])打回(?=$|[\s，。,；;！!])|NEEDS[_\s-]?REWORK|\bREJECT(?:ED)?\b|尚未(?:审查)?通过|未(?:能)?(?:审查)?通过|没有(?:完全)?\s*通过|没\s*通过|未全部通过|并非全部通过|不全通过|部分通过|不建议通过|不予通过|无法通过|通过不了|不能通过|(?<![无没])不\s+通过|(?<![无没])不通过|未\s+通过|未通过验收|无法宣称完成|(?<![无没未零未需])(?<!不需)需要(?:修(?:改|复)?|补充)|待修(?:改|复)?|(?<![无没未零])(?:漏了|遗漏|缺少)|暂缓|返回值错误|通过\s*0(?:\s*[个处项条])?(?!\d)|(?:^|[\s，,;；(（])fail(?:ed)?\s*[:：=]?\s*[1-9]\d*\b|\b[1-9]\d*\s*(?:个|处|项|条)?\s*(?:测试|用例|单测)?\s*(?:fail(?:ed)?|失败|错误|缺陷|bug|报错|没有通过|未通过)\b|(?:有|存在|发现)\s*[1-9]\d*\s*(?:个|处|项|条)?\s*(?:测试|用例|单测)?\s*(?:失败|错误|缺陷|问题|bug|异常|没有通过|未通过)|(?:^|[\s：:])(?:不\s*PASS|未\s*PASS|FAIL(?:ED)?)(?=$|[\s，。,；;！!])/i;
  const nonNegatedFailureRe = /构建失败|测试失败|用例失败|(?<![无没未零])报错/;
  const missingCoreRe = /构建失败|产物缺失|只写出.*个|undefined\.json|未通过验收|未生成|(?<![无没未零])缺失|missing\s+(?:output|file|artifact)/i;
  const negationBeforeMissingRe = /(?:没有|无|不存在|未发现|零|0\s*个?)[^，。；;\n]{0,12}(?:未生成|缺失|异常|失败|遗漏|报错|missing)/i;

  const isHardRejectLine = (line) => {
    const base = stripZeroFail(line);
    if (selfTestScriptMistakeRe.test(base) && !/需要返工|打回返工|存在阻塞缺陷|未通过验收|不建议通过|不予通过/i.test(base)) return false;
    if (resolvedLineRe.test(base) && !/未通过|打回|返工|失败\s*[:：=]?\s*[1-9]\d*/i.test(base)) return false;
    const cleaned = stripNegatedClauses(base);
    if (rejectLineRe.test(cleaned)) return true;
    if (nonNegatedFailureRe.test(cleaned) && !negationLineRe.test(base)) return true;
    if (missingCoreRe.test(cleaned) && !negationBeforeMissingRe.test(base)) return true;
    return false;
  };

  // Explicit `VERDICT: PASS` must NOT be flipped by historical root-cause explanations ("老手机缺少…", "报错是怎么回事…")
  // or non-blocking risk/process notes ("只剩一条小风险", "未 git add", "非阻断附注").
  // Only genuine unresolved blockers, failed tests, or explicit rework/omission verdicts override an explicit PASS.
  const backgroundExplanationRe = /(?:根因(?:属实|在|是)|报错(?:的原因|是怎么回事|已消失|不再出现|系|来自|是指)|截图(?:里|中)的|原(?:来|先|本)|此前|老手机|旧浏览器|历史|复现|无阻断|没有阻断|没发现要返工|不需(?:要)?返工|无需返工|非阻断|非阻塞|无阻塞|不阻断|不影响验收|不影响交付|无需为此返工|不必为此返工|不算错|不算缺陷|不算\s*bug|非缺陷|小瑕疵|小风险|低风险|轻微风险|次要风险|非阻断风险|残余风险|剩余风险|风险提示|次要(?:问题|缺陷|瑕疵)|轻微(?:问题|缺陷|瑕疵)|无实质缺陷|无逻辑缺陷|未发现真实(?:逻辑)?(?:bug|缺陷)|不在验收范围|值得知晓|顺带说明|仅作提示|仅作记录|可选优化|后续建议|后续优化|流程建议|附注|备忘|不构成返工|符合预期|预期内|直接报错不调用|直接报错取消|(?:未|尚未)\s*git\s*add|未暂存|未\s*stage|(?:等价命令|改用|替代命令|等价运行)[^，。；;\n]{0,40}(?:已跑通|已通过|全部通过|通过|全绿|结论等价)|结论等价|不在\s*PATH)/i;
  const hardBlockerOverrideRe = /需要返工|打回返工|存在阻塞缺陷|未通过验收|构建失败|测试(?:仍)?失败|(?:^|[\s，,;；(（])fail(?:ed)?\s*[:：=]?\s*[1-9]\d*\b|\b[1-9]\d*\s*(?:个|处|项|条)?\s*(?:失败|遗漏|未修复)\b|\[P0\]|规格不符|与(?:验收)?(?:需求|规格|契约)不符|违背契约|(?:逻辑|边界)(?:实现)?(?:错误|缺陷|bug)|行为(?:与预期)?不符/i;
  const nonBlockingSectionHeadingRe = /^(?:[一二三四五六七八九十\d]+[、.)．]\s*)?(?:遗留|附)?(?:非阻断(?:附注|风险|建议|说明|问题清单|问题)?|小风险|剩余风险|残余风险|风险(?:提示|与建议|说明)?|流程建议|附注|备忘|可选优化|non[- ]?blocking\s*(?:notes?|risks?))(?=$|[\s：:，。,；;（()\-—])/i;
  const anySectionHeadingRe = /^(?:#{1,4}\s+|(?:\*\*|__)?(?:[一二三四五六七八九十\d]+[、.)．]\s*)?(?:总体结论|终审结论|结论|问题清单|缺陷清单|阻塞缺陷|验收结果|核验结果|测试结果|非阻断|小风险|剩余风险|风险(?:提示|与建议|说明)?|流程建议|附注|备忘|可选优化|建议))/;
  // Clause-scoped historical rework resolution stripper: removes ONLY the resolved historical clause
  // (delimited by sentence/clause punctuation), never exempting a following clause like "但本轮仍有逻辑错误".
  const priorReworkResolvedClauseRe = /(?:上[一]?轮|前[一]?轮|此前|之前|原(?:来|先))[^，。；;\n]{0,28}(?:打回|返工|缺陷|问题|意见|不足)[^，。；;\n]{0,28}(?:均|全部|都)?已(?:修[复改]|解决|落实|补齐|清零|通过|验证通过|复测通过)/gi;
  const activePassContradictionRe = /❌\s*需要返工|需要返工|打回返工|存在阻塞缺陷|尚未(?:审查)?通过|未(?:能)?(?:审查)?通过|未通过验收|不建议通过|不予通过|无法通过|不能通过|(?<!无|没|校验|判断|认证|鉴权|权限|签名|格式|参数|条件|规则)不通过(?!即|时|则|就|会|返回|抛|拒|拦)|构建失败|测试(?:仍)?失败|用例失败|(?:^|[\s，,;；(（])fail(?:ed)?\s*[:：=]?\s*[1-9]\d*\b|\b[1-9]\d*\s*(?:个|处|项|条)?\s*(?:测试|用例|单测|真实|逻辑)?\s*(?:fail(?:ed)?\b|失败|缺陷|遗漏|未修复|没有通过|未通过|(?:真实)?(?:逻辑\s*)?bug\b)|(?:仍|依然|依旧|还是|仍然|复跑|实测).{0,8}(?<![不未无没])报错|(?:但|然而|不过|仍|还|依然|目前)[^，。；\n]{0,12}(?:缺少|遗漏|漏了|未修复|未完成|需要(?:修改|修复|补充))|需要(?:修改|修复|补充)后再|规格不符|与(?:验收)?(?:需求|规格|契约)不符|违背契约|违反(?:验收)?(?:需求|规格)|(?:逻辑|边界)(?:实现)?(?:错误|缺陷|bug)|行为(?:与预期)?不符|(?:因|触达|达到).{0,22}(?:上限|步数|截断).{0,22}(?:未完成|未能(?:运行|执行|完成|跑完)?|没来得及|未跑完)(?:所有|全部|完整)?(?:测试|验证|实测)|未能(?:运行|执行|完成|跑完)(?:所有|全部|完整)?(?:测试|验证|实测)/i;
  const isPassContradictionLine = (line, inNonBlockingSection = false) => {
    const base = stripZeroFail(line).replace(priorReworkResolvedClauseRe, ' ');
    if (selfTestScriptMistakeRe.test(base) && !/需要返工|打回返工|存在阻塞缺陷|未通过验收|不建议通过|不予通过/i.test(base)) return false;
    const cleaned = stripNegatedClauses(base);
    // Hard blockers ALWAYS override section or background exemptions (checked first!)
    if (hardBlockerOverrideRe.test(cleaned)) return { contradicted: true, rule: 'hard_blocker', line: String(line || '').slice(0, 180) };
    if (resolvedLineRe.test(base) && !/未通过|打回|返工|失败\s*[:：=]?\s*[1-9]\d*|规格不符|与(?:验收)?(?:需求|规格|契约)不符|违背契约|行为(?:与预期)?不符|未能(?:运行|执行|完成|跑完)(?:所有|全部|完整)?(?:测试|验证|实测)/i.test(base)) return { contradicted: false, rule: '', line: '' };
    if (inNonBlockingSection || backgroundExplanationRe.test(base)) return { contradicted: false, rule: '', line: '' };
    if (activePassContradictionRe.test(cleaned)) {
      return { contradicted: true, rule: 'active_pass_contradiction', line: String(line || '').slice(0, 180) };
    }
    return { contradicted: false, rule: '', line: '' };
  };

  const inspectPassContradiction = () => {
    let inNonBlockingSection = false;
    let inFence = false;
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = String(rawLine || '').trim();
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const cleaned = cleanLine(trimmed);
      if (!cleaned || templateVerdictRe.test(cleaned)) continue;
      if (/^#{1,4}\s+/.test(trimmed) || /^(?:\*\*|__)[^*_]{2,28}(?:\*\*|__)[：:]?$/.test(trimmed)) {
        inNonBlockingSection = nonBlockingSectionHeadingRe.test(cleaned);
        continue;
      }
      if (anySectionHeadingRe.test(cleaned) && cleaned.length <= 28 && !/[。；;]/.test(cleaned)) {
        inNonBlockingSection = nonBlockingSectionHeadingRe.test(cleaned);
      }
      const check = isPassContradictionLine(cleaned, inNonBlockingSection);
      if (check.contradicted) return check;
    }
    return { contradicted: false, rule: '', line: '' };
  };

  const hasRejectLine = evalLines.some(isHardRejectLine);
  const diagBase = {
    explicitVerdicts: explicitVerdictCodes,
    looseVerdicts: looseVerdictCodes,
    contradictionRule: '',
    contradictionLine: '',
    envBlockedLine,
  };

  if (verdictCodes.length > 0) {
    if (verdictCodes.includes('BLOCKED')) {
      return { passed: false, envBlocked: true, ...diagBase };
    }
    if (verdictCodes.includes('REWORK')) {
      return { passed: false, envBlocked, conflict: verdictCodes.includes('PASS'), ...diagBase };
    }
    if (verdictCodes.includes('PASS')) {
      const contradiction = inspectPassContradiction();
      return contradiction.contradicted
        ? {
            passed: false,
            envBlocked,
            ...diagBase,
            contradictionRule: contradiction.rule,
            contradictionLine: contradiction.line,
          }
        : { passed: true, envBlocked: false, ...diagBase, envBlockedLine: '' };
    }
  }

  if (hasRejectLine) {
    return { passed: false, envBlocked, ...diagBase };
  }

  // 3. Strict compatible fallback when structured VERDICT line is absent (check reject before pass!)
  const head = evalLines.slice(0, 5).join('\n');
  const passLineRe = /(?<![没未非并只尚不])(?:✅\s*审查通过|(?:^|[：:\s，,;；])审查通过(?=$|[。，,；;！!\s])|\bAPPROVED\b|(?:^|[：:\s，,;；])PASS(?:ED)?(?=$|[。，,；;！!\s])|(?:全部|均|所有)(?:测试|用例|单测|检查)?(?:全部)?通过(?=$|[。，,；;！!\s])|(?:通过|passed)\s*[1-9]\d*\s*(?:个|处|项|条)?(?=$|[。，,；;！!\s])|^(?:结论|审查结论|总评|综合评价|结果)[：:\s]+(?:[✅\s]*)?(?:审查)?通过(?=$|[。，,；;！!\s])|(?:非常不错|整体良好|没问题|符合要求)[，,\s]+通过(?=$|[。，,；;！!\s])|(?:^|[：:\s，,;；])(?:无|没有发现|没有|未发现|零)(?:任何)?(?:测试)?(?:失败|缺陷|阻塞|错误|问题)(?=$|[。，,；;！!\s]))/i;
  const hasPassLine = passLineRe.test(head) || evalLines.some((line) => passLineRe.test(line));
  if (hasPassLine) {
    return { passed: true, envBlocked: false, ...diagBase, envBlockedLine: '' };
  }

  // Uncertain output: default to passed: false rather than silently passing
  return { passed: false, envBlocked, ...diagBase };
}

export function parseReviewVerdict(text) {
  const diag = parseReviewVerdictWithDiagnostics(text);
  return {
    passed: diag.passed,
    envBlocked: diag.envBlocked,
    ...(diag.conflict ? { conflict: true } : {}),
  };
}

export function extractBalancedJsonObject(rawText, { preferLast = false } = {}) {
  const s = String(rawText || '');
  const valid = [];
  let pos = 0;
  while (pos < s.length) {
    const start = s.indexOf('{', pos);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let closedAt = -1;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt < 0) {
      pos = start + 1;
      continue;
    }
    try {
      const parsed = JSON.parse(s.slice(start, closedAt + 1));
      if (parsed && typeof parsed === 'object') {
        if (!preferLast) return parsed;
        valid.push(parsed);
      }
      pos = closedAt + 1;
    } catch {
      pos = start + 1;
    }
  }
  return valid.length ? valid[valid.length - 1] : null;
}

export function parseLeadReworkDirective(text) {
  const raw = String(text || '');
  if (!raw.trim()) return null;
  let candidate = '';
  const fenced = raw.match(/```(?:lead-rework|json)?\s*([\s\S]*?)```/i);
  const markerIdx = raw.search(/LEAD_REWORK_JSON\s*[:：]/i);
  if (markerIdx >= 0) {
    candidate = raw.slice(markerIdx);
  } else if (fenced && /"tasks"\s*:/.test(fenced[1])) {
    candidate = fenced[1];
  } else {
    return null;
  }
  const obj = extractBalancedJsonObject(candidate);
  if (!obj || !Array.isArray(obj.tasks) || !obj.tasks.length) return null;
  const tasks = obj.tasks
    .slice(0, 4)
    .map((t, i) => ({
      assigneeId: String(t?.assigneeId || t?.assignee || '').trim(),
      title: String(t?.title || `主控二审补修 #${i + 1}`).trim().slice(0, 80),
      files: Array.isArray(t?.files) ? t.files.map((f) => String(f || '').trim()).filter(Boolean).slice(0, 12) : [],
      instruction: String(t?.instruction || '').trim(),
    }))
    .filter((t) => t.instruction);
  if (!tasks.length) return null;
  return {
    reason: String(obj.reason || '主控二审发现阻塞缺陷或未完成项，需定向补修').trim().slice(0, 240),
    tasks,
  };
}

export function parseSupervisorProgress(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const obj = extractBalancedJsonObject(fenced ? fenced[1] : raw);
  if (!obj || typeof obj !== 'object') return null;
  const numPct = Number(obj.percent);
  const percent = Number.isFinite(numPct) ? Math.max(0, Math.min(100, Math.round(numPct))) : 0;
  const velRaw = String(obj.velocity || 'normal').trim().toLowerCase();
  const velocity = ['fast', 'normal', 'slow', 'stalled'].includes(velRaw) ? velRaw : 'normal';
  const riskRaw = String(obj.driftRisk || obj.risk || 'low').trim().toLowerCase();
  const driftRisk = ['low', 'medium', 'high'].includes(riskRaw) ? riskRaw : 'low';
  return {
    percent,
    stage: String(obj.stage || '').trim().slice(0, 80),
    velocity,
    driftRisk,
    summary: String(obj.summary || '').trim().slice(0, 200),
    alert: String(obj.alert || '').trim().slice(0, 220),
    guidance: String(obj.guidance || '').trim().slice(0, 300),
    targetMember: String(obj.targetMember || '').trim().slice(0, 80),
    action: ['whip', 'abort_task'].includes(String(obj.action || '').trim().toLowerCase())
      ? String(obj.action || '').trim().toLowerCase()
      : 'none',
  };
}
