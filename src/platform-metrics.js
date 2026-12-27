// 平台运行指标。只为「让慢变成可测量」存在：
//   以前 Nono 说"回复慢"，我们只能靠感觉；这里给出 p50/p95/p99 与队列积压，
//   一眼能看出是模型慢、网络慢，还是消息根本没送到。
//
// 设计参考了星邮（cortico-world-starpost）的 RelayMetrics，但按我们的场景重写：
//   · 它挂在 SQLite 上统计 events 表；我们没有 events 表，队列由 platform-outbox 提供。
//   · 默认只允许本机读（127.0.0.1 / ::1），避免公网暴露运行数据。
import {volumeStats} from './platform-async-io.js';
import path from 'node:path';

const MAX_RECENT = 10000;

export class RelayMetrics {
  constructor() {
    this.startedAt = Date.now();
    this.requests = 0;
    this.statuses = {};
    this.actions = {};
    this.recent = [];
    this.mediaBytes = 0;
    this.acks = 0;
    // 「回复慢」到底慢在哪：从用户发出到 Bot 第一条回复的毫秒数。
    // 单独一个环，不算进请求耗时里 —— 里面包含模型思考，跟 HTTP 不是一回事。
    this.replies = [];
  }

  now() { return performance.now(); }

  /** 入站回执数。单独计数，不混进 HTTP 请求数里。 */
  recordAck() { this.acks += 1; }

  /** 记一条「用户发出 → Bot 开口」的延迟。 */
  recordReply(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return;
    this.replies.push({ at: Date.now(), ms: value });
    if (this.replies.length > MAX_RECENT) this.replies.splice(0, 1000);
  }

  record(action, status, started) {
    this.requests += 1;
    const key = String(status);
    this.statuses[key] = (this.statuses[key] || 0) + 1;
    const name = String(action || '').slice(0, 80);
    this.actions[name] = (this.actions[name] || 0) + 1;
    this.recent.push({ at: Date.now(), durationMs: performance.now() - started, status: Number(status) || 0 });
    // 环形裁剪：一次砍掉一千条，避免每条都 shift 造成的 O(n²)。
    if (this.recent.length > MAX_RECENT) this.recent.splice(0, 1000);
  }

  /** 磁盘占用百分比。取不到就返回 null，绝不因为指标把服务弄崩。 */
  static async diskUsedPercent(target) {
    const info = await volumeStats(target);
    if (!info) return null;
    const total = Number(info.blocks) * Number(info.bsize);
    const free = Number(info.bavail) * Number(info.bsize);
    return total > 0 ? { usedPercent: Math.round(100 * (1 - free / total)), freeBytes: free } : null;
  }

  snapshot(extra = {}) {
    if (!this.diskPending && (!this.diskAt || Date.now() - this.diskAt >= 30000)) {
      this.diskPending = RelayMetrics.diskUsedPercent(process.cwd()).then(disk => {
        this.lastDisk = disk;
        this.diskAt = Date.now();
      }).finally(() => { this.diskPending = null; });
    }
    const cutoff = Date.now() - 60000;
    const recent = this.recent.filter((item) => item.at >= cutoff);
    const latencies = recent.map((item) => item.durationMs).sort((a, b) => a - b);
    const percentile = (fraction) => (latencies.length
      ? Number(latencies[Math.min(latencies.length - 1, Math.floor((latencies.length - 1) * fraction))].toFixed(1))
      : null);
    const recentReplies = this.replies.filter((item) => item.at >= cutoff).map((item) => item.ms).sort((a, b) => a - b);
    const replyPercentile = (fraction) => (recentReplies.length
      ? Math.round(recentReplies[Math.min(recentReplies.length - 1, Math.floor((recentReplies.length - 1) * fraction))])
      : null);
    const disk = this.lastDisk;
    return {
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      requests: this.requests,
      requestsLastMinute: recent.length,
      errorsLastMinute: recent.filter((item) => item.status >= 500).length,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      statuses: { ...this.statuses },
      actions: { ...this.actions },
      mediaBytes: this.mediaBytes,
      acks: this.acks,
      repliesLastMinute: recentReplies.length,
      replyP50Ms: replyPercentile(0.5),
      replyP95Ms: replyPercentile(0.95),
      diskUsedPercent: disk ? disk.usedPercent : null,
      diskFreeBytes: disk ? disk.freeBytes : null,
      rssBytes: process.memoryUsage().rss,
      ...extra
    };
  }
}

/** 只允许本机访问。req.socket.remoteAddress 在 IPv4 映射下是 ::ffff:127.0.0.1。 */
export function isLoopback(remoteAddress) {
  const value = String(remoteAddress || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1'
    || /^::ffff:127\./.test(value) || /^127\./.test(value);
}

/** 把 /media/xxx 这类带随机名的路径折叠成 /media/:name，指标里才不会裂成几千个 key。 */
export function metricPath(url) {
  const clean = String(url || '').split('?')[0];
  if (clean.startsWith('/media/')) return '/media/:name';
  return clean;
}

export default RelayMetrics;
