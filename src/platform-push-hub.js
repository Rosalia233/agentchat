import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function pushSnippetOf(message) {
  if (message?.attachment && typeof message.attachment === 'object') {
    const k = message.attachment.kind;
    if (k === 'file') return `[文件] ${String(message.attachment.name || '').slice(0, 60)}`;
    if (k === 'image') return '[图片]';
    if (k === 'video') return '[视频]';
    if (k === 'audio') return '[语音]';
    return '[附件]';
  }
  if (Array.isArray(message?.attachments) && message.attachments.length) return `[${message.attachments.length}个附件]`;
  return String(message?.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function createUserPushHub({
  getGroup = () => null,
  getAccount = () => null,
  json = null,
  dataDir = '',
  bufferLimit = 120,
  pingIntervalMs = 25000,
} = {}) {
  const epoch = crypto.randomBytes(6).toString('hex');
  const queues = new Map();
  const subscribers = new Map();
  const activeIntervals = new Set();
  const userPrefs = new Map(); // uid -> { dnd: boolean, muted: Set<string>, updatedAt: number }
  const prefsFile = dataDir ? path.join(dataDir, 'push-prefs.json') : '';
  let seq = 0;

  if (prefsFile) {
    try {
      if (fs.existsSync(prefsFile)) {
        const raw = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
        for (const [uid, p] of Object.entries(raw || {})) {
          if (!uid || !p || typeof p !== 'object') continue;
          userPrefs.set(String(uid), {
            dnd: p.dnd === true,
            muted: new Set(Array.isArray(p.mutedChats) ? p.mutedChats.map((x) => String(x || '').trim()).filter(Boolean) : []),
            updatedAt: Number(p.updatedAt) || 0,
          });
        }
      }
    } catch { /* ignore corrupt prefs */ }
  }

  function saveUserPrefs() {
    if (!prefsFile) return;
    try {
      const out = {};
      for (const [uid, p] of userPrefs.entries()) {
        out[uid] = { dnd: Boolean(p.dnd), mutedChats: [...p.muted], updatedAt: p.updatedAt || Date.now() };
      }
      fs.mkdirSync(path.dirname(prefsFile), { recursive: true });
      fs.writeFileSync(prefsFile, JSON.stringify(out));
    } catch { /* ignore */ }
  }

  function setUserPrefs(userId, { dnd = false, mutedChats = [] } = {}) {
    const uid = String(userId || '').trim();
    if (!uid) return;
    const muted = new Set(
      (Array.isArray(mutedChats) ? mutedChats : [])
        .map((x) => String(x || '').trim())
        .filter(Boolean)
        .slice(0, 500),
    );
    userPrefs.set(uid, { dnd: Boolean(dnd), muted, updatedAt: Date.now() });
    saveUserPrefs();
  }

  function isEventMutedForUser(userId, ev) {
    const uid = String(userId || '').trim();
    if (!uid || !ev) return false;
    const prefs = userPrefs.get(uid);
    if (!prefs) return false;
    if (prefs.dnd === true) return true;
    const muted = prefs.muted;
    if (!muted || muted.size === 0) return false;
    const key = String(ev.targetKey || '').trim();
    if (!key) return false;
    if (muted.has(key)) return true;
    if (key.startsWith('group:')) {
      const parts = key.split(':');
      const gid = parts[1] || '';
      if (!gid) return false;
      if (muted.has(`group:${gid}`)) return true;
      let cid = '';
      if (parts[2] === 'channel' && parts.length >= 4) cid = parts.slice(3).join(':');
      else if (parts[2] === 'category' && parts.length >= 4) {
        if (muted.has(`group:${gid}:category:${parts.slice(3).join(':')}`)) return true;
      } else if (parts.length >= 3) {
        cid = parts.slice(2).join(':');
      }
      if (cid) {
        if (muted.has(`group:${gid}:${cid}`) || muted.has(`group:${gid}:channel:${cid}`)) return true;
        const grp = getGroup(gid);
        if (grp && Array.isArray(grp.categories)) {
          for (const cat of grp.categories) {
            const catChs = Array.isArray(cat?.channels) ? cat.channels : [];
            if (catChs.some((c) => String(c?.id || c || '') === cid)) {
              if (muted.has(`group:${gid}:category:${cat.id}`)) return true;
            }
          }
        }
        if (grp && Array.isArray(grp.channels)) {
          const chObj = grp.channels.find((c) => String(c?.id || '') === cid);
          if (chObj?.categoryId && muted.has(`group:${gid}:category:${chObj.categoryId}`)) return true;
        }
      }
    }
    return false;
  }

  const sendJson = typeof json === 'function'
    ? json
    : (res, status, data) => {
        if (res.writableEnded) return;
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      };

  function formatEvent(userId, message) {
    if (!message || typeof message !== 'object') return null;
    const uid = String(userId || '').trim();
    if (!uid) return null;
    const type = String(message.type || '');
    if (type === 'private-message') {
      if (!message.fromAgent && !message.agentId && String(message.userId || '') === uid) return null;
      const isBot = Boolean(message.fromAgent || message.agentId);
      const sender = String(message.senderName || (isBot ? 'Bot' : '好友'));
      const body = pushSnippetOf(message) || '发来一条新消息';
      const msgId = String(message.id || `${message.at || Date.now()}`);
      const targetKey = isBot
        ? `bot:${String(message.agentId || '')}`
        : `friend:${String(message.userId || message.peerId || '')}`;
      return {
        eventId: `pm:${msgId}`,
        type,
        title: sender,
        body,
        targetKey,
        category: 'message',
        urgent: false,
        at: Number(message.at) || Date.now(),
      };
    }
    if (type === 'group-message') {
      if (!message.fromAgent && String(message.userId || '') === uid) return null;
      const group = getGroup(message.groupId);
      const groupName = String(group?.name || '群聊');
      const who = String(message.senderName || '成员');
      const targetAcc = getAccount(uid);
      const mentions = Array.isArray(message.mentions) ? message.mentions.map(String) : [];
      const mentioned = Boolean(
        message.mentioned
        || message.atAll
        || mentions.includes(uid)
        || (targetAcc?.publicId && mentions.includes(String(targetAcc.publicId)))
        || mentions.includes('@all')
        || mentions.includes('all'),
      );
      const title = mentioned ? `[有人@你] ${who} · ${groupName}` : `${who} · ${groupName}`;
      const body = pushSnippetOf(message) || '发来一条新消息';
      const msgId = String(message.id || `${message.at || Date.now()}`);
      const targetKey = message.channelId
        ? `group:${String(message.groupId || '')}:channel:${String(message.channelId)}`
        : `group:${String(message.groupId || '')}`;
      return {
        eventId: `gm:${msgId}`,
        type,
        title,
        body,
        targetKey,
        category: mentioned ? 'mention' : 'group',
        urgent: mentioned,
        at: Number(message.at) || Date.now(),
      };
    }
    if (type === 'apibot-proactive') {
      const aid = String(message.id || `${message.botId || 'bot'}-${message.at || message.createdAt || Date.now()}`);
      return {
        eventId: `apibot:${aid}`,
        type,
        title: String(message.botName || '妹妹'),
        body: pushSnippetOf(message) || '给你发了一条主动消息',
        targetKey: message.botId ? `apibot:${String(message.botId)}` : 'apibot',
        category: 'apibot',
        urgent: false,
        at: Number(message.at || message.createdAt || message.ts) || Date.now(),
      };
    }
    if (type === 'collab-push') {
      const eid = String(message.eventId || `collab:${message.roomId || 'room'}:${message.kind || 'info'}:${Date.now()}`);
      return {
        eventId: eid,
        type,
        title: String(message.title || '协作室动态'),
        body: String(message.body || '').slice(0, 140),
        targetKey: message.roomId ? `collab:${String(message.roomId)}` : 'collab',
        category: 'collab',
        urgent: Boolean(message.urgent),
        at: Number(message.at) || Date.now(),
      };
    }
    if (type === 'friend-request') {
      const fromId = String(message.from?.id || message.from?.publicId || 'user');
      const who = String(message.from?.displayName || message.from?.publicId || message.from?.id || '有人');
      const at = Number(message.at) || Date.now();
      return {
        eventId: `fr:${fromId}:${at}`,
        type,
        title: '新的好友申请',
        body: `${who} 申请加你为好友`,
        targetKey: 'social:friend',
        category: 'social',
        urgent: false,
        at,
      };
    }
    if (type === 'group-join-request') {
      const fromId = String(message.from?.id || message.from?.publicId || 'user');
      const who = String(message.from?.displayName || message.from?.publicId || '有人');
      const gName = String(message.groupName || message.name || '群聊');
      const at = Number(message.at) || Date.now();
      return {
        eventId: `gjr:${String(message.groupId || 'group')}:${fromId}:${at}`,
        type,
        title: '入群申请提醒',
        body: `${who} 申请加入「${gName}」`,
        targetKey: message.groupId ? `group:${String(message.groupId)}` : 'social:group',
        category: 'social',
        urgent: false,
        at,
      };
    }
    return null;
  }

  function record(userId, message) {
    try {
      const evBase = formatEvent(userId, message);
      if (!evBase) return null;
      const uid = String(userId);
      if (isEventMutedForUser(uid, evBase)) return null;
      let q = queues.get(uid);
      if (!q) { q = []; queues.set(uid, q); }
      if (evBase.eventId && q.slice(-20).some((x) => x.eventId === evBase.eventId)) return null;
      const ev = { seq: ++seq, ...evBase };
      q.push(ev);
      if (q.length > bufferLimit) q.splice(0, q.length - bufferLimit);
      const subs = subscribers.get(uid);
      if (subs && subs.size) {
        const frame = `id: ${ev.seq}\nevent: push\ndata: ${JSON.stringify(ev)}\n\n`;
        for (const res of [...subs]) {
          try { res.write(frame); } catch { subs.delete(res); }
        }
      }
      return ev;
    } catch {
      return null;
    }
  }

  function handleHttp(req, res, url, me) {
    const route = url?.pathname || '';
    if (route === '/api/push/stream' && req.method === 'GET') {
      if (!me) { sendJson(res, 401, { error: '请先登录' }); return true; }
      const rawAfterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') || req.headers['last-event-id'] || 0));
      const clientEpoch = String(url.searchParams.get('epoch') || '').trim();
      const epochChanged = Boolean(clientEpoch && clientEpoch !== epoch);
      const effectiveAfterSeq = epochChanged ? 0 : rawAfterSeq;
      const replayAll = url.searchParams.get('replay') === '1' || epochChanged;
      req.socket?.setTimeout?.(0);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ userId: me.id, epoch, latestSeq: seq, serverTime: Date.now() })}\n\n`);
      const uid = String(me.id);
      const queued = queues.get(uid) || [];
      if (effectiveAfterSeq > 0 || replayAll) {
        for (const ev of queued) {
          if (ev.seq <= effectiveAfterSeq) continue;
          if (isEventMutedForUser(uid, ev)) continue;
          res.write(`id: ${ev.seq}\nevent: push\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      }
      if (!subscribers.has(uid)) subscribers.set(uid, new Set());
      const subs = subscribers.get(uid);
      subs.add(res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); }
        catch {
          clearInterval(ping);
          activeIntervals.delete(ping);
          subs.delete(res);
        }
      }, pingIntervalMs);
      ping.unref?.();
      activeIntervals.add(ping);
      req.on('close', () => {
        clearInterval(ping);
        activeIntervals.delete(ping);
        subs.delete(res);
        if (subs.size === 0) subscribers.delete(uid);
      });
      return true;
    }

    if (route === '/api/push/poll' && req.method === 'GET') {
      if (!me) { sendJson(res, 401, { error: '请先登录' }); return true; }
      const rawAfterSeq = Math.max(0, Number(url.searchParams.get('afterSeq')) || 0);
      const clientEpoch = String(url.searchParams.get('epoch') || '').trim();
      const epochChanged = Boolean(clientEpoch && clientEpoch !== epoch);
      const effectiveAfterSeq = epochChanged ? 0 : rawAfterSeq;
      const initCursor = url.searchParams.get('init') === '1' && !epochChanged;
      const queued = queues.get(String(me.id)) || [];
      const items = initCursor ? [] : queued.filter((ev) => ev.seq > effectiveAfterSeq && !isEventMutedForUser(me.id, ev));
      const latestSeq = items.length ? items[items.length - 1].seq : seq;
      sendJson(res, 200, { ok: true, epoch, latestSeq, items });
      return true;
    }

    if (route === '/api/push/prefs' && req.method === 'POST') {
      if (!me) { sendJson(res, 401, { error: '请先登录' }); return true; }
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total <= 64 * 1024) chunks.push(c);
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          setUserPrefs(me.id, {
            dnd: parsed?.dnd === true,
            mutedChats: Array.isArray(parsed?.mutedChats) ? parsed.mutedChats : [],
          });
          sendJson(res, 200, { ok: true });
        } catch {
          sendJson(res, 400, { ok: false, error: '无效的推送偏好 JSON' });
        }
      });
      return true;
    }

    return false;
  }

  function close() {
    for (const timer of [...activeIntervals]) clearInterval(timer);
    activeIntervals.clear();
    for (const subs of subscribers.values()) {
      for (const res of subs) {
        try { res.end(); } catch {}
      }
    }
    subscribers.clear();
  }

  return {
    get epoch() { return epoch; },
    get latestSeq() { return seq; },
    formatEvent,
    record,
    setUserPrefs,
    isEventMutedForUser,
    handleHttp,
    close,
  };
}
