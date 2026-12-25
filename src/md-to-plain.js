// 把 agent 的 Markdown 回复转成适合 QQ 发送的纯文本。（移植自 qq-bridge src/md-to-plain.js）

// ARRAY-LEAK-FIX（2026-10-10）：模型偶尔吐出编号数组格式
// 如 `1. "碗洗好了…" 2. "…"` — 编号和引号不该出现在 QQ 消息里
export function stripArrayLeak(text) {
  let s = String(text ?? '');

  // 模式1：编号+引号包裹的数组项（单行多项）
  // "1. "碗洗好了…" 2. "…" → "碗洗好了\n…"
  const inlineNumQuote = /\d+\s*[.、)]\s*["''「」"".]([^"''」」"".\n]+)["''」」"".]/g;
  const matches = [...s.matchAll(inlineNumQuote)];
  if (matches.length >= 2) {
    // 提取所有引号里的内容，用换行连接
    s = matches.map(m => m[1].trim()).filter(Boolean).join('\n');
    return s;
  }

  // 模式2：行首编号前缀 "1. " "2. " "3、" 等
  s = s.replace(/^\s*\d+\s*[.、)]\s*/gm, '');

  // 模式3：单条被引号包裹（如 `1. "我好开心"`）
  // 只有整行/整条被引号包裹时才剥
  const t = s.trim();
  if (/^["''「」"".]+.*["''」」"".]+$/.test(t) && t.length > 3) {
    const inner = t.replace(/^["''「」"".]+|["''」」"".]+$/g, '');
    if (inner) s = inner;
  }
  return s;
}

export function mdToPlain(md) {
  let s = String(md ?? '');
  // LITERAL-ESCAPE（2026-10-29 22:21 实锤）：模型把换行写成**两个字符** `\n`
  // （JSON 里的 "…啦\n（把拼图盒推到一边）" 被当普通文本送进来），QQ 里就真的
  // 显示成「啦\n（把…」。真人不会在消息里打反斜杠 n。
  // ⚠ 只认「反斜杠 + n/r/t」这种明确转义；`\n` 后面**紧跟英文/数字**的不动
  //   （那是路径，例如 `D:\new`——换成真换行会把盘符路径劈成两行）。
  s = s.replace(/\\r\\n|\\n(?![A-Za-z0-9_])|\\r(?![A-Za-z0-9_])/g, '\n').replace(/\\t(?![A-Za-z0-9_])/g, ' ');
  // ARRAY-LEAK：先剥编号+引号包裹，再做 Markdown 清理
  s = stripArrayLeak(s);
  // 代码块：保留内容，去掉围栏
  s = s.replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, (_, body) => body.replace(/\n+$/, ''));
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // 图片/链接：保留文字，链接附在括号里（QQ 可点）
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => (alt || url));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)');
  // 粗体/斜体/删除线标记
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  // 标题符
  s = s.replace(/^#{1,6}\s+/gm, '');
  // 引用符
  s = s.replace(/^>\s?/gm, '');
  // 列表符
  s = s.replace(/^\s*[-*+]\s+/gm, '• ');
  // 表格：按行保留文本
  s = s.split('\n').filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || line.includes('|') === false || /\S/.test(line.replace(/[\s:|-]/g, ''))).join('\n');
  s = s.replace(/^\s*\|/gm, '').replace(/\|\s*$/gm, '');
  // 折叠的连续空行
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 按 QQ 单条消息长度上限切分（群消息一般 ≤ 4500 字，留余量）。 */
export function splitForQQ(text, max = 4000) {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 4000;
  const parts = [];
  let rest = text;
  while (rest.length > safeMax) {
    let cut = rest.lastIndexOf('\n', safeMax);
    let eat = 0;
    if (cut <= 0) {
      cut = safeMax;
    } else {
      eat = 1; // 换行符保留给前一段，避免拼接后丢换行
    }
    // 若切点正好落在代理对中间（emoji 等会被切成乱码），把切点前移一个码元
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    if (cut <= 0) {
      const first = rest.charCodeAt(0);
      const second = rest.charCodeAt(1);
      cut = (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) ? 2 : 1;
      eat = 0;
    }
    parts.push(rest.slice(0, cut + eat));
    rest = rest.slice(cut + eat);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}
