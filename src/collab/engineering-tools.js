import fs from 'node:fs/promises';
import { redactSecrets } from '../platform-collab-security.js';

function tool(name, description, fields = [], required = fields) {
  const properties = Object.fromEntries(fields.map(key => [key, { type: 'string' }]));
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

export const engineeringTools = [
  tool('goto_definition', '在文件中匹配声明名称，也可跟踪一层 JS/TS 相对路径具名导入和别名，返回行列号。', ['path','symbol']),
  tool('git_diff', '读取单文件相对 HEAD 的已暂存与未暂存合并差异。按 next 传 offset 翻页。', ['path','offset'], ['path']),
  tool('work_scope', '开工或交接时确认任务文件范围及其他执行师负责的路径，避免覆盖。'),
  tool('find_skills', '按关键词搜索工作区和内置技能，得到名称后调用 load_skill。', ['query'], []),
  tool('check_layout', '用独立 Edge 测量本地静态 HTML 的 360/1280 横向溢出。仅渲染内联样式，不执行页面脚本。', ['path']),
  tool('code_outline', '按行号列出源码中的常见声明（启发式，非完整语法树），用 read_file 按行确认。', ['path']),
  tool('find_references', '按标识符边界查引用和定义，包含注释与字符串。symbol 仅填一个名字，path 可限定子目录。', ['symbol', 'path'], ['symbol']),
  tool('run_tests', '运行指定的 Node 测试文件（相对路径，.test.js/.mjs/.cjs），记录真实退出码。', ['path']),
  tool('work_receipts', '查看本次工具循环最近的实际修改、编辑前后片段与命令退出码。交接前核对，不等于验收通过。'),
];

export async function outline(file, signal) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return '错误：请选择 4 MB 内的源码文件，大文件请用 search_text。';
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (bytes.includes(0)) return '错误：无法分析二进制文件。';
    const source = bytes.toString();
    const lines = [];
    let start = 0;
    for (let n = 1; start < source.length; n++) {
      if (n % 4096 === 0) {
        await new Promise(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      const end = source.indexOf('\n', start);
      const line = source.slice(start, Math.min(start + 240, end < 0 ? source.length : end)).trim();
      start = end < 0 ? source.length : end + 1;
      if (!/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|def\b|interface\b|type\b|enum\b|(?:const|let|var)\s+[\w$]+\s*=[^;]*(?:=>|function\b)|(?:pub\s+)?(?:fn|struct|trait|func)\b)/.test(line)) continue;
      lines.push(n + ': ' + line.slice(0, 150));
      if (lines.length === 80) { lines.push('仅显示前 80 项'); break; }
    }
    return redactSecrets(lines.join('\n') || '未识别到常见声明，请用 search_text 或 read_file 确认。');
  } finally { await handle.close(); }
}

export function referenceQuery(symbol) {
  if (typeof symbol !== 'string' || !/^[\p{L}_$][\p{L}\p{N}_$]{0,79}$/u.test(symbol)) throw Error('请输入单个标识符。');
  const boundary = '[\\w$\\u0080-\\uffff]';
  return '(?<!' + boundary + ')' + symbol.replaceAll('$', '\\$') + '(?!' + boundary + ')';
}

export function testCommand(file) {
  if (typeof file !== 'string' || file.length > 260 || !/^(?:[\p{L}\p{N}_. -]+\/)*[\p{L}\p{N}_. -]+\.test\.[cm]?js$/u.test(file)
      || file.split('/').some(part => !part.trim() || part.trim() === '..')) throw Error('请指定工作区中的单个 .test.js、.test.mjs 或 .test.cjs 文件。');
  return 'node --test "./' + file + '"';
}

// Private to a single invocation. No raw logs, model replies or persistent caches.
export function createReceipts() {
  const rows = [];
  const add = value => {
    rows.push(redactSecrets(value.slice(0, 700)));
    if (rows.length > 24) rows.shift();
  };
  return {
    write(name, file, args) {
      const excerpt = v => String(v ?? '').slice(0, 200);
      add(name + ' ' + file.slice(0, 220) + (name === 'edit_file'
        ? '\n- ' + excerpt(args.target) + '\n+ ' + excerpt(args.replacement)
        : ' 写入 ' + String(args.content ?? '').length + ' 字'));
    },
    command(result) {
      add((result.aborted ? '已取消' : result.timedOut ? '超时' : result.blocked ? '已拦截' : '退出码 ' + result.exitCode) + ' ' + result.command);
    },
    read() { return rows.join('\n').slice(-8000) || '本轮还没有文件修改或命令记录。'; },
  };
}
