/**
 * MEMORY-EXTRACT（Phase 1）
 *
 * 设计文档：docs/AI聊天内容融入记忆拟人计划思路文档.md
 *
 * 核心理念：只记 bot 自己说的话里有价值信息 → 沉淀为人格属性描述。
 * 不记对话记录格式（"10-09 小柚说：我怕打雷"），记人格属性格式（"她害怕打雷"）。
 *
 * 工作流：
 * 1. bot 发消息后（sender.js appendSelf 之后），把 text 丢给 judge 0.8B
 * 2. judge 判定"值不值得记"，值得 → 提取成一句人格属性描述，不值得 → 输出"无"
 * 3. 结果追加到 memory-{角色}.jsonl，先只存不取观察质量
 *
 * judge 调用走 /chat/completions（不走 jevAsk 的 grammar 标签模式——
 * 记忆提取需要自由生成文字，不是 YES/NO 判定）。remote 模式下 host 从
 * config.localJev.host 读取（192.168.137.1），和 jevAsk 同一个 endpoint。
 */
import { getConfig, DATA_DIR } from './config.js';
import fs from 'node:fs';
import path from 'node:path';

// standalone mode fallback（getConfig/DATA_DIR 在非 QQ Agent 运行时下可能抛错）
const _safeDataDir = (() => { try { return DATA_DIR; } catch { return null; } })();
const _safeGetConfig = (() => { try { return getConfig; } catch { return null; } })();

// 记忆文件存放目录（和 data 同级，不混进 messages 日志）
function memoryDir() {
  if (_safeDataDir) return path.join(_safeDataDir, 'memory');
  // standalone mode fallback（backfill 脚本用 cwd）
  return path.join(process.cwd(), 'data', 'memory');
}

// 角色名清洗：拿到 config.persona.botName，去掉可能的特殊字符
function roleName() {
  try { return String(_safeGetConfig?.()?.persona?.botName || 'bot').trim(); }
  catch { return 'bot'; }
}

function memoryFile() {
  return path.join(memoryDir(), `memory-${roleName()}.jsonl`);
}

// ── 跳过规则 ─────────────────────────────────────────────────────
// 跳过非文字内容 / 系统消息 / 场景即时对话——不是长期属性
function shouldSkip(text) {
  const t = String(text || '');
  if (!t || t.length < 3) return true;
  if (/^\[(图片|表情包|拍一拍|语音)/.test(t)) return true;
  if (/^【工作台收工】/.test(t)) return true;
  // 场景内即时对话（R18 动作描写 / 即时指令）——不是长期属性
  if (/^（.*）/.test(t) && t.length < 40) return true;  // 纯括号动作描写
  if (/^(你|快|别|继续|用力|轻点|慢点|停下)/.test(t) && t.length < 15) return true;  // 即时指令
  return false;
}

/**
 * 记忆提取 prompt。
 *
 * 给 judge 的 system + user，让它判断 bot 这句话里有没有值得长期记住的信息，
 * 有就提取成人格属性描述（"她害怕打雷"），没有就输出"无"。
 *
 * prompt 要点（按设计文档§三 Phase 1）：
 * - 只提取有价值的事实（喜好/习惯/情感/关系），不记废话
 * - 格式按人格属性写，不按对话条目写
 * - 输出"无"表示不值得记
 */
const SYSTEM_PROMPT = `你是一个记忆提取器。我会给你一个虚拟角色说的话，你需要判断这句话里有没有包含值得长期记住的信息。

值得记的信息包括：
- 喜好偏好（喜欢什么、讨厌什么、害怕什么）
- 生活习惯（经常做什么、怎么做）
- 情感状态（想谁了、心情好不好、开心还是难过）
- 和用户的关系（亲密程度、互动经历）

不值得记的：
- 日常寒暄（"嗯""好的""哈哈"）
- 场景内的即时对话（"你手别停""继续"）
- 即时事务回复（"饭做好了""水开了""汤在冒气了"）
- 对别人的指令或提醒（"姐姐，锅还在灶上呢"）

判断规则：
1. 只提取这句话本身透露出的角色的长期属性。
2. 只输出一句描述，不要用顿号或逗号拼凑多个。
3. 即时场景对话不算长期属性。
4. 事务性描述不算。
5. 描述要具体，把具体的事写进去。比如"饼干不是我偷的"应该记成"她偷饼干被抓过会嘴硬不承认"，不是泛化的"她做某事被抓到会嘴硬"。
6. 如果她否认做了某件具体的事（偷饼干/藏东西），描述成"她（做这件事）被抓到会嘴硬不承认"。

如果值得记，只输出一句人格属性描述，以"她"开头。例如：
- "她害怕打雷"
- "她最喜欢饼干"
- "她和哥哥很亲密"
- "她偷饼干被抓过会嘴硬不承认"

如果不值得记，只输出两个字：无`;

function buildMessages(roleName, text, chatKey) {
  const kind = String(chatKey || '').startsWith('private:') ? '私聊' : '群聊';
  const user = `角色「${roleName}」在${kind}里说：「${text}」\n\n提取人格属性描述，或输出"无"：`;
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user }
  ];
}

