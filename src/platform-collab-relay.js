/**
 * AgentChat 协作室轻量流式中继与机主桥接模块（platform-collab-relay.js）
 *
 * 设计红线：
 *   1. 云端/平台中继只保存极轻量的邀请、协作室索引、脱敏快照与离线待办队列，绝不落盘存储大体积产物；
 *   2. 大体积产物平时只留在机主电脑本地，副指挥点击下载时通过 5 分钟一次性令牌触发内存流式透传（限速 + 100MB 上限）；
 *   3. 2 分钟无心跳自动标记「执行机离线」，断线重连支持按 seq 增量补齐事件；
 *   4. 副指挥永远无法通过中继调用审批、记忆确认或房间配置修改接口。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  canCoCommanderReadWorkspace,
  canCoCommanderUploadToWorkspace,
  isSensitivePath,
  parseDailyRunLimit,
  redactSecrets,
  validateWorkspaceBrowseDir,
  validateWorkspaceUploadRelPath,
} from './platform-collab-security.js';
import { validateSharedRepoConfig } from './collab/shared-repo.js';
import { createGroupDiscussionHandlers, sanitizeDiscussionSession } from './collab/discussion-room.js';
import { sanitizeSharedFolder, sanitizeSharedFileName, readBoundedRawBody } from './platform-collab-groups.js';
import { normalizeLedgerVendor, sanitizeRelayUsageSummary, parseRangeDays, localDayKey, localDayLabel } from './platform-usage-ledger.js';
import { stripPrivateSessionFields } from './collab/member-sessions.js';
import { coalesceMessageDeltaEvent } from './collab/delta-coalesce.js';

const DEFAULT_MAX_ARTIFACT_BYTES = 100 * 1024 * 1024; // 100MB
const DEFAULT_MAX_WORKSPACE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20MB 副指挥上传工作区单文件上限
const DEFAULT_MAX_STORED_ARTIFACT_BYTES = 20 * 1024 * 1024; // 20MB 共享文件夹直接上传单文件上限
const DEFAULT_MAX_GROUP_STORED_BYTES = 100 * 1024 * 1024; // 100MB 每协作组共享文件夹总上限
const DEFAULT_RATE_BYTES_PER_SEC = 2 * 1024 * 1024; // 2MB/s
const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 分钟
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 120 * 1000; // 2 分钟
const MAX_RELAY_EVENT_BUFFER = 500;
const MAX_CMD_ATTACHMENTS = 6;
const MAX_CMD_ATTACHMENT_TOTAL_BYTES = 10 * 1024 * 1024; // 10MB 远程指令附件原始上限
const MAX_CMD_ATTACHMENT_BODY_BYTES = 16 * 1024 * 1024; // 16MB 远程指令 JSON 请求上限
const MAX_INLINE_FALLBACK_TEXT_BYTES = 64 * 1024; // 64KB 兼容未升级主机的文本文档内联上限
const CMD_ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天

const CMD_IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const CMD_TEXT_EXTS = new Set([
  'md', 'markdown', 'txt', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'py', 'css', 'html', 'htm', 'yml', 'yaml', 'toml', 'xml', 'csv', 'tsv',
  'sh', 'ps1', 'sql', 'log', 'ini', 'env', 'c', 'cpp', 'h', 'go', 'rs', 'java',
]);

function uid(prefix = 'r') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

const BURST_UNTHROTTLED_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
const ATTACHMENT_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_PREWARM_IMAGE_BYTES = 4 * 1024 * 1024;

function createRateLimitByteGuardTransform({ maxBytes, rateBytesPerSec }) {
  let totalBytes = 0;
  let windowBytes = 0;
  let windowStart = Date.now();
  const limitRate = Math.max(64 * 1024, Number(rateBytesPerSec) || DEFAULT_RATE_BYTES_PER_SEC);
  const hardMax = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_ARTIFACT_BYTES);

  return new Transform({
    transform(chunk, _encoding, callback) {
      totalBytes += chunk.length;
      if (totalBytes > hardMax) {
        callback(new Error(`产物大小超出中继上限（${Math.round(hardMax / 1024 / 1024)}MB）`));
        return;
      }
      if (totalBytes <= BURST_UNTHROTTLED_BYTES) {
        windowStart = Date.now();
        windowBytes = 0;
        callback(null, chunk);
        return;
      }
      windowBytes += chunk.length;
      const elapsed = Math.max(1, Date.now() - windowStart);
      const expectedMs = (windowBytes / limitRate) * 1000;
      if (expectedMs > elapsed + 8) {
        const delayMs = Math.min(250, Math.ceil(expectedMs - elapsed));
        setTimeout(() => {
          if (Date.now() - windowStart >= 1000) {
            windowStart = Date.now();
            windowBytes = 0;
          }
          callback(null, chunk);
        }, delayMs);
      } else {
        if (elapsed >= 1000) {
          windowStart = Date.now();
          windowBytes = 0;
        }
        callback(null, chunk);
      }
    },
  });
}

export function createCollabRelayServer({
  dataDir,
  accounts = null,
  sendUser = null,
  isUserOnline = null,
  json,
  body,
  heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
  rateBytesPerSec = DEFAULT_RATE_BYTES_PER_SEC,
  maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES,
  maxWorkspaceUploadBytes = DEFAULT_MAX_WORKSPACE_UPLOAD_BYTES,
  tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
  usageThrottleMs = 10 * 60 * 1000,
  saveDeferredMs = 60 * 1000,
} = {}) {
  const metaFile = path.join(dataDir, 'collab-relay-meta.json');
  const groupFilesRoot = path.join(dataDir, 'collab-group-files');
  const commandAttachmentsRoot = path.join(dataDir, 'collab-relay-attachments');
  let state = {
    invites: [],
    sharedRooms: {}, // roomId -> metadata & buffered events
    sharedGroups: {}, // groupId -> cross-machine collab group metadata
    commandAttachments: {}, // attId -> { id, roomId, name, mime, size, ext, isText, createdAt }
    hostUsageSummaries: {}, // hostUserId -> { summary, receivedAt }
  };

  const hostStreams = new Map(); // hostUserId -> Set<res>
  const hostCapabilities = new Map(); // hostUserId -> { attachments: boolean }
  const roomViewers = new Map(); // roomId -> Set<{ res, userId }>
  const downloadTokens = new Map(); // token -> tokenRecord
  const pendingTransfers = new Map(); // transferId -> { ... }
  const pendingWorkspaceUploads = new Map(); // uploadId -> { ... }
  const pendingRpcs = new Map(); // rpcId -> { resolve, reject, timer, hostUserId }
  // 易失内存 LRU 缓存与并发合并表：绝不落盘，严格限制单条 8MB / 总量 64MB / 15 分钟 TTL
  const attachmentMemCache = new Map(); // `${roomId}:${attId}` -> { buf, mime, name, cachedAt }
  let attachmentMemCacheBytes = 0;
  const inflightAttachmentTransfers = new Map(); // `${roomId}:${attId}` -> pending transfer

  function getCachedAttachment(roomId, attId) {
    const key = `${roomId}:${attId}`;
    const entry = attachmentMemCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > ATTACHMENT_CACHE_TTL_MS) {
      attachmentMemCache.delete(key);
      attachmentMemCacheBytes = Math.max(0, attachmentMemCacheBytes - entry.buf.length);
      return null;
    }
    attachmentMemCache.delete(key);
    attachmentMemCache.set(key, entry);
    return entry;
  }

  function putCachedAttachment(roomId, attId, { buf, mime, name }) {
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_ATTACHMENT_CACHE_ENTRY_BYTES) return false;
    const key = `${roomId}:${attId}`;
    const prev = attachmentMemCache.get(key);
    if (prev) {
      attachmentMemCache.delete(key);
      attachmentMemCacheBytes = Math.max(0, attachmentMemCacheBytes - prev.buf.length);
    }
    while (attachmentMemCacheBytes + buf.length > MAX_ATTACHMENT_CACHE_TOTAL_BYTES && attachmentMemCache.size > 0) {
      const [oldestKey, oldest] = attachmentMemCache.entries().next().value;
      attachmentMemCache.delete(oldestKey);
      attachmentMemCacheBytes = Math.max(0, attachmentMemCacheBytes - (oldest?.buf?.length || 0));
    }
    if (attachmentMemCacheBytes + buf.length > MAX_ATTACHMENT_CACHE_TOTAL_BYTES) return false;
    attachmentMemCache.set(key, {
      buf,
      mime: String(mime || 'application/octet-stream'),
      name: String(name || 'attachment'),
      cachedAt: Date.now(),
    });
    attachmentMemCacheBytes += buf.length;
    return true;
  }

  function evictRoomAttachmentCache(roomId) {
    const prefix = `${roomId}:`;
    for (const [key, entry] of attachmentMemCache.entries()) {
      if (key.startsWith(prefix)) {
        attachmentMemCache.delete(key);
        attachmentMemCacheBytes = Math.max(0, attachmentMemCacheBytes - (entry?.buf?.length || 0));
      }
    }
  }

  function writeAttachmentHeaders(dRes, { name, mime, isImg, attId, contentLength, cacheStatus }) {
    const safeName = encodeURIComponent(name || 'attachment').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    const disp = isImg ? 'inline' : 'attachment';
    const headers = {
      'content-type': mime || 'application/octet-stream',
      'content-disposition': `${disp}; filename*=UTF-8''${safeName}`,
      'x-content-type-options': 'nosniff',
      'etag': `"${attId}"`,
      'cache-control': 'private, max-age=86400, immutable',
    };
    if (cacheStatus) headers['x-relay-cache'] = cacheStatus;
    if (Number.isInteger(contentLength) && contentLength >= 0) {
      headers['content-length'] = contentLength;
    }
    dRes.writeHead(200, headers);
  }

  function startCoalescedAttachmentPull({ sr, roomId, attId, attMeta, initialWaiter = null }) {
    const cacheKey = `${roomId}:${attId}`;
    const existing = inflightAttachmentTransfers.get(cacheKey);
    if (existing && !existing.resolved) {
      if (initialWaiter?.res) {
        const list = existing.uploadStarted ? existing.lateWaiters : existing.waiters;
        list.push(initialWaiter);
        initialWaiter.res.on('close', () => {
          const wIdx = existing.waiters.indexOf(initialWaiter);
          if (wIdx >= 0) existing.waiters.splice(wIdx, 1);
          const lIdx = existing.lateWaiters.indexOf(initialWaiter);
          if (lIdx >= 0) existing.lateWaiters.splice(lIdx, 1);
        });
      }
      return { ok: true, joined: true, transferId: existing.transferId };
    }

    const transferId = uid('xfer');
    const isImg = String(attMeta?.mime || '').startsWith('image/');
    const waiters = initialWaiter ? [initialWaiter] : [];
    const lateWaiters = [];
    const pt = {
      transferId,
      coalescedKey: cacheKey,
      artifactId: attId,
      attachmentId: attId,
      roomId,
      hostUserId: sr.hostUserId,
      name: attMeta?.name || 'attachment',
      mime: attMeta?.mime || 'application/octet-stream',
      isImg,
      disposition: isImg ? 'inline' : 'attachment',
      expectedSize: Number(attMeta?.size) || 0,
      waiters,
      lateWaiters,
      uploadStarted: false,
      chunks: [],
      bufferedBytes: 0,
      tooLargeForCache: false,
      resolved: false,
      timer: null,
    };
    pt.timer = setTimeout(() => {
      const cur = pendingTransfers.get(transferId);
      if (!cur || cur.resolved) return;
      cur.resolved = true;
      pendingTransfers.delete(transferId);
      if (inflightAttachmentTransfers.get(cacheKey) === cur) {
        inflightAttachmentTransfers.delete(cacheKey);
      }
      for (const w of [...cur.waiters, ...cur.lateWaiters]) {
        if (!w?.res) continue;
        if (!w.res.headersSent) json(w.res, 504, { ok: false, error: '等待机主推送附件超时' });
        else try { w.res.destroy(); } catch {}
      }
    }, 25000);
    pt.timer.unref?.();

    pendingTransfers.set(transferId, pt);
    inflightAttachmentTransfers.set(cacheKey, pt);

    if (initialWaiter?.res) {
      initialWaiter.res.on('close', () => {
        const wIdx = pt.waiters.indexOf(initialWaiter);
        if (wIdx >= 0) pt.waiters.splice(wIdx, 1);
        const lIdx = pt.lateWaiters.indexOf(initialWaiter);
        if (lIdx >= 0) pt.lateWaiters.splice(lIdx, 1);
      });
    }

    const pushed = pushToHost(sr.hostUserId, 'pull-attachment', {
      transferId,
      roomId,
      attachmentId: attId,
      name: attMeta?.name || '',
      maxBytes: maxArtifactBytes,
    });
    if (!pushed) {
      clearTimeout(pt.timer);
      pt.resolved = true;
      pendingTransfers.delete(transferId);
      if (inflightAttachmentTransfers.get(cacheKey) === pt) {
        inflightAttachmentTransfers.delete(cacheKey);
      }
      if (initialWaiter?.res && !initialWaiter.res.headersSent) {
        json(initialWaiter.res, 503, { ok: false, code: 'HOST_OFFLINE', error: '无法触达机主执行机，请确认机主客户端在线' });
      }
      return { ok: false };
    }
    return { ok: true, joined: false, transferId };
  }

  function load() {
    try {
      if (fs.existsSync(metaFile)) {
        const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state.invites = Array.isArray(parsed.invites) ? parsed.invites : [];
          state.sharedRooms = parsed.sharedRooms && typeof parsed.sharedRooms === 'object' ? parsed.sharedRooms : {};
          for (const sr of Object.values(state.sharedRooms)) {
            if (sr && typeof sr === 'object' && !Array.isArray(sr.events)) sr.events = [];
          }
          state.sharedGroups = parsed.sharedGroups && typeof parsed.sharedGroups === 'object' ? parsed.sharedGroups : {};
          state.commandAttachments = parsed.commandAttachments && typeof parsed.commandAttachments === 'object' ? parsed.commandAttachments : {};
          state.hostUsageSummaries = parsed.hostUsageSummaries && typeof parsed.hostUsageSummaries === 'object' ? parsed.hostUsageSummaries : {};
        }
      }
    } catch (err) {
      console.error('[collab-relay] 读取元数据失败:', err.message);
    }
  }

  function trimPersistedStr(val, maxLen) {
    if (typeof val !== 'string' || val.length <= maxLen) return val;
    return `${val.slice(0, maxLen)}…`;
  }

  function compactSnapshotForPersistence(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    const out = stripPrivateSessionFields(snap);
    if (Array.isArray(out.messages)) {
      const tailStart = Math.max(0, out.messages.length - 20);
      const usageIndices = [];
      for (let i = 0; i < tailStart; i += 1) {
        const m = out.messages[i];
        if (m && m.type === 'usage-summary' && Array.isArray(m.usageSummary?.byMember)) usageIndices.push(i);
      }
      const keepUsageSet = new Set(usageIndices.slice(-10));
      const kept = [];
      for (let i = 0; i < out.messages.length; i += 1) {
        const m = out.messages[i];
        if (!m || typeof m !== 'object') continue;
        if (i >= tailStart || keepUsageSet.has(i)) {
          kept.push(
            typeof m.text === 'string' && m.text.length > 2000
              ? { ...m, text: trimPersistedStr(m.text, 2000) }
              : m,
          );
        }
      }
      out.messages = kept;
    }
    if (Array.isArray(out.checkpoints)) {
      out.checkpoints = out.checkpoints.slice(-10).map((cp) => {
        if (!cp || typeof cp !== 'object') return cp;
        const { files, diff, patch, ...rest } = cp;
        return {
          ...rest,
          fileCount: Array.isArray(files) ? files.length : (Number(cp.fileCount) || 0),
        };
      });
    }
    if (Array.isArray(out.sandboxEvents)) {
      out.sandboxEvents = out.sandboxEvents.slice(-5).map((ev) => {
        if (!ev || typeof ev !== 'object') return ev;
        const next = { ...ev };
        if (typeof next.output === 'string' && next.output.length > 500) next.output = trimPersistedStr(next.output, 500);
        if (typeof next.text === 'string' && next.text.length > 500) next.text = trimPersistedStr(next.text, 500);
        if (typeof next.message === 'string' && next.message.length > 500) next.message = trimPersistedStr(next.message, 500);
        return next;
      });
    }
    if (Array.isArray(out.tasks)) {
      out.tasks = out.tasks.slice(-20).map((t) => {
        if (!t || typeof t !== 'object') return t;
        const next = { ...t };
        for (const fk of ['output', 'result', 'prompt', 'instruction', 'summary', 'description']) {
          if (typeof next[fk] === 'string' && next[fk].length > 1000) next[fk] = trimPersistedStr(next[fk], 1000);
        }
        return next;
      });
    }
    if (out.deliverable && typeof out.deliverable === 'object') {
      const d = { ...out.deliverable };
      if (Array.isArray(d.versions) && d.versions.length > 2) d.versions = d.versions.slice(-2);
      if (Array.isArray(d.history)) {
        d.history = d.history.slice(-2).map((h) => {
          if (!h || typeof h !== 'object') return h;
          const nh = { ...h };
          for (const fk of ['content', 'markdown', 'body', 'summary']) {
            if (typeof nh[fk] === 'string' && nh[fk].length > 2000) nh[fk] = trimPersistedStr(nh[fk], 2000);
          }
          return nh;
        });
      }
      for (const fk of ['content', 'markdown', 'body', 'summary']) {
        if (typeof d[fk] === 'string' && d[fk].length > 8000) d[fk] = trimPersistedStr(d[fk], 8000);
      }
      out.deliverable = d;
    }
    return out;
  }

  function buildPersistedState() {
    const now = Date.now();
    const STALE_SNAPSHOT_MS = 7 * 24 * 3600 * 1000;
    const compactRooms = {};
    for (const [rid, sr] of Object.entries(state.sharedRooms || {})) {
      if (!sr || typeof sr !== 'object') continue;
      const { events, snapshot, ...rest } = sr;
      const lastActive = Math.max(Number(sr.lastHeartbeatAt) || 0, Number(sr.updatedAt) || 0, Number(sr.createdAt) || 0);
      if (snapshot && typeof snapshot === 'object') {
        if (!sr.hostOnline && lastActive > 0 && (now - lastActive) > STALE_SNAPSHOT_MS) {
          // 离线超过 7 天的陈旧房间仅保留轻量摘要字段，释放大体积历史快照防止 collab-relay-meta.json 膨胀
          const { messages, deliverable, tasks, checkpoints, sandboxEvents, ...lightSnap } = snapshot;
          compactRooms[rid] = { ...rest, snapshot: compactSnapshotForPersistence(lightSnap) };
        } else {
          compactRooms[rid] = { ...rest, snapshot: compactSnapshotForPersistence(snapshot) };
        }
      } else {
        compactRooms[rid] = rest;
      }
    }
    const compactGroups = {};
    for (const [gid, g] of Object.entries(state.sharedGroups || {})) {
      if (!g || typeof g !== 'object') continue;
      compactGroups[gid] = {
        ...g,
        ...(Array.isArray(g.discussionSessions) && g.discussionSessions.length > 12 ? { discussionSessions: g.discussionSessions.slice(-12) } : {}),
        ...(Array.isArray(g.leadSyncSessions) && g.leadSyncSessions.length > 12 ? { leadSyncSessions: g.leadSyncSessions.slice(-12) } : {}),
        ...(Array.isArray(g.contracts) && g.contracts.length > 12 ? { contracts: g.contracts.slice(-12) } : {}),
      };
    }
    return {
      invites: state.invites,
      sharedRooms: compactRooms,
      sharedGroups: compactGroups,
      commandAttachments: state.commandAttachments,
      hostUsageSummaries: state.hostUsageSummaries,
    };
  }

  let saveTimer = null;
  let saveTmpSeq = 0;
  let persistEpoch = 0;
  let asyncSaving = false;
  let asyncSaveQueued = false;
  const deferredDelayMs = Math.max(200, Number(saveDeferredMs) || 30000);

  function save() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    asyncSaveQueued = false;
    persistEpoch += 1;
    const tmp = `${metaFile}.${process.pid}.${++saveTmpSeq}.tmp`;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(buildPersistedState()), 'utf8');
      fs.renameSync(tmp, metaFile);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      console.error('[collab-relay] 保存元数据失败:', err.message);
    }
  }

  async function saveAsync() {
    if (asyncSaving) {
      asyncSaveQueued = true;
      return;
    }
    asyncSaving = true;
    try {
      do {
        asyncSaveQueued = false;
        const myEpoch = ++persistEpoch;
        const tmp = `${metaFile}.${process.pid}.${++saveTmpSeq}.tmp`;
        try {
          const payload = JSON.stringify(buildPersistedState());
          await fs.promises.mkdir(dataDir, { recursive: true });
          await fs.promises.writeFile(tmp, payload, 'utf8');
          if (myEpoch !== persistEpoch) {
            try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
          } else {
            await fs.promises.rename(tmp, metaFile);
          }
        } catch (err) {
          try { await fs.promises.unlink(tmp); } catch { /* ignore */ }
          console.error('[collab-relay] 异步保存元数据失败:', err.message);
        }
      } while (asyncSaveQueued);
    } finally {
      asyncSaving = false;
    }
  }

  function saveDeferred() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveAsync();
    }, deferredDelayMs);
    saveTimer.unref?.();
  }

  load();

  function getUserDisplayName(userId, fallback = '') {
    if (accounts && Array.isArray(accounts.accounts)) {
      const acc = accounts.accounts.find((a) => String(a.id) === String(userId));
      if (acc?.displayName) return acc.displayName;
    }
    return fallback || String(userId || '');
  }

  function canInviteFriend(hostId, friendId) {
    if (!accounts || typeof accounts.canPrivate !== 'function') return true;
    return accounts.canPrivate(String(hostId), String(friendId));
  }

  function hasHostStream(hostUserId) {
    const set = hostStreams.get(String(hostUserId || ''));
    return Boolean(set && set.size > 0);
  }

  function pushToHost(hostUserId, event, payload) {
    const set = hostStreams.get(String(hostUserId || ''));
    if (!set || !set.size) return false;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of [...set].reverse()) {
      try {
        if (res.writableEnded || res.destroyed) {
          set.delete(res);
          continue;
        }
        res.write(frame);
        return true;
      } catch {
        set.delete(res);
      }
    }
    return false;
  }

  function callHostRpc(hostUserId, eventName, payload, timeoutMs = 60000) {
    const targetHost = String(hostUserId || '').trim();
    if (!targetHost || !hasHostStream(targetHost)) {
      return Promise.reject(new Error(`工作流所属机主（${getUserDisplayName(targetHost)}）当前不在线，无法远程调用`));
    }
    const rpcId = uid('rpc');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(rpcId);
        reject(new Error(`等待机主（${getUserDisplayName(targetHost)}）响应 ${eventName} 超时`));
      }, timeoutMs);
      pendingRpcs.set(rpcId, { resolve, reject, timer, hostUserId: targetHost });
      const ok = pushToHost(targetHost, eventName, { rpcId, ...(payload || {}) });
      if (!ok) {
        clearTimeout(timer);
        pendingRpcs.delete(rpcId);
        reject(new Error(`推送请求给机主（${getUserDisplayName(targetHost)}）失败`));
      }
    });
  }

  function isGroupMember(g, uidStr) {
    if (!g || !uidStr) return false;
    if (String(g.ownerId) === uidStr) return true;
    return (g.members || []).some((m) => m && String(m.userId) === uidStr && m.status !== 'removed');
  }

  function isWorkflowBlockedInGroup(groupId, roomId) {
    const g = state.sharedGroups?.[String(groupId || '')];
    if (!g || !roomId) return false;
    return (g.workflows || []).some((w) => w && w.roomId === roomId && Boolean(w.blocked));
  }

  function sanitizeWorkflowMeta(wf, now = Date.now()) {
    const sr = state.sharedRooms[wf.roomId];
    const srOnline = sr ? refreshHostOnlineState(sr, now) : hasHostStream(wf.hostUserId);
    const wsDir = String(sr?.snapshot?.workspaceDir || '').trim();
    return {
      ...wf,
      hostOnline: Boolean(srOnline),
      lastHeartbeatAt: sr?.lastHeartbeatAt || wf.lastHeartbeatAt || 0,
      running: Boolean(sr?.snapshot?.running),
      hasActiveContract: Boolean(sr?.snapshot?.activeContract),
      workspaceDirName: wsDir ? path.basename(wsDir) : (wf.workspaceDirName || ''),
      blocked: Boolean(wf.blocked),
      blockedAt: Number(wf.blockedAt) || 0,
      blockedBy: String(wf.blockedBy || ''),
    };
  }

  function sanitizeRelayGroup(g, now = Date.now(), viewerUid = '', { summaryOnly = false } = {}) {
    const allWfs = (g.workflows || []).map((wf) => sanitizeWorkflowMeta(wf, now));
    const isOwner = Boolean(viewerUid && String(g.ownerId) === String(viewerUid));
    const rawDiscussions = (Array.isArray(g.discussionSessions) ? g.discussionSessions : []).slice(-12);
    const discussionSessions = summaryOnly
      ? rawDiscussions.map((s) => {
          const san = sanitizeDiscussionSession(s);
          const msgs = Array.isArray(san?.messages) ? san.messages : [];
          return {
            ...san,
            messageCount: msgs.length,
            messages: [],
          };
        })
      : rawDiscussions.map((s) => sanitizeDiscussionSession(s));
    const leadSyncSessions = summaryOnly
      ? (Array.isArray(g.leadSyncSessions) ? g.leadSyncSessions : []).slice(-12).map((s) => ({
          ...s,
          messageCount: Array.isArray(s?.messages) ? s.messages.length : (Number(s?.messageCount) || 0),
          messages: [],
        }))
      : g.leadSyncSessions;
    const contracts = summaryOnly
      ? (Array.isArray(g.contracts) ? g.contracts : []).slice(-12).map(({ fullText, body, content, ...rest }) => ({
          ...rest,
          goal: String(rest.goal || '').slice(0, 240),
        }))
      : g.contracts;
    return {
      ...g,
      workflows: allWfs.filter((wf) => !wf.blocked),
      blockedWorkflows: isOwner ? allWfs.filter((wf) => wf.blocked) : [],
      sharedRepo: g.sharedRepo || null,
      sharedArtifacts: (g.sharedArtifacts || []).map(({ localPath, storedRelPath, ...pub }) => ({
        ...pub,
        storageMode: pub.storageMode || 'host-stream',
        folder: pub.folder || '',
        mime: pub.mime || 'application/octet-stream',
      })),
      postWorkMerge: g.postWorkMerge ? stripPostWorkMergeBinary(g.postWorkMerge) : null,
      discussionSessions,
      leadSyncSessions,
      contracts,
      ...(viewerUid ? {
        viewerUserId: String(viewerUid),
        isOwner,
      } : {}),
    };
  }

  function resolveRelayGroupWorkflowMeta(group, wfOrPart) {
    const wfId = String(wfOrPart?.workflowId || wfOrPart?.id || '').trim();
    const roomId = String(wfOrPart?.roomId || '').trim();
    return (group?.workflows || []).find((w) => (wfId && w.id === wfId) || (roomId && w.roomId === roomId)) || wfOrPart;
  }

  function assertRelayWorkspaceRpcReady(group, fullWf, userId, actionLabel = '访问该工作区') {
    const sr = state.sharedRooms[fullWf.roomId];
    const hostUid = String(fullWf.hostUserId || sr?.hostUserId || '');
    const isHost = Boolean(hostUid && hostUid === String(userId || ''));
    if (sr) {
      const authCheck = canCoCommanderReadWorkspace(buildRelayRoomView(sr), String(userId || ''), {
        isHost,
        viaGroupAuthorized: true,
      });
      if (!authCheck.allowed) {
        throw Object.assign(new Error(authCheck.error || `无权${actionLabel}`), { status: authCheck.status || 403, code: authCheck.code || '' });
      }
      refreshHostOnlineState(sr);
    }
    if (!hasHostStream(hostUid)) {
      throw Object.assign(new Error(`机主当前离线，无法${actionLabel}`), { status: 503, code: 'HOST_OFFLINE' });
    }
    if (!hostCapabilities.get(hostUid)?.workspaceFiles) {
      throw Object.assign(new Error('机主客户端暂未升级支持工作区文件浏览与读取，请提醒机主更新客户端'), { status: 501, code: 'HOST_NEEDS_UPDATE' });
    }
    return { hostUid, isHost };
  }

  const relayDiscussionHandlers = createGroupDiscussionHandlers({
    save: () => save(),
    emit: () => {},
    askLead: async (group, participant, { systemPrompt, userPrompt, roleLabel, streamingHint }) => {
      const fullWf = resolveRelayGroupWorkflowMeta(group, participant);
      if (!hasHostStream(fullWf.hostUserId)) {
        throw Object.assign(new Error(`工作流「${fullWf.label || fullWf.roomId}」主机当前不在线`), { status: 503, code: 'HOST_OFFLINE' });
      }
      return await callHostRpc(fullWf.hostUserId, 'lead-sync-ask', {
        roomId: fullWf.roomId,
        systemPrompt,
        userPrompt,
        includeRoomContext: true,
        roleLabel: roleLabel || '议事讨论室',
        streamingHint: streamingHint || '',
      }, 180000);
    },
    pullSummary: async (group, wf) => {
      const fullWf = resolveRelayGroupWorkflowMeta(group, wf);
      if (!hasHostStream(fullWf.hostUserId)) {
        throw Object.assign(new Error(`工作流「${fullWf.label || fullWf.roomId}」主机当前不在线`), { status: 503, code: 'HOST_OFFLINE' });
      }
      return await callHostRpc(fullWf.hostUserId, 'pull-summary', { roomId: fullWf.roomId }, 20000);
    },
    browseWorkspace: async (group, wf, { dir = '', userId = '', displayName = '' } = {}) => {
      const fullWf = resolveRelayGroupWorkflowMeta(group, wf);
      const dirCheck = validateWorkspaceBrowseDir(String(dir || ''));
      if (!dirCheck.ok) {
        throw Object.assign(new Error(dirCheck.error || '工作区目录参数无效'), { status: dirCheck.status || 400, code: dirCheck.code || '' });
      }
      const { hostUid, isHost } = assertRelayWorkspaceRpcReady(group, fullWf, userId, '浏览工作区目录');
      return await callHostRpc(hostUid, 'workspace-list', {
        roomId: fullWf.roomId,
        dir: dirCheck.relDir,
        userId: String(userId || ''),
        displayName: getUserDisplayName(String(userId || ''), displayName || String(userId || '')),
        role: isHost ? 'owner' : 'co-commander',
        viaGroupId: group.id,
      }, 15000);
    },
    readWorkspacePreview: async (group, wf, { relPath = '', userId = '', displayName = '' } = {}) => {
      const fullWf = resolveRelayGroupWorkflowMeta(group, wf);
      const pathCheck = validateWorkspaceUploadRelPath({ relPath: String(relPath || '') });
      if (!pathCheck.ok) {
        throw Object.assign(new Error(pathCheck.error || '文件路径无效'), { status: pathCheck.status || 400, code: pathCheck.code || '' });
      }
      const { hostUid, isHost } = assertRelayWorkspaceRpcReady(group, fullWf, userId, '读取工作区文件');
      return await callHostRpc(hostUid, 'workspace-read-preview', {
        roomId: fullWf.roomId,
        relPath: pathCheck.relPath,
        userId: String(userId || ''),
        displayName: getUserDisplayName(String(userId || ''), displayName || String(userId || '')),
        role: isHost ? 'owner' : 'co-commander',
        viaGroupId: group.id,
      }, 20000);
    },
    dispatchWorkflow: async (group, wf, { userId, displayName, prompt, discussionBrief }) => {
      const fullWf = resolveRelayGroupWorkflowMeta(group, wf);
      const hostUid = String(fullWf.hostUserId || '');
      const sr = state.sharedRooms[fullWf.roomId] || null;
      if (sr) refreshHostOnlineState(sr);
      const cmd = {
        id: uid('cmd'),
        roomId: fullWf.roomId,
        userId: String(userId || ''),
        displayName: getUserDisplayName(String(userId || ''), displayName || String(userId || '')),
        role: hostUid === String(userId || '') ? 'owner' : 'co-commander',
        viaGroupId: group.id,
        prompt,
        discussionBrief: discussionBrief || null,
        createdAt: Date.now(),
      };
      const hostOnline = sr ? (sr.hostOnline && hasHostStream(hostUid)) : hasHostStream(hostUid);
      const delivered = hostOnline && pushToHost(hostUid, 'co-command', cmd);
      if (!delivered && sr) {
        sr.queuedCommands ||= [];
        sr.queuedCommands.push(cmd);
        if (sr.queuedCommands.length > 50) sr.queuedCommands.shift();
        sr.stateRev = (Number(sr.stateRev) || 0) + 1;
        sr.controlRev = (Number(sr.controlRev) || 0) + 1;
        save();
      } else if (!delivered && !sr) {
        throw Object.assign(new Error(`工作流「${fullWf.label || fullWf.roomId}」主机当前不在线且尚无房间会话`), { status: 503, code: 'HOST_OFFLINE' });
      }
      return { ok: true, queuedOffline: !delivered, command: cmd };
    },
  });

  function stripPostWorkMergeBinary(pm) {
    if (!pm || typeof pm !== 'object') return null;
    const { diff, patch, patchBytes, content, ...safe } = pm;
    return safe;
  }

  function pushToRoomViewers(roomId, event, payload) {
    const set = roomViewers.get(String(roomId || ''));
    if (!set || !set.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const entry of [...set]) {
      try {
        entry.res.write(frame);
      } catch {
        set.delete(entry);
      }
    }
  }

  function refreshHostOnlineState(sr, now = Date.now()) {
    if (!sr) return false;
    const lastBeat = Number(sr.lastHeartbeatAt) || 0;
    const streamAlive = hasHostStream(sr.hostUserId);
    const alive = (lastBeat > 0 && now - lastBeat <= heartbeatTimeoutMs) || (streamAlive && lastBeat === 0);
    const expired = lastBeat > 0 && now - lastBeat > heartbeatTimeoutMs;
    const nextOnline = expired ? false : alive;
    if (sr.hostOnline !== nextOnline) {
      sr.hostOnline = nextOnline;
      pushToRoomViewers(sr.roomId, 'host-status', {
        roomId: sr.roomId,
        hostOnline: nextOnline,
        lastHeartbeatAt: lastBeat,
      });
    }
    return nextOnline;
  }

  const heartbeatCheckTimer = setInterval(() => {
    const now = Date.now();
    let changed = false;
    for (const sr of Object.values(state.sharedRooms)) {
      if (!sr) continue;
      const prev = sr.hostOnline;
      const next = refreshHostOnlineState(sr, now);
      if (prev !== next) changed = true;
    }
    if (changed) saveDeferred();
  }, Math.max(5000, Math.min(30000, Math.floor(heartbeatTimeoutMs / 3))));
  heartbeatCheckTimer.unref?.();

  function canAccessSharedRoom(sr, userId) {
    if (!sr || !userId) return { allowed: false, role: '' };
    const uidStr = String(userId).trim();
    if (String(sr.hostUserId) === uidStr) return { allowed: true, role: 'owner' };
    const col = (sr.collaborators || []).find((c) => c && String(c.userId) === uidStr && c.status !== 'removed');
    if (col) return { allowed: true, role: 'co-commander', collaborator: col };
    if (sr.groupId && state.sharedGroups[sr.groupId] && !isWorkflowBlockedInGroup(sr.groupId, sr.roomId) && isGroupMember(state.sharedGroups[sr.groupId], uidStr)) {
      return { allowed: true, role: 'co-commander', viaGroupId: sr.groupId };
    }
    return { allowed: false, role: '' };
  }

  function saveHostUsageSummary(hostUid, rawSummary, nowMs = Date.now()) {
    if (!hostUid || !rawSummary || typeof rawSummary !== 'object') return false;
    state.hostUsageSummaries ||= {};
    const prev = state.hostUsageSummaries[hostUid];
    if (prev && prev.receivedAt && nowMs - prev.receivedAt < usageThrottleMs) {
      return false;
    }
    const clean = sanitizeRelayUsageSummary({ ...rawSummary, asOf: Number(rawSummary.asOf) || nowMs }, { nowMs });
    state.hostUsageSummaries[hostUid] = { summary: clean, receivedAt: nowMs };
    return true;
  }

  function listAccessibleHostIds(uidStr) {
    const hosts = new Set();
    for (const sr of Object.values(state.sharedRooms || {})) {
      if (!sr || !sr.hostUserId) continue;
      if (canAccessSharedRoom(sr, uidStr).allowed) hosts.add(String(sr.hostUserId));
    }
    for (const g of Object.values(state.sharedGroups || {})) {
      if (!g || !isGroupMember(g, uidStr)) continue;
      if (g.ownerId) hosts.add(String(g.ownerId));
      for (const wf of (g.workflows || [])) {
        if (wf && wf.hostUserId && !wf.blocked) hosts.add(String(wf.hostUserId));
      }
    }
    if (state.hostUsageSummaries?.[uidStr]) hosts.add(uidStr);
    return [...hosts];
  }

  function canReadHostUsageSummary(hostId, uidStr) {
    const target = String(hostId || '').trim();
    const viewer = String(uidStr || '').trim();
    if (!target || !viewer) return false;
    if (target === viewer) return true;
    for (const sr of Object.values(state.sharedRooms || {})) {
      if (!sr || String(sr.hostUserId) !== target) continue;
      if (canAccessSharedRoom(sr, viewer).allowed) return true;
    }
    for (const g of Object.values(state.sharedGroups || {})) {
      if (!g || !isGroupMember(g, viewer)) continue;
      if (String(g.ownerId || '') === target) return true;
      if ((g.workflows || []).some((wf) => wf && String(wf.hostUserId || '') === target && !wf.blocked)) {
        return true;
      }
    }
    return false;
  }

  function buildRelayRoomView(sr) {
    if (!sr) return null;
    return {
      ...(sr.snapshot && typeof sr.snapshot === 'object' ? sr.snapshot : {}),
      hostUserId: sr.hostUserId,
      ownerId: sr.hostUserId,
      pauseCoCommanders: Boolean(sr.pauseCoCommanders),
      allowCoWorkspaceUpload: sr.allowCoWorkspaceUpload === true || sr.snapshot?.allowCoWorkspaceUpload === true,
      allowCoWorkspaceRead: sr.allowCoWorkspaceRead === true || sr.snapshot?.allowCoWorkspaceRead === true,
      collaborators: Array.isArray(sr.collaborators) ? sr.collaborators : (sr.snapshot?.collaborators || []),
    };
  }

  function sanitizeSharedRoomSummary(sr) {
    refreshHostOnlineState(sr);
    return {
      roomId: sr.roomId,
      name: sr.name || '共享协作室',
      groupId: sr.groupId || '',
      hostUserId: sr.hostUserId,
      hostName: sr.hostName || getUserDisplayName(sr.hostUserId),
      hostOnline: Boolean(sr.hostOnline),
      lastHeartbeatAt: sr.lastHeartbeatAt || 0,
      pauseCoCommanders: Boolean(sr.pauseCoCommanders),
      allowCoWorkspaceUpload: sr.allowCoWorkspaceUpload === true || sr.snapshot?.allowCoWorkspaceUpload === true,
      allowCoWorkspaceRead: sr.allowCoWorkspaceRead === true || sr.snapshot?.allowCoWorkspaceRead === true,
      coDefaultPermissionMode: sr.snapshot?.coDefaultPermissionMode || 'workspace',
      collaborators: sr.collaborators || [],
      queuedCommands: sr.queuedCommands || [],
      artifacts: sr.artifacts || [],
      latestSeq: sr.latestSeq || 0,
      snapshotVersion: Number(sr.snapshotVersion) || 0,
      stateRev: Number(sr.stateRev) || 0,
    };
  }

  const handleCollabRelayRoute = async function handleCollabRelayRoute(req, res, url, me) {
    const route = url.pathname;
    if (!route.startsWith('/api/collab-relay/')) return false;

    // 一次性流式下载令牌接口允许凭借高熵 token 直接拉取（若已登录则额外校验身份一致）
    const downloadMatch = route.match(/^\/api\/collab-relay\/artifacts\/([^/]+)\/download$/);
    if (downloadMatch && req.method === 'GET') {
      const artifactId = decodeURIComponent(downloadMatch[1]);
      const tokenStr = String(url.searchParams.get('token') || '').trim();
      const tok = downloadTokens.get(tokenStr);
      if (!tok || tok.artifactId !== artifactId) {
        json(res, 403, { ok: false, error: '下载令牌无效或不存在' });
        return true;
      }
      if (tok.used) {
        json(res, 410, { ok: false, error: '该下载链接已使用过（一次性令牌防重放），请重新点击下载' });
        return true;
      }
      if (Date.now() > tok.expiresAt) {
        downloadTokens.delete(tokenStr);
        json(res, 410, { ok: false, error: '下载令牌已超过 5 分钟有效期，请重新获取' });
        return true;
      }
      if (me?.id && String(me.id) !== String(tok.requesterId)) {
        json(res, 403, { ok: false, error: '当前账号与下载令牌申请人不匹配' });
        return true;
      }
      if (tok.size > maxArtifactBytes) {
        json(res, 413, { ok: false, error: '文件超出 100MB 轻量中继限制，请联系机主改用外部链接分享' });
        return true;
      }
      tok.used = true;
      downloadTokens.delete(tokenStr);

      if (tok.storageMode === 'relay-stored') {
        const safeRoot = path.resolve(groupFilesRoot);
        const target = tok.storedFilePath ? path.resolve(tok.storedFilePath) : '';
        const rel = target ? path.relative(safeRoot, target) : '';
        if (!target || !rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(target)) {
          json(res, 404, { ok: false, error: '共享文件在服务器上已不存在或已被清理' });
          return true;
        }
        const safeName = encodeURIComponent(tok.name || 'artifact.bin').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, {
          'content-type': tok.mime || 'application/octet-stream',
          'content-length': fs.statSync(target).size,
          'content-disposition': `attachment; filename*=UTF-8''${safeName}`,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        });
        const limiter = createRateLimitByteGuardTransform({ maxBytes: maxArtifactBytes, rateBytesPerSec });
        try {
          await pipeline(fs.createReadStream(target), limiter, res);
        } catch {
          try { res.destroy(); } catch {}
        }
        return true;
      }

      if (!hasHostStream(tok.hostUserId)) {
        json(res, 503, { ok: false, error: '产物所属机主当前不在线，暂无法按需拉取' });
        return true;
      }

      const timer = setTimeout(() => {
        const pt = pendingTransfers.get(tok.transferId);
        if (pt && !pt.resolved) {
          pendingTransfers.delete(tok.transferId);
          if (!res.headersSent) {
            json(res, 504, { ok: false, error: '等待机主推送文件超时' });
          } else {
            try { res.destroy(); } catch {}
          }
        }
      }, 30000);

      pendingTransfers.set(tok.transferId, {
        transferId: tok.transferId,
        artifactId: tok.artifactId,
        roomId: tok.roomId,
        hostUserId: tok.hostUserId,
        name: tok.name,
        mime: tok.mime || 'application/octet-stream',
        expectedSize: tok.size || 0,
        downloadRes: res,
        resolved: false,
        timer,
      });

      req.on('close', () => {
        const pt = pendingTransfers.get(tok.transferId);
        if (pt && !pt.resolved) {
          clearTimeout(pt.timer);
          pendingTransfers.delete(tok.transferId);
        }
      });

      const pushed = pushToHost(tok.hostUserId, 'pull-artifact', {
        transferId: tok.transferId,
        artifactId: tok.artifactId,
        roomId: tok.roomId,
        relPath: tok.relPath || '',
        name: tok.name,
        maxBytes: maxArtifactBytes,
      });
      if (!pushed) {
        clearTimeout(timer);
        pendingTransfers.delete(tok.transferId);
        json(res, 503, { ok: false, error: '无法触达机主执行机，请确认机主客户端在线' });
      }
      return true;
    }

    if (!me || !me.id) {
      json(res, 401, { ok: false, error: '请先登录 AgentChat 账号' });
      return true;
    }
    const uidStr = String(me.id);

    // 机主上传按需拉取的文件流 -> 内存透传直通副指挥 downloadRes（附易失内存 LRU 缓存 + 并发合并），绝不落盘
    const uploadMatch = route.match(/^\/api\/collab-relay\/transfers\/([^/]+)\/upload$/);
    if (uploadMatch && req.method === 'POST') {
      const transferId = decodeURIComponent(uploadMatch[1]);
      const pt = pendingTransfers.get(transferId);
      if (!pt) {
        json(res, 404, { ok: false, error: '传输任务不存在或已超时' });
        return true;
      }
      if (String(pt.hostUserId) !== uidStr) {
        json(res, 403, { ok: false, error: '只有对应机主可以推送此产物' });
        return true;
      }
      pendingTransfers.delete(transferId);

      const transferErrRaw = String(req.headers['x-transfer-error'] || '').trim();
      if (pt.coalescedKey) {
        if (transferErrRaw) {
          let errMsg = transferErrRaw;
          try { errMsg = decodeURIComponent(transferErrRaw); } catch {}
          errMsg = String(errMsg || '机主读取附件失败').slice(0, 300);
          const rawStatus = Number(req.headers['x-transfer-status']);
          const errStatus = [403, 404, 413, 500].includes(rawStatus) ? rawStatus : 404;
          try { req.resume(); } catch {}
          clearTimeout(pt.timer);
          pt.resolved = true;
          if (inflightAttachmentTransfers.get(pt.coalescedKey) === pt) {
            inflightAttachmentTransfers.delete(pt.coalescedKey);
          }
          for (const w of [...pt.waiters, ...pt.lateWaiters]) {
            if (!w?.res || w.res.writableEnded) continue;
            if (!w.res.headersSent) json(w.res, errStatus, { ok: false, error: errMsg });
            else try { w.res.destroy(); } catch {}
          }
          json(res, 200, { ok: true, aborted: true });
          return true;
        }

        clearTimeout(pt.timer);
        pt.uploadStarted = true;
        const headerLen = Number(req.headers['content-length']);
        const knownLen = Number.isInteger(headerLen) && headerLen > 0 ? headerLen : undefined;
        for (const w of pt.waiters) {
          if (!w?.res || w.res.destroyed || w.res.writableEnded) continue;
          try {
            writeAttachmentHeaders(w.res, {
              name: pt.name,
              mime: pt.mime,
              isImg: pt.isImg,
              attId: pt.attachmentId,
              contentLength: knownLen,
              cacheStatus: 'miss',
            });
          } catch {}
        }

        let bytesTransferred = 0;
        const limiter = createRateLimitByteGuardTransform({ maxBytes: maxArtifactBytes, rateBytesPerSec });
        const failUpload = (errStatus, errMsg, errObj) => {
          if (pt.resolved) return;
          pt.resolved = true;
          pt.chunks = [];
          if (inflightAttachmentTransfers.get(pt.coalescedKey) === pt) {
            inflightAttachmentTransfers.delete(pt.coalescedKey);
          }
          for (const w of [...pt.waiters, ...pt.lateWaiters]) {
            if (!w?.res || w.res.writableEnded) continue;
            if (!w.res.headersSent) json(w.res, errStatus || 502, { ok: false, error: errMsg || '附件传输中断' });
            else try { w.res.destroy(errObj); } catch {}
          }
        };

        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          limiter.on('data', (chunk) => {
            bytesTransferred += chunk.length;
            if (!pt.tooLargeForCache) {
              if (pt.bufferedBytes + chunk.length <= MAX_ATTACHMENT_CACHE_ENTRY_BYTES) {
                pt.chunks.push(chunk);
                pt.bufferedBytes += chunk.length;
              } else {
                pt.tooLargeForCache = true;
                pt.chunks = [];
              }
            }
            for (const w of pt.waiters) {
              if (!w?.res || w.res.destroyed || w.res.writableEnded) continue;
              try { w.res.write(chunk); } catch {}
            }
          });
          limiter.on('end', () => {
            if (pt.resolved) { finish(); return; }
            pt.resolved = true;
            if (inflightAttachmentTransfers.get(pt.coalescedKey) === pt) {
              inflightAttachmentTransfers.delete(pt.coalescedKey);
            }
            let fullBuf = null;
            if (!pt.tooLargeForCache && pt.bufferedBytes > 0) {
              fullBuf = Buffer.concat(pt.chunks, pt.bufferedBytes);
              putCachedAttachment(pt.roomId, pt.attachmentId, { buf: fullBuf, mime: pt.mime, name: pt.name });
            } else if (!pt.tooLargeForCache && pt.bufferedBytes === 0) {
              fullBuf = Buffer.alloc(0);
            }
            pt.chunks = [];
            for (const w of pt.waiters) {
              if (!w?.res || w.res.destroyed || w.res.writableEnded) continue;
              try { w.res.end(); } catch {}
            }
            for (const w of pt.lateWaiters) {
              if (!w?.res || w.res.destroyed || w.res.writableEnded) continue;
              if (fullBuf) {
                try {
                  writeAttachmentHeaders(w.res, {
                    name: pt.name,
                    mime: pt.mime,
                    isImg: pt.isImg,
                    attId: pt.attachmentId,
                    contentLength: fullBuf.length,
                    cacheStatus: 'coalesced',
                  });
                  w.res.end(fullBuf);
                } catch {}
              } else if (!w.res.headersSent) {
                json(w.res, 503, { ok: false, error: '大文件并发流超出缓存上限，请重试' });
              }
            }
            if (!res.headersSent) json(res, 200, { ok: true, transferId, bytes: bytesTransferred, cached: Boolean(fullBuf && fullBuf.length) });
            finish();
          });
          limiter.on('error', (err) => {
            failUpload(413, err?.message || '附件流超限', err);
            if (!res.headersSent) json(res, 413, { ok: false, error: err?.message || '附件超限' });
            finish();
          });
          req.on('aborted', () => {
            failUpload(502, '机主上传连接中断');
            finish();
          });
          req.on('error', (err) => {
            failUpload(502, err?.message || '机主上传连接失败', err);
            if (!res.headersSent) json(res, 502, { ok: false, error: err?.message || '上传失败' });
            finish();
          });
          req.pipe(limiter);
        });
        return true;
      }

      clearTimeout(pt.timer);
      pt.resolved = true;

      const dRes = pt.downloadRes;
      if (transferErrRaw) {
        let errMsg = transferErrRaw;
        try { errMsg = decodeURIComponent(transferErrRaw); } catch {}
        errMsg = String(errMsg || '机主读取文件失败').slice(0, 300);
        const rawCode = String(req.headers['x-transfer-code'] || '').trim().slice(0, 64);
        const rawStatus = Number(req.headers['x-transfer-status']);
        const errStatus = [400, 403, 404, 409, 413, 500].includes(rawStatus) ? rawStatus : 404;
        try { req.resume(); } catch {}
        if (!dRes.headersSent) {
          json(dRes, errStatus, { ok: false, ...(rawCode ? { code: rawCode } : {}), error: errMsg });
        } else {
          try { dRes.destroy(); } catch {}
        }
        json(res, 200, { ok: true, aborted: true });
        return true;
      }

      let effectiveMime = pt.mime || 'application/octet-stream';
      if (pt.allowHostMimeOverride) {
        const hdrMime = String(req.headers['x-transfer-mime'] || '').trim().slice(0, 120);
        if (hdrMime && /^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:\s*;\s*charset=[\w-]+)?$/i.test(hdrMime)) {
          effectiveMime = hdrMime;
        }
      }
      const isRasterImg = /^image\/(png|jpeg|webp|gif)$/i.test(effectiveMime.split(';')[0].trim());
      const safeName = encodeURIComponent(pt.name || 'artifact.bin').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
      const disp = (pt.disposition === 'inline' && (!pt.allowHostMimeOverride || isRasterImg)) ? 'inline' : 'attachment';
      const headerLen = Number(req.headers['content-length']);
      const respHeaders = {
        'content-type': effectiveMime,
        'content-disposition': `${disp}; filename*=UTF-8''${safeName}`,
        'x-content-type-options': 'nosniff',
        'cache-control': pt.cacheControl || 'private, no-store',
      };
      if (Number.isInteger(headerLen) && headerLen >= 0) {
        respHeaders['content-length'] = headerLen;
      }
      dRes.writeHead(200, respHeaders);

      let bytesTransferred = 0;
      const limiter = createRateLimitByteGuardTransform({ maxBytes: maxArtifactBytes, rateBytesPerSec });
      limiter.on('data', (chunk) => { bytesTransferred += chunk.length; });
      try {
        await pipeline(req, limiter, dRes);
        json(res, 200, { ok: true, transferId, bytes: bytesTransferred });
      } catch (err) {
        try { dRes.destroy(err); } catch {}
        if (!res.headersSent) json(res, 413, { ok: false, error: err.message });
      }
      return true;
    }

    // 邀请好友成为副指挥
    if (route === '/api/collab-relay/invites' && req.method === 'GET') {
      const incoming = state.invites.filter((inv) => String(inv.friendId) === uidStr);
      const outgoing = state.invites.filter((inv) => String(inv.hostUserId) === uidStr);
      json(res, 200, { ok: true, incoming, outgoing });
      return true;
    }

    if (route === '/api/collab-relay/invites' && req.method === 'POST') {
      const input = await body(req, 32 * 1024);
      const friendId = String(input?.friendId || '').trim();
      const targetId = String(input?.targetId || input?.roomId || '').trim();
      const targetType = input?.targetType === 'group' ? 'group' : 'room';
      const targetName = String(input?.targetName || input?.roomName || '协作室').slice(0, 80);
      if (!friendId || !targetId) {
        json(res, 400, { ok: false, error: '请指定要邀请的好友与协作室' });
        return true;
      }
      if (friendId === uidStr) {
        json(res, 400, { ok: false, error: '不能邀请自己' });
        return true;
      }
      if (!canInviteFriend(uidStr, friendId)) {
        json(res, 403, { ok: false, error: '只能邀请已是好友的用户担任副指挥' });
        return true;
      }

      const dailyRunLimit = parseDailyRunLimit(input?.dailyRunLimit, 10);

      const invite = {
        id: uid('inv'),
        targetType,
        targetId,
        targetName,
        hostUserId: uidStr,
        hostName: getUserDisplayName(uidStr, String(input?.hostName || uidStr)).slice(0, 60),
        friendId,
        friendName: getUserDisplayName(friendId, String(input?.friendName || friendId)).slice(0, 60),
        dailyRunLimit,
        status: 'pending',
        createdAt: Date.now(),
        respondedAt: 0,
      };
      state.invites.push(invite);
      if (state.invites.length > 200) state.invites.splice(0, state.invites.length - 200);

      if (targetType === 'room') {
        const sr = state.sharedRooms[targetId] || {
          roomId: targetId,
          name: targetName,
          groupId: String(input?.groupId || ''),
          hostUserId: uidStr,
          hostName: invite.hostName,
          collaborators: [],
          queuedCommands: [],
          artifacts: [],
          events: [],
          latestSeq: 0,
          hostOnline: hasHostStream(uidStr),
          lastHeartbeatAt: Date.now(),
        };
        sr.name = targetName || sr.name;
        sr.hostName = invite.hostName;
        state.sharedRooms[targetId] = sr;
      }
      save();
      try { sendUser?.(friendId, { type: 'collab-invite', invite }); } catch {}
      json(res, 201, { ok: true, invite });
      return true;
    }

    const respondMatch = route.match(/^\/api\/collab-relay\/invites\/([^/]+)\/respond$/);
    if (respondMatch && req.method === 'POST') {
      const invId = decodeURIComponent(respondMatch[1]);
      const inv = state.invites.find((x) => x.id === invId);
      if (!inv || String(inv.friendId) !== uidStr) {
        json(res, 404, { ok: false, error: '邀请不存在或已失效' });
        return true;
      }
      const input = await body(req, 8192);
      const accept = input?.decision === 'accept' || input?.accept === true;
      inv.status = accept ? 'accepted' : 'rejected';
      inv.respondedAt = Date.now();
      inv.friendName = getUserDisplayName(uidStr, inv.friendName);

      if (accept && inv.targetType === 'room') {
        const sr = state.sharedRooms[inv.targetId] || {
          roomId: inv.targetId,
          name: inv.targetName,
          hostUserId: inv.hostUserId,
          hostName: inv.hostName,
          collaborators: [],
          queuedCommands: [],
          artifacts: [],
          events: [],
          latestSeq: 0,
          hostOnline: hasHostStream(inv.hostUserId),
          lastHeartbeatAt: Date.now(),
        };
        sr.collaborators ||= [];
        const existing = sr.collaborators.find((c) => String(c.userId) === uidStr);
        if (existing) {
          existing.status = 'active';
          existing.dailyRunLimit = inv.dailyRunLimit;
          existing.displayName = inv.friendName;
        } else {
          sr.collaborators.push({
            userId: uidStr,
            displayName: inv.friendName,
            role: 'co-commander',
            status: 'active',
            dailyRunLimit: inv.dailyRunLimit,
            runsToday: 0,
            runsDate: '',
            joinedAt: Date.now(),
          });
        }
        state.sharedRooms[inv.targetId] = sr;
        pushToHost(inv.hostUserId, 'collaborator-accepted', {
          invite: inv,
          roomId: inv.targetId,
          collaborator: {
            userId: uidStr,
            displayName: inv.friendName,
            role: 'co-commander',
            status: 'active',
            dailyRunLimit: inv.dailyRunLimit,
          },
        });
      } else if (accept && inv.targetType === 'group') {
        const sg = state.sharedGroups[inv.targetId];
        if (sg) {
          sg.members ||= [];
          const existing = sg.members.find((m) => String(m.userId) === uidStr);
          if (existing) {
            existing.status = 'active';
            existing.displayName = inv.friendName;
          } else {
            sg.members.push({
              userId: uidStr,
              displayName: inv.friendName,
              role: 'co-commander',
              status: 'active',
              joinedAt: Date.now(),
            });
          }
          sg.updatedAt = Date.now();
        }
      }
      save();
      try { sendUser?.(inv.hostUserId, { type: 'collab-invite-responded', invite: inv }); } catch {}
      json(res, 200, { ok: true, invite: inv });
      return true;
    }

    if (route === '/api/collab-relay/shared' && req.method === 'GET') {
      const list = Object.values(state.sharedRooms)
        .filter((sr) => {
          if (!canAccessSharedRoom(sr, uidStr).allowed) return false;
          if (sr.groupId && String(sr.hostUserId) !== uidStr && isWorkflowBlockedInGroup(sr.groupId, sr.roomId)) return false;
          return true;
        })
        .map(sanitizeSharedRoomSummary);
      json(res, 200, { ok: true, rooms: list });
      return true;
    }

    // 机主执行机长连接 SSE（接收副指挥指令、按需拉取请求、离线积压补发）
    if (route === '/api/collab-relay/host/stream' && req.method === 'GET') {
      try { req.socket?.setTimeout?.(0); } catch {}
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      if (!hostStreams.has(uidStr)) hostStreams.set(uidStr, new Set());
      const set = hostStreams.get(uidStr);
      set.add(res);

      const caps = new Set(String(url.searchParams.get('capabilities') || '').split(',').map((s) => s.trim()).filter(Boolean));
      hostCapabilities.set(uidStr, {
        attachments: caps.has('attachments'),
        roomAttachments: caps.has('room-attachments'),
        workspaceUpload: caps.has('workspace-upload'),
        workspaceFiles: caps.has('workspace-files'),
      });

      const now = Date.now();
      const queuedBacklog = [];
      let onlineChanged = false;
      for (const sr of Object.values(state.sharedRooms)) {
        if (sr && String(sr.hostUserId) === uidStr) {
          sr.lastHeartbeatAt = now;
          if (!sr.hostOnline) {
            sr.hostOnline = true;
            onlineChanged = true;
            pushToRoomViewers(sr.roomId, 'host-status', { roomId: sr.roomId, hostOnline: true, lastHeartbeatAt: now });
          }
          if (Array.isArray(sr.queuedCommands) && sr.queuedCommands.length) {
            queuedBacklog.push(...sr.queuedCommands.splice(0, sr.queuedCommands.length));
          }
        }
      }
      if (queuedBacklog.length) save();
      else if (onlineChanged) saveDeferred();

      res.write(`event: host-ready\ndata: ${JSON.stringify({ hostUserId: uidStr, at: now, backlogCount: queuedBacklog.length })}\n\n`);
      for (const cmd of queuedBacklog) {
        res.write(`event: co-command\ndata: ${JSON.stringify(cmd)}\n\n`);
      }

      const cleanupHostStream = () => {
        clearInterval(ping);
        set.delete(res);
        if (set.size === 0) {
          hostStreams.delete(uidStr);
          hostCapabilities.delete(uidStr);
        }
      };
      const ping = setInterval(() => {
        try {
          if (res.destroyed || res.writableEnded) { cleanupHostStream(); return; }
          res.write(': ping\n\n');
        } catch {
          cleanupHostStream();
        }
      }, 20000);
      ping.unref?.();
      req.on('close', cleanupHostStream);
      return true;
    }

    if (route === '/api/collab-relay/host/heartbeat' && req.method === 'POST') {
      const input = await body(req, 256 * 1024);
      const roomIds = Array.isArray(input?.roomIds) ? input.roomIds : [];
      const now = Date.now();
      let onlineChanged = false;
      for (const sr of Object.values(state.sharedRooms)) {
        if (!sr || String(sr.hostUserId) !== uidStr) continue;
        if (!roomIds.length || roomIds.includes(sr.roomId)) {
          sr.lastHeartbeatAt = now;
          if (!sr.hostOnline) {
            sr.hostOnline = true;
            onlineChanged = true;
            pushToRoomViewers(sr.roomId, 'host-status', { roomId: sr.roomId, hostOnline: true, lastHeartbeatAt: now });
          }
        }
      }
      const usageAccepted = input?.usageSummary ? saveHostUsageSummary(uidStr, input.usageSummary, now) : false;
      // 纯保活心跳仅更新内存 lastHeartbeatAt，不触发全量元文件写盘（避免每 5 秒重写十几 MB）
      if (onlineChanged || usageAccepted) saveDeferred();
      json(res, 200, { ok: true, at: now, ...(input?.usageSummary ? { usageAccepted } : {}) });
      return true;
    }

    if (route === '/api/collab-relay/host/remove-room' && req.method === 'POST') {
      const input = await body(req, 16 * 1024);
      const roomId = String(input?.roomId || '').trim();
      if (!roomId) {
        json(res, 400, { ok: false, error: '缺少 roomId' });
        return true;
      }
      const existing = state.sharedRooms[roomId];
      let removed = false;
      if (existing) {
        if (String(existing.hostUserId) !== uidStr) {
          json(res, 403, { ok: false, error: '只有该工作流机主可以移除共享记录' });
          return true;
        }
        delete state.sharedRooms[roomId];
        evictRoomAttachmentCache(roomId);
        pushToRoomViewers(roomId, 'room-deleted', { roomId });
        removed = true;
      }
      for (const g of Object.values(state.sharedGroups || {})) {
        if (!g || !Array.isArray(g.workflows)) continue;
        const before = g.workflows.length;
        g.workflows = g.workflows.filter((wf) => !(wf && wf.roomId === roomId && String(wf.hostUserId || '') === uidStr));
        if (g.workflows.length !== before) {
          g.updatedAt = Date.now();
          removed = true;
        }
      }
      if (removed) save();
      json(res, 200, { ok: true, removed });
      return true;
    }

    if (route === '/api/collab-relay/host/sync' && req.method === 'POST') {
      const input = await body(req, 4 * 1024 * 1024);
      const roomId = String(input?.roomId || '').trim();
      if (!roomId) {
        json(res, 400, { ok: false, error: '缺少 roomId' });
        return true;
      }
      const existing = state.sharedRooms[roomId];
      if (existing && String(existing.hostUserId) !== uidStr) {
        json(res, 403, { ok: false, error: '只有该工作流机主可以同步状态' });
        return true;
      }
      const sr = existing || {
        roomId,
        name: String(input?.snapshot?.name || '共享协作室'),
        groupId: String(input?.snapshot?.groupId || ''),
        hostUserId: uidStr,
        hostName: getUserDisplayName(uidStr),
        collaborators: [],
        queuedCommands: [],
        artifacts: [],
        events: [],
        latestSeq: 0,
        hostSessionId: '',
        snapshotVersion: 0,
      };
      const onlineChanged = !existing || sr.hostOnline !== true;
      sr.lastHeartbeatAt = Date.now();
      sr.hostOnline = true;
      const usageAccepted = input?.usageSummary
        ? saveHostUsageSummary(uidStr, input.usageSummary, sr.lastHeartbeatAt)
        : false;
      const incomingSessionId = String(input?.hostSessionId || '').trim();
      const incomingVer = Number(input?.snapshotVersion) || 0;
      const isStaleVersion = Boolean(
        incomingSessionId
        && sr.hostSessionId
        && sr.hostSessionId === incomingSessionId
        && incomingVer > 0
        && Number(sr.snapshotVersion || 0) > incomingVer
      );

      let snapshotUpdated = false;
      if (input?.snapshot && typeof input.snapshot === 'object' && !isStaleVersion) {
        const snap = stripPrivateSessionFields(input.snapshot);
        if (Array.isArray(snap.messages)) {
          snap.messages = snap.messages.map((m) => ({ ...m, text: redactSecrets(m.text || '') }));
        }
        sr.snapshot = snap;
        if (incomingSessionId) sr.hostSessionId = incomingSessionId;
        if (incomingVer > 0) sr.snapshotVersion = incomingVer;
        if (snap.name) sr.name = snap.name;
        if (snap.groupId !== undefined) sr.groupId = String(snap.groupId || '');
        if (Array.isArray(snap.collaborators)) sr.collaborators = snap.collaborators;
        if (typeof snap.pauseCoCommanders === 'boolean') sr.pauseCoCommanders = snap.pauseCoCommanders;
        if (typeof snap.allowCoWorkspaceUpload === 'boolean') sr.allowCoWorkspaceUpload = snap.allowCoWorkspaceUpload;
        if (typeof snap.allowCoWorkspaceRead === 'boolean') sr.allowCoWorkspaceRead = snap.allowCoWorkspaceRead;
        if (Array.isArray(snap.commandQueue)) sr.queuedCommands = snap.commandQueue;
        snapshotUpdated = true;
      }
      let artifactsUpdated = false;
      if (Array.isArray(input?.artifacts) && !isStaleVersion) {
        sr.artifacts = input.artifacts.map(({ localPath, storedRelPath, ...pub }) => pub);
        artifactsUpdated = true;
      }
      const prewarmMap = new Map();
      const collectPrewarm = (list) => {
        if (!Array.isArray(list)) return;
        for (const a of list) {
          const aid = String(a?.id || '').trim();
          if (!/^a_[a-f0-9]{24}$/.test(aid) || prewarmMap.has(aid)) continue;
          const sz = Number(a?.size) || 0;
          if (!String(a?.mime || '').startsWith('image/') || sz <= 0 || sz > MAX_PREWARM_IMAGE_BYTES) continue;
          if (isSensitivePath(a?.name || '') || isSensitivePath(a?.relPath || '')) continue;
          prewarmMap.set(aid, a);
        }
      };

      const incomingEvents = Array.isArray(input?.events) ? input.events : [];
      for (const ev of incomingEvents) {
        const seq = (sr.latestSeq || 0) + 1;
        sr.latestSeq = seq;
        const safePayload = ev?.payload && typeof ev.payload === 'object'
          ? JSON.parse(redactSecrets(JSON.stringify(ev.payload)))
          : ev?.payload;
        if ((ev?.event === 'message' || ev?.event === 'message-delta') && Array.isArray(safePayload?.attachments)) {
          collectPrewarm(safePayload.attachments);
        }
        const item = { seq, event: String(ev?.event || 'message'), payload: safePayload, at: ev?.at || Date.now() };
        if (sr.snapshot) {
          const isRunningSignal = item.event === 'phase'
            || (item.event === 'supervisor-progress' && safePayload?.running === true)
            || (item.event === 'message' && safePayload?.type === 'agent' && safePayload?.status === 'streaming')
            || (item.event === 'message-delta' && safePayload?.status === 'streaming');
          if (isRunningSignal) {
            sr.snapshot.running = true;
            sr.snapshot.pausedRun = null;
            if (item.event === 'supervisor-progress' && safePayload?.active) {
              sr.snapshot.supervisorState = safePayload;
            } else if (sr.snapshot.supervisorState && /已暂停/.test(String(sr.snapshot.supervisorState.stage || ''))) {
              sr.snapshot.supervisorState = {
                ...sr.snapshot.supervisorState,
                active: true,
                running: true,
                stage: (item.event === 'phase' && safePayload?.label) ? safePayload.label : '正在执行新一轮协作…',
                summary: '已收到新指令，正在运行中…',
                updatedAt: Date.now(),
              };
            }
          } else if (item.event === 'supervisor-progress') {
            sr.snapshot.supervisorState = (safePayload && safePayload.active) ? safePayload : null;
          } else if (item.event === 'run-end') {
            sr.snapshot.running = false;
            sr.snapshot.pausedRun = safePayload?.paused ? (safePayload.pausedRun || sr.snapshot.pausedRun || null) : null;
            if (safePayload?.supervisorState) sr.snapshot.supervisorState = safePayload.supervisorState;
          } else if (item.event === 'collab-policy-updated' && safePayload && typeof safePayload === 'object') {
            if (typeof safePayload.pauseCoCommanders === 'boolean') {
              sr.pauseCoCommanders = safePayload.pauseCoCommanders;
              sr.snapshot.pauseCoCommanders = safePayload.pauseCoCommanders;
            }
            if (typeof safePayload.allowCoWorkspaceUpload === 'boolean') {
              sr.allowCoWorkspaceUpload = safePayload.allowCoWorkspaceUpload;
              sr.snapshot.allowCoWorkspaceUpload = safePayload.allowCoWorkspaceUpload;
            }
            if (typeof safePayload.allowCoWorkspaceRead === 'boolean') {
              sr.allowCoWorkspaceRead = safePayload.allowCoWorkspaceRead;
              sr.snapshot.allowCoWorkspaceRead = safePayload.allowCoWorkspaceRead;
            }
            if (safePayload.coDefaultPermissionMode) {
              sr.snapshot.coDefaultPermissionMode = safePayload.coDefaultPermissionMode;
            }
            if (safePayload.defaultCoCommanderDailyLimit !== undefined) {
              sr.snapshot.defaultCoCommanderDailyLimit = safePayload.defaultCoCommanderDailyLimit;
            }
          } else if (item.event === 'collaborators-updated' && Array.isArray(safePayload?.collaborators)) {
            sr.collaborators = safePayload.collaborators;
            sr.snapshot.collaborators = safePayload.collaborators;
          }
        }
        if (item.event === 'message-delta' && safePayload && safePayload.id) {
          const prevIdx = sr.events.findIndex((e) => e && e.event === 'message-delta' && e.payload?.id === safePayload.id);
          if (prevIdx >= 0) {
            const merged = coalesceMessageDeltaEvent(sr.events[prevIdx], item);
            if (merged) {
              sr.events.splice(prevIdx, 1);
              sr.events.push(merged);
            } else {
              sr.events.push(item);
            }
          } else {
            sr.events.push(item);
          }
        } else {
          sr.events.push(item);
        }
        if (sr.events.length > MAX_RELAY_EVENT_BUFFER) sr.events.splice(0, sr.events.length - MAX_RELAY_EVENT_BUFFER);
        const wirePayload = (typeof safePayload === 'object' && safePayload)
          ? { ...safePayload, seq }
          : { data: safePayload, seq };
        pushToRoomViewers(roomId, item.event, wirePayload);
        if (typeof sendUser === 'function' && sr.hostUserId) {
          if (item.event === 'done') {
            const roomName = String(safePayload?.roomName || sr.name || '协作室');
            const ver = Number(safePayload?.version || sr.snapshot?.deliverable?.version || 1);
            sendUser(sr.hostUserId, {
              type: 'collab-push',
              kind: 'done',
              roomId,
              eventId: `collab-done:${roomId}:v${ver}:seq${seq}`,
              title: `协作完成 · ${roomName}`,
              body: `最终成果 v${ver} 已生成，点击返回协作室查看。`,
              urgent: true,
              at: Date.now(),
            });
          } else if (item.event === 'approval-request' && safePayload?.approvalId) {
            const roomName = String(sr.name || '协作室');
            const actor = String(safePayload.actorName || '执行师');
            const summary = String(safePayload.summaryZh || safePayload.reason || '等待你的授权');
            sendUser(sr.hostUserId, {
              type: 'collab-push',
              kind: 'approval-request',
              roomId,
              eventId: `collab-approval:${safePayload.approvalId}`,
              title: `协作待确认 · ${roomName}`,
              body: `${actor}：${summary.slice(0, 120)}`,
              urgent: true,
              at: Date.now(),
            });
          }
        }
      }
      if (snapshotUpdated && incomingEvents.length === 0) {
        const seq = (sr.latestSeq || 0) + 1;
        sr.latestSeq = seq;
        const snapPayload = {
          seq,
          roomId,
          running: Boolean(sr.snapshot?.running),
          updatedAt: Date.now(),
        };
        sr.events.push({ seq, event: 'snapshot-updated', payload: snapPayload, at: Date.now() });
        if (sr.events.length > MAX_RELAY_EVENT_BUFFER) sr.events.splice(0, sr.events.length - MAX_RELAY_EVENT_BUFFER);
        pushToRoomViewers(roomId, 'snapshot-updated', snapPayload);
      }
      const structuralEvent = incomingEvents.some((ev) => {
        const name = String(ev?.event || '');
        return name === 'run-end' || name === 'collab-policy-updated' || name === 'collaborators-updated';
      });
      if (snapshotUpdated || incomingEvents.length > 0) {
        sr.stateRev = (Number(sr.stateRev) || 0) + 1;
      }
      state.sharedRooms[roomId] = sr;
      // 仅当持久化字段（房间新增/快照/产物/用量/在线态/关键结构事件）真正变动时才调度异步落盘；
      // 仅流式事件增量（sr.events 本身不落盘）不反复写盘。
      if (!existing || snapshotUpdated || artifactsUpdated || usageAccepted || onlineChanged || structuralEvent) {
        saveDeferred();
      }
      if (snapshotUpdated && Array.isArray(sr.snapshot?.messages) && sr.snapshot.messages.length) {
        for (const msg of sr.snapshot.messages.slice(-2)) {
          if (Array.isArray(msg?.attachments)) collectPrewarm(msg.attachments);
        }
      }
      if (
        prewarmMap.size > 0
        && (roomViewers.get(roomId)?.size || 0) > 0
        && hasHostStream(sr.hostUserId)
        && hostCapabilities.get(String(sr.hostUserId || ''))?.roomAttachments
      ) {
        let count = 0;
        for (const [aid, attMeta] of prewarmMap.entries()) {
          if (count >= 6 || pendingTransfers.size >= 32) break;
          const cacheKey = `${roomId}:${aid}`;
          if (getCachedAttachment(roomId, aid) || inflightAttachmentTransfers.has(cacheKey)) continue;
          const pulled = startCoalescedAttachmentPull({ sr, roomId, attId: aid, attMeta, initialWaiter: null });
          if (pulled.ok && !pulled.joined) count += 1;
        }
      }
      json(res, 200, { ok: true, latestSeq: sr.latestSeq, staleIgnored: isStaleVersion });
      return true;
    }

    // 副指挥端禁用高危审批/记忆确认/设置接口（只许机主在本地端操作）
    const forbiddenMatch = route.match(/^\/api\/collab-relay\/rooms\/([^/]+)\/(approval|memory|settings|rollback)$/);
    if (forbiddenMatch) {
      json(res, 403, { ok: false, error: '安全限制：只有执行机主本人可在本地端审批高危操作、确认记忆或修改房间设置' });
      return true;
    }

    function pruneExpiredCommandAttachments(now = Date.now()) {
      let pruned = false;
      for (const [id, rec] of Object.entries(state.commandAttachments || {})) {
        if (!rec || now - Number(rec.createdAt || 0) > CMD_ATTACHMENT_TTL_MS) {
          delete state.commandAttachments[id];
          try { fs.rmSync(path.join(commandAttachmentsRoot, id), { force: true }); } catch {}
          pruned = true;
        }
      }
      return pruned;
    }

    function storeRelayCommandAttachments(targetRoomId, rawList) {
      if (rawList == null) {
        return { metaList: [], inlineTextParts: [], hasBinaryOrImage: false, binaryNames: [] };
      }
      if (!Array.isArray(rawList) || rawList.length > MAX_CMD_ATTACHMENTS) {
        throw new Error(`每次最多发送 ${MAX_CMD_ATTACHMENTS} 个附件`);
      }
      if (!rawList.length) {
        return { metaList: [], inlineTextParts: [], hasBinaryOrImage: false, binaryNames: [] };
      }

      let totalBytes = 0;
      const prepared = [];
      for (const item of rawList) {
        const name = (String(item?.name || '').split(/[\\/]/).at(-1) || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160);
        if (!name) throw new Error('附件名称无效');
        const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
        const imgMime = Object.hasOwn(CMD_IMAGE_TYPES, ext) ? CMD_IMAGE_TYPES[ext] : '';
        const isText = CMD_TEXT_EXTS.has(ext);
        const encoded = typeof item?.data === 'string' ? item.data : '';
        if (encoded.length > Math.ceil((MAX_CMD_ATTACHMENT_TOTAL_BYTES - totalBytes) / 3) * 4 + 16) {
          throw new Error(`中继附件合计不能超过 ${Math.round(MAX_CMD_ATTACHMENT_TOTAL_BYTES / 1024 / 1024)} MB`);
        }
        const buffer = Buffer.from(encoded, 'base64');
        if (!buffer.length || buffer.toString('base64') !== encoded) {
          throw new Error('附件为空或格式无效：' + name);
        }
        totalBytes += buffer.length;
        if (totalBytes > MAX_CMD_ATTACHMENT_TOTAL_BYTES) {
          throw new Error(`中继附件合计不能超过 ${Math.round(MAX_CMD_ATTACHMENT_TOTAL_BYTES / 1024 / 1024)} MB`);
        }

        if (imgMime) {
          const prefix = buffer.subarray(0, 12);
          const signature = {
            'image/png': () => prefix.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
            'image/jpeg': () => prefix.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')),
            'image/webp': () => prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'WEBP',
            'image/gif': () => /^GIF8[79]a/.test(prefix.toString('ascii')),
          };
          if (!signature[imgMime]()) throw new Error('图片内容与文件格式不符：' + name);
        } else if (isText) {
          if (buffer.includes(0)) throw new Error('附件内容与文本格式不符：' + name);
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(buffer);
          } catch {
            throw new Error('文档编码须为 UTF-8：' + name);
          }
        }

        const id = `ra_${crypto.randomBytes(12).toString('hex')}`;
        prepared.push({
          id,
          roomId: targetRoomId,
          name,
          mime: imgMime || (isText ? 'text/plain' : 'application/octet-stream'),
          size: buffer.length,
          ext,
          isText,
          buffer,
          createdAt: Date.now(),
        });
      }

      fs.mkdirSync(commandAttachmentsRoot, { recursive: true, mode: 0o700 });
      pruneExpiredCommandAttachments();
      const metaList = [];
      const inlineTextParts = [];
      let inlineBytes = 0;
      let hasBinaryOrImage = false;
      const binaryNames = [];

      const safeRoot = path.resolve(commandAttachmentsRoot);
      for (const att of prepared) {
        const dst = path.resolve(commandAttachmentsRoot, att.id);
        const rel = path.relative(safeRoot, dst);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('附件存储路径非法');
        }
        fs.writeFileSync(dst, att.buffer, { flag: 'wx', mode: 0o600 });
        const meta = {
          id: att.id,
          roomId: att.roomId,
          name: att.name,
          mime: att.mime,
          size: att.size,
          ext: att.ext,
          isText: att.isText,
          createdAt: att.createdAt,
        };
        state.commandAttachments[att.id] = meta;
        metaList.push(meta);

        if (att.isText && inlineBytes + att.buffer.length <= MAX_INLINE_FALLBACK_TEXT_BYTES) {
          inlineTextParts.push({ name: att.name, size: att.size, text: att.buffer.toString('utf8') });
          inlineBytes += att.buffer.length;
        } else {
          hasBinaryOrImage = true;
          binaryNames.push(att.name);
        }
      }
      save();
      return { metaList, inlineTextParts, hasBinaryOrImage, binaryNames };
    }

    const roomMatch = route.match(/^\/api\/collab-relay\/rooms\/([^/]+)\/(snapshot|events|command|control|queue|attachment|workspace-upload|workspace-files|workspace-file)$/);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]);
      const action = roomMatch[2];
      const sr = state.sharedRooms[roomId];
      const access = canAccessSharedRoom(sr, uidStr);
      if (!access.allowed) {
        json(res, 404, { ok: false, error: '共享协作室不存在或你无权访问' });
        return true;
      }

      if (action === 'snapshot' && req.method === 'GET') {
        refreshHostOnlineState(sr);
        const sinceVersion = Math.max(0, Number(url.searchParams.get('sinceVersion')) || 0);
        const sinceSeq = Math.max(0, Number(url.searchParams.get('sinceSeq')) || 0);
        const sinceRev = Math.max(0, Number(url.searchParams.get('sinceRev')) || 0);
        const tail = Math.max(0, Math.min(500, Number(url.searchParams.get('tail')) || 0));
        const curVer = Number(sr.snapshotVersion) || 0;
        const curSeq = Number(sr.latestSeq) || 0;
        const curRev = Number(sr.stateRev) || 0;
        const revUnchanged = sinceRev > 0
          ? sinceRev === curRev
          : !sr.controlRev;
        if (revUnchanged && sinceVersion > 0 && sinceVersion === curVer && (sinceSeq <= 0 || sinceSeq >= curSeq)) {
          json(res, 200, {
            ok: true,
            unchanged: true,
            role: access.role,
            viewerUserId: uidStr,
            meta: sanitizeSharedRoomSummary(sr),
          });
          return true;
        }
        let roomPayload = sr.snapshot || null;
        if (roomPayload && tail > 0 && Array.isArray(roomPayload.messages) && roomPayload.messages.length > tail) {
          roomPayload = {
            ...roomPayload,
            messages: roomPayload.messages.slice(-tail),
            totalMessages: roomPayload.messages.length,
            messagesTruncated: true,
          };
        }
        json(res, 200, {
          ok: true,
          role: access.role,
          viewerUserId: uidStr,
          room: roomPayload,
          meta: sanitizeSharedRoomSummary(sr),
        });
        return true;
      }

      if (action === 'events' && req.method === 'GET') {
        const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq')) || 0);
        try { req.socket?.setTimeout?.(0); } catch {}
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        refreshHostOnlineState(sr);
        const firstSeq = sr.events?.[0]?.seq || 0;
        const latestSeq = sr.latestSeq || 0;
        res.write(`event: hello\ndata: ${JSON.stringify({
          roomId,
          hostOnline: sr.hostOnline,
          firstSeq,
          latestSeq,
          running: Boolean(sr.snapshot?.running),
          pausedRun: sr.snapshot?.pausedRun || null,
        })}\n\n`);
        if (afterSeq > 0 && ((firstSeq > 0 && afterSeq < firstSeq - 1) || afterSeq > latestSeq)) {
          res.write(`event: resync\ndata: ${JSON.stringify({
            reason: afterSeq > latestSeq ? 'seq-reset' : 'history-overflow',
            afterSeq,
            firstSeq,
            latestSeq,
          })}\n\n`);
        } else {
          for (const ev of (sr.events || []).filter((e) => e.seq > afterSeq)) {
            const wirePayload = ev.payload && typeof ev.payload === 'object'
              ? { ...ev.payload, seq: ev.seq }
              : { data: ev.payload, seq: ev.seq };
            res.write(`event: ${ev.event}\ndata: ${JSON.stringify(wirePayload)}\n\n`);
          }
        }
        if (!roomViewers.has(roomId)) roomViewers.set(roomId, new Set());
        const viewerSet = roomViewers.get(roomId);
        const entry = { res, userId: uidStr };
        viewerSet.add(entry);
        const cleanupViewer = () => {
          clearInterval(ping);
          viewerSet.delete(entry);
          if (viewerSet.size === 0) roomViewers.delete(roomId);
        };
        const ping = setInterval(() => {
          try {
            if (res.destroyed || res.writableEnded) { cleanupViewer(); return; }
            res.write(': ping\n\n');
          } catch {
            cleanupViewer();
          }
        }, 20000);
        ping.unref?.();
        req.on('close', cleanupViewer);
        return true;
      }

      if (action === 'attachment' && req.method === 'GET') {
        const attId = String(url.searchParams.get('id') || '').trim();
        if (/^a_[a-f0-9]{24}$/.test(attId)) {
          let attMeta = null;
          for (const m of sr.snapshot?.messages || []) {
            const hit = Array.isArray(m?.attachments) ? m.attachments.find((a) => a && a.id === attId) : null;
            if (hit) {
              attMeta = hit;
              break;
            }
          }
          if (!attMeta && Array.isArray(sr.events)) {
            for (let i = sr.events.length - 1; i >= 0; i -= 1) {
              const list = sr.events[i]?.payload?.attachments;
              const hit = Array.isArray(list) ? list.find((a) => a && a.id === attId) : null;
              if (hit) {
                attMeta = hit;
                break;
              }
            }
          }
          if (!attMeta) {
            json(res, 404, { ok: false, error: '协作室快照中未找到该附件记录' });
            return true;
          }
          if (isSensitivePath(attMeta.name || '') || isSensitivePath(attMeta.relPath || '')) {
            json(res, 403, { ok: false, error: '安全拦截：禁止透传敏感文件' });
            return true;
          }
          if ((Number(attMeta.size) || 0) > maxArtifactBytes) {
            json(res, 413, { ok: false, error: '附件超出 100MB 轻量中继上限' });
            return true;
          }
          if (hasHostStream(sr.hostUserId) && !hostCapabilities.get(String(sr.hostUserId || ''))?.roomAttachments) {
            json(res, 501, { ok: false, code: 'HOST_NEEDS_UPDATE', error: '机主客户端暂未升级支持实时透传本地附件，请提醒机主更新客户端或改用共享文件夹' });
            return true;
          }
          const isImg = String(attMeta.mime || '').startsWith('image/');
          const ifNoneMatch = String(req.headers['if-none-match'] || '');
          if (ifNoneMatch && (ifNoneMatch.includes(`"${attId}"`) || ifNoneMatch.split(',').some((t) => t.trim() === `"${attId}"` || t.trim() === attId))) {
            res.writeHead(304, {
              'etag': `"${attId}"`,
              'cache-control': 'private, max-age=86400, immutable',
            });
            res.end();
            return true;
          }
          const cached = getCachedAttachment(roomId, attId);
          if (cached) {
            writeAttachmentHeaders(res, {
              name: cached.name || attMeta.name || 'attachment',
              mime: cached.mime || attMeta.mime || 'application/octet-stream',
              isImg,
              attId,
              contentLength: cached.buf.length,
              cacheStatus: 'hit',
            });
            res.end(cached.buf);
            return true;
          }
          if (pendingTransfers.size >= 64) {
            json(res, 429, { ok: false, error: '当前并发拉取附件过多，请稍后重试' });
            return true;
          }
          refreshHostOnlineState(sr);
          if (!sr.hostOnline || !hasHostStream(sr.hostUserId)) {
            json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '机主当前不在线，暂无法实时查看机主本地附件' });
            return true;
          }
          if (!hostCapabilities.get(String(sr.hostUserId || ''))?.roomAttachments) {
            json(res, 501, { ok: false, code: 'HOST_NEEDS_UPDATE', error: '机主客户端暂未升级支持实时透传本地附件，请提醒机主更新客户端或改用共享文件夹' });
            return true;
          }

          if ((Number(attMeta.size) || 0) <= MAX_ATTACHMENT_CACHE_ENTRY_BYTES) {
            startCoalescedAttachmentPull({
              sr,
              roomId,
              attId,
              attMeta,
              initialWaiter: {
                res,
                isImg,
                name: attMeta.name || 'attachment',
                mime: attMeta.mime || 'application/octet-stream',
              },
            });
            return true;
          }

          const transferId = uid('xfer');
          const timer = setTimeout(() => {
            const pt = pendingTransfers.get(transferId);
            if (pt && !pt.resolved) {
              pendingTransfers.delete(transferId);
              if (!res.headersSent) {
                json(res, 504, { ok: false, error: '等待机主推送附件超时' });
              } else {
                try { res.destroy(); } catch {}
              }
            }
          }, 25000);

          pendingTransfers.set(transferId, {
            transferId,
            artifactId: attId,
            attachmentId: attId,
            roomId,
            hostUserId: sr.hostUserId,
            name: attMeta.name || 'attachment',
            mime: attMeta.mime || 'application/octet-stream',
            disposition: isImg ? 'inline' : 'attachment',
            cacheControl: 'private, max-age=86400, immutable',
            expectedSize: Number(attMeta.size) || 0,
            downloadRes: res,
            resolved: false,
            timer,
          });

          res.on('close', () => {
            const pt = pendingTransfers.get(transferId);
            if (pt && !pt.resolved) {
              clearTimeout(pt.timer);
              pendingTransfers.delete(transferId);
            }
          });

          const pushed = pushToHost(sr.hostUserId, 'pull-attachment', {
            transferId,
            roomId,
            attachmentId: attId,
            name: attMeta.name || '',
            maxBytes: maxArtifactBytes,
          });
          if (!pushed) {
            clearTimeout(timer);
            pendingTransfers.delete(transferId);
            json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '无法触达机主执行机，请确认机主客户端在线' });
          }
          return true;
        }
        if (!/^ra_[a-f0-9]{24}$/.test(attId)) {
          json(res, 404, { ok: false, error: '中继附件不存在或编号无效' });
          return true;
        }
        const rec = state.commandAttachments?.[attId];
        if (!rec || String(rec.roomId || '') !== roomId) {
          json(res, 404, { ok: false, error: '中继附件不存在或不属于该协作室' });
          return true;
        }
        const safeRoot = path.resolve(commandAttachmentsRoot);
        const filePath = path.resolve(commandAttachmentsRoot, attId);
        const rel = path.relative(safeRoot, filePath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(filePath)) {
          json(res, 404, { ok: false, error: '中继附件文件已被清理或不存在' });
          return true;
        }
        const safeName = encodeURIComponent(rec.name || 'attachment').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        const disp = String(rec.mime || '').startsWith('image/') ? 'inline' : 'attachment';
        res.writeHead(200, {
          'content-type': rec.mime || 'application/octet-stream',
          'content-length': fs.statSync(filePath).size,
          'content-disposition': `${disp}; filename*=UTF-8''${safeName}`,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, max-age=300',
        });
        fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
        return true;
      }

      if (action === 'command' && req.method === 'POST') {
        const input = await body(req, MAX_CMD_ATTACHMENT_BODY_BYTES);
        const prompt = String(input?.prompt || '').trim();
        const rawAtts = Array.isArray(input?.attachments) ? input.attachments : [];
        const effectivePrompt = prompt || (rawAtts.length ? '请查看并处理我发送的附件。' : '');
        if (!effectivePrompt || effectivePrompt.length > 20000) {
          json(res, 400, { ok: false, error: '指令不能为空且不超过 20000 字' });
          return true;
        }
        if (sr.pauseCoCommanders && access.role !== 'owner') {
          json(res, 403, { ok: false, error: '机主已暂停接收副指挥派活' });
          return true;
        }
        if (access.collaborator && access.collaborator.status === 'paused') {
          json(res, 403, { ok: false, error: '你的副指挥派活权限已被机主暂停' });
          return true;
        }
        let stored;
        try {
          stored = storeRelayCommandAttachments(roomId, input?.attachments);
        } catch (err) {
          json(res, 400, { ok: false, error: err?.message || '附件处理失败' });
          return true;
        }

        const hostSupportsAttachments = Boolean(hostCapabilities.get(String(sr.hostUserId || ''))?.attachments);
        const pubAttachments = stored.metaList.map(({ id, name, mime, size, ext }) => ({ id, name, mime, size, ext, relay: true }));
        let wirePrompt = effectivePrompt;
        let attachmentsInlinedText = false;
        let hostNeedsUpdateForBinary = false;

        if (!hostSupportsAttachments && stored.inlineTextParts.length > 0) {
          const blocks = stored.inlineTextParts.map((part) => (
            `\n\n---\n📎 副指挥随指令附带文档「${part.name}」（${part.size} B）：\n\`\`\`\n${part.text}\n\`\`\``
          )).join('');
          wirePrompt = `${wirePrompt}${blocks}`;
          attachmentsInlinedText = true;
        }
        if (!hostSupportsAttachments && stored.hasBinaryOrImage) {
          wirePrompt += `\n\n（注：副指挥同时选择了附件「${stored.binaryNames.join('、')}」，因机主客户端暂未升级支持中继附件拉取，请更新客户端或改用共享文件夹传递图片/大文件。）`;
          hostNeedsUpdateForBinary = true;
        }

        const cmd = {
          id: uid('cmd'),
          roomId,
          userId: uidStr,
          displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
          role: access.role,
          viaGroupId: access.viaGroupId || '',
          prompt: wirePrompt,
          ...(input?.forceFullWorkflow === true ? { forceFullWorkflow: true } : {}),
          ...(pubAttachments.length ? { attachments: pubAttachments } : {}),
          ...(attachmentsInlinedText ? { attachmentsInlinedText: true } : {}),
          contract: input?.contract || null,
          discussionBrief: input?.discussionBrief || null,
          createdAt: Date.now(),
        };
        refreshHostOnlineState(sr);
        const delivered = sr.hostOnline && pushToHost(sr.hostUserId, 'co-command', cmd);
        if (!delivered) {
          sr.queuedCommands ||= [];
          sr.queuedCommands.push(cmd);
          if (sr.queuedCommands.length > 50) sr.queuedCommands.shift();
          sr.stateRev = (Number(sr.stateRev) || 0) + 1;
          sr.controlRev = (Number(sr.controlRev) || 0) + 1;
          save();
          json(res, 202, { ok: true, queuedOffline: true, command: cmd, attachmentsInlinedText, hostNeedsUpdateForBinary });
          return true;
        }
        json(res, 202, { ok: true, queuedOffline: false, command: cmd, attachmentsInlinedText, hostNeedsUpdateForBinary });
        return true;
      }

      if (action === 'control' && req.method === 'POST') {
        const input = await body(req, 16 * 1024);
        const act = String(input?.action || '').trim();
        if (!['pause', 'stop', 'resume', 'discard-pause', 'retry-task', 'set-permission', 'set-mode'].includes(act)) {
          json(res, 400, { ok: false, error: `不支持的控制操作: ${act}` });
          return true;
        }
        if ((act === 'set-permission' || act === 'set-mode') && access.role !== 'owner') {
          json(res, 403, { ok: false, code: 'OWNER_ONLY', error: '只有机主可以修改协作室配置' });
          return true;
        }
        if (sr.pauseCoCommanders && access.role !== 'owner') {
          json(res, 403, { ok: false, error: '机主已暂停接收副指挥操作' });
          return true;
        }
        if (access.collaborator && access.collaborator.status === 'paused' && access.role !== 'owner') {
          json(res, 403, { ok: false, error: '你的副指挥权限已被机主暂停' });
          return true;
        }
        refreshHostOnlineState(sr);
        if (!sr.hostOnline || !hasHostStream(sr.hostUserId)) {
          json(res, 503, { ok: false, error: '机主当前离线，无法远程控制工作流' });
          return true;
        }
        try {
          const rpcPayload = {
            roomId,
            action: act,
            userId: uidStr,
            displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
            role: access.role,
            viaGroupId: access.viaGroupId || '',
            ...(act === 'retry-task' && input?.taskId !== undefined ? { taskId: String(input.taskId || '').trim() } : {}),
            ...(act === 'set-permission' && input?.permissionMode !== undefined ? { permissionMode: String(input.permissionMode || '').trim() } : {}),
            ...(act === 'set-mode' && input?.mode !== undefined ? { mode: String(input.mode || '').trim() } : {}),
          };
          const result = await callHostRpc(sr.hostUserId, 'co-control', rpcPayload, 15000);
          if (sr.snapshot && result && typeof result === 'object') {
            if (act === 'pause') {
              sr.snapshot.running = false;
              if (result.pausedRun !== undefined) sr.snapshot.pausedRun = result.pausedRun;
            } else if (act === 'stop') {
              sr.snapshot.running = false;
              sr.snapshot.pausedRun = null;
              if (sr.snapshot.supervisorState && /已暂停/.test(String(sr.snapshot.supervisorState.stage || ''))) {
                sr.snapshot.supervisorState = null;
              }
            } else if (act === 'discard-pause') {
              sr.snapshot.pausedRun = null;
              if (sr.snapshot.supervisorState && /已暂停/.test(String(sr.snapshot.supervisorState.stage || ''))) {
                sr.snapshot.supervisorState = null;
              }
            } else if (act === 'resume') {
              sr.snapshot.running = true;
              sr.snapshot.pausedRun = null;
              if (sr.snapshot.supervisorState && /已暂停/.test(String(sr.snapshot.supervisorState.stage || ''))) {
                sr.snapshot.supervisorState = {
                  ...sr.snapshot.supervisorState,
                  active: true,
                  running: true,
                  stage: '正在从断点续跑…',
                  summary: '已恢复执行…',
                  updatedAt: Date.now(),
                };
              }
            } else if (act === 'retry-task') {
              sr.snapshot.running = true;
            } else if (act === 'set-permission' && result.permissionMode) {
              sr.snapshot.permissionMode = result.permissionMode;
            } else if (act === 'set-mode' && result.mode) {
              sr.snapshot.mode = result.mode;
            }
            sr.stateRev = (Number(sr.stateRev) || 0) + 1;
            sr.controlRev = (Number(sr.controlRev) || 0) + 1;
            saveDeferred();
          }
          json(res, 200, result || { ok: true });
        } catch (err) {
          const msg = err?.message || '远程控制失败';
          const status = ([400, 403, 404, 409, 413, 500, 501, 503].includes(Number(err?.status))
            ? Number(err.status)
            : (err?.code === 'AGY_OWNER_ONLY' || err?.code === 'OWNER_ONLY' || err?.code === 'READONLY_FORBIDDEN' || /Antigravity \(agy-cli\).*禁止由好友|权限|暂停接收|移除/.test(msg)
              ? 403
              : (/没有可续跑|不支持|不存在|无效/.test(msg) ? 400 : (/运行中|冲突/.test(msg) ? 409 : 502))));
          json(res, status, { ok: false, error: msg, ...(err?.code ? { code: err.code } : {}) });
        }
        return true;
      }

      if (action === 'queue' && req.method === 'POST') {
        const input = await body(req, 1024 * 1024 + 8192);
        const queueId = String(input?.queueId || '').trim();
        const op = String(input?.op || '').trim();
        if (!queueId || !['cancel', 'edit', 'promote'].includes(op)) {
          json(res, 400, { ok: false, error: `不支持的队列操作: ${op || '空'}` });
          return true;
        }
        let cleanPrompt = '';
        if (op === 'edit') {
          cleanPrompt = String(input?.prompt || '').trim();
          if (!cleanPrompt || cleanPrompt.length > 1024 * 1024) {
            json(res, 400, { ok: false, error: '待办内容不能为空且不能超过 1MB' });
            return true;
          }
        }
        refreshHostOnlineState(sr);
        if (sr.hostOnline && hasHostStream(sr.hostUserId)) {
          try {
            const result = await callHostRpc(
              sr.hostUserId,
              'co-control',
              {
                roomId,
                action: `queue-${op}`,
                queueId,
                ...(op === 'edit' ? { prompt: cleanPrompt } : {}),
                userId: uidStr,
                displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
                role: access.role,
                viaGroupId: access.viaGroupId || '',
              },
              15000,
            );
            const nextQueue = Array.isArray(result?.commandQueue) ? result.commandQueue : (sr.queuedCommands || []);
            sr.queuedCommands = nextQueue;
            if (sr.snapshot && typeof sr.snapshot === 'object') {
              sr.snapshot.commandQueue = nextQueue;
            }
            sr.stateRev = (Number(sr.stateRev) || 0) + 1;
            sr.controlRev = (Number(sr.controlRev) || 0) + 1;
            saveDeferred();
            json(res, 200, { ...(result && typeof result === 'object' ? result : {}), ok: true, commandQueue: nextQueue });
          } catch (err) {
            const msg = err?.message || '远程队列操作失败';
            if (/不支持的控制操作|未实现 co-control/.test(msg)) {
              json(res, 409, {
                ok: false,
                code: 'HOST_UPGRADE_REQUIRED',
                error: '机主桌面端尚未升级到最新版，暂不支持远程取消/编辑已进入机主队列的待办（提醒机主更新即可使用）',
              });
            } else {
              const status = /只能|只有|无权|暂停/.test(msg) ? 403 : (/不存在|已开始执行/.test(msg) ? 404 : (/不能为空|超过/.test(msg) ? 400 : 502));
              json(res, status, { ok: false, error: msg });
            }
          }
          return true;
        }

        sr.queuedCommands ||= [];
        const idx = sr.queuedCommands.findIndex((q) => q && q.id === queueId);
        if (idx < 0) {
          json(res, 404, { ok: false, error: '离线待办项不存在或已同步到机主电脑，请等机主上线后操作' });
          return true;
        }
        const item = sr.queuedCommands[idx];
        const isHost = access.role === 'owner';
        if (op === 'promote') {
          if (!isHost) {
            json(res, 403, { ok: false, error: '只有机主可以插队调整优先级' });
            return true;
          }
          sr.queuedCommands.splice(idx, 1);
          sr.queuedCommands.unshift(item);
        } else {
          if (!isHost && String(item.userId || '') !== uidStr) {
            json(res, 403, { ok: false, error: '只能取消或编辑自己提交的待办消息' });
            return true;
          }
          if (op === 'cancel') {
            sr.queuedCommands.splice(idx, 1);
          } else if (op === 'edit') {
            item.prompt = cleanPrompt;
            item.editedAt = Date.now();
          }
        }
        if (sr.snapshot && typeof sr.snapshot === 'object') {
          sr.snapshot.commandQueue = sr.queuedCommands;
        }
        sr.stateRev = (Number(sr.stateRev) || 0) + 1;
        sr.controlRev = (Number(sr.controlRev) || 0) + 1;
        save();
        json(res, 200, { ok: true, commandQueue: sr.queuedCommands });
        return true;
      }

      if (action === 'workspace-upload' && req.method === 'POST') {
        const uploadLimit = Math.max(1024, Math.min(maxArtifactBytes, Number(maxWorkspaceUploadBytes) || DEFAULT_MAX_WORKSPACE_UPLOAD_BYTES));
        const ctype = String(req.headers?.['content-type'] || '').toLowerCase();
        const isJsonUpload = ctype.includes('application/json');
        let fileName = '';
        let targetDir = '';
        let relPath = '';
        let overwrite = false;
        let mime = 'application/octet-stream';
        let note = '';
        let rawBuffer = null;
        let expectedSize = 0;

        if (isJsonUpload) {
          let input;
          try {
            input = await body(req, Math.ceil(uploadLimit * 1.4) + 65536);
          } catch (err) {
            const tooBig = /too large|超过|limit/i.test(String(err?.message || ''));
            json(res, tooBig ? 413 : 400, { ok: false, code: tooBig ? 'FILE_TOO_LARGE' : 'BAD_REQUEST', error: tooBig ? `文件超出单次上传上限（${Math.round(uploadLimit / 1024 / 1024)}MB）` : (err?.message || '请求体解析失败') });
            return true;
          }
          fileName = String(input?.fileName || input?.name || '').trim();
          targetDir = String(input?.targetDir || input?.folder || input?.dir || '').trim();
          relPath = String(input?.relPath || input?.path || '').trim();
          overwrite = input?.overwrite === true;
          mime = String(input?.mime || 'application/octet-stream').trim().slice(0, 120) || 'application/octet-stream';
          note = String(input?.note || '').trim().slice(0, 300);
          const b64Raw = String(input?.contentBase64 ?? input?.data ?? '');
          const b64Clean = b64Raw.includes(',') && /^data:/i.test(b64Raw) ? b64Raw.slice(b64Raw.indexOf(',') + 1) : b64Raw;
          rawBuffer = Buffer.from(b64Clean, 'base64');
          expectedSize = rawBuffer.length;
        } else {
          const readHdr = (k) => {
            const raw = String(req.headers?.[k] || '').trim();
            if (!raw) return '';
            try { return decodeURIComponent(raw); } catch { return raw; }
          };
          fileName = readHdr('x-upload-name') || readHdr('x-file-name') || readHdr('x-artifact-name');
          targetDir = readHdr('x-upload-dir') || readHdr('x-target-dir') || readHdr('x-upload-folder');
          relPath = readHdr('x-upload-path') || readHdr('x-rel-path');
          const owRaw = readHdr('x-upload-overwrite').toLowerCase();
          overwrite = owRaw === '1' || owRaw === 'true';
          note = readHdr('x-upload-note').slice(0, 300);
          mime = String(ctype.split(';')[0] || 'application/octet-stream').trim().slice(0, 120) || 'application/octet-stream';
          const cl = Number(req.headers?.['content-length']);
          if (Number.isFinite(cl) && cl >= 0) expectedSize = cl;
        }

        const drainReq = () => {
          if (!isJsonUpload && !req.readableEnded && !req.destroyed) {
            try { req.resume(); } catch {}
          }
        };

        const pathCheck = validateWorkspaceUploadRelPath({ targetDir, fileName, relPath });
        if (!pathCheck.ok) {
          drainReq();
          json(res, pathCheck.status || 400, { ok: false, code: pathCheck.code, error: pathCheck.error });
          return true;
        }

        const relayRoomView = buildRelayRoomView(sr);
        const authCheck = canCoCommanderUploadToWorkspace(relayRoomView, uidStr, {
          isHost: access.role === 'owner',
          viaGroupAuthorized: Boolean(access.viaGroupId),
        });
        if (!authCheck.allowed) {
          drainReq();
          json(res, authCheck.status || 403, { ok: false, code: authCheck.code, error: authCheck.error });
          return true;
        }

        if (expectedSize > uploadLimit) {
          drainReq();
          json(res, 413, { ok: false, code: 'FILE_TOO_LARGE', error: `文件超出工作区上传上限（最大 ${Math.round(uploadLimit / 1024 / 1024)}MB）` });
          return true;
        }

        refreshHostOnlineState(sr);
        if (!sr.hostOnline || !hasHostStream(sr.hostUserId)) {
          drainReq();
          json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '机主当前离线，无法将文件上传到机主工作区' });
          return true;
        }
        if (!hostCapabilities.get(String(sr.hostUserId || ''))?.workspaceUpload) {
          drainReq();
          json(res, 501, { ok: false, code: 'HOST_NEEDS_UPDATE', error: '机主客户端暂未升级支持工作区文件上传，请提醒机主更新客户端' });
          return true;
        }
        if (pendingWorkspaceUploads.size >= 32) {
          drainReq();
          json(res, 429, { ok: false, code: 'TOO_MANY_UPLOADS', error: '当前并发上传过多，请稍后重试' });
          return true;
        }

        if (!isJsonUpload) {
          try { req.pause(); } catch {}
        }

        const uploadId = uid('wup');
        let resolveDone;
        const donePromise = new Promise((rsl) => { resolveDone = rsl; });
        const settleUpload = (outcome) => {
          const cur = pendingWorkspaceUploads.get(uploadId);
          if (!cur || cur.resolved) return;
          cur.resolved = true;
          clearTimeout(cur.timer);
          pendingWorkspaceUploads.delete(uploadId);
          if (!cur.hostConnected) drainReq();
          resolveDone(outcome);
        };

        const timer = setTimeout(() => {
          settleUpload({
            status: 504,
            body: { ok: false, code: 'HOST_UPLOAD_TIMEOUT', error: '等待机主接收工作区文件超时' },
          });
        }, 25000);
        timer.unref?.();

        const pwu = {
          uploadId,
          roomId,
          hostUserId: sr.hostUserId,
          requesterId: uidStr,
          requesterName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
          role: access.role,
          viaGroupId: access.viaGroupId || '',
          fileName: pathCheck.fileName,
          targetDir: pathCheck.dirSegments.join('/'),
          relPath: pathCheck.relPath,
          overwrite,
          mime,
          note,
          expectedSize,
          maxBytes: uploadLimit,
          req: isJsonUpload ? null : req,
          rawBuffer,
          hostConnected: false,
          streamError: null,
          resolved: false,
          timer,
          settleUpload,
        };
        pendingWorkspaceUploads.set(uploadId, pwu);

        const onClientAborted = () => {
          if (!pwu.resolved && !pwu.hostConnected) {
            settleUpload({
              status: 499,
              body: { ok: false, code: 'CLIENT_ABORTED', error: '上传连接已中断' },
            });
          }
        };
        req.on('aborted', onClientAborted);

        const pushed = pushToHost(sr.hostUserId, 'push-workspace-upload', {
          uploadId,
          roomId,
          userId: uidStr,
          displayName: pwu.requesterName,
          role: access.role,
          viaGroupId: access.viaGroupId || '',
          fileName: pwu.fileName,
          targetDir: pwu.targetDir,
          relPath: pwu.relPath,
          overwrite,
          mime,
          note,
          expectedSize,
          maxBytes: uploadLimit,
        });
        if (!pushed) {
          settleUpload({
            status: 503,
            body: { ok: false, code: 'HOST_OFFLINE', error: '无法触达机主执行机，请确认机主客户端在线' },
          });
        }

        const outcome = await donePromise;
        req.off?.('aborted', onClientAborted);
        if (!res.headersSent && !res.writableEnded) {
          json(res, outcome.status || 500, outcome.body || { ok: false, error: '上传失败' });
        }
        return true;
      }

      if (action === 'workspace-files' && req.method === 'GET') {
        const dir = String(url.searchParams.get('dir') || '');
        const dirCheck = validateWorkspaceBrowseDir(dir);
        if (!dirCheck.ok) {
          json(res, dirCheck.status || 400, { ok: false, code: dirCheck.code, error: dirCheck.error });
          return true;
        }
        const authCheck = canCoCommanderReadWorkspace(buildRelayRoomView(sr), uidStr, {
          isHost: access.role === 'owner',
          viaGroupAuthorized: Boolean(access.viaGroupId),
        });
        if (!authCheck.allowed) {
          json(res, authCheck.status || 403, { ok: false, code: authCheck.code, error: authCheck.error });
          return true;
        }
        refreshHostOnlineState(sr);
        if (!sr.hostOnline || !hasHostStream(sr.hostUserId)) {
          json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '机主当前离线，无法浏览机主工作区目录' });
          return true;
        }
        if (!hostCapabilities.get(String(sr.hostUserId || ''))?.workspaceFiles) {
          json(res, 501, { ok: false, code: 'HOST_NEEDS_UPDATE', error: '机主客户端暂未升级支持工作区文件浏览，请提醒机主更新客户端' });
          return true;
        }
        try {
          const result = await callHostRpc(
            sr.hostUserId,
            'workspace-list',
            {
              roomId,
              dir: dirCheck.relDir,
              userId: uidStr,
              displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
              role: access.role,
              viaGroupId: access.viaGroupId || '',
            },
            15000,
          );
          json(res, 200, result || { ok: true, dir: dirCheck.relDir, entries: [] });
        } catch (err) {
          const status = [400, 403, 404, 409, 413, 500].includes(Number(err?.status)) ? Number(err.status) : 502;
          json(res, status, {
            ok: false,
            ...(err?.code ? { code: err.code } : {}),
            error: err?.message || '读取机主工作区目录失败',
          });
        }
        return true;
      }

      if (action === 'workspace-file' && req.method === 'GET') {
        const relPath = String(url.searchParams.get('path') || '');
        const mode = url.searchParams.get('mode') === 'preview' ? 'preview' : 'download';
        const inline = url.searchParams.get('inline') === '1';
        const pathCheck = validateWorkspaceUploadRelPath({ relPath });
        if (!pathCheck.ok) {
          json(res, pathCheck.status || 400, { ok: false, code: pathCheck.code, error: pathCheck.error });
          return true;
        }
        const authCheck = canCoCommanderReadWorkspace(buildRelayRoomView(sr), uidStr, {
          isHost: access.role === 'owner',
          viaGroupAuthorized: Boolean(access.viaGroupId),
        });
        if (!authCheck.allowed) {
          json(res, authCheck.status || 403, { ok: false, code: authCheck.code, error: authCheck.error });
          return true;
        }
        refreshHostOnlineState(sr);
        if (!sr.hostOnline || !hasHostStream(sr.hostUserId)) {
          json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '机主当前离线，无法读取机主工作区文件' });
          return true;
        }
        if (!hostCapabilities.get(String(sr.hostUserId || ''))?.workspaceFiles) {
          json(res, 501, { ok: false, code: 'HOST_NEEDS_UPDATE', error: '机主客户端暂未升级支持工作区文件读取，请提醒机主更新客户端' });
          return true;
        }

        if (mode === 'preview') {
          try {
            const result = await callHostRpc(
              sr.hostUserId,
              'workspace-read-preview',
              {
                roomId,
                relPath: pathCheck.relPath,
                userId: uidStr,
                displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
                role: access.role,
                viaGroupId: access.viaGroupId || '',
              },
              20000,
            );
            json(res, 200, result || { ok: true });
          } catch (err) {
            const status = [400, 403, 404, 409, 413, 500].includes(Number(err?.status)) ? Number(err.status) : 502;
            json(res, status, {
              ok: false,
              ...(err?.code ? { code: err.code } : {}),
              error: err?.message || '预览机主工作区文件失败',
            });
          }
          return true;
        }

        if (pendingTransfers.size >= 64) {
          json(res, 429, { ok: false, error: '当前并发拉取文件过多，请稍后重试' });
          return true;
        }

        const transferId = uid('xfer');
        const timer = setTimeout(() => {
          const pt = pendingTransfers.get(transferId);
          if (pt && !pt.resolved) {
            pendingTransfers.delete(transferId);
            if (!res.headersSent) {
              json(res, 504, { ok: false, error: '等待机主推送工作区文件超时' });
            } else {
              try { res.destroy(); } catch {}
            }
          }
        }, 25000);
        timer.unref?.();

        pendingTransfers.set(transferId, {
          transferId,
          artifactId: pathCheck.relPath,
          roomId,
          hostUserId: sr.hostUserId,
          name: pathCheck.fileName,
          mime: 'application/octet-stream',
          disposition: inline ? 'inline' : 'attachment',
          cacheControl: 'private, no-store',
          allowHostMimeOverride: true,
          expectedSize: 0,
          downloadRes: res,
          resolved: false,
          timer,
        });

        res.on('close', () => {
          const pt = pendingTransfers.get(transferId);
          if (pt && !pt.resolved) {
            clearTimeout(pt.timer);
            pendingTransfers.delete(transferId);
          }
        });

        const pushed = pushToHost(sr.hostUserId, 'pull-workspace-file', {
          transferId,
          roomId,
          relPath: pathCheck.relPath,
          userId: uidStr,
          displayName: getUserDisplayName(uidStr, access.collaborator?.displayName || uidStr),
          role: access.role,
          viaGroupId: access.viaGroupId || '',
          maxBytes: maxArtifactBytes,
        });
        if (!pushed) {
          clearTimeout(timer);
          pendingTransfers.delete(transferId);
          json(res, 503, { ok: false, code: 'HOST_OFFLINE', error: '无法触达机主执行机，请确认机主客户端在线' });
        }
        return true;
      }
    }

    // 机主端按需流式拉取副指挥工作区上传流（内存直通，绝不在中继落盘）
    const wsUploadStreamMatch = route.match(/^\/api\/collab-relay\/workspace-uploads\/([^/]+)\/stream$/);
    if (wsUploadStreamMatch && req.method === 'GET') {
      const uploadId = decodeURIComponent(wsUploadStreamMatch[1]);
      const pwu = pendingWorkspaceUploads.get(uploadId);
      if (!pwu || pwu.resolved) {
        json(res, 404, { ok: false, error: '上传任务不存在或已结束' });
        return true;
      }
      if (String(pwu.hostUserId) !== uidStr) {
        json(res, 403, { ok: false, error: '只有对应机主可以拉取该上传流' });
        return true;
      }
      if (pwu.hostConnected) {
        json(res, 409, { ok: false, error: '该上传流已被拉取' });
        return true;
      }
      pwu.hostConnected = true;
      clearTimeout(pwu.timer);
      pwu.timer = setTimeout(() => {
        pwu.settleUpload({
          status: 504,
          body: { ok: false, code: 'HOST_UPLOAD_TIMEOUT', error: '机主接收工作区文件流超时' },
        });
      }, 120000);
      pwu.timer.unref?.();

      const headers = {
        'content-type': 'application/octet-stream',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      };
      if (pwu.rawBuffer) {
        headers['content-length'] = pwu.rawBuffer.length;
      }
      res.writeHead(200, headers);
      const source = pwu.rawBuffer ? Readable.from([pwu.rawBuffer]) : pwu.req;
      const limiter = createRateLimitByteGuardTransform({
        maxBytes: pwu.maxBytes,
        rateBytesPerSec,
      });
      try {
        await pipeline(source, limiter, res);
      } catch (err) {
        const errMsg = String(err?.message || '上传流转发失败');
        const tooBig = /上限|too large/i.test(errMsg);
        pwu.streamError = {
          status: tooBig ? 413 : 502,
          code: tooBig ? 'FILE_TOO_LARGE' : 'STREAM_ERROR',
          error: errMsg,
        };
        try { res.destroy(err); } catch {}
        pwu.settleUpload({
          status: pwu.streamError.status,
          body: { ok: false, code: pwu.streamError.code, error: pwu.streamError.error },
        });
      }
      return true;
    }

    // 机主端上报工作区上传最终结果（含鉴权拒绝、路径拦截、覆盖冲突或成功回执）
    const wsUploadCompleteMatch = route.match(/^\/api\/collab-relay\/workspace-uploads\/([^/]+)\/complete$/);
    if (wsUploadCompleteMatch && req.method === 'POST') {
      const uploadId = decodeURIComponent(wsUploadCompleteMatch[1]);
      const pwu = pendingWorkspaceUploads.get(uploadId);
      if (!pwu || pwu.resolved) {
        json(res, 200, { ok: true, alreadySettled: true });
        return true;
      }
      if (String(pwu.hostUserId) !== uidStr) {
        json(res, 403, { ok: false, error: '上传回执身份不匹配' });
        return true;
      }
      const input = await body(req, 64 * 1024);
      if (pwu.streamError) {
        pwu.settleUpload({
          status: pwu.streamError.status,
          body: { ok: false, code: pwu.streamError.code, error: pwu.streamError.error },
        });
      } else if (input?.ok === true) {
        pwu.settleUpload({
          status: Number(input.status) || 201,
          body: { ok: true, file: input.file || null },
        });
      } else {
        const status = Number(input?.status);
        const safeStatus = [400, 403, 404, 409, 413, 500, 502, 503].includes(status) ? status : 400;
        pwu.settleUpload({
          status: safeStatus,
          body: {
            ok: false,
            ...(input?.code ? { code: String(input.code) } : {}),
            error: String(input?.error || '机主拒绝或写入工作区文件失败'),
          },
        });
      }
      json(res, 200, { ok: true });
      return true;
    }

    // 机主响应中继轻量 RPC（pull-summary / lead-sync-ask）
    const rpcReplyMatch = route.match(/^\/api\/collab-relay\/rpc\/([^/]+)\/reply$/);
    if (rpcReplyMatch && req.method === 'POST') {
      const rpcId = decodeURIComponent(rpcReplyMatch[1]);
      const rec = pendingRpcs.get(rpcId);
      if (!rec) {
        json(res, 404, { ok: false, error: 'RPC 已超时或不存在' });
        return true;
      }
      if (String(rec.hostUserId) !== uidStr) {
        json(res, 403, { ok: false, error: 'RPC 身份不匹配' });
        return true;
      }
      const input = await body(req, 8 * 1024 * 1024);
      clearTimeout(rec.timer);
      pendingRpcs.delete(rpcId);
      if (input?.ok === false) {
        const rpcErr = new Error(input?.error || '机主执行失败');
        if (input?.status) rpcErr.status = Number(input.status) || 0;
        if (input?.code) rpcErr.code = String(input.code || '');
        rec.reject(rpcErr);
      } else {
        rec.resolve(input?.result ?? input);
      }
      json(res, 200, { ok: true });
      return true;
    }

    // 跨机协作组 CRUD + 工作流挂载 + 跨机双主控对表 + 公共产物区 + 共享仓库
    if (route === '/api/collab-relay/groups' && req.method === 'GET') {
      const list = Object.values(state.sharedGroups)
        .filter((g) => isGroupMember(g, uidStr))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map((g) => sanitizeRelayGroup(g, Date.now(), uidStr, { summaryOnly: true }));
      json(res, 200, { ok: true, viewerUserId: uidStr, groups: list });
      return true;
    }

    if (route === '/api/collab-relay/groups' && req.method === 'POST') {
      const input = await body(req, 64 * 1024);
      const name = String(input?.name || '').trim().slice(0, 80);
      if (!name) {
        json(res, 400, { ok: false, error: '协作组名称不能为空' });
        return true;
      }
      const gid = String(input?.id || uid('grp'));
      const existingGroup = state.sharedGroups[gid];
      if (existingGroup && String(existingGroup.ownerId) !== uidStr) {
        json(res, 403, { ok: false, error: '无权覆盖他人创建的跨机协作组' });
        return true;
      }
      const g = existingGroup || {
        id: gid,
        name,
        description: String(input?.description || '').trim().slice(0, 400),
        ownerId: uidStr,
        ownerName: getUserDisplayName(uidStr, uidStr),
        members: [{ userId: uidStr, displayName: getUserDisplayName(uidStr, uidStr), role: 'commander', status: 'active', joinedAt: Date.now() }],
        workflows: [],
        sharedRepo: null,
        sharedArtifacts: [],
        contracts: [],
        leadSyncSessions: [],
        discussionSessions: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      g.name = name;
      if (typeof input?.description === 'string') g.description = input.description.trim().slice(0, 400);
      if (input?.sharedRepo !== undefined) {
        if (!input.sharedRepo || !String(input.sharedRepo?.remoteUrl || '').trim()) {
          g.sharedRepo = null;
        } else {
          try {
            const cleanRepo = validateSharedRepoConfig(input.sharedRepo);
            g.sharedRepo = { ...cleanRepo, updatedBy: uidStr, updatedAt: Date.now() };
          } catch (err) {
            json(res, err.status || 400, { ok: false, error: err.message });
            return true;
          }
        }
      }
      g.updatedAt = Date.now();
      g.workflows ||= [];
      for (const wf of Array.isArray(input?.workflows) ? input.workflows : []) {
        if (wf && wf.roomId) {
          const roomIdStr = String(wf.roomId);
          const hostId = String(wf.hostUserId || uidStr);
          const hostName = getUserDisplayName(hostId, wf.hostName || '');
          const existWf = g.workflows.find((item) => item && item.roomId === roomIdStr);
          if (existWf) {
            existWf.label = String(wf.label || existWf.label || '工作流').slice(0, 80);
            if (typeof wf.roleSummary === 'string') existWf.roleSummary = wf.roleSummary.slice(0, 240);
            if (wf.mode) existWf.mode = String(wf.mode);
            if (hostName) existWf.hostName = hostName;
          } else {
            g.workflows.push({
              id: wf.id || uid('wf'),
              roomId: roomIdStr,
              label: String(wf.label || '工作流').slice(0, 80),
              roleSummary: String(wf.roleSummary || '').slice(0, 240),
              mode: String(wf.mode || 'orchestrated'),
              hostUserId: hostId,
              hostName,
              addedAt: Date.now(),
            });
          }
          if (!state.sharedRooms[roomIdStr]) {
            state.sharedRooms[roomIdStr] = {
              roomId: roomIdStr,
              name: String(wf.label || '工作流').slice(0, 80),
              groupId: gid,
              hostUserId: hostId,
              hostName,
              collaborators: [],
              queuedCommands: [],
              artifacts: [],
              events: [],
              latestSeq: 0,
              hostOnline: hasHostStream(hostId),
              lastHeartbeatAt: Date.now(),
            };
          } else if (!state.sharedRooms[roomIdStr].groupId) {
            state.sharedRooms[roomIdStr].groupId = gid;
          }
        }
      }
      state.sharedGroups[gid] = g;
      save();
      json(res, existingGroup ? 200 : 201, { ok: true, group: sanitizeRelayGroup(g, Date.now(), uidStr), updated: Boolean(existingGroup) });
      return true;
    }

    const relayGroupMatch = route.match(/^\/api\/collab-relay\/groups\/([^/]+)(?:\/(.+))?$/);
    if (relayGroupMatch) {
      const gid = decodeURIComponent(relayGroupMatch[1]);
      const sub = relayGroupMatch[2] || '';
      const g = state.sharedGroups[gid];
      if (!g || !isGroupMember(g, uidStr)) {
        json(res, 404, { ok: false, error: '跨机协作组不存在或无权限' });
        return true;
      }
      if (!sub && req.method === 'GET') {
        if (g.postWorkMerge?.status === 'negotiating' && hasHostStream(g.ownerId)) {
          try {
            const st = await callHostRpc(g.ownerId, 'post-work-merge-action', {
              action: 'status',
              groupId: gid,
              userId: uidStr,
            }, 8000);
            if (st?.postWorkMerge) {
              g.postWorkMerge = stripPostWorkMergeBinary(st.postWorkMerge);
              saveDeferred();
            }
          } catch { /* keep cached negotiating meta */ }
        }
        json(res, 200, { ok: true, viewerUserId: uidStr, group: sanitizeRelayGroup(g, Date.now(), uidStr) });
        return true;
      }
      if (sub === 'shared-repo' && req.method === 'PUT') {
        if (String(g.ownerId) !== uidStr) {
          json(res, 403, { ok: false, error: '只有协作组创建人可以配置共享 Git 仓库' });
          return true;
        }
        const input = await body(req, 32 * 1024);
        try {
          const cleanRepo = validateSharedRepoConfig(input || {});
          g.sharedRepo = cleanRepo.remoteUrl
            ? { ...cleanRepo, updatedBy: uidStr, updatedAt: Date.now() }
            : null;
          g.updatedAt = Date.now();
          save();
          json(res, 200, { ok: true, sharedRepo: g.sharedRepo, group: sanitizeRelayGroup(g, Date.now(), uidStr) });
        } catch (err) {
          json(res, err.status || 400, { ok: false, error: err.message });
        }
        return true;
      }
      if (sub === 'shared-repo/status' && req.method === 'GET') {
        const wfs = (Array.isArray(g.workflows) ? g.workflows : []).filter((wf) => wf && !wf.blocked);
        const results = await Promise.all(wfs.map(async (wf) => {
          const sr = state.sharedRooms[wf.roomId];
          const hostOnline = sr ? refreshHostOnlineState(sr) : hasHostStream(wf.hostUserId);
          if (!hostOnline || !hasHostStream(wf.hostUserId)) {
            return {
              roomId: wf.roomId,
              label: wf.label,
              hostUserId: wf.hostUserId,
              hostName: wf.hostName || getUserDisplayName(wf.hostUserId),
              hostOnline: false,
              status: null,
            };
          }
          try {
            const rpcRes = await callHostRpc(wf.hostUserId, 'git-repo-action', {
              action: 'status',
              groupId: gid,
              roomId: wf.roomId,
              sharedRepo: g.sharedRepo || null,
            }, 12000);
            return {
              roomId: wf.roomId,
              label: wf.label,
              hostUserId: wf.hostUserId,
              hostName: wf.hostName || getUserDisplayName(wf.hostUserId),
              hostOnline: true,
              status: rpcRes?.status || rpcRes || null,
            };
          } catch (err) {
            return {
              roomId: wf.roomId,
              label: wf.label,
              hostUserId: wf.hostUserId,
              hostName: wf.hostName || getUserDisplayName(wf.hostUserId),
              hostOnline: true,
              status: { isGitRepo: false, reason: err.message || '状态获取失败' },
            };
          }
        }));
        json(res, 200, { ok: true, sharedRepo: g.sharedRepo || null, workflows: results });
        return true;
      }
      if (sub === 'shared-repo/action' && req.method === 'POST') {
        const input = await body(req, 32 * 1024);
        const roomId = String(input?.roomId || '').trim();
        const action = String(input?.action || 'status').trim();
        const wf = (g.workflows || []).find((w) => w.roomId === roomId || w.id === roomId);
        if (!wf) {
          json(res, 404, { ok: false, error: '协作组内未找到该工作流' });
          return true;
        }
        if (wf.blocked) {
          json(res, 403, { ok: false, error: '该工作流已被组长屏蔽，请先取消屏蔽再操作' });
          return true;
        }
        if (action !== 'status' && String(wf.hostUserId) !== uidStr) {
          json(res, 403, { ok: false, error: '安全限制：只能操作自己电脑上的工作流 Git 仓库' });
          return true;
        }
        try {
          const result = await callHostRpc(wf.hostUserId, 'git-repo-action', {
            action,
            groupId: gid,
            roomId: wf.roomId,
            sharedRepo: g.sharedRepo || null,
            branch: input?.branch || '',
            commitMessage: input?.commitMessage || '',
            replaceRemote: Boolean(input?.replaceRemote),
            allowBaseBranchPush: Boolean(input?.allowBaseBranchPush),
          }, 45000);
          json(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          const msg = err?.message || 'Git 协同操作失败';
          const status = /安全拦截|安全限制/.test(msg) ? 403 : (/冲突|未提交|分叉|禁止直接|已指向/.test(msg) ? 409 : 400);
          json(res, status, { ok: false, error: msg });
        }
        return true;
      }
      if (sub === 'workflows' && req.method === 'POST') {
        const input = await body(req, 32 * 1024);
        const roomId = String(input?.roomId || '').trim();
        if (!roomId) {
          json(res, 400, { ok: false, error: '缺少工作流 roomId' });
          return true;
        }
        g.workflows ||= [];
        const hostId = String(input?.hostUserId || uidStr);
        const existing = g.workflows.find((w) => w.roomId === roomId);
        if (existing) {
          if (input?.label) existing.label = String(input.label).slice(0, 80);
          if (typeof input?.roleSummary === 'string') existing.roleSummary = input.roleSummary.slice(0, 240);
          existing.hostUserId = hostId;
          existing.hostName = getUserDisplayName(hostId, input?.hostName || existing.hostName);
        } else {
          g.workflows.push({
            id: uid('wf'),
            roomId,
            label: String(input?.label || '独立工作流').slice(0, 80),
            roleSummary: String(input?.roleSummary || '').slice(0, 240),
            mode: String(input?.mode || 'orchestrated'),
            hostUserId: hostId,
            hostName: getUserDisplayName(hostId, input?.hostName || hostId),
            addedAt: Date.now(),
          });
        }
        if (!state.sharedRooms[roomId]) {
          state.sharedRooms[roomId] = {
            roomId,
            name: String(input?.label || '独立工作流').slice(0, 80),
            groupId: gid,
            hostUserId: hostId,
            hostName: getUserDisplayName(hostId, input?.hostName || hostId),
            collaborators: [],
            queuedCommands: [],
            artifacts: [],
            events: [],
            latestSeq: 0,
            hostOnline: hasHostStream(hostId),
            lastHeartbeatAt: Date.now(),
          };
        } else {
          state.sharedRooms[roomId].groupId = gid;
        }
        g.updatedAt = Date.now();
        save();
        json(res, 200, { ok: true, group: sanitizeRelayGroup(g, Date.now(), uidStr) });
        return true;
      }
      if (sub === 'workflows' && req.method === 'DELETE') {
        let targetId = String(url.searchParams.get('id') || url.searchParams.get('roomId') || '').trim();
        if (!targetId && (req.headers?.['content-length'] || req.headers?.['transfer-encoding'])) {
          const input = await body(req, 8 * 1024).catch(() => ({}));
          targetId = String(input?.id || input?.roomId || '').trim();
        }
        if (!targetId) {
          json(res, 400, { ok: false, error: '缺少要移出的工作流编号' });
          return true;
        }
        const wf = (g.workflows || []).find((w) => w && (w.id === targetId || w.roomId === targetId));
        if (!wf) {
          json(res, 404, { ok: false, error: '协作组内未找到该工作流' });
          return true;
        }
        if (String(g.ownerId) !== uidStr && String(wf.hostUserId || '') !== uidStr) {
          json(res, 403, { ok: false, error: '只有协作组组长或该工作流机主可以移出工作流' });
          return true;
        }
        g.workflows = (g.workflows || []).filter((w) => w !== wf);
        if (state.sharedRooms[wf.roomId]?.groupId === gid) {
          state.sharedRooms[wf.roomId].groupId = '';
        }
        g.updatedAt = Date.now();
        save();
        json(res, 200, { ok: true, removedRoomId: wf.roomId, group: sanitizeRelayGroup(g, Date.now(), uidStr) });
        return true;
      }
      if (sub === 'workflows/block' && req.method === 'PUT') {
        if (String(g.ownerId) !== uidStr) {
          json(res, 403, { ok: false, error: '只有协作组组长可以屏蔽或恢复工作流' });
          return true;
        }
        const input = await body(req, 16 * 1024);
        const targetId = String(input?.roomId || input?.id || '').trim();
        if (!targetId) {
          json(res, 400, { ok: false, error: '缺少工作流编号' });
          return true;
        }
        const wf = (g.workflows || []).find((w) => w && (w.roomId === targetId || w.id === targetId));
        if (!wf) {
          json(res, 404, { ok: false, error: '协作组内未找到该工作流' });
          return true;
        }
        wf.blocked = Boolean(input?.blocked);
        wf.blockedAt = wf.blocked ? Date.now() : 0;
        wf.blockedBy = wf.blocked ? uidStr : '';
        g.updatedAt = Date.now();
        save();
        json(res, 200, { ok: true, roomId: wf.roomId, blocked: wf.blocked, group: sanitizeRelayGroup(g, Date.now(), uidStr) });
        return true;
      }
      if (sub === 'artifacts/upload' && req.method === 'POST') {
        const ctype = String(req.headers?.['content-type'] || '').toLowerCase();
        let fileName = '';
        let folderRaw = '';
        let kindRaw = 'bundle';
        let summaryRaw = '';
        let fromRoomId = '';
        let mime = 'application/octet-stream';
        let fileBuf;

        try {
          if (ctype.includes('application/json')) {
            const input = await body(req, 30 * 1024 * 1024);
            fileName = String(input?.name || '').trim();
            folderRaw = String(input?.folder || '').trim();
            kindRaw = String(input?.kind || 'bundle').trim();
            summaryRaw = String(input?.summary || '').trim();
            fromRoomId = String(input?.fromRoomId || '').trim();
            mime = String(input?.mime || 'application/octet-stream').slice(0, 120);
            const b64 = String(input?.contentBase64 || '').trim();
            if (!b64) {
              json(res, 400, { ok: false, error: '上传文件内容不能为空' });
              return true;
            }
            fileBuf = Buffer.from(b64, 'base64');
          } else {
            const hdr = (k) => {
              const raw = String(req.headers?.[k] || '').trim();
              if (!raw) return '';
              try { return decodeURIComponent(raw); } catch { return raw; }
            };
            fileName = hdr('x-artifact-name');
            folderRaw = hdr('x-artifact-folder');
            kindRaw = hdr('x-artifact-kind') || 'bundle';
            summaryRaw = hdr('x-artifact-summary');
            fromRoomId = hdr('x-artifact-room-id');
            mime = String(ctype.split(';')[0] || 'application/octet-stream').trim().slice(0, 120) || 'application/octet-stream';
            fileBuf = await readBoundedRawBody(req, DEFAULT_MAX_STORED_ARTIFACT_BYTES);
          }

          if (!fileBuf || !fileBuf.length) {
            json(res, 400, { ok: false, error: '上传文件内容不能为空' });
            return true;
          }
          if (fileBuf.length > DEFAULT_MAX_STORED_ARTIFACT_BYTES) {
            json(res, 413, { ok: false, error: '直接上传单文件上限为 20MB（更大文件请在工作区按需流式分享）' });
            return true;
          }
          const cleanName = sanitizeSharedFileName(fileName);
          const cleanFolder = sanitizeSharedFolder(folderRaw);
          if (isSensitivePath(cleanName) || isSensitivePath(cleanFolder)) {
            json(res, 403, { ok: false, error: '安全拦截：禁止上传敏感凭证或密钥文件' });
            return true;
          }

          const usedBytes = (g.sharedArtifacts || [])
            .filter((a) => a && a.storageMode === 'relay-stored')
            .reduce((sum, a) => sum + (Number(a.size) || 0), 0);
          if (usedBytes + fileBuf.length > DEFAULT_MAX_GROUP_STORED_BYTES) {
            json(res, 413, { ok: false, error: '本协作组共享文件夹已达 100MB 存储上限，请先清理旧文件后再上传' });
            return true;
          }

          const artId = uid('art');
          const groupDir = path.join(groupFilesRoot, gid);
          fs.mkdirSync(groupDir, { recursive: true });
          const storedName = `${artId}-${cleanName}`;
          const targetPath = path.join(groupDir, storedName);
          const relCheck = path.relative(path.resolve(groupDir), path.resolve(targetPath));
          if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
            json(res, 400, { ok: false, error: '共享文件存储路径越界' });
            return true;
          }
          const tmpPath = `${targetPath}.${process.pid}.tmp`;
          fs.writeFileSync(tmpPath, fileBuf);
          fs.renameSync(tmpPath, targetPath);

          const sha256 = crypto.createHash('sha256').update(fileBuf).digest('hex');
          const wf = fromRoomId ? (g.workflows || []).find((w) => w.roomId === fromRoomId) : null;
          const art = {
            id: artId,
            groupId: gid,
            fromRoomId,
            fromWorkflowLabel: wf?.label || '协作组共享文件夹',
            hostUserId: uidStr,
            hostName: getUserDisplayName(uidStr, uidStr),
            name: cleanName,
            folder: cleanFolder,
            relPath: (cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName).slice(0, 260),
            storedRelPath: storedName,
            storageMode: 'relay-stored',
            mime,
            size: fileBuf.length,
            sha256,
            kind: ['patch', 'doc', 'bundle', 'deliverable'].includes(kindRaw) ? kindRaw : 'bundle',
            summary: redactSecrets((summaryRaw || `共享文件夹上传（${Math.max(1, Math.ceil(fileBuf.length / 1024))} KB）`).slice(0, 400)),
            annotations: [],
            createdAt: Date.now(),
          };
          g.sharedArtifacts ||= [];
          g.sharedArtifacts.push(art);
          if (fromRoomId && state.sharedRooms[fromRoomId]) {
            const { storedRelPath: _ignored, ...pubForRoom } = art;
            state.sharedRooms[fromRoomId].artifacts ||= [];
            state.sharedRooms[fromRoomId].artifacts.push(pubForRoom);
          }
          g.updatedAt = Date.now();
          save();
          const { storedRelPath: _s, ...pubArt } = art;
          json(res, 201, { ok: true, artifact: pubArt });
        } catch (err) {
          json(res, err.status || 400, { ok: false, error: err.message || '上传共享文件失败' });
        }
        return true;
      }

      if (sub === 'artifacts' && req.method === 'POST') {
        const input = await body(req, 64 * 1024);
        const size = Math.max(0, Number(input?.size) || 0);
        if (size > maxArtifactBytes) {
          json(res, 413, { ok: false, error: '产物超过 100MB 轻量中继上限，请改用外部链接分享' });
          return true;
        }
        let cleanName;
        let cleanFolder = '';
        try {
          cleanName = sanitizeSharedFileName(input?.name || '');
          cleanFolder = sanitizeSharedFolder(input?.folder || '');
        } catch (err) {
          json(res, err.status || 400, { ok: false, error: err.message });
          return true;
        }
        if (isSensitivePath(cleanName) || isSensitivePath(input?.relPath || '') || isSensitivePath(cleanFolder)) {
          json(res, 403, { ok: false, error: '产物名称无效或命中敏感文件拦截' });
          return true;
        }
        const fromRoomId = String(input?.fromRoomId || '').trim();
        const wf = (g.workflows || []).find((w) => w.roomId === fromRoomId);
        const art = {
          id: input?.id || uid('art'),
          groupId: gid,
          fromRoomId,
          fromWorkflowLabel: wf?.label || String(input?.fromWorkflowLabel || '独立工作流'),
          hostUserId: String(input?.hostUserId || wf?.hostUserId || uidStr),
          hostName: getUserDisplayName(input?.hostUserId || wf?.hostUserId || uidStr, input?.hostName || ''),
          name: cleanName,
          folder: cleanFolder,
          relPath: String(input?.relPath || (cleanFolder ? `${cleanFolder}/${cleanName}` : cleanName)).slice(0, 260),
          storageMode: input?.storageMode === 'relay-stored' ? 'relay-stored' : 'host-stream',
          mime: String(input?.mime || 'application/octet-stream').slice(0, 120),
          size,
          sha256: String(input?.sha256 || '').slice(0, 64),
          kind: ['patch', 'doc', 'bundle', 'deliverable'].includes(input?.kind) ? input.kind : 'patch',
          summary: redactSecrets(String(input?.summary || '').slice(0, 400)),
          annotations: [],
          createdAt: Number(input?.createdAt) || Date.now(),
        };
        g.sharedArtifacts ||= [];
        const dupIdx = g.sharedArtifacts.findIndex((a) => a && a.id === art.id);
        if (dupIdx >= 0) {
          art.annotations = g.sharedArtifacts[dupIdx].annotations || [];
          g.sharedArtifacts[dupIdx] = art;
        } else {
          g.sharedArtifacts.push(art);
        }
        if (fromRoomId && state.sharedRooms[fromRoomId]) {
          state.sharedRooms[fromRoomId].artifacts ||= [];
          const rDup = state.sharedRooms[fromRoomId].artifacts.findIndex((a) => a && a.id === art.id);
          if (rDup >= 0) state.sharedRooms[fromRoomId].artifacts[rDup] = art;
          else state.sharedRooms[fromRoomId].artifacts.push(art);
        }
        g.updatedAt = Date.now();
        save();
        json(res, 201, { ok: true, artifact: art });
        return true;
      }

      const gArtFileMatch = sub.match(/^artifacts\/([^/]+)\/file$/);
      if (gArtFileMatch && req.method === 'GET') {
        const aid = decodeURIComponent(gArtFileMatch[1]);
        const art = (g.sharedArtifacts || []).find((a) => a && a.id === aid);
        if (!art) { json(res, 404, { ok: false, error: '共享文件不存在' }); return true; }
        if (art.storageMode !== 'relay-stored' || !art.storedRelPath) {
          json(res, 400, { ok: false, error: '该产物存储在产出电脑本地，请使用按需流式下载令牌拉取' });
          return true;
        }
        const safeGroupDir = path.resolve(groupFilesRoot, gid);
        const filePath = path.resolve(safeGroupDir, art.storedRelPath);
        const rel = path.relative(safeGroupDir, filePath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(filePath)) {
          json(res, 404, { ok: false, error: '共享文件实体已丢失' });
          return true;
        }
        const st = fs.statSync(filePath);
        const safeName = encodeURIComponent(art.name || 'artifact.bin').replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, {
          'content-type': art.mime || 'application/octet-stream',
          'content-length': st.size,
          'content-disposition': `attachment; filename*=UTF-8''${safeName}`,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        });
        fs.createReadStream(filePath).on('error', () => { try { res.destroy(); } catch {} }).pipe(res);
        return true;
      }

      const gArtTokenMatch = sub.match(/^artifacts\/([^/]+)\/download-token$/);
      if (gArtTokenMatch && req.method === 'POST') {
        const aid = decodeURIComponent(gArtTokenMatch[1]);
        const art = (g.sharedArtifacts || []).find((a) => a && a.id === aid);
        if (!art) { json(res, 404, { ok: false, error: '共享文件不存在' }); return true; }
        if ((Number(art.size) || 0) > maxArtifactBytes) {
          json(res, 413, { ok: false, error: '该文件超过 100MB 轻量中继上限，请使用外部下载链接' });
          return true;
        }
        if (art.storageMode === 'relay-stored' && art.storedRelPath) {
          const safeGroupDir = path.resolve(groupFilesRoot, gid);
          const storedFilePath = path.resolve(safeGroupDir, art.storedRelPath);
          const rel = path.relative(safeGroupDir, storedFilePath);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(storedFilePath)) {
            json(res, 404, { ok: false, error: '共享文件在服务器上已不存在' });
            return true;
          }
          const token = crypto.randomBytes(24).toString('hex');
          const transferId = uid('xfer');
          const expiresAt = Date.now() + tokenTtlMs;
          downloadTokens.set(token, {
            token,
            transferId,
            artifactId: aid,
            roomId: art.fromRoomId || '',
            groupId: gid,
            hostUserId: art.hostUserId || g.ownerId,
            requesterId: uidStr,
            storageMode: 'relay-stored',
            storedFilePath,
            name: art.name,
            relPath: art.relPath || '',
            size: Number(art.size) || 0,
            sha256: art.sha256 || '',
            mime: art.mime || 'application/octet-stream',
            expiresAt,
            used: false,
          });
          json(res, 200, {
            ok: true,
            token,
            transferId,
            storageMode: 'relay-stored',
            expiresAt,
            downloadPath: `/api/collab-relay/artifacts/${encodeURIComponent(aid)}/download?token=${encodeURIComponent(token)}`,
          });
          return true;
        }
        const hostUid = String(art.hostUserId || g.ownerId || '');
        if (!hasHostStream(hostUid)) {
          json(res, 503, { ok: false, error: '产物所属机主当前离线，待对方上线后再下载' });
          return true;
        }
        const token = crypto.randomBytes(24).toString('hex');
        const transferId = uid('xfer');
        const expiresAt = Date.now() + tokenTtlMs;
        downloadTokens.set(token, {
          token,
          transferId,
          artifactId: aid,
          roomId: art.fromRoomId || '',
          groupId: gid,
          hostUserId: hostUid,
          requesterId: uidStr,
          storageMode: 'host-stream',
          name: art.name,
          relPath: art.relPath || '',
          size: Number(art.size) || 0,
          sha256: art.sha256 || '',
          mime: art.mime || 'application/octet-stream',
          expiresAt,
          used: false,
        });
        json(res, 200, {
          ok: true,
          token,
          transferId,
          storageMode: 'host-stream',
          expiresAt,
          downloadPath: `/api/collab-relay/artifacts/${encodeURIComponent(aid)}/download?token=${encodeURIComponent(token)}`,
        });
        return true;
      }

      const gArtDelMatch = sub.match(/^artifacts\/([^/]+)$/);
      if (gArtDelMatch && req.method === 'DELETE') {
        const aid = decodeURIComponent(gArtDelMatch[1]);
        const idx = (g.sharedArtifacts || []).findIndex((a) => a && a.id === aid);
        if (idx < 0) { json(res, 404, { ok: false, error: '共享文件不存在' }); return true; }
        const art = g.sharedArtifacts[idx];
        if (String(g.ownerId) !== uidStr && String(art.hostUserId) !== uidStr) {
          json(res, 403, { ok: false, error: '只有协作组创建人或上传者本人可以删除此共享文件' });
          return true;
        }
        g.sharedArtifacts.splice(idx, 1);
        if (art.storageMode === 'relay-stored' && art.storedRelPath) {
          const safeGroupDir = path.resolve(groupFilesRoot, gid);
          const filePath = path.resolve(safeGroupDir, art.storedRelPath);
          const rel = path.relative(safeGroupDir, filePath);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            try { fs.rmSync(filePath, { force: true }); } catch {}
          }
        }
        if (art.fromRoomId && state.sharedRooms[art.fromRoomId]) {
          state.sharedRooms[art.fromRoomId].artifacts = (state.sharedRooms[art.fromRoomId].artifacts || []).filter((a) => a && a.id !== aid);
        }
        g.updatedAt = Date.now();
        save();
        json(res, 200, { ok: true, artifactId: aid });
        return true;
      }
      const gArtAnnMatch = sub.match(/^artifacts\/([^/]+)\/annotate$/);
      if (gArtAnnMatch && req.method === 'POST') {
        const aid = decodeURIComponent(gArtAnnMatch[1]);
        const art = (g.sharedArtifacts || []).find((a) => a.id === aid);
        if (!art) { json(res, 404, { ok: false, error: '产物不存在' }); return true; }
        const input = await body(req, 16 * 1024);
        const comment = redactSecrets(String(input?.comment || '').trim().slice(0, 800));
        if (!comment) { json(res, 400, { ok: false, error: '批注意见不能为空' }); return true; }
        const note = {
          id: uid('ann'),
          userId: uidStr,
          displayName: getUserDisplayName(uidStr, uidStr),
          excerpt: redactSecrets(String(input?.excerpt || '').trim().slice(0, 300)),
          comment,
          status: 'open',
          createdAt: Date.now(),
        };
        art.annotations ||= [];
        art.annotations.push(note);
        g.updatedAt = Date.now();
        save();
        json(res, 201, { ok: true, annotation: note });
        return true;
      }
      const gArtRwMatch = sub.match(/^artifacts\/([^/]+)\/rework$/);
      if (gArtRwMatch && req.method === 'POST') {
        const aid = decodeURIComponent(gArtRwMatch[1]);
        const art = (g.sharedArtifacts || []).find((a) => a.id === aid);
        if (!art) { json(res, 404, { ok: false, error: '产物不存在' }); return true; }
        const input = await body(req, 16 * 1024);
        const reason = String(input?.note || '').trim();
        if (!reason) { json(res, 400, { ok: false, error: '请填写返工修改意见' }); return true; }
        const prompt = `【公共产物区跨机打回返工】来源产物：「${art.name}」\n\n【${getUserDisplayName(uidStr)} 的返工意见】\n${reason}\n\n请修改并重新产出更新后的补丁或文件。`;
        const cmd = {
          id: uid('cmd'),
          roomId: art.fromRoomId,
          userId: uidStr,
          displayName: getUserDisplayName(uidStr),
          role: 'co-commander',
          viaGroupId: gid,
          prompt,
          createdAt: Date.now(),
        };
        const delivered = hasHostStream(art.hostUserId) && pushToHost(art.hostUserId, 'co-command', cmd);
        if (!delivered && state.sharedRooms[art.fromRoomId]) {
          state.sharedRooms[art.fromRoomId].queuedCommands ||= [];
          state.sharedRooms[art.fromRoomId].queuedCommands.push(cmd);
        }
        save();
        json(res, 202, { ok: true, queuedOffline: !delivered, command: cmd });
        return true;
      }
      if (sub === 'lead-sync' && req.method === 'POST') {
        const input = await body(req, 32 * 1024);
        const goal = String(input?.goal || '').trim();
        if (!goal) { json(res, 400, { ok: false, error: '请输入双线协作总目标' }); return true; }
        const wfA = (g.workflows || []).find((w) => w.id === input?.workflowAId || w.roomId === input?.workflowAId);
        const wfB = (g.workflows || []).find((w) => w.id === input?.workflowBId || w.roomId === input?.workflowBId);
        if (!wfA || !wfB || wfA.roomId === wfB.roomId) {
          json(res, 400, { ok: false, error: '请选择协作组内两条不同的工作流' });
          return true;
        }
        if (wfA.blocked || wfB.blocked) {
          json(res, 409, { ok: false, error: '所选工作流已被组长屏蔽，请先取消屏蔽再发起对表' });
          return true;
        }
        const maxRounds = Math.max(2, Math.min(3, Math.round(Number(input?.maxRounds) || 3)));
        const session = {
          id: uid('sync'),
          groupId: gid,
          goal: goal.slice(0, 2000),
          workflowA: { id: wfA.id, roomId: wfA.roomId, label: wfA.label, hostUserId: wfA.hostUserId },
          workflowB: { id: wfB.id, roomId: wfB.roomId, label: wfB.label, hostUserId: wfB.hostUserId },
          summaryA: '',
          summaryB: '',
          maxRounds,
          status: 'summarizing',
          stepIndex: 1,
          stepLabel: '1/4 · 正在拉取双方工作区只读摘要',
          activeRoomIds: [wfA.roomId, wfB.roomId],
          rounds: [],
          contractId: '',
          startedBy: uidStr,
          startedAt: Date.now(),
        };
        g.leadSyncSessions ||= [];
        g.leadSyncSessions.push(session);
        save();

        (async () => {
          try {
            const [sumA, sumB] = await Promise.all([
              callHostRpc(wfA.hostUserId, 'pull-summary', { roomId: wfA.roomId }),
              callHostRpc(wfB.hostUserId, 'pull-summary', { roomId: wfB.roomId }),
            ]);
            session.summaryA = redactSecrets(String(sumA?.summary || '（无本地目录摘要）').slice(0, 1500));
            session.summaryB = redactSecrets(String(sumB?.summary || '（无本地目录摘要）').slice(0, 1500));
            session.status = 'syncing';
            session.stepIndex = 2;
            session.stepLabel = '2/4 · 第 1 轮：主控 A 与主控 B 并行起草边界与接口';
            session.activeRoomIds = [wfA.roomId, wfB.roomId];
            save();

            const repoGuide = g.sharedRepo?.remoteUrl
              ? `；共享 Git 仓库：${g.sharedRepo.remoteUrl}（基准分支 ${g.sharedRepo.baseBranch || 'main'}，协作分支前缀 ${g.sharedRepo.branchPrefix || 'collab/'}）`
              : '';
            const folderGuide = (g.sharedArtifacts || []).length
              ? `；共享文件夹现有 ${g.sharedArtifacts.length} 份公共产物`
              : '';
            const builtinGuide = `说明：本平台已内置「协作组共享文件夹 / 公共产物区」与「战后自动合拢」功能，双方改动与交付包只需落盘在各自本地工作区，完成后由真人通过协作组面板一键上传或发起战后合拢，无需等待或约定外部 URL/FTP 地址${repoGuide}${folderGuide}。`;
            const sysA = `你是工作流 A「${wfA.label}」主控架构师。当前处于【跨机战前只读对表室】，严禁写文件，只用简练中文对齐边界与接口。\n${builtinGuide}`;
            const sysB = `你是工作流 B「${wfB.label}」主控架构师。当前处于【跨机战前只读对表室】，严禁写文件，只用简练中文对齐边界与接口。\n${builtinGuide}`;

            const [r1A, r1B] = await Promise.all([
              callHostRpc(wfA.hostUserId, 'lead-sync-ask', {
                roomId: wfA.roomId,
                systemPrompt: sysA,
                userPrompt: `【大项目总目标】\n${session.goal}\n\n【工作流 A 摘要】\n${session.summaryA}\n\n【工作流 B 摘要】\n${session.summaryB}\n\n第 1 轮对表：请明确 A 负责的文件边界、对外提供接口、以及依赖 B 的接口字段。`,
              }, 180000),
              callHostRpc(wfB.hostUserId, 'lead-sync-ask', {
                roomId: wfB.roomId,
                systemPrompt: sysB,
                userPrompt: `【大项目总目标】\n${session.goal}\n\n【工作流 B 摘要】\n${session.summaryB}\n\n【工作流 A 摘要】\n${session.summaryA}\n\n第 1 轮对表：请明确 B 负责的文件边界、对外提供接口、以及依赖 A 的接口字段。`,
              }, 180000),
            ]);
            const r1AText = redactSecrets(String(r1A?.text || '').trim());
            const r1BText = redactSecrets(String(r1B?.text || '').trim());
            session.rounds.push({ round: 1, label: '第 1 轮 · 亮边界与接口需求', leadA: r1AText, leadB: r1BText, at: Date.now() });
            session.stepIndex = 3;
            session.stepLabel = '3/4 · 第 2 轮：主控 B 交叉核对冲突与接口细节';
            session.activeRoomIds = [wfB.roomId];
            save();

            const r2B = await callHostRpc(wfB.hostUserId, 'lead-sync-ask', {
              roomId: wfB.roomId,
              systemPrompt: sysB,
              userPrompt: `【主控 A 第 1 轮提案】\n${r1AText}\n\n【你（主控 B）第 1 轮提案】\n${r1BText}\n\n第 2 轮交叉核对：指出路径、字段或时序冲突并给出收敛后的 B 侧确定方案。`,
            }, 180000);
            const r2BText = redactSecrets(String(r2B?.text || '').trim());
            session.stepIndex = 4;
            session.stepLabel = '4/4 · 第 2 轮：主控 A 收敛最终《双线接口契约》';
            session.activeRoomIds = [wfA.roomId];
            save();

            const r2A = await callHostRpc(wfA.hostUserId, 'lead-sync-ask', {
              roomId: wfA.roomId,
              systemPrompt: sysA,
              userPrompt: `【主控 B 第 2 轮核对意见】\n${r2BText}\n\n请收敛输出最终《双线接口契约》：\n### 0. 给真人的简明摘要（≤120字大白话：A做什么、B做什么、怎么交接，不写代码路径和字段名）\n...\n### 1. 工作流 A 边界与职责\n...\n### 2. 工作流 B 边界与职责\n...\n### 3. 接口与数据格式约定\n...\n### 4. 联调验收红线\n...`,
            }, 180000);
            let finalDraft = redactSecrets(String(r2A?.text || '').trim());
            session.rounds.push({ round: 2, label: '第 2 轮 · 冲突排查与契约收敛', leadA: finalDraft, leadB: r2BText, at: Date.now() });

            const grab = (re) => {
              const m = finalDraft.match(re);
              return m ? m[1].trim() : '';
            };
            const humanSummary = redactSecrets(grab(/(?:^|\n)#{2,3}\s*0\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*1\.|$)/i)).slice(0, 400);
            const contract = {
              id: uid('ctr'),
              groupId: gid,
              sessionId: session.id,
              workflowAId: wfA.id,
              workflowARoomId: wfA.roomId,
              workflowALabel: wfA.label,
              workflowBId: wfB.id,
              workflowBRoomId: wfB.roomId,
              workflowBLabel: wfB.label,
              title: `《双线接口契约》${wfA.label} × ${wfB.label}`,
              goal: session.goal,
              humanSummary,
              scopeA: grab(/(?:^|\n)#{2,3}\s*1\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*2\.|$)/i) || wfA.label,
              scopeB: grab(/(?:^|\n)#{2,3}\s*2\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*3\.|$)/i) || wfB.label,
              apiSpec: grab(/(?:^|\n)#{2,3}\s*3\.[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s*4\.|$)/i) || finalDraft.slice(0, 1000),
              acceptanceCriteria: grab(/(?:^|\n)#{2,3}\s*4\.[^\n]*\n([\s\S]*)$/i) || '严格遵守接口契约',
              fullText: finalDraft,
              status: 'awaiting_approval',
              createdBy: uidStr,
              createdAt: Date.now(),
            };
            g.contracts ||= [];
            g.contracts.push(contract);
            session.contractId = contract.id;
            session.status = 'awaiting_approval';
            session.stepLabel = '已收敛契约 · 待真人拍板开工';
            session.activeRoomIds = [];
            session.finishedAt = Date.now();
            g.updatedAt = Date.now();
            save();
          } catch (err) {
            session.status = 'error';
            session.error = err.message || '跨机对表失败';
            session.activeRoomIds = [];
            session.finishedAt = Date.now();
            save();
          }
        })();

        json(res, 202, { ok: true, session });
        return true;
      }
      const gSyncMatch = sub.match(/^lead-sync\/([^/]+)$/);
      if (gSyncMatch && req.method === 'GET') {
        const sid = decodeURIComponent(gSyncMatch[1]);
        const session = (g.leadSyncSessions || []).find((s) => s.id === sid);
        if (!session) { json(res, 404, { ok: false, error: '对表会话不存在' }); return true; }
        const contract = session.contractId ? (g.contracts || []).find((c) => c.id === session.contractId) || null : null;
        json(res, 200, { ok: true, session, contract });
        return true;
      }
      const gApproveMatch = sub.match(/^contracts\/([^/]+)\/approve$/);
      if (gApproveMatch && req.method === 'POST') {
        const cid = decodeURIComponent(gApproveMatch[1]);
        const contract = (g.contracts || []).find((c) => c.id === cid);
        if (!contract) { json(res, 404, { ok: false, error: '契约不存在' }); return true; }
        const input = await body(req, 16 * 1024);
        for (const c of g.contracts || []) {
          if (c.id !== contract.id && c.status === 'approved') c.status = 'superseded';
        }
        contract.status = 'approved';
        contract.approvedBy = uidStr;
        contract.approvedByName = getUserDisplayName(uidStr);
        contract.approvedAt = Date.now();
        for (const s of g.leadSyncSessions || []) {
          if (s && s.contractId === contract.id) s.status = 'approved';
        }
        const wfA = (g.workflows || []).find((w) => w.roomId === contract.workflowARoomId);
        const wfB = (g.workflows || []).find((w) => w.roomId === contract.workflowBRoomId);
        const launched = [];
        if (input?.autoStart !== false) {
          for (const [wf, sideName, ownScope] of [
            [wfA, '工作流 A', contract.scopeA],
            [wfB, '工作流 B', contract.scopeB],
          ]) {
            if (!wf) continue;
            const repoPromptLine = g.sharedRepo?.remoteUrl
              ? `\n【共享 Git 仓库协同配置】远程地址：${g.sharedRepo.remoteUrl}｜基准分支：${g.sharedRepo.baseBranch || 'main'}｜建议协作分支前缀：${g.sharedRepo.branchPrefix || 'collab/'}`
              : '';
            const cmd = {
              id: uid('cmd'),
              roomId: wf.roomId,
              userId: uidStr,
              displayName: getUserDisplayName(uidStr),
              role: String(wf.hostUserId) === uidStr ? 'owner' : 'co-commander',
              viaGroupId: gid,
              contract,
              prompt: `【双线契约开工指令 · 你负责 ${sideName}（${wf.label}）】\n总目标：${contract.goal}\n本线职责范围：\n${ownScope}\n已批准的《双线接口契约》：\n${contract.fullText}${repoPromptLine}\n\n内置交付通道提示：本平台已内置「协作组共享文件夹 / 公共产物区」与「战后自动合拢」功能，双方改动与交付包只需落盘在各自本地工作区，完成后由真人通过协作组面板一键上传或发起战后合拢，无需等待或约定外部 URL/FTP 地址。\n\n请立即按契约开工并自测！`,
              createdAt: Date.now(),
            };
            const delivered = hasHostStream(wf.hostUserId) && pushToHost(wf.hostUserId, 'co-command', cmd);
            if (!delivered && state.sharedRooms[wf.roomId]) {
              state.sharedRooms[wf.roomId].queuedCommands ||= [];
              state.sharedRooms[wf.roomId].queuedCommands.push(cmd);
            }
            launched.push({ roomId: wf.roomId, hostUserId: wf.hostUserId, queuedOffline: !delivered });
          }
        }
        g.updatedAt = Date.now();
        save();
        json(res, 200, { ok: true, contract, launched });
        return true;
      }
      const resolveGroupRpcWorkflow = (roomIdRaw) => {
        const rid = String(roomIdRaw || '').trim();
        const wf = (g.workflows || []).find((w) => w && !w.blocked && (w.roomId === rid || w.id === rid));
        if (!wf) {
          json(res, 403, { ok: false, error: '目标工作流不属于当前协作组或已被屏蔽' });
          return null;
        }
        return wf;
      };
      if (sub === 'post-work-merge/rpc-baseline' && req.method === 'POST') {
        const input = await body(req, 16 * 1024);
        const wf = resolveGroupRpcWorkflow(input?.roomId);
        if (!wf) return true;
        try {
          const result = await callHostRpc(wf.hostUserId, 'capture-baseline', {
            groupId: gid,
            roomId: wf.roomId,
          }, 30000);
          json(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          json(res, Number(err?.status) || 502, { ok: false, error: err?.message || '采集基线失败' });
        }
        return true;
      }
      if (sub === 'post-work-merge/rpc-delta' && req.method === 'POST') {
        const input = await body(req, 64 * 1024);
        const wf = resolveGroupRpcWorkflow(input?.roomId);
        if (!wf) return true;
        try {
          const result = await callHostRpc(wf.hostUserId, 'pull-delta-patch', {
            groupId: gid,
            roomId: wf.roomId,
            baseline: input?.baseline || null,
          }, 90000);
          json(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          json(res, Number(err?.status) || 502, { ok: false, error: err?.message || '拉取增量补丁失败' });
        }
        return true;
      }
      if (sub === 'post-work-merge/rpc-lead-ask' && req.method === 'POST') {
        const input = await body(req, 128 * 1024);
        const wf = resolveGroupRpcWorkflow(input?.roomId);
        if (!wf) return true;
        const result = await callHostRpc(wf.hostUserId, 'lead-sync-ask', {
          roomId: wf.roomId,
          systemPrompt: input?.systemPrompt,
          userPrompt: input?.userPrompt,
          ...(input?.includeRoomContext !== undefined ? { includeRoomContext: Boolean(input.includeRoomContext) } : {}),
          ...(input?.roleLabel ? { roleLabel: String(input.roleLabel) } : {}),
          ...(input?.streamingHint ? { streamingHint: String(input.streamingHint) } : {}),
        }, 180000);
        json(res, 200, { ok: true, ...(result || {}) });
        return true;
      }
      if (sub === 'discussion/rpc-pull-summary' && req.method === 'POST') {
        const input = await body(req, 16 * 1024);
        const wf = resolveGroupRpcWorkflow(input?.roomId);
        if (!wf) return true;
        try {
          const result = await callHostRpc(wf.hostUserId, 'pull-summary', {
            roomId: wf.roomId,
          }, 20000);
          json(res, 200, { ok: true, ...(result || {}) });
        } catch (err) {
          json(res, Number(err?.status) || 502, { ok: false, error: err?.message || '拉取远程目录摘要失败' });
        }
        return true;
      }
      if (sub === 'post-work-merge/start' && req.method === 'POST') {
        if (String(g.ownerId) !== uidStr) { json(res, 403, { ok: false, error: '只有房主可以发起战后自动合拢' }); return true; }
        const input = await body(req, 64 * 1024);
        const result = await callHostRpc(g.ownerId, 'post-work-merge-action', {
          action: 'start',
          groupId: gid,
          userId: uidStr,
          note: input?.note || '',
          groupSnapshot: sanitizeRelayGroup(g),
        }, 60000);
        if (result?.postWorkMerge) {
          g.postWorkMerge = stripPostWorkMergeBinary(result.postWorkMerge);
          g.updatedAt = Date.now();
          save();
        }
        json(res, result?.postWorkMerge?.status === 'negotiating' ? 202 : 200, { ok: true, postWorkMerge: sanitizeRelayGroup(g).postWorkMerge });
        return true;
      }
      if (sub === 'post-work-merge/diff' && req.method === 'GET') {
        const rev = Number(url.searchParams.get('revision') || 0) || 0;
        const result = await callHostRpc(g.ownerId, 'post-work-merge-action', {
          action: 'diff',
          groupId: gid,
          userId: uidStr,
          revision: rev,
        }, 30000);
        // 仅实时透传 Diff 给查看者，绝不写盘或缓存到 VPS metadata。
        json(res, 200, { ok: true, ...(result || {}) });
        return true;
      }
      if (sub === 'post-work-merge/apply' && req.method === 'POST') {
        if (String(g.ownerId) !== uidStr) { json(res, 403, { ok: false, error: '只有房主可以把合并结果应用到项目' }); return true; }
        const input = await body(req, 16 * 1024);
        const result = await callHostRpc(g.ownerId, 'post-work-merge-action', {
          action: 'apply',
          groupId: gid,
          userId: uidStr,
          revision: Number(input?.revision) || 0,
        }, 60000);
        if (result?.postWorkMerge) {
          g.postWorkMerge = stripPostWorkMergeBinary(result.postWorkMerge);
          g.updatedAt = Date.now();
          save();
        }
        json(res, 200, { ok: true, ...(result || {}), postWorkMerge: sanitizeRelayGroup(g).postWorkMerge });
        return true;
      }
      if (sub === 'post-work-merge/reject' && req.method === 'POST') {
        if (String(g.ownerId) !== uidStr) { json(res, 403, { ok: false, error: '只有房主可以退回重商' }); return true; }
        const input = await body(req, 16 * 1024);
        const result = await callHostRpc(g.ownerId, 'post-work-merge-action', {
          action: 'reject',
          groupId: gid,
          userId: uidStr,
          revision: Number(input?.revision) || 0,
          note: input?.note || '',
          groupSnapshot: sanitizeRelayGroup(g),
        }, 60000);
        if (result?.postWorkMerge) {
          g.postWorkMerge = stripPostWorkMergeBinary(result.postWorkMerge);
          g.updatedAt = Date.now();
          save();
        }
        json(res, result?.postWorkMerge?.status === 'negotiating' ? 202 : 200, { ok: true, postWorkMerge: sanitizeRelayGroup(g).postWorkMerge });
        return true;
      }
      if (sub === 'discussion' || sub.startsWith('discussion/')) {
        const actorName = getUserDisplayName(uidStr, uidStr);
        const runDiscussionRoute = async (fn) => {
          try {
            await fn();
          } catch (err) {
            const status = [400, 403, 404, 409, 413, 500, 501, 502, 503].includes(Number(err?.status))
              ? Number(err.status)
              : 500;
            json(res, status, {
              ok: false,
              ...(err?.code ? { code: err.code } : {}),
              error: err?.message || '议事讨论室操作失败',
            });
          }
          return true;
        };
        if (sub === 'discussion' && req.method === 'POST') {
          return await runDiscussionRoute(async () => {
            const input = await body(req, 32 * 1024);
            const session = await relayDiscussionHandlers.createSession(g, {
              ...(input || {}),
              userId: uidStr,
              displayName: actorName,
            });
            json(res, 201, { ok: true, session });
          });
        }
        const discMatch = sub.match(/^discussion\/([^/]+)$/);
        if (discMatch && req.method === 'GET') {
          const sid = decodeURIComponent(discMatch[1]);
          return await runDiscussionRoute(async () => {
            const session = relayDiscussionHandlers.getSession(g, sid);
            json(res, 200, { ok: true, session });
          });
        }
        if (discMatch && req.method === 'PATCH') {
          const sid = decodeURIComponent(discMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 32 * 1024);
            const session = relayDiscussionHandlers.updateSession(g, sid, input || {});
            json(res, 200, { ok: true, session });
          });
        }
        const discBrowseMatch = sub.match(/^discussion\/([^/]+)\/context\/browse$/);
        if (discBrowseMatch && req.method === 'GET') {
          const sid = decodeURIComponent(discBrowseMatch[1]);
          return await runDiscussionRoute(async () => {
            const result = await relayDiscussionHandlers.browseContext(g, sid, {
              dir: String(url.searchParams.get('dir') || ''),
              workflowId: String(url.searchParams.get('workflowId') || ''),
              userId: uidStr,
              displayName: actorName,
            });
            json(res, 200, { ok: true, ...result });
          });
        }
        const discCtxMatch = sub.match(/^discussion\/([^/]+)\/context$/);
        if (discCtxMatch && req.method === 'POST') {
          const sid = decodeURIComponent(discCtxMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 32 * 1024);
            const session = await relayDiscussionHandlers.updateContext(g, sid, {
              ...(input || {}),
              userId: uidStr,
              displayName: actorName,
            });
            json(res, 200, { ok: true, session });
          });
        }
        const discMsgMatch = sub.match(/^discussion\/([^/]+)\/messages$/);
        if (discMsgMatch && req.method === 'POST') {
          const sid = decodeURIComponent(discMsgMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 64 * 1024);
            const out = relayDiscussionHandlers.postMessage(g, sid, {
              ...(input || {}),
              userId: uidStr,
              displayName: actorName,
            });
            json(res, out.dispatched ? 202 : 200, { ok: true, session: out.session, dispatched: Boolean(out.dispatched) });
          });
        }
        const discSynthMatch = sub.match(/^discussion\/([^/]+)\/synthesize$/);
        if (discSynthMatch && req.method === 'POST') {
          const sid = decodeURIComponent(discSynthMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 16 * 1024);
            const out = relayDiscussionHandlers.synthesizePlan(g, sid, {
              ...(input || {}),
              userId: uidStr,
              displayName: actorName,
            });
            json(res, 202, { ok: true, session: out.session });
          });
        }
        const discPlanMatch = sub.match(/^discussion\/([^/]+)\/plan$/);
        if (discPlanMatch && req.method === 'PATCH') {
          const sid = decodeURIComponent(discPlanMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 64 * 1024);
            const session = relayDiscussionHandlers.updatePlan(g, sid, input || {});
            json(res, 200, { ok: true, session });
          });
        }
        const discDispatchMatch = sub.match(/^discussion\/([^/]+)\/dispatch$/);
        if (discDispatchMatch && req.method === 'POST') {
          const sid = decodeURIComponent(discDispatchMatch[1]);
          return await runDiscussionRoute(async () => {
            const input = await body(req, 16 * 1024);
            const out = await relayDiscussionHandlers.dispatchPlan(g, sid, {
              userId: uidStr,
              displayName: actorName,
            });
            json(res, 200, out);
          });
        }
      }
      json(res, 404, { ok: false, error: '未知跨机协作组接口' });
      return true;
    }

    // 签发 5 分钟一次性按需下载令牌（兼容共享协作室与协作组共享文件夹）
    const tokenMatch = route.match(/^\/api\/collab-relay\/artifacts\/([^/]+)\/download-token$/);
    if (tokenMatch && req.method === 'POST') {
      const artifactId = decodeURIComponent(tokenMatch[1]);
      const input = await body(req, 16 * 1024);
      const roomId = String(input?.roomId || '').trim();
      const sr = roomId ? state.sharedRooms[roomId] : null;
      const access = sr ? canAccessSharedRoom(sr, uidStr) : { allowed: false };
      let art = access.allowed ? (sr.artifacts || []).find((a) => a && a.id === artifactId) : null;
      let artGroup = null;
      if (!art) {
        for (const grp of Object.values(state.sharedGroups)) {
          if (!grp || !isGroupMember(grp, uidStr)) continue;
          const hit = (grp.sharedArtifacts || []).find((a) => a && a.id === artifactId);
          if (hit) {
            art = hit;
            artGroup = grp;
            break;
          }
        }
      }
      if (!art && !access.allowed) {
        json(res, 403, { ok: false, error: '无权下载该协作产物' });
        return true;
      }
      if (!art) {
        json(res, 404, { ok: false, error: '未找到该产物记录' });
        return true;
      }
      if ((Number(art.size) || 0) > maxArtifactBytes) {
        json(res, 413, { ok: false, error: '该文件超过 100MB 轻量中继上限，请使用网盘或外部下载链接' });
        return true;
      }
      if (art.storageMode === 'relay-stored' && art.storedRelPath && (artGroup || art.groupId)) {
        const gidForFile = artGroup?.id || art.groupId;
        const safeGroupDir = path.resolve(groupFilesRoot, gidForFile);
        const storedFilePath = path.resolve(safeGroupDir, art.storedRelPath);
        const rel = path.relative(safeGroupDir, storedFilePath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(storedFilePath)) {
          json(res, 404, { ok: false, error: '共享文件在服务器上已不存在' });
          return true;
        }
        const token = crypto.randomBytes(24).toString('hex');
        const transferId = uid('xfer');
        const expiresAt = Date.now() + tokenTtlMs;
        downloadTokens.set(token, {
          token,
          transferId,
          artifactId,
          roomId: roomId || art.fromRoomId || '',
          groupId: gidForFile,
          hostUserId: art.hostUserId || sr?.hostUserId || '',
          requesterId: uidStr,
          storageMode: 'relay-stored',
          storedFilePath,
          name: art.name,
          relPath: art.relPath || '',
          size: Number(art.size) || 0,
          sha256: art.sha256 || '',
          mime: art.mime || 'application/octet-stream',
          expiresAt,
          used: false,
        });
        json(res, 200, {
          ok: true,
          token,
          transferId,
          storageMode: 'relay-stored',
          expiresAt,
          downloadPath: `/api/collab-relay/artifacts/${encodeURIComponent(artifactId)}/download?token=${encodeURIComponent(token)}`,
        });
        return true;
      }
      const targetHostUid = sr?.hostUserId || art.hostUserId || '';
      if (sr) refreshHostOnlineState(sr);
      if (!targetHostUid || !hasHostStream(targetHostUid) || (sr && !sr.hostOnline)) {
        json(res, 503, { ok: false, error: '产物所属机主当前离线，待对方上线后再下载' });
        return true;
      }
      const token = crypto.randomBytes(24).toString('hex');
      const transferId = uid('xfer');
      const expiresAt = Date.now() + tokenTtlMs;
      downloadTokens.set(token, {
        token,
        transferId,
        artifactId,
        roomId: roomId || art.fromRoomId || '',
        hostUserId: targetHostUid,
        requesterId: uidStr,
        storageMode: 'host-stream',
        name: art.name,
        relPath: art.relPath || '',
        size: Number(art.size) || 0,
        sha256: art.sha256 || '',
        mime: art.mime || 'application/octet-stream',
        expiresAt,
        used: false,
      });
      json(res, 200, {
        ok: true,
        token,
        transferId,
        storageMode: 'host-stream',
        expiresAt,
        downloadPath: `/api/collab-relay/artifacts/${encodeURIComponent(artifactId)}/download?token=${encodeURIComponent(token)}`,
      });
      return true;
    }

    const DAY_MS_LOCAL = 24 * 3600 * 1000;
    const sumRowCalls = (rows) => (Array.isArray(rows) ? rows.reduce((a, r) => a + (Number(r?.calls) || 0), 0) : 0);
    const sumRowTokens = (rows) => (Array.isArray(rows) ? rows.reduce((a, r) => a + (Number(r?.totalTokens) || 0), 0) : 0);

    function synthesizeHostUsageFromSharedRooms(hostId, viewerUid, { range = '14d', nowMs = Date.now() } = {}) {
      const days = parseRangeDays(range);
      const todayStart = new Date(nowMs);
      todayStart.setHours(0, 0, 0, 0);
      const startMs = todayStart.getTime() - (days - 1) * DAY_MS_LOCAL;
      const weekStartMs = todayStart.getTime() - 6 * DAY_MS_LOCAL;
      const todayKey = localDayKey(nowMs);

      const dayMap = new Map();
      for (let i = 0; i < days; i += 1) {
        const dk = localDayKey(startMs + i * DAY_MS_LOCAL);
        dayMap.set(dk, {
          date: dk,
          label: localDayLabel(dk),
          claude: 0,
          codex: 0,
          deepseek: 0,
          gemini: 0,
          other: 0,
          calls: 0,
          totalTokens: 0,
        });
      }

      let todayCalls = 0;
      const weekRunSet = new Set();
      const memberMap = new Map();
      let latestAsOf = 0;

      for (const sr of Object.values(state.sharedRooms || {})) {
        if (!sr || String(sr.hostUserId || '') !== String(hostId || '')) continue;
        if (!canAccessSharedRoom(sr, viewerUid).allowed) continue;
        refreshHostOnlineState(sr, nowMs);
        if (sr.lastHeartbeatAt && Number(sr.lastHeartbeatAt) > latestAsOf) {
          latestAsOf = Number(sr.lastHeartbeatAt);
        }
        const msgs = Array.isArray(sr.snapshot?.messages) ? sr.snapshot.messages : [];
        if (!msgs.length) continue;

        const usageMsgs = msgs.filter((m) => m && m.type === 'usage-summary' && Array.isArray(m.usageSummary?.byMember) && m.usageSummary.byMember.length > 0);
        const candidates = usageMsgs.length
          ? usageMsgs
          : msgs.filter((m) => m && m.type === 'agent' && m.usage && typeof m.usage === 'object');

        const seenKeys = new Set();
        for (const m of candidates) {
          const at = Number(m.at || m.createdAt || m.timestamp || m.usageSummary?.at) || 0;
          if (!Number.isFinite(at) || at <= 0) continue;
          const dedupeKey = String(m.id || `${at}:${m.taskId || ''}`);
          if (seenKeys.has(dedupeKey)) continue;
          seenKeys.add(dedupeKey);
          if (at > latestAsOf) latestAsOf = at;

          const dk = localDayKey(at);
          if (at >= weekStartMs) weekRunSet.add(`${sr.roomId}:${dedupeKey}`);

          const members = m.type === 'usage-summary'
            ? m.usageSummary.byMember
            : [{
                role: m.memberRole || m.role || 'worker',
                kind: m.kind || '',
                vendor: m.usage.vendor || '',
                model: m.model || m.usage.model || '',
                promptTokens: m.usage.promptTokens || 0,
                completionTokens: m.usage.completionTokens || 0,
                calls: m.usage.calls || 1,
              }];

          for (const bm of members) {
            if (!bm) continue;
            const calls = Math.max(1, Math.round(Number(bm.calls) || 1));
            const tot = Math.max(0, Math.round((Number(bm.promptTokens) || 0) + (Number(bm.completionTokens) || 0)));
            const vendor = normalizeLedgerVendor(bm.kind || '', bm.model || '', bm.vendor || '');

            if (dk === todayKey) todayCalls += calls;
            const bucket = dayMap.get(dk);
            if (bucket) {
              const v = ['claude', 'codex', 'deepseek', 'gemini'].includes(vendor) ? vendor : 'other';
              bucket[v] += calls;
              bucket.calls += calls;
              bucket.totalTokens += tot;
            }
            if (at >= startMs) {
              const roleKey = String(bm.role || bm.memberRole || 'worker').slice(0, 48) || 'worker';
              let mAgg = memberMap.get(roleKey);
              if (!mAgg) {
                mAgg = { role: roleKey, calls: 0, totalTokens: 0 };
                memberMap.set(roleKey, mAgg);
              }
              mAgg.calls += calls;
              mAgg.totalTokens += tot;
            }
          }
        }
      }

      const memberRanking = [...memberMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);
      return sanitizeRelayUsageSummary({
        asOf: latestAsOf,
        range: `${days}d`,
        kpis: {
          codex5hRemaining: null,
          codexWeekRemaining: null,
          todayCalls,
          weekRuns: weekRunSet.size,
        },
        dailyByTool: [...dayMap.values()],
        quotaCurve: [],
        memberRanking,
      }, { nowMs });
    }

    function resolveHostRelaySummary(targetHostId, uidStr, { range = '14d', nowMs = Date.now() } = {}) {
      const rec = state.hostUsageSummaries?.[targetHostId];
      const synth = synthesizeHostUsageFromSharedRooms(targetHostId, uidStr, { range, nowMs });
      const synthCalls = sumRowCalls(synth.dailyByTool);
      if (rec?.summary) {
        const cleanRec = sanitizeRelayUsageSummary(rec.summary, { nowMs });
        const recCalls = sumRowCalls(cleanRec.dailyByTool);
        if (recCalls > 0 || synthCalls === 0) {
          return { summary: cleanRec, source: 'heartbeat' };
        }
        const combined = sanitizeRelayUsageSummary({
          ...synth,
          asOf: Math.max(cleanRec.asOf, synth.asOf),
          kpis: {
            ...synth.kpis,
            codex5hRemaining: cleanRec.kpis?.codex5hRemaining ?? null,
            codexWeekRemaining: cleanRec.kpis?.codexWeekRemaining ?? null,
          },
          quotaCurve: cleanRec.quotaCurve || [],
        }, { nowMs });
        return { summary: combined, source: 'shared-rooms' };
      }
      return { summary: synth, source: synthCalls > 0 ? 'shared-rooms' : 'empty' };
    }

    function aggregateFriendsRelaySummary(friendHostIds, uidStr, { range = '14d', nowMs = Date.now() } = {}) {
      const days = parseRangeDays(range);
      const todayStart = new Date(nowMs);
      todayStart.setHours(0, 0, 0, 0);
      const startMs = todayStart.getTime() - (days - 1) * DAY_MS_LOCAL;
      const dayMap = new Map();
      for (let i = 0; i < days; i += 1) {
        const dk = localDayKey(startMs + i * DAY_MS_LOCAL);
        dayMap.set(dk, {
          date: dk,
          label: localDayLabel(dk),
          claude: 0,
          codex: 0,
          deepseek: 0,
          gemini: 0,
          other: 0,
          calls: 0,
          totalTokens: 0,
        });
      }
      const memberMap = new Map();
      let todayCalls = 0;
      let weekRuns = 0;
      let latestAsOf = 0;
      for (const hid of friendHostIds) {
        if (!canReadHostUsageSummary(hid, uidStr)) continue;
        const { summary: s } = resolveHostRelaySummary(hid, uidStr, { range, nowMs });
        if (s.asOf > latestAsOf) latestAsOf = s.asOf;
        todayCalls += Number(s.kpis?.todayCalls) || 0;
        weekRuns += Number(s.kpis?.weekRuns) || 0;
        for (const r of (s.dailyByTool || [])) {
          const b = dayMap.get(r.date);
          if (!b) continue;
          b.claude += Number(r.claude) || 0;
          b.codex += Number(r.codex) || 0;
          b.deepseek += Number(r.deepseek) || 0;
          b.gemini += Number(r.gemini) || 0;
          b.other += Number(r.other) || 0;
          b.calls += Number(r.calls) || 0;
          b.totalTokens += Number(r.totalTokens) || 0;
        }
        for (const m of (s.memberRanking || [])) {
          const rk = String(m.role || 'worker');
          let agg = memberMap.get(rk);
          if (!agg) {
            agg = { role: rk, calls: 0, totalTokens: 0 };
            memberMap.set(rk, agg);
          }
          agg.calls += Number(m.calls) || 0;
          agg.totalTokens += Number(m.totalTokens) || 0;
        }
      }
      const memberRanking = [...memberMap.values()].sort((a, b) => b.calls - a.calls || b.totalTokens - a.totalTokens);
      return sanitizeRelayUsageSummary({
        asOf: latestAsOf || nowMs,
        range: `${days}d`,
        kpis: {
          codex5hRemaining: null,
          codexWeekRemaining: null,
          todayCalls,
          weekRuns,
        },
        dailyByTool: [...dayMap.values()],
        quotaCurve: [],
        memberRanking,
      }, { nowMs });
    }

    if (route === '/api/collab-relay/usage-summary' && req.method === 'GET') {
      const reqHostId = String(url.searchParams.get('hostId') || '').trim();
      const range = ['7d', '14d', '30d'].includes(String(url.searchParams.get('range') || ''))
        ? String(url.searchParams.get('range'))
        : '14d';
      const nowMs = Date.now();
      const accessibleHosts = listAccessibleHostIds(uidStr);
      const hosts = accessibleHosts.map((hid) => {
        const resolved = resolveHostRelaySummary(hid, uidStr, { range, nowMs });
        const s = resolved.summary;
        const hRec = state.hostUsageSummaries?.[hid];
        const hAsOf = Number(hRec?.summary?.asOf || hRec?.receivedAt || s.asOf || 0);
        return {
          hostId: hid,
          hostName: getUserDisplayName(hid),
          asOf: hAsOf,
          stale: hAsOf <= 0 || (nowMs - hAsOf) > 30 * 60 * 1000,
          isSelf: hid === uidStr,
          calls: sumRowCalls(s.dailyByTool),
          totalTokens: sumRowTokens(s.dailyByTool),
          todayCalls: Number(s.kpis?.todayCalls) || 0,
          weekRuns: Number(s.kpis?.weekRuns) || 0,
          source: resolved.source,
        };
      });

      if (reqHostId === '__friends__') {
        const friendHostIds = accessibleHosts.filter((hid) => hid !== uidStr);
        const agg = aggregateFriendsRelaySummary(friendHostIds, uidStr, { range, nowMs });
        json(res, 200, {
          ok: true,
          hostId: '__friends__',
          hostName: '好友工作室',
          hosts,
          ...agg,
        });
        return true;
      }

      const targetHostId = reqHostId || accessibleHosts[0] || '';
      if (!targetHostId) {
        json(res, 403, { ok: false, error: '当前没有可访问的机主用量摘要（请先加入机主协作室或协作组）' });
        return true;
      }
      if (!canReadHostUsageSummary(targetHostId, uidStr)) {
        json(res, 403, { ok: false, error: '仅该机主协作组成员或副指挥可查看用量摘要' });
        return true;
      }
      const { summary: safe } = resolveHostRelaySummary(targetHostId, uidStr, { range, nowMs });
      json(res, 200, {
        ok: true,
        hostId: targetHostId,
        hostName: getUserDisplayName(targetHostId),
        hosts,
        ...safe,
      });
      return true;
    }

    return false;
  };

  handleCollabRelayRoute.isUserInGroup = (groupId, userId) => {
    const g = state.sharedGroups[String(groupId || '').trim()];
    return Boolean(g && isGroupMember(g, String(userId || '').trim()));
  };

  handleCollabRelayRoute.isUserGroupOwner = (groupId, userId) => {
    const g = state.sharedGroups[String(groupId || '').trim()];
    const uid = String(userId || '').trim();
    return Boolean(g && uid && String(g.ownerId || g.ownerUserId || '') === uid);
  };

  handleCollabRelayRoute.flush = () => {
    if (saveTimer || asyncSaveQueued) save();
  };

  return handleCollabRelayRoute;
}

