// MEMORY-BACKFILL — 历史聊天批量回扫提取
//
// 从已有聊天日志（data*/messages/*.json）里批量跑 judge 0.8B，
// 把过去几个月 bot 说过的话里有价值的提取成人格属性记忆。
//
// 用法（在 QQ Agent/resources/app/ 目录下跑）：
//   node src/memory-backfill.mjs [--data data] [--data data-2] [--data data-3]
//                                [--role 小柚] [--limit 500] [--dry]
//
// 参数：
//   --data <dir>   指定 data 目录（可多个，默认 data + data-2 + data-3）
//   --role <name>  只扫指定角色（按 config.persona.botName 匹配目录）
//   --limit <n>    每个文件最多扫多少条 self 消息（默认 2000）
//   --dry          只打印不写文件
//   --concurrency <n>  并发数（默认 1，judge 0.8B 单并发最稳）
//
// 产物：写到对应 data 目录的 memory/memory-{角色}.jsonl，source=backfill
//
import fs from 'node:fs';
import path from 'node:path';

// ── 参数解析 ──────────────────────────────────────────────────────
const args = process.argv.slice(2);
const opts = { dataDirs: [], role: '', limit: 2000, dry: false, concurrency: 1 };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data') { opts.dataDirs.push(args[++i]); continue; }
  if (args[i] === '--role') { opts.role = args[++i]; continue; }
  if (args[i] === '--limit') { opts.limit = Number(args[++i]) || 2000; continue; }
  if (args[i] === '--dry') { opts.dry = true; continue; }
  if (args[i] === '--concurrency') { opts.concurrency = Number(args[++i]) || 1; continue; }
}

// 默认扫三个 data 目录（QQ Agent 安装目录下的 data/data-2/data-3）
if (!opts.dataDirs.length) {
  // app/src → app → resources/app → QQ Agent（data 在 QQ Agent 根目录下）
  const agentRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  for (const d of ['data', 'data-2', 'data-3']) {
    const p = path.join(agentRoot, d);
    if (fs.existsSync(p)) opts.dataDirs.push(p);
  }
}

// ── 角色名映射（data 目录 → 角色名）──────────────────────────────
// 从 HANDOFF.md 实锤：data=小柚 / data-2=桐子 / data-3=椿花
const ROLE_MAP = { 'data': '小柚', 'data-2': '桐子', 'data-3': '椿花' };

function roleForDataDir(dataDir) {
  const base = path.basename(dataDir);
  return ROLE_MAP[base] || '';
}

// ── judge 调用 ───────────────────────────────────────────────────
// 和 memory-extract.js 同一套 prompt + endpoint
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

function buildMessages(roleName, text, kind) {
  const user = `角色「${roleName}」在${kind}里说：「${text}」\n\n提取人格属性描述，或输出"无"：`;
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user }
  ];
}

const JUDGE_HOST = process.env.MEMORY_JUDGE_HOST || '127.0.0.1';
const JUDGE_PORT = process.env.MEMORY_JUDGE_PORT || '18081';
const JUDGE_MODEL = process.env.MEMORY_JUDGE_MODEL || 'D:/deepseek/_incoming/MiniCPM5-2B-Q4_K_M.gguf';
const BASE_URL = `http://${JUDGE_HOST}:${JUDGE_PORT}/v1`;

async function judgeExtract(roleName, text, kind) {
  const t0 = Date.now();
  try {
    const body = {
      model: JUDGE_MODEL,
      messages: buildMessages(roleName, text, kind),
      temperature: 0,
      max_tokens: 48,
      stream: false,
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
      thinking: { type: 'disabled' }
    };
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return { extracted: null, ms: Date.now() - t0, error: `HTTP ${res.status}` };
    const data = await res.json();
    const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
    const ms = Date.now() - t0;
    if (!content || content === '无' || content === '无。') return { extracted: null, ms };
    const cleaned = content.replace(/^["''「」「」\s]+|["''「」「」\s]+$/g, '').trim();
    if (!cleaned || cleaned === '无' || cleaned.length < 4) return { extracted: null, ms };
    if (!cleaned.startsWith('她')) return { extracted: null, ms };
    return { extracted: cleaned, ms };
  } catch (error) {
    return { extracted: null, ms: Date.now() - t0, error: String(error?.message ?? error) };
  }
}

