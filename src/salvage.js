// 正文成稿判定（裁判）。
//
// 背景（2026-09-11 实测，号A = qwen3.7-flash）：
//   它约 22% 的运行**整轮不调用任何工具**，把"想说的话"直接写进正文。
//   而正文按设计是不会发到 QQ 的 —— 于是群里什么都收不到，用户看到的就是
//   "机器人不理我了"。历史上为了防止内心独白发出去，我们只能一律丢弃正文，
//   结果是把"它想说的话"和"它的内心思考"一起丢了：
//     - 想说的话：『主治大夫？你倒是给治治啊』      ← 该发出去
//     - 内心思考：『他这句有点没头没尾…不回算了』  ← 绝不能发
//   两者字面上很难用正则区分（都可能是短句、都可能带 #消息id），
//   所以这里用一个**极小提示词的裁判调用**来判：输入只有正文（+本轮触发消息），
//   输出 JSON。成本约 250 token 输入 / 20 token 输出，只在协议失败时才会跑。
//
// 保守优先：拿不准就 skip。把内心话发进群，比这轮不说话严重得多。
import { chatCompletion, apiWith } from './llm.js';
import { getConfig } from './config.js';
import { draftReplyLines } from './reply-recovery.js';
import fsJudge from 'node:fs';   // JUDGE-LORA：探测裁判 adapter 是否已训练落地

export const JUDGE_MARKER = '【正文成稿判定】';

/** 本机/局域网端点（本地小模型）：判不可靠，直接跳过。 */
export function isLocalEndpoint(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname;
    return ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(host) || host.endsWith('.local');
  } catch {
    return false;
  }
}

const PROMPT = `【正文成稿判定】
机器人被规定：要说的话必须通过工具发出去，写在正文里的群里看不到。判断下面这段正文
是（甲）能原样发出的成品消息，还是（乙）内心思考/计划/分析。
只输出 JSON：甲 {"action":"say","messages":["原句"]}（1~3条，不改写）；乙 {"action":"skip"}。拿不准输出 skip。`;

/** 粗解析 JSON（模型偶尔会包一层 ```json 或加一句话）。 */
export function parseJudgeReply(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const clean = (m) => String(m ?? '').replace(/\s+/g, ' ').trim()
    .replace(/^(?:回复\s*)?@\S+\s*/u, '').replace(/^#\d{4,}\s*/u, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    let obj = null;
    try {
      obj = JSON.parse(s.slice(start, end + 1));
    } catch {
      obj = null;
    }
    if (obj) {
      const action = String(obj?.action ?? '').toLowerCase();
      if (action !== 'say') return { say: false, messages: [] };
      const list = Array.isArray(obj.messages) ? obj.messages : (obj.messages ? [obj.messages] : []);
      const messages = list.map(clean).filter(Boolean).slice(0, 3);
      // 判成"要发"但没给出内容 = 无效判定，按 skip 处理（宁可沉默也不发空的）
      return { say: messages.length > 0, messages };
    }
  }
  // 宽松兜底：没给合法 JSON 时，只在**很短的输出**里认 SAY/SKIP 关键字。
  // （限制长度是因为长文本多半是模型的思考过程，里面随口出现 say 会造成误判。）
  if (s.length <= 80) {
    const m = s.match(/"action"\s*:\s*"(say|skip)"/i) || s.match(/\b(SAY|SKIP)\b/i);
    if (m) {
      if (m[1].toLowerCase() === 'skip') return { say: false, messages: [] };
      const arr = s.match(/"messages"\s*:\s*\[([\s\S]*?)\]/);
      const messages = arr ? [...arr[1].matchAll(/"([^"]{1,200})"/g)].map((x) => clean(x[1])).filter(Boolean).slice(0, 3) : [];
      return { say: messages.length > 0, messages };
    }
  }
  return null;
}

/**
 * 判定一段"模型只写了正文、没调工具"的文字该怎么处理。
 * @returns {Promise<{say: boolean, messages: string[], raw: string, error?: string}>}
 *          判定失败/接口报错时返回 say:false（安全侧），并带上 error 供日志排查。
 */
export async function judgeTextOnly({ text, trigger = '', overrides = null } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return { say: false, messages: [], raw: '' };
  const cfg = getConfig();
  const api = cfg.api || {};
  const parts = [];
  if (trigger) parts.push(`【本轮收到的消息】\n${String(trigger).slice(0, 400)}`);
  parts.push(`【机器人写在正文里的内容】\n${body.slice(0, 1500)}`);
  const opts = {
    ...apiWith(),
    // 预算必须给够：本地"会思考"的模型（实测 qwen3.5-4b）会把 300 token 全用在
    // reasoning 上、正文为空（finish_reason=length），给到 1200 才稳定吐 JSON。
    // 只按实际生成量计费，多给上限不额外花钱。
    slotId: 3,
    maxTokens: Math.max(600, Number(api.textOnlyJudgeTokens) || 1200),
    temperature: 0,
    // 裁判只是分类，不需要"思考"：主模型开着 thinking_budget 时这里必须显式关掉，
    // 否则每次裁判都会多烧一轮思考 token、还慢好几秒。
    disableThinking: true,
    ...(overrides || {})
  };
  // 本地小模型当裁判不可靠：实测 qwen3.5-4b（Q6_K）在 32 条样本上只有约 50% 准确率
  // —— 它是思考型模型，长提示词下 reasoning 会把预算吃光、正文为空（解析失败）。
  // 这里直接跳过（带 error 返回 → 上层退回"正则否决 + 旧兜底"），这样即使把号B 换回本地模型，
  // 也不会因为裁判误判把该说的话丢掉、或把内心话发出去。
  // 例外：显式配置 api.textOnlyJudgeLocal=true 时不跳过（本地跑大模型、或自测时要用）。
  const allowLocal = (overrides?.textOnlyJudgeLocal ?? cfg.api?.textOnlyJudgeLocal) === true;
  if (!allowLocal && isLocalEndpoint(opts.baseUrl)) {
    return { say: false, messages: [], raw: '', error: '本地端点跳过正文裁判（本地小模型当裁判不可靠）' };
  }
  try {
    const res = await chatCompletion({
      messages: [{ role: 'user', content: `${PROMPT}\n\n${parts.join('\n\n')}` }],
      tools: null,
      temperature: 0,
      overrides: opts
    });
    const raw = String(res?.message?.content ?? '');
    const parsed = parseJudgeReply(raw);
    const audit = { usage: res.usage, model: res.model, finishReason: res.finishReason };
    if (res.finishReason === 'length') return { say: false, messages: [], raw, ...audit, error: '裁判输出被截断' };
    if (!parsed) return { say: false, messages: [], raw, ...audit, error: '裁判输出无法解析' };
    return { ...parsed, raw, ...audit };
  } catch (error) {
    return { say: false, messages: [], raw: '', error: String(error?.message ?? error) };
  }
}

