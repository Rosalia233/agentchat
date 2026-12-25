// 运行时单例：消息巩固游标 + 工具共用一份索引。
// 数据目录跟随 QQ_AGENT_DATA_DIR / config.DATA_DIR（多实例隔离）。
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { createConversationMemory } from './tools.js';

let inst = null;
let maintTimer = null;

export function getConversationMemory() {
  if (inst) return inst;
  const messagesDir = path.join(DATA_DIR, 'messages');
  const memoryRoot = path.join(DATA_DIR, 'memory-v2');
  inst = createConversationMemory({ messagesDir, memoryRoot });
  return inst;
}

export function stopConversationMemoryMaintenance() {
  if (maintTimer) {
    clearInterval(maintTimer);
    maintTimer = null;
  }
}

/** 启动后台巩固：立刻一次 + 每 intervalMs 增量。失败只打日志，绝不影响主流程。 */
export function startConversationMemoryMaintenance({ log = console.log, intervalMs = 10 * 60 * 1000 } = {}) {
  stopConversationMemoryMaintenance();
  const cm = getConversationMemory();
  const run = (why) => {
    try {
      const results = cm.consolidate({ force: false });
      const added = results.reduce((s, r) => s + (r.added || 0), 0);
      if (added > 0) log(`[memory-v2] 巩固(${why})：+${added} 条，索引 ${JSON.stringify(cm.consolidator.hippo.stats())}`);
    } catch (error) {
      log('[memory-v2] 巩固失败:', error?.message ?? error);
    }
  };
  run('boot');
  maintTimer = setInterval(() => run('tick'), Math.max(60_000, intervalMs));
  maintTimer.unref?.();
  return maintTimer;
}