/**
 * 调用 judge 提取记忆。走 /chat/completions（和 jevAsk 同一个 endpoint，
 * 但不用 grammar 锁标签——记忆提取需要自由生成文字）。
 *
 * @returns {Promise<{extracted: string|null, ms: number, error?: string}>}
 *   extracted = null 表示"无"或提取失败，不记。
 */
export async function extractMemory({ text, chatKey, timeoutMs } = {}) {
  let cfg = {};
  try { cfg = _safeGetConfig?.()?.localJev || {}; } catch { /* standalone: use defaults */ }
  // 记忆提取用独立端口：优先 config.memory.extract.port，其次 config.memory.judgePort，
  // 再次 env（standalone/backfill），最后默认 18081（MiniCPM5 常驻端口，区别于 judge :18080）
  const memCfg = (() => { try { return _safeGetConfig?.()?.memory || {}; } catch { return {}; } })();
  // BUGFIX 2026-10-14：fallback 顺序反了 —— cfg.host 是 localJev 的 192.168.137.1（画图桥），
  // :18081 在那台机器上根本没有服务 → 每次提取都 connect 超时，memory-*.jsonl 从未写过一行。
  // 本机 :18081 才是 MiniCPM5 常驻。正确顺序：memory.judgeHost > env > 127.0.0.1。
  const host = memCfg.judgeHost || process.env.MEMORY_JUDGE_HOST || '127.0.0.1';
  const port = Number(memCfg.judgePort || memCfg.extract?.port) || Number(process.env.MEMORY_JUDGE_PORT) || 18081;
  const baseUrl = `http://${host}:${port}/v1`;
  const model = String(memCfg.judgeModel || cfg.modelId || 'minicpm5-2b');
  const role = roleName();

  const t0 = Date.now();
  try {
    const body = {
      model,
      messages: buildMessages(role, text, chatKey),
      temperature: 0,
      max_tokens: 48,          // 人格属性描述一句话，不需要长
      stream: false,
      // 0.8B 混合思考模型：关思考通道，直接出 content
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
      thinking: { type: 'disabled' }
    };
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // 记忆专用超时 12s（不用 localJev 的 4s——那是本机 judge :18080 的档；18081 忙时 4s 全灭）
      signal: AbortSignal.timeout(Number(timeoutMs ?? memCfg.judgeTimeoutMs) || 12000)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { extracted: null, ms: Date.now() - t0, error: `HTTP ${res.status}: ${errText.slice(0, 100)}` };
    }
    const data = await res.json();
    const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
    const ms = Date.now() - t0;

    // 判定输出
    if (!content || content === '无' || content === '无。') {
      return { extracted: null, ms };
    }
    // 清理：去掉可能的引号包裹、前后空白、"她"开头但过短的废输出
    const cleaned = content.replace(/^["''「」「」\s]+|["''「」「」\s]+$/g, '').trim();
    if (!cleaned || cleaned === '无' || cleaned.length < 4) {
      return { extracted: null, ms };
    }
    // 必须以"她"开头才认（judge 偶尔吐原句，如"你手别停"——不是人格属性）
    if (!cleaned.startsWith('她')) {
      return { extracted: null, ms };
    }
    return { extracted: cleaned, ms };
  } catch (error) {
    return { extracted: null, ms: Date.now() - t0, error: String(error?.message ?? error) };
  }
}

/**
 * 写一条记忆到 JSONL。每行一个 JSON 对象。
 *
 * @param {object} entry - { ts, chatKey, text, attribute, ms }
 */
export function appendMemory(entry) {
  const dir = memoryDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 已存在 */ }
  const file = memoryFile();
  const line = JSON.stringify(entry, null, 0) + '\n';
  fs.appendFileSync(file, line, 'utf8');
}

/**
 * 记忆提取钩子入口。由 sender.js 在 appendSelf 之后调用。
 * fire-and-forget：绝不阻塞发送链，失败静默。
 *
 * @param {object} params - { text, chatKey, ts }
 */
export function memoryHook({ text, chatKey, ts } = {}) {
  if (!text || !chatKey) return;
  let cfg = {};
  try { cfg = _safeGetConfig?.() || {}; } catch { /* standalone */ }
  // 总开关（默认开，可 config.memory.extract.enabled = false 关掉）
  if (cfg.memory?.extract?.enabled === false) return;

  // 跳过非文字内容 / 系统消息 / 场景即时对话
  if (shouldSkip(text)) return;

  const role = roleName();
  const t = String(text).slice(0, 200);  // 截断长消息，judge 0.8B 处理不了太长的

  // fire-and-forget：不 await，不阻塞发送链
  extractMemory({ text: t, chatKey })
    .then((r) => {
      if (r.extracted) {
        appendMemory({
          ts: ts || Date.now(),
          chatKey: String(chatKey),
          role,
          text: t,
          attribute: r.extracted,
          ms: r.ms,
          source: 'live'
        });
        console.log(`[memory] ${role}：「${t.slice(0, 20)}…」→ 记「${r.extracted}」(${r.ms}ms)`);
      }
      if (r.error) {
        console.log(`[memory] ${role} 提取失败（静默）：${r.error}`);
      }
    })
    .catch(() => { /* 静默：记忆提取失败绝不影响发送 */ });
}
