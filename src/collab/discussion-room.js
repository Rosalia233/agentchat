/**
 * AgentChat 协作组「独立议事讨论室」核心域逻辑与提示词/分工契约编排（src/collab/discussion-room.js）
 *
 * 供本地引擎（platform-collab-groups.js）与云端中继（platform-collab-relay.js）共享，
 * 保证本地与跨机讨论室的参会者校验、只读源码上下文拼接、多轮提示词、结构化分工解析及一键派发行为完全一致。
 */

import crypto from 'node:crypto';
import { isSensitivePath, redactSecrets } from '../platform-collab-security.js';

export const DISCUSSION_PARTICIPANT_ROLES = Object.freeze({
  ADVISOR: 'advisor',
  EXECUTOR: 'executor',
});

export const MAX_DISCUSSION_PARTICIPANTS = 5;
export const MAX_DISCUSSION_MOUNTED_FILES = 12;
export const MAX_DISCUSSION_FILE_CHARS = 24000;
export const MAX_DISCUSSION_TOTAL_CONTEXT_CHARS = 96000;
export const MAX_DISCUSSION_MESSAGES = 120;

function trimStr(val, maxLen = 0) {
  const s = String(val ?? '').trim();
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function wfIdentifiers(wf) {
  return new Set([wf?.workflowId, wf?.id, wf?.roomId].map((x) => trimStr(x)).filter(Boolean));
}

/**
 * 规范化议事讨论室参会工作流列表，支持按 workflowId / id / roomId 匹配，限制 1~5 条，区分仅参谋讨论（advisor）与可执行（executor）。
 */
export function normalizeDiscussionParticipants(rawParticipants, groupWorkflows = []) {
  const activeWfs = (Array.isArray(groupWorkflows) ? groupWorkflows : []).filter((w) => w && !w.blocked && (w.id || w.roomId));
  const wfList = activeWfs.map((wf) => ({
    workflowId: trimStr(wf.id || wf.roomId),
    roomId: trimStr(wf.roomId || wf.id),
    label: trimStr(wf.label || wf.roomId || '未命名工作流', 80),
    hostUserId: trimStr(wf.hostUserId),
    hostName: trimStr(wf.hostName || wf.hostUserId, 60),
    roleSummary: trimStr(wf.roleSummary, 160),
  }));

  const findWf = (cand) => {
    const ids = [cand?.workflowId, cand?.id, cand?.roomId].map((x) => trimStr(x)).filter(Boolean);
    return wfList.find((wf) => ids.some((id) => wfIdentifiers(wf).has(id))) || null;
  };

  const out = [];
  const seenRoomIds = new Set();
  const source = Array.isArray(rawParticipants) && rawParticipants.length ? rawParticipants : wfList;

  for (const raw of source) {
    if (out.length >= MAX_DISCUSSION_PARTICIPANTS) break;
    const wf = findWf(raw);
    if (!wf || seenRoomIds.has(wf.roomId)) continue;
    seenRoomIds.add(wf.roomId);
    const roleRaw = trimStr(raw?.role).toLowerCase();
    const role = roleRaw === DISCUSSION_PARTICIPANT_ROLES.ADVISOR
      ? DISCUSSION_PARTICIPANT_ROLES.ADVISOR
      : DISCUSSION_PARTICIPANT_ROLES.EXECUTOR;
    out.push({
      workflowId: wf.workflowId,
      roomId: wf.roomId,
      label: wf.label,
      hostUserId: wf.hostUserId,
      hostName: wf.hostName,
      roleSummary: wf.roleSummary,
      role,
      enabled: raw?.enabled !== false,
    });
  }

  return out;
}

/**
 * 在保留讨论室已有参会开关与 advisor/executor 角色的前提下，同步工作流最新名称与机主信息，并追加组内新接入的工作流（不超过上限）。
 */
export function syncDiscussionParticipantsWithWorkflows(existingParticipants = [], groupWorkflows = []) {
  const normalizedExisting = normalizeDiscussionParticipants(existingParticipants, groupWorkflows);
  const activeWfs = (Array.isArray(groupWorkflows) ? groupWorkflows : []).filter((w) => w && !w.blocked && (w.id || w.roomId));
  const seen = new Set(normalizedExisting.map((p) => p.roomId));
  const merged = [...normalizedExisting];
  for (const wf of activeWfs) {
    if (merged.length >= MAX_DISCUSSION_PARTICIPANTS) break;
    const rid = trimStr(wf.roomId || wf.id);
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    merged.push({
      workflowId: trimStr(wf.id || wf.roomId),
      roomId: rid,
      label: trimStr(wf.label || rid, 80),
      hostUserId: trimStr(wf.hostUserId),
      hostName: trimStr(wf.hostName || wf.hostUserId, 60),
      roleSummary: trimStr(wf.roleSummary, 160),
      role: DISCUSSION_PARTICIPANT_ROLES.EXECUTOR,
      enabled: false,
    });
  }
  return merged;
}

/**
 * 构建镜像工作流主控进入独立只读议事讨论室的系统提示词。
 */
export function buildDiscussionSystemPrompt(participant, session, group = {}) {
  const isAdvisor = participant?.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR;
  const roleLine = isAdvisor
    ? '你在本讨论室的角色定位是：【🧠 仅参谋讨论（不接活）】——你只负责多视角研讨、架构审视、挑刺与出谋划策，后续正式派活时不会把落地编码任务分给你，请放心从全局视角给高价值建议。'
    : '你在本讨论室的角色定位是：【🛠️ 参与讨论并承接后续执行】——你既参与方案共建，也是后续切回各自房间动手开发、自测交付的执行主控；现在讨论清楚并拍板后，待会儿你会带着同一份记忆直接开工，无需再重复摸底。';

  return [
    `你是工作流「${participant?.label || '工作流主控'}」（所属成员：${participant?.hostName || participant?.hostUserId || '团队'}）的主控架构师，现以【镜像主控】身份加入协作组「${group?.name || '协作组'}」的独立全屏议事讨论室。`,
    roleLine,
    participant?.roleSummary ? `你的原生工作流职责：${participant.roleSummary}` : '',
    '严格纪律（纯只读议事模式）：\n1. 当前处于讨论阶段，严禁写入/修改文件或假装执行了命令，不要编造未读取到的文件路径或运行结果。\n2. 说话风格：直白好懂、说人话、直接给具体结论与依据（引用具体文件、模块或关键问题），不写空洞客套话。',
  ].filter(Boolean).join('\n\n');
}

function formatParticipantRosterLine(participants = []) {
  const active = (participants || []).filter((p) => p && p.enabled !== false);
  if (!active.length) return '（暂无已启用的参会工作流）';
  return active
    .map((p) => `- ${p.label}（${p.hostName || p.hostUserId || '团队'} · ${p.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR ? '🧠 仅参谋讨论' : '🛠️ 可接执行活'}）`)
    .join('\n');
}

function formatSourceContextBlock(sourceContext = {}) {
  const blocks = [];
  const summary = redactSecrets(trimStr(sourceContext?.summary, 3500));
  if (summary) {
    blocks.push(`【参考项目目录摘要（来源：${sourceContext.refWorkflowLabel || '参考工作区'}）】\n${summary}`);
  }
  const files = Array.isArray(sourceContext?.files) ? sourceContext.files : [];
  if (files.length) {
    let used = 0;
    const renderedFiles = [];
    for (const f of files) {
      if (!f?.relPath || isSensitivePath(f.relPath)) continue;
      const body = redactSecrets(String(f.content || ''));
      const remain = MAX_DISCUSSION_TOTAL_CONTEXT_CHARS - used;
      if (remain <= 200) break;
      const snippet = body.slice(0, Math.min(MAX_DISCUSSION_FILE_CHARS, remain));
      used += snippet.length;
      renderedFiles.push(`--- 文件：${f.relPath}${f.truncated || snippet.length < body.length ? '（已按长度截断预览）' : ''} ---\n${snippet}`);
    }
    if (renderedFiles.length) {
      blocks.push(`【已挂载的共享只读源码（共 ${renderedFiles.length} 份）】\n${renderedFiles.join('\n\n')}`);
    }
  }
  return blocks.join('\n\n');
}

function formatTranscriptBlock(messages = [], limit = 16) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.status !== 'error' && trimStr(m.text))
    .slice(-limit);
  if (!list.length) return '（尚无历史讨论消息）';
  return list.map((m) => {
    const tag = m.senderType === 'human'
      ? `总指挥/成员「${m.senderName || '真人'}」`
      : `${m.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR ? '🧠 参谋' : '🛠️ 执行'} · ${m.workflowLabel || m.senderName || 'AI'}`;
    const body = redactSecrets(trimStr(m.text, 1400));
    return `[${tag}]：${body}`;
  }).join('\n\n');
}

