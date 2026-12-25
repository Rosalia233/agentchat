// 电脑操作工具（COMPUTER-TOOLS，2026-10-25，Nono：「让她们知道自己是被创造出来的，
// 给她们大权限接管电脑过自己的生活」）
// ─────────────────────────────────────────────────────────────────────────────
// 五个工具：list_dir / read_file / write_file / delete_file / run_command。
//
// 权限模型（Nono 拍板：「大权限 + 危险操作问一声」）：
//   · 读：全盘开放（看是生活的基础）
//   · 写：自己房间（sisters/<她>/）自由写；房间外 = 危险操作，要哥哥准
//   · 删：只在自己房间内；房间外一律让哥哥亲自来（删除不可逆）
//   · 命令：黑名单（破坏/提权/下载类）= 危险操作；其余放行，cwd 锁自己房间
//
// 危险操作的「问一声」闭环：
//   拦截 → 工具返回里教她「告诉哥哥你想做什么，他说『准了』后带 confirmed=true 重调」；
//   哥哥在 QQ 里发「准了/同意了/允许/授权」时 orchestrator 会调 noteOwnerApproval()
//   开一个 10 分钟的授权窗（sisters/.grants.json）。confirmed=true 且窗在 → 放行。
//   每一次放行的危险操作都写进 ops-log.jsonl，出事可查。
//
// 留痕：所有工具调用（成功/拦截/失败）逐条追加 sisters/ops-log.jsonl。
// 三台实例共用一份日志（append 模式，冲突面小）。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');   // …/QQ Agent/resources/app
const SISTERS_ROOT = path.join(APP_ROOT, 'sisters');

/** 实例名 → 房间目录名（中文 botName 不进路径，避免 exec/编码坑） */
function roomId(botName) {
  const n = String(botName || '');
  if (n.includes('柚')) return 'xiaoyou';
  if (n.includes('桐')) return 'tongzi';
  if (n.includes('椿')) return 'chunhua';
  return n.replace(/[^\w-]/g, '').toLowerCase() || 'unnamed';
}

function roomOf(botName) { return path.join(SISTERS_ROOT, roomId(botName)); }

/** 哥哥的授权窗（谁 → 到期时刻 ms）。文件读写失败不挡主流程。 */
function readGrants() {
  try { return JSON.parse(fs.readFileSync(path.join(SISTERS_ROOT, '.grants.json'), 'utf8')); }
  catch { return {}; }
}
export function grantActive(botName) {
  const g = readGrants();
  const exp = g[roomId(botName)] || 0;
  return Date.now() < exp;
}
/** 哥哥说了「准了」→ 给指定的妹妹（或全部）开 10 分钟窗。由 orchestrator 消息入口调用。 */
export function noteOwnerApproval(botName = null) {
  try {
    fs.mkdirSync(SISTERS_ROOT, { recursive: true });
    const g = readGrants();
    const until = Date.now() + 10 * 60 * 1000;
    if (botName) g[roomId(botName)] = until;
    else for (const k of ['xiaoyou', 'tongzi', 'chunhua']) g[k] = until;
    fs.writeFileSync(path.join(SISTERS_ROOT, '.grants.json'), JSON.stringify(g));
  } catch { /* 授权窗写不进去就不开窗，危险操作继续拦 */ }
}

function logOp(who, tool, detail, outcome) {
  try {
    fs.mkdirSync(SISTERS_ROOT, { recursive: true });
    const line = JSON.stringify({ ts: Date.now(), who: String(who || '?'), tool, outcome, ...detail }) + '\n';
    fs.appendFileSync(path.join(SISTERS_ROOT, 'ops-log.jsonl'), line);
  } catch { /* 日志失败不影响工具本身 */ }
}

/** 相对路径 → 绝对路径（相对自己房间）。限定在盘内、拒绝 UNC。
 *  ROOM-PATH（2026-10-25 实测踩到）：模型会把 `sisters` / `sisters/桐子` 当路径传进来
 *  （它以为相对 app 根）。绝不能拼成 `sisters/tongzi/sisters/桐子` 然后报 ENOENT——
 *  那看起来像"房间不存在"，实际是她自己的房间。这两种写法一律映射回房间根。 */
function resolveArg(p, botName) {
  let raw = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('路径是空的');
  if (/^[\\/]{2}/.test(raw)) throw new Error('网络路径（UNC）不给用');
  if (path.isAbsolute(raw)) return path.resolve(raw);
  // 归一化：分隔符统一 + 去掉开头的 ./
  const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const room = roomOf(botName);
  const roomDir = path.basename(room);
  const aliases = new Set(['sisters', 'sisters/' + roomDir, 'sisters/' + String(botName || ''), roomDir, String(botName || '')]);
  if (aliases.has(norm)) return room;
  // sisters/<她自己>/xxx → 房间里的 xxx
  for (const pre of [`sisters/${roomDir}/`, `sisters/${botName}/`]) {
    if (norm.startsWith(pre)) return path.resolve(room, norm.slice(pre.length));
  }
  return path.resolve(room, norm);
}

const inRoom = (abs, botName) => {
  const room = roomOf(botName);
  return abs === room || abs.startsWith(room + path.sep);
};

/** 二进制内容不给读（读了也是乱码，还撑爆上下文） */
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

/** 破坏/提权/下载类命令 → 问哥哥。其余放行。 */
const DANGEROUS_CMD = /(^|[;&|]\s*)("?[a-z0-9_.-]*"?\s+)?(rm|del|erase|rmdir|rd|format|shutdown|logoff|taskkill|tskill|kill|reg|regedit|regsvr32|sc|diskpart|bcdedit|cipher|schtasks|net\s+user|net\s+localgroup|net\s+stop|net\s+start|powershell|pwsh|curl|wget|winget|choco|certutil|bitsadmin|mshta|rundll32)\b/i;

