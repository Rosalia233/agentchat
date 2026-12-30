// 意见反馈：与聊天、Bot 记忆完全隔离。网页不公开反馈内容，收件箱只给本机管理员读取。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const KINDS = new Set(['bug', 'suggestion', 'other']);
const STATUSES = new Set(['new', 'read', 'done']);
const CAPS = { text: 4000, contact: 160, meta: 1600, maxFiles: 4, maxFileBytes: 6 * 1024 * 1024, maxTotalBytes: 15 * 1024 * 1024 };
const IMAGE_MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
const DOC_EXTS = new Set(['.txt', '.md', '.pdf', '.json', '.log', '.csv', '.doc', '.docx', '.zip']);

export class FeedbackStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'feedback.json');
    this.attachDir = path.join(dataDir, 'feedback-attachments');
    this.items = [];
    this.attempts = new Map();
    this.adminToken = String(process.env.QQA_PLATFORM_ADMIN_TOKEN || '');
    this.nextId = 1;
    this.load();
    this.readFile = path.join(dataDir, 'feedback-read-state.json');
    try { this.readState = JSON.parse(fs.readFileSync(this.readFile, 'utf8')); } catch { this.readState = {}; }
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      this.items = Array.isArray(data.items) ? data.items.slice(-2000) : [];
      this.nextId = Number(data.nextId) || this.items.reduce((n, item) => Math.max(n, Number(item.seq) + 1), 1);
    } catch { /* 新安装还没有反馈文件 */ }
  }

  save() {
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ version: 1, nextId: this.nextId, items: this.items }), 'utf8');
    fs.renameSync(temp, this.file);
  }

  rate(ip) {
    const now = Date.now();
    const old = (this.attempts.get(ip) || []).filter((at) => now - at < 60 * 60 * 1000);
    old.push(now);
    this.attempts.set(ip, old);
    if (this.attempts.size > 5000) this.attempts.clear();
    return old.length <= 8;
  }

  create(input, meta = {}) {
    const text = String(input.text || '').trim();
    if (text.length < 2) throw new Error('多写一点吧，至少两个字，不然我们不好判断');
    if (text.length > CAPS.text) throw new Error('反馈最多 4000 字');
    const kind = KINDS.has(input.kind) ? input.kind : 'suggestion';
    const contact = String(input.contact || '').trim().slice(0, CAPS.contact);
    const id = `fb_${crypto.randomUUID()}`;
    const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
    if (rawAttachments.length > CAPS.maxFiles) throw new Error(`最多上传 ${CAPS.maxFiles} 个附件`);
    const attachments = [];
    let totalBytes = 0;
    const stagedFiles = [];
    for (const raw of rawAttachments) {
      if (!raw || typeof raw !== 'object') continue;
      const origName = String(raw.name || 'attachment').replace(/[\\/<>:"|?*\r\n]/g, '_').trim().slice(0, 120) || 'attachment';
      const dataUrl = String(raw.dataUrl || '');
      const m = /^data:([a-z0-9.+/-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
      if (!m) throw new Error(`附件「${origName}」格式无效`);
      const mime = String(m[1] || 'application/octet-stream').toLowerCase();
      const isImage = Boolean(IMAGE_MIME_EXT[mime]);
      const extFromName = path.extname(origName).toLowerCase();
      const ext = isImage ? IMAGE_MIME_EXT[mime] : (DOC_EXTS.has(extFromName) ? extFromName : '');
      if (!ext) throw new Error(`不支持的附件类型「${origName}」，仅支持图片与常见文档（txt/md/pdf/json/log/csv/doc/docx/zip）`);
      const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
      if (!buf.length || buf.length > CAPS.maxFileBytes) throw new Error(`附件「${origName}」不能超过 6 MB`);
      totalBytes += buf.length;
      if (totalBytes > CAPS.maxTotalBytes) throw new Error('所有附件合计不能超过 15 MB');
      const attId = `att_${crypto.randomBytes(6).toString('hex')}${ext}`;
      stagedFiles.push({ attId, buf });
      attachments.push({ id: attId, name: origName, mime, size: buf.length, isImage });
    }
    if (stagedFiles.length) {
      const dir = path.join(this.attachDir, id);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of stagedFiles) {
        fs.writeFileSync(path.join(dir, f.attId), f.buf);
      }
    }
    const item = {
      seq: this.nextId++, id,
      kind, text, contact, status: 'new', createdAt: Date.now(),
      userId: String(meta.userId || '').slice(0, 80),
      userName: String(meta.userName || '').slice(0, 80),
      ...(attachments.length ? { attachments } : {}),
      // 只带排障需要的产品环境，不读文件、不读聊天、不带登录令牌。
      context: {
        version: String(meta.version || '').slice(0, 40),
        platform: String(input.platform || '').slice(0, 60),
        page: String(input.page || '').slice(0, 100),
        client: String(input.client || '').slice(0, 200)
      }
    };
    this.items.push(item);
    if (this.items.length > 2000) this.items.splice(0, this.items.length - 2000);
    this.save();
    return item;
  }

  getAttachment(feedbackId, attId) {
    const cleanFb = String(feedbackId || '');
    const cleanAtt = String(attId || '');
    if (!/^fb_[0-9a-f-]{16,64}$/i.test(cleanFb) || !/^att_[0-9a-f]{8,20}\.[a-z0-9]{2,6}$/i.test(cleanAtt)) return null;
    const item = this.items.find((entry) => entry.id === cleanFb);
    const meta = item?.attachments?.find((a) => a.id === cleanAtt);
    if (!meta) return null;
    const filePath = path.join(this.attachDir, cleanFb, cleanAtt);
    if (!fs.existsSync(filePath)) return null;
    return { ...meta, filePath };
  }

  inbox() {
    return [...this.items].reverse();
  }

  unread(adminId) {
    const cursor = Number(this.readState[String(adminId)]) || 0;
    return { count: this.items.filter(x => x.seq > cursor).length, latestSeq: this.items.reduce((n,x) => Math.max(n,x.seq),0), cursor };
  }

  acknowledge(adminId, throughSeq) {
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq > this.unread(adminId).latestSeq) throw Error('反馈已读位置不正确');
    const key=String(adminId), previous=Number(this.readState[key])||0;
    this.readState[key]=Math.max(previous,throughSeq);
    const temp=this.readFile+'.'+process.pid+'.tmp';
    try { fs.writeFileSync(temp,JSON.stringify(this.readState),'utf8');fs.renameSync(temp,this.readFile); }
    catch(error) { this.readState[key]=previous;throw error; }
    return this.unread(adminId);
  }

  update(id, status, resolution) {
    if (!STATUSES.has(status)) throw new Error('未知处理状态');
    const item = this.items.find((entry) => entry.id === id);
    if (!item) throw new Error('这条反馈不存在');
    item.status = status;
    if (resolution !== undefined) item.resolution = String(resolution || '').trim().slice(0, 2000);
    item.updatedAt = Date.now();
    this.save();
    return item;
  }
}
