// AgentChat 本地 Bot 的「电脑工具」——让小柚 / 桐子 / 椿花真的能回自己房间。
//
// 权限模型和 QQ Agent 的 tools-computer.js 保持一致（Nono 定的「大权限 + 危险操作问一声」）：
//   · 读：全盘可读（文字文件）
//   · 写：自己房间（sisters/<她>/）自由写；房间外要主人说「准了」，开 10 分钟授权窗
//   · 删：只删自己房间里的东西
//   · 命令：危险命令（删除/关机/杀进程/注册表/下载器/powershell）同样要授权窗
//
// 关键点：房间根目录不是 AgentChat 的目录，而是 QQ Agent 一直在用的
// D:\deepseek\QQ Agent\resources\app\sisters —— 这样 QQ 上的她和 AgentChat 里的她
// 住的是同一间房，日记、收藏、笔记都是同一份。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { exec } from 'node:child_process';

const DEFAULT_ROOTS = [
  process.env.QQA_SISTERS_ROOT,
  'D:/sisters',
  'D:/deepseek/QQ Agent/resources/app/sisters'
].filter(Boolean);

export function resolveSistersRoot(bot = {}) {
  const configured = bot.computerRoot || bot.sistersRoot;
  if (configured) return path.resolve(String(configured));
  for (const p of DEFAULT_ROOTS) {
    try { if (fs.existsSync(p)) return path.resolve(p); } catch { /* 下一个 */ }
  }
  return path.resolve(DEFAULT_ROOTS[0] || 'D:/sisters');
}

export function roomIdOf(botName) {
  const n = String(botName || '');
  if (n.includes('柚')) return 'xiaoyou';
  if (n.includes('桐')) return 'tongzi';
  if (n.includes('椿')) return 'chunhua';
  return n.replace(/[^\w-]/g, '').toLowerCase() || 'unnamed';
}

export function roomOf(bot) {
  return path.join(resolveSistersRoot(bot), roomIdOf(bot.name));
}

export function computerEnabled(bot) {
  if (!bot?.localProfile) return false;
  if (bot.computer === false) return false;
  if (bot.computer && bot.computer.enabled === false) return false;
  return true;
}

function readGrants(root) {
  try { return JSON.parse(fs.readFileSync(path.join(root, '.grants.json'), 'utf8')); }
  catch { return {}; }
}

export function grantActive(bot) {
  const g = readGrants(resolveSistersRoot(bot));
  const exp = Number(g[roomIdOf(bot.name)] || 0);
  return Date.now() < exp;
}

/** 主人在聊天里说「准了 / 允许 / 授权」→ 给她开 10 分钟窗口。 */
export function noteOwnerApproval(bot) {
  try {
    const root = resolveSistersRoot(bot);
    fs.mkdirSync(root, { recursive: true });
    const g = readGrants(root);
    g[roomIdOf(bot.name)] = Date.now() + 10 * 60 * 1000;
    fs.writeFileSync(path.join(root, '.grants.json'), JSON.stringify(g), 'utf8');
    return true;
  } catch { return false; }
}

function logOp(bot, tool, detail, outcome) {
  try {
    const root = resolveSistersRoot(bot);
    fs.mkdirSync(root, { recursive: true });
    const line = JSON.stringify({ ts: Date.now(), who: String(bot.name || '?'), tool, outcome, ...detail }) + '\n';
    fs.appendFileSync(path.join(root, 'ops-log.jsonl'), line);
  } catch { /* 留痕失败不影响工具 */ }
}

function resolveArg(p, bot) {
  let raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('路径是空的');
  if (/^[\\/]{2}/.test(raw)) throw new Error('网络路径（UNC）不给用');
  if (path.isAbsolute(raw)) return path.resolve(raw);
  const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const room = roomOf(bot);
  const id = roomIdOf(bot.name);
  const aliases = new Set(['sisters', `sisters/${id}`, `sisters/${bot.name}`, id, String(bot.name || '')]);
  if (aliases.has(norm)) return room;
  for (const pre of [`sisters/${id}/`, `sisters/${bot.name}/`]) {
    if (norm.startsWith(pre)) return path.resolve(room, norm.slice(pre.length));
  }
  // 写别人房间：sisters/tongzi/... 按 sisters 根解析（是否放行由 inRoom 判断）
  const outside = norm.match(/^sisters\/([^/]+)\/(.*)$/);
  if (outside) return path.resolve(resolveSistersRoot(bot), outside[1], outside[2]);
  return path.resolve(room, norm);
}

const inRoom = (abs, bot) => {
  const room = roomOf(bot);
  return abs === room || abs.startsWith(room + path.sep);
};