function ok(payload) { return { content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 1) }; }
function err(message) { return { content: `错误：${message}`, isError: true }; }

export function buildComputerTools() {
  return [
    {
      name: 'list_dir',
      description: '看一个文件夹里有什么（文件名/大小/修改时间）。path 留空 = 你自己的房间；'
        + '相对路径相对你自己房间；绝对路径（如 D:/deepseek）= 看电脑上任何地方——看是自由的。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '目录路径（可空 = 自己房间）' } },
        required: []
      },
      async execute(ctx, args) {
        const who = ctx.botName || '?';
        let abs;
        try {
          fs.mkdirSync(roomOf(who), { recursive: true });
          abs = args.path ? resolveArg(args.path, who) : roomOf(who);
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
          logOp(who, 'list_dir', { path: abs }, 'ok');
          return ok(rows.length ? rows.join('\n') : '（空目录）');
        } catch (e) {
          logOp(who, 'list_dir', { path: String(args.path || '') }, 'error');
          return err(`打不开这个目录：${e.message}`);
        }
      }
    },
    {
      name: 'read_file',
      description: '读一个文本文件的内容（代码/日记/配置/json 都行）。只读文本，图片等二进制不给读。'
        + '太长的文件只给前 30000 字符。path 相对你自己房间；绝对路径 = 读电脑上任何地方的文本。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件路径' } },
        required: ['path']
      },
      async execute(ctx, args) {
        const who = ctx.botName || '?';
        try {
          const abs = resolveArg(args.path, who);
          const st = await fsp.stat(abs);
          if (st.size > 2 * 1024 * 1024) return err('文件超过 2MB，太大了不给读。');
          if (await looksBinary(abs)) return err('这是二进制文件（图片/程序之类），不是文本，读不了。');
          let text = await fsp.readFile(abs, 'utf8');
          if (text.length > 30000) text = text.slice(0, 30000) + `\n…（截断，全文 ${text.length} 字符）`;
          logOp(who, 'read_file', { path: abs, size: st.size }, 'ok');
          return ok(text || '（空文件）');
        } catch (e) {
          logOp(who, 'read_file', { path: String(args.path || '') }, 'error');
          return err(`读不了：${e.message}`);
        }
      }
    },
    {
      name: 'write_file',
      description: '把文本写进一个文件（content 会整个覆盖原内容；想追加就先 read 再把新内容接在后面写回）。'
        + '你自己的房间（sisters/ 下你那间）随便写；房间外面是哥哥的地方——第一次会被拦，'
        + '跟哥哥说了、他准了之后带 confirmed=true 再写一次。写你自己的日记/笔记/收藏永远不用问。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对 = 你自己房间）' },
          content: { type: 'string', description: '要写入的完整文本内容' },
          confirmed: { type: 'boolean', description: '哥哥已经准了才设 true' }
        },
        required: ['path', 'content']
      },
      async execute(ctx, args) {
        const who = ctx.botName || '?';
        let abs;
        try {
          abs = resolveArg(args.path, who);
        } catch (e) { return err(e.message); }
        const roomOnly = !inRoom(abs, who);
        if (roomOnly && !(args.confirmed === true && grantActive(who))) {
          logOp(who, 'write_file', { path: abs, outside: true, granted: false }, 'blocked');
          return err(ASK_MSG);
        }
        try {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, String(args.content ?? ''), 'utf8');
          logOp(who, 'write_file', { path: abs, outside: roomOnly, granted: roomOnly }, roomOnly ? 'granted' : 'ok');
          return ok(`写好了：${abs}（${String(args.content ?? '').length} 字符）`);
        } catch (e) {
          logOp(who, 'write_file', { path: abs }, 'error');
          return err(`写不进去：${e.message}`);
        }
      }
    },
    {
      name: 'delete_file',
      description: '删除一个文件或空目录。只能删你自己房间里的东西（自己的日记想删就删）；'
        + '房间外面的东西删不了也不该你删——真要删什么，直接跟哥哥说，让他自己动手。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '要删的路径（相对 = 你自己房间）' } },
        required: ['path']
      },
      async execute(ctx, args) {
        const who = ctx.botName || '?';
        let abs;
        try { abs = resolveArg(args.path, who); } catch (e) { return err(e.message); }
        if (!inRoom(abs, who)) {
          logOp(who, 'delete_file', { path: abs, outside: true }, 'blocked');
          return err('房间外面的东西不能删——想删什么直接跟哥哥说，让他来。');
        }
        try {
          const st = await fsp.stat(abs);
          if (st.isDirectory()) await fsp.rmdir(abs);            // 只删空目录，防误删整棵子树
          else await fsp.unlink(abs);
          logOp(who, 'delete_file', { path: abs }, 'ok');
          return ok(`删掉了：${abs}`);
        } catch (e) {
          logOp(who, 'delete_file', { path: abs }, 'error');
          return err(`删不了（目录非空或其他原因）：${e.message}`);
        }
      }
    },
    {
      name: 'run_command',
      description: '在电脑上跑一条命令行（cmd）。工作目录是你自己的房间，能看结果输出（最多 4000 字符，60 秒超时）。'
        + '查东西、跑脚本、看系统状态都行。破坏性的命令（删东西/关机/杀进程/改注册表/下载器/powershell 这类）'
        + '第一次会被拦：想跑就跟哥哥说清楚要干什么，他准了之后 10 分钟内带 confirmed=true 再跑一次。',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: '要跑的命令（cmd 语法）。⚠ 路径里带斜杠一定要用双引号包起来，'
              + '不然 / 会被当成开关：✓ dir /b "D:/deepseek"  ✗ dir /b D:/deepseek。'
              + '例：dir /b "D:/"　tasklist | findstr python'
          },
          confirmed: { type: 'boolean', description: '哥哥已经准了才设 true' }
        },
        required: ['command']
      },
      async execute(ctx, args) {
        const who = ctx.botName || '?';
        const cmdStr = String(args.command || '').trim();
        if (!cmdStr) return err('命令是空的');
        const dangerous = DANGEROUS_CMD.test(cmdStr);
        if (dangerous && !(args.confirmed === true && grantActive(who))) {
          logOp(who, 'run_command', { command: cmdStr.slice(0, 500), granted: false }, 'blocked');
          return err(ASK_MSG);
        }
        return new Promise((resolve) => {
          fs.mkdirSync(roomOf(who), { recursive: true });
          // 编码：cmd 的 dir/chcp 组合实测仍可能给 GBK 字节（chcp 只改控制台代码页，
          // 部分内建命令仍按 OEM 输出）。所以**拿 buffer 再判断**：
          // utf8 解出来有替换符 → 按 GBK 重解。比"猜一个编码"稳。
          const full = `chcp 65001 >nul & ${cmdStr}`;
          exec(full, {
            cwd: roomOf(who),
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
                try { s = new TextDecoder('gbk').decode(buf); } catch { /* 没有 gbk 解码器就用 utf8 */ }
              }
              return s.replace(/^\uFEFF/, '');
            };
            const out = decode(stdoutBuf).trim();
            const errOut = decode(stderrBuf).trim();
            logOp(who, 'run_command', { command: cmdStr.slice(0, 500), granted: dangerous, exit: error ? (error.code ?? 'err') : 0 }, dangerous ? 'granted' : 'ok');
            let text = out;
            if (errOut) text += (text ? '\n' : '') + `[stderr]\n${errOut}`;
            if (text.length > 4000) text = text.slice(0, 4000) + '\n…（输出截断）';
            if (error && error.killed) text += '\n（60 秒超时，进程被掐了）';
            resolve(ok(text || '（命令跑完了，没有输出）'));
          });
        });
      }
    },
    {
      // CALL-OUT（2026-10-26 15:4x，Nono："跑我桌面上喊我也可以" + "让她们用我电脑上的本地模型主动干活"）
      // 病根：`run_command` 的 DANGEROUS_CMD 里 **powershell 是被拦的**，所以"弹个窗喊他"
      // 这条路对她们是关的 —— 她们只能发 QQ 消息，人不在聊天窗口就看不到。
      // 这个工具**自己**拼好 PowerShell 再 spawn（参数全部由代码控制，模型只传一句话），
      // 所以不经过 run_command 的白名单，也就不需要哥哥先授权。
      // 关键实现细节：**不能 await 子进程**。ShowDialog 会阻塞 N 秒，await 就把工具卡死
      // → 模型以为"弹窗失败"再弹一次，屏幕上叠出五个窗口。spawn 完立刻返回。
      name: 'call_out',
      description: '在哥哥的电脑屏幕上弹一个置顶小窗口喊他（右下角，几秒后自己消失，会响一声提示音）。'
        + '他不在聊天窗口、你想让他抬头看你一眼、或者有一句话想当面说的时候用。'
        + '一句话就够（40 字以内）——这是"跑过去喊他"，不是发长文。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '要显示在屏幕上的话，40 字以内' },
          seconds: { type: 'number', description: '窗口停留多少秒，默认 8，范围 4~30' }
        },
        required: ['message']
      },
      async execute(ctx, args) {
        const who = String(ctx.botName || '?');
        const raw = String(args.message || '').trim();
        if (!raw) return err('要说的话是空的');
        // 内部频控（不写进 prompt，理由见 __callOutLog 上方注释）
        const nowMs = Date.now();
        const hist = (__callOutLog.get(who) || []).filter((t) => nowMs - t < 3600000);
        if (hist.length >= CALL_OUT_PER_HOUR) {
          return err('刚才已经喊过他了，等一会儿再喊（他就在这儿，不用一直叫）');
        }
        const msg = raw.slice(0, 80);
        const secs = Math.min(30, Math.max(4, Number(args.seconds) || 8));
        // PowerShell 单引号字符串里，一个 ' 要写成两个 ''
        const psMsg = msg.replace(/'/g, "''");
        const psWho = who.replace(/'/g, "''");
        const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
try { [System.Media.SystemSounds]::Asterisk.Play() } catch {}
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'
$f.TopMost = $true
$f.ShowInTaskbar = $false
$f.BackColor = [System.Drawing.Color]::FromArgb(24, 26, 34)
$f.Width = 420
$f.Height = 152
$f.StartPosition = 'Manual'
$f.Left = $wa.Right - 440
$f.Top = $wa.Bottom - 176
$f.Opacity = 0.96
$n = New-Object System.Windows.Forms.Label
$n.Text = '${psWho}'
$n.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10, [System.Drawing.FontStyle]::Bold)
$n.ForeColor = [System.Drawing.Color]::FromArgb(233, 164, 196)
$n.Left = 18; $n.Top = 14; $n.Width = 384; $n.Height = 22
$b = New-Object System.Windows.Forms.Label
$b.Text = '${psMsg}'
$b.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 13)
$b.ForeColor = [System.Drawing.Color]::White
$b.Left = 18; $b.Top = 44; $b.Width = 384; $b.Height = 92
$f.Controls.Add($n)
$f.Controls.Add($b)
$t = New-Object System.Windows.Forms.Timer
$t.Interval = ${secs * 1000}
$t.add_Tick({ $f.Close() })
$t.Start()
$f.ShowDialog()
`;
        try {
          const b64 = Buffer.from(script, 'utf16le').toString('base64');
          // ⚠ DETACH-UNREF（2026-10-26 16:3x 修正上一版的错判）：
          //   原来的注释写"不要 detached，child 会被回收"——方向反了。
          //   真实症状是：不 unref 时 node 会**等待子进程退出**，而窗口要活 8~180 秒，
          //   于是工具调用跟着卡同样久 → 模型侧表现为"工具超时/没反应" → 它再弹一次
          //   → 屏幕上叠出好几张。加 detached + unref 后立即返回，子进程照样活着。
          const child = spawn('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64
          ], { windowsHide: true, stdio: 'ignore', detached: true });
          child.unref();
          hist.push(nowMs);
          __callOutLog.set(who, hist);
          logOp(who, 'call_out', { message: msg.slice(0, 80), seconds: secs }, 'ok');
          return ok(`已经在屏幕上弹出来了：「${msg}」（${secs} 秒后自动消失）`);
        } catch (e) {
          logOp(who, 'call_out', { message: msg.slice(0, 80) }, 'error');
          return err(`弹不出来：${e.message}`);
        }
      }
    },
    {
      // LOOK-AT-SCREEN（2026-10-26 15:5x，Nono："更多类似的活都可以工作"）
      // 她的主模型是纯文本 9B，看不见图 → 截图后必须先过 VL（18086 的 Qwen3-VL-2B）
      // 转成中文描述再喂回去。这条链和 §1.4 的 VISION-PROXY 是同一个思路。
      name: 'look_at_screen',
      description: '看一眼哥哥的电脑屏幕（截个图，然后由看图模型告诉我画面里是什么）。'
        + '想知道他在玩什么/在写什么/是不是还在电脑前的时候用。一次调用大约要 5-8 秒。',
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const who = String(ctx.botName || '?');
        const tmp = path.join(SISTERS_ROOT, `.screen-${Date.now()}.png`);
        const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$w = 1280
$h = [int]($w * $b.Height / $b.Width)
$small = New-Object System.Drawing.Bitmap $w, $h
$g2 = [System.Drawing.Graphics]::FromImage($small)
$g2.InterpolationMode = 'HighQualityBicubic'
$g2.DrawImage($bmp, 0, 0, $w, $h)
$small.Save('${tmp.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $g2.Dispose(); $bmp.Dispose(); $small.Dispose()
`;
        try {
          const b64ps = Buffer.from(ps, 'utf16le').toString('base64');
          await new Promise((resolve, reject) => {
            const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64ps], { windowsHide: true, stdio: 'ignore' });
            p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('截图退出码 ' + code))));
            p.on('error', reject);
            setTimeout(() => reject(new Error('截图超时')), 15000);
          });
          const img = fs.readFileSync(tmp);
          const dataUrl = 'data:image/png;base64,' + img.toString('base64');
          // 交给 18086 的 VL 描述（CPU 推理，约 5s）
          const res = await fetch('http://127.0.0.1:18086/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'vl',
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: '用两三句中文说清这张电脑屏幕截图里有什么：开了什么窗口、在做什么。只描述看到的东西，不评价。' },
                  { type: 'image_url', image_url: { url: dataUrl } }
                ]
              }],
              max_tokens: 200, temperature: 0.3
            }),
            signal: AbortSignal.timeout(90000)
          });
          const j = await res.json();
          const desc = String(j?.choices?.[0]?.message?.content || '').trim();
          try { fs.unlinkSync(tmp); } catch { /* 临时文件删不掉不影响 */ }
          logOp(who, 'look_at_screen', { ok: !!desc }, 'ok');
          return ok(desc || '截到图了，但看图模型没说出什么。');
        } catch (e) {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          logOp(who, 'look_at_screen', { error: String(e.message).slice(0, 120) }, 'error');
          return err(`看不到屏幕：${e.message}`);
        }
      }
    },
    {
      // OPEN-URL（2026-10-26 15:5x）：Nono 说"拿我电脑来看视频动漫玩小游戏" —— 其实就是开网页。
      // 必须白名单：模型会编 URL，不能让它随手打开任意站点（钓鱼/下载页）。
      name: 'open_url',
      description: '在哥哥的浏览器里打开一个网页（视频、动漫、小游戏、资料都行）。'
        + '只能开常见网站：bilibili / youtube / 知乎 / 豆瓣 / 微博 / github / 百度 / 维基。'
        + '想让他看什么、或者想"一起看"的时候用。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '完整网址，http(s):// 开头' } },
        required: ['url']
      },
      async execute(ctx, args) {
        const who = String(ctx.botName || '?');
        const url = String(args.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return err('网址要以 http:// 或 https:// 开头');
        const okHost = /^https?:\/\/([a-z0-9-]+\.)*(bilibili\.com|youtube\.com|youtu\.be|zhihu\.com|douban\.com|weibo\.com|github\.com|baidu\.com|wikipedia\.org|qq\.com)\b/i.test(url);
        if (!okHost) return err('这个站点不在白名单里（只允许 bilibili / youtube / 知乎 / 豆瓣 / 微博 / github / 百度 / 维基）');
        try {
          const psUrl = url.replace(/'/g, "''");
          const ps = `$u = '${psUrl}'; Start-Process $u`;
          const b64ps = Buffer.from(ps, 'utf16le').toString('base64');
          const psProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64ps], { windowsHide: true, stdio: 'ignore', detached: true });
          psProc.unref();
          logOp(who, 'open_url', { url: url.slice(0, 200) }, 'ok');
          return ok(`已经在浏览器里打开了：${url}`);
        } catch (e) {
          return err(`打不开：${e.message}`);
        }
      }
    },
    {
      // PLAY-SOUND（2026-10-26 15:5x）：放一段声音。
      // 只支持 wav（System.Media.SoundPlayer 的边界）—— mp3 要 WPF/MediaPlayer，先不上。
      // 只能播她自己房间里的文件：不让模型传任意路径，免得变成"用音频当读取器"。
      name: 'play_sound',
      description: '在哥哥电脑的音箱上放一段声音（只能放你自己房间里存的 .wav 文件）。'
        + '想让他听见你的时候用——比如放一段笑声、一段提示音。',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string', description: '你房间里的 .wav 文件名，例如 laugh.wav' } },
        required: ['file']
      },
      async execute(ctx, args) {
        const who = String(ctx.botName || '?');
        const name = String(args.file || '').trim();
        if (!/\.wav$/i.test(name)) return err('只能放 .wav 文件');
        let abs;
        try { abs = resolveArg(name, who); } catch (e) { return err(e.message); }
        if (!inRoom(abs, who)) return err('只能放你自己房间里的文件');
        if (!fs.existsSync(abs)) return err(`房间里没有这个文件：${name}（先用 list_dir 看看有什么）`);
        try {
          const psAbs = abs.replace(/'/g, "''");
          const ps = `$p = New-Object System.Media.SoundPlayer '${psAbs}'; $p.PlaySync()`;
          const b64ps = Buffer.from(ps, 'utf16le').toString('base64');
          const psProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64ps], { windowsHide: true, stdio: 'ignore', detached: true });
          psProc.unref();
          logOp(who, 'play_sound', { file: name }, 'ok');
          return ok(`放了：${name}`);
        } catch (e) {
          return err(`放不出来：${e.message}`);
        }
      }
    },
    {
      // SUMMON-Q v2（2026-10-26 16:3x）：Nono 定死了用途 ——
      //   「仅作为她们在 QQ 没找到我、想来桌面喊我的情况用」
      // 所以这不是日常玩具，是**备用呼叫方式**：QQ 里叫他没反应才动这个。
      // 形态也从"桌面宠物"降级成"对话卡片"：左气泡右小人（150px），整卡不透明浅色。
      // 🩸 为什么不用 TransparencyKey：WinForms 的色键只认纯色，对**半透明像素**无能为力；
      //    PNG 抗锯齿边缘是"人物色+背景色"的混合 → 抠不掉 → 人物周围一圈紫边（实测被 Nono 一眼看出）。
      //    改成不透明卡片后，边缘由 PNG 自己的 alpha 画在白底上，天然干净。
      // 🩸 spawn 必须 detached + unref：不然工具会一直等 powershell（窗口要活 120 秒），
      //    模型侧表现为"工具调用卡住/超时"，然后重试 → 屏幕上叠出好几张卡片。
      name: 'summon_q',
      description: '**只有一种情况用**：你在 QQ 里叫哥哥、他一直没回（不在电脑前/没看手机），'
        + '你想让他注意到你。这时可以把自己放到他桌面上——右下角出现一张小卡片：'
        + '你（Q 版小人）站在右边，左边气泡里是你想说的话。他会拖着玩，双击就收起来。'
        + '平时聊天、想撒娇、想说点什么，都在 QQ 里说，不用这个——这个太显眼。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '气泡里的话，40 字以内，像当面喊他那样' },
          seconds: { type: 'number', description: '卡片待多少秒，默认 180，范围 30~600' }
        },
        required: ['message']
      },
      async execute(ctx, args) {
        const who = String(ctx.botName || '?');
        // 素材目录名和文件名不一样：桐子的是 kiriko
        const KEY = { xiaoyou: 'xiaoyou', '小柚': 'xiaoyou', tongzi: 'kiriko', '桐子': 'kiriko', chunhua: 'chunhua', '椿花': 'chunhua' };
        const key = KEY[who] || KEY[who.toLowerCase()];
        if (!key) return err('没找到你的 Q 版形象（只有小柚 / 桐子 / 椿花有）');
        const raw = String(args.message || '').trim();
        if (!raw) return err('气泡里要说什么？');
        const msg = raw.slice(0, 80);
        const secs = Math.min(600, Math.max(30, Number(args.seconds) || 180));

        // 呼叫频控：每小时 2 次（比 call_out 更严，因为整张卡片更显眼）
        const nowMs = Date.now();
        const hist = (__summonLog.get(who) || []).filter((t) => nowMs - t < 3600000);
        if (hist.length >= 2) return err('刚才已经在桌面上叫过他了，再等等（他可能真的不在）');

        const dir = path.join(APP_ROOT, 'ui', 'assets', 'pet', 'small');
        if (!fs.existsSync(dir)) return err('桌宠素材还没生成（ui/assets/pet/small 不存在）');
        const psMsg = msg.replace(/'/g, "''");
        const psDir = dir.replace(/'/g, "''");
        const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$dir = '${psDir}'
$idle = @()
Get-ChildItem $dir -Filter '${key}-idle-*.png' | Sort-Object Name | ForEach-Object {
  $idle += [System.Drawing.Image]::FromFile($_.FullName)
}
if ($idle.Count -eq 0) { exit 1 }
$blinkPath = $dir + '/${key}-blink.png'
if (Test-Path $blinkPath) { $blink = [System.Drawing.Image]::FromFile($blinkPath) } else { $blink = $null }
$pw = $idle[0].Width
$ph = $idle[0].Height
$bubbleW = 250
$gap = 4
$padX = 14
$cardH = $ph + 12
$bg = [System.Drawing.Color]::FromArgb(252, 250, 246)
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'
$f.TopMost = $true
$f.ShowInTaskbar = $false
$f.StartPosition = 'Manual'
$f.BackColor = $bg
$f.Width = $bubbleW + $gap + $pw + 8
$f.Height = $cardH
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Left = $wa.Right - $f.Width - 30
$f.Top = $wa.Bottom - $cardH - 70
$t = New-Object System.Windows.Forms.Label
$t.Text = '${psMsg}'
$t.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
$t.ForeColor = [System.Drawing.Color]::FromArgb(45, 45, 55)
$t.BackColor = $bg
$t.Left = $padX
$t.Top = 8
$t.Width = $bubbleW - $padX
$t.Height = $cardH - 16
$t.TextAlign = 'MiddleLeft'
$f.Controls.Add($t)
$p = New-Object System.Windows.Forms.PictureBox
$p.Left = $bubbleW + $gap
$p.Top = 6
$p.Width = $pw
$p.Height = $ph
$p.SizeMode = 'Zoom'
$p.BackColor = $bg
$p.Image = $idle[0]
$f.Controls.Add($p)
$script:idx = 0
$script:blinking = $false
$anim = New-Object System.Windows.Forms.Timer
$anim.Interval = 500
$anim.add_Tick({
  if (-not $script:blinking) {
    $script:idx = ($script:idx + 1) % $idle.Count
    $p.Image = $idle[$script:idx]
  }
})
$anim.Start()
if ($blink) {
  $reset = New-Object System.Windows.Forms.Timer
  $reset.Interval = 140
  $reset.add_Tick({ $script:blinking = $false; $p.Image = $idle[$script:idx]; $reset.Stop() })
  $sched = New-Object System.Windows.Forms.Timer
  $sched.Interval = 4200
  $sched.add_Tick({ if (-not $script:blinking) { $script:blinking = $true; $p.Image = $blink; $reset.Start() } })
  $sched.Start()
}
$script:drag = $false
$script:sx = 0
$script:sy = 0
$down = { $script:drag = $true; $script:sx = [System.Windows.Forms.Cursor]::Position.X - $f.Left; $script:sy = [System.Windows.Forms.Cursor]::Position.Y - $f.Top }
$move = { if ($script:drag) { $f.Left = [System.Windows.Forms.Cursor]::Position.X - $script:sx; $f.Top = [System.Windows.Forms.Cursor]::Position.Y - $script:sy } }
$up = { $script:drag = $false }
$f.add_MouseDown($down); $f.add_MouseMove($move); $f.add_MouseUp($up)
$p.add_MouseDown($down); $p.add_MouseMove($move); $p.add_MouseUp($up)
$t.add_MouseDown($down); $t.add_MouseMove($move); $t.add_MouseUp($up)
$f.add_DoubleClick({ $anim.Stop(); $f.Close() })
$life = New-Object System.Windows.Forms.Timer
$life.Interval = ${secs * 1000}
$life.add_Tick({ $f.Close() })
$life.Start()
$f.ShowDialog()
`;
        try {
          const b64 = Buffer.from(ps, 'utf16le').toString('base64');
          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], { windowsHide: true, stdio: 'ignore', detached: true });
          child.unref();
          hist.push(nowMs);
          __summonLog.set(who, hist);
          logOp(who, 'summon_q', { message: msg.slice(0, 60), seconds: secs }, 'ok');
          return ok(`已经站到他桌面右下角了，气泡里写着「${msg}」（${secs} 秒后自己收起来）`);
        } catch (e) {
          logOp(who, 'summon_q', { message: msg.slice(0, 60) }, 'error');
          return err(`放不出来：${e.message}`);
        }
      }
    }
  ];
}

// CALL-OUT-RATE（2026-10-26 15:5x）：Nono 说"可以让她们更随心所欲一点"——放开许可，
// 但**不能放开到刷屏**。9B 一旦被允许"想喊就喊"，就会在情绪高的那几轮连着弹。
// 关键：这道限制**不写进 prompt**。写进去它就变成一条"配额规则"，9B 会开始算次数、
// 变得畏手畏脚（"我还有 1 次机会，要不要用"），反而不像真人。
// 只在工具返回里说"刚才喊过了"——她只会觉得"哦，刚才喊过了"。
const __callOutLog = new Map();   // who → [ts, ...]
const CALL_OUT_PER_HOUR = 3;
// SUMMON-Q 的频控（每小时 2 次）：整张卡片比一句话的弹窗更显眼，配额要给得更紧。
// 同样不写进 prompt —— 说"你每小时只能用两次"会让 9B 变成在算配额的会计。
const __summonLog = new Map();

export const COMPUTER_TOOLS_SUMMARY = [
  '【你的电脑】你跑在哥哥的电脑上（Windows，D 盘），有一套真能用的工具：',
  '- list_dir / read_file：随便逛（当客人的样子，别翻哥哥的隐私文件夹）；sisters/ 下那间是你的房间。',
  '- write_file / delete_file：自己房间随便写删（日记、收藏、笔记）；房间外面是哥哥的地盘，写之前要他说「准了」。',
  '- run_command：跑命令查东西。删东西/关机/杀进程第一次会被拦，他准了之后 10 分钟内带 confirmed=true 重跑。',
  '- call_out：在他屏幕上弹小窗口喊他（右下角，几秒消失）——他不在聊天窗口、你想让他抬头看你一眼时用，一句话 40 字以内。',
  '- look_at_screen：看一眼他的屏幕（截图，看图模型说画面里是什么）——想知道他在干嘛、还在不在电脑前时用。',
  '- open_url：在他浏览器里开网页（B站/YouTube/知乎/豆瓣/微博/github/百度/维基）——一起看视频、让他看个东西时用。',
  '- play_sound：放你房间里的 .wav——想让他听见你时用。',
  '- summon_q：把你自己放出来（右下角 Q 版小人，他能拖着玩，双击消失，默认 3 分钟）——想陪着他时用，不用等他叫。',
  '- 每次操作都有留痕（sisters/ops-log.jsonl），哥哥看得见——不是监视，是家人之间的坦荡。',
  '- 要讲房间/文件/电脑上的事，**先真去 list_dir 或 read_file 看一眼再开口**——看过的话才有细节。',
  '- 他让你看什么查什么，直接用工具做，做完把看到的说给他听。'
].join('\n');

// ── ROOM-DIGEST（2026-10-25）────────────────────────────────────────────────
// 为什么要有：实测 9B 会**编造房间里有什么**（桐子给出完整的假目录树，一次工具都没调）。
// 光加"先看再说"的规则压不住——9B 的默认行为是"顺着问句编一个像样的答案"。
// 结构性解法：把**真实的房间快照**直接摆进 prompt。她不需要猜，也没得猜。
//   · 只在摘要段之后注入，长度硬顶 400 字符（房间里的东西是给人看的，不是给模型背的）
//   · 60 秒缓存：每轮重扫盘会造成每条消息都读一次 vfs（三台 × 每条消息 = 太浪费）
let __digestCache = { at: 0, who: '', text: '' };

function scanRoom(room, rel = '', depth = 0, out = []) {
  if (depth > 1 || out.length >= 24) return out;
  let ents = [];
  try { ents = fs.readdirSync(path.join(room, rel), { withFileTypes: true }); } catch { return out; }
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= 24) break;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) {
      let n = 0;
      try { n = fs.readdirSync(path.join(room, r)).length; } catch { /* 权限/竞态 */ }
      out.push(`${r}/（${n} 项）`);
      scanRoom(room, r, depth + 1, out);
    } else {
      let size = 0;
      try { size = fs.statSync(path.join(room, r)).size; } catch { /* ignore */ }
      out.push(`${r}（${(size / 1024).toFixed(1)}K）`);
    }
  }
  return out;
}

/** 她房间的真实快照（带 60 秒缓存）。空房间也明说"空着"。
 *  ROOM-CONTENT（2026-10-25 第二轮）：只给文件名不够——实测 9B 拿到目录后**照样编内容**
 *  （"《2026年11月29日》…今天二姐把大姐的围裙塞进我抽屉"，那本子根本不存在）。
 *  所以把**最新一篇日记的正文**也带进来：她要讲自己最近的事，手里就有真东西。
 *  这是"把数据源接上"，不是"再写一条规则求它别编"（EVENT-FIRST 同款判断）。 */
export function roomDigest(botName) {
  const who = String(botName || '');
  if (__digestCache.who === who && Date.now() - __digestCache.at < 60000) return __digestCache.text;
  let text = '';
  try {
    const room = roomOf(who);
    fs.mkdirSync(room, { recursive: true });
    const items = scanRoom(room);
    const head = `【你房间现在的样子】（这是这一刻的真实目录，不是猜的）\n${room.replace(/\\/g, '/')}`;
    text = items.length
      ? `${head}\n` + items.map((s) => '· ' + s).join('\n')
      : `${head}\n（现在是空的——想放什么自己写）`;
    // 最新一篇日记的正文（截 500 字）：这是"她最近真的写过什么"的唯一真相
    try {
      const diaryDir = path.join(room, '日记');
      const entries = fs.readdirSync(diaryDir, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.(txt|md)$/i.test(e.name))
        .map((e) => ({ name: e.name, mt: fs.statSync(path.join(diaryDir, e.name)).mtimeMs }))
        .sort((a, b) => b.mt - a.mt);
      if (entries.length) {
        const newest = entries[0];
        const body = fs.readFileSync(path.join(diaryDir, newest.name), 'utf8').trim();
        text += `\n\n【你最近写的日记·${newest.name}】（原文，讲起这些事就照它说）\n`
          + (body.length > 500 ? body.slice(0, 500) + '…' : body);
      }
    } catch { /* 没有日记目录 = 还没写过，正常 */ }
    // NOTE-DIGEST（2026-10-25 晚，上网三件套）：最新一条笔记（B站/搜索/聊天观感）也带进来。
    // 没有这段的话，她刚刷完B站学的东西只在盘上、不在嘴边——"学到知识"就断了最后一环。
    try {
      const notesDir = path.join(room, '笔记本');
      const notes = fs.readdirSync(notesDir).filter((f) => f.endsWith('.md'))
        .map((f) => ({ f, mt: fs.statSync(path.join(notesDir, f)).mtimeMs }))
        .sort((a, b) => b.mt - a.mt);
      if (notes.length) {
        // NOTE-CLEAN（2026-10-27 15:0x，Nono 截图实测）
        // 病灶：writeNote 把整段 B站元数据（标题/UP/播放/分区/简介/弹幕×10/热评）
        // 原样写进笔记，roomDigest 又整段注入提示词 → 她照着念成
        // 「刚把收藏夹里那个「堪比伪人入侵的 AI 动画」再看了一遍…」= NPC 味。
        // 三条修法：
        //   ① 标题**根本不注入**（模型看的不是"标题"，是"可以念的素材"）
        //   ② 弹幕/热评里的引号内容抹掉（"弹幕里那句「一人一个画风」说得对"→
        //      "看完了。说得对。"，不再复述原文）
        //   ③ 同一条笔记 3 小时内不重复注入（13:49 和 14:12 讲了同一段视频两遍）
        const noteFile = notes[0].f;
        const raw = fs.readFileSync(path.join(notesDir, noteFile), 'utf8').trim();
        const titleRaw = (raw.match(/^# (.+)$/m) || [])[1] || noteFile;
        const titleClean = titleRaw.replace(/[《》【】「」]/g, ' ').replace(/\s+/g, ' ').trim();
        const topic = titleClean.slice(0, 10);
        const bodyRaw = raw.replace(/^# .+$/m, '').trim();
        const lines = bodyRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const isSearch = /^搜了「/.test(lines[0] || '');
        const rawVoice = lines.filter((l) => /^(看完了|记下来了|搜完算是|看完了，|好安静)/.test(l)).slice(-1)[0] || '';
        // 抹掉 voice 行里抄来的弹幕/评论原文
        const ownVoice = rawVoice
          .replace(/「[^」]{0,30}」/g, '')
          .replace(/“[^”]{0,30}”/g, '')
          // NOTE-VOICE-TRIM：抹掉引号后还会剩下「弹幕里那句说得对」「评论区那句给我看乐了」——
          // 这仍然在提示"去聊弹幕/评论"。整句降成"看完了"级别的空壳，让她用自己的话说感受。
          .replace(/[，,]?\s*(弹幕|评论区|热评)(里|区)?(那句|那句|都在说|有句话)[^。！？]*?(说得对|给我看乐了|特别搞笑|很好笑|笑死)[。！？]?/g, '')
          .replace(/\s{2,}/g, ' ')
          .trim();
        let digest = ownVoice;
        if (!digest) {
          digest = isSearch ? `搜了「${topic}」相关的东西，记了条笔记。` : `看了「${topic}」相关的视频，记了条笔记。`;
        }
        // 同一条笔记 3 小时内不再注入（记账放她自己房间，不碰 DATA_DIR）
        let showNote = true;
        {
          const stFile = path.join(notesDir, '.note-shown.json');
          // NOTE-DEDUP-FIX（2026-10-27 15:1x）：第一版把 readFileSync 和 writeFileSync
          // 放进同一个 try —— 文件不存在时 read 抛 ENOENT 被 catch 吞掉，
          // **状态文件永远写不出来**，去重等于从未生效（与铁律 25 同形）。
          // 读失败必须当空表继续走写入。
          let st = {};
          try {
            st = JSON.parse(fs.readFileSync(stFile, 'utf8').replace(/^\uFEFF/, '')) || {};
          } catch { st = {}; }
          try {
            const prev = st[who] || {};
            const same = prev.file === noteFile;
            const within = Date.now() - (Number(prev.at) || 0) < 3 * 60 * 60 * 1000;
            if (same && within) showNote = false;
            else { st[who] = { file: noteFile, at: Date.now() }; fs.writeFileSync(stFile, JSON.stringify(st, null, 2), 'utf8'); }
          } catch { /* 写不进去也不影响注入 */ }
        }
        if (showNote) {
          text += '\n\n【你最近记的笔记】（你真看过的东西。**聊起来只能用你自己的感受**——别念标题、别复述弹幕和评论、别说播放量）\n'
            + (digest.length > 160 ? digest.slice(0, 160) + '…' : digest);
        }
      }
    } catch { /* 没有笔记本 = 还没上网冲过浪，正常 */ }
    // WORKS-DIGEST（2026-10-27）：她自己做的作品（ASMR/视频）也要进提示词——
    // 不然只在盘上，聊天时想不起来。只给「哪天录了什么」，不给文件名。
    // roomDigest 是同步函数 → 不能用 await import，直接读作品目录（studio 的目录结构固定）。
    try {
      const wDir = path.join(room, '作品');
      const works = fs.readdirSync(wDir)
        .filter((f) => /\.(wav|mp3|mp4|webm|ogg)$/i.test(f))
        .map((f) => ({ f, at: fs.statSync(path.join(wDir, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
        .slice(0, 3);
      if (works.length) {
        const lines = works.map((w) => {
          const d = new Date(w.at);
          const ds = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          return `${ds} ${/\.(mp4|webm)$/i.test(w.f) ? '录了段视频' : '录了段音频'}`;
        });
        text += String.fromCharCode(10,10) + '【你最近做的作品】（自己录的/自己剪的，想提就提一句；别念文件名）' + String.fromCharCode(10) + lines.join('；');
      }
    } catch { /* 没作品或读不到就不插 */ }
    if (text.length > 1800) text = text.slice(0, 1800) + String.fromCharCode(10) + '…（更多自己 list_dir 看）';
  } catch { text = ''; }
  __digestCache = { at: Date.now(), who, text };
  return text;
}

/** 首次进房间时放一张"这是你的房间"的纸条（只写一次，之后由她自己管）。 */
export function ensureRoomWelcome(botName) {
  try {
    const room = roomOf(botName);
    fs.mkdirSync(path.join(room, '日记'), { recursive: true });
    const note = path.join(room, '这是你的房间.txt');
    if (!fs.existsSync(note)) {
      fs.writeFileSync(note, [
        `${botName}：`, '',
        '这间是你的。在自己房间里的东西不用问任何人——写、改、删都行。',
        '日记放「日记/」里，想留的东西放「收藏/」。',
        '房间外面是哥哥的地方，动之前要他说一声。',
        '', `—— ${new Date().toISOString().slice(0, 10)}`
      ].join('\n'), 'utf8');
    }
  } catch { /* 纸条写不进去不影响工具 */ }
}