/**
 * 构建指定讨论模式（broadcast / roundtable / mention）下发给镜像主控的用户提示词。
 */
export function buildDiscussionUserPrompt(session, targetParticipant, { mode = 'broadcast', humanPrompt = '' } = {}) {
  const sections = [
    `【议事主题】${session?.title || '协作组议事讨论'}`,
    `【参会工作流与角色】\n${formatParticipantRosterLine(session?.participants)}`,
    formatSourceContextBlock(session?.sourceContext),
    `【最近讨论记录】\n${formatTranscriptBlock(session?.messages, 16)}`,
  ].filter(Boolean);

  if (mode === 'roundtable') {
    sections.push('【本轮指令 · 第 2 轮交叉互评】\n请结合以上讨论记录（特别是其他模型提出的观点）与共享源码，展开有针对性的交叉互评（控制在 450 字内）：\n1. 直接指出他人方案中的盲区、隐患或冲突；\n2. 指出你认同并补充的关键改造点；\n3. 给出推动方案收敛成可执行任务的建议。');
  } else if (mode === 'mention') {
    sections.push(`【本轮指令 · 点名向「${targetParticipant?.label || '你'}」追问】\n总指挥/成员刚才点名提问：${trimStr(humanPrompt) || '请针对刚才的讨论发表你的深入看法'}\n\n请直接聚焦该问题并结合共享源码作答（控制在 550 字内）。`);
  } else {
    sections.push(`【本轮指令 · 独立发表观点】\n${trimStr(humanPrompt) ? `最新议题/提问：${trimStr(humanPrompt)}\n\n` : ''}请站在「${targetParticipant?.label || '本工作流'}」的视角独立思考（不要迎合他人），结合共享源码直接给出你的核心诊断、升级/改造思路与注意事项（控制在 500 字内）。`);
  }

  return sections.join('\n\n');
}

/**
 * 构建由指定主控将多轮讨论收敛为结构化《共识与分工派发单》的提示词。
 */
export function buildSynthesisPrompt(session, group = {}) {
  const active = (session?.participants || []).filter((p) => p && p.enabled !== false);
  const executors = active.filter((p) => p.role === DISCUSSION_PARTICIPANT_ROLES.EXECUTOR);
  const advisors = active.filter((p) => p.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR);

  const executorLines = executors.length
    ? executors.map((p) => `- workflowId: "${p.workflowId}" | 名称: ${p.label}（${p.hostName || p.hostUserId || '团队'}）${p.roleSummary ? ` | 职责: ${p.roleSummary}` : ''}`).join('\n')
    : '（当前暂无勾选参与执行的工流，可将 assigneeWorkflowId 留空，稍后由真人在界面选定）';

  const advisorNote = advisors.length
    ? `\n以下成员定位为【🧠 仅参谋讨论（不接活）】，绝不可给它们分配任何执行任务：${advisors.map((a) => a.label).join('、')}`
    : '';

  const soloNote = executors.length === 1
    ? `\n注意：当前仅「${executors[0].label}」（workflowId: "${executors[0].workflowId}"）负责落地执行，请将所有任务全部指派给 "${executors[0].workflowId}"，sharedContract 可简写「全部由单一执行工作流闭环实现，无需跨流拆分」。`
    : '';

  const repoNote = group?.sharedRepo?.remoteUrl
    ? `协作组共享 Git 仓库：${group.sharedRepo.remoteUrl}（基准分支 ${group.sharedRepo.baseBranch || 'main'}）`
    : '';

  return [
    `【议事主题】${session?.title || '协作组议事讨论'}`,
    repoNote,
    formatSourceContextBlock(session?.sourceContext),
    `【完整讨论记录】\n${formatTranscriptBlock(session?.messages, 30)}`,
    `【允许接活的执行工作流】\n${executorLines}${advisorNote}${soloNote}`,
    `请将以上充分讨论收敛为结构化的《共识与任务分工单》，严格只输出一个 JSON 对象（可包裹在 \`\`\`json 代码块中，不要输出多余寒暄）：
{
  "goal": "一句话清晰概括本次总目标",
  "summary": "用 2~5 条要点概括多方已达成的核心共识、技术选型与已拍板分歧",
  "sharedContract": "若有多条执行工作流时的接口/文件边界与交接约定；单条执行时写单流闭环说明",
  "tasks": [
    {
      "title": "子任务简明标题",
      "instruction": "具体修改思路、技术细节、注意事项与边界要求",
      "files": ["预计改动文件路径1", "文件路径2"],
      "acceptance": "明确的自测/验收标准",
      "assigneeWorkflowId": "上面允许接活的执行工作流 workflowId 之一"
    }
  ]
}`,
  ].filter(Boolean).join('\n\n');
}

