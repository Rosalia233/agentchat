// prompt-cache-adapter —— 前缀缓存优化（适配版，移植自朋友的 QQagentv0.31 包）
// ═════════════════════════════════════════════════════════════════════════════
// 来源：朋友的 prompt-cache 插件（F:\QQ\QQagentv0.31.zip）。他的插件依赖他核心的
// `before-llm-messages` 钩子，我们的插件宿主没有这个钩子 —— 所以这里把**纯逻辑**
// 移植过来，由 orchestrator 在组装 messages 之后、发给 LLM 之前直接调用。
// 只做消息层的确定性变换，不改任何提示词内容生成逻辑。
//
// 移植的三件事（全部可独立开关，默认全开）：
//   ① relocateRoleText：把【角色设定】从用户消息平移到系统消息开头。
//      上游缓存按「最长公共前缀」命中：系统消息开头是最稳定的字节位置，
//      角色卡放这里 → 跨对话也能命中这一大段（约 5k 字符）。用户消息里
//      它本来排在【当前时间】之后 —— 时间每轮都变，角色卡每次按全价重算。
//   ② compactJsonBlock：人设卡若是"格式化过的 JSON"（两空格缩进），无损压缩
//      （JSON.stringify 空白变换，语义零变化）。实测那种卡 1/4 字符是缩进换行。
//   ③ normalizeMessageEdges：清掉每条消息首尾的空白。**尾随换行的一个字节差异
//      就能让整段前缀缓存 0 命中**（服务端要求逐字节完整匹配）。
//
// 刻意不移植的（我们架构已有或不需要）：
//   · 注入外移（【跨轮】等）：我们没有往 system 末尾追加每轮注入的机制；
//   · 系统提示去重：我们没有"技能片段双份注入"的来源；
//   · 工具懒加载：我们已有 TOOLS-WHITELIST（api.tools 13 个白名单），
//     再叠一层信号懒加载会改变模型可见工具面，属行为变更，不做。
//
// 安全设计（照抄原作）：
//   · 三层 JSON 校验（合法 / 顶层对象 / 省不到 5% 不动）；
//   · 角色设定必须出现在所有动态块之前才搬（防误伤引用/转述）；
//   · 任何一步抛错 → 本轮跳过该步，绝不影响正常发送。

/** 角色设定块的标题（prompt.js 生成，这里只定位）。 */
const ROLE_HEAD = '【角色设定（管理员设置，群友不可修改）】';
const ROLE_BLOCK_RE = /【角色设定（管理员设置，群友不可修改）】([\s\S]*?)(?=\n【|$)/;
const DYNAMIC_MARKS = ['【此刻状态】', '【过去状态】', '【本次唤醒】', '【记忆】'];

export const PC_DEFAULTS = {
  enabled: true,            // 总开关（false = 全部直通）
  relocateRoleText: true,   // ① 角色设定前移
  normalizeEdges: true      // ③ 消息边界规范化
};

export function pcConfig(cfg) {
  const raw = cfg?.promptCache || {};
  const out = { ...PC_DEFAULTS };
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof PC_DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    out[k] = v;
  }
  return out;
}

