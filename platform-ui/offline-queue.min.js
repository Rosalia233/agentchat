// 离线消息自动暂存/补发已按用户要求禁用，仅保留兼容空实现并清理遗留 IndexedDB 队列。
const OfflineQueue = (() => {
  try {
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.deleteDatabase === 'function') {
      indexedDB.deleteDatabase('agent-chat-offline');
    }
  } catch { /* ignore */ }

  return {
    async enqueue() { return null; },
    async flush() { return { sent: 0, failed: 0, total: 0 }; },
    async all() { return []; },
    async count() { return 0; },
    async remove() {},
    async probe() { return true; },
    isConfirmedOffline() { return false; },
  };
})();

window.OfflineQueue = OfflineQueue;
