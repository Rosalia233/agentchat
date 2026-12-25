/**
 * AgentChat 3.0 跨模型互审、证据徽章与分歧解析模块（src/collab/evidence.js）
 *
 * - 只调用现有 parseReviewVerdict，不改动 src/collab/ 任何既有导出签名
 * - 互审绿标条件：VERDICT: PASS && 审查者 vendor !== 所有执行者 vendor && 无未决分歧
 * - 证据徽章解析：兼容 [] / ［］ / 【】 与单行多标签（[实测] / [推算] / [未做] / 未标注）
 * - 分歧解析：解析「分歧：<议题> | A: <方案> (<成员>) | B: <方案> (<成员>)」
 */
import { parseReviewVerdict } from './verdict.js';

export const EVIDENCE_WORKER_PROMPT_RULE =
  '【证据标签】关键结论标 `[实测]`（附命令/输出）、`[推算]` 或 `[未做]`；无依据标 `[实测]` 将被打回。';

export const EVIDENCE_REVIEWER_PROMPT_RULE =
  '【实测核验】执行者标 `[实测]` 却缺真实命令/输出证据时，一律判 `VERDICT: REWORK`。';

export const DISAGREEMENT_SYNTH_PROMPT_RULE =
  '【分歧格式】仅当存在需用户裁决的实质分歧时单行输出：`分歧：<议题> | A: <方案A> (<成员A>) | B: <方案B> (<成员B>)`。';

const TAG_MAP = {
  '实测': { tag: 'verified', label: '实测' },
  '推算': { tag: 'inferred', label: '推算' },
  '未做': { tag: 'not_done', label: '未做' },
};

const TAG_GLOBAL_RE = /[\[\uFF3B\u3010]\s*(实测|推算|未做)\s*[\]\uFF3D\u3011]/g;

export function normalizeVendorForReview(member) {
  if (!member) return '';
  if (typeof member === 'string') return normalizeVendorForReview({ kind: member, model: member });
  const kind = String(member.kind || '').trim().toLowerCase();
  const model = String(member.model || '').trim().toLowerCase();
  const explicit = String(member.vendor || '').trim().toLowerCase();
  const combined = `${explicit} ${kind} ${model}`;

  if (explicit && !['api', 'apibot', 'http-openai'].includes(explicit)) {
    return explicit === 'antigravity' ? 'gemini' : explicit;
  }
  if (kind === 'claude-cli' || /\bclaude\b|sonnet|opus|haiku/i.test(combined)) return 'claude';
  if (kind === 'codex-cli' || /\bcodex\b|\bgpt[-\w.]*|\bo[134](?:-|$)/i.test(combined)) return 'codex';
  if (kind === 'deepseek-cli' || /deepseek/i.test(combined)) return 'deepseek';
  if (kind === 'agy-cli' || /gemini|antigravity/i.test(combined)) return 'gemini';
  if (kind.endsWith('-cli')) return kind.replace(/-cli$/, '');
  if (model) return `model:${model.split('/')[0]}`;
  if (member.botId) return `bot:${String(member.botId)}`;
  return kind || '';
}