// ── 跳过规则 ─────────────────────────────────────────────────────
function shouldSkip(text) {
  const t = String(text || '');
  if (!t || t.length < 3) return true;
  if (/^\[(图片|表情包|拍一拍|语音)/.test(t)) return true;
  if (/^【工作台收工】/.test(t)) return true;
  if (/^（.*）/.test(t) && t.length < 40) return true;
  if (/^(你|快|别|继续|用力|轻点|慢点|停下)/.test(t) && t.length < 15) return true;
  return false;
}

// ── 主流程 ───────────────────────────────────────────────────────
async function processFile(filePath, roleName) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  const msgs = data.messages || [];
  const chatKey = data.chatKey || '';
  const kind = chatKey.startsWith('private:') ? '私聊' : '群聊';

  // 只取 bot 自己发的
  const selfMsgs = msgs.filter(m => m.self && !shouldSkip(String(m.text || '')));
  const limited = selfMsgs.slice(-opts.limit);  // 取最近的 limit 条

  const results = [];
  let extracted = 0;
  let skipped = 0;
  let errors = 0;

  for (let i = 0; i < limited.length; i++) {
    const m = limited[i];
    const text = String(m.text || '').slice(0, 200);
    process.stdout.write(`\r[${roleName}] ${path.basename(filePath)} ${i + 1}/${limited.length} ...`);
    const r = await judgeExtract(roleName, text, kind);
    if (r.extracted) {
      extracted++;
      results.push({
        ts: Number(m.ts) || 0,
        chatKey,
        role: roleName,
        text,
        attribute: r.extracted,
        ms: r.ms,
        source: 'backfill'
      });
    } else if (r.error) {
      errors++;
    } else {
      skipped++;
    }
  }
  process.stdout.write(` done\n`);
  return { results, extracted, skipped, errors, total: limited.length };
}

async function main() {
  console.log('=== MEMORY BACKFILL ===');
  console.log(`Judge: ${BASE_URL}`);
  console.log(`Data dirs: ${opts.dataDirs.join(', ')}`);
  console.log(`Role filter: ${opts.role || '(all)'}`);
  console.log(`Limit/file: ${opts.limit}, Dry: ${opts.dry}`);
  console.log('');

  // 先探活 judge
  try {
    const probe = await fetch(`${BASE_URL}/models`, { signal: AbortSignal.timeout(3000) });
    if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
    console.log('Judge online.\n');
  } catch (e) {
    console.error(`Judge unreachable at ${BASE_URL}: ${e.message}`);
    process.exit(1);
  }

  let totalExtracted = 0;
  let totalProcessed = 0;
  let totalErrors = 0;

  for (const dataDir of opts.dataDirs) {
    const roleName = roleForDataDir(dataDir);
    if (!roleName) { console.log(`Skipping ${dataDir}: unknown role`); continue; }
    if (opts.role && opts.role !== roleName) continue;

    const msgDir = path.join(dataDir, 'messages');
    if (!fs.existsSync(msgDir)) { console.log(`No messages dir in ${dataDir}`); continue; }

    const files = fs.readdirSync(msgDir).filter(f => f.endsWith('.json'));
    const memDir = path.join(dataDir, 'memory');
    if (!opts.dry) { try { fs.mkdirSync(memDir, { recursive: true }); } catch {} }
    const memFile = path.join(memDir, `memory-${roleName}.jsonl`);

    console.log(`\n--- ${roleName} (${dataDir}) ---`);
    console.log(`Files: ${files.join(', ')}`);

    // 如果 memory 文件已存在，不覆盖——追加
    const allResults = [];

    for (const file of files) {
      const filePath = path.join(msgDir, file);
      const stats = await processFile(filePath, roleName);
      totalExtracted += stats.extracted;
      totalProcessed += stats.total;
      totalErrors += stats.errors;
      allResults.push(...stats.results);
      console.log(`  ${file}: ${stats.extracted}/${stats.total} extracted, ${stats.skipped} skip, ${stats.errors} err`);
    }

    if (!opts.dry && allResults.length) {
      const lines = allResults.map(r => JSON.stringify(r)).join('\n') + '\n';
      fs.appendFileSync(memFile, lines, 'utf8');
      console.log(`Written ${allResults.length} memories to ${memFile}`);
    }
  }

  console.log(`\n=== DONE ===`);
  console.log(`Processed: ${totalProcessed}`);
  console.log(`Extracted: ${totalExtracted}`);
  console.log(`Errors: ${totalErrors}`);
  if (opts.dry) console.log('(dry run — nothing written)');
}

main().catch(e => { console.error(e); process.exit(1); });
