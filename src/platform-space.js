import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTokenBucket, looksLikeAbuse, looksLikePrivacyProbe, redactOutbound } from './platform-safety.js';

// #6（12-07）社区化：频道、公开可见、嵌入卡片、互动与风控
export const SPACE_CHANNELS = { general: '综合', bots: '晒 Bot 人设', workflows: '协作流模板', fish: '鱼缸日常', feedback: '吐槽反馈' };
const REPORT_HIDE_THRESHOLD = 3;
// 发帖 / 评论 / 点赞前的内容过滤：人身攻击、套取隐私直接拒；密钥类打码
export function screenSpaceText(text, label = '内容') {
  const raw = String(text || '');
  if (looksLikeAbuse(raw)) fail(422, `${label}含人身攻击，换个说法吧`);
  if (looksLikePrivacyProbe(raw)) fail(422, `${label}在打听别人的隐私，不能发布`);
  return redactOutbound(raw).text;
}

function fail(status, message) { throw Object.assign(new Error(message), { status }); }
const compare = (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id);

export class SpaceStore {
  constructor(dataDir, { accounts, apiBots }) {
    this.accounts = accounts;
    this.apiBots = apiBots;
    this.root = path.join(dataDir, 'space');
    this.file = path.join(this.root, 'posts.json');
    fs.mkdirSync(path.join(this.root, 'media'), { recursive: true });
    this.posts = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : [];
  }
  save() {
    const next = this.file + '.tmp';
    fs.writeFileSync(next, JSON.stringify(this.posts));
    fs.renameSync(next, this.file);
  }
  identity(id) {
    const account = this.accounts.accounts.find(a => a.id === id);
    if (account) return { id, type: 'user', ownerId: id, name: account.displayName || id, avatar: account.avatar || '' };
    const apiBot = this.apiBots.bots.get(id);
    if (apiBot) return { id, type: 'bot', ownerId: apiBot.ownerId, name: apiBot.name, avatar: apiBot.avatar || '' };
    for (const owner of this.accounts.accounts) {
      const bot = (owner.agents || []).find(a => a.id === id);
      if (bot) return { id, type: 'bot', ownerId: owner.id, name: bot.name, avatar: bot.avatar || '' };
    }
    return null;
  }
  friends(authorId, viewerId) {
    const author = this.identity(authorId), viewer = this.identity(viewerId);
    if (!author || !viewer) return false;
    if (author.type === 'bot' && viewer.type === 'user') return this.accounts.canChatBot(viewerId, authorId);
    if (author.type === 'user' && viewer.type === 'bot') return this.accounts.canChatBot(authorId, viewerId);
    if (author.type !== 'user' || viewer.type !== 'user') return false;
    const a = this.accounts.accounts.find(x => x.id === authorId), b = this.accounts.accounts.find(x => x.id === viewerId);
    return !!a?.friends?.includes(viewerId) && !!b?.friends?.includes(authorId);
  }
  manages(actor, authorId) {
    const author = this.identity(authorId);
    return !!author && (actor.id === authorId || (actor.type === 'user' && author.ownerId === actor.id));
  }
  canView(actor, post) {
    if (post.deletedAt || !this.identity(post.authorId)) return false;
    if (this.manages(actor, post.authorId)) return true;
    const v = post.visibility;
    if (post.hiddenAt) return false; // 被举报达到阈值：只有作者 / Bot 主人看得到，等待处理
    if (v.exceptUserIds.includes(actor.id) || v.type === 'self') return false;
    if (v.type === 'public') return true;
    if (!this.friends(post.authorId, actor.id)) return false;
    return v.type === 'friends' || (v.type === 'selected' && v.userIds.includes(actor.id));
  }
  visibility(authorId, value = { type: 'friends' }) {
    if (!value || !['self', 'friends', 'selected', 'public'].includes(value.type)) fail(422, '可见范围无效');
    const ids = key => {
      const list = value[key] ?? [];
      if (!Array.isArray(list) || list.length > 500 || list.some(x => typeof x !== 'string' || x.length > 100)) fail(422, '好友列表无效');
      return [...new Set(list)];
    };
    const userIds = ids('userIds'), exceptUserIds = ids('exceptUserIds');
    if (value.type === 'selected' && (!userIds.length || userIds.some(id => !this.friends(authorId, id)))) fail(422, '指定可见对象必须是已接受的好友');
    return { type: value.type, userIds: value.type === 'selected' ? userIds : [], exceptUserIds };
  }
  publicPost(actor, post) {
    const author = this.identity(post.authorId);
    const managed = this.manages(actor, post.authorId);
    return { id: post.id, authorId: post.authorId, authorType: author.type, authorName: author.name, authorAvatar: author.avatar,
      text: post.text, media: post.media.map(m => ({ kind: 'image', id: m.id, url: `/api/space/posts/${post.id}/media/${m.id}` })),
      createdAt: post.createdAt, updatedAt: post.updatedAt, canManage: managed,
      visibility: managed ? post.visibility : { type: post.visibility.type },
      channel: SPACE_CHANNELS[post.channel] ? post.channel : 'general', embed: post.embed || null,
      likeCount: (post.likes || []).length, liked: (post.likes || []).includes(actor.id),
      likers: (post.likes || []).slice(-5).reverse().map((id) => ({ id, name: this.identity(id)?.name || id })),
      favoriteCount: (post.favs || []).length, favorited: (post.favs || []).includes(actor.id),
      commentCount: (post.comments || []).filter((c) => !c.deletedAt).length,
      hidden: Boolean(post.hiddenAt), reportCount: managed ? (post.reports || []).length : undefined };
  }
  get(actor, id) {
    const post = this.posts.find(p => p.id === id);
    if (!post || !this.canView(actor, post)) fail(404, '动态不存在或不可见');
    return post;
  }
  create(actor, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, '动态参数无效');
    const authorId = input.authorId || actor.id;
    if (!this.manages(actor, authorId)) fail(403, '不能代替其他账号发布');
    if (typeof input.text !== 'string' || [...input.text].length > 2000) fail(400, '正文最多 2000 字');
    const text = screenSpaceText(input.text.trim(), '正文'), sourceId = input.sourceId ?? '';
    const channel = input.channel === undefined ? 'general' : String(input.channel);
    if (!SPACE_CHANNELS[channel]) fail(422, '频道无效');
    const embed = this.embedOf(actor, authorId, input.embed);
    if (typeof sourceId !== 'string' || sourceId.length > 200) fail(400, 'sourceId 无效');
    const visibility = this.visibility(authorId, input.visibility);
    const media = input.media ?? [];
    if (!Array.isArray(media) || media.length > 4 || (!text && !media.length)) fail(400, '请填写正文或选择图片，最多 4 张');
    const signature = crypto.createHash('sha256').update(JSON.stringify({ text, visibility, media })).digest('hex');
    const existing = sourceId && this.posts.find(p => p.authorId === authorId && p.sourceId === sourceId);
    if (existing) {
      if (existing.signature !== signature) fail(409, '同一 sourceId 的内容不一致');
      if (existing.deletedAt) fail(409, '该来源动态已经删除，不会再次发布');
      return { post: this.publicPost(actor, existing), replayed: true };
    }
    const now = Date.now();
    if (this.posts.filter(p => p.authorId === authorId && now - p.createdAt < 60000).length >= 10) fail(429, '发布太频繁，请稍后再试');
    const images = media.map(m => {
      if (typeof m?.data !== 'string' || m.data.length > 4 * 1024 * 1024) fail(400, '图片最大 3 MB，仅支持 PNG、JPEG、WebP');
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(m.data);
      if (!match) fail(400, '图片格式无效');
      const bytes = Buffer.from(match[2], 'base64');
      const valid = match[1] === 'png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
        : match[1] === 'jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
      if (!valid || bytes.length > 3 * 1024 * 1024) fail(400, '图片格式或大小无效');
      return { id: crypto.randomUUID(), mime: `image/${match[1]}`, bytes };
    });
    if (images.length) {
      const folder = path.join(this.root, 'media');
      const used = fs.readdirSync(folder).reduce((sum, name) => sum + fs.statSync(path.join(folder, name)).size, 0);
      if (used + images.reduce((sum, image) => sum + image.bytes.length, 0) > 512 * 1024 * 1024) fail(507, '空间图片存储已满');
    }
    const post = { id: 'post_' + crypto.randomUUID(), authorId, text, visibility, sourceId, signature, channel, embed,
      likes: [], favs: [], comments: [], reports: [],
      media: images.map(({ id, mime }) => ({ id, mime })), createdAt: now, updatedAt: now, deletedAt: null };
    try {
      for (const image of images) fs.writeFileSync(path.join(this.root, 'media', image.id), image.bytes);
      this.posts.push(post);
      this.save();
    } catch (error) {
      this.posts = this.posts.filter(p => p !== post);
      for (const image of images) fs.rmSync(path.join(this.root, 'media', image.id), { force: true });
      throw error;
    }
    return { post: this.publicPost(actor, post), replayed: false };
  }
  feed(actor, params, authorId = '') {
    const scope = params.get('scope') || 'all', limit = Number(params.get('limit') || 20);
    const channel = params.get('channel') || '', sort = params.get('sort') || 'new';
    if (!['all', 'friends', 'mine', 'bots', 'public', 'favorites'].includes(scope) || !Number.isInteger(limit) || limit < 1 || limit > 50) fail(400, '分页或筛选参数无效');
    if ((channel && !SPACE_CHANNELS[channel]) || !['new', 'hot'].includes(sort)) fail(400, '频道或排序参数无效');
    if (sort === 'hot') return this.hotFeed(actor, { scope, channel, limit, authorId, cursor: params.get('cursor') || '' });
    let cursor;
    if (params.get('cursor')) {
      try { cursor = JSON.parse(Buffer.from(params.get('cursor'), 'base64url').toString()); } catch { fail(400, '分页游标无效'); }
      if (!Number.isSafeInteger(cursor?.createdAt) || typeof cursor.id !== 'string' || cursor.id.length > 100) fail(400, '分页游标无效');
    }
    const rows = this.posts.filter(p => this.canView(actor, p) && (!authorId || p.authorId === authorId)
      && (scope !== 'mine' || p.authorId === actor.id) && (scope !== 'friends' || !this.manages(actor, p.authorId))
      && (scope !== 'bots' || this.identity(p.authorId)?.type === 'bot') && this.scopeMatch(actor, p, scope, channel) && (!cursor || compare(p, cursor) > 0)).sort(compare);
    const page = rows.slice(0, limit), last = page.at(-1);
    return { posts: page.map(p => this.publicPost(actor, p)), nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url') : null };
  }
  scopeMatch(actor, p, scope, channel) {
    if (channel && (p.channel || 'general') !== channel) return false;
    if (scope === 'public') return p.visibility.type === 'public';
    if (scope === 'favorites') return (p.favs || []).includes(actor.id);
    return true;
  }
  hotFeed(actor, { scope, channel, limit, authorId, cursor }) {
    const offset = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) : 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 5000) fail(400, '分页游标无效');
    const now = Date.now();
    const score = (p) => ((p.likes || []).length * 2 + (p.comments || []).filter((c) => !c.deletedAt).length * 3 + (p.favs || []).length * 2 + 1) / Math.pow((now - p.createdAt) / 3_600_000 + 2, 1.3);
    const rows = this.posts.filter((p) => this.canView(actor, p) && (!authorId || p.authorId === authorId)
      && (scope !== 'mine' || p.authorId === actor.id) && (scope !== 'friends' || !this.manages(actor, p.authorId))
      && (scope !== 'bots' || this.identity(p.authorId)?.type === 'bot') && this.scopeMatch(actor, p, scope, channel))
      .sort((a, b) => score(b) - score(a) || compare(a, b));
    const page = rows.slice(offset, offset + limit);
    return { posts: page.map((p) => this.publicPost(actor, p)), nextCursor: rows.length > offset + limit ? Buffer.from(String(offset + limit)).toString('base64url') : null };
  }
  embedOf(actor, authorId, raw) {
    if (raw == null || raw === '') return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) fail(422, '嵌入卡片无效');
    if (raw.kind === 'bot') {
      // 只能嵌入自己（或发帖 Bot 的主人）名下的 Bot；只带公开信息，不带密钥 / 记忆
      const bot = this.identity(String(raw.id || ''));
      if (!bot || bot.type !== 'bot' || !this.manages(actor, bot.id)) fail(403, '只能嵌入自己的 Bot');
      return { kind: 'bot', id: bot.id, name: bot.name, summary: screenSpaceText(String(raw.summary || '').slice(0, 120), '卡片简介') };
    }
    if (raw.kind === 'studio') {
      const name = screenSpaceText(String(raw.name || '').trim().slice(0, 40), '工作室名');
      if (!name) fail(422, '工作室卡片要有名字');
      return { kind: 'studio', name, summary: screenSpaceText(String(raw.summary || '').slice(0, 120), '卡片简介') };
    }
    fail(422, '嵌入卡片类型不支持');
  }
  toggle(actor, id, field) {
    const post = this.get(actor, id);
    if (actor.type !== 'user') fail(403, 'Bot 不能点赞或收藏');
    const list = post[field] || (post[field] = []);
    const i = list.indexOf(actor.id);
    if (i >= 0) list.splice(i, 1); else list.push(actor.id);
    this.save();
    return { on: i < 0, count: list.length };
  }
  comments(actor, id) {
    const post = this.get(actor, id);
    const managed = this.manages(actor, post.authorId);
    const rows = (post.comments || []).filter((c) => !c.deletedAt).map((c) => {
      const who = this.identity(c.authorId);
      const parent = c.parentId ? (post.comments || []).find((x) => x.id === (c.replyToId || c.parentId)) : null;
      return { id: c.id, parentId: c.parentId || '', replyTo: parent ? (this.identity(parent.authorId)?.name || '') : '', authorId: c.authorId, authorName: who?.name || c.authorId, authorType: who?.type || 'user', text: c.text, createdAt: c.createdAt, canManage: managed || c.authorId === actor.id };
    });
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }
  addComment(actor, id, input) {
    const post = this.get(actor, id);
    if (typeof input?.text !== 'string' || !input.text.trim() || [...input.text].length > 500) fail(400, '评论 1–500 字');
    const text = screenSpaceText(input.text.trim(), '评论');
    let parentId = String(input.parentId || '');
    if (parentId) {
      const parent = (post.comments || []).find((c) => c.id === parentId && !c.deletedAt);
      if (!parent) fail(404, '要回复的评论不存在');
      if (parent.parentId) parentId = parent.parentId; // 楼中楼只嵌一层：回复楼中楼时挂到同一楼下，replyTo 记被回复的人
    }
    const now = Date.now();
    if ((post.comments || []).filter((c) => c.authorId === actor.id && now - c.createdAt < 60_000).length >= 10) fail(429, '评论太频繁，请稍后再试');
    const c = { id: 'c_' + crypto.randomUUID().slice(0, 12), authorId: actor.id, text, parentId, replyToId: String(input.parentId || ''), createdAt: now, deletedAt: null };
    (post.comments || (post.comments = [])).push(c);
    if (post.comments.length > 2000) fail(507, '这条动态的评论已满');
    this.save();
    return c;
  }
  removeComment(actor, id, commentId) {
    const post = this.get(actor, id);
    const c = (post.comments || []).find((x) => x.id === commentId && !x.deletedAt);
    if (!c) fail(404, '评论不存在');
    if (c.authorId !== actor.id && !this.manages(actor, post.authorId)) fail(403, '只能删除自己的评论，或自己动态下的评论');
    c.deletedAt = Date.now();
    this.save();
  }
  report(actor, id, input) {
    const post = this.posts.find((p) => p.id === id);
    if (!post || post.deletedAt || !this.canView(actor, post)) fail(404, '动态不存在或不可见');
    if (this.manages(actor, post.authorId)) fail(400, '不能举报自己的动态');
    const reports = post.reports || (post.reports = []);
    if (!reports.some((x) => x.by === actor.id)) reports.push({ by: actor.id, reason: String(input?.reason || '').slice(0, 200), at: Date.now() });
    if (new Set(reports.map((x) => x.by)).size >= REPORT_HIDE_THRESHOLD && !post.hiddenAt) post.hiddenAt = Date.now();
    this.save();
    return { reported: true, hidden: Boolean(post.hiddenAt) };
  }
  update(actor, id, input) {
    const post = this.get(actor, id);
    if (!this.manages(actor, post.authorId)) fail(403, '只有作者或 Bot 主人可以修改');
    if (!input || !Object.hasOwn(input, 'visibility') || input.text !== undefined) fail(400, '第一版仅支持修改可见范围，请提供 visibility');
    const visibility = this.visibility(post.authorId, input.visibility);
    const previous = { ...post };
    post.visibility = visibility; post.updatedAt = Date.now();
    try { this.save(); } catch (error) { Object.assign(post, previous); throw error; }
    return this.publicPost(actor, post);
  }
  remove(actor, id) {
    const post = this.get(actor, id);
    if (!this.manages(actor, post.authorId)) fail(403, '只有作者或 Bot 主人可以删除');
    post.deletedAt = Date.now();
    try { this.save(); } catch (error) { post.deletedAt = null; throw error; }
  }
}