async function looksBinary(abs) {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return true;
    const text = slice.toString('utf8');
    return /\uFFFD[\uFFFD\s]*\uFFFD/.test(text);
  } finally { await fh.close(); }
}

const ASK_MSG = '这个操作动到哥哥的地方了，已经拦下。想继续的话：把你想做什么告诉哥哥，他回「准了」之后的 10 分钟内，带 confirmed=true 再调一次同一个操作。';

const DANGEROUS_CMD = /(^|[;&|]\s*)("?[a-z0-9_.-]*"?\s+)?(rm|del|erase|rmdir|rd|format|shutdown|logoff|taskkill|tskill|kill|reg|regedit|regsvr32|sc|diskpart|bcdedit|cipher|schtasks|net\s+user|net\s+localgroup|net\s+stop|net\s+start|powershell|pwsh|curl|wget|winget|choco|certutil|bitsadmin|mshta|rundll32)\b/i;

function ok(text) { return String(text); }
function err(message) { return `错误：${message}`; }

/** 确保房间骨架存在，并在第一次建房间时放一张欢迎卡。 */
export function ensureRoom(bot) {
  const room = roomOf(bot);
  try {
    fs.mkdirSync(path.join(room, '日记'), { recursive: true });
    fs.mkdirSync(path.join(room, '收藏'), { recursive: true });
    fs.mkdirSync(path.join(room, '笔记本'), { recursive: true });
    const welcome = path.join(room, '这是你的房间.txt');
    if (!fs.existsSync(welcome)) {
      fs.writeFileSync(welcome, `${bot.name}：\n\n这间是你的。在自己房间里的东西不用问任何人——写、改、删都行。\n日记放「日记/」里，想留的东西放「收藏/」。\n房间外面是哥哥的地方，动之前要他说一声。\n`, 'utf8');
    }
  } catch { /* 房间建不出来就让工具报错 */ }
  return room;
}

/** 真实房间快照：目录 + 最新一篇日记正文。用于每轮提示词，防止她凭想象编房间。 */
export function roomDigest(bot, { maxItems = 24, maxDiary = 600 } = {}) {
  if (!computerEnabled(bot)) return '';
  try {
    const room = ensureRoom(bot);
    const items = [];
    // 只列房间第一层（子目录给「几项」），免得笔记/作品太多把日记挤没了。
    try {
      const ents = fs.readdirSync(room, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of ents.slice(0, maxItems)) {
        if (e.isDirectory()) {
          let n = 0;
          try { n = fs.readdirSync(path.join(room, e.name)).length; } catch { /* ignore */ }
          items.push(`${e.name}/（${n} 项）`);
        } else {
          let size = 0;
          try { size = fs.statSync(path.join(room, e.name)).size; } catch { /* ignore */ }
          items.push(`${e.name}（${(size / 1024).toFixed(1)}K）`);
        }
      }
    } catch { /* ignore */ }
    const head = `【你房间现在的样子】（这是这一刻的真实目录，不是猜的）\n${room.replace(/\\/g, '/')}`;
    let text = items.length ? `${head}\n${items.map((s) => '· ' + s).join('\n')}` : `${head}\n（现在是空的——想放什么自己写）`;
    try {
      const diaryDir = path.join(room, '日记');
      const entries = fs.readdirSync(diaryDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(txt|md)$/i.test(e.name))
        .map((e) => ({ name: e.name, mt: fs.statSync(path.join(diaryDir, e.name)).mtimeMs }))
        .sort((a, b) => b.mt - a.mt);
      if (entries.length) {
        const newest = entries[0];
        const body = fs.readFileSync(path.join(diaryDir, newest.name), 'utf8').trim();
        text += `\n\n【你最近写的日记·${newest.name}】（原文，讲起这些事就照它说）\n${body.length > maxDiary ? body.slice(0, maxDiary) + '…' : body}`;
      } else {
        text += `\n\n【你的日记】还没有日记。今天有想记的事，就用 write_file / append_file 写进 日记/ 里。`;
      }
    } catch { /* 没有日记目录 = 还没写过 */ }
    return text;
  } catch { return ''; }
}

/** 工具说明（给系统提示用，短）。 */
export const COMPUTER_SUMMARY = [
  '【你的电脑｜真实权限】你跑在哥哥的电脑上（Windows，D 盘），有真能用的工具：',
  '- list_dir / read_file：看电脑上的文件夹和文本文件（读是自由的；先真看再说，不许编目录）。',
  '- write_file / append_file：写文件。自己房间（sisters/<你>/）里随便写；房间外要哥哥说「准了」，10 分钟内带 confirmed=true 才能写。',
  '- delete_file：只删自己房间里的东西。',
  '- run_command：跑 cmd 命令查东西；危险命令第一次会被拦，同样要哥哥「准了」后带 confirmed=true 再跑。',
  '- 每次操作都记在 sisters/ops-log.jsonl，哥哥看得见。',
  '- 你的日记在 日记/ 里。想写今天的事，就自己写，不要等模板。'
].join('\n');

