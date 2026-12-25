// 语义卡片：比「群友印象」更像人的长期常识/事件记忆。
// 本地从小时块/消息启发式抽取，不调模型；注入时按关键词匹配，短文本。
import fs from 'node:fs';
import path from 'node:path';
import { hourKeyOf } from './longterm.js';

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fb) {
  try {
    let t = fs.readFileSync(file, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    return JSON.parse(t);
  } catch {
    return fb;
  }
}

function atomicWrite(file, data) {
  ensure(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

// 更严：避免把闲聊感叹句刷成垃圾卡
// 2026-09-25 卡片质量修复（"检查记忆树"实测：400 张上限被闲聊刷满）：
// 旧 PLAN_RE 只看「明天/要去/说好」单字命中——"正要去倒杯水""说好就一口的"
// 这类**瞬时动作/玩笑**全被收成"计划"卡。真计划 = 未来时间词 + 非日常动作。
// ① PLAN_RE 必须带未来时间锚（明天/后天/下周/周末/X点）；
// ② 排除日常琐事词（倒水/睡觉/洗澡/吃饭——这些是状态机的事，不是记忆）；
// ③ 长度下限提到 14 字（太短的"明天再说"级碎片没信息量）。
const PLAN_TIME_RE = /(明天|后天|大后天|下周|下个月|周末|这周末|约好|说好了|定好了|生日|考试|比赛|开黑|发布会)/;
const PLAN_TRIVIAL_RE = /(倒杯水|倒水|喝水|去睡|睡觉|眯一会|眯会儿|洗澡|刷牙|吃饭|收碗|晾衣服|去冰箱|拆快递|下楼|倒垃圾|洗头|吹头发|吃饭了|吃完了)/;
// fact 词表不变——它本来就严（"我是X/我喜欢X/雷点"是真长期事实）
const FACT_RE = /(记住这点|记得我|我是.{0,6}(学生|打工|程序员)|我喜欢.{0,12}|别骂我|雷点是|口头禅)/;

export class SemanticCardStore {
  constructor(root) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, 'cards.json');
    ensure(this.root);
    const raw = readJson(this.file, { version: 1, cards: [] });
    this.cards = Array.isArray(raw.cards) ? raw.cards : [];
  }

  save() {
    if (this.cards.length > 400) {
      this.cards.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
      this.cards = this.cards.slice(0, 400);
    }
    atomicWrite(this.file, { version: 1, cards: this.cards });
  }

  #key(type, chatKey, title) {
    return `${type}|${chatKey}|${String(title).toLowerCase().slice(0, 60)}`;
  }

  upsert({ type, chatKey, title, detail, tags = [], source = 'local', ts = Date.now() }) {
    const t = String(title || '').trim().slice(0, 80);
    if (!t || !chatKey) return null;
    const k = this.#key(type, chatKey, t);
    const existing = this.cards.find((c) => c.key === k);
    if (existing) {
      // HITS-FIX（2026-09-27，重构方案 P1 实锤）：写入次数不再给 hits 加分——
      // 旧逻辑 upsert 每次 +1，而检索把 hits 当权重 → "新且重复写入的无关卡"
      // 靠刷写入次数爬上提示词。hits 现在只在 match() 真命中时增长（见 markHit）。
      existing.writes = (existing.writes || 1) + 1;   // 写入统计归写入（不进排序）
      existing.lastTs = Math.max(existing.lastTs || 0, ts);
      if (detail) existing.detail = String(detail).slice(0, 200);
      if (tags?.length) existing.tags = [...new Set([...(existing.tags || []), ...tags])].slice(0, 8);
      this.save();
      return existing;
    }
    const card = {
      key: k,
      type: type === 'plan' ? 'plan' : (type === 'fact' ? 'fact' : 'topic'),
      chatKey,
      title: t,
      detail: String(detail || '').slice(0, 200),
      tags: (tags || []).map(String).slice(0, 8),
      hits: 0,          // 检索命中次数（match 时 +1）——不再是写入次数
      writes: 1,        // 写入次数（仅供排查，不参与排序）
      lastTs: ts,
      source
    };
    this.cards.unshift(card);
    this.save();
    return card;
  }

  /** HITS-FIX：检索真命中时给卡片记一次 hits（持久化）。 */
  #markHit(card) {
    try {
      card.hits = (card.hits || 0) + 1;
      card.lastHitTs = Date.now();
      this.save();
    } catch { /* 记分失败不影响检索 */ }
  }

  /** 从该小时的消息行里抽卡片（本地启发式）。 */
  ingestHour(chatKey, snippets = []) {
    if (!Array.isArray(snippets) || !snippets.length) return 0;
    let n = 0;
    for (const s of snippets) {
      const text = String(s?.text || '').trim();
      if (text.length < 14 || text.length > 140) continue;
      if (/[\[【].{0,4}(引用|图片|表情)/.test(text)) continue;
      if ((text.match(/[?？！!]/g) || []).length >= 2) continue; // 感叹/连环问不进卡
      const who = s.self ? '我' : String(s.who || '');
      // plan = 未来时间锚 + 非日常琐事；瞬时动作/玩笑不进卡（2026-09-25 修复）
      const type = (PLAN_TIME_RE.test(text) && !PLAN_TRIVIAL_RE.test(text))
        ? 'plan'
        : (FACT_RE.test(text) ? 'fact' : null);
      if (!type) continue;
      const title = text.replace(/\s+/g, ' ').slice(0, 40);
      this.upsert({
        type,
        chatKey,
        title,
        detail: `${who}: ${text.slice(0, 100)}`,
        tags: type === 'plan' ? ['计划'] : ['事实'],
        ts: Number(s.ts) || Date.now()
      });
      n += 1;
    }
    return n;
  }

  /** 清掉明显垃圾卡（过短/感叹/图片/语气 + 2026-09-25 的琐事卡）。 */
  purgeJunk() {
    const before = this.cards.length;
    this.cards = this.cards.filter((c) => {
      const t = String(c.title || '');
      if (t.length < 14) return false;
      if (/\[图片|【图片|\[表情/.test(t)) return false;
      if (/^(哈哈|草|乐|典|6+|嗯|哦|啊哈|诶嘿)/.test(t)) return false;
      if (/我在的|慢慢聊|旁边看着/.test(t)) return false;
      if ((t.match(/[?？！!]/g) || []).length >= 2) return false;
      // 琐事动作卡（旧 PLAN_RE 误收的存量）直接清
      if (PLAN_TRIVIAL_RE.test(t)) return false;
      // 要么有未来时间锚的计划，要么有事实锚点
      if (!PLAN_TIME_RE.test(t) && !FACT_RE.test(t) && !/\d{3,}/.test(t)) return false;
      return true;
    });
    if (this.cards.length !== before) this.save();
    return before - this.cards.length;
  }

  /** 按触发文本匹配相关卡片（最多 max 条，短渲染）。
   * HITS-FIX（2026-09-27）：hits 只对**关键词相关**的卡加分——无关卡即使很新，
   * 关键词得分为 0 就进不了门槛（旧逻辑的 hits+新鲜度可以让零相关卡过线）。
   * 真命中（关键词得分 > 0 的入选卡）记一次 hits（#markHit）。 */
  match(query, { chatKey = null, limit = 4, now = Date.now() } = {}) {
    const q = String(query || '').toLowerCase();
    if (!q) return [];
    const scored = [];
    for (const c of this.cards) {
      if (chatKey && c.chatKey !== chatKey) continue;
      const hay = `${c.title} ${c.detail} ${(c.tags || []).join(' ')}`.toLowerCase();
      // ① 相关性分（关键词/前缀）——唯一的入场券
      let relevance = 0;
      const words = q.match(/[一-鿿]{2,}|[a-z0-9_]{3,}/g) || [];
      for (const w of words) if (hay.includes(w)) relevance += 3;
      if (hay.includes(q.slice(0, 12))) relevance += 4;
      if (relevance <= 0) continue;   // HITS-FIX：零相关直接出局，新不新都不救
      // ② 相关卡内部的排序：相关性 + 检索命中历史 + 轻微新鲜度
      let score = relevance;
      const ageH = Math.max(1, (now - (c.lastTs || 0)) / 3600000);
      score += Math.min(3, (c.hits || 0) / 2) / Math.log2(ageH + 1);   // 检索命中（非写入）
      if (score > 1.2) scored.push({ score, card: c });
    }
    scored.sort((a, b) => b.score - a.score);
    const out = scored.slice(0, Math.max(1, limit)).map(({ card, score }) => {
      this.#markHit(card);   // 真命中才记 hits
      return {
        type: card.type,
        title: card.title,
        detail: card.detail,
        when: new Date(card.lastTs || now).toISOString().slice(0, 16).replace('T', ' '),
        score: Math.round(score * 10) / 10,
        chatKey: card.chatKey
      };
    });
    return out;
  }

  stats() {
    const byType = {};
    for (const c of this.cards) byType[c.type] = (byType[c.type] || 0) + 1;
    return { cards: this.cards.length, byType };
  }
}
