// QQA 主动连接自有平台。每个 QQA 实例各自保存聊天历史和记忆，平台只转发消息。
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { DATA_DIR } from './config.js';

export class PlatformConnector {
  constructor({ webChat, log = console.log, dataDir = DATA_DIR } = {}) {
    this.webChat = webChat;
    this.log = log;
    this.senderName = String(webChat.botName || 'Agent Chat');
    this.file = path.join(dataDir, 'platform', 'connector.json');
    this.socket = null;
    this.timer = null;
    this.readyTimer = null;
    this.heartbeatTimer = null;
    this.receivedPrivate = new Set();
    this.retryDelay = 5000;
    this.stopped = false;
    this.status = 'disconnected';
    this.lastError = '';
    this.config = this.#load();
    try { this.agentId = new URL(this.config.url).searchParams.get('agentId') || ''; } catch { this.agentId = ''; }
  }
  #load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof saved?.url === 'string') return { url: saved.url, enabled: !!saved.enabled };
    } catch { /* missing or invalid saved settings */ }
    return { url: '', enabled: false };
  }
  #save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.config, null, 2), 'utf8');
    fs.renameSync(temp, this.file);
  }
  info() {
    let agentId = '';
    try { agentId = new URL(this.config.url).searchParams.get('agentId') || ''; } catch { /* invalid saved URL */ }
    return { enabled: !!this.config.enabled, url: this.config.url ? '已保存（密钥已隐藏）' : '', agentId, status: this.status, lastError: this.lastError };
  }
  configure({ url, enabled = true }) {
    const value = String(url || '').trim();
    const parsed = new URL(value);
    if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.searchParams.get('role') !== 'agent' || !parsed.searchParams.get('agentId') || !parsed.searchParams.get('secret')) throw new Error('连接地址无效');
    this.close();
    if (value !== this.config.url) this.receivedPrivate.clear();
    this.config = { url: value, enabled: !!enabled };
    this.agentId = parsed.searchParams.get('agentId') || '';
    this.#save();
    this.stopped = false;
    if (enabled) this.start();
    return this.info();
  }
  setEnabled(enabled) {
    this.config.enabled = !!enabled;
    this.#save();
    if (enabled) this.start(); else this.close();
    return this.info();
  }
  start() {
    this.stopped = false;
    this.connect();
  }
  connect() {
    if (this.stopped || !this.config.enabled || !this.config.url || this.socket || this.timer) return;
    this.status = 'connecting';
    this.lastError = '';
    try {
      this.socket = new WebSocket(this.config.url, { handshakeTimeout: 10000 });
    } catch {
      this.status = 'error';
      this.lastError = '无法建立连接，请检查已保存的平台地址';
      this.#retry();
      return;
    }
    const ws = this.socket;
    let receivedPong = true;
    ws.on('pong', () => { receivedPong = true; });
    // 只把 TCP/WS 建起来当"已连接"是错的：密钥过期时服务端会在 upgrade 阶段
    // 回 401，或者连上了却从不发 ready —— 界面显示在线、实际一条消息都收不到。
    // 真正的连接成功 = 收到 {type:'ready'}。5 秒没等到就报错并断开重试。
    ws.on('open', () => {
      if (this.socket !== ws) return;
      this.status = 'connecting';
      clearTimeout(this.readyTimer);
      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        if (this.socket !== ws || this.status === 'connected') return;
        this.lastError = 'WS 已建立，但 5 秒内没收到 ready —— 检查 agentId / secret 是否过期，或地址是否指向了别的服务';
        this.status = 'error';
        try { ws.terminate(); } catch { /* ignore */ }
      }, 5000);
      this.readyTimer.unref?.();
      this.log('[platform] WS 已建立，等待平台握手');
    });
    ws.on('message', (raw) => {
      if (this.socket !== ws) return;
      let message;
      // 宿主可能把 ws 换成浏览器风格的包装（MessageEvent），两种都认。
      const payload = raw && typeof raw === 'object' && 'data' in raw && !Buffer.isBuffer(raw) ? raw.data : raw;
      try { message = JSON.parse(String(payload)); } catch { return; }
      if (message.type === 'ready') {
        clearTimeout(this.readyTimer);
        this.readyTimer = null;
        this.retryDelay = 5000;
        this.status = 'connected';
        this.lastError = '';
        if (!this.heartbeatTimer) {
          // 电脑休眠或换网时，断掉的连接不一定会收到 close。
          this.heartbeatTimer = setInterval(() => {
            if (!receivedPong || ws.readyState !== WebSocket.OPEN) {
              ws.terminate();
              return;
            }
            receivedPong = false;
            ws.ping();
          }, 30000);
          this.heartbeatTimer.unref?.();
        }
        this.log(`[platform] 握手完成（role=${message.role || 'agent'}）`);
        return;
      }
      if (message.type === 'error') {
        this.lastError = String(message.error || '平台返回错误').slice(0, 300);
        return;
      }
      if (message.type === 'delivery-gap') {
        // 离线太久被平台丢弃的部分：写进她的记录，别让她把断掉的两段话连起来读。
        try {
          const gap = Math.max(1, Number(message.dropped) || 1);
          this.webChat.receive({
            kind: message.groupId ? 'group' : 'private',
            userId: message.userId || '',
            groupId: message.groupId || '',
            agentId: this.agentId,
            channelId: message.groupId ? String(message.channelId || '') : '',
            text: `（有 ${gap} 条更早的消息因为离线太久、超出暂存上限而没有送达）`,
            mentioned: false,
            mayRespond: false,
            senderName: '系统'
          });
        } catch (error) { this.log('[platform] 记录补发缺口失败:', error.message); }
        return;
      }
      if (message.type === 'clear-context') {
        try {
          this.webChat.clearChat?.({
            kind: 'private',
            userId: String(message.userId || ''),
            agentId: String(message.agentId || this.agentId || '')
          });
        } catch (error) { this.log('[platform] 清空会话上下文失败:', error.message); }
        return;
      }
      if (message.type !== 'private-message' && message.type !== 'group-message') return;
      const id = String(message.id || '');
      const isPrivate = message.type === 'private-message';
      const privateKey = isPrivate && id
        ? JSON.stringify([message.userId, message.agentId || this.agentId, id]) : '';
      const ack = () => {
        try { if (id) this.#send({ type: 'ack', id, at: Date.now() }); } catch { /* 重连重推时再确认 */ }
      };
      if (!isPrivate) ack();
      if (privateKey && this.receivedPrivate.has(privateKey)) {
        ack();
        return;
      }
      const text = String(message.text || '').trim() || (message.attachment?.kind === 'video' ? '[视频]' : message.attachment?.kind === 'audio' ? '[语音]' : message.attachment?.url ? '[图片]' : '');
      if (!text) { if (isPrivate) ack(); return; }
      const paceLimited = message.paceLimited === true;
      const mayRespond = !paceLimited && message.mayRespond !== false;
      try {
        this.webChat.receive({
          kind: message.type === 'group-message' ? 'group' : 'private',
          userId: message.userId, groupId: message.groupId, agentId: message.agentId || '',
          text, senderName: String(message.senderName || message.userId), messageId: message.id,
          attachment: message.attachment || null,
          mentioned: mayRespond && message.mentioned !== false,
          mayRespond, paceLimited, muted: message.muted === true,
          fromAgent: message.fromAgent === true, senderAgentId: String(message.senderAgentId || ''),
          // 群名片：平台随每条群消息一起发，第一次收到就记住。
          groupName: String(message.groupName || ''),
          groupRoster: Array.isArray(message.groupRoster) ? message.groupRoster : null,
          groupBots: Array.isArray(message.groupBots) ? message.groupBots : null,
          ownerId: String(message.ownerId || ''),
          ownerName: String(message.ownerName || ''),
          // 主人概念：平台已经判好"这句是不是主人说的"，插件不猜。
          senderIsOwner: message.senderIsOwner === true,
          groupOwnerId: String(message.groupOwnerId || ''),
          groupOwnerName: String(message.groupOwnerName || ''),
          // 频道：Discord 式分组 —— 同一个群的不同区是不同会话，回复也回原区。
          channelId: String(message.channelId || ''),
          channelName: String(message.channelName || '')
        });
        if (privateKey) {
          this.receivedPrivate.add(privateKey);
          // shortcut: 同一桥接进程内去重，若需跨桥接重启去重，改用持久会话存储。
          if (this.receivedPrivate.size > 10000) this.receivedPrivate.delete(this.receivedPrivate.values().next().value);
        }
        if (isPrivate) ack();
      } catch (error) {
        this.log('[platform] 私聊接收失败:', error.message);
        if (mayRespond) this.#send({ type: message.type === 'group-message' ? 'group-reply' : 'private-reply', id: message.id, peerId: message.userId, groupId: message.groupId, channelId: message.type === 'group-message' ? String(message.channelId || '') : '', text: `接收失败：${error.message}` });
      }
    });
    ws.on('close', () => {
      if (this.socket !== ws) return;
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      const wasReady = this.status === 'connected';
      this.socket = null;
      if (!wasReady && !this.lastError) this.lastError = '连接被服务端关闭，握手没完成 —— 检查 agentId / secret 是否有效';
      this.status = wasReady ? 'disconnected' : 'error';
      this.#retry();
    });
    ws.on('error', (error) => {
      if (this.socket !== ws) return;
      // ws 的 "Unexpected server response: 401" 不带地址，多实例时无从分辨。
      this.lastError = `${String(error.message)}（${this.config.url.replace(/secret=[^&]*/, 'secret=***')}）`.slice(0, 300);
    });
  }
  #retry() {
    if (this.stopped || !this.config.enabled || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60000);
    this.timer.unref?.();
  }
  #send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
  isWebChatKey(key) {
    return this.webChat.isWebChatKey(key);
  }
  output({ chatKey, text, options = {} }) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('自有平台连接已断开，消息未发送');
    const { kind, userId, groupId, channelId = '' } = this.webChat.descriptorFor(chatKey);
    const peerId = kind === 'group' ? groupId : userId;
    const attachment = options?.attachment?.url ? { kind: ['video', 'audio'].includes(options.attachment.kind) ? options.attachment.kind : 'image', url: String(options.attachment.url).slice(0, 1000) } : null;
    if (!String(text || '').trim() && !attachment) throw new Error('消息不能为空');
    this.#send({ type: kind === 'group' ? 'group-reply' : 'private-reply', peerId, groupId, channelId: kind === 'group' ? channelId : '', agentId: this.agentId, text: String(text || ''), attachment, senderName: this.senderName, at: Date.now() });
    return { message_id: `platform-${Date.now()}` };
  }
  close() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.readyTimer);
    clearInterval(this.heartbeatTimer);
    this.timer = null;
    this.readyTimer = null;
    this.heartbeatTimer = null;
    this.retryDelay = 5000;
    const old = this.socket;
    this.socket = null;
    try { old?.close(); } catch { /* already closed */ }
    this.status = 'disconnected';
  }
}