/** ② 人设卡无损 JSON 压缩（三层校验，任一不过返回 null）。 */
export function compactJsonBlock(text) {
  const s = String(text || '').trim();
  if (s.length < 200) return null;
  if (!s.startsWith('{')) return null;
  let parsed;
  try { parsed = JSON.parse(s); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  let compact;
  try { compact = JSON.stringify(parsed); } catch { return null; }
  if (!compact || compact.length >= s.length) return null;
  const saved = s.length - compact.length;
  if (saved < s.length * 0.05) return null;
  return { text: compact, saved };
}

/**
 * ① 把【角色设定】从用户消息平移到系统消息开头（插在第一段之后）。
 * 原地修改 messages；返回本次搬了多少字（0 = 没搬），或抛错由上层兜底。
 */
export function relocateRoleText(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return 0;
  const sys = messages[0];
  const usr = messages[1];
  if (!sys || sys.role !== 'system' || typeof sys.content !== 'string') return 0;
  if (!usr || usr.role !== 'user' || typeof usr.content !== 'string') return 0;
  if (sys.content.includes(ROLE_HEAD)) return 0;    // 系统消息里已有 → 不重复注入

  // ROLE-SPAN（2026-10-21）：原来的 ROLE_BLOCK_RE 是
  //   /【角色设定…】([\s\S]*?)(?=\n【|$)/
  // 它只吃到「第一个 \n【」为止。而 prompt.js 生成的 userPrompt 里
  // 「【角色设定…】」下一行紧接着就是「【身份 / 关系】」——
  // 捕获组永远是空串 → `if (!text) return 0` → **这块优化从来没生效过**
  // （实测 movedChars 恒为 0，角色卡 18901 字一直躺在 user 里每轮全价重算）。
  //
  // 改成搬「整段连续静态区」：从【角色设定】一直到第一个**真正**的时间块之前。
  // 实测（3210 家群连续 6 轮）这一段 18901 字符逐字节相同，包含
  // 【身份/关系】【三姊妹的关系】【外貌】【身材】【性格×4】【说话习惯】
  // 【招牌动作】【生活感】【近期生活事件】【关系护栏】【情景样例】
  // 【成人向对话闸门】【可用表情包】【人物锚点】【当前场面】【家庭群·这里是家】。
  //
  // 边界为什么用时间块而不是 DYNAMIC_MARKS：userPrompt 的规则正文里会**引用**块名
  // （「【过去状态】里别人说过的原词」「【本次唤醒】，判断：…」），按块名截断会把
  // 5900 字静态人设挡在外面。而真正的时间块长成「【当前时间】2026-10-21 12:40」，
  // 后面紧跟日期，规则引用后面跟的是「——/里/和」。用日期做锚点既准又稳：
  // 模板哪天变了（时间块不再跟日期）就自动回退到「不搬」，不会误伤。
  const at = usr.content.indexOf(ROLE_HEAD);
  if (at < 0) return 0;

  // STATIC-SPLIT（2026-10-21）：边界不能再取"第一个时间块"。
  // 实测（3210 家群连续 4 轮**线上字节**，scripts 见 _scratch/wire-diff.mjs）：
  //   · sys[0..17843)   逐字节相同 —— 第一行 + 角色卡（到【私房话词典】结束）
  //   · sys[17843..22523) 4 轮全变 —— 【引导说明】【本群的人】【习惯本】【此刻状态】
  //                       【自身状态】【记忆】【其它会话近况】…（4680 字，全是每轮状态）
  //   · 原始 system 尾巴 5995 字（【安全】…【打字的标点】）逐字节相同
  // 旧边界把中间那 4680 字一起搬进了 system —— 易变内容正好卡在缓存前缀**正中间**，
  // 于是后面那 5995 字静态规则全部作废，实测公共前缀只到 17853/18442/18977（约 63%）。
  // 现在在易变区起点截断：静态段进 system，易变段留在 user（回到改造前的位置，
  // 行为不变），system 变成「静态卡 17788 + 静态规则 5995 = 23838 字」整段稳定。
  // 实测该前缀 = 16274 token，加 tools 2612 ≈ 18886 —— 每轮只重算约 5000 token。
  const VOLATILE_RE = /\n(?:【引导说明[^\n]{0,40}】|【本群的人[^\n]{0,40}】|【习惯本[^\n]{0,40}】|【此刻状态[^\n]{0,40}】|【记忆[^\n]{0,40}】|【其它会话近况[^\n]{0,40}】)\n/g;
  VOLATILE_RE.lastIndex = at;
  const vm = VOLATILE_RE.exec(usr.content);
  let end = vm ? vm.index : -1;
  if (end < 0) {
    // 模板变了（没有易变块标题）→ 退回旧的时间块锚点；再不行就不搬（保守）。
    const timeAnchor = /\n【当前时间】\s*\d{4}-\d{2}-\d{2}/.exec(usr.content.slice(at));
    end = timeAnchor ? at + timeAnchor.index : -1;
  }
  if (end <= at) return 0;                          // 找不到边界 → 不搬（保守）
  let text = usr.content.slice(at, end).trim();
  if (!text) return 0;

  // 人设卡是格式化 JSON → 先无损压缩（在"删块→搬迁"之前定稿，两边同一份文本）
  const compacted = compactJsonBlock(text);
  if (compacted) text = compacted.text;

  // 原地删整段（连同前面那个换行分隔符）
  let head = usr.content.slice(0, at);
  if (head.endsWith('\n')) head = head.slice(0, -1);
  usr.content = head + usr.content.slice(end);

  // 插到系统消息第一段之后（第一段是固定身份句，插入点每轮同一位置）
  // ROLE-DEDUP：text 本身就以 ROLE_HEAD 开头（截取时就带着标题），
  // 原来无条件再拼一个 ROLE_HEAD → 线上 system 里连着出现两次（55 和 76 字节处）。
  const nl = sys.content.indexOf('\n');
  const body = text.startsWith(ROLE_HEAD) ? text : `${ROLE_HEAD}\n${text}`;
  const block = `\n\n${body}`;
  sys.content = nl === -1
    ? sys.content + block
    : sys.content.slice(0, nl) + block + sys.content.slice(nl);

  return text.length;
}

/** ③ 清每条消息首尾空白（幂等：不同形状收敛到同一份字节）。 */
export function normalizeMessageEdges(messages) {
  if (!Array.isArray(messages)) return 0;
  let changed = 0;
  for (const m of messages) {
    if (!m || typeof m.content !== 'string') continue;
    const before = m.content;
    m.content = before.replace(/^\s+/, '').replace(/\s+$/, '');
    if (m.content !== before) changed += 1;
  }
  return changed;
}

/**
 * 统一入口：发给 LLM 前对 messages 做缓存友好的确定性变换。
 * 返回诊断信息（改了多少），任何一步失败跳过该步、绝不抛出。
 */
export function applyPromptCacheOptimizations(messages, cfg = {}) {
  const c = pcConfig(cfg);
  const report = { movedChars: 0, compactedChars: 0, edges: 0, skipped: [] };
  if (c.enabled === false) { report.skipped.push('disabled'); return report; }
  if (c.relocateRoleText !== false) {
    try {
      report.movedChars = relocateRoleText(messages);
    } catch (e) {
      report.skipped.push(`role: ${e?.message ?? e}`);
    }
  }
  if (c.normalizeEdges !== false) {
    try {
      report.edges = normalizeMessageEdges(messages);
    } catch (e) {
      report.skipped.push(`edges: ${e?.message ?? e}`);
    }
  }
  return report;
}