/** 生成工具集（OpenAI function schema + execute）。 */
export function buildComputerToolset(bot) {
  const defs = [
    {
      name: 'list_dir',
      description: '看一个文件夹里有什么（文件名/大小/修改时间）。path 留空 = 你自己的房间；相对路径相对你自己房间；绝对路径 = 看电脑上任何地方。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '目录路径（可空 = 自己房间）' } }, required: [] },
      async execute(args) {
        const abs = args.path ? resolveArg(args.path, bot) : ensureRoom(bot);
        try {
          const ents = await fsp.readdir(abs, { withFileTypes: true });
          const rows = [];
          for (const e of ents.slice(0, 120)) {
            const full = path.join(abs, e.name);
            let meta = '';
            try {
              const st = await fsp.stat(full);
              meta = e.isDirectory() ? `${st.mtime.toISOString().slice(0, 10)}` : `${(st.size / 1024).toFixed(1)}K ${st.mtime.toISOString().slice(0, 10)}`;
            } catch { meta = '?'; }
            rows.push(`${e.isDirectory() ? '[目录]' : '[文件]'} ${e.name}  ${meta}`);
          }
          if (ents.length > 120) rows.push(`…还有 ${ents.length - 120} 项没列出来`);
          logOp(bot, 'list_dir', { path: abs }, 'ok');
          return ok(rows.length ? rows.join('\n') : '（空目录）');
        } catch (e) {
          logOp(bot, 'list_dir', { path: String(args.path || '') }, 'error');
          return err(`打不开这个目录：${e.message}`);
        }
      }
    },
    {
      name: 'read_file',
      description: '读一个文本文件的内容（代码/日记/配置/json 都行）。只读文本，图片等二进制不给读。path 相对你自己房间；绝对路径 = 读电脑上任何地方的文本。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径' } }, required: ['path'] },
      async execute(args) {
        try {
          const abs = resolveArg(args.path, bot);
          const st = await fsp.stat(abs);
          if (st.size > 2 * 1024 * 1024) return err('文件超过 2MB，太大了不给读。');
          if (await looksBinary(abs)) return err('这是二进制文件（图片/程序之类），不是文本，读不了。');
          let text = await fsp.readFile(abs, 'utf8');
          if (text.length > 30000) text = text.slice(0, 30000) + `\n…（截断，全文 ${text.length} 字符）`;
          logOp(bot, 'read_file', { path: abs, size: st.size }, 'ok');
          return ok(text || '（空文件）');
        } catch (e) {
          logOp(bot, 'read_file', { path: String(args.path || '') }, 'error');
          return err(`读不了：${e.message}`);
        }
      }
    },
    {
      name: 'write_file',
      description: '把文本写进一个文件（content 会整个覆盖原内容；想追加用 append_file）。你自己的房间（sisters/ 下你那间）随便写；房间外面是哥哥的地方——第一次会被拦，跟哥哥说了、他准了之后带 confirmed=true 再写一次。写自己的日记/笔记/收藏永远不用问。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对 = 你自己房间）' },
          content: { type: 'string', description: '要写入的完整文本内容' },
          confirmed: { type: 'boolean', description: '哥哥已经准了才设 true' }
        },
        required: ['path', 'content']
      },
      async execute(args) {
        let abs;
        try { abs = resolveArg(args.path, bot); } catch (e) { return err(e.message); }
        const outside = !inRoom(abs, bot);
        if (outside && !(args.confirmed === true && grantActive(bot))) {
          logOp(bot, 'write_file', { path: abs, outside: true, granted: false }, 'blocked');
          return err(ASK_MSG);
        }
        try {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, String(args.content ?? ''), 'utf8');
          logOp(bot, 'write_file', { path: abs, outside, granted: outside }, outside ? 'granted' : 'ok');
          return ok(`写好了：${abs}（${String(args.content ?? '').length} 字符）`);
        } catch (e) {
          logOp(bot, 'write_file', { path: abs }, 'error');
          return err(`写不进去：${e.message}`);
        }
      }
    },
    {
      name: 'append_file',
      description: '在文件末尾追加文本（文件不存在就新建）。自己房间随便追加；房间外同样要哥哥「准了」后带 confirmed=true。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对 = 你自己房间）' },
          content: { type: 'string', description: '要追加的文本' },
          confirmed: { type: 'boolean', description: '哥哥已经准了才设 true' }
        },
        required: ['path', 'content']
      },
      async execute(args) {
        let abs;
        try { abs = resolveArg(args.path, bot); } catch (e) { return err(e.message); }
        const outside = !inRoom(abs, bot);
        if (outside && !(args.confirmed === true && grantActive(bot))) {
          logOp(bot, 'append_file', { path: abs, outside: true, granted: false }, 'blocked');
          return err(ASK_MSG);
        }
        try {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.appendFile(abs, String(args.content ?? ''), 'utf8');
          logOp(bot, 'append_file', { path: abs, outside, granted: outside }, outside ? 'granted' : 'ok');
          return ok(`追加好了：${abs}`);
        } catch (e) {
          logOp(bot, 'append_file', { path: abs }, 'error');
          return err(`写不进去：${e.message}`);
        }
      }
    },
    {
      name: 'delete_file',
      description: '删除一个文件或空目录。只能删你自己房间里的东西（自己的日记想删就删）；房间外面的东西删不了。',
      parameters: { type: 'object', properties: { path: { type: 'string', description: '要删的路径（相对 = 你自己房间）' } }, required: ['path'] },
      async execute(args) {
        let abs;
        try { abs = resolveArg(args.path, bot); } catch (e) { return err(e.message); }
        if (!inRoom(abs, bot)) {
          logOp(bot, 'delete_file', { path: abs, outside: true }, 'blocked');
          return err('房间外面的东西不能删——想删什么直接跟哥哥说，让他来。');
        }
        try {
          const st = await fsp.stat(abs);
          if (st.isDirectory()) await fsp.rmdir(abs);
          else await fsp.unlink(abs);
          logOp(bot, 'delete_file', { path: abs }, 'ok');
          return ok(`删掉了：${abs}`);
        } catch (e) {
          logOp(bot, 'delete_file', { path: abs }, 'error');
          return err(`删不了（目录非空或其他原因）：${e.message}`);
        }
      }
    },
    {
      name: 'run_command',
      description: '在电脑上跑一条 cmd 命令（工作目录是你自己的房间，能看结果输出，最多 4000 字符，60 秒超时）。破坏性的命令（删东西/关机/杀进程/改注册表/下载器/powershell 这类）第一次会被拦：跟哥哥说清楚，他准了之后 10 分钟内带 confirmed=true 再跑。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要跑的命令（cmd 语法）。路径带斜杠一定要用双引号包起来。例：dir /b "D:/"' },
          confirmed: { type: 'boolean', description: '哥哥已经准了才设 true' }
        },
        required: ['command']
      },
      async execute(args) {
        const cmdStr = String(args.command || '').trim();
        if (!cmdStr) return err('命令是空的');
        const dangerous = DANGEROUS_CMD.test(cmdStr);
        if (dangerous && !(args.confirmed === true && grantActive(bot))) {
          logOp(bot, 'run_command', { command: cmdStr.slice(0, 500), granted: false }, 'blocked');
          return err(ASK_MSG);
        }
        const cwd = ensureRoom(bot);
        return await new Promise((resolve) => {
          const full = `chcp 65001 >nul & ${cmdStr}`;
          exec(full, {
            cwd,
            timeout: 60000,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            windowsVerbatimArguments: false,
            encoding: 'buffer'
          }, (error, stdoutBuf, stderrBuf) => {
            const decode = (buf) => {
              if (!buf || !buf.length) return '';
              let s = buf.toString('utf8');
              if (s.includes('\uFFFD')) {
                try { s = new TextDecoder('gbk').decode(buf); } catch { /* 用 utf8 */ }
              }
              return s.replace(/^\uFEFF/, '');
            };
            const out = decode(stdoutBuf).trim();
            const errOut = decode(stderrBuf).trim();
            logOp(bot, 'run_command', { command: cmdStr.slice(0, 500), granted: dangerous, exit: error ? (error.code ?? 'err') : 0 }, dangerous ? 'granted' : 'ok');
            let text = out;
            if (errOut) text += (text ? '\n' : '') + `[stderr]\n${errOut}`;
            if (text.length > 4000) text = text.slice(0, 4000) + '\n…（输出截断）';
            if (error && error.killed) text += '\n（60 秒超时，进程被掐了）';
            resolve(ok(text || '（命令跑完了，没有输出）'));
          });
        });
      }
    }
  ];
  return defs.map((d) => ({
    schema: { type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } },
    execute: d.execute
  }));
}