export function hasCommandOrOutputEvidence(text = '') {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/`[^`]{2,}`/.test(s)) return true;
  if (/\b(?:node|npm|npx|pnpm|yarn|bun|pytest|python|pip|git|rg|grep|curl|powershell|pwsh|cmd|cargo|go|rustc|vitest|jest|mocha|tsc|esbuild|make)\b(?:\s+[^\s]+)?/i.test(s)) {
    return true;
  }
  if (/(?:exit(?:\s*code)?|退出码|状态码|HTTP)\s*[=:：]?\s*\d{1,3}/i.test(s)) return true;
  if (/\b\d+\s*\/\s*\d+\s*(?:passed|通过|pass)\b/i.test(s)) return true;
  if (/\b(?:passed|pass|ok)\s+\d+\b|\b(?:pass|fail)\s*\d+\b/i.test(s)) return true;
  if (/(?:输出|返回|日志|结果|耗时)\s*[：:]\s*\S{2,}/.test(s)) return true;
  return false;
}

export function parseEvidenceBadges(text = '') {
  const raw = String(text || '');
  const items = [];
  const counts = { verified: 0, inferred: 0, notDone: 0, unlabeled: 0 };
  const unsubstantiatedVerified = [];
  if (!raw.trim()) return { items, counts, unsubstantiatedVerified };

  let inCodeFence = false;
  const lines = raw.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed) continue;
    if (/^---+$/.test(trimmed)) continue;
    if (/^(?:VERDICT|裁决|判定)\s*[：:]/i.test(trimmed)) continue;
    if (/^(?:>\s*)?(?:\*\*)?分歧\s*[：:]/i.test(trimmed)) continue;

    const clean = trimmed
      .replace(/^>\s*/, '')
      .replace(/^(?:[-*•]+|\d+[.)、])\s*/, '')
      .trim();
    if (!clean) continue;

    const matches = [...clean.matchAll(TAG_GLOBAL_RE)];
    if (matches.length > 0) {
      for (let i = 0; i < matches.length; i += 1) {
        const m = matches[i];
        const info = TAG_MAP[m[1]];
        if (!info) continue;
        const start = m.index;
        const end = start + m[0].length;
        const nextStart = i + 1 < matches.length ? matches[i + 1].index : clean.length;
        let seg = clean.slice(end, nextStart).replace(/^[\s：:，,;；]+|[\s;；]+$/g, '').trim();
        if (!seg && start > 0) {
          const prevEnd = i > 0 ? (matches[i - 1].index + matches[i - 1][0].length) : 0;
          seg = clean.slice(prevEnd, start).replace(/^[\s：:，,;；]+|[\s;；]+$/g, '').trim();
        }
        const claimText = seg || clean.replace(TAG_GLOBAL_RE, '').trim() || clean;
        const evidenceOk = info.tag === 'verified' ? hasCommandOrOutputEvidence(`${claimText} ${clean}`) : true;
        const entry = {
          text: claimText,
          tag: info.tag,
          label: info.label,
          hasCommandEvidence: evidenceOk,
        };
        items.push(entry);
        if (info.tag === 'verified') {
          counts.verified += 1;
          if (!evidenceOk) unsubstantiatedVerified.push(entry);
        } else if (info.tag === 'inferred') {
          counts.inferred += 1;
        } else if (info.tag === 'not_done') {
          counts.notDone += 1;
        }
      }
      continue;
    }

    // 仅将明显的结论/要点清单行计为未标注，避免把普通标题或过渡语误算为未标注结论
    const isBulletOrConclusion = /^(?:[-*•]+|\d+[.)、])\s+/.test(trimmed)
      || /^(?:结论|总结|风险|建议|下一步)[：:]/.test(clean);
    if (isBulletOrConclusion && !/^#{1,6}\s/.test(clean) && clean.length >= 6) {
      counts.unlabeled += 1;
      items.push({
        text: clean,
        tag: 'unlabeled',
        label: '未标注',
        hasCommandEvidence: false,
      });
    }
  }

  return { items, counts, unsubstantiatedVerified };
}

function splitOptionMember(rawOpt = '') {
  const s = String(rawOpt || '').replace(/\*+/g, '').trim();
  const m = s.match(/^(.*?)\s*[（(]([^（）()]{1,40})[）)]\s*$/);
  if (m && m[1].trim()) {
    return { text: m[1].trim(), member: m[2].trim() };
  }
  return { text: s, member: '' };
}

export function parseDisagreements(text = '') {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const out = [];
  let inCodeFence = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmed) continue;
    const clean = trimmed
      .replace(/^[\s#>*\-•·`]+/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .trim();
    const m = clean.match(/^分歧\s*[：:]\s*([^|｜]+?)\s*[|｜]\s*A\s*[：:]\s*([^|｜]+?)\s*[|｜]\s*B\s*[：:]\s*(.+)$/i);
    if (!m) continue;
    const topic = m[1].trim();
    const optionA = splitOptionMember(m[2]);
    const optionB = splitOptionMember(m[3]);
    if (!topic || !optionA.text || !optionB.text) continue;
    out.push({
      id: `d_${out.length + 1}`,
      topic,
      optionA,
      optionB,
      resolved: false,
      decision: null,
    });
  }
  return out;
}

export function computeCrossModelReview({
  verdictText = '',
  verdictObj = null,
  reviewer = null,
  executors = [],
  hasUnresolvedDisagreement = false,
} = {}) {
  const parsed = verdictObj || parseReviewVerdict(verdictText);
  const passed = Boolean(parsed?.passed === true);
  const envBlocked = Boolean(parsed?.envBlocked);
  const hasReview = Boolean(verdictObj || String(verdictText || '').trim());
  const verdict = envBlocked
    ? 'BLOCKED'
    : (passed ? 'PASS' : (hasReview ? 'REWORK' : 'NONE'));

  const reviewerVendor = normalizeVendorForReview(reviewer);
  const executorVendors = [...new Set(
    (Array.isArray(executors) ? executors : [])
      .map((m) => normalizeVendorForReview(m))
      .filter(Boolean)
  )];

  const unresolved = Boolean(hasUnresolvedDisagreement);
  const crossModel = Boolean(
    verdict === 'PASS'
    && !unresolved
    && reviewerVendor
    && executorVendors.length > 0
    && !executorVendors.includes(reviewerVendor)
  );

  const badgeState = unresolved
    ? 'pending-decision'
    : (crossModel
      ? 'cross-model-pass'
      : (verdict === 'PASS' ? 'same-model-pass' : 'not-passed'));

  return {
    verdict,
    passed,
    envBlocked,
    reviewerVendor,
    executorVendors,
    crossModel,
    hasUnresolvedDisagreement: unresolved,
    badgeState,
  };
}