/** Account A recovery: select original line ids; never ask the judge to write a reply. */
// apiSwitchOverrides: 本会话切了 API（如本机 4B）时由 orchestrator 传入，
// 裁判必须跟着走，否则「省token」模式下每次抢救都会调一次付费模型。
// API-SWITCH
export async function judgeUnsentLines({ text, trigger = '', alreadySent = [], apiSwitchOverrides = null } = {}) {
  const lines = draftReplyLines(text);
  if (!lines.length) return { say: false, messages: [], raw: '' };
  // 指令压缩版（2026-10-11 Stage 3）：与训练数据 build_stage3_data.py 的
  // JUDGE_LINES_INSTR 逐字一致 —— 两阶段模型只在"训过什么格式"上守约，指令必须=训练分布
  const instruction = `【正文成稿判定】
待选内容是机器人误写在正文里、还没发出去的文字。逐行挑出能原样发给群友的成品句，
只输出 JSON：{"sendIds":[行号]}，一个都不选就输出 {"sendIds":[]}，不要输出别的。
规则：对群友说的成品话可选，带（动作）修饰的成品话也可选；纯分析、计划、内心戏、
复述历史、元话题（该不该回、我先发、根据设定）一律不选；拿不准的行不选；已发过的句子不再选。
答非所问的行不选：行的内容要和 trigger 里他说的话对得上——他在问事，行却在说别的（递吃的/撒娇/自顾自），就是没接住问题，不选。
示例：待选 1“他在问我有没有空，我得回一下。”，2“有空，你说” => {"sendIds":[2]}
示例：待选 1“我先去查一下，看看能不能搜到” => {"sendIds":[]}`;
  const payload = { trigger: String(trigger).slice(0, 400),
    alreadySent: alreadySent.slice(-20).map(s => ({ type: s.type, text: String(s.text || '').slice(0, 400) })),
    candidates: lines.map((content, i) => ({ id: i + 1, content })) };
  try {
    const res = await chatCompletion({ messages: [{ role: 'system', content: instruction },
      { role: 'user', content: JSON.stringify(payload) }], tools: null, temperature: 0,
      // SLOT-PIN-FIX（2026-10-15，探针实锤）：原来 slotId:3 写在 apiWith() 前面，
      // 而 apiWith() 展开的是整份 cfg.api（含 slotId 1/2）→ 把 3 盖回去 → 裁判每轮
      // 都跑在姐妹自己的槽上，把她 19K token 的前缀缓存冲掉 → 主调用永远全量
      // prefill（8.6-31.6s）。展开顺序反过来，裁判钉死专用槽 3。
      // THINK-OFF（2026-10-15）：主调用开思考后裁判也跟着想——死格式 JSON 任务
      // 不需要，还慢 + think 未闭合会空正文（THINK-RESCUE 兜但不如直接关）。
      overrides: { ...apiWith({ maxTokens: Math.max(512, Number(getConfig().api?.textOnlyJudgeTokens) || 1200) }), slotId: 3, disableThinking: true,
        // JUDGE-LORA（2026-10-15，Nono 拍板）：裁判专用 adapter（id 3）——文件存在才挂载。
        // 夜间训练产物 models/fork-lora/judge-adapter.gguf 落地 + 18085 重启后自动生效。
        ...(fsJudge.existsSync('D:/deepseek/models/fork-lora/judge-adapter.gguf') ? { lora: [{ id: 3, scale: 1.0 }] } : {}),
        ...(apiSwitchOverrides || {}) } });
    const raw = String(res.message?.content || '');
    const audit = { usage: res.usage, model: res.model, finishReason: res.finishReason, raw };
    if (res.finishReason === 'length') return { ...audit, say: false, messages: [], error: '裁判输出被截断' };
    let parsed;
    try { parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch {}
    if (!Array.isArray(parsed?.sendIds) || parsed.sendIds.some(id => !Number.isInteger(id))) {
      return { ...audit, say: false, messages: [], error: '裁判未返回有效行号' };
    }
    const ids = [...new Set(parsed.sendIds)].filter(id => id >= 1 && id <= lines.length).sort((a, b) => a - b);
    const messages = ids.map(id => lines[id - 1]);
    return { ...audit, say: messages.length > 0, messages };
  } catch (error) {
    return { say: false, messages: [], raw: '', error: String(error?.message ?? error) };
  }
}