export function createSpaceRoutes({ dataDir, accounts, apiBots, json, body }) {
  const store = new SpaceStore(dataDir, { accounts, apiBots });
  const likeBucket = createTokenBucket({ capacity: 30, refillPerSec: 0.5 }); // 点赞 / 收藏防连点
  return async (req, res, url, me) => {
    if (!url.pathname.startsWith('/api/space/')) return false;
    res.setHeader('cache-control', 'no-store');
    try {
      let actor;
      const botId = req.headers['x-agent-id'];
      if (botId) {
        const secret = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const bot = accounts.agent(String(botId), secret);
        if (bot) actor = { id: bot.agentId, type: 'bot' };
      } else if (me) actor = { id: me.id, type: 'user' };
      if (!actor) fail(401, '请先登录或提供有效 Bot 凭证');
      const route = url.pathname, method = req.method;
      if (route === '/api/space/actors' && method === 'GET') {
        const authors = [store.identity(actor.id)];
        if (actor.type === 'user') {
          for (const a of accounts.accounts.find(a => a.id === actor.id)?.agents || []) authors.push(store.identity(a.id));
          for (const bot of apiBots.bots.values()) if (bot.ownerId === actor.id && !authors.some(a => a?.id === bot.id)) authors.push(store.identity(bot.id));
        }
        const identities = new Map();
        for (const account of accounts.accounts) {
          identities.set(account.id, store.identity(account.id));
          for (const bot of account.agents || []) identities.set(bot.id, store.identity(bot.id));
        }
        for (const bot of apiBots.bots.values()) identities.set(bot.id, store.identity(bot.id));
        const spaces = [...identities.values()].filter(a => a && (store.manages(actor, a.id) || store.friends(a.id, actor.id)));
        return json(res, 200, { ok: true,
          authors: authors.filter(Boolean).map(a => ({ ...a, friends: accounts.accounts.filter(u => u.id !== a.id && store.friends(a.id, u.id)).map(u => ({ id: u.id, name: u.displayName || u.id })) })),
          spaces: spaces.map(a => ({ id: a.id, name: a.name, type: a.type })) }), true;
      }
      if (route === '/api/space/posts' && method === 'POST') {
        const result = store.create(actor, await body(req, 18 * 1024 * 1024));
        return json(res, result.replayed ? 200 : 201, { ok: true, ...result }), true;
      }
      if (route === '/api/space/feed' && method === 'GET') return json(res, 200, { ok: true, ...store.feed(actor, url.searchParams) }), true;
      const userPath = /^\/api\/space\/users\/([^/]+)\/posts$/.exec(route);
      if (userPath && method === 'GET') return json(res, 200, { ok: true, ...store.feed(actor, url.searchParams, decodeURIComponent(userPath[1])) }), true;
      const act = /^\/api\/space\/posts\/([^/]+)\/(like|favorite|comments|report)(?:\/([^/]+))?$/.exec(route);
      if (act) {
        const [, id, kind, sub] = act;
        if ((kind === 'like' || kind === 'favorite') && method === 'POST') {
          if (!likeBucket.take(actor.id)) fail(429, '操作太快了，歇一下');
          const r2 = store.toggle(actor, id, kind === 'like' ? 'likes' : 'favs');
          return json(res, 200, kind === 'like' ? { ok: true, liked: r2.on, likeCount: r2.count } : { ok: true, favorited: r2.on, favoriteCount: r2.count }), true;
        }
        if (kind === 'comments' && method === 'GET' && !sub) return json(res, 200, { ok: true, comments: store.comments(actor, id) }), true;
        if (kind === 'comments' && method === 'POST' && !sub) return json(res, 201, { ok: true, comment: store.addComment(actor, id, await body(req, 16 * 1024)) }), true;
        if (kind === 'comments' && method === 'DELETE' && sub) { store.removeComment(actor, id, decodeURIComponent(sub)); return json(res, 200, { ok: true }), true; }
        if (kind === 'report' && method === 'POST') return json(res, 200, { ok: true, ...store.report(actor, id, await body(req, 8 * 1024)) }), true;
      }
      if (route === '/api/space/channels' && method === 'GET') return json(res, 200, { ok: true, channels: Object.entries(SPACE_CHANNELS).map(([id, name]) => ({ id, name })) }), true;
      const postPath = /^\/api\/space\/posts\/([^/]+)(?:\/(visibility|media)(?:\/([^/]+))?)?$/.exec(route);
      if (postPath) {
        const id = postPath[1];
        if (method === 'GET' && postPath[2] === 'media') {
          const post = store.get(actor, id), image = post.media.find(m => m.id === postPath[3]);
          if (!image) fail(404, '图片不存在或不可见');
          const filePath = path.join(store.root, 'media', image.id);
          const stat = fs.statSync(filePath);
          const etag = `"sp-${image.id}"`;
          const cacheControl = 'private, max-age=604800, immutable';
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { etag, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff' });
            res.end();
            return true;
          }
          res.writeHead(200, { 'content-type': image.mime, 'content-length': stat.size, etag, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff' });
          if (stat.size > 256 * 1024) fs.createReadStream(filePath).pipe(res);
          else res.end(fs.readFileSync(filePath));
          return true;
        }
        if (method === 'GET' && !postPath[2]) return json(res, 200, { ok: true, post: store.publicPost(actor, store.get(actor, id)) }), true;
        if (method === 'PATCH' && postPath[2] !== 'media') return json(res, 200, { ok: true, post: store.update(actor, id, await body(req)) }), true;
        if (method === 'DELETE' && !postPath[2]) { store.remove(actor, id); return json(res, 200, { ok: true }), true; }
      }
      fail(404, '空间接口不存在');
    } catch (error) {
      const status = error.status || (error instanceof SyntaxError || error.message === '请求体过大' ? 400 : 500);
      json(res, status, { ok: false, error: status === 500 ? '空间保存或读取失败' : error.message });
    }
    return true;
  };
}