function extractFirstJsonObject(text) {
  const s = String(text || '');
  const fenceMatch = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand = fenceMatch ? fenceMatch[1].trim() : s;
  const start = cand.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < cand.length; i += 1) {
    const ch = cand[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(cand.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * 解析主控收敛出的方案并强校验任务只落在可执行工作流上；单执行流时自动全部分配给它。
 */
export function parseDiscussionPlan(rawText, session) {
  const active = (session?.participants || []).filter((p) => p && p.enabled !== false);
  const executors = active.filter((p) => p.role === DISCUSSION_PARTICIPANT_ROLES.EXECUTOR);
  const execLookup = new Map();
  for (const ex of executors) {
    execLookup.set(trimStr(ex.workflowId), ex);
    execLookup.set(trimStr(ex.roomId), ex);
    execLookup.set(trimStr(ex.label).toLowerCase(), ex);
  }
  const resolveExecutor = (rawAssignee) => {
    if (executors.length === 1) return executors[0];
    if (executors.length === 0) return null;
    const key = trimStr(rawAssignee);
    return execLookup.get(key) || execLookup.get(key.toLowerCase()) || executors[0];
  };

  const parsed = extractFirstJsonObject(rawText);
  const cleanGoal = trimStr(parsed?.goal || session?.title || '落实讨论室达成的升级方案', 500);
  const cleanSummary = trimStr(parsed?.summary || '', 3000)
    || trimStr(rawText, 1200)
    || '已依据讨论室多方意见形成改造思路。';
  const cleanContract = trimStr(parsed?.sharedContract || '', 3000);

  const rawTasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
  let tasks = rawTasks
    .map((t, idx) => {
      if (!t || typeof t !== 'object') return null;
      const title = trimStr(t.title || `任务 ${idx + 1}`, 160);
      const instruction = trimStr(t.instruction || t.detail || '', 3000);
      if (!title && !instruction) return null;
      const files = Array.isArray(t.files)
        ? t.files.map((f) => trimStr(f, 200)).filter(Boolean).slice(0, 20)
        : [];
      const acceptance = trimStr(t.acceptance || '', 600);
      const pickedExec = resolveExecutor(t.assigneeWorkflowId || t.assigneeRoomId || t.assignee);
      return {
        id: trimStr(t.id) || `dtask_${idx + 1}`,
        title: title || `子任务 ${idx + 1}`,
        instruction: instruction || title,
        files,
        acceptance,
        assigneeWorkflowId: pickedExec ? pickedExec.workflowId : '',
        assigneeRoomId: pickedExec ? pickedExec.roomId : '',
        assigneeLabel: pickedExec ? pickedExec.label : '未指定执行工作流',
      };
    })
    .filter(Boolean);

  if (!tasks.length) {
    const pickedExec = resolveExecutor('');
    tasks = [{
      id: 'dtask_1',
      title: trimStr(cleanGoal, 100) || '落实讨论室定稿方案',
      instruction: redactSecrets(trimStr(cleanSummary || rawText || cleanGoal, 2800)),
      files: [],
      acceptance: '完成代码实现并通过全部测试验收',
      assigneeWorkflowId: pickedExec ? pickedExec.workflowId : '',
      assigneeRoomId: pickedExec ? pickedExec.roomId : '',
      assigneeLabel: pickedExec ? pickedExec.label : '未指定执行工作流',
    }];
  }

  return {
    goal: redactSecrets(cleanGoal),
    summary: redactSecrets(cleanSummary),
    sharedContract: redactSecrets(cleanContract),
    tasks,
    rawText: redactSecrets(trimStr(rawText, 6000)),
    updatedAt: Date.now(),
  };
}

/**
 * 为目标执行工作流生成结构化议事摘要对象，供切回执行房间后直接注入记忆与黑板。
 */
export function buildDiscussionBrief(session, workflow, assignedTasks = []) {
  const plan = session?.plan || {};
  return {
    sessionId: trimStr(session?.id),
    title: trimStr(session?.title, 120),
    workflowId: trimStr(workflow?.workflowId || workflow?.id || workflow?.roomId),
    workflowLabel: trimStr(workflow?.label, 80),
    goal: redactSecrets(trimStr(plan.goal || session?.title, 500)),
    summary: redactSecrets(trimStr(plan.summary, 2000)),
    sharedContract: redactSecrets(trimStr(plan.sharedContract, 2000)),
    tasks: (assignedTasks || []).map((t) => ({
      id: trimStr(t.id),
      title: trimStr(t.title, 160),
      instruction: redactSecrets(trimStr(t.instruction, 1500)),
      files: Array.isArray(t.files) ? t.files.slice(0, 12) : [],
      acceptance: trimStr(t.acceptance, 400),
    })),
    updatedAt: Date.now(),
  };
}

/**
 * 组装最终派发给执行工作流房间的直接开工指令。
 */
export function buildWorkflowDispatchPrompt(session, workflow, assignedTasks = [], group = {}) {
  const plan = session?.plan || {};
  const taskLines = (assignedTasks || []).map((t, idx) => [
    `### 任务 ${idx + 1}：${t.title}`,
    t.instruction ? `具体要求：${t.instruction}` : '',
    Array.isArray(t.files) && t.files.length ? `预计涉及文件：${t.files.join('、')}` : '',
    t.acceptance ? `验收标准：${t.acceptance}` : '',
  ].filter(Boolean).join('\n')).join('\n\n');

  const multiExec = new Set((plan.tasks || []).map((t) => t.assigneeRoomId).filter(Boolean)).size > 1;
  const repoLine = group?.sharedRepo?.remoteUrl
    ? `【共享 Git 仓库】${group.sharedRepo.remoteUrl}（基准分支 ${group.sharedRepo.baseBranch || 'main'}，协作分支前缀 ${group.sharedRepo.branchPrefix || 'collab/'}）`
    : '';
  const mountedList = Array.isArray(session?.sourceContext?.files) && session.sourceContext.files.length
    ? `【讨论期间重点审阅过的源码文件】${session.sourceContext.files.map((f) => f.relPath).join('、')}`
    : '';

  return [
    `【议事讨论室拍板开工指令 · 执行工作流：${workflow?.label || '本工作流'}】`,
    `该改造/开发方案已由你在协作组「${group?.name || '协作组'}」的议事讨论室中与团队强力模型共同讨论定稿，讨论上下文已同步带回本房间；请直接依据下文分工在工作区落地编码与测试验收，无需从头重新发散调研。`,
    `【总目标】\n${plan.goal || session?.title || '按讨论室定稿方案落地实现'}`,
    plan.summary ? `【议事共识与核心拍板点】\n${plan.summary}` : '',
    `【分配给本工作流的任务清单（共 ${assignedTasks.length} 项）】\n${taskLines}`,
    (multiExec && plan.sharedContract) ? `【多工作流接口与边界约定】\n${plan.sharedContract}` : '',
    mountedList,
    repoLine,
  ].filter(Boolean).join('\n\n');
}

/**
 * 脱敏并裁剪议事讨论室对象以便安全持久化及下发给前端与云端中继。
 */
export function sanitizeDiscussionSession(session) {
  if (!session || typeof session !== 'object') return null;
  const srcCtx = session.sourceContext || {};
  return {
    id: trimStr(session.id),
    groupId: trimStr(session.groupId),
    title: redactSecrets(trimStr(session.title || '协作组议事讨论室', 140)),
    createdBy: trimStr(session.createdBy),
    createdByName: trimStr(session.createdByName, 60),
    createdAt: Number(session.createdAt) || 0,
    updatedAt: Number(session.updatedAt) || 0,
    status: trimStr(session.status || 'open', 40),
    busy: Boolean(session.busy),
    busyLabel: trimStr(session.busyLabel, 120),
    activeRoomIds: Array.isArray(session.activeRoomIds) ? session.activeRoomIds.slice(0, 8) : [],
    participants: Array.isArray(session.participants) ? session.participants.slice(0, MAX_DISCUSSION_PARTICIPANTS) : [],
    sourceContext: {
      refWorkflowId: trimStr(srcCtx.refWorkflowId),
      refRoomId: trimStr(srcCtx.refRoomId),
      refWorkflowLabel: trimStr(srcCtx.refWorkflowLabel, 80),
      summary: redactSecrets(trimStr(srcCtx.summary, 4000)),
      summaryAt: Number(srcCtx.summaryAt) || 0,
      files: Array.isArray(srcCtx.files)
        ? srcCtx.files
            .filter((f) => f && f.relPath && !isSensitivePath(f.relPath))
            .slice(0, MAX_DISCUSSION_MOUNTED_FILES)
            .map((f) => ({
              relPath: trimStr(f.relPath, 260),
              size: Number(f.size) || 0,
              truncated: Boolean(f.truncated),
              content: redactSecrets(String(f.content || '').slice(0, MAX_DISCUSSION_FILE_CHARS)),
              addedAt: Number(f.addedAt) || 0,
              addedBy: trimStr(f.addedBy, 60),
            }))
        : [],
    },
    messages: Array.isArray(session.messages)
      ? session.messages.slice(-MAX_DISCUSSION_MESSAGES).map((m) => ({
          id: trimStr(m.id),
          senderType: m.senderType === 'human' ? 'human' : 'agent',
          senderId: trimStr(m.senderId),
          senderName: trimStr(m.senderName, 80),
          workflowId: trimStr(m.workflowId),
          roomId: trimStr(m.roomId),
          workflowLabel: trimStr(m.workflowLabel, 80),
          hostName: trimStr(m.hostName, 60),
          role: m.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR ? DISCUSSION_PARTICIPANT_ROLES.ADVISOR : DISCUSSION_PARTICIPANT_ROLES.EXECUTOR,
          round: Number(m.round) || 0,
          mode: trimStr(m.mode, 32),
          text: redactSecrets(String(m.text || '').slice(0, 8000)),
          status: trimStr(m.status || 'done', 24),
          at: Number(m.at) || 0,
        }))
      : [],
    plan: session.plan
      ? {
          goal: redactSecrets(trimStr(session.plan.goal, 600)),
          summary: redactSecrets(trimStr(session.plan.summary, 3500)),
          sharedContract: redactSecrets(trimStr(session.plan.sharedContract, 3500)),
          synthesizedByWorkflowId: trimStr(session.plan.synthesizedByWorkflowId),
          synthesizedByLabel: trimStr(session.plan.synthesizedByLabel, 80),
          tasks: Array.isArray(session.plan.tasks)
            ? session.plan.tasks.slice(0, 24).map((t, i) => ({
                id: trimStr(t.id) || `dtask_${i + 1}`,
                title: redactSecrets(trimStr(t.title, 180)),
                instruction: redactSecrets(trimStr(t.instruction, 3500)),
                files: Array.isArray(t.files) ? t.files.slice(0, 20) : [],
                acceptance: redactSecrets(trimStr(t.acceptance, 600)),
                assigneeWorkflowId: trimStr(t.assigneeWorkflowId),
                assigneeRoomId: trimStr(t.assigneeRoomId),
                assigneeLabel: trimStr(t.assigneeLabel, 80),
              }))
            : [],
          updatedAt: Number(session.plan.updatedAt) || 0,
        }
      : null,
    dispatched: session.dispatched
      ? {
          at: Number(session.dispatched.at) || 0,
          byUserId: trimStr(session.dispatched.byUserId),
          byName: trimStr(session.dispatched.byName, 60),
          launched: Array.isArray(session.dispatched.launched) ? session.dispatched.launched : [],
        }
      : null,
  };
}

function genId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function httpErr(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/**
 * 构建跨本地与云端中继复用的「独立议事讨论室」完整业务处理器。
 */
export function createGroupDiscussionHandlers({
  save = () => {},
  emit = () => {},
  askLead = null,
  pullSummary = null,
  browseWorkspace = null,
  readWorkspacePreview = null,
  dispatchWorkflow = null,
} = {}) {
  const getActiveWfs = (group) => (Array.isArray(group?.workflows) ? group.workflows : []).filter((w) => w && !w.blocked);

  const requireSession = (group, sessionId) => {
    const s = (group?.discussionSessions || []).find((x) => x && x.id === sessionId);
    if (!s) throw httpErr('议事讨论室不存在', 404);
    s.participants = syncDiscussionParticipantsWithWorkflows(s.participants, getActiveWfs(group));
    return s;
  };

  const resolveRefWorkflow = (group, session, preferredId = '') => {
    const activeWfs = getActiveWfs(group);
    const id = trimStr(preferredId) || trimStr(session?.sourceContext?.refRoomId) || trimStr(session?.sourceContext?.refWorkflowId);
    if (id) {
      const hit = activeWfs.find((w) => trimStr(w.id) === id || trimStr(w.roomId) === id);
      if (hit) return hit;
    }
    const firstEnabled = (session?.participants || []).find((p) => p && p.enabled !== false);
    if (firstEnabled) {
      const hit = activeWfs.find((w) => trimStr(w.roomId) === firstEnabled.roomId || trimStr(w.id) === firstEnabled.workflowId);
      if (hit) return hit;
    }
    return activeWfs[0] || null;
  };

  async function createSession(group, { userId, displayName = '', title = '', refWorkflowId = '', participants = null } = {}) {
    const activeWfs = getActiveWfs(group);
    if (!activeWfs.length) throw httpErr('协作组内暂无可用工作流，请先挂载至少 1 条工作流', 400);
    const normParts = normalizeDiscussionParticipants(participants, activeWfs);
    if (!normParts.length) throw httpErr('未能匹配到有效的参会工作流', 400);

    const refWf = resolveRefWorkflow(group, { participants: normParts }, refWorkflowId);
    let summaryText = '';
    if (refWf && typeof pullSummary === 'function') {
      try {
        const res = await Promise.race([
          pullSummary(group, refWf, { userId, displayName }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 6000)),
        ]);
        summaryText = redactSecrets(trimStr(res?.summary || res || '', 4000));
      } catch { /* 摘要失败不阻塞建房，稍后可手动刷新 */ }
    }

    const now = Date.now();
    const session = {
      id: genId('disc'),
      groupId: group.id,
      title: redactSecrets(trimStr(title, 140)) || '协作组议事讨论',
      createdBy: trimStr(userId),
      createdByName: trimStr(displayName || userId || '总指挥', 60),
      createdAt: now,
      updatedAt: now,
      status: 'open',
      busy: false,
      busyLabel: '',
      activeRoomIds: [],
      participants: normParts,
      sourceContext: {
        refWorkflowId: trimStr(refWf?.id || refWf?.roomId),
        refRoomId: trimStr(refWf?.roomId || refWf?.id),
        refWorkflowLabel: trimStr(refWf?.label || '参考工作区', 80),
        summary: summaryText,
        summaryAt: summaryText ? now : 0,
        files: [],
      },
      messages: [],
      plan: null,
      dispatched: null,
    };
    group.discussionSessions ||= [];
    group.discussionSessions.push(session);
    if (group.discussionSessions.length > 12) {
      group.discussionSessions.splice(0, group.discussionSessions.length - 12);
    }
    group.updatedAt = now;
    save();
    const clean = sanitizeDiscussionSession(session);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
    return clean;
  }

  function getSession(group, sessionId) {
    const s = requireSession(group, sessionId);
    return sanitizeDiscussionSession(s);
  }

  function updateSession(group, sessionId, { title, participants, refWorkflowId } = {}) {
    const s = requireSession(group, sessionId);
    if (title !== undefined) {
      const cleanTitle = redactSecrets(trimStr(title, 140));
      if (cleanTitle) s.title = cleanTitle;
    }
    if (Array.isArray(participants)) {
      const norm = normalizeDiscussionParticipants(participants, getActiveWfs(group));
      if (norm.length) s.participants = norm;
    }
    if (refWorkflowId !== undefined) {
      const refWf = resolveRefWorkflow(group, s, refWorkflowId);
      if (refWf) {
        s.sourceContext ||= { files: [] };
        s.sourceContext.refWorkflowId = trimStr(refWf.id || refWf.roomId);
        s.sourceContext.refRoomId = trimStr(refWf.roomId || refWf.id);
        s.sourceContext.refWorkflowLabel = trimStr(refWf.label, 80);
      }
    }
    s.updatedAt = Date.now();
    group.updatedAt = s.updatedAt;
    save();
    const clean = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
    return clean;
  }

  async function browseContext(group, sessionId, { dir = '', workflowId = '', userId = '', displayName = '' } = {}) {
    const s = requireSession(group, sessionId);
    const refWf = resolveRefWorkflow(group, s, workflowId);
    if (!refWf) throw httpErr('未找到可用参考工作流', 404);
    if (typeof browseWorkspace !== 'function') throw httpErr('当前环境不支持只读文件浏览', 501);
    const res = await browseWorkspace(group, refWf, { dir: trimStr(dir), userId, displayName });
    const rawEntries = Array.isArray(res?.entries) ? res.entries : (Array.isArray(res?.items) ? res.items : []);
    const entries = rawEntries.map((ent) => {
      const isDir = Boolean(ent?.isDir || ent?.type === 'dir');
      return { ...ent, isDir, type: isDir ? 'dir' : 'file' };
    });
    return {
      ok: true,
      dir: trimStr(res?.dir || dir),
      entries,
      refWorkflowId: trimStr(refWf.id || refWf.roomId),
      refRoomId: trimStr(refWf.roomId || refWf.id),
      refWorkflowLabel: trimStr(refWf.label, 80),
    };
  }

  async function updateContext(group, sessionId, { action = 'refresh-summary', relPath = '', workflowId = '', userId = '', displayName = '' } = {}) {
    const s = requireSession(group, sessionId);
    s.sourceContext ||= { files: [] };
    s.sourceContext.files ||= [];
    const act = trimStr(action || 'refresh-summary');

    if (act === 'unmount-file') {
      const targetRel = trimStr(relPath).replace(/\\/g, '/');
      s.sourceContext.files = s.sourceContext.files.filter((f) => f && f.relPath !== targetRel);
    } else if (act === 'mount-file') {
      const targetRel = trimStr(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
      if (!targetRel) throw httpErr('请提供要挂载的文件相对路径', 400);
      if (isSensitivePath(targetRel)) throw httpErr('安全拦截：禁止挂载敏感凭证/密钥文件', 403);
      if (typeof readWorkspacePreview !== 'function') throw httpErr('当前环境不支持只读源码预览挂载', 501);
      const refWf = resolveRefWorkflow(group, s, workflowId);
      if (!refWf) throw httpErr('未找到参考工作流', 404);
      const alreadyIdx = s.sourceContext.files.findIndex((f) => f && f.relPath === targetRel);
      if (alreadyIdx < 0 && s.sourceContext.files.length >= MAX_DISCUSSION_MOUNTED_FILES) {
        throw httpErr(`单场讨论最多挂载 ${MAX_DISCUSSION_MOUNTED_FILES} 份只读源码文件，请先移除旧文件`, 400);
      }
      const preview = await readWorkspacePreview(group, refWf, { relPath: targetRel, userId, displayName });
      const fileObj = preview?.file || preview || {};
      if (fileObj.isBinary) throw httpErr('不支持把二进制或图片文件挂载为源码上下文', 400);
      const content = redactSecrets(String(fileObj.content || ''));
      const truncated = Boolean(fileObj.truncated) || content.length > MAX_DISCUSSION_FILE_CHARS;
      const snippet = content.slice(0, MAX_DISCUSSION_FILE_CHARS);
      const otherLen = s.sourceContext.files.reduce((sum, f, idx) => (idx === alreadyIdx ? sum : sum + String(f?.content || '').length), 0);
      if (otherLen + snippet.length > MAX_DISCUSSION_TOTAL_CONTEXT_CHARS) {
        throw httpErr('已挂载只读源码总大小已达 96KB 上限，请先移除部分文件后再挂', 400);
      }
      const nextFile = {
        relPath: trimStr(fileObj.relPath || targetRel, 260),
        size: Number(fileObj.size) || Buffer.byteLength(content, 'utf8'),
        truncated,
        content: snippet,
        addedAt: Date.now(),
        addedBy: trimStr(displayName || userId, 60),
      };
      if (alreadyIdx >= 0) s.sourceContext.files[alreadyIdx] = nextFile;
      else s.sourceContext.files.push(nextFile);
      if (workflowId) {
        s.sourceContext.refWorkflowId = trimStr(refWf.id || refWf.roomId);
        s.sourceContext.refRoomId = trimStr(refWf.roomId || refWf.id);
        s.sourceContext.refWorkflowLabel = trimStr(refWf.label, 80);
      }
    } else {
      const refWf = resolveRefWorkflow(group, s, workflowId);
      if (!refWf) throw httpErr('未找到参考工作流', 404);
      if (typeof pullSummary !== 'function') throw httpErr('当前环境不支持拉取目录摘要', 501);
      const res = await pullSummary(group, refWf, { userId, displayName });
      const summary = redactSecrets(trimStr(res?.summary || res || '', 4000));
      s.sourceContext.refWorkflowId = trimStr(refWf.id || refWf.roomId);
      s.sourceContext.refRoomId = trimStr(refWf.roomId || refWf.id);
      s.sourceContext.refWorkflowLabel = trimStr(refWf.label, 80);
      s.sourceContext.summary = summary || '（该工作区暂无可读取文件摘要）';
      s.sourceContext.summaryAt = Date.now();
    }

    s.updatedAt = Date.now();
    group.updatedAt = s.updatedAt;
    save();
    const clean = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
    return clean;
  }

  function postMessage(group, sessionId, { userId, displayName = '', text = '', mode = 'broadcast', targetWorkflowId = '' } = {}) {
    const s = requireSession(group, sessionId);
    if (s.busy) throw httpErr('讨论室里还有模型正在发言，请稍候几秒完成当前轮次', 409);

    const cleanMode = ['chat', 'broadcast', 'roundtable', 'mention'].includes(mode) ? mode : 'broadcast';
    const cleanText = redactSecrets(trimStr(text, 8000));
    const activeParts = (s.participants || []).filter((p) => p && p.enabled !== false);
    if (cleanMode !== 'roundtable' && !cleanText) {
      throw httpErr('请输入要讨论的议题或问题', 400);
    }
    if (cleanMode === 'roundtable' && !(s.messages || []).length && !cleanText) {
      throw httpErr('请先发表一轮议题观点，再发起交叉互评', 400);
    }

    let targets = [];
    if (cleanMode !== 'chat') {
      if (cleanMode === 'mention') {
        const key = trimStr(targetWorkflowId);
        const target = activeParts.find((p) => p.workflowId === key || p.roomId === key || p.label === key);
        if (!target) throw httpErr('请先勾选并指定要 @点名 提问的参会工作流', 400);
        targets = [target];
      } else {
        targets = activeParts;
      }
      if (!targets.length) throw httpErr('请至少在右侧勾选 1 条参会工作流后再让 AI 发言', 400);
      if (typeof askLead !== 'function') throw httpErr('未配置主控调用器', 501);
    }

    const now = Date.now();
    s.messages ||= [];
    if (cleanText) {
      s.messages.push({
        id: genId('dmsg'),
        senderType: 'human',
        senderId: trimStr(userId),
        senderName: trimStr(displayName || userId || '总指挥', 60),
        workflowId: '',
        roomId: '',
        workflowLabel: '',
        hostName: '',
        role: DISCUSSION_PARTICIPANT_ROLES.EXECUTOR,
        round: 0,
        mode: cleanMode,
        text: cleanText,
        status: 'done',
        at: now,
      });
    }

    if (cleanMode === 'chat' || !targets.length) {
      s.updatedAt = now;
      group.updatedAt = now;
      save();
      const clean = sanitizeDiscussionSession(s);
      emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
      return { session: clean, dispatched: false };
    }

    const prevMaxRound = s.messages.reduce((mx, m) => Math.max(mx, Number(m?.round) || 0), 0);
    const nextRound = prevMaxRound + 1;
    const placeholders = targets.map((p) => {
      const msg = {
        id: genId('dmsg'),
        senderType: 'agent',
        senderId: p.workflowId,
        senderName: p.label,
        workflowId: p.workflowId,
        roomId: p.roomId,
        workflowLabel: p.label,
        hostName: p.hostName,
        role: p.role,
        round: nextRound,
        mode: cleanMode,
        text: p.role === DISCUSSION_PARTICIPANT_ROLES.ADVISOR ? '🧠 正在结合共享源码给出参谋意见…' : '🛠️ 正在结合共享源码与工程上下文思考…',
        status: 'streaming',
        at: Date.now(),
      };
      s.messages.push(msg);
      return { participant: p, msg };
    });

    const userPromptByRoom = new Map();
    for (const { participant } of placeholders) {
      userPromptByRoom.set(participant.roomId, buildDiscussionUserPrompt(s, participant, { mode: cleanMode, humanPrompt: cleanText }));
    }

    s.busy = true;
    s.busyLabel = cleanMode === 'roundtable'
      ? `第 ${nextRound} 轮交叉互评进行中（${targets.length} 位主控）…`
      : (cleanMode === 'mention' ? `正在等待「${targets[0].label}」回复…` : `正在并发征询 ${targets.length} 位主控意见…`);
    s.activeRoomIds = targets.map((t) => t.roomId);
    s.updatedAt = Date.now();
    group.updatedAt = s.updatedAt;
    save();

    const cleanImmediate = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: cleanImmediate });

    const donePromise = Promise.all(placeholders.map(async ({ participant, msg }) => {
      try {
        const sysPrompt = buildDiscussionSystemPrompt(participant, s, group);
        const usrPrompt = userPromptByRoom.get(participant.roomId) || '';
        const res = await askLead(group, participant, {
          systemPrompt: sysPrompt,
          userPrompt: usrPrompt,
          roleLabel: '议事讨论室',
          streamingHint: `💬 正在参与协作组「${group.name || '协作组'}」议事讨论室（${s.title}）…`,
        });
        const replyText = redactSecrets(trimStr(res?.text || res || '', 8000));
        msg.text = replyText || '（本轮未返回文本观点）';
        msg.status = 'done';
      } catch (err) {
        msg.text = `❌ 发言失败：${redactSecrets(err?.message || '模型调用失败')}`;
        msg.status = 'error';
      } finally {
        msg.at = Date.now();
        s.activeRoomIds = (s.activeRoomIds || []).filter((rid) => rid !== participant.roomId);
        s.updatedAt = Date.now();
        save();
        emit(group.id, 'discussion-updated', { groupId: group.id, session: sanitizeDiscussionSession(s) });
      }
    })).finally(() => {
      s.busy = false;
      s.busyLabel = '';
      s.activeRoomIds = [];
      s.updatedAt = Date.now();
      group.updatedAt = s.updatedAt;
      save();
      emit(group.id, 'discussion-updated', { groupId: group.id, session: sanitizeDiscussionSession(s) });
    });

    return { session: cleanImmediate, dispatched: true, done: donePromise };
  }

  function synthesizePlan(group, sessionId, { userId, displayName = '', targetWorkflowId = '' } = {}) {
    const s = requireSession(group, sessionId);
    if (s.busy) throw httpErr('讨论室当前正忙，请等上一轮发言结束后再收敛方案', 409);
    const activeParts = (s.participants || []).filter((p) => p && p.enabled !== false);
    if (!activeParts.length) throw httpErr('请至少勾选 1 条参会工作流后再收敛方案', 400);
    if (typeof askLead !== 'function') throw httpErr('未配置主控调用器', 501);

    const key = trimStr(targetWorkflowId);
    const picked = (key && activeParts.find((p) => p.workflowId === key || p.roomId === key))
      || activeParts.find((p) => p.role === DISCUSSION_PARTICIPANT_ROLES.EXECUTOR)
      || activeParts[0];

    s.busy = true;
    s.busyLabel = `主控「${picked.label}」正在把讨论收敛为可执行分工单…`;
    s.activeRoomIds = [picked.roomId];
    s.updatedAt = Date.now();
    group.updatedAt = s.updatedAt;
    save();
    const cleanImmediate = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: cleanImmediate });

    const donePromise = (async () => {
      try {
        const res = await askLead(group, picked, {
          systemPrompt: '你是协助团队敲定终稿的主控架构师。请忠实汇总多方讨论共识与共享源码依据，严格输出一个 JSON 分工方案，不要改变人类既定角色定位。',
          userPrompt: buildSynthesisPrompt(s, group),
          roleLabel: '议事收敛分工',
          streamingHint: `📋 正在将协作组「${group.name || '协作组'}」议事讨论收敛为可执行任务单…`,
        });
        const plan = parseDiscussionPlan(String(res?.text || res || ''), s);
        plan.synthesizedByWorkflowId = picked.workflowId;
        plan.synthesizedByLabel = picked.label;
        s.plan = plan;
        s.status = 'planned';
      } catch (err) {
        s.messages ||= [];
        s.messages.push({
          id: genId('dmsg'),
          senderType: 'agent',
          senderId: picked.workflowId,
          senderName: picked.label,
          workflowId: picked.workflowId,
          roomId: picked.roomId,
          workflowLabel: picked.label,
          hostName: picked.hostName,
          role: picked.role,
          round: 0,
          mode: 'synthesize',
          text: `❌ 收敛分工失败：${redactSecrets(err?.message || '未知错误')}`,
          status: 'error',
          at: Date.now(),
        });
      } finally {
        s.busy = false;
        s.busyLabel = '';
        s.activeRoomIds = [];
        s.updatedAt = Date.now();
        group.updatedAt = s.updatedAt;
        save();
        emit(group.id, 'discussion-updated', { groupId: group.id, session: sanitizeDiscussionSession(s) });
      }
    })();

    return { session: cleanImmediate, done: donePromise };
  }

  function updatePlan(group, sessionId, { goal, summary, sharedContract, tasks } = {}) {
    const s = requireSession(group, sessionId);
    s.plan ||= { goal: s.title, summary: '', sharedContract: '', tasks: [], updatedAt: Date.now() };
    if (goal !== undefined) s.plan.goal = redactSecrets(trimStr(goal, 600));
    if (summary !== undefined) s.plan.summary = redactSecrets(trimStr(summary, 3500));
    if (sharedContract !== undefined) s.plan.sharedContract = redactSecrets(trimStr(sharedContract, 3500));
    if (Array.isArray(tasks)) {
      const executors = (s.participants || []).filter((p) => p && p.enabled !== false && p.role === DISCUSSION_PARTICIPANT_ROLES.EXECUTOR);
      const execMap = new Map();
      for (const ex of executors) {
        execMap.set(ex.workflowId, ex);
        execMap.set(ex.roomId, ex);
      }
      s.plan.tasks = tasks
        .filter((t) => t && typeof t === 'object' && (trimStr(t.title) || trimStr(t.instruction)))
        .slice(0, 24)
        .map((t, idx) => {
          const picked = execMap.get(trimStr(t.assigneeWorkflowId))
            || execMap.get(trimStr(t.assigneeRoomId))
            || (executors.length === 1 ? executors[0] : null);
          return {
            id: trimStr(t.id) || `dtask_${idx + 1}`,
            title: redactSecrets(trimStr(t.title || `任务 ${idx + 1}`, 180)),
            instruction: redactSecrets(trimStr(t.instruction || t.title, 3500)),
            files: Array.isArray(t.files)
              ? t.files.map((x) => trimStr(x, 200)).filter(Boolean).slice(0, 20)
              : String(t.files || '').split(/[,，\n]/).map((x) => trimStr(x, 200)).filter(Boolean).slice(0, 20),
            acceptance: redactSecrets(trimStr(t.acceptance, 600)),
            assigneeWorkflowId: picked ? picked.workflowId : '',
            assigneeRoomId: picked ? picked.roomId : '',
            assigneeLabel: picked ? picked.label : '未指定执行工作流',
          };
        });
    }
    s.plan.updatedAt = Date.now();
    s.updatedAt = s.plan.updatedAt;
    group.updatedAt = s.updatedAt;
    save();
    const clean = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
    return clean;
  }

  async function dispatchPlan(group, sessionId, { userId, displayName = '' } = {}) {
    const s = requireSession(group, sessionId);
    if (s.busy) throw httpErr('讨论室当前仍有发言进行中，请稍候再派发', 409);
    const tasks = Array.isArray(s.plan?.tasks) ? s.plan.tasks : [];
    if (!tasks.length) throw httpErr('请先点击「收敛方案并拟定分工」或手动添加任务后再派发', 400);
    if (typeof dispatchWorkflow !== 'function') throw httpErr('未配置工作流派发器', 501);

    const executors = (s.participants || []).filter((p) => p && p.enabled !== false && p.role === DISCUSSION_PARTICIPANT_ROLES.EXECUTOR);
    if (!executors.length) {
      throw httpErr('当前参会工作流均设为「仅参谋讨论（不接活）」，请至少将一条工作流切换为「参与执行」后再派发', 400);
    }
    const execMap = new Map();
    for (const ex of executors) {
      execMap.set(ex.workflowId, ex);
      execMap.set(ex.roomId, ex);
    }

    const byRoomId = new Map();
    for (const t of tasks) {
      const targetExec = execMap.get(trimStr(t.assigneeWorkflowId))
        || execMap.get(trimStr(t.assigneeRoomId))
        || (executors.length === 1 ? executors[0] : null);
      if (!targetExec) continue;
      if (!byRoomId.has(targetExec.roomId)) byRoomId.set(targetExec.roomId, { workflow: targetExec, tasks: [] });
      byRoomId.get(targetExec.roomId).tasks.push(t);
    }

    if (!byRoomId.size) {
      throw httpErr('暂无任务归属于「参与执行」的工作流，请为任务指定执行工作流', 400);
    }

    const launched = [];
    await Promise.all([...byRoomId.values()].map(async ({ workflow, tasks: wfTasks }) => {
      const prompt = buildWorkflowDispatchPrompt(s, workflow, wfTasks, group);
      const discussionBrief = buildDiscussionBrief(s, workflow, wfTasks);
      const res = await dispatchWorkflow(group, workflow, {
        userId,
        displayName,
        prompt,
        discussionBrief,
      });
      launched.push({
        workflowId: workflow.workflowId,
        roomId: workflow.roomId,
        label: workflow.label,
        hostUserId: workflow.hostUserId,
        taskCount: wfTasks.length,
        queuedOffline: Boolean(res?.queuedOffline || res?.queued),
      });
    }));

    const now = Date.now();
    s.status = 'dispatched';
    s.dispatched = {
      at: now,
      byUserId: trimStr(userId),
      byName: trimStr(displayName || userId, 60),
      launched,
    };
    s.updatedAt = now;
    group.updatedAt = now;
    save();
    const clean = sanitizeDiscussionSession(s);
    emit(group.id, 'discussion-updated', { groupId: group.id, session: clean });
    return { ok: true, launched, session: clean };
  }

  return {
    createSession,
    getSession,
    updateSession,
    browseContext,
    updateContext,
    postMessage,
    synthesizePlan,
    updatePlan,
    dispatchPlan,
  };
}