/**
 * 机主端中继桥接客户端：维持 SSE 长连接，上报心跳与增量事件，并响应副指挥指令与按需文件拉取。
 */
export function createCollabRelayBridge({
  relayBaseUrl = '',
  getAuthToken = () => '',
  hostUserId = '',
  getSharedRoomIds = () => [],
  getUsageSummary = null,
  usagePushIntervalMs = 10 * 60 * 1000,
  heartbeatIntervalMs = 25000,
  onConnected = null,
  onCoCommand = null,
  onPullSummary = null,
  onLeadSyncAsk = null,
  onCaptureBaseline = null,
  onPullDeltaPatch = null,
  onPostWorkMergeAction = null,
  onGitRepoAction = null,
  onCoControl = null,
  onWorkspaceUpload = null,
  onWorkspaceList = null,
  onWorkspaceReadPreview = null,
  resolveWorkspaceFile = null,
  resolveArtifactFile = null,
  resolveAttachmentFile = null,
  onCollaboratorAccepted = null,
  onStatusChange = null,
  maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES,
  maxWorkspaceUploadBytes = DEFAULT_MAX_WORKSPACE_UPLOAD_BYTES,
  reconnectMs = 3000,
} = {}) {
  let baseUrl = String(relayBaseUrl || '').trim().replace(/\/+$/, '');
  let stopped = true;
  let connected = false;
  let streamController = null;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let lastError = '';
  let lastUsagePushAt = 0;

  function authHeaders(extra = {}) {
    const token = String(getAuthToken?.() || '').trim();
    return {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  function updateStatus(nextConnected, err = '') {
    connected = nextConnected;
    lastError = err;
    try { onStatusChange?.({ connected, baseUrl, lastError }); } catch {}
  }

  async function handlePullArtifact(payload) {
    if (!baseUrl || !payload?.transferId) return;
    const info = typeof resolveArtifactFile === 'function' ? await resolveArtifactFile(payload) : null;
    if (!info || !info.filePath || !fs.existsSync(info.filePath)) return;
    if (isSensitivePath(info.filePath)) return;
    const st = fs.statSync(info.filePath);
    if (!st.isFile() || st.size > maxArtifactBytes) return;

    const isSmallFile = st.size <= 2 * 1024 * 1024;
    const uploadBody = isSmallFile
      ? await fs.promises.readFile(info.filePath)
      : fs.createReadStream(info.filePath);
    await fetch(`${baseUrl}/api/collab-relay/transfers/${encodeURIComponent(payload.transferId)}/upload`, {
      method: 'POST',
      headers: authHeaders({
        'content-type': 'application/octet-stream',
        'content-length': String(isSmallFile ? uploadBody.length : st.size),
      }),
      body: uploadBody,
      ...(isSmallFile ? {} : { duplex: 'half' }),
    }).catch(() => {});
  }

  async function reportTransferError(transferId, status, message, code = '') {
    if (!baseUrl || !transferId) return;
    await fetch(`${baseUrl}/api/collab-relay/transfers/${encodeURIComponent(transferId)}/upload`, {
      method: 'POST',
      headers: authHeaders({
        'x-transfer-status': String(status || 404),
        ...(code ? { 'x-transfer-code': String(code).slice(0, 64) } : {}),
        'x-transfer-error': encodeURIComponent(String(message || '拉取失败').slice(0, 300)),
      }),
      body: '',
      signal: AbortSignal.timeout(8000),
    }).catch(() => {});
  }

  async function streamResolvedFileToTransfer(payload, resolverFn, {
    missingMsg = '机主本地文件不存在',
    oversizeMsg = '文件超出中继大小上限',
    invalidMsg = '文件无效',
    sendMimeHeader = false,
  } = {}) {
    if (!baseUrl || !payload?.transferId) return;
    const info = typeof resolverFn === 'function' ? await resolverFn(payload) : null;
    if (!info || info.error || info.ok === false || !info.filePath || !fs.existsSync(info.filePath)) {
      await reportTransferError(
        payload.transferId,
        info?.status || 404,
        info?.error || missingMsg,
        info?.code || '',
      );
      return;
    }
    if (isSensitivePath(info.filePath) || isSensitivePath(info.name || '') || isSensitivePath(info.relPath || '')) {
      await reportTransferError(payload.transferId, 403, '安全拦截：敏感文件禁止透传', 'SENSITIVE_PATH');
      return;
    }
    const st = fs.statSync(info.filePath);
    const limitBytes = Math.min(maxArtifactBytes, Number(payload.maxBytes) || maxArtifactBytes);
    if (!st.isFile() || st.size > limitBytes) {
      await reportTransferError(
        payload.transferId,
        st.isFile() ? 413 : 404,
        st.isFile() ? oversizeMsg : invalidMsg,
        st.isFile() ? 'FILE_TOO_LARGE' : 'INVALID_FILE',
      );
      return;
    }
    const isSmallFile = st.size <= 2 * 1024 * 1024;
    const uploadBody = isSmallFile
      ? await fs.promises.readFile(info.filePath)
      : fs.createReadStream(info.filePath);
    await fetch(`${baseUrl}/api/collab-relay/transfers/${encodeURIComponent(payload.transferId)}/upload`, {
      method: 'POST',
      headers: authHeaders({
        'content-type': 'application/octet-stream',
        'content-length': String(isSmallFile ? uploadBody.length : st.size),
        ...(sendMimeHeader && info.mime ? { 'x-transfer-mime': String(info.mime).slice(0, 120) } : {}),
      }),
      body: uploadBody,
      ...(isSmallFile ? {} : { duplex: 'half' }),
    }).catch(() => {});
  }

  async function handlePullAttachment(payload) {
    return streamResolvedFileToTransfer(payload, resolveAttachmentFile, {
      missingMsg: '机主本地附件不存在或已被清理',
      oversizeMsg: '附件超出中继大小上限',
      invalidMsg: '附件无效',
      sendMimeHeader: false,
    });
  }

  async function handlePullWorkspaceFile(payload) {
    return streamResolvedFileToTransfer(payload, resolveWorkspaceFile, {
      missingMsg: '机主工作区文件不存在',
      oversizeMsg: '工作区文件超出中继大小上限',
      invalidMsg: '工作区目标不是有效文件',
      sendMimeHeader: true,
    });
  }

  async function reportWorkspaceUploadResult(uploadId, payload) {
    if (!baseUrl || !uploadId) return;
    await fetch(`${baseUrl}/api/collab-relay/workspace-uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      headers: authHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(payload || { ok: false, status: 500, error: '未知错误' }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }

  async function handlePushWorkspaceUpload(payload) {
    if (!baseUrl || !payload?.uploadId) return;
    const uploadId = String(payload.uploadId);
    if (typeof onWorkspaceUpload !== 'function') {
      await reportWorkspaceUploadResult(uploadId, {
        ok: false,
        status: 501,
        code: 'HOST_NEEDS_UPDATE',
        error: '机主客户端暂未实现工作区文件上传处理',
      });
      return;
    }
    const effectiveLimit = Math.max(
      1024,
      Math.min(maxWorkspaceUploadBytes, Number(payload.maxBytes) || maxWorkspaceUploadBytes),
    );
    const openStream = async () => {
      const resp = await fetch(`${baseUrl}/api/collab-relay/workspace-uploads/${encodeURIComponent(uploadId)}/stream`, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(120000),
      });
      if (!resp.ok || !resp.body) {
        let errMsg = `拉取上传流失败（HTTP ${resp.status}）`;
        try {
          const data = await resp.json();
          if (data?.error) errMsg = data.error;
        } catch {}
        const err = new Error(errMsg);
        err.status = resp.status;
        throw err;
      }
      return Readable.fromWeb(resp.body);
    };
    try {
      const result = await onWorkspaceUpload(payload, { openStream, maxBytes: effectiveLimit });
      if (result && result.ok === true) {
        await reportWorkspaceUploadResult(uploadId, {
          ok: true,
          status: result.status || 201,
          file: result.file || null,
        });
      } else {
        await reportWorkspaceUploadResult(uploadId, {
          ok: false,
          status: result?.status || 400,
          code: result?.code || '',
          error: result?.error || '机主拒绝工作区文件上传',
        });
      }
    } catch (err) {
      await reportWorkspaceUploadResult(uploadId, {
        ok: false,
        status: Number(err?.status) || 500,
        code: String(err?.code || ''),
        error: err?.message || '机主写入工作区文件失败',
      });
    }
  }

  async function sendHeartbeat() {
    if (stopped || !baseUrl) return;
    const roomIds = typeof getSharedRoomIds === 'function' ? getSharedRoomIds() : [];
    const nowMs = Date.now();
    let usageSummary = null;
    if (typeof getUsageSummary === 'function' && (lastUsagePushAt === 0 || nowMs - lastUsagePushAt >= usagePushIntervalMs)) {
      try {
        const s = await getUsageSummary();
        if (s && typeof s === 'object') usageSummary = s;
      } catch { /* ignore usage summary error */ }
    }
    try {
      const resp = await fetch(`${baseUrl}/api/collab-relay/host/heartbeat`, {
        method: 'POST',
        headers: authHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ hostUserId, roomIds, ...(usageSummary ? { usageSummary } : {}) }),
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok && usageSummary) {
        lastUsagePushAt = nowMs;
      }
    } catch { /* ignore heartbeat failure */ }
  }

  async function connectLoop() {
    if (stopped || !baseUrl) return;
    const token = String(getAuthToken?.() || '').trim();
    if (!token) {
      updateStatus(false, '缺少平台登录令牌');
      reconnectTimer = setTimeout(connectLoop, reconnectMs);
      reconnectTimer.unref?.();
      return;
    }

    streamController = new AbortController();
    try {
      const capList = ['attachments'];
      if (typeof resolveAttachmentFile === 'function') capList.push('room-attachments');
      if (typeof onWorkspaceUpload === 'function') capList.push('workspace-upload');
      if (typeof onWorkspaceList === 'function' && typeof resolveWorkspaceFile === 'function') capList.push('workspace-files');
      const resp = await fetch(`${baseUrl}/api/collab-relay/host/stream?capabilities=${encodeURIComponent(capList.join(','))}`, {
        method: 'GET',
        headers: authHeaders({ accept: 'text/event-stream' }),
        signal: streamController.signal,
      });
      if (!resp.ok || !resp.body) {
        throw new Error(`HTTP ${resp.status}`);
      }
      updateStatus(true, '');
      reconnectAttempt = 0;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const STREAM_IDLE_MS = 65000;
      while (!stopped) {
        let idleTimer = null;
        let readResult;
        try {
          idleTimer = setTimeout(() => {
            try { streamController?.abort(); } catch {}
          }, STREAM_IDLE_MS);
          idleTimer.unref?.();
          readResult = await reader.read();
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }
        const { done, value } = readResult;
        if (done) break;
        buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame.trim() || frame.startsWith(':')) continue;
          let eventName = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          let data;
          try { data = JSON.parse(dataLines.join('\n')); } catch { data = dataLines.join('\n'); }
          if (eventName === 'host-ready') {
            Promise.resolve(onConnected?.(data)).catch(() => {});
          } else if (eventName === 'co-command') {
            Promise.resolve(onCoCommand?.(data)).catch(() => {});
          } else if (eventName === 'pull-artifact') {
            Promise.resolve(handlePullArtifact(data)).catch(() => {});
          } else if (eventName === 'pull-attachment') {
            Promise.resolve(handlePullAttachment(data)).catch(() => {});
          } else if (eventName === 'pull-workspace-file') {
            Promise.resolve(handlePullWorkspaceFile(data)).catch(() => {});
          } else if (eventName === 'push-workspace-upload') {
            Promise.resolve(handlePushWorkspaceUpload(data)).catch(() => {});
          } else if (eventName === 'collaborator-accepted') {
            Promise.resolve(onCollaboratorAccepted?.(data)).catch(() => {});
          } else if (['pull-summary', 'lead-sync-ask', 'capture-baseline', 'pull-delta-patch', 'post-work-merge-action', 'git-repo-action', 'co-control', 'workspace-list', 'workspace-read-preview'].includes(eventName)) {
            const rpcId = data?.rpcId;
            if (rpcId) {
              (async () => {
                try {
                  const fn = ({
                    'pull-summary': onPullSummary,
                    'lead-sync-ask': onLeadSyncAsk,
                    'capture-baseline': onCaptureBaseline,
                    'pull-delta-patch': onPullDeltaPatch,
                    'post-work-merge-action': onPostWorkMergeAction,
                    'git-repo-action': onGitRepoAction,
                    'co-control': onCoControl,
                    'workspace-list': onWorkspaceList,
                    'workspace-read-preview': onWorkspaceReadPreview,
                  })[eventName];
                  if (typeof fn !== 'function') throw Object.assign(new Error(`未实现 ${eventName} 处理器`), { status: 501, code: 'HOST_NEEDS_UPDATE' });
                  const result = await fn(data);
                  await fetch(`${baseUrl}/api/collab-relay/rpc/${encodeURIComponent(rpcId)}/reply`, {
                    method: 'POST',
                    headers: authHeaders({ 'content-type': 'application/json' }),
                    body: JSON.stringify({ ok: true, result }),
                  });
                } catch (err) {
                  await fetch(`${baseUrl}/api/collab-relay/rpc/${encodeURIComponent(rpcId)}/reply`, {
                    method: 'POST',
                    headers: authHeaders({ 'content-type': 'application/json' }),
                    body: JSON.stringify({
                      ok: false,
                      error: err?.message || String(err),
                      ...(err?.status ? { status: Number(err.status) } : {}),
                      ...(err?.code ? { code: String(err.code) } : {}),
                    }),
                  }).catch(() => {});
                }
              })();
            }
          }
        }
      }
      updateStatus(false, '连接已关闭');
    } catch (err) {
      if (!stopped) updateStatus(false, err?.message || '中继连接异常');
    } finally {
      streamController = null;
      if (!stopped) {
        const delayMs = Math.min(30000, reconnectMs * Math.pow(2, Math.min(reconnectAttempt, 4))) + Math.floor(Math.random() * 600);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connectLoop, delayMs);
        reconnectTimer.unref?.();
      }
    }
  }

  return {
    configure({ relayBaseUrl: nextUrl } = {}) {
      if (typeof nextUrl === 'string') {
        baseUrl = nextUrl.trim().replace(/\/+$/, '');
      }
    },
    start() {
      if (!baseUrl) return;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      try { streamController?.abort(); } catch {}
      streamController = null;
      reconnectAttempt = 0;
      stopped = false;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(sendHeartbeat, Math.max(250, Number(heartbeatIntervalMs) || 25000));
      heartbeatTimer.unref?.();
      connectLoop();
    },
    stop() {
      stopped = true;
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      try { streamController?.abort(); } catch {}
      updateStatus(false, '');
    },
    async pushSync({ roomId, snapshot, events = [], artifacts = undefined, hostSessionId = '', snapshotVersion = 0 }) {
      if (!baseUrl || !roomId) return { ok: false, skipped: true };
      try {
        const resp = await fetch(`${baseUrl}/api/collab-relay/host/sync`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({
            roomId,
            snapshot,
            events,
            ...(artifacts ? { artifacts } : {}),
            ...(hostSessionId ? { hostSessionId } : {}),
            ...(Number(snapshotVersion) > 0 ? { snapshotVersion: Number(snapshotVersion) } : {}),
          }),
          signal: AbortSignal.timeout(10000),
        });
        return await resp.json().catch(() => ({ ok: resp.ok }));
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    async removeRoom(roomId) {
      if (!baseUrl || !roomId) return { ok: false, skipped: true };
      try {
        const resp = await fetch(`${baseUrl}/api/collab-relay/host/remove-room`, {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json' }),
          body: JSON.stringify({ roomId }),
          signal: AbortSignal.timeout(8000),
        });
        return await resp.json().catch(() => ({ ok: resp.ok }));
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    async downloadCommandAttachment(roomId, attId) {
      if (!baseUrl || !roomId || !attId) {
        throw new Error('缺少中继附件下载参数');
      }
      const url = `${baseUrl}/api/collab-relay/rooms/${encodeURIComponent(roomId)}/attachment?id=${encodeURIComponent(attId)}`;
      const resp = await fetch(url, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(30000),
      });
      if (!resp.ok) {
        let msg = `HTTP ${resp.status}`;
        try {
          const data = await resp.json();
          if (data?.error) msg = data.error;
        } catch {}
        throw new Error(`拉取中继附件失败：${msg}`);
      }
      return Buffer.from(await resp.arrayBuffer());
    },
    getStatus() {
      return { enabled: Boolean(baseUrl), relayBaseUrl: baseUrl, connected, lastError };
    },
  };
}
