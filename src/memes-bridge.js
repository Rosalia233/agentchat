// memes-bridge —— 知识库（梗）工具定义（本工程专用）
// ─────────────────────────────────────────────────────────────────────────────
// 09 包的 memes.js 只提供函数（saveMeme / searchMeme / cueMemories / listKnowledge…），
// 工具定义原本要手写进主工程 tools.js。这里做成薄封装，结果结构按本工程约定（{content: string}）。
import { saveMeme, searchMeme, listMemeTips, memeCount } from './memes.js';

/** 给主工程 tools.js 用的工具定义。 */
export function getMemeTools() {
  return [
    {
      name: 'memory_meme_save',
      description: '把值得复用的梗 / 口头禅 / 内部笑话 / 短笔记存进知识库（≤120 字，可带 tags 与 note）。' +
        '以后再遇到相关话题就能搜出来用。闲聊里冒出好梗、群友发明了新说法、有人告诉你某个梗的来历 —— 都值得存一条。重复内容会自动去重并累加使用次数。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '梗的原文（尽量照抄，别改写）' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选标签，如 ["新三国","台词梗"]' },
          note: { type: 'string', description: '可选备注：什么时候用、什么来历' },
          kind: { type: 'string', enum: ['meme', 'note'], description: 'meme=梗（默认）；note=短笔记' }
        },
        required: ['text']
      },
      async execute(ctx, args) {
        try {
          const r = saveMeme({
            text: args?.text,
            tags: Array.isArray(args?.tags) ? args.tags : [],
            note: args?.note ?? '',
            kind: args?.kind ?? 'meme'
          });
          if (!r.ok) return { content: `保存失败：${r.error}`, isError: true };
          return {
            content: r.deduped
              ? `知识库里已有这条，已累加使用次数（共 ${memeCount()} 条）。`
              : `已存进知识库（共 ${memeCount()} 条）：「${String(r.meme.text).slice(0, 40)}」`
          };
        } catch (error) {
          return { content: `保存失败：${error?.message ?? error}`, isError: true };
        }
      }
    },
    {
      name: 'memory_meme_search',
      description: '在知识库里按关键词搜梗 / 笔记（中文滑窗 + 二字共现打分）。' +
        '想接一个梗但记不清原文、或者想确认某句话是不是群里的老梗时用它。搜不到就承认没印象，不要编。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，中文即可，例如「新三国 曹操」' },
          limit: { type: 'integer', description: '返回条数，默认 5' }
        },
        required: ['query']
      },
      async execute(ctx, args) {
        try {
          const hits = searchMeme(String(args?.query ?? ''), { limit: Math.min(10, Math.max(1, Number(args?.limit) || 5)) });
          if (!hits.length) {
            return { content: `知识库里没搜到「${args?.query}」。可以换个词，或如实说想不起来。当前共 ${memeCount()} 条。` };
          }
          return {
            content: `知识库命中 ${hits.length} 条：\n` + hits.map((h, i) => `${i + 1}. ${h.text}${h.tags?.length ? `　[${h.tags.join('/')}]` : ''}（分 ${h.score}）`).join('\n')
          };
        } catch (error) {
          return { content: `检索失败：${error?.message ?? error}`, isError: true };
        }
      }
    },
    {
      name: 'memory_meme_tips',
      description: '列出知识库里最常用的几条梗（按使用次数）。不太需要主动调，偶尔想用点熟梗时可看一眼。',
      parameters: { type: 'object', properties: { max: { type: 'integer', description: '默认 8' } } },
      async execute(ctx, args) {
        const tips = listMemeTips({ max: Math.min(20, Math.max(1, Number(args?.max) || 8)) });
        return { content: tips.length ? `常用梗（${memeCount()} 条库）：\n` + tips.map((t, i) => `${i + 1}. ${t}`).join('\n') : '知识库还是空的。' };
      }
    }
  ];
}
