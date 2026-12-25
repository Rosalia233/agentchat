// conversation-memory 桥接层（本工程专用，07 包之外新增）
// ─────────────────────────────────────────────────────────────────────────────
// 干三件事：
//   ① 单例：整套记忆运行时只建一份（插件与模型工具共用同一份索引，避免两处同时写）
//   ② 结果结构适配：07 包的工具返回 OpenAI 数组形态 `{content:[{type:'text',...}]}`，
//      而本工程 tools.js 的约定是 `{content: string, isError?}` → 在这里归一，工具本体不动
//   ③ 后台巩固：启动一次 + 每 10 分钟增量（纯本地压缩，零 token）
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { createConversationMemory } from './index.js';

let inst = null;
let timer = null;

/** 单例运行时（路径跟随本工程 DATA_DIR）。 */
export function getConversationMemory() {
  if (inst) return inst;
  inst = createConversationMemory({
    messagesDir: path.join(DATA_DIR, 'messages'),
    memoryRoot: path.join(DATA_DIR, 'memory-v2')
  });
  return inst;
}

/** 立刻巩固一次，返回汇总。 */
export function consolidateNow({ force = false } = {}) {
  const cm = getConversationMemory();
  const results = cm.consolidate({ force });
  const added = results.reduce((s, r) => s + (r.added || 0), 0);
  return { added, results, stats: cm.consolidator.hippo.stats() };
}

/** 检索长期记忆。 */
export function searchMemory(query, opts = {}) {
  return getConversationMemory().search(query, opts);
}

export function memoryStatus() {
  const cm = getConversationMemory();
  return { ...cm.consolidator.stats(), sensory: cm.sensory?.stats?.() ?? null };
}

/** 启动后台巩固（幂等）。失败只打日志，绝不影响主流程。 */
export function startMemoryMaintenance({ log = console.log, intervalMs = 10 * 60 * 1000 } = {}) {
  stopMemoryMaintenance();
  const run = (why) => {
    try {
      const r = consolidateNow({ force: false });
      if (r.added > 0) log(`[memory-v2] 巩固(${why})：+${r.added} 条，索引 ${JSON.stringify(r.stats)}`);
    } catch (error) {
      log('[memory-v2] 巩固失败:', error?.message ?? error);
    }
  };
  run('boot');
  timer = setInterval(() => run('tick'), Math.max(60_000, intervalMs));
  timer.unref?.();
  return timer;
}

export function stopMemoryMaintenance() {
  if (timer) { clearInterval(timer); timer = null; }
}

/**
 * 给主工程 tools.js 用的工具定义（memory_search / memory_archive / memory_status）。
 * 结果结构已按本工程约定归一。
 */
export function getConversationMemoryTools() {
  const cm = getConversationMemory();
  return cm.buildToolDefs().map((def) => ({
    ...def,
    async execute(ctx, args) {
      let raw;
      try {
        raw = await def.execute(ctx, args ?? {});
      } catch (error) {
        return { content: `错误：${error?.message ?? error}`, isError: true };
      }
      const text = Array.isArray(raw?.content)
        ? raw.content.map((x) => x?.text ?? '').join('\n')
        : String(raw?.content ?? '');
      return raw?.isError ? { content: text, isError: true } : { content: text };
    }
  }));
}
